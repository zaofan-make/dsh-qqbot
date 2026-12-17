#!/usr/bin/env node
/**
 * P1-1 开发期字号 token 化 codemod（不进入运行时）。
 *
 * 规则：
 *   - 10 / 10.5 / 11 / 11.5  → --qqs-fs-xs
 *   - 12 / 12.5              → --qqs-fs-sm
 *   - 13 / 13.5              → --qqs-fs-md
 *   - 14 / 14.5 / 15 / 15.5  → --qqs-fs-lg
 *   - 16 / 17 / 18 / 19 / 20 → --qqs-fs-xl
 *   - > 20（如 24 / 34 emoji/大图标）→ 跳过
 *   - 跳过 v1 CSS 常量（QQS_CSS / QQS_THEME_CSS / AP_FLOAT_CSS / DOCK_CSS / DOCK_CSS2）以及 QQS_V2_CSS 定义区
 *   - 支持 --reverse 反向还原，支持 --dry-run 仅统计不写文件
 *
 * 用法：
 *   node scripts/ui-codemod-fontsize.mjs [client/qqbot-settings.js]
 *   node scripts/ui-codemod-fontsize.mjs --reverse [client/qqbot-settings.js]
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const reverse = args.includes('--reverse');
const dryRun = args.includes('--dry-run');
const targetArg = args.find((a) => !a.startsWith('--')) || 'client/qqbot-settings.js';
const targetPath = path.resolve(targetArg);

function tierFor(numStr) {
  const n = Number(numStr);
  if (!Number.isFinite(n) || n > 20) return null; // 跳过 24 / 34 等 emoji/大数字
  if (n <= 11.5) return '--qqs-fs-xs';
  if (n <= 12.5) return '--qqs-fs-sm';
  if (n <= 13.5) return '--qqs-fs-md';
  if (n <= 15.5) return '--qqs-fs-lg';
  return '--qqs-fs-xl';
}

const SINGLE_LINE_SKIP = /^\s*var\s+(?:QQS_CSS|AP_FLOAT_CSS|DOCK_CSS|DOCK_CSS2)\s*=/;
const MULTI_LINE_START = /^\s*var\s+(?:QQS_THEME_CSS|QQS_V2_CSS)\s*=\s*\[/;
const MULTI_LINE_END = /^\s*\]\.join\(/;

const raw = fs.readFileSync(targetPath, 'utf8');
const eol = raw.includes('\r\n') ? '\r\n' : '\n';
const lines = raw.split(/\r?\n/);

let inSkippedBlock = false;
const stats = { js: 0, css: 0, byTier: {}, skippedLines: 0 };

const outLines = lines.map((line) => {
  if (inSkippedBlock) {
    stats.skippedLines++;
    if (MULTI_LINE_END.test(line)) inSkippedBlock = false;
    return line;
  }
  if (MULTI_LINE_START.test(line)) {
    inSkippedBlock = true;
    stats.skippedLines++;
    return line;
  }
  if (SINGLE_LINE_SKIP.test(line)) {
    stats.skippedLines++;
    return line;
  }

  let next = line;
  if (!reverse) {
    // 1. JS: fontSize: 12 → fontSize: 'var(--qqs-fs-sm,12px)'
    next = next.replace(/fontSize:\s*(\d+(?:\.\d+)?)(?=\s*[,}])/g, (m, num) => {
      const tier = tierFor(num);
      if (!tier) return m;
      stats.js++;
      stats.byTier[tier] = (stats.byTier[tier] || 0) + 1;
      return `fontSize: 'var(${tier},${num}px)'`;
    });
    // 2. HTML/CSS 内联串: font-size:12px → font-size:var(--qqs-fs-sm,12px)（跳过属性选择器 [style*="..."]）
    if (!/\[style\*=/.test(next)) {
      next = next.replace(/font-size:\s*(\d+(?:\.\d+)?)px/g, (m, num) => {
        const tier = tierFor(num);
        if (!tier) return m;
        stats.css++;
        stats.byTier[tier] = (stats.byTier[tier] || 0) + 1;
        return `font-size:var(${tier},${num}px)`;
      });
    }
  } else {
    next = next.replace(/fontSize:\s*'var\((--qqs-fs-(?:xs|sm|md|lg|xl)),(\d+(?:\.\d+)?)px\)'/g, (_m, tier, num) => {
      stats.js++;
      stats.byTier[tier] = (stats.byTier[tier] || 0) + 1;
      return `fontSize: ${num}`;
    });
    next = next.replace(/font-size:var\((--qqs-fs-(?:xs|sm|md|lg|xl)),(\d+(?:\.\d+)?)px\)/g, (_m, tier, num) => {
      stats.css++;
      stats.byTier[tier] = (stats.byTier[tier] || 0) + 1;
      return `font-size:${num}px`;
    });
  }
  return next;
});

const result = outLines.join(eol);
if (!dryRun && result !== raw) {
  fs.writeFileSync(targetPath, result, 'utf8');
}

console.log(
  `[ui-codemod-fontsize] mode=${reverse ? 'reverse' : 'forward'} dryRun=${dryRun} file=${path.relative(process.cwd(), targetPath)}\n`
  + `  js=${stats.js} css=${stats.css} total=${stats.js + stats.css} skippedLines=${stats.skippedLines}\n`
  + `  byTier=${JSON.stringify(stats.byTier)}`
);
