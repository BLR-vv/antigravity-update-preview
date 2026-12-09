#!/usr/bin/env node
/**
 * 自动同步并翻译最新 Antigravity 更新日志至 runtime/default-translations.json
 * - 供 GitHub Actions 定时任务或本地手动运行
 * - 优先使用 AG_TRANSLATE_API_KEY（自定义 OpenAI 兼容接口），
 *   否则自动使用 GitHub Actions 内置 GITHUB_TOKEN 调用 GitHub Models (openai/gpt-4o-mini)
 * - 大版本（如 40+ 条目）自动按 8 条分片翻译，避免触发输出 Token 上限导致 JSON 截断
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_TRANS_PATH = path.join(__dirname, 'default-translations.json');
const CHANGELOG_URL = 'https://antigravity.google/docs/changelog.md';
const MAX_NEW_VERSIONS_PER_RUN = 5;
const LIST_CHUNK_SIZE = 8;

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
  let mode = 'meta';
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

  for (const raw of sectionLines) {
    const trimmed = raw.trim();
    const verMatch = trimmed.match(/^###\s+\[v?([0-9]+\.[0-9]+\.[0-9]+(?:-[^\]]+)?)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/i);
    if (verMatch) {
      pushRelease();
      current = {
        version: verMatch[1],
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

    if (!current || trimmed === '---' || !trimmed) continue;
    if (trimmed === 'Latest' && mode === 'meta') continue;
    if (mode === 'meta' && /^[A-Z][a-z]+\s+\d{1,2},\s+\d{4}$/.test(trimmed)) continue;

    if (trimmed.startsWith('### ') && !current.headline) {
      current.headline = trimmed.replace(/^###\s+/, '').trim();
      mode = 'summary';
      continue;
    }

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

    const bulletMatch = raw.match(/^\s*[-*]\s+(.*)$/);
    if (bulletMatch) {
      const itemText = bulletMatch[1].trim();
      if (mode === 'improvements') current.improvements.push(itemText);
      else if (mode === 'fixes') current.fixes.push(itemText);
      else if (mode === 'other' && currentOther) currentOther.items.push(itemText);
      else current.summaryLines.push(itemText);
      continue;
    }

    if (mode === 'summary' || mode === 'meta') current.summaryLines.push(trimmed);
    else if (mode === 'improvements' && current.improvements.length > 0) {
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

function resolveApiConfig() {
  const customKey = String(process.env.AG_TRANSLATE_API_KEY || '').trim();
  if (customKey) {
    const model = String(process.env.AG_TRANSLATE_MODEL || 'gpt-4o-mini').trim();
    return {
      isGitHubModels: false,
      apiKey: customKey,
      apiBase: String(process.env.AG_TRANSLATE_API_BASE || 'https://api.openai.com/v1').replace(/\/+$/, ''),
      models: [model]
    };
  }
  const ghToken = String(process.env.GITHUB_TOKEN || '').trim();
  if (ghToken) {
    const preferred = String(process.env.AG_TRANSLATE_MODEL || '').trim();
    const defaults = ['openai/gpt-4o-mini', 'openai/gpt-4.1-mini'];
    return {
      isGitHubModels: true,
      apiKey: ghToken,
      apiBase: 'https://models.github.ai/inference',
      models: preferred ? [preferred, ...defaults.filter((m) => m !== preferred)] : defaults
    };
  }
  return null;
}

function extractJsonObject(raw) {
  const trimmed = String(raw || '').trim();
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(unfenced);
  } catch {
    const firstBrace = unfenced.indexOf('{');
    const lastBrace = unfenced.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(unfenced.slice(firstBrace, lastBrace + 1));
    }
    throw new Error(`Invalid JSON output: ${unfenced.slice(0, 200)}`);
  }
}

async function callJsonTranslation(payloadObj, cfg, systemPrompt) {
  let lastErr = null;

  for (const model of cfg.models) {
    for (const useResponseFormat of [true, false]) {
      const headers = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`
      };
      if (cfg.isGitHubModels) {
        headers.Accept = 'application/vnd.github+json';
        headers['X-GitHub-Api-Version'] = '2022-11-28';
      }

      const body = {
        model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: JSON.stringify(payloadObj) }
        ]
      };
      if (useResponseFormat) {
        body.response_format = { type: 'json_object' };
      }

      try {
        const resp = await fetch(`${cfg.apiBase}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body)
        });

        if (!resp.ok) {
          const errText = await resp.text().catch(() => '');
          lastErr = new Error(`Model ${model} HTTP ${resp.status}: ${errText.slice(0, 300)}`);
          if (resp.status === 400 && useResponseFormat) {
            continue;
          }
          if (resp.status === 401 || resp.status === 403) {
            throw new Error(
              `${lastErr.message}\nHint: Verify GitHub Models is enabled for this repository/account, or configure AG_TRANSLATE_API_KEY in Settings -> Secrets -> Actions.`
            );
          }
          break;
        }

        const data = await resp.json();
        const content = data?.choices?.[0]?.message?.content;
        if (!content || typeof content !== 'string') {
          throw new Error(`Empty LLM content from ${model}`);
        }
        const parsed = extractJsonObject(content);
        if (!parsed || typeof parsed !== 'object') {
          throw new Error(`Parsed result from ${model} is not a JSON object`);
        }
        return parsed;
      } catch (err) {
        lastErr = err;
        if (err && /Hint: Verify GitHub Models/.test(err.message)) {
          throw err;
        }
      }
    }
  }

  throw lastErr || new Error('All translation models failed');
}

async function translateStringList(items, label, cfg) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const systemPrompt =
    'You are a technical translator for Google Antigravity release notes. Translate each string in the JSON "items" array into natural, accurate Simplified Chinese. Keep the EXACT same array length and order. Preserve inline backtick code spans, keyboard shortcuts, and UI labels like Settings, Swarm, MCP App, Artifact verbatim or in quotes. Return ONLY valid JSON: {"items": [...]}';

  const result = [];
  for (let i = 0; i < items.length; i += LIST_CHUNK_SIZE) {
    const slice = items.slice(i, i + LIST_CHUNK_SIZE);
    console.log(`  Translating ${label} [${i + 1}-${i + slice.length}/${items.length}]...`);
    const parsed = await callJsonTranslation({ items: slice }, cfg, systemPrompt);
    if (Array.isArray(parsed.items) && parsed.items.length === slice.length) {
      result.push(...parsed.items.map((s, idx) => (typeof s === 'string' && s.trim() ? s.trim() : slice[idx])));
    } else {
      throw new Error(
        `${label} chunk [${i + 1}-${i + slice.length}] length mismatch: expected ${slice.length}, got ${
          Array.isArray(parsed.items) ? parsed.items.length : 'non-array'
        }`
      );
    }
  }
  return result;
}

async function translateRelease(release, cfg) {
  const metaPrompt =
    'You are a technical translator for Google Antigravity release notes. Translate "headline" and "summary" into natural, concise, accurate Simplified Chinese. Return ONLY valid JSON: {"headline":"...","summary":"..."}';
  const meta = await callJsonTranslation(
    { headline: release.headline || '', summary: release.summary || '' },
    cfg,
    metaPrompt
  );

  const improvements = await translateStringList(release.improvements || [], 'improvements', cfg);
  const fixes = await translateStringList(release.fixes || [], 'fixes', cfg);

  const out = {
    headline: typeof meta.headline === 'string' && meta.headline.trim() ? meta.headline.trim() : release.headline || '',
    summary: typeof meta.summary === 'string' && meta.summary.trim() ? meta.summary.trim() : release.summary || '',
    improvements,
    fixes
  };

  if (Array.isArray(release.otherSections) && release.otherSections.length > 0) {
    out.otherSections = [];
    for (const sec of release.otherSections) {
      if (!sec || !Array.isArray(sec.items) || sec.items.length === 0) continue;
      const titleRes = await callJsonTranslation(
        { title: sec.title || '' },
        cfg,
        'Translate the section title into concise Simplified Chinese. Return ONLY valid JSON: {"title":"..."}'
      );
      const translatedItems = await translateStringList(sec.items, sec.title || 'other', cfg);
      out.otherSections.push({
        title: typeof titleRes.title === 'string' && titleRes.title.trim() ? titleRes.title.trim() : sec.title || '',
        items: translatedItems
      });
    }
  }

  return out;
}

async function main() {
  const resp = await fetch(CHANGELOG_URL);
  if (!resp.ok) throw new Error(`Failed to fetch changelog: HTTP ${resp.status}`);
  const md = await resp.text();
  const releases = parseAntigravityAppReleases(md);
  if (releases.length === 0) throw new Error('Parsed 0 releases from official changelog');

  const existing = fs.existsSync(DEFAULT_TRANS_PATH)
    ? JSON.parse(fs.readFileSync(DEFAULT_TRANS_PATH, 'utf8'))
    : {};

  const missing = releases
    .slice(0, MAX_NEW_VERSIONS_PER_RUN)
    .filter((r) => !existing[r.version] && !existing[`v${r.version}`]);

  if (missing.length === 0) {
    console.log(`All latest ${Math.min(releases.length, MAX_NEW_VERSIONS_PER_RUN)} releases are already translated.`);
    return;
  }

  const cfg = resolveApiConfig();
  if (!cfg) {
    console.error('Missing GITHUB_TOKEN or AG_TRANSLATE_API_KEY; cannot auto-translate.');
    process.exit(1);
  }

  const updated = {};
  for (const rel of missing) {
    console.log(`Translating v${rel.version} (${rel.improvements.length} improvements, ${rel.fixes.length} fixes)...`);
    updated[rel.version] = await translateRelease(rel, cfg);
  }

  const merged = { ...updated, ...existing };
  const tmp = `${DEFAULT_TRANS_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(merged, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, DEFAULT_TRANS_PATH);
  console.log(`Saved ${Object.keys(updated).length} new translation(s): ${Object.keys(updated).join(', ')}`);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
