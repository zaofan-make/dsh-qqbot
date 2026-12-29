import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let downloadlinkReaddirSyncCalls = 0;
let downloadlinkReaddirAsyncCalls = 0;
let failScriptWriteOnce = false;

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
      const p = String(args[0] ?? '');
      if (p.includes('downloadlink')) downloadlinkReaddirSyncCalls += 1;
      return actual.readdirSync(...args);
    }) as typeof actual.readdirSync,
    writeFileSync: ((...args: Parameters<typeof actual.writeFileSync>) => {
      const p = String(args[0] ?? '');
      if (failScriptWriteOnce && p.endsWith('-dl.mjs')) {
        failScriptWriteOnce = false;
        const err = new Error('EACCES mock script write failure') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return actual.writeFileSync(...args);
    }) as typeof actual.writeFileSync,
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: (async (...args: Parameters<typeof actual.readdir>) => {
      const p = String(args[0] ?? '');
      if (p.includes('downloadlink')) downloadlinkReaddirAsyncCalls += 1;
      return actual.readdir(...args);
    }) as typeof actual.readdir,
  };
});

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { exportLinksForMessage, historyPeerDirName, initMsgHistory } from './msg-history.js';

describe('B2: msg-history 链接导出减少同步扫目录', () => {
  let root: string;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 29, 12, 0, 0, 0));
    downloadlinkReaddirSyncCalls = 0;
    downloadlinkReaddirAsyncCalls = 0;
    failScriptWriteOnce = false;
    root = mkdtempSync(join(tmpdir(), 'qb-b2-links-'));
    initMsgHistory(root);
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  function linkDirOf(scope: 'group' | 'c2c', peerId: string): string {
    return join(root, '.qqbot', 'msg-history', historyPeerDirName(scope, peerId), 'downloadlink');
  }

  it('同群同日 500 条不同链接消息：downloadlink 同步扫目录 ≤5 次、零异步全扫、500 组文件完整独立', () => {
    const t = Date.now();
    const seenFp = new Set<string>();
    for (let i = 1; i <= 500; i++) {
      const res = exportLinksForMessage('group', 'g-500', {
        id: `m-500-${i}`,
        t,
        n: '发图员',
        x: `资源 ${i}: https://example.com/item/${i}`,
      }, root);
      expect(res).toBeDefined();
      expect(res!.script).toBe(true);
      seenFp.add(res!.fp);
    }

    expect(seenFp.size).toBe(500);
    expect(downloadlinkReaddirSyncCalls).toBeLessThanOrEqual(5);
    expect(downloadlinkReaddirAsyncCalls).toBe(0);

    const dir = linkDirOf('group', 'g-500');
    const files = readdirSync(dir);
    expect(files.filter((f) => f.endsWith('.txt'))).toHaveLength(500);
    expect(files.filter((f) => f.endsWith('-dl.mjs'))).toHaveLength(500);
  }, 20_000);

  it('已有序号 999 时接续为 1000，不覆盖旧文件', () => {
    const dir = linkDirOf('group', 'g-999');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '2026-12-29-999.txt'), '# existing 999\nhttps://old.example/999\n', 'utf8');

    const res = exportLinksForMessage('group', 'g-999', {
      id: 'm-1000',
      t: Date.now(),
      n: '甲',
      x: 'https://example.com/1000',
    }, root);
    expect(res?.fp).toMatch(/2026-12-29-1000\.txt$/);
    expect(readFileSync(join(dir, '2026-12-29-999.txt'), 'utf8')).toContain('existing 999');
  });

  it('跨日序号重置、触发过期清理（含孤立脚本）、两群隔离与重复 ID 去重', () => {
    const dir1 = linkDirOf('group', 'g-day');
    mkdirSync(dir1, { recursive: true });
    // 放一个 8 天前过期 txt+mjs，和一个 8 天前孤立 mjs
    writeFileSync(join(dir1, '2026-12-20-001.txt'), '# old\nhttps://old.example/1\n', 'utf8');
    writeFileSync(join(dir1, '2026-12-20-001-dl.mjs'), '// old script\n', 'utf8');
    writeFileSync(join(dir1, '2026-12-20-002-dl.mjs'), '// orphan script\n', 'utf8');

    const r1 = exportLinksForMessage('group', 'g-day', {
      id: 'm-d1',
      t: Date.now(),
      n: '甲',
      x: 'https://example.com/d1',
    }, root);
    expect(r1?.fp).toMatch(/2026-12-29-001\.txt$/);
    expect(existsSync(join(dir1, '2026-12-20-001.txt'))).toBe(false);
    expect(existsSync(join(dir1, '2026-12-20-001-dl.mjs'))).toBe(false);
    expect(existsSync(join(dir1, '2026-12-20-002-dl.mjs'))).toBe(false);

    // 重复 ID 幂等返回同路径
    const r1Dup = exportLinksForMessage('group', 'g-day', {
      id: 'm-d1',
      t: Date.now(),
      n: '甲',
      x: 'https://example.com/d1',
    }, root);
    expect(r1Dup?.fp).toBe(r1?.fp);

    // 第二群独立序号 001
    const rOther = exportLinksForMessage('group', 'g-other', {
      id: 'm-other-1',
      t: Date.now(),
      n: '乙',
      x: 'https://example.com/other',
    }, root);
    expect(rOther?.fp).toMatch(/2026-12-29-001\.txt$/);

    // 跨到次日（并在昨天先人为塞入一个届时刚满 8 天的旧文件验证跨日清理触发）
    writeFileSync(join(dir1, '2026-12-22-001.txt'), '# expiring tomorrow\nhttps://old.example/22\n', 'utf8');
    vi.setSystemTime(new Date(2026, 11, 30, 8, 0, 0, 0));
    const rNextDay = exportLinksForMessage('group', 'g-day', {
      id: 'm-d2',
      t: Date.now(),
      n: '甲',
      x: 'https://example.com/d2',
    }, root);
    expect(rNextDay?.fp).toMatch(/2026-12-30-001\.txt$/);
    expect(existsSync(join(dir1, '2026-12-22-001.txt'))).toBe(false);
  });

  it('外部抢占文件遇 EEXIST 自动校准递增且绝不覆盖外部文件', () => {
    const t = Date.now();
    const r1 = exportLinksForMessage('group', 'g-race', { id: 'r-1', t, n: '甲', x: 'https://example.com/1' }, root);
    expect(r1?.fp).toMatch(/2026-12-29-001\.txt$/);

    // 外部进程抢先创建了 002 和 003
    const dir = linkDirOf('group', 'g-race');
    writeFileSync(join(dir, '2026-12-29-002.txt'), '# external 002\n', 'utf8');
    writeFileSync(join(dir, '2026-12-29-003.txt'), '# external 003\n', 'utf8');

    const r2 = exportLinksForMessage('group', 'g-race', { id: 'r-2', t, n: '甲', x: 'https://example.com/2' }, root);
    expect(r2?.fp).toMatch(/2026-12-29-004\.txt$/);
    expect(readFileSync(join(dir, '2026-12-29-002.txt'), 'utf8')).toBe('# external 002\n');
    expect(readFileSync(join(dir, '2026-12-29-003.txt'), 'utf8')).toBe('# external 003\n');
  });

  it('目录被外部删除后允许重建；脚本写失败时保留 txt 并返回 script:false', () => {
    const t = Date.now();
    const r1 = exportLinksForMessage('group', 'g-del', { id: 'd-1', t, n: '甲', x: 'https://example.com/1' }, root);
    expect(r1?.script).toBe(true);

    // 删掉整个 downloadlink 目录
    const dir = linkDirOf('group', 'g-del');
    rmSync(dir, { recursive: true, force: true });
    expect(existsSync(dir)).toBe(false);

    // 再次写入应自动重建目录
    const r2 = exportLinksForMessage('group', 'g-del', { id: 'd-2', t, n: '甲', x: 'https://example.com/2' }, root);
    expect(r2).toBeDefined();
    expect(existsSync(r2!.fp)).toBe(true);
    expect(r2!.script).toBe(true);

    // 脚本写失败 → txt 存在且返回 script:false
    failScriptWriteOnce = true;
    const r3 = exportLinksForMessage('group', 'g-del', { id: 'd-3', t, n: '甲', x: 'https://example.com/3' }, root);
    expect(r3).toBeDefined();
    expect(existsSync(r3!.fp)).toBe(true);
    expect(r3!.script).toBe(false);
  });
});
