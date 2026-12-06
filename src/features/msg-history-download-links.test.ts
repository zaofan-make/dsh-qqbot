/**
 * 下载链接不该双倍落盘（2026-12-06 · 审计 1.4）。
 *
 * `appendMsgHistory` 里连着调了两次 `writeDownloadLinks`，第二次**漏传 `id`** ——
 * 而 `id` 正是 `LINKED` 幂等标记（带 id 时命中就早退，不带 id 时永不去重）。
 * 结果同一条消息写出两组 `<日期>-<序号>.txt` + `-dl.mjs`。
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendMsgHistory, initMsgHistory } from './msg-history.js';

/** 在临时根里递归找 downloadlink 目录 */
function findLinkDir(dir: string): string {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return ''; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name === 'downloadlink') return join(dir, e.name);
    const hit = findLinkDir(join(dir, e.name));
    if (hit) return hit;
  }
  return '';
}

describe('msg-history · 下载链接落盘（1.4）', () => {
  it('一条含链接的消息只产出一组 txt + mjs', () => {
    const root = mkdtempSync(join(tmpdir(), 'qbmsg-'));
    initMsgHistory(root);
    appendMsgHistory('group', 'g-1', {
      id: 'm-1',
      t: Date.now(),
      n: '小明',
      x: '看这个 https://example.com/a 挺好',
    });

    const linkDir = findLinkDir(root);
    expect(linkDir, '应该生成 downloadlink 目录').not.toBe('');
    const files = readdirSync(linkDir);
    // 修复前是 4 个（两组 txt + mjs）；正确是 2 个
    expect(files).toHaveLength(2);
    expect(files.filter((f) => f.endsWith('.txt'))).toHaveLength(1);
    expect(files.filter((f) => f.endsWith('-dl.mjs'))).toHaveLength(1);
  });

  it('同一个 id 进两个数据根：每个根各自生成一份（去重键必须带 dataRoot）', () => {
    const root1 = mkdtempSync(join(tmpdir(), 'qbmsg-a-'));
    const root2 = mkdtempSync(join(tmpdir(), 'qbmsg-b-'));
    const rec = { id: 'm-dup', t: Date.now(), n: '小明', x: '看这个 https://example.com/dup' };

    initMsgHistory(root1);
    appendMsgHistory('group', 'g-dup', rec);
    initMsgHistory(root2);
    appendMsgHistory('group', 'g-dup', rec);

    // 修复过去重键只用 id ⇒ 第二个根直接命中第一个根的缓存、**不生成自己的文件**
    expect(readdirSync(findLinkDir(root1))).toHaveLength(2);
    expect(readdirSync(findLinkDir(root2))).toHaveLength(2);
  });

  it('缓存命中的下载清单文件若已被清理删除，再次写入同 id 会重新落盘（PR #127 Minor）', () => {
    const root = mkdtempSync(join(tmpdir(), 'qbmsg-prune-'));
    initMsgHistory(root);
    const rec = { id: 'm-pruned', t: Date.now(), n: '小明', x: '看这个 https://example.com/pruned' };
    appendMsgHistory('group', 'g-prune', rec);

    const linkDir = findLinkDir(root);
    const txtBefore = readdirSync(linkDir).filter((f) => f.endsWith('.txt'));
    expect(txtBefore).toHaveLength(1);

    // 模拟 7 天清理删掉原 txt 文件
    unlinkSync(join(linkDir, txtBefore[0]));
    expect(readdirSync(linkDir).filter((f) => f.endsWith('.txt'))).toHaveLength(0);

    // 同 id 再次写入，应检测到原文件已不存在并重新生成
    appendMsgHistory('group', 'g-prune', rec);
    expect(readdirSync(linkDir).filter((f) => f.endsWith('.txt'))).toHaveLength(1);
  });
});
