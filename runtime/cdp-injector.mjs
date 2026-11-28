/**
 * Antigravity 更新预览确认插件 · 内置零依赖 CDP 前端注入器
 * - 无需安装任何外部插件，直接通过 Electron DevToolsActivePort 连接 Antigravity 主窗口注入弹窗与样式
 * - 严格验证宿主页指纹，绝不注入内置浏览器标签页或用户本地开发预览页
 * - 若检测到用户已安装 theme-patch 且已挂载本插件，自动退让以免重复连接（支持通过 AG_UPDATE_PREVIEW_MODE 强制切换）
 * - 优先使用 Node 22+ 原生 WebSocket，同时内置精简 RFC 6455 客户端兼容 Node 18 / 20
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';

const BEGIN_MARK = '/* === BEGIN antigravity-update-preview === */';
const END_MARK = '/* === END antigravity-update-preview === */';

const HOST_PROBE_EXPR = `(function(){
  try {
    var loc = window.location;
    if (!loc || (loc.protocol !== 'http:' && loc.protocol !== 'https:') || loc.hostname !== '127.0.0.1') {
      return 'non_host';
    }
    if (window.__APP_CONFIG__ && window.__APP_CONFIG__.productName === 'antigravity') return 'host';
    if (
      window.electronNative &&
      (typeof window.electronNative.setTitleBarOverlay === 'function' ||
        typeof window.electronNative.getZoomLevel === 'function')
    ) return 'host';
    if (
      typeof document !== 'undefined' &&
      typeof document.querySelector === 'function' &&
      document.querySelector('link[href*="/jetbox.css"], [data-testid="app-update-button"], [id="antigravity.agentSidePanelInputBox"]')
    ) return 'host';
    if (
      typeof document === 'undefined' ||
      !document.documentElement ||
      document.readyState === 'loading'
    ) return 'pending';
    return 'non_host';
  } catch (e) {
    return 'pending';
  }
})()`;

const EJECT_EXPR = `(function(){
  try {
    if (typeof window.__agUpdatePreviewEject === 'function') {
      window.__agUpdatePreviewEject();
      return true;
    }
    if (typeof window.__agUpdatePreviewCleanup === 'function') {
      window.__agUpdatePreviewCleanup();
    }
    var s = document.getElementById('ag-update-preview-style');
    if (s) s.remove();
    delete window.__agUpdatePreviewInjectorSig;
    return true;
  } catch (e) {
    return false;
  }
})()`;

function resolveDevToolsPortFiles() {
  const home = os.homedir();
  const appNames = ['Antigravity', 'Antigravity - Insiders'];
  if (process.platform === 'darwin') {
    return appNames.map((n) => path.join(home, 'Library', 'Application Support', n, 'DevToolsActivePort'));
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return appNames.map((n) => path.join(appData, n, 'DevToolsActivePort'));
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return appNames.map((n) => path.join(xdgConfig, n, 'DevToolsActivePort'));
}

function readDevToolsPorts() {
  const ports = [];
  for (const file of resolveDevToolsPortFiles()) {
    try {
      if (!fs.existsSync(file)) continue;
      const raw = fs.readFileSync(file, 'utf8').trim();
      const firstLine = raw.split(/\r?\n/)[0] || '';
      const port = Number.parseInt(firstLine.trim(), 10);
      if (Number.isFinite(port) && port > 0 && port < 65536 && !ports.includes(port)) {
        ports.push(port);
      }
    } catch {}
  }
  return ports;
}

function httpGetJson(port, urlPath, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: urlPath, method: 'GET', timeout: timeoutMs },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          if (res.statusCode !== 200) {
            reject(new Error(`HTTP ${res.statusCode}`));
            return;
          }
          try {
            resolve(JSON.parse(data));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end();
  });
}

function buildMaskedFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen += 2;
  else if (len >= 65536) headerLen += 8;

  const frame = Buffer.alloc(headerLen + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len < 65536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }
  const mask = crypto.randomBytes(4);
  mask.copy(frame, headerLen);
  for (let i = 0; i < len; i++) {
    frame[headerLen + 4 + i] = payloadBuf[i] ^ mask[i & 3];
  }
  return frame;
}

/**
 * 精简 RFC 6455 客户端（供无原生 WebSocket 的 Node 18 / 20 回退使用）
 */
function connectSimpleWebSocket(wsUrl, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(wsUrl);
    const host = parsed.hostname || '127.0.0.1';
    const port = Number(parsed.port || 80);
    const reqPath = `${parsed.pathname || '/'}${parsed.search || ''}`;
    const key = crypto.randomBytes(16).toString('base64');

    let settled = false;
    let upgraded = false;
    let open = false;
    let buf = Buffer.alloc(0);
    let fragChunks = [];
    const msgListeners = new Set();
    const closeListeners = new Set();

    const socket = net.createConnection({ host, port });

    const cleanupAndClose = () => {
      if (!open && settled) return;
      open = false;
      for (const fn of closeListeners) {
        try {
          fn();
        } catch {}
      }
      closeListeners.clear();
      msgListeners.clear();
    };

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error('WebSocket handshake timeout'));
      }
    }, timeoutMs);

    const api = {
      sendText(text) {
        if (!open || socket.destroyed) return false;
        socket.write(buildMaskedFrame(0x1, Buffer.from(String(text), 'utf8')));
        return true;
      },
      close() {
        open = false;
        try {
          if (!socket.destroyed) {
            socket.write(buildMaskedFrame(0x8, Buffer.alloc(0)));
          }
        } catch {}
        try {
          socket.destroy();
        } catch {}
      },
      isOpen() {
        return open && !socket.destroyed;
      },
      onMessage(fn) {
        msgListeners.add(fn);
      },
      onClose(fn) {
        closeListeners.add(fn);
      }
    };

    const parseFrames = () => {
      while (buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buf.length < offset + 2) return;
          payloadLen = buf.readUInt16BE(offset);
          offset += 2;
        } else if (payloadLen === 127) {
          if (buf.length < offset + 8) return;
          payloadLen = Number(buf.readBigUInt64BE(offset));
          offset += 8;
        }

        let maskKey = null;
        if (masked) {
          if (buf.length < offset + 4) return;
          maskKey = buf.subarray(offset, offset + 4);
          offset += 4;
        }

        if (buf.length < offset + payloadLen) return;
        let payload = buf.subarray(offset, offset + payloadLen);
        buf = buf.subarray(offset + payloadLen);

        if (maskKey) {
          payload = Buffer.from(payload);
          for (let i = 0; i < payload.length; i++) {
            payload[i] ^= maskKey[i & 3];
          }
        }

        if (opcode === 0x8) {
          api.close();
          return;
        }
        if (opcode === 0x9) {
          try {
            if (!socket.destroyed) socket.write(buildMaskedFrame(0xa, payload));
          } catch {}
          continue;
        }
        if (opcode === 0xa) continue;

        if (opcode === 0x1 || opcode === 0x0) {
          if (opcode === 0x1) fragChunks = [payload];
          else fragChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(fragChunks).toString('utf8');
            fragChunks = [];
            for (const fn of msgListeners) {
              try {
                fn(full);
              } catch {}
            }
          }
        }
      }
    };

    socket.on('connect', () => {
      const req = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: ${host}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '\r\n'
      ].join('\r\n');
      socket.write(req);
    });

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const sepIdx = buf.indexOf('\r\n\r\n');
        if (sepIdx < 0) return;
        const headerText = buf.subarray(0, sepIdx).toString('latin1');
        buf = buf.subarray(sepIdx + 4);
        if (!/^HTTP\/1\.1\s+101\b/i.test(headerText)) {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            socket.destroy();
            reject(new Error(`WebSocket upgrade failed: ${headerText.split('\r\n')[0]}`));
          }
          return;
        }
        upgraded = true;
        open = true;
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve(api);
        }
      }
      parseFrames();
    });

    socket.on('error', (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(err);
      } else {
        cleanupAndClose();
      }
    });

    socket.on('close', () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(new Error('WebSocket closed before open'));
      } else {
        cleanupAndClose();
      }
    });
  });
}

function connectWebSocket(wsUrl, timeoutMs = 3000) {
  if (typeof globalThis.WebSocket !== 'function') {
    return connectSimpleWebSocket(wsUrl, timeoutMs);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const msgListeners = new Set();
    const closeListeners = new Set();
    const ws = new globalThis.WebSocket(wsUrl);

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          ws.close();
        } catch {}
        reject(new Error('WebSocket connect timeout'));
      }
    }, timeoutMs);

    const api = {
      sendText(text) {
        if (ws.readyState !== globalThis.WebSocket.OPEN) return false;
        ws.send(String(text));
        return true;
      },
      close() {
        try {
          ws.close();
        } catch {}
      },
      isOpen() {
        return ws.readyState === globalThis.WebSocket.OPEN;
      },
      onMessage(fn) {
        msgListeners.add(fn);
      },
      onClose(fn) {
        closeListeners.add(fn);
      }
    };

    ws.addEventListener('open', () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve(api);
      }
    });

    ws.addEventListener('message', (ev) => {
      const text = typeof ev.data === 'string' ? ev.data : String(ev.data || '');
      for (const fn of msgListeners) {
        try {
          fn(text);
        } catch {}
      }
    });

    ws.addEventListener('error', () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(new Error('WebSocket error'));
      }
    });

    ws.addEventListener('close', () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(new Error('WebSocket closed before open'));
      } else {
        for (const fn of closeListeners) {
          try {
            fn();
          } catch {}
        }
        closeListeners.clear();
        msgListeners.clear();
      }
    });
  });
}

function isThemePatchActiveWithPlugin() {
  const userDir =
    process.env.AG_THEME_PATCH_USER_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'theme-patch', 'user');
  const rootDir = path.dirname(userDir);
  const customJsPath = path.join(userDir, 'custom.js');
  const configPath = path.join(userDir, 'config.json');

  if (!fs.existsSync(path.join(rootDir, 'core'))) return false;
  if (!fs.existsSync(customJsPath)) return false;

  try {
    const js = fs.readFileSync(customJsPath, 'utf8');
    if (!js.includes(BEGIN_MARK) || !js.includes(END_MARK)) return false;
  } catch {
    return false;
  }

  if (fs.existsSync(configPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (cfg && cfg.enabled === false) return false;
      if (cfg && cfg.modules && cfg.modules.customJs === false) return false;
    } catch {}
  }

  return true;
}

export function createCdpInjector({
  frontendJsPath,
  frontendCssPath,
  installScriptPath,
  host = '127.0.0.1',
  port = 47621,
  mode = process.env.AG_UPDATE_PREVIEW_MODE || 'auto',
  log = () => {}
}) {
  const normalizedMode = ['standalone', 'theme-patch', 'auto'].includes(String(mode).toLowerCase())
    ? String(mode).toLowerCase()
    : 'auto';

  let payloadCache = { key: '', sig: '', script: '' };
  const attached = new Map(); // targetId -> { ws, send, port, newDocId, sig, url }
  const nonHostTargets = new Map(); // targetId -> url
  let pollTimer = null;
  let scanning = false;
  let stopped = false;

  let activeMode = normalizedMode === 'standalone' ? 'standalone' : 'auto';
  let activePort = null;
  let lastError = null;
  let lastScanAt = null;

  function loadInjectionBundle() {
    const jsStat = fs.statSync(frontendJsPath);
    const cssStat = fs.statSync(frontendCssPath);
    const cacheKey = `${jsStat.mtimeMs}:${jsStat.size}|${cssStat.mtimeMs}:${cssStat.size}|${host}:${port}`;
    if (payloadCache.key === cacheKey && payloadCache.script) {
      return payloadCache;
    }

    const startCmd = `node "${installScriptPath}" start`;
    let jsBody = fs
      .readFileSync(frontendJsPath, 'utf8')
      .replace("'__AG_UPDATE_PREVIEW_START_CMD__'", () => JSON.stringify(startCmd));
    if (port !== 47621) {
      jsBody = jsBody.replace(/http:\/\/127\.0\.0\.1:47621/g, () => `http://${host}:${port}`);
    }
    const cssBody = fs.readFileSync(frontendCssPath, 'utf8');
    const sig = crypto.createHash('sha256').update(jsBody).update('\0').update(cssBody).digest('hex').slice(0, 16);

    const script = `(function(){
  var SIG = ${JSON.stringify(sig)};
  var CSS_TEXT = ${JSON.stringify(cssBody)};
  var STYLE_ID = 'ag-update-preview-style';
  function isHost() {
    try {
      var loc = window.location;
      if (!loc || (loc.protocol !== 'http:' && loc.protocol !== 'https:') || loc.hostname !== '127.0.0.1') return false;
      if (window.__APP_CONFIG__ && window.__APP_CONFIG__.productName === 'antigravity') return true;
      if (window.electronNative && (typeof window.electronNative.setTitleBarOverlay === 'function' || typeof window.electronNative.getZoomLevel === 'function')) return true;
      if (document.querySelector('link[href*="/jetbox.css"], [data-testid="app-update-button"], [id="antigravity.agentSidePanelInputBox"]')) return true;
    } catch (e) {}
    return false;
  }
  function mount() {
    if (!document.head || !document.body) {
      document.addEventListener('DOMContentLoaded', mount, { once: true });
      return;
    }
    if (!isHost()) return;
    if (window.__agUpdatePreviewInjectorSig === SIG && document.getElementById(STYLE_ID) && typeof window.__agUpdatePreviewCleanup === 'function') {
      return;
    }
    var style = document.getElementById(STYLE_ID);
    if (!style) {
      style = document.createElement('style');
      style.id = STYLE_ID;
      document.head.appendChild(style);
    }
    style.textContent = CSS_TEXT;
    ${jsBody}
    window.__agUpdatePreviewInjectorSig = SIG;
    window.__agUpdatePreviewEject = function () {
      try { if (typeof window.__agUpdatePreviewCleanup === 'function') window.__agUpdatePreviewCleanup(); } catch (e) {}
      try { var el = document.getElementById(STYLE_ID); if (el) el.remove(); } catch (e) {}
      try { delete window.__agUpdatePreviewInjectorSig; delete window.__agUpdatePreviewEject; } catch (e) {}
    };
  }
  mount();
})();`;

    payloadCache = { key: cacheKey, sig, script };
    return payloadCache;
  }

  function detachAll() {
    for (const [, session] of attached.entries()) {
      try {
        session.ws.close();
      } catch {}
    }
    attached.clear();
  }

  async function ejectAll() {
    const tasks = [];
    for (const [, session] of attached.entries()) {
      if (!session.ws.isOpen()) continue;
      tasks.push(
        (async () => {
          try {
            if (session.newDocId) {
              await session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: session.newDocId }, 1500);
            }
            await session.send('Runtime.evaluate', { expression: EJECT_EXPR, returnByValue: true }, 1500);
          } catch {}
        })()
      );
    }
    await Promise.allSettled(tasks);
    detachAll();
    return { ejected: tasks.length };
  }

  async function attachTarget(target, cdpPort, bundle) {
    if (attached.has(target.id)) return;
    if (!target.webSocketDebuggerUrl) return;
    if (nonHostTargets.get(target.id) === target.url) return;

    let ws;
    try {
      ws = await connectWebSocket(target.webSocketDebuggerUrl, 2500);
    } catch {
      return;
    }

    let nextId = 1;
    const pending = new Map();

    const send = (method, params = {}, timeoutMs = 2500) =>
      new Promise((resolve) => {
        if (!ws.isOpen()) return resolve(null);
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve(null);
        }, timeoutMs);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        if (!ws.sendText(JSON.stringify({ id, method, params }))) {
          clearTimeout(timer);
          pending.delete(id);
          resolve(null);
        }
      });

    ws.onMessage((raw) => {
      try {
        const msg = JSON.parse(raw);
        if (msg && typeof msg.id === 'number' && pending.has(msg.id)) {
          const cb = pending.get(msg.id);
          pending.delete(msg.id);
          cb(msg);
        }
      } catch {}
    });

    ws.onClose(() => {
      for (const [, cb] of pending.entries()) cb(null);
      pending.clear();
      if (attached.get(target.id)?.ws === ws) {
        attached.delete(target.id);
      }
    });

    const probe = await send('Runtime.evaluate', { expression: HOST_PROBE_EXPR, returnByValue: true }, 2000);
    const verdict = probe?.result?.result?.value;
    if (verdict !== 'host') {
      if (verdict === 'non_host') {
        nonHostTargets.set(target.id, target.url || '');
      }
      ws.close();
      return;
    }

    await send('Page.enable', {}, 1500);
    const addRes = await send('Page.addScriptToEvaluateOnNewDocument', { source: bundle.script }, 2000);
    const evalRes = await send('Runtime.evaluate', { expression: bundle.script, returnByValue: false }, 2500);

    if (!ws.isOpen() || evalRes?.result?.exceptionDetails) {
      if (evalRes?.result?.exceptionDetails) {
        log(`CDP inject exception on target ${target.id}: ${evalRes.result.exceptionDetails.text || 'unknown'}`);
      }
      ws.close();
      return;
    }

    attached.set(target.id, {
      ws,
      send,
      port: cdpPort,
      url: target.url || '',
      sig: bundle.sig,
      newDocId: addRes?.result?.identifier || null
    });
    log(`Standalone CDP attached to Antigravity window (${target.id}) on port ${cdpPort}`);
  }

  async function syncAttachedBundle(bundle) {
    for (const [id, session] of attached.entries()) {
      if (!session.ws.isOpen()) {
        attached.delete(id);
        continue;
      }
      if (session.sig === bundle.sig) continue;
      try {
        if (session.newDocId) {
          await session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: session.newDocId }, 1500);
        }
        const addRes = await session.send('Page.addScriptToEvaluateOnNewDocument', { source: bundle.script }, 2000);
        await session.send('Runtime.evaluate', { expression: bundle.script, returnByValue: false }, 2500);
        session.newDocId = addRes?.result?.identifier || null;
        session.sig = bundle.sig;
      } catch {}
    }
  }

  function shouldRunStandalone() {
    if (normalizedMode === 'standalone') return true;
    if (normalizedMode === 'theme-patch') return false;
    return !isThemePatchActiveWithPlugin();
  }

  async function scanOnce() {
    if (stopped || scanning) return;
    scanning = true;
    lastScanAt = new Date().toISOString();
    try {
      if (!shouldRunStandalone()) {
        activeMode = 'theme-patch';
        activePort = null;
        lastError = null;
        if (attached.size > 0) detachAll();
        return;
      }

      activeMode = 'standalone';
      const ports = readDevToolsPorts();
      if (ports.length === 0) {
        activePort = null;
        lastError = null;
        if (attached.size > 0) detachAll();
        return;
      }

      const bundle = loadInjectionBundle();
      let foundPort = null;
      const liveTargetIds = new Set();

      for (const cdpPort of ports) {
        let targets;
        try {
          targets = await httpGetJson(cdpPort, '/json/list', 1800);
        } catch {
          continue;
        }
        if (!Array.isArray(targets)) continue;
        foundPort = cdpPort;

        for (const t of targets) {
          if (!t || t.type !== 'page' || !t.id || !t.webSocketDebuggerUrl) continue;
          const url = String(t.url || '');
          if (!/^https?:\/\/127\.0\.0\.1(:\d+)?(\/|$)/i.test(url)) continue;
          liveTargetIds.add(t.id);
          if (!attached.has(t.id)) {
            await attachTarget(t, cdpPort, bundle);
          }
        }
        if (foundPort) break;
      }

      for (const [id, session] of attached.entries()) {
        if (!liveTargetIds.has(id) || !session.ws.isOpen()) {
          try {
            session.ws.close();
          } catch {}
          attached.delete(id);
        }
      }

      for (const id of Array.from(nonHostTargets.keys())) {
        if (!liveTargetIds.has(id)) nonHostTargets.delete(id);
      }

      activePort = foundPort;
      lastError = null;
      await syncAttachedBundle(bundle);
    } catch (err) {
      lastError = err && err.message ? err.message : String(err);
    } finally {
      scanning = false;
    }
  }

  function start() {
    stopped = false;
    scanOnce().catch(() => {});
    pollTimer = setInterval(() => {
      scanOnce().catch(() => {});
    }, 3000);
    pollTimer.unref();
  }

  function stop() {
    stopped = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    detachAll();
  }

  function getStatus() {
    return {
      configuredMode: normalizedMode,
      activeMode,
      cdpActive: activeMode === 'standalone',
      cdpPort: activePort,
      attachedPages: attached.size,
      lastScanAt,
      lastError
    };
  }

  return { start, stop, scanOnce, ejectAll, getStatus };
}
