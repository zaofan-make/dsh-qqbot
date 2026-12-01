/**
 * `computeWakeBusy()` 的回归测试（2026-12-01 CodeRabbit/子代理审查要求补）。
 *
 * ## 为什么这几条特别重要
 *
 * 这轮两个 **Major** 都是"接口名/入参写错，但被 `typeof` 检查静默吞掉"：
 *
 * | bug | 写错的地方 | 后果 |
 * |---|---|---|
 * | A2 | `jobs.list()` 少传 caller | 宿主过滤 `owner === undefined \|\| owner.id === caller` ⇒ 不传 caller 时**自己的 job 全被排除**，`busy.jobs` 恒 0 |
 * | A3 | 用了 `subagents.listChildren`（那不是服务的公开方法） | `typeof !== 'function'` ⇒ 静默跳过，`busy.children` 恒 0 |
 *
 * 而 `busy.jobs` 是**唯一**能挡住 `run_in_background` workflow 的守卫 —— 它恒 0 就等于这次安全阀白做。
 */
import { describe, it, expect, vi } from 'vitest';
import { computeWakeBusy } from './middleware-setup.js';

type Any = unknown;

function fakeLogger(): { logger: Any; warns: string[] } {
  const warns: string[] = [];
  return {
    warns,
    logger: {
      info: () => {},
      warn: (m: string) => { warns.push(String(m)); },
      error: () => {},
      debug: () => {},
    },
  };
}

function fakeCtx(services: Record<string, unknown>): Any {
  return { get: (name: string) => services[name] };
}

function fakeManager(agent: unknown): Any {
  return { findByPeer: () => (agent ? { agent } : undefined) };
}

const AGENT = { id: 'AGENT-ID', session: { id: 'SESSION-ID' } };

describe('computeWakeBusy', () => {
  it('★A2 jobs.list 必须收到 **agent.id**（不是 session.id，也不是不传）', async () => {
    const { logger } = fakeLogger();
    const list = vi.fn(() => []);
    await computeWakeBusy(fakeCtx({ jobs: { list } }), fakeManager(AGENT), 'group', 'G1', logger);
    expect(list).toHaveBeenCalledTimes(1);
    // 不传 ⇒ 宿主按 `owner === undefined || owner.id === undefined` 过滤 ⇒ 自己的 job 全丢
    expect(list.mock.calls[0]![0]).toBe('AGENT-ID');
  });

  it('★A2 running 与 stopping 都要算（stopping = 正在 kill 还没结束，那时切模式一样被 abort）', async () => {
    const { logger } = fakeLogger();
    const list = () => [
      { status: 'running' },
      { status: 'stopping' },
      { status: 'completed' },
      { status: 'killed' },
      { status: 'failed' },
      { status: undefined },
    ];
    const r = await computeWakeBusy(fakeCtx({ jobs: { list } }), fakeManager(AGENT), 'group', 'G1', logger);
    expect(r.jobs).toBe(2);
    expect(r.reason).toContain('2 jobs');
  });

  it('★A3 子代理用 listDescendants，只数 kind=child 且 activity=running', async () => {
    const { logger } = fakeLogger();
    const listDescendants = vi.fn(async () => [
      { kind: 'child', activity: 'running' },
      { kind: 'child', activity: 'inactive' },
      { kind: 'child', activity: 'running' },
      { kind: 'diagnostic', activity: 'running' },   // 诊断行不算
    ]);
    const r = await computeWakeBusy(
      fakeCtx({ subagents: { listDescendants } }),
      fakeManager(AGENT), 'group', 'G1', logger,
    );
    expect(listDescendants).toHaveBeenCalledWith('SESSION-ID', undefined);
    expect(r.children).toBe(2);
  });

  it('pty 走 hasOwnerActivity，且判定结果直接进 busy.pty', async () => {
    const { logger } = fakeLogger();
    const hasOwnerActivity = vi.fn(() => true);
    const r = await computeWakeBusy(
      fakeCtx({ terminals: { hasOwnerActivity } }), fakeManager(AGENT), 'group', 'G1', logger,
    );
    expect(hasOwnerActivity).toHaveBeenCalledWith(AGENT);
    expect(r.pty).toBe(true);
    expect(r.reason).toContain('pty');
  });

  it('服务全没装 ⇒ 全 0、不抛、**也不该告警**（那是正常降级，不是接口出错）', async () => {
    const { logger, warns } = fakeLogger();
    const r = await computeWakeBusy(fakeCtx({}), fakeManager(AGENT), 'group', 'G1', logger);
    expect(r).toEqual({ pty: false, jobs: 0, children: 0, reason: '' });
    // ★ B1/B2：服务没装 ≠ 接口不符。误报会把下一个人带去查根本不存在的"接口改动"
    expect(warns).toHaveLength(0);
  });

  it('服务在但方法不对 ⇒ 必须告警（这才是我们的 bug）', async () => {
    const { logger, warns } = fakeLogger();
    const r = await computeWakeBusy(
      fakeCtx({ jobs: { listt: () => [] }, subagents: { listChildren: () => [] } }),
      fakeManager(AGENT), 'group', 'G1', logger,
    );
    expect(r.jobs).toBe(0);
    expect(r.children).toBe(0);
    expect(warns.length).toBeGreaterThan(0);       // ★ 喊出来
    expect(warns.join('\n')).toContain('接口不符');
  });

  it('拿不到 agent ⇒ 全 0、不抛', async () => {
    const { logger } = fakeLogger();
    const r = await computeWakeBusy(fakeCtx({ jobs: { list: () => [{ status: 'running' }] } }), fakeManager(undefined), 'group', 'G1', logger);
    expect(r.jobs).toBe(0);
  });

  it('服务在但方法抛错 ⇒ 当 0，且不影响其它来源', async () => {
    const { logger } = fakeLogger();
    const r = await computeWakeBusy(
      fakeCtx({
        jobs: { list: () => { throw new Error('boom'); } },
        terminals: { hasOwnerActivity: () => true },
      }),
      fakeManager(AGENT), 'group', 'G1', logger,
    );
    expect(r.jobs).toBe(0);
    expect(r.pty).toBe(true);       // ★ 单条失败不能拖垮其余
  });

  it('不给 pluginCtx（老调用方）⇒ 全 0', async () => {
    const { logger } = fakeLogger();
    const r = await computeWakeBusy(undefined, fakeManager(AGENT), 'group', 'G1', logger);
    expect(r.reason).toBe('');
    expect(r.jobs + r.children).toBe(0);
  });
});
