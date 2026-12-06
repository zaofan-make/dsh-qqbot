/**
 * ext-capabilities restart 权限判定与拒绝留痕回归测试（2026-12-06 · CodeRabbit 第四/五轮）。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeExtCaps } from './ext-capabilities.js';

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length) {
    const d = tmpDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('ext-capabilities restart 拒绝留痕与主人判定', () => {
  it('调用方传入 user.isOwner=false 时，即使 actorOpenid 在 owners 里也拒绝重启并写入 ext-deliver.log', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-ext-cap-'));
    tmpDirs.push(dir);
    const restartImpl = vi.fn(() => true);

    const caps = makeExtCaps({
      dataRoot: dir,
      owners: ['owner-1'],
      actorOpenid: 'owner-1', // 模拟建会话者是主人，但当前发言人不是主人
      isOwner: false,
      user: { openid: 'member-2', isOwner: false },
      selfName: 'demo-ext',
      restartImpl,
    });

    expect(caps.user?.isOwner).toBe(false);
    expect(caps.restart()).toBe(false);
    expect(restartImpl).not.toHaveBeenCalled();

    const log = readFileSync(join(dir, '.qqbot', 'ext-deliver.log'), 'utf8');
    expect(log).toContain('demo-ext');
    expect(log).toContain('restart');
    expect(log).toContain('ok=false');
  });

  it('调用方传入 user.isOwner=true 时放行重启', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-ext-cap-'));
    tmpDirs.push(dir);
    const restartImpl = vi.fn(() => true);

    const caps = makeExtCaps({
      dataRoot: dir,
      owners: ['owner-1'],
      actorOpenid: 'member-2',
      user: { openid: 'owner-1', isOwner: true },
      selfName: 'demo-ext',
      restartImpl,
    });

    expect(caps.user?.isOwner).toBe(true);
    expect(caps.restart()).toBe(true);
    expect(restartImpl).toHaveBeenCalledTimes(1);
  });
});
