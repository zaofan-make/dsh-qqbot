/**
 * ext-reload 的回归（2026-10-12）。
 * 锁四件事：① 没注册时返回 error 而不抛错（热刷主职是刷工具，不能被命令拖垮）；
 * ② 注册后按注册的重建器执行并回传命令名；③ 0 个命令有专门文案；④ 重建器抛错被收敛成 error 文本。
 *
 * ★★ 2026-12-13 修（这组用例曾经长期红）：`registerExtCommandReloader` 在
 *   「多实例隔离」（2026-10-27，维护手册 §11.24 同款坑）里从**单参** `(fn)` 改成了
 *   **两参** `(dataRoot, fn)` —— 注册表按 dataRoot 分桶，缺 key 直接拒绝。
 *   本文件当时没跟着改，于是把函数当成了 dataRoot 传：`rlKey(fn)` 得到一段非空字符串，
 *   `fn` 却是 undefined ⇒ 走的是"注销"分支，什么都没注册，`reloadExtCommands()` 永远报
 *   "尚未注册"。**不是产品 bug，是测试停在旧 API 上**。
 *   生产调用方 `gateway/middleware-setup.ts` 一直传的是 `(dataRootOf(config), rebuildCommandTable)`。
 *
 *   顺带补两条用例把多实例语义本身钉死（这才是 API 改两参的理由）：
 *   ⑤ 两个实例各刷各的；⑥ 单实例时仍允许不传 dataRoot 退回"唯一那个"。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  describeExtCommandReload,
  describeExtInboundReload,
  registerExtCommandReloader,
  registerExtInboundReloader,
  reloadExtCommands,
  reloadExtInbound,
} from './ext-reload.js';

/** 注册表的 key 归一化会去掉结尾斜杠，这里用两个互不相同的 dataRoot 代表两个 bot 实例 */
const ROOT = '/srv/qqbot-a';
const OTHER = '/srv/qqbot-b';

describe('扩展命令热重载注册表', () => {
  beforeEach(() => {
    // 注销必须带**自己的** dataRoot（缺 key 会被 registerExtCommandReloader 直接拒绝）
    registerExtCommandReloader(ROOT, undefined);
    registerExtCommandReloader(OTHER, undefined);
  });

  it('没注册时 → 返回 error，不抛错', async () => {
    const r = await reloadExtCommands(ROOT);
    expect('error' in r).toBe(true);
    expect(describeExtCommandReload(r)).toContain('尚未注册');
  });

  it('注册后 → 走重建器并回传命令名', async () => {
    registerExtCommandReloader(ROOT, async () => ({ names: ['hello', 'mclink'] }));
    const r = await reloadExtCommands(ROOT);
    expect(r).toEqual({ names: ['hello', 'mclink'] });
    expect(describeExtCommandReload(r)).toBe('扩展命令: 2 个已重载 → /hello, /mclink');
  });

  it('0 个命令 → 文案点出目录里没有', async () => {
    registerExtCommandReloader(ROOT, async () => ({ names: [] }));
    expect(describeExtCommandReload(await reloadExtCommands(ROOT))).toContain('0 个');
  });

  it('重建器抛错 → 收敛成 error 文本，不冒泡', async () => {
    registerExtCommandReloader(ROOT, async () => { throw new Error('boom'); });
    const r = await reloadExtCommands(ROOT);
    expect('error' in r).toBe(true);
    expect('error' in r ? r.error : '').toContain('boom');
  });

  it('多实例隔离：按 dataRoot 各刷各的，多实例时不许猜', async () => {
    registerExtCommandReloader(ROOT, async () => ({ names: ['a-cmd'] }));
    registerExtCommandReloader(OTHER, async () => ({ names: ['b-cmd'] }));
    expect(await reloadExtCommands(ROOT)).toEqual({ names: ['a-cmd'] });
    expect(await reloadExtCommands(OTHER)).toEqual({ names: ['b-cmd'] });
    // 不传 dataRoot 而注册了多个 ⇒ 必须报错，随便挑一个就会刷错实例
    expect('error' in (await reloadExtCommands())).toBe(true);
  });

  it('单实例时不传 dataRoot → 退回唯一那个（向后兼容）', async () => {
    registerExtCommandReloader(ROOT, async () => ({ names: ['only'] }));
    expect(await reloadExtCommands()).toEqual({ names: ['only'] });
  });
});

describe('入站扩展热重载注册表（多实例 dataRoot 隔离）', () => {
  beforeEach(() => {
    registerExtInboundReloader(ROOT, undefined);
    registerExtInboundReloader(OTHER, undefined);
  });

  it('双实例并跑时传各自 dataRoot 可精准重载，漏传必须报错', async () => {
    registerExtInboundReloader(ROOT, async () => ({ count: 1, names: ['switch-watch'] }));
    registerExtInboundReloader(OTHER, async () => ({ count: 2, names: ['guard-a', 'guard-b'] }));

    const ra = await reloadExtInbound(ROOT);
    const rb = await reloadExtInbound(OTHER);
    expect(ra).toEqual({ count: 1, names: ['switch-watch'] });
    expect(rb).toEqual({ count: 2, names: ['guard-a', 'guard-b'] });
    expect(describeExtInboundReload(ra)).toContain('switch-watch');

    // 不传 dataRoot 在多实例下必须报错（防止刷错别的实例）
    const missing = await reloadExtInbound();
    expect('error' in missing).toBe(true);
    expect('error' in missing ? missing.error : '').toContain('已注册 2 个');
  });

  it('SessionManager.reloadAllChannelTools 在多实例下给 commands/inbound 透传本实例 dataRoot', async () => {
    const { resolve } = await import('node:path');
    const { SessionManager } = await import('../session/session-manager.js');
    const rootA = resolve(ROOT);
    const rootB = resolve(OTHER);
    registerExtCommandReloader(rootA, async () => ({ names: ['cmd-a'] }));
    registerExtCommandReloader(rootB, async () => ({ names: ['cmd-b'] }));
    registerExtInboundReloader(rootA, async () => ({ count: 1, names: ['in-a'] }));
    registerExtInboundReloader(rootB, async () => ({ count: 1, names: ['in-b'] }));

    try {
      const fakeMgr = Object.create(SessionManager.prototype) as {
        config: { dataRoot: string };
        sessions: Map<string, unknown>;
        logger: { warn: () => void };
        reloadAllChannelTools: () => Promise<string>;
      };
      fakeMgr.config = { dataRoot: rootA };
      fakeMgr.sessions = new Map();
      fakeMgr.logger = { warn: () => undefined };

      const summary = await fakeMgr.reloadAllChannelTools();
      expect(summary).toContain('/cmd-a');
      expect(summary).toContain('in-a');
      expect(summary).not.toContain('尚未注册');
      expect(summary).not.toContain('/cmd-b');
      expect(summary).not.toContain('in-b');
    } finally {
      registerExtCommandReloader(rootA, undefined);
      registerExtCommandReloader(rootB, undefined);
      registerExtInboundReloader(rootA, undefined);
      registerExtInboundReloader(rootB, undefined);
    }
  });
});
