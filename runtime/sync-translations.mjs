#!/usr/bin/env node
/**
 * 自动同步并翻译最新 Antigravity 更新日志至 runtime/default-translations.json
 * - 供 GitHub Actions 定时任务或本地手动运行
 * - 优先使用 AG_TRANSLATE_API_KEY（自定义 OpenAI 兼容接口），
 *   否则自动使用 GitHub Actions 内置 GITHUB_TOKEN 调用 GitHub Models (openai/gpt-4o-mini)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_TRANS_PATH = path.join(__dirname, 'default-translations.json');
const CHANGELOG_URL = 'https://antigravity.google/docs/changelog.md';
const MAX_NEW_VERSIONS_PER_RUN = 5;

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
    return {
      apiKey: customKey,
      apiBase: String(process.env.AG_TRANSLATE_API_BASE || 'https://api.openai.com/v1').replace(/\/+$/, ''),
      model: String(process.env.AG_TRANSLATE_MODEL || 'gpt-4o-mini').trim()
    };
  }
  const ghToken = String(process.env.GITHUB_TOKEN || '').trim();
  if (ghToken) {
    return {
      apiKey: ghToken,
      apiBase: 'https://models.github.ai/inference',
      model: String(process.env.AG_TRANSLATE_MODEL || 'openai/gpt-4o-mini').trim()
    };
  }
  return null;
}

async function translateRelease(release, cfg) {
  const srcPayload = {
    headline: release.headline || '',
    summary: release.summary || '',
    improvements: Array.isArray(release.improvements) ? release.improvements : [],
    fixes: Array.isArray(release.fixes) ? release.fixes : [],
    ...(Array.isArray(release.otherSections) && release.otherSections.length > 0
      ? { otherSections: release.otherSections }
      : {})
  };

  const resp = await fetch(`${cfg.apiBase}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`
    },
    body: JSON.stringify({
      model: cfg.model,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content:
            'You are a technical translator for Google Antigravity release notes. Translate the input JSON into natural, concise, accurate Simplified Chinese. Rules: (1) Keep the exact JSON schema and exact array lengths for improvements, fixes, and otherSections. (2) Preserve inline backtick code spans, keyboard shortcuts, and UI labels like Settings, Swarm, MCP App, Artifact verbatim or in quotes. (3) Return ONLY valid JSON without markdown fences.'
        },
        { role: 'user', content: JSON.stringify(srcPayload) }
      ]
    })
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`HTTP ${resp.status}: ${errText.slice(0, 300)}`);
  }

  const data = await resp.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content || typeof content !== 'string') throw new Error('Empty LLM content');
  const cleaned = content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const parsed = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== 'object') throw new Error('Parsed translation is not an object');

  const out = {
    headline: typeof parsed.headline === 'string' && parsed.headline.trim() ? parsed.headline.trim() : srcPayload.headline,
    summary: typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim() : srcPayload.summary,
    improvements:
      Array.isArray(parsed.improvements) && parsed.improvements.length === srcPayload.improvements.length
        ? parsed.improvements
        : srcPayload.improvements,
    fixes:
      Array.isArray(parsed.fixes) && parsed.fixes.length === srcPayload.fixes.length ? parsed.fixes : srcPayload.fixes
  };
  if (Array.isArray(srcPayload.otherSections) && srcPayload.otherSections.length > 0) {
    out.otherSections =
      Array.isArray(parsed.otherSections) && parsed.otherSections.length === srcPayload.otherSections.length
        ? parsed.otherSections
        : srcPayload.otherSections;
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
    console.log(`Translating v${rel.version} via ${cfg.model}...`);
    updated[rel.version] = await translateRelease(rel, cfg);
  }

  // 按最新版本号靠前合并写回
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
