#!/usr/bin/env node
/**
 * Antigravity 更新预览确认插件 · 生命周期管理 CLI
 * - 默认开箱独立运行（零外部插件依赖）：内置 CDP 注入器 + 自动快捷方式参数修补
 * - 若检测到本机已安装 theme-patch，自动无缝挂载至 theme-patch/user/ 避免重复连接
 * 支持子命令：install | relaunch | start | stop | restart | status | info | sync-frontend | uninstall
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(PLUGIN_ROOT, 'cache');
const SERVER_SCRIPT = path.join(__dirname, 'server.mjs');
const FRONTEND_JS_SRC = path.join(__dirname, 'frontend-module.js');
const FRONTEND_CSS_SRC = path.join(__dirname, 'frontend-style.css');
const VBS_LAUNCHER = path.join(CACHE_DIR, 'StartUpdatePreviewDaemon.vbs');
const LEGACY_VBS_LAUNCHER = path.join(__dirname, 'StartUpdatePreviewDaemon.vbs');
const PATCHED_SHORTCUTS_FILE = path.join(CACHE_DIR, 'patched-shortcuts.json');
const PID_FILE = path.join(CACHE_DIR, 'server.pid');

const THEME_USER_DIR =
  process.env.AG_THEME_PATCH_USER_DIR ||
  path.join(os.homedir(), '.gemini', 'antigravity', 'theme-patch', 'user');
const USER_CUSTOM_JS = path.join(THEME_USER_DIR, 'custom.js');
const USER_CUSTOM_CSS = path.join(THEME_USER_DIR, 'custom.css');
const USER_CONFIG_JSON = path.join(THEME_USER_DIR, 'config.json');

const HOST = '127.0.0.1';
const PORT = Number(process.env.AG_UPDATE_PREVIEW_PORT || 47621);
const TASK_NAME = 'AntigravityUpdatePreviewDaemon';
const CONFIGURED_MODE = ['standalone', 'theme-patch', 'auto'].includes(
  String(process.env.AG_UPDATE_PREVIEW_MODE || 'auto').toLowerCase()
)
  ? String(process.env.AG_UPDATE_PREVIEW_MODE || 'auto').toLowerCase()
  : 'auto';

const BEGIN_MARK = '/* === BEGIN antigravity-update-preview === */';
const END_MARK = '/* === END antigravity-update-preview === */';

function httpRequest(method, urlPath, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: HOST, port: PORT, path: urlPath, method, timeout: timeoutMs },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, json: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode, text: data });
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.end();
  });
}

async function checkHealth() {
  try {
    const res = await httpRequest('GET', '/health', 1500);
    if (res.status === 200 && res.json && res.json.ok) {
      return res.json;
    }
  } catch {}
  return null;
}

function runPowerShell(script, timeout = 8000) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    windowsHide: true,
    timeout
  });
}

function upsertMarkedBlock(filePath, contentBody) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const block = `${BEGIN_MARK}\n${contentBody.trim()}\n${END_MARK}`;
  const regex = new RegExp(
    `\\r?\\n?${BEGIN_MARK.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${END_MARK.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\r?\\n?`,
    'g'
  );
  const cleaned = existing.replace(regex, '\n').trimEnd();
  const next = cleaned ? `${cleaned}\n\n${block}\n` : `${block}\n`;
  fs.writeFileSync(filePath, next, 'utf8');
}

function removeMarkedBlock(filePath) {
  if (!fs.existsSync(filePath)) return false;
  const existing = fs.readFileSync(filePath, 'utf8');
  const regex = new RegExp(
    `\\r?\\n?${BEGIN_MARK.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${END_MARK.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\r?\\n?`,
    'g'
  );
  if (!regex.test(existing)) return false;
  const cleaned = existing.replace(regex, '\n').trimEnd() + '\n';
  fs.writeFileSync(filePath, cleaned, 'utf8');
  return true;
}

function hasMarkedBlock(filePath) {
  if (!fs.existsSync(filePath)) return false;
  const raw = fs.readFileSync(filePath, 'utf8');
  return raw.includes(BEGIN_MARK) && raw.includes(END_MARK);
}

function detectThemePatch() {
  const themePatchRoot = path.dirname(THEME_USER_DIR);
  const installed = fs.existsSync(path.join(themePatchRoot, 'core'));
  return { installed, userDir: THEME_USER_DIR };
}

function resolveInstallMode() {
  const tp = detectThemePatch();
  if (CONFIGURED_MODE === 'standalone') return { mode: 'standalone', themePatchInstalled: tp.installed };
  if (CONFIGURED_MODE === 'theme-patch') return { mode: 'theme-patch', themePatchInstalled: tp.installed };
  return { mode: tp.installed ? 'theme-patch' : 'standalone', themePatchInstalled: tp.installed };
}

function syncThemePatchFrontend() {
  const startCmd = `node "${__filename}" start`;
  let jsBody = fs
    .readFileSync(FRONTEND_JS_SRC, 'utf8')
    .replace("'__AG_UPDATE_PREVIEW_START_CMD__'", () => JSON.stringify(startCmd));
  if (PORT !== 47621) {
    jsBody = jsBody.replace(/http:\/\/127\.0\.0\.1:47621/g, () => `http://${HOST}:${PORT}`);
  }
  const cssBody = fs.readFileSync(FRONTEND_CSS_SRC, 'utf8');
  upsertMarkedBlock(USER_CUSTOM_JS, jsBody);
  upsertMarkedBlock(USER_CUSTOM_CSS, cssBody);

  // 确保 theme-patch/user/config.json 开启 customJs / customCss
  if (fs.existsSync(USER_CONFIG_JSON)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(USER_CONFIG_JSON, 'utf8'));
      let changed = false;
      cfg.modules = cfg.modules || {};
      if (cfg.modules.customJs !== true) {
        cfg.modules.customJs = true;
        changed = true;
      }
      if (cfg.modules.customCss !== true) {
        cfg.modules.customCss = true;
        changed = true;
      }
      if (changed) {
        fs.writeFileSync(USER_CONFIG_JSON, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      }
    } catch {}
  }
  return {
    mode: 'theme-patch',
    jsPath: USER_CUSTOM_JS,
    cssPath: USER_CUSTOM_CSS
  };
}

function loadPatchedShortcuts() {
  try {
    if (!fs.existsSync(PATCHED_SHORTCUTS_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(PATCHED_SHORTCUTS_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function savePatchedShortcuts(items) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  if (!items || items.length === 0) {
    try {
      if (fs.existsSync(PATCHED_SHORTCUTS_FILE)) fs.unlinkSync(PATCHED_SHORTCUTS_FILE);
    } catch {}
    return;
  }
  fs.writeFileSync(PATCHED_SHORTCUTS_FILE, JSON.stringify(Array.from(new Set(items)), null, 2) + '\n', 'utf8');
}

function patchShortcutsForStandalone() {
  if (process.platform === 'win32') {
    const ps = `
$wsh = New-Object -ComObject WScript.Shell
$dirs = @(
  [Environment]::GetFolderPath('Desktop'),
  [Environment]::GetFolderPath('CommonDesktopDirectory'),
  (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'),
  (Join-Path $env:ProgramData 'Microsoft\\Windows\\Start Menu\\Programs'),
  (Join-Path $env:APPDATA 'Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar')
) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -Unique

$patched = @()
$already = @()
$failed = @()

foreach ($d in $dirs) {
  Get-ChildItem -LiteralPath $d -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue | ForEach-Object {
    try {
      $sc = $wsh.CreateShortcut($_.FullName)
      $target = [string]$sc.TargetPath
      if (-not $target) { return }
      $leaf = [IO.Path]::GetFileName($target)
      if ($leaf -ine 'Antigravity.exe') { return }
      $argsStr = [string]$sc.Arguments
      if ($argsStr -match '(?i)--remote-debugging-port') {
        $already += $_.FullName
        return
      }
      $sc.Arguments = if ($argsStr.Trim()) { "$($argsStr.Trim()) --remote-debugging-port=0" } else { '--remote-debugging-port=0' }
      $sc.Save()
      $patched += $_.FullName
    } catch {
      $failed += $_.FullName
    }
  }
}

[PSCustomObject]@{
  patched = @($patched)
  already = @($already)
  failed = @($failed)
} | ConvertTo-Json -Compress
`;
    const res = runPowerShell(ps, 12000);
    if (res.status !== 0) {
      return { ok: false, error: (res.stderr || res.stdout || 'PowerShell error').trim() };
    }
    try {
      const parsed = JSON.parse(String(res.stdout || '{}').trim() || '{}');
      const patchedList = Array.isArray(parsed.patched) ? parsed.patched : parsed.patched ? [parsed.patched] : [];
      const alreadyList = Array.isArray(parsed.already) ? parsed.already : parsed.already ? [parsed.already] : [];
      const failedList = Array.isArray(parsed.failed) ? parsed.failed : parsed.failed ? [parsed.failed] : [];
      if (patchedList.length > 0) {
        savePatchedShortcuts([...loadPatchedShortcuts(), ...patchedList]);
      }
      return {
        ok: true,
        patchedCount: patchedList.length,
        alreadyCount: alreadyList.length,
        failedCount: failedList.length
      };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  }

  if (process.platform === 'linux') {
    const userAppsDir = path.join(os.homedir(), '.local', 'share', 'applications');
    const userDesktop = path.join(userAppsDir, 'antigravity.desktop');
    const sysDesktop = '/usr/share/applications/antigravity.desktop';
    const src = fs.existsSync(userDesktop) ? userDesktop : fs.existsSync(sysDesktop) ? sysDesktop : null;
    if (!src) return { ok: true, patchedCount: 0, alreadyCount: 0 };
    try {
      const content = fs.readFileSync(src, 'utf8');
      if (/--remote-debugging-port/.test(content)) {
        return { ok: true, patchedCount: 0, alreadyCount: 1 };
      }
      const next = content.replace(/^Exec=(.+)$/gm, (line) =>
        /--remote-debugging-port/.test(line) ? line : `${line} --remote-debugging-port=0`
      );
      fs.mkdirSync(userAppsDir, { recursive: true });
      fs.writeFileSync(userDesktop, next, 'utf8');
      savePatchedShortcuts([...loadPatchedShortcuts(), userDesktop]);
      return { ok: true, patchedCount: 1, alreadyCount: 0 };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  }

  return {
    ok: true,
    skipped: true,
    reason: 'macOS apps do not use .lnk shortcuts; launch via "node runtime/install.mjs relaunch" to start with --remote-debugging-port=0.'
  };
}

function unpatchShortcuts() {
  const recorded = loadPatchedShortcuts();
  if (recorded.length === 0) return { revertedCount: 0 };

  if (process.platform === 'win32') {
    const listJson = JSON.stringify(recorded);
    const ps = `
$wsh = New-Object -ComObject WScript.Shell
$paths = '${listJson.replace(/'/g, "''")}' | ConvertFrom-Json
$reverted = 0
foreach ($p in $paths) {
  if (-not (Test-Path -LiteralPath $p)) { continue }
  try {
    $sc = $wsh.CreateShortcut($p)
    $orig = [string]$sc.Arguments
    $clean = ($orig -replace '(?i)(^|\\s)--remote-debugging-port(=\\d+)?(?=\\s|$)', ' ').Trim()
    if ($clean -ne $orig) {
      $sc.Arguments = $clean
      $sc.Save()
      $reverted++
    }
  } catch {}
}
Write-Output $reverted
`;
    const res = runPowerShell(ps, 10000);
    savePatchedShortcuts([]);
    return { revertedCount: Number.parseInt(String(res.stdout || '0').trim(), 10) || 0 };
  }

  if (process.platform === 'linux') {
    let reverted = 0;
    for (const file of recorded) {
      try {
        if (!fs.existsSync(file)) continue;
        const orig = fs.readFileSync(file, 'utf8');
        const clean = orig.replace(/(^|\s)--remote-debugging-port(=\d+)?(?=\s|$)/g, '');
        if (clean !== orig) {
          fs.writeFileSync(file, clean, 'utf8');
          reverted++;
        }
      } catch {}
    }
    savePatchedShortcuts([]);
    return { revertedCount: reverted };
  }

  savePatchedShortcuts([]);
  return { revertedCount: 0 };
}

function detectAntigravityProcess() {
  if (process.platform === 'win32') {
    const ps = `
$procs = Get-CimInstance Win32_Process -Filter "Name = 'Antigravity.exe'" -ErrorAction SilentlyContinue |
  Where-Object { [string]$_.CommandLine -notmatch '--type=' }
$list = @()
foreach ($p in $procs) {
  $cmd = [string]$p.CommandLine
  $list += [PSCustomObject]@{
    pid = [int]$p.ProcessId
    exePath = [string]$p.ExecutablePath
    hasCdpFlag = ($cmd -match '(?i)--remote-debugging-port(?:=|\\s|$)')
  }
}
[PSCustomObject]@{
  running = ($list.Count -gt 0)
  hasCdpFlag = (($list | Where-Object { $_.hasCdpFlag }).Count -gt 0)
  exePath = if ($list.Count -gt 0) { $list[0].exePath } else { '' }
  pids = @($list | ForEach-Object { $_.pid })
} | ConvertTo-Json -Compress
`;
    const res = runPowerShell(ps, 6000);
    if (res.status === 0) {
      try {
        const parsed = JSON.parse(String(res.stdout || '{}').trim() || '{}');
        return {
          running: Boolean(parsed.running),
          hasCdpFlag: Boolean(parsed.hasCdpFlag),
          exePath: parsed.exePath || '',
          pids: Array.isArray(parsed.pids) ? parsed.pids : parsed.pids ? [parsed.pids] : []
        };
      } catch {}
    }
    return { running: false, hasCdpFlag: false, exePath: '', pids: [] };
  }

  try {
    const res = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', timeout: 4000 });
    const lines = String(res.stdout || '').split(/\r?\n/);
    let running = false;
    let hasCdpFlag = false;
    const pids = [];
    for (const line of lines) {
      if (!/Antigravity/i.test(line) || /--type=|update-preview|theme-patch|grep/i.test(line)) continue;
      const m = line.trim().match(/^(\d+)\s+(.*)$/);
      if (!m) continue;
      running = true;
      pids.push(Number(m[1]));
      if (/--remote-debugging-port(?:=|\s|$)/.test(m[2])) hasCdpFlag = true;
    }
    return { running, hasCdpFlag, exePath: '', pids };
  } catch {
    return { running: false, hasCdpFlag: false, exePath: '', pids: [] };
  }
}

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

async function checkDevToolsActive() {
  for (const file of resolveDevToolsPortFiles()) {
    try {
      if (!fs.existsSync(file)) continue;
      const firstLine = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/)[0] || '';
      const cdpPort = Number.parseInt(firstLine.trim(), 10);
      if (!Number.isFinite(cdpPort) || cdpPort <= 0 || cdpPort >= 65536) continue;
      const ok = await new Promise((resolve) => {
        const req = http.request(
          { host: '127.0.0.1', port: cdpPort, path: '/json/version', method: 'GET', timeout: 1000 },
          (res) => {
            res.resume();
            resolve(res.statusCode === 200);
          }
        );
        req.on('error', () => resolve(false));
        req.on('timeout', () => {
          req.destroy();
          resolve(false);
        });
        req.end();
      });
      if (ok) return { cdpReady: true, cdpPort };
    } catch {}
  }
  return { cdpReady: false, cdpPort: null };
}

function findAntigravityExecutable(knownPath = '') {
  if (knownPath && fs.existsSync(knownPath)) return knownPath;
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const candidates = [
      path.join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'),
      process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Antigravity', 'Antigravity.exe') : ''
    ].filter(Boolean);
    return candidates.find((p) => fs.existsSync(p)) || '';
  }
  if (process.platform === 'darwin') {
    const candidates = ['/Applications/Antigravity.app', path.join(os.homedir(), 'Applications', 'Antigravity.app')];
    return candidates.find((p) => fs.existsSync(p)) || '';
  }
  const which = spawnSync('which', ['antigravity'], { encoding: 'utf8', timeout: 3000 });
  return which.status === 0 ? String(which.stdout || '').trim() : '';
}

async function relaunchAntigravity() {
  const proc = detectAntigravityProcess();
  const exePath = findAntigravityExecutable(proc.exePath);
  if (!exePath) {
    return { ok: false, error: '未找到 Antigravity 可执行文件路径，请手动以 --remote-debugging-port=0 参数重启客户端。' };
  }

  if (proc.running) {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/IM', 'Antigravity.exe', '/T'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
    } else if (process.platform === 'darwin') {
      spawnSync('osascript', ['-e', 'tell application "Antigravity" to quit'], { encoding: 'utf8', timeout: 4000 });
    } else {
      for (const pid of proc.pids) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {}
      }
    }

    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 300));
      if (!detectAntigravityProcess().running) break;
    }

    if (process.platform === 'win32' && detectAntigravityProcess().running) {
      spawnSync('taskkill', ['/IM', 'Antigravity.exe', '/F', '/T'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
      await new Promise((r) => setTimeout(r, 600));
    }
  }

  if (process.platform === 'darwin') {
    spawnSync('/usr/bin/open', ['-a', exePath, '--args', '--remote-debugging-port=0'], {
      encoding: 'utf8',
      timeout: 5000
    });
  } else {
    const child = spawn(exePath, ['--remote-debugging-port=0'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    });
    child.unref();
  }

  await startServer();
  let attached = false;
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const h = await checkHealth();
    if (h?.injector?.attachedPages > 0 || h?.lastClientPing) {
      attached = true;
      break;
    }
  }
  return { ok: true, relaunched: true, attached };
}

function writeVbsLauncher() {
  fs.mkdirSync(path.dirname(VBS_LAUNCHER), { recursive: true });
  const nodeExe = process.execPath.replace(/"/g, '""');
  const scriptPath = SERVER_SCRIPT.replace(/"/g, '""');
  const vbs = [
    '\uFEFFSet fso = CreateObject("Scripting.FileSystemObject")',
    'Set WshShell = CreateObject("WScript.Shell")',
    `nodeBin = "${nodeExe}"`,
    'If Not fso.FileExists(nodeBin) Then nodeBin = "node"',
    `WshShell.Run """" & nodeBin & """ ""${scriptPath}""", 0, False`,
    ''
  ].join('\r\n');
  fs.writeFileSync(VBS_LAUNCHER, vbs, 'utf16le');
  try {
    if (fs.existsSync(LEGACY_VBS_LAUNCHER)) fs.unlinkSync(LEGACY_VBS_LAUNCHER);
  } catch {}
  return VBS_LAUNCHER;
}

function xmlEscape(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function getStartupVbsPath() {
  return path.join(
    process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    'Startup',
    'AntigravityUpdatePreviewDaemon.vbs'
  );
}

function installAutostart() {
  if (process.platform !== 'win32') {
    return {
      ok: true,
      skipped: true,
      reason: 'Autostart auto-registration is Windows-only; background daemon can be started via "node runtime/install.mjs start".'
    };
  }
  writeVbsLauncher();

  let userAuthor =
    (process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\` : '') +
    (process.env.USERNAME || os.userInfo().username);
  let userSid = '';
  try {
    const who = spawnSync('whoami', ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000
    });
    if (who.status === 0) {
      const m = String(who.stdout || '').trim().match(/^"([^"]+)","(S-1-[^"]+)"/);
      if (m) {
        userAuthor = m[1];
        userSid = m[2];
      }
    }
  } catch {}

  const principalId = userSid || userAuthor;
  const sddl = `D:(A;;FA;;;BA)(A;;FA;;;SY)(A;;FA;;;IU)${userSid ? `(A;;FA;;;${userSid})` : ''}S:(ML;;NW;;;ME)`;
  const taskXml = [
    '\uFEFF<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    `    <Author>${xmlEscape(userAuthor)}</Author>`,
    `    <URI>\\${xmlEscape(TASK_NAME)}</URI>`,
    `    <SecurityDescriptor>${xmlEscape(sddl)}</SecurityDescriptor>`,
    '  </RegistrationInfo>',
    '  <Principals>',
    '    <Principal id="Author">',
    `      <UserId>${xmlEscape(principalId)}</UserId>`,
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <Enabled>true</Enabled>',
    '    <UseUnifiedSchedulingEngine>true</UseUnifiedSchedulingEngine>',
    '  </Settings>',
    '  <Triggers>',
    '    <LogonTrigger>',
    '      <Enabled>true</Enabled>',
    `      <UserId>${xmlEscape(principalId)}</UserId>`,
    '    </LogonTrigger>',
    '  </Triggers>',
    '  <Actions Context="Author">',
    '    <Exec>',
    '      <Command>wscript.exe</Command>',
    `      <Arguments>//B //NoLogo &quot;${xmlEscape(VBS_LAUNCHER)}&quot;</Arguments>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    ''
  ].join('\r\n');

  const tmpXml = path.join(os.tmpdir(), `ag-update-preview-task-${process.pid}.xml`);
  try {
    fs.writeFileSync(tmpXml, taskXml, 'utf16le');
    const res = spawnSync('schtasks', ['/Create', '/TN', TASK_NAME, '/XML', tmpXml, '/F'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 6000
    });
    if (res.status === 0) {
      try {
        const startupVbs = getStartupVbsPath();
        if (fs.existsSync(startupVbs)) fs.unlinkSync(startupVbs);
      } catch {}
      return { ok: true, method: 'schtasks', taskName: TASK_NAME };
    }
  } catch {
  } finally {
    try {
      if (fs.existsSync(tmpXml)) fs.unlinkSync(tmpXml);
    } catch {}
  }

  try {
    const dst = getStartupVbsPath();
    fs.copyFileSync(VBS_LAUNCHER, dst);
    return { ok: true, method: 'startup-folder', path: dst };
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'Failed to register autostart' };
  }
}

function removeAutostart() {
  if (process.platform !== 'win32') return;
  try {
    spawnSync('schtasks', ['/delete', '/tn', TASK_NAME, '/f'], { encoding: 'utf8', windowsHide: true });
  } catch {}
  for (const file of [getStartupVbsPath(), VBS_LAUNCHER, LEGACY_VBS_LAUNCHER]) {
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch {}
  }
}

async function startServer() {
  const existing = await checkHealth();
  if (existing) return { started: false, alreadyRunning: true, health: existing };

  fs.mkdirSync(CACHE_DIR, { recursive: true });
  if (process.platform === 'win32') {
    writeVbsLauncher();
  }

  let launchedViaTask = false;
  if (process.platform === 'win32') {
    const runRes = spawnSync('schtasks', ['/Run', '/TN', TASK_NAME], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000
    });
    if (runRes.status === 0) {
      launchedViaTask = true;
    }
  }

  if (!launchedViaTask) {
    const child = spawn(process.execPath, [SERVER_SCRIPT], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    child.unref();
  }

  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 150));
    const h = await checkHealth();
    if (h) return { started: true, alreadyRunning: false, launchedViaTask, health: h };
  }
  return { started: false, alreadyRunning: false, launchedViaTask, error: 'Server failed to become healthy within 3.75s' };
}

async function stopServer({ eject = false } = {}) {
  if (eject) {
    try {
      await httpRequest('POST', '/api/eject-frontend', 2500);
    } catch {}
  }
  try {
    await httpRequest('POST', '/api/shutdown', 1500);
    await new Promise((r) => setTimeout(r, 300));
  } catch {}
  try {
    if (fs.existsSync(PID_FILE)) {
      const pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {}
      }
      try {
        fs.unlinkSync(PID_FILE);
      } catch {}
    }
  } catch {}
  const stillUp = await checkHealth();
  return { stopped: !stillUp };
}

async function main() {
  const cmd = (process.argv[2] || 'status').toLowerCase();

  if (cmd === 'install') {
    const { mode, themePatchInstalled } = resolveInstallMode();
    let frontend;
    let shortcuts = null;

    if (mode === 'theme-patch') {
      frontend = syncThemePatchFrontend();
    } else {
      shortcuts = patchShortcutsForStandalone();
      frontend = {
        mode: 'standalone',
        builtinCdpInjector: true,
        shortcuts
      };
    }

    const autostart = installAutostart();
    const server = await startServer();
    const proc = detectAntigravityProcess();
    const cdpProbe = await checkDevToolsActive();
    const cdpReady = cdpProbe.cdpReady || proc.hasCdpFlag;

    let nextStep = null;
    if (mode === 'standalone' && proc.running && !cdpReady) {
      nextStep =
        '检测到当前运行中的 Antigravity 未开启 --remote-debugging-port。下次通过快捷方式重启客户端将自动生效，或现在运行 "node runtime/install.mjs relaunch" 立即重启并挂载弹窗。';
    }

    console.log(
      JSON.stringify(
        {
          ok: Boolean(server.health),
          command: 'install',
          mode,
          themePatchInstalled,
          frontend,
          autostart,
          antigravity: { running: proc.running, cdpReady, cdpPort: cdpProbe.cdpPort },
          ...(nextStep ? { nextStep } : {}),
          server
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === 'relaunch') {
    const res = await relaunchAntigravity();
    console.log(JSON.stringify({ command: 'relaunch', ...res }, null, 2));
    return;
  }

  if (cmd === 'sync-frontend') {
    const { mode } = resolveInstallMode();
    if (mode === 'theme-patch') {
      const frontend = syncThemePatchFrontend();
      console.log(JSON.stringify({ ok: true, command: 'sync-frontend', frontend }, null, 2));
    } else {
      const shortcuts = patchShortcutsForStandalone();
      console.log(
        JSON.stringify(
          { ok: true, command: 'sync-frontend', mode: 'standalone', note: '独立模式下内置 CDP 注入器会自动热重载前端文件', shortcuts },
          null,
          2
        )
      );
    }
    return;
  }

  if (cmd === 'start') {
    const server = await startServer();
    console.log(JSON.stringify({ ok: Boolean(server.health), command: 'start', server }, null, 2));
    return;
  }

  if (cmd === 'stop') {
    const res = await stopServer();
    console.log(JSON.stringify({ ok: res.stopped, command: 'stop', ...res }, null, 2));
    return;
  }

  if (cmd === 'restart') {
    await stopServer();
    const server = await startServer();
    console.log(JSON.stringify({ ok: Boolean(server.health), command: 'restart', server }, null, 2));
    return;
  }

  if (cmd === 'info') {
    const force = process.argv.includes('--force') || process.argv.includes('-f');
    const res = await httpRequest('GET', `/api/update-info${force ? '?force=1' : ''}`, 25000);
    console.log(JSON.stringify(res.json ?? { ok: false, status: res.status, text: res.text }, null, 2));
    return;
  }

  if (cmd === 'uninstall') {
    const stopRes = await stopServer({ eject: true });
    removeAutostart();
    const jsRemoved = removeMarkedBlock(USER_CUSTOM_JS);
    const cssRemoved = removeMarkedBlock(USER_CUSTOM_CSS);
    const shortcuts = unpatchShortcuts();
    console.log(
      JSON.stringify({ ok: true, command: 'uninstall', ...stopRes, jsRemoved, cssRemoved, shortcuts }, null, 2)
    );
    return;
  }

  // status
  const health = await checkHealth();
  const { mode, themePatchInstalled } = resolveInstallMode();
  const proc = detectAntigravityProcess();
  const cdpProbe = await checkDevToolsActive();
  const cdpReady = cdpProbe.cdpReady || proc.hasCdpFlag || Boolean(health?.injector?.attachedPages > 0);
  let nextStep = null;
  if (!health) {
    nextStep = '本地服务未启动，请运行 "node runtime/install.mjs install" 或 "node runtime/install.mjs start"。';
  } else if (mode === 'standalone' && proc.running && !cdpReady) {
    nextStep =
      '当前 Antigravity 未携带 --remote-debugging-port 启动，内置弹窗尚未注入。请重启 Antigravity 或运行 "node runtime/install.mjs relaunch"。';
  }

  console.log(
    JSON.stringify(
      {
        ok: Boolean(health),
        command: 'status',
        mode,
        port: PORT,
        themePatchInstalled,
        frontendInjected:
          mode === 'theme-patch'
            ? {
                customJs: hasMarkedBlock(USER_CUSTOM_JS),
                customCss: hasMarkedBlock(USER_CUSTOM_CSS)
              }
            : {
                builtinCdp: Boolean(health?.injector?.cdpActive),
                attachedPages: health?.injector?.attachedPages || 0
              },
        antigravity: { running: proc.running, cdpReady, cdpPort: cdpProbe.cdpPort },
        ...(nextStep ? { nextStep } : {}),
        health
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
