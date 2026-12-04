(function () {
  'use strict';

  if (typeof window === 'undefined' || typeof document === 'undefined' || !document.body) return;
  if ((location.protocol !== 'https:' && location.protocol !== 'http:') || location.hostname !== '127.0.0.1') return;

  const API_BASE = 'http://127.0.0.1:47621';
  const OVERLAY_ID = 'ag-update-preview-overlay';
  const PLUGIN_VERSION = '1.1.0';
  const TRANSLATE_PRESETS = [
    { id: 'deepseek', label: 'DeepSeek', apiBase: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    { id: 'siliconflow', label: '硅基流动', apiBase: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-7B-Instruct' },
    { id: 'gemini', label: 'Gemini', apiBase: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash' },
    { id: 'openai', label: 'OpenAI', apiBase: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    { id: 'ollama', label: '本地 Ollama', apiBase: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
    { id: 'custom', label: '自定义', apiBase: '', model: '' }
  ];
  const RAW_START_CMD = '__AG_UPDATE_PREVIEW_START_CMD__';
  const START_CMD_HINT = RAW_START_CMD.startsWith('__AG_')
    ? 'node "<plugin-dir>/runtime/install.mjs" start'
    : RAW_START_CMD;

  // 防止重复挂载，先清理旧实例
  if (typeof window.__agUpdatePreviewCleanup === 'function') {
    try {
      window.__agUpdatePreviewCleanup();
    } catch {}
  }

  // 明确排除：避免误拦截设置里的“检查更新”、插件更新或原生二次确认里的“仍然更新”
  const EXCLUDE_PATTERNS = [
    /check\s+for\s+updates?/i,
    /checking\s+for\s+updates?/i,
    /automatic(ally)?\s+(check|download|prompt)/i,
    /auto[-\s]?check/i,
    /auto[-\s]?update/i,
    /update\s+channel/i,
    /plugin\s+update/i,
    /check\s+for\s+plugin\s+updates?/i,
    /view\s+release\s+notes/i,
    /update\s+anyway/i,
    /last\s+updated/i,
    /artifact\s+updated/i,
    /sidebar\s+updates?/i,
    /检查更新|正在检查更新|自动检查|自动更新|自动下载|更新通道|插件更新|检查插件更新|查看发行说明|仍然更新|最近更新|智能体已更新|已更新此|侧边栏更新/
  ];

  // 明确命中：客户端触发重启/安装更新的按钮文案
  const INCLUDE_PATTERNS = [
    /^update\s+available$/i,
    /^restart\s+to\s+(apply\s+)?updates?$/i,
    /^install\s+update$/i,
    /^update\s+downloaded$/i,
    /^new\s+version\s+available$/i,
    /^app\s+update\s+required$/i,
    /^update\s+ready$/i,
    /^restart\s+and\s+update$/i,
    /^发现可用更新$|^发现新版本$|^重启以更新$|^重启以应用更新$|^安装更新$|^更新已下载完成$|^有新版本可用$|^需要更新应用$|^应用需要更新$|^重启并更新$/
  ];

  const INCLUDE_CONTAINS_PATTERNS = [
    /\bupdate\s+available\b/i,
    /\brestart\s+to\s+(apply\s+)?updates?\b/i,
    /\binstall\s+update\b/i,
    /\bupdate\s+downloaded\b/i,
    /\brestart\s+and\s+update\b/i,
    /发现可用更新|发现新版本|重启以更新|重启以应用更新|安装更新|更新已下载完成|重启并更新/
  ];

  let bypassUntil = 0;
  let pendingTriggerEl = null;
  let currentPayload = null;
  let currentLang = 'zh'; // 'zh' | 'en'
  let isOpen = false;
  let expandedFixesMap = Object.create(null);

  function normalizeText(str) {
    return String(str || '').replace(/\s+/g, ' ').trim();
  }

  function collectButtonLabels(el) {
    const labels = [];
    if (!el || !(el instanceof HTMLElement)) return labels;

    const push = (val) => {
      const s = normalizeText(val);
      if (s && !labels.includes(s)) labels.push(s);
    };

    push(el.textContent);
    push(el.getAttribute('aria-label'));
    push(el.getAttribute('title'));
    push(el.getAttribute('data-tooltip'));
    push(el.getAttribute('data-testid'));

    const descId = el.getAttribute('aria-describedby');
    if (descId) {
      for (const id of descId.split(/\s+/)) {
        const tip = document.getElementById(id);
        if (tip) push(tip.textContent);
      }
    }

    // 悬停时 Radix Tooltip 往往渲染在 body 末尾
    const activeTips = document.querySelectorAll('[role="tooltip"]');
    for (const tip of activeTips) {
      const t = normalizeText(tip.textContent);
      if (t && t.length <= 60) push(t);
    }

    return labels;
  }

  function isExcludedText(text) {
    return EXCLUDE_PATTERNS.some((re) => re.test(text));
  }

  function isUpdateButtonElement(el) {
    if (!el || !(el instanceof HTMLElement)) return false;
    if (el.closest('#' + OVERLAY_ID)) return false;
    if (el.closest('[data-markdown-root], .prose, textarea, input, [contenteditable="true"], pre, code')) {
      return false;
    }

    // 最高优先级：Antigravity 官方桌面端更新按钮的原生测试标识（兼容窄屏纯图标与多语言）
    const exactTestId = normalizeText(el.getAttribute('data-testid') || el.id || '');
    if (exactTestId === 'app-update-button') {
      return true;
    }

    const labels = collectButtonLabels(el);
    if (labels.length === 0) return false;

    for (const txt of labels) {
      if (isExcludedText(txt)) return false;
    }

    for (const txt of labels) {
      if (txt.length <= 44 && INCLUDE_PATTERNS.some((re) => re.test(txt))) {
        return true;
      }
    }

    for (const txt of labels) {
      if (txt.length <= 44 && INCLUDE_CONTAINS_PATTERNS.some((re) => re.test(txt))) {
        return true;
      }
    }

    // 兼容其他变体的 update 标识
    if (exactTestId && /update[-_]?available|restart[-_]?update|app[-_]?update/i.test(exactTestId) && !/plugin|check/i.test(exactTestId)) {
      return true;
    }

    return false;
  }

  function resolveClickableTarget(rawTarget) {
    if (!rawTarget || !(rawTarget instanceof Element)) return null;
    const interactive = rawTarget.closest('[data-testid="app-update-button"], button, [role="button"], [role="menuitem"], a');
    if (interactive instanceof HTMLElement) return interactive;
    return rawTarget instanceof HTMLElement ? rawTarget : null;
  }

  function isElementVisible(el) {
    if (!el || !(el instanceof HTMLElement)) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
  }

  function findVisibleUpdateButton() {
    const direct = document.querySelector('[data-testid="app-update-button"]');
    if (direct instanceof HTMLElement && isElementVisible(direct)) return direct;
    const candidates = document.querySelectorAll('button, [role="button"], a');
    for (const el of candidates) {
      if (!(el instanceof HTMLElement)) continue;
      if (!isElementVisible(el)) continue;
      if (isUpdateButtonElement(el)) return el;
    }
    return null;
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    const mb = bytes / (1024 * 1024);
    return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
  }

  function formatInlineCode(parent, text) {
    const str = String(text || '');
    const parts = str.split(/(`[^`]+`)/g);
    for (const part of parts) {
      if (!part) continue;
      if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
        const code = document.createElement('code');
        code.className = 'ag-up-inline-code';
        code.textContent = part.slice(1, -1);
        parent.appendChild(code);
      } else {
        parent.appendChild(document.createTextNode(part));
      }
    }
  }

  function isDarkTheme() {
    return (
      document.body.classList.contains('dark') ||
      document.documentElement.classList.contains('dark') ||
      document.documentElement.getAttribute('data-theme') === 'dark'
    );
  }

  function createEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function closeModal() {
    const existing = document.getElementById(OVERLAY_ID);
    if (existing) existing.remove();
    isOpen = false;
    pendingTriggerEl = null;
  }

  function triggerNativeUpdate() {
    const target =
      (pendingTriggerEl && document.contains(pendingTriggerEl) && pendingTriggerEl) ||
      findVisibleUpdateButton();
    closeModal();
    if (!target) return;
    bypassUntil = Date.now() + 8000;
    setTimeout(() => {
      try {
        target.click();
      } catch (err) {
        console.error('[antigravity-update-preview] Failed to trigger native update click:', err);
      }
    }, 40);
  }

  function buildCopyText(payload, lang) {
    if (!payload || !Array.isArray(payload.releases) || payload.releases.length === 0) {
      return `Antigravity 更新说明 (${payload?.releasePageUrl || 'https://antigravity.google/docs/changelog'})`;
    }
    const lines = [];
    const cur = payload.local?.currentVersion ? `v${payload.local.currentVersion}` : '未知';
    const next = payload.targetVersion ? `v${payload.targetVersion}` : '最新';
    const missingZh = payload.releases.some((r) => !r.zh);
    if (missingZh) {
      lines.push(
        `请将以下 Antigravity 桌面端更新内容（${cur} → ${next}）翻译为自然准确的简体中文，并通过 POST ${API_BASE}/api/save-translation 写入更新预览插件缓存（请求体格式：{"version":"版本号","translation":{"headline":"...","summary":"...","improvements":[...],"fixes":[...]}}）：`
      );
    } else {
      lines.push(`Antigravity 桌面端更新内容（${cur} → ${next}）：`);
    }
    lines.push('');
    for (const rel of payload.releases) {
      const useZh = lang === 'zh' && rel.zh;
      const headline = (useZh ? rel.zh.headline : rel.headline) || '';
      const summary = (useZh ? rel.zh.summary : rel.summary) || '';
      const imps = (useZh && Array.isArray(rel.zh.improvements) ? rel.zh.improvements : rel.improvements) || [];
      const fixes = (useZh && Array.isArray(rel.zh.fixes) ? rel.zh.fixes : rel.fixes) || [];
      lines.push(`## v${rel.version}${rel.date ? ` (${rel.date})` : ''}`);
      if (headline) lines.push(`### ${headline}`);
      if (summary) lines.push(summary);
      if (imps.length) {
        lines.push('\nImprovements:');
        for (const item of imps) lines.push(`- ${item}`);
      }
      if (fixes.length) {
        lines.push('\nFixes:');
        for (const item of fixes) lines.push(`- ${item}`);
      }
      lines.push('');
    }
    return lines.join('\n').trim();
  }

  function hasAnyZhTranslation(payload) {
    return Boolean(payload && Array.isArray(payload.releases) && payload.releases.some((r) => Boolean(r.zh)));
  }

  function renderModalContent(overlay, state) {
    const dialog = overlay.querySelector('.ag-up-dialog');
    if (!dialog) return;
    dialog.replaceChildren();

    const payload = state.payload;
    const loading = state.loading;
    const errorMsg = state.error;
    const canConfirmUpdate = Boolean(
      (pendingTriggerEl && document.contains(pendingTriggerEl)) || findVisibleUpdateButton()
    );

    // 1. Header
    const header = createEl('div', 'ag-up-header');
    const titleWrap = createEl('div', 'ag-up-title-wrap');
    const titleRow = createEl('div', 'ag-up-title-row');
    titleRow.appendChild(createEl('span', 'ag-up-title', '更新内容预览与二次确认'));

    if (payload) {
      const curVer = payload.local?.currentVersion;
      const targetVer = payload.targetVersion;
      if (curVer && targetVer && curVer !== targetVer) {
        titleRow.appendChild(createEl('span', 'ag-up-ver-pill', `v${curVer} → v${targetVer}`));
      } else if (targetVer) {
        titleRow.appendChild(createEl('span', 'ag-up-ver-pill', `v${targetVer}`));
      } else if (curVer) {
        titleRow.appendChild(createEl('span', 'ag-up-ver-pill ag-up-ver-pill-muted', `当前 v${curVer}`));
      }

      if (payload.local?.installerReady) {
        const sz = formatBytes(payload.local.installerSizeBytes);
        titleRow.appendChild(
          createEl('span', 'ag-up-ready-pill', sz ? `安装包已就绪 · ${sz}` : '安装包已就绪')
        );
      }
    }
    titleWrap.appendChild(titleRow);

    const subtitle = createEl(
      'div',
      'ag-up-subtitle',
      state.triggeredByButton
        ? '已暂缓重启更新，请确认以下更新内容后再决定是否重启安装。'
        : '快捷键 Ctrl+Shift+U 手动预览官方 Antigravity App 更新日志。'
    );
    titleWrap.appendChild(subtitle);
    header.appendChild(titleWrap);

    const headerActions = createEl('div', 'ag-up-header-actions');

    if (payload && hasAnyZhTranslation(payload)) {
      const langToggle = createEl('div', 'ag-up-lang-toggle');
      const btnZh = createEl('button', `ag-up-lang-btn${currentLang === 'zh' ? ' active' : ''}`, '中文');
      btnZh.type = 'button';
      btnZh.addEventListener('click', () => {
        if (currentLang !== 'zh') {
          currentLang = 'zh';
          renderModalContent(overlay, state);
        }
      });
      const btnEn = createEl('button', `ag-up-lang-btn${currentLang === 'en' ? ' active' : ''}`, '原文');
      btnEn.type = 'button';
      btnEn.addEventListener('click', () => {
        if (currentLang !== 'en') {
          currentLang = 'en';
          renderModalContent(overlay, state);
        }
      });
      langToggle.appendChild(btnZh);
      langToggle.appendChild(btnEn);
      headerActions.appendChild(langToggle);
    }

    const settingsBtn = createEl(
      'button',
      `ag-up-icon-btn${state.settingsOpen ? ' active' : ''}`,
      '译文设置'
    );
    settingsBtn.type = 'button';
    settingsBtn.addEventListener('click', () => {
      state.settingsOpen = !state.settingsOpen;
      state.settingsMsg = '';
      renderModalContent(overlay, state);
    });
    headerActions.appendChild(settingsBtn);

    const refreshBtn = createEl('button', 'ag-up-icon-btn', loading ? '刷新中…' : '刷新');
    refreshBtn.type = 'button';
    refreshBtn.disabled = Boolean(loading);
    refreshBtn.addEventListener('click', () => loadUpdateInfo(overlay, state, true));
    headerActions.appendChild(refreshBtn);

    const closeBtn = createEl('button', 'ag-up-close-btn', '×');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.addEventListener('click', closeModal);
    headerActions.appendChild(closeBtn);

    header.appendChild(headerActions);
    dialog.appendChild(header);

    // 2. Body（标注 data-markdown-root 与 translate="no" 防止外部全局 DOM 汉化脚本误改英文原文）
    const body = createEl('div', 'ag-up-body');
    body.setAttribute('data-markdown-root', 'true');
    body.setAttribute('translate', 'no');

    if (state.settingsOpen) {
      const cfg = payload?.translationConfig || {};
      const panel = createEl('section', 'ag-up-settings-card');
      const panelHead = createEl('div', 'ag-up-settings-head');
      panelHead.appendChild(createEl('div', 'ag-up-settings-title', '自动翻译设置（仅保存在本机 cache/config.json）'));
      panelHead.appendChild(
        createEl(
          'div',
          'ag-up-settings-sub',
          '默认自动同步云端社区译文；如需新版本发布后 0 等待本地实时直翻，可任选下方 OpenAI 兼容模型或本地 Ollama。'
        )
      );
      panel.appendChild(panelHead);

      const presetRow = createEl('div', 'ag-up-preset-row');
      const formDraft = state.settingsDraft || {
        provider: cfg.provider || 'deepseek',
        apiBase: cfg.apiBase || 'https://api.deepseek.com/v1',
        model: cfg.model || 'deepseek-chat',
        apiKey: '',
        remoteSync: cfg.remoteSync !== false
      };
      state.settingsDraft = formDraft;

      const baseInput = createEl('input', 'ag-up-input');
      baseInput.type = 'text';
      baseInput.placeholder = 'https://api.deepseek.com/v1';
      baseInput.value = formDraft.apiBase || '';
      baseInput.addEventListener('input', () => {
        formDraft.apiBase = baseInput.value;
      });

      const modelInput = createEl('input', 'ag-up-input');
      modelInput.type = 'text';
      modelInput.placeholder = 'deepseek-chat';
      modelInput.value = formDraft.model || '';
      modelInput.addEventListener('input', () => {
        formDraft.model = modelInput.value;
      });

      const keyInput = createEl('input', 'ag-up-input');
      keyInput.type = 'password';
      keyInput.autocomplete = 'off';
      keyInput.placeholder = cfg.apiKeyMasked
        ? `已保存 (${cfg.apiKeyMasked})，留空保持不变`
        : '填入 API Key（本地 Ollama 可留空）';
      keyInput.value = formDraft.apiKey || '';
      keyInput.addEventListener('input', () => {
        formDraft.apiKey = keyInput.value;
      });

      for (const p of TRANSLATE_PRESETS) {
        const pBtn = createEl('button', `ag-up-preset-btn${formDraft.provider === p.id ? ' active' : ''}`, p.label);
        pBtn.type = 'button';
        pBtn.addEventListener('click', () => {
          formDraft.provider = p.id;
          if (p.apiBase) {
            formDraft.apiBase = p.apiBase;
            baseInput.value = p.apiBase;
          }
          if (p.model) {
            formDraft.model = p.model;
            modelInput.value = p.model;
          }
          renderModalContent(overlay, state);
        });
        presetRow.appendChild(pBtn);
      }
      panel.appendChild(presetRow);

      const grid = createEl('div', 'ag-up-form-grid');
      const addField = (labelText, inputEl, fullWidth = false) => {
        const wrap = createEl('label', `ag-up-field${fullWidth ? ' ag-up-field-full' : ''}`);
        wrap.appendChild(createEl('span', 'ag-up-field-label', labelText));
        wrap.appendChild(inputEl);
        grid.appendChild(wrap);
      };
      addField('API Base URL', baseInput, true);
      addField('模型名称 (Model)', modelInput);
      addField('API Key', keyInput);
      panel.appendChild(grid);

      const syncLabel = createEl('label', 'ag-up-check-row');
      const syncCheck = createEl('input');
      syncCheck.type = 'checkbox';
      syncCheck.checked = formDraft.remoteSync !== false;
      syncCheck.addEventListener('change', () => {
        formDraft.remoteSync = syncCheck.checked;
      });
      syncLabel.appendChild(syncCheck);
      syncLabel.appendChild(createEl('span', '', '自动同步 GitHub 仓库最新中文译文（免 Key，定时自动更新）'));
      panel.appendChild(syncLabel);

      if (state.settingsMsg) {
        panel.appendChild(createEl('div', 'ag-up-settings-msg', state.settingsMsg));
      }

      const actions = createEl('div', 'ag-up-settings-actions');
      if (cfg.apiKeyMasked) {
        const clearBtn = createEl('button', 'ag-up-link-btn', '清除已存 Key');
        clearBtn.type = 'button';
        clearBtn.addEventListener('click', async () => {
          try {
            await fetch(`${API_BASE}/api/save-config`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ clearApiKey: true })
            });
            formDraft.apiKey = '';
            state.settingsMsg = '已清除本地保存的 API Key。';
            await loadUpdateInfo(overlay, state, false);
          } catch {
            state.settingsMsg = '清除失败，请确认本地服务正在运行。';
            renderModalContent(overlay, state);
          }
        });
        actions.appendChild(clearBtn);
      }

      const rightBtns = createEl('div', 'ag-up-footer-right');
      const closeSettingsBtn = createEl('button', 'ag-up-btn ag-up-btn-secondary', '收起');
      closeSettingsBtn.type = 'button';
      closeSettingsBtn.addEventListener('click', () => {
        state.settingsOpen = false;
        renderModalContent(overlay, state);
      });
      rightBtns.appendChild(closeSettingsBtn);

      const saveBtn = createEl('button', 'ag-up-btn ag-up-btn-primary', state.savingSettings ? '保存中…' : '保存并立即翻译');
      saveBtn.type = 'button';
      saveBtn.disabled = Boolean(state.savingSettings);
      saveBtn.addEventListener('click', async () => {
        state.savingSettings = true;
        state.settingsMsg = '';
        renderModalContent(overlay, state);
        try {
          const resp = await fetch(`${API_BASE}/api/save-config`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              provider: formDraft.provider,
              apiBase: formDraft.apiBase,
              model: formDraft.model,
              apiKey: formDraft.apiKey,
              remoteSync: formDraft.remoteSync
            })
          });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          formDraft.apiKey = '';
          state.savingSettings = false;
          state.settingsOpen = false;
          state.settingsDraft = null;
          await loadUpdateInfo(overlay, state, true);
        } catch (err) {
          state.savingSettings = false;
          state.settingsMsg = `保存失败：${err && err.message ? err.message : '无法连接本地服务'}`;
          renderModalContent(overlay, state);
        }
      });
      rightBtns.appendChild(saveBtn);
      actions.appendChild(rightBtns);
      panel.appendChild(actions);
      body.appendChild(panel);
    }

    if (loading && !payload) {
      const loadingBox = createEl('div', 'ag-up-state-box');
      loadingBox.appendChild(createEl('div', 'ag-up-spinner'));
      loadingBox.appendChild(createEl('div', 'ag-up-state-title', '正在获取官方更新日志与中文译文…'));
      loadingBox.appendChild(createEl('div', 'ag-up-state-desc', '正在读取本机待更新版本并同步 antigravity.google/docs/changelog.md'));
      body.appendChild(loadingBox);
    } else if (errorMsg && !payload) {
      const errBox = createEl('div', 'ag-up-state-box ag-up-state-error');
      errBox.appendChild(createEl('div', 'ag-up-state-title', '暂时无法连接到本地更新预览服务'));
      errBox.appendChild(createEl('div', 'ag-up-state-desc', errorMsg));
      const cmd = createEl('code', 'ag-up-cmd-box', START_CMD_HINT);
      errBox.appendChild(cmd);
      errBox.appendChild(
        createEl('div', 'ag-up-state-hint', '你仍然可以点击右下角「直接重启并更新」继续原生更新流程，或先打开官方更新页查看。')
      );
      body.appendChild(errBox);
    } else if (payload) {
      if (payload.pendingNotYetPublished && payload.targetVersion) {
        const notice = createEl('div', 'ag-up-banner ag-up-banner-warn');
        notice.textContent = `检测到待更新版本 v${payload.targetVersion}，但官网 changelog.md 尚未发布该版本日志（通常会有短暂延迟）。下方展示最近已发布的版本供参考，你也可以稍后点击「刷新」。`;
        body.appendChild(notice);
      } else if (payload.fetchError && payload.changelogSource === 'stale-cache') {
        const notice = createEl('div', 'ag-up-banner ag-up-banner-warn');
        notice.textContent = `实时拉取官网更新日志超时，当前显示本地缓存内容（${payload.fetchError}）。`;
        body.appendChild(notice);
      }

      const releases = Array.isArray(payload.releases) ? payload.releases : [];
      if (releases.length === 0) {
        const emptyBox = createEl('div', 'ag-up-state-box');
        emptyBox.appendChild(createEl('div', 'ag-up-state-title', '未获取到更新日志条目'));
        emptyBox.appendChild(createEl('div', 'ag-up-state-desc', payload.fetchError || '请点击「刷新」重试，或直接打开官方更新日志网页查看。'));
        body.appendChild(emptyBox);
      } else {
        const hasMissingZh = releases.some((r) => !r.zh);
        if (hasMissingZh && currentLang === 'zh') {
          const tip = createEl('div', 'ag-up-banner ag-up-banner-info ag-up-banner-row');
          const tipText = createEl('span');
          const llmErr = payload.translationConfig?.lastLlmError;
          tipText.textContent = llmErr
            ? `新版本实时翻译失败（${llmErr}），暂展示官方英文原文；可检查「译文设置」或点击左下角复制给 AI 翻译入库。`
            : '该新版本云端译文尚未同步，暂展示官方英文原文；可点击右侧「配置实时翻译」接入任意大模型/Ollama，或点击左下角一键复制给 AI 翻译入库。';
          tip.appendChild(tipText);
          const cfgQuickBtn = createEl('button', 'ag-up-banner-btn', '配置实时翻译');
          cfgQuickBtn.type = 'button';
          cfgQuickBtn.addEventListener('click', () => {
            state.settingsOpen = true;
            renderModalContent(overlay, state);
          });
          tip.appendChild(cfgQuickBtn);
          body.appendChild(tip);
        }

        for (const rel of releases) {
          const useZh = currentLang === 'zh' && Boolean(rel.zh);
          const card = createEl('section', 'ag-up-release-card');

          const cardHead = createEl('div', 'ag-up-release-head');
          const leftMeta = createEl('div', 'ag-up-release-meta');
          leftMeta.appendChild(createEl('span', 'ag-up-release-ver', `v${rel.version}`));
          if (rel.date) leftMeta.appendChild(createEl('span', 'ag-up-release-date', rel.date));
          if (useZh) {
            leftMeta.appendChild(
              createEl('span', 'ag-up-tag ag-up-tag-zh', rel.zh.source === 'llm' ? 'AI 译文' : '中文译文')
            );
          } else {
            leftMeta.appendChild(createEl('span', 'ag-up-tag ag-up-tag-en', '官方原文'));
          }
          cardHead.appendChild(leftMeta);

          const imps = (useZh && Array.isArray(rel.zh.improvements) ? rel.zh.improvements : rel.improvements) || [];
          const fixes = (useZh && Array.isArray(rel.zh.fixes) ? rel.zh.fixes : rel.fixes) || [];
          const counts = createEl('div', 'ag-up-counts');
          if (imps.length > 0) counts.appendChild(createEl('span', 'ag-up-count-badge ag-up-count-imp', `${imps.length} 项改进`));
          if (fixes.length > 0) counts.appendChild(createEl('span', 'ag-up-count-badge ag-up-count-fix', `${fixes.length} 项修复`));
          cardHead.appendChild(counts);
          card.appendChild(cardHead);

          const headline = (useZh ? rel.zh.headline : rel.headline) || '';
          const summary = (useZh ? rel.zh.summary : rel.summary) || '';
          if (headline) {
            const h3 = createEl('h3', 'ag-up-release-headline');
            formatInlineCode(h3, headline);
            card.appendChild(h3);
          }
          if (summary) {
            const p = createEl('p', 'ag-up-release-summary');
            formatInlineCode(p, summary);
            card.appendChild(p);
          }

          if (imps.length > 0) {
            const sec = createEl('div', 'ag-up-section');
            sec.appendChild(createEl('div', 'ag-up-section-title', `功能改进（${imps.length}）`));
            const ul = createEl('ul', 'ag-up-list');
            for (const item of imps) {
              const li = createEl('li', 'ag-up-list-item');
              formatInlineCode(li, item);
              ul.appendChild(li);
            }
            sec.appendChild(ul);
            card.appendChild(sec);
          }

          if (fixes.length > 0) {
            const sec = createEl('div', 'ag-up-section');
            sec.appendChild(createEl('div', 'ag-up-section-title', `问题修复（${fixes.length}）`));
            const ul = createEl('ul', 'ag-up-list ag-up-list-fix');
            const expanded = Boolean(expandedFixesMap[rel.version]);
            const visibleFixes = expanded || fixes.length <= 8 ? fixes : fixes.slice(0, 8);
            for (const item of visibleFixes) {
              const li = createEl('li', 'ag-up-list-item');
              formatInlineCode(li, item);
              ul.appendChild(li);
            }
            sec.appendChild(ul);
            if (fixes.length > 8) {
              const toggleBtn = createEl(
                'button',
                'ag-up-expand-btn',
                expanded ? '收起部分修复项' : `展开其余 ${fixes.length - 8} 项修复`
              );
              toggleBtn.type = 'button';
              toggleBtn.addEventListener('click', () => {
                expandedFixesMap[rel.version] = !expanded;
                renderModalContent(overlay, state);
              });
              sec.appendChild(toggleBtn);
            }
            card.appendChild(sec);
          }

          const otherSections =
            (useZh && Array.isArray(rel.zh.otherSections) ? rel.zh.otherSections : rel.otherSections) || [];
          if (otherSections.length > 0) {
            for (const extra of otherSections) {
              if (!extra || !Array.isArray(extra.items) || extra.items.length === 0) continue;
              const sec = createEl('div', 'ag-up-section');
              sec.appendChild(createEl('div', 'ag-up-section-title', `${extra.title}（${extra.items.length}）`));
              const ul = createEl('ul', 'ag-up-list');
              for (const item of extra.items) {
                const li = createEl('li', 'ag-up-list-item');
                formatInlineCode(li, item);
                ul.appendChild(li);
              }
              sec.appendChild(ul);
              card.appendChild(sec);
            }
          }

          body.appendChild(card);
        }
      }
    }

    dialog.appendChild(body);

    // 3. Footer
    const footer = createEl('div', 'ag-up-footer');
    const leftLinks = createEl('div', 'ag-up-footer-left');

    const officialLink = createEl('a', 'ag-up-link-btn', '打开官网日志 ↗');
    officialLink.href = payload?.releasePageUrl || 'https://antigravity.google/releases?tab=hub';
    officialLink.target = '_blank';
    officialLink.rel = 'noopener noreferrer';
    leftLinks.appendChild(officialLink);

    if (payload && Array.isArray(payload.releases) && payload.releases.length > 0) {
      const hasMissing = payload.releases.some((r) => !r.zh);
      const copyLabel = hasMissing ? '复制 AI 翻译入库指令' : '复制更新说明';
      const copyBtn = createEl('button', 'ag-up-link-btn', copyLabel);
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', async () => {
        const text = buildCopyText(payload, currentLang);
        try {
          await navigator.clipboard.writeText(text);
          copyBtn.textContent = '✓ 已复制';
          setTimeout(() => {
            if (document.contains(copyBtn)) copyBtn.textContent = copyLabel;
          }, 1800);
        } catch {
          copyBtn.textContent = '复制失败';
        }
      });
      leftLinks.appendChild(copyBtn);
    }

    footer.appendChild(leftLinks);

    const rightActions = createEl('div', 'ag-up-footer-right');
    const cancelBtn = createEl('button', 'ag-up-btn ag-up-btn-secondary', '暂不更新');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', closeModal);
    rightActions.appendChild(cancelBtn);

    const confirmBtn = createEl(
      'button',
      'ag-up-btn ag-up-btn-primary',
      errorMsg && !payload
        ? '直接重启并更新'
        : canConfirmUpdate
        ? '确认重启并更新'
        : '当前暂无待安装更新'
    );
    confirmBtn.type = 'button';
    confirmBtn.disabled = !canConfirmUpdate;
    confirmBtn.addEventListener('click', triggerNativeUpdate);
    rightActions.appendChild(confirmBtn);

    footer.appendChild(rightActions);
    dialog.appendChild(footer);
  }

  async function loadUpdateInfo(overlay, state, force) {
    state.loading = true;
    state.error = null;
    renderModalContent(overlay, state);
    try {
      const resp = await fetch(`${API_BASE}/api/update-info${force ? '?force=1' : ''}`, {
        method: 'GET',
        cache: 'no-store'
      });
      if (!resp.ok) throw new Error(`本地服务返回 HTTP ${resp.status}`);
      const data = await resp.json();
      currentPayload = data;
      state.payload = data;
      state.loading = false;
      state.error = null;
      if (hasAnyZhTranslation(data)) {
        currentLang = 'zh';
      }
      renderModalContent(overlay, state);
    } catch (err) {
      state.loading = false;
      state.error = err && err.message ? err.message : `无法访问 ${API_BASE}`;
      renderModalContent(overlay, state);
    }
  }

  function openUpdatePreviewModal({ triggerElement = null, triggeredByButton = false } = {}) {
    closeModal();
    isOpen = true;
    pendingTriggerEl = triggerElement || null;
    expandedFixesMap = Object.create(null);

    const overlay = createEl('div', `ag-up-overlay${isDarkTheme() ? ' ag-up-dark' : ''}`);
    overlay.id = OVERLAY_ID;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '更新内容预览与二次确认');
    overlay.setAttribute('translate', 'no');

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeModal();
    });

    const dialog = createEl('div', 'ag-up-dialog');
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);

    const state = {
      loading: true,
      payload: currentPayload,
      error: null,
      triggeredByButton
    };
    loadUpdateInfo(overlay, state, false);
  }

  function onDocumentClick(e) {
    if (!e || !e.isTrusted) return;
    if (Date.now() < bypassUntil) return;
    if (isOpen) return;

    const btn = resolveClickableTarget(e.target);
    if (!btn) return;
    if (!isUpdateButtonElement(btn)) return;

    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    openUpdatePreviewModal({ triggerElement: btn, triggeredByButton: true });
  }

  function onKeyDown(e) {
    if (!e) return;
    if (e.key === 'Escape' && isOpen) {
      e.preventDefault();
      e.stopPropagation();
      closeModal();
      return;
    }
    if (!isOpen && Date.now() >= bypassUntil && (e.key === 'Enter' || e.key === ' ')) {
      const activeBtn = resolveClickableTarget(document.activeElement);
      if (activeBtn && isUpdateButtonElement(activeBtn)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        openUpdatePreviewModal({ triggerElement: activeBtn, triggeredByButton: true });
        return;
      }
    }
    if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && String(e.key || '').toLowerCase() === 'u') {
      e.preventDefault();
      e.stopPropagation();
      if (isOpen) {
        closeModal();
      } else {
        openUpdatePreviewModal({ triggerElement: findVisibleUpdateButton(), triggeredByButton: false });
      }
    }
  }

  function scanAndPingDiagnostics() {
    try {
      const matched = [];
      const nodes = document.querySelectorAll('[data-testid="app-update-button"], button, [role="button"], a');
      const seen = new Set();
      for (const el of nodes) {
        if (!(el instanceof HTMLElement) || seen.has(el)) continue;
        seen.add(el);
        if (el.closest('#' + OVERLAY_ID)) continue;
        if (el.closest('[data-markdown-root], .prose')) continue;
        if (!isUpdateButtonElement(el)) continue;
        matched.push({
          tag: el.tagName,
          visible: isElementVisible(el),
          text: normalizeText(el.textContent).slice(0, 80),
          ariaLabel: normalizeText(el.getAttribute('aria-label')).slice(0, 80),
          title: normalizeText(el.getAttribute('title')).slice(0, 80),
          testId: normalizeText(el.getAttribute('data-testid')).slice(0, 60)
        });
      }
      fetch(`${API_BASE}/api/client-ping`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pluginVersion: PLUGIN_VERSION,
          href: location.origin,
          matchedCount: matched.length,
          matchedButtons: matched
        })
      }).catch(() => {});
    } catch {}
  }

  window.addEventListener('click', onDocumentClick, true);
  window.addEventListener('keydown', onKeyDown, true);

  const pingTimer = setTimeout(scanAndPingDiagnostics, 1000);

  const cleanup = () => {
    clearTimeout(pingTimer);
    window.removeEventListener('click', onDocumentClick, true);
    window.removeEventListener('keydown', onKeyDown, true);
    closeModal();
    delete window.__agUpdatePreviewCleanup;
    delete window.__agUpdatePreviewOpen;
  };

  window.__agUpdatePreviewCleanup = cleanup;
  window.__agUpdatePreviewOpen = () =>
    openUpdatePreviewModal({ triggerElement: findVisibleUpdateButton(), triggeredByButton: false });

  if (typeof ctx !== 'undefined' && ctx && typeof ctx.onCleanup === 'function') {
    ctx.onCleanup(cleanup);
  }
})();
