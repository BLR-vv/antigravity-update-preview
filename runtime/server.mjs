#!/usr/bin/env node
/**
 * Antigravity 更新预览确认插件 · 本地轻量更新日志服务
 * - 仅监听 127.0.0.1 回环地址，零第三方依赖
 * - 自动读取本地 main.log 与 antigravity-updater/pending 判断当前版本与待更新版本
 * - 自动拉取并解析官方 https://antigravity.google/docs/changelog.md (Antigravity App 章节)
 * - 合并本地 cache/translations.json 中文译文缓存，支持随时热更新
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCdpInjector } from './cdp-injector.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(PLUGIN_ROOT, 'cache');
const BUNDLED_TRANSLATIONS_PATH = path.join(__dirname, 'default-translations.json');
const TRANSLATIONS_PATH = path.join(CACHE_DIR, 'translations.json');
const CHANGELOG_CACHE_PATH = path.join(CACHE_DIR, 'changelog-cache.json');
const PID_FILE = path.join(CACHE_DIR, 'server.pid');
const LOG_FILE = path.join(CACHE_DIR, 'server.log');
const FRONTEND_JS_PATH = path.join(__dirname, 'frontend-module.js');
const FRONTEND_CSS_PATH = path.join(__dirname, 'frontend-style.css');
const INSTALL_SCRIPT_PATH = path.join(__dirname, 'install.mjs');

const HOST = '127.0.0.1';
const PORT = Number(process.env.AG_UPDATE_PREVIEW_PORT || 47621);
const CHANGELOG_URL = 'https://antigravity.google/docs/changelog.md';
const RELEASES_BASE_URL = 'https://antigravity.google/releases?tab=hub';
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 分钟缓存
const REMOTE_TRANS_TTL_MS = 15 * 60 * 1000; // 15 分钟云端译文缓存
const SERVER_VERSION = '1.1.0';
const DEFAULT_REMOTE_TRANSLATION_URLS = [
  'https://raw.githubusercontent.com/BLR-vv/antigravity-update-preview/main/runtime/default-translations.json',
  'https://cdn.jsdelivr.net/gh/BLR-vv/antigravity-update-preview@main/runtime/default-translations.json'
];
const REMOTE_TRANSLATIONS_CACHE_PATH = path.join(CACHE_DIR, 'remote-translations.json');
const USER_CONFIG_PATH = path.join(CACHE_DIR, 'config.json');

const LOOPBACK_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i;

fs.mkdirSync(CACHE_DIR, { recursive: true });

function appendLog(msg) {
  try {
    const line = `[${new Date().toISOString()}] ${msg}\n`;
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 256 * 1024) {
      const buf = fs.readFileSync(LOG_FILE);
      fs.writeFileSync(LOG_FILE, Buffer.concat([buf.subarray(-64 * 1024), Buffer.from(line, 'utf8')]));
    } else {
      fs.appendFileSync(LOG_FILE, line, 'utf8');
    }
  } catch {}
}

function getAppDataRoaming() {
  return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
}

function getAppDataLocal() {
  return process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
}

function readTailUtf8(filePath, maxBytes = 256 * 1024) {
  try {
    if (!fs.existsSync(filePath)) return '';
    const stat = fs.statSync(filePath);
    const size = stat.size;
    if (size === 0) return '';
    const readSize = Math.min(size, maxBytes);
    const start = Math.max(0, size - readSize);
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, start);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function parseSemverParts(v) {
  const cleaned = String(v || '').trim().replace(/^v/i, '');
  const [core, pre = ''] = cleaned.split('-', 2);
  const nums = core.split('.').map((n) => {
    const x = Number.parseInt(n, 10);
    return Number.isFinite(x) ? x : 0;
  });
  while (nums.length < 3) nums.push(0);
  return { nums, pre };
}

function compareSemver(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i++) {
    const na = pa.nums[i] || 0;
    const nb = pb.nums[i] || 0;
    if (na !== nb) return na > nb ? 1 : -1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre);
}

function resolveAntigravityPaths() {
  if (process.platform === 'darwin') {
    const home = os.homedir();
    const logCandidates = [
      path.join(home, 'Library', 'Logs', 'Antigravity', 'main.log'),
      path.join(home, 'Library', 'Application Support', 'Antigravity', 'logs', 'main.log')
    ];
    const mainLogPath = logCandidates.find((p) => fs.existsSync(p)) || logCandidates[0];
    const pendingDir = path.join(home, 'Library', 'Caches', 'antigravity-updater', 'pending');
    return { mainLogPath, pendingDir };
  }
  if (process.platform === 'linux') {
    const configBase = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    const cacheBase = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
    return {
      mainLogPath: path.join(configBase, 'Antigravity', 'logs', 'main.log'),
      pendingDir: path.join(cacheBase, 'antigravity-updater', 'pending')
    };
  }
  return {
    mainLogPath: path.join(getAppDataRoaming(), 'Antigravity', 'logs', 'main.log'),
    pendingDir: path.join(getAppDataLocal(), 'antigravity-updater', 'pending')
  };
}

function detectLocalUpdateState() {
  const { mainLogPath, pendingDir } = resolveAntigravityPaths();
  const updateInfoPath = path.join(pendingDir, 'update-info.json');

  const tail = readTailUtf8(mainLogPath, 384 * 1024);
  const lines = tail ? tail.split(/\r?\n/) : [];

  let lastStartIdx = -1;
  let currentVersion = null;
  let startedAt = null;

  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^\[([^\]]+)\].*Starting app \(v([0-9]+\.[0-9]+\.[0-9]+(?:-[^\s)]+)?)\)/);
    if (m) {
      lastStartIdx = i;
      startedAt = m[1];
      currentVersion = m[2];
      break;
    }
  }

  let pendingVersion = null;
  let downloadUrl = null;
  let detectedAt = null;
  let lastCheckedAt = null;
  let upToDate = false;

  const scanStart = lastStartIdx >= 0 ? lastStartIdx : 0;
  for (let i = scanStart; i < lines.length; i++) {
    const line = lines[i];
    const tsMatch = line.match(/^\[([^\]]+)\]/);
    const ts = tsMatch ? tsMatch[1] : null;

    const foundMatch = line.match(/Found version ([0-9]+\.[0-9]+\.[0-9]+(?:-[^\s)]+)?)(?:\s*\(url:\s*([^)]+)\))?/);
    if (foundMatch) {
      pendingVersion = foundMatch[1];
      if (foundMatch[2]) downloadUrl = foundMatch[2].trim();
      detectedAt = ts;
      lastCheckedAt = ts;
      upToDate = false;
      continue;
    }

    const availMatch = line.match(/\[AutoUpdater\]\s*Update available:\s*([0-9]+\.[0-9]+\.[0-9]+(?:-[^\s)]+)?)/);
    if (availMatch) {
      pendingVersion = availMatch[1];
      detectedAt = ts;
      lastCheckedAt = ts;
      upToDate = false;
      continue;
    }

    const latestMatch = line.match(/\[AutoUpdater\]\s*Up to date \(([0-9]+\.[0-9]+\.[0-9]+(?:-[^\s)]+)?)\)/);
    if (latestMatch) {
      if (!currentVersion) currentVersion = latestMatch[1];
      pendingVersion = null;
      downloadUrl = null;
      lastCheckedAt = ts;
      upToDate = true;
    }
  }

  // 检查 pending 目录中安装包是否已下载完成
  let installerReady = false;
  let installerFileName = null;
  let installerSizeBytes = null;
  let installerUpdatedAt = null;
  try {
    if (fs.existsSync(updateInfoPath)) {
      const info = JSON.parse(fs.readFileSync(updateInfoPath, 'utf8'));
      if (info && info.fileName) {
        const exePath = path.join(pendingDir, info.fileName);
        if (fs.existsSync(exePath)) {
          const st = fs.statSync(exePath);
          if (st.size > 10 * 1024 * 1024) {
            installerReady = true;
            installerFileName = info.fileName;
            installerSizeBytes = st.size;
            installerUpdatedAt = st.mtime.toISOString();
          }
        }
      }
    }
  } catch {}

  if (pendingVersion && currentVersion && compareSemver(pendingVersion, currentVersion) <= 0) {
    pendingVersion = null;
  }

  return {
    currentVersion,
    pendingVersion,
    downloadUrl,
    startedAt,
    detectedAt,
    lastCheckedAt,
    upToDate: !pendingVersion && upToDate,
    installerReady,
    installerFileName,
    installerSizeBytes,
    installerUpdatedAt
  };
}

function fetchUrlText(url, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
    execFile(
      curlBin,
      ['-sSL', '--fail', '--max-time', String(Math.max(5, Math.ceil(timeoutMs / 1000))), url],
      {
        encoding: 'utf8',
        maxBuffer: 12 * 1024 * 1024,
        windowsHide: true
      },
      async (err, stdout) => {
        if (!err && stdout && stdout.length > 200) {
          resolve(stdout);
          return;
        }
        // 回退使用 Node 原生 fetch
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), timeoutMs);
          try {
            const resp = await fetch(url, { signal: ctrl.signal });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const text = await resp.text();
            resolve(text);
          } finally {
            clearTimeout(timer);
          }
        } catch (fallbackErr) {
          reject(err || fallbackErr);
        }
      }
    );
  });
}

function parseAntigravityAppReleases(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  let startIdx = -1;
  let endIdx = lines.length;

  for (let i = 0; i < lines.length; i++) {
    if (/^##\s+Antigravity App\s*$/i.test(lines[i])) {
      startIdx = i + 1;
      break;
    }
  }
  if (startIdx < 0) return [];

  for (let i = startIdx; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) {
      endIdx = i;
      break;
    }
  }

  const sectionLines = lines.slice(startIdx, endIdx);
  const releases = [];
  let current = null;
  let mode = 'meta'; // meta | summary | improvements | fixes | other
  let currentOther = null;

  const pushRelease = () => {
    if (!current) return;
    current.summary = current.summaryLines.join(' ').replace(/\s+/g, ' ').trim();
    delete current.summaryLines;
    releases.push(current);
    current = null;
    mode = 'meta';
    currentOther = null;
  };

  for (let i = 0; i < sectionLines.length; i++) {
    const raw = sectionLines[i];
    const trimmed = raw.trim();

    // 匹配版本头：### [v2.36.0](/releases?tab=hub&version=2.36.0 "View release 2.36.0")
    const verMatch = trimmed.match(/^###\s+\[v?([0-9]+\.[0-9]+\.[0-9]+(?:-[^\]]+)?)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/i);
    if (verMatch) {
      pushRelease();
      const ver = verMatch[1];
      const href = verMatch[2];
      current = {
        version: ver,
        releaseUrl: href.startsWith('http') ? href : `https://antigravity.google${href.startsWith('/') ? '' : '/'}${href}`,
        isLatest: false,
        date: '',
        headline: '',
        summary: '',
        summaryLines: [],
        improvements: [],
        fixes: [],
        otherSections: []
      };
      mode = 'meta';
      continue;
    }

    if (!current) continue;
    if (trimmed === '---') {
      continue;
    }
    if (!trimmed) {
      continue;
    }

    if (trimmed === 'Latest' && mode === 'meta') {
      current.isLatest = true;
      continue;
    }

    // 匹配日期，如 November 27, 2026
    if (!current.date && mode === 'meta' && /^[A-Z][a-z]+\s+\d{1,2},\s+\d{4}$/.test(trimmed)) {
      current.date = trimmed;
      continue;
    }

    // 匹配版本主标题：### Floating composer...
    if (trimmed.startsWith('### ') && !current.headline) {
      current.headline = trimmed.replace(/^###\s+/, '').trim();
      mode = 'summary';
      continue;
    }

    // 匹配分类小节头：**Improvements:** / **Fixes:** / **Breaking Changes:** 等
    const secMatch = trimmed.match(/^\*\*([^*]+?):?\*\*$/);
    if (secMatch) {
      const label = secMatch[1].replace(/:$/, '').trim();
      if (/^improvements?$/i.test(label)) {
        mode = 'improvements';
        currentOther = null;
      } else if (/^fixes?$/i.test(label)) {
        mode = 'fixes';
        currentOther = null;
      } else {
        mode = 'other';
        currentOther = { title: label, items: [] };
        current.otherSections.push(currentOther);
      }
      continue;
    }

    // 列表项
    const bulletMatch = raw.match(/^\s*[-*]\s+(.*)$/);
    if (bulletMatch) {
      const itemText = bulletMatch[1].trim();
      if (mode === 'improvements') {
        current.improvements.push(itemText);
      } else if (mode === 'fixes') {
        current.fixes.push(itemText);
      } else if (mode === 'other' && currentOther) {
        currentOther.items.push(itemText);
      } else {
        current.summaryLines.push(itemText);
      }
      continue;
    }

    // 续行或正文摘要
    if (mode === 'summary' || mode === 'meta') {
      current.summaryLines.push(trimmed);
    } else if (mode === 'improvements' && current.improvements.length > 0) {
      current.improvements[current.improvements.length - 1] += ' ' + trimmed;
    } else if (mode === 'fixes' && current.fixes.length > 0) {
      current.fixes[current.fixes.length - 1] += ' ' + trimmed;
    } else if (mode === 'other' && currentOther && currentOther.items.length > 0) {
      currentOther.items[currentOther.items.length - 1] += ' ' + trimmed;
    }
  }

  pushRelease();
  return releases;
}

let memoryChangelogCache = {
  fetchedAt: 0,
  releases: []
};

function loadDiskChangelogCache() {
  try {
    if (!fs.existsSync(CHANGELOG_CACHE_PATH)) return null;
    const parsed = JSON.parse(fs.readFileSync(CHANGELOG_CACHE_PATH, 'utf8'));
    if (parsed && Array.isArray(parsed.releases) && parsed.releases.length > 0) {
      return parsed;
    }
  } catch {}
  return null;
}

function saveDiskChangelogCache(releases, fetchedAt) {
  try {
    const tmp = `${CHANGELOG_CACHE_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ fetchedAt, releases: releases.slice(0, 40) }, null, 2), 'utf8');
    fs.renameSync(tmp, CHANGELOG_CACHE_PATH);
  } catch {}
}

const cachedBundledTranslations = { mtimeMs: -1, map: {} };
const cachedUserTranslations = { mtimeMs: -1, map: {} };

function readTranslationFile(filePath, slot) {
  try {
    if (!fs.existsSync(filePath)) {
      slot.mtimeMs = -1;
      slot.map = {};
      return slot.map;
    }
    const st = fs.statSync(filePath);
    if (st.mtimeMs !== slot.mtimeMs) {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      slot.mtimeMs = st.mtimeMs;
      slot.map = raw && typeof raw === 'object' ? raw : {};
    }
    return slot.map;
  } catch {
    return slot.map || {};
  }
}

const cachedRemoteTranslations = { mtimeMs: -1, map: {} };
let remoteTransLastFetchedAt = 0;

function loadRuntimeConfig() {
  let disk = {};
  try {
    if (fs.existsSync(USER_CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, 'utf8'));
      if (parsed && typeof parsed === 'object') disk = parsed;
    }
  } catch {}

  const apiKey = String(disk.apiKey ?? process.env.AG_TRANSLATE_API_KEY ?? '').trim();
  const apiBase = String(disk.apiBase ?? process.env.AG_TRANSLATE_API_BASE ?? 'https://api.openai.com/v1')
    .trim()
    .replace(/\/+$/, '');
  const model = String(disk.model ?? process.env.AG_TRANSLATE_MODEL ?? 'gpt-4o-mini').trim();
  const provider = String(disk.provider || '').trim();
  const isLocalLlm = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(apiBase);
  const llmConfigured = Boolean(apiKey || (isLocalLlm && disk.apiBase));

  const remoteDisabled =
    disk.remoteSync === false || String(process.env.AG_UPDATE_PREVIEW_TRANSLATIONS_URL || '').toLowerCase() === 'off';
  const customUrl = String(disk.remoteTranslationsUrl || process.env.AG_UPDATE_PREVIEW_TRANSLATIONS_URL || '').trim();
  const remoteUrls = remoteDisabled
    ? []
    : customUrl && customUrl.toLowerCase() !== 'off'
    ? [customUrl]
    : DEFAULT_REMOTE_TRANSLATION_URLS;

  return {
    provider,
    apiKey,
    apiBase,
    model,
    llmConfigured,
    remoteSync: !remoteDisabled,
    remoteUrls
  };
}

function saveRuntimeConfig(patch) {
  let existing = {};
  try {
    if (fs.existsSync(USER_CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, 'utf8'));
      if (parsed && typeof parsed === 'object') existing = parsed;
    }
  } catch {}

  const next = { ...existing };
  if (typeof patch.provider === 'string') next.provider = patch.provider.trim();
  if (typeof patch.apiBase === 'string') next.apiBase = patch.apiBase.trim().replace(/\/+$/, '');
  if (typeof patch.model === 'string') next.model = patch.model.trim();
  if (typeof patch.remoteSync === 'boolean') next.remoteSync = patch.remoteSync;
  if (patch.clearApiKey === true) {
    delete next.apiKey;
  } else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
    next.apiKey = patch.apiKey.trim();
  }

  const tmp = `${USER_CONFIG_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, USER_CONFIG_PATH);
  return loadRuntimeConfig();
}

function maskApiKey(key) {
  if (!key) return '';
  if (key.length <= 8) return '****';
  return `${key.slice(0, 4)}****${key.slice(-4)}`;
}

function loadTranslations() {
  const bundled = readTranslationFile(BUNDLED_TRANSLATIONS_PATH, cachedBundledTranslations);
  const remote = readTranslationFile(REMOTE_TRANSLATIONS_CACHE_PATH, cachedRemoteTranslations);
  const user = readTranslationFile(TRANSLATIONS_PATH, cachedUserTranslations);
  return { ...bundled, ...remote, ...user };
}

function saveUserTranslation(version, entry) {
  const ver = String(version || '').trim().replace(/^v/i, '');
  if (!ver || !entry || typeof entry !== 'object') return false;
  const existingUser = { ...readTranslationFile(TRANSLATIONS_PATH, cachedUserTranslations) };
  existingUser[ver] = entry;
  const tmp = `${TRANSLATIONS_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(existingUser, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, TRANSLATIONS_PATH);
  cachedUserTranslations.mtimeMs = -1;
  cachedUserTranslations.map = existingUser;
  return true;
}

async function syncRemoteTranslations({ force = false } = {}) {
  const cfg = loadRuntimeConfig();
  if (!cfg.remoteSync || cfg.remoteUrls.length === 0) return false;
  const now = Date.now();
  if (!force && remoteTransLastFetchedAt > 0 && now - remoteTransLastFetchedAt < REMOTE_TRANS_TTL_MS) {
    return false;
  }
  remoteTransLastFetchedAt = now;

  for (const url of cfg.remoteUrls) {
    try {
      const raw = await fetchUrlText(url, 8000);
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const tmp = `${REMOTE_TRANSLATIONS_CACHE_PATH}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, REMOTE_TRANSLATIONS_CACHE_PATH);
      cachedRemoteTranslations.mtimeMs = -1;
      cachedRemoteTranslations.map = parsed;
      return true;
    } catch {}
  }
  return false;
}

const inFlightTranslations = new Map();
let lastLlmError = null;

async function autoTranslateReleaseWithLlm(release) {
  const cfg = loadRuntimeConfig();
  if (!cfg.llmConfigured || !release || !release.version) return null;
  const ver = String(release.version).trim().replace(/^v/i, '');
  if (inFlightTranslations.has(ver)) {
    return inFlightTranslations.get(ver);
  }

  const job = (async () => {
    try {
      lastLlmError = null;
      const srcPayload = {
        headline: release.headline || '',
        summary: release.summary || '',
        improvements: Array.isArray(release.improvements) ? release.improvements : [],
        fixes: Array.isArray(release.fixes) ? release.fixes : [],
        ...(Array.isArray(release.otherSections) && release.otherSections.length > 0
          ? { otherSections: release.otherSections }
          : {})
      };
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 30000);
      let respJson;
      try {
        const resp = await fetch(`${cfg.apiBase}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: cfg.model,
            temperature: 0.2,
            response_format: { type: 'json_object' },
            messages: [
              {
                role: 'system',
                content:
                  'Translate the given Google Antigravity release notes JSON into natural, accurate Simplified Chinese. Keep the exact JSON schema and array lengths, preserve inline backtick code spans and proper product/UI terms verbatim, and return ONLY valid JSON.'
              },
              { role: 'user', content: JSON.stringify(srcPayload) }
            ]
          }),
          signal: ctrl.signal
        });
        if (!resp.ok) {
          const errBody = await resp.text().catch(() => '');
          throw new Error(`HTTP ${resp.status}${errBody ? `: ${errBody.slice(0, 140)}` : ''}`);
        }
        respJson = await resp.json();
      } finally {
        clearTimeout(timer);
      }

      const content = respJson?.choices?.[0]?.message?.content;
      if (!content || typeof content !== 'string') throw new Error('Empty LLM response');
      const cleaned = content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
      const translated = JSON.parse(cleaned);
      if (!translated || typeof translated !== 'object') throw new Error('Invalid translated JSON');

      const entry = {
        source: 'llm',
        translatedAt: new Date().toISOString(),
        headline: typeof translated.headline === 'string' ? translated.headline : srcPayload.headline,
        summary: typeof translated.summary === 'string' ? translated.summary : srcPayload.summary,
        improvements: Array.isArray(translated.improvements) ? translated.improvements : srcPayload.improvements,
        fixes: Array.isArray(translated.fixes) ? translated.fixes : srcPayload.fixes,
        ...(Array.isArray(translated.otherSections) ? { otherSections: translated.otherSections } : {})
      };
      saveUserTranslation(ver, entry);
      appendLog(`LLM auto-translated v${ver} via ${cfg.model} and cached.`);
      return entry;
    } catch (err) {
      lastLlmError = err && err.message ? err.message : String(err);
      appendLog(`LLM auto-translate v${ver} failed: ${lastLlmError}`);
      return null;
    } finally {
      inFlightTranslations.delete(ver);
    }
  })();

  inFlightTranslations.set(ver, job);
  return job;
}

async function getAppReleases({ force = false } = {}) {
  const now = Date.now();
  if (!force && memoryChangelogCache.releases.length > 0 && now - memoryChangelogCache.fetchedAt < CACHE_TTL_MS) {
    return { releases: memoryChangelogCache.releases, fetchedAt: memoryChangelogCache.fetchedAt, source: 'memory-cache' };
  }

  if (!force && memoryChangelogCache.releases.length === 0) {
    const disk = loadDiskChangelogCache();
    if (disk && now - Number(disk.fetchedAt || 0) < CACHE_TTL_MS) {
      memoryChangelogCache = { fetchedAt: Number(disk.fetchedAt), releases: disk.releases };
      return { releases: disk.releases, fetchedAt: disk.fetchedAt, source: 'disk-cache' };
    }
  }

  try {
    const md = await fetchUrlText(CHANGELOG_URL, 15000);
    const releases = parseAntigravityAppReleases(md);
    if (releases.length > 0) {
      memoryChangelogCache = { fetchedAt: now, releases };
      saveDiskChangelogCache(releases, now);
      return { releases, fetchedAt: now, source: 'live' };
    }
    throw new Error('Parsed 0 releases from official changelog');
  } catch (err) {
    appendLog(`Fetch changelog failed: ${err && err.message ? err.message : String(err)}`);
    const fallback = memoryChangelogCache.releases.length > 0 ? memoryChangelogCache : loadDiskChangelogCache();
    if (fallback && fallback.releases.length > 0) {
      return {
        releases: fallback.releases,
        fetchedAt: fallback.fetchedAt || 0,
        source: 'stale-cache',
        fetchError: err && err.message ? err.message : String(err)
      };
    }
    return {
      releases: [],
      fetchedAt: 0,
      source: 'error',
      fetchError: err && err.message ? err.message : String(err)
    };
  }
}

function attachTranslation(release, transMap) {
  const zh = transMap[release.version] || transMap[`v${release.version}`] || null;
  return {
    ...release,
    zh: zh && typeof zh === 'object' ? zh : null
  };
}

async function buildUpdateInfoPayload({ force = false } = {}) {
  const local = detectLocalUpdateState();
  const changelog = await getAppReleases({ force });
  const all = changelog.releases || [];

  const latestOfficialVersion = all.length > 0 ? all[0].version : null;
  let targetVersion = local.pendingVersion;
  let inferredFromOfficial = false;

  // 若 main.log 尚未记录 pendingVersion，但官网最新版本比当前版本新，也可标注提示
  if (!targetVersion && local.currentVersion && latestOfficialVersion && compareSemver(latestOfficialVersion, local.currentVersion) > 0) {
    targetVersion = latestOfficialVersion;
    inferredFromOfficial = true;
  }

  let selected = [];
  let pendingNotYetPublished = false;

  if (targetVersion && local.currentVersion && compareSemver(targetVersion, local.currentVersion) > 0) {
    selected = all.filter(
      (r) => compareSemver(r.version, local.currentVersion) > 0 && compareSemver(r.version, targetVersion) <= 0
    );
    const hasExactTarget = selected.some((r) => compareSemver(r.version, targetVersion) === 0);
    if (!hasExactTarget) {
      pendingNotYetPublished = true;
      if (selected.length === 0) {
        selected = all.slice(0, 2);
      }
    }
  } else if (targetVersion) {
    const exact = all.find((r) => compareSemver(r.version, targetVersion) === 0);
    if (exact) {
      selected = [exact];
    } else {
      pendingNotYetPublished = true;
      selected = all.slice(0, 2);
    }
  } else {
    selected = all.slice(0, 3);
  }

  const runtimeCfg = loadRuntimeConfig();
  let transMap = loadTranslations();
  const hasMissing = selected.some((r) => !transMap[r.version] && !transMap[`v${r.version}`]);
  if (hasMissing && runtimeCfg.remoteSync) {
    const synced = await syncRemoteTranslations({ force });
    if (synced) {
      transMap = loadTranslations();
    }
  }

  if (runtimeCfg.llmConfigured && selected.length > 0) {
    const missing = selected
      .filter((r) => !transMap[r.version] && !transMap[`v${r.version}`])
      .slice(0, 3);
    if (missing.length > 0) {
      const translatedEntries = await Promise.all(missing.map((r) => autoTranslateReleaseWithLlm(r)));
      for (let i = 0; i < missing.length; i++) {
        if (translatedEntries[i]) {
          transMap[missing[i].version] = translatedEntries[i];
        }
      }
    }
  }

  const releases = selected.map((r) => attachTranslation(r, transMap));
  const releasePageUrl = targetVersion
    ? `${RELEASES_BASE_URL}&version=${encodeURIComponent(targetVersion)}`
    : RELEASES_BASE_URL;

  return {
    ok: true,
    serverVersion: SERVER_VERSION,
    local,
    targetVersion,
    inferredFromOfficial,
    latestOfficialVersion,
    pendingNotYetPublished,
    releasePageUrl,
    changelogUrl: 'https://antigravity.google/docs/changelog',
    changelogSource: changelog.source,
    changelogFetchedAt: changelog.fetchedAt,
    fetchError: changelog.fetchError || null,
    translationConfig: {
      llmConfigured: runtimeCfg.llmConfigured,
      provider: runtimeCfg.provider || '',
      apiBase: runtimeCfg.apiBase,
      model: runtimeCfg.model,
      apiKeyMasked: maskApiKey(runtimeCfg.apiKey),
      remoteSync: runtimeCfg.remoteSync,
      lastLlmError
    },
    releases
  };
}

let lastClientPing = null;

function isAllowedOrigin(origin) {
  if (!origin) return true;
  return LOOPBACK_ORIGIN_RE.test(String(origin).trim());
}

function sendJson(res, status, data, origin) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  };
  if (origin && isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Private-Network'] = 'true';
    headers['Vary'] = 'Origin';
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let len = 0;
    req.on('data', (chunk) => {
      len += chunk.length;
      if (len > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (origin && !isAllowedOrigin(origin)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden origin');
    return;
  }

  if (req.method === 'OPTIONS') {
    const headers = {
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '600'
    };
    if (origin) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Access-Control-Allow-Private-Network'] = 'true';
      headers['Vary'] = 'Origin';
    }
    res.writeHead(204, headers);
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const pathname = parsedUrl.pathname;

  try {
    if (req.method === 'GET' && pathname === '/health') {
      const local = detectLocalUpdateState();
      sendJson(
        res,
        200,
        {
          ok: true,
          service: 'antigravity-update-preview',
          version: SERVER_VERSION,
          pid: process.pid,
          port: PORT,
          uptimeSec: Math.round(process.uptime()),
          injector: cdpInjector.getStatus(),
          local,
          lastClientPing
        },
        origin
      );
      return;
    }

    if (req.method === 'GET' && pathname === '/api/update-info') {
      const force = parsedUrl.searchParams.get('force') === '1' || parsedUrl.searchParams.get('force') === 'true';
      const payload = await buildUpdateInfoPayload({ force });
      sendJson(res, 200, payload, origin);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/client-ping') {
      const body = await readJsonBody(req, 64 * 1024);
      lastClientPing = {
        receivedAt: new Date().toISOString(),
        origin: origin || null,
        ...body
      };
      sendJson(res, 200, { ok: true }, origin);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/config') {
      const cfg = loadRuntimeConfig();
      sendJson(
        res,
        200,
        {
          ok: true,
          config: {
            provider: cfg.provider,
            apiBase: cfg.apiBase,
            model: cfg.model,
            llmConfigured: cfg.llmConfigured,
            apiKeyMasked: maskApiKey(cfg.apiKey),
            remoteSync: cfg.remoteSync
          }
        },
        origin
      );
      return;
    }

    if (req.method === 'POST' && pathname === '/api/save-config') {
      const body = await readJsonBody(req, 64 * 1024);
      const next = saveRuntimeConfig(body || {});
      sendJson(
        res,
        200,
        {
          ok: true,
          config: {
            provider: next.provider,
            apiBase: next.apiBase,
            model: next.model,
            llmConfigured: next.llmConfigured,
            apiKeyMasked: maskApiKey(next.apiKey),
            remoteSync: next.remoteSync
          }
        },
        origin
      );
      return;
    }

    if (req.method === 'POST' && pathname === '/api/save-translation') {
      const body = await readJsonBody(req, 512 * 1024);
      const ver = String(body.version || '').trim().replace(/^v/i, '');
      const entry = body.translation;
      if (!ver || !entry || typeof entry !== 'object') {
        sendJson(res, 400, { ok: false, error: 'Missing version or translation object' }, origin);
        return;
      }
      saveUserTranslation(ver, entry);
      sendJson(res, 200, { ok: true, version: ver }, origin);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/eject-frontend') {
      const resData = await cdpInjector.ejectAll();
      sendJson(res, 200, { ok: true, ...resData }, origin);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/shutdown') {
      sendJson(res, 200, { ok: true, shuttingDown: true, pid: process.pid }, origin);
      setTimeout(() => shutdown(0), 100);
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' }, origin);
  } catch (err) {
    appendLog(`Request error on ${pathname}: ${err && err.stack ? err.stack : String(err)}`);
    sendJson(res, 500, { ok: false, error: err && err.message ? err.message : String(err) }, origin);
  }
});

function cleanupPidFile() {
  try {
    if (fs.existsSync(PID_FILE)) {
      const saved = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
      if (saved === process.pid) fs.unlinkSync(PID_FILE);
    }
  } catch {}
}

const cdpInjector = createCdpInjector({
  frontendJsPath: FRONTEND_JS_PATH,
  frontendCssPath: FRONTEND_CSS_PATH,
  installScriptPath: INSTALL_SCRIPT_PATH,
  host: HOST,
  port: PORT,
  log: appendLog
});

function shutdown(code = 0) {
  try {
    cdpInjector.stop();
  } catch {}
  cleanupPidFile();
  try {
    server.close(() => process.exit(code));
    setTimeout(() => process.exit(code), 500).unref();
  } catch {
    process.exit(code);
  }
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('exit', cleanupPidFile);

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    appendLog(`Port ${PORT} already in use; exiting duplicate instance.`);
    process.exit(0);
  }
  appendLog(`Server error: ${err && err.message ? err.message : String(err)}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  try {
    fs.writeFileSync(PID_FILE, String(process.pid), 'utf8');
  } catch {}
  appendLog(`Started antigravity-update-preview server v${SERVER_VERSION} on http://${HOST}:${PORT} (PID ${process.pid})`);
  cdpInjector.start();
  // 启动后异步预热更新日志与待更新版本的中文译文缓存，让首次点击更新按钮秒开
  buildUpdateInfoPayload({ force: false }).catch(() => {});
});
