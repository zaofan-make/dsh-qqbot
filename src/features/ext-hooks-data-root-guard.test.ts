/**
 * `examples/ext-hooks/data-root-guard.mjs` 的回归（2026-12-02）。
 *
 * 锁五件事 —— 每一条都对应一个"会静默失败"的真实坑：
 *  ① protect:false → 什么都不拦（装上不咬人是硬要求）；
 *  ② protect:true  → 写 dataRoot 被 deny，且 reason 是人话；
 *  ③ protect:true  → **读放行**、写工作区其它位置放行（不误伤）；
 *  ④ 相对路径按 **实际 cwd**（`sessionProjections.workingDirectory`）解析 ——
 *    只认 `header.cwd` 的话，用户 `cd` 一下就能逃逸（fail-open）；
 *  ⑤ 非写类工具（`pwsh` / `read`）不进拦截面。
 *
 * 另附一条「返回形状」守卫：`tools/pre-execute` 是 waterfall，
 * 拦截必须返回 `{kind:'deny'}` —— `return`（undefined）等于"不表态"→ 放行。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const MOD = pathToFileURL(
  join(process.cwd(), 'examples', 'ext-hooks', 'data-root-guard.mjs'),
).href;

type Handler = (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>;
type Decision = { kind?: string; reason?: string };

const ALLOW = { kind: 'allow' };

let root = '';
let dataRoot = '';
let guardDir = '';

/** 假 ctx：只用到 `on` / `off` / `get` —— 收集注册的处理器 */
function makeCtx(proj?: { stateOf: (s: unknown, k: string) => unknown }) {
  const handlers: Handler[] = [];
  const disposed: string[] = [];
  const ctx = {
    on(name: string, fn: Handler) { handlers.push(fn); disposed.push(`on:${name}`); },
    off(_name: string, fn: Handler) {
      const i = handlers.indexOf(fn);
      if (i >= 0) handlers.splice(i, 1);
    },
    get(name: string) { return name === 'sessionProjections' ? proj : undefined; },
  };
  return { ctx, handlers, disposed };
}

function makeLogger() {
  const lines: string[] = [];
  const push = (lvl: string) => (m: string) => { lines.push(`${lvl} ${m}`); };
  return {
    logger: { info: push('info'), warn: push('warn'), error: push('error'), debug: push('debug') },
    lines,
  };
}

/** 装载钩子，拿回它注册的 `tools/pre-execute` 处理器 */
async function mount(proj?: { stateOf: (s: unknown, k: string) => unknown }) {
  const mod = await import(MOD);
  expect(typeof mod.default).toBe('function');
  const { ctx, handlers, disposed } = makeCtx(proj);
  const { logger, lines } = makeLogger();
  const env = { ctx, logger, dataRoot, dataRootUser: dataRoot, registerDispose: () => {} };
  const ret = await mod.default(env);
  expect(ret).toEqual({ ok: true, guarded: expect.any(String) });
  expect(disposed).toContain('on:tools/pre-execute');
  // handlers[0] 就是那个 pre-execute 处理器
  expect(handlers.length).toBe(1);
  return { handler: handlers[0], lines };
}

/** 写保护状态（钩子读的是这个文件） */
function setProtect(on: boolean): void {
  mkdirSync(dirname(join(guardDir, 'x.json')), { recursive: true });
  writeFileSync(join(guardDir, 'data-root-guard.json'),
    JSON.stringify({ protect: on, preset: 'workspace-write', at: Date.now() }), 'utf8');
}

/** 跑一次处理器：`next` 被调用 = 放行；返回 deny = 拦截 */
async function run(handler: Handler, name: string, args: unknown, sessionCwd = root) {
  const called: string[] = [];
  const exec = { name, arguments: args, agent: { session: { header: { cwd: sessionCwd } } } };
  const r = (await handler(exec, async () => { called.push('next'); return ALLOW; })) as Decision;
  return { passed: called.length === 1, decision: r };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-guard-'));
  dataRoot = join(root, 'data');
  guardDir = join(dataRoot, '.qqbot-extensions', '.state');
  mkdirSync(guardDir, { recursive: true });
});

afterEach(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows 偶发占用 */ }
});

describe('data-root-guard：开关', () => {
  it('protect:false → 写 dataRoot 也放行（装上不咬人）', async () => {
    setProtect(false);
    const { handler } = await mount();
    const r = await run(handler, 'write', { file_path: join(dataRoot, 'x.txt'), content: 'hi' });
    expect(r.passed).toBe(true);
    expect(r.decision).toEqual(ALLOW);
  });

  it('状态文件不存在 → 当不保护（fail-open 只影响"少保护"）', async () => {
    rmSync(join(guardDir, 'data-root-guard.json'), { force: true });
    const { handler } = await mount();
    const r = await run(handler, 'write', { file_path: join(dataRoot, 'x.txt'), content: 'hi' });
    expect(r.passed).toBe(true);
  });

  it('没有 ctx → 安静跳过，不抛错', async () => {
    const mod = await import(MOD);
    const { logger } = makeLogger();
    const ret = await mod.default({ logger, dataRoot });
    expect(ret).toEqual({ skipped: 'no-ctx' });
  });
});

describe('data-root-guard：protect:true 的拦截面', () => {
  it('写 dataRoot → deny，且 reason 是人话', async () => {
    setProtect(true);
    const { handler } = await mount();
    const target = join(dataRoot, 'x.txt');
    const r = await run(handler, 'write', { file_path: target, content: 'hi' });
    expect(r.passed).toBe(false);
    expect(r.decision.kind).toBe('deny');
    expect(r.decision.reason).toContain('禁止写入插件数据目录');
    expect(r.decision.reason).toContain(target);
  });

  it('dataRoot 的子目录同样拦（.state / hooks / inbound）', async () => {
    setProtect(true);
    const { handler } = await mount();
    for (const sub of ['.state', 'hooks', 'inbound', join('a', 'b')]) {
      const r = await run(handler, 'edit', { file_path: join(dataRoot, sub, 'f.mjs') });
      expect(r.passed).toBe(false);
    }
  });

  it('六个写类工具都认（file_path / path）', async () => {
    setProtect(true);
    const { handler } = await mount();
    for (const name of ['write', 'edit', 'str_replace_editor', 'apply_patch', 'notebook_edit', 'multi_edit']) {
      const r = await run(handler, name, { path: join(dataRoot, 'f.txt') });
      expect(r.passed, `${name} 应该被拦`).toBe(false);
    }
  });

  it('读 dataRoot → 放行（沙箱本来就不限读）', async () => {
    setProtect(true);
    const { handler } = await mount();
    const r = await run(handler, 'read', { file_path: join(dataRoot, 'x.txt') });
    expect(r.passed).toBe(true);
  });

  it('写工作区其它位置 → 放行（不误伤）', async () => {
    setProtect(true);
    const { handler } = await mount();
    const r = await run(handler, 'write', { file_path: join(root, 'ok.txt'), content: 'hi' });
    expect(r.passed).toBe(true);
  });

  it('前缀相近的兄弟目录不算内部（/data 不该匹配 /data-other）', async () => {
    setProtect(true);
    const { handler } = await mount();
    const r = await run(handler, 'write', { file_path: `${dataRoot}-other${sep}x.txt` });
    expect(r.passed).toBe(true);
  });

  it('非写类工具（pwsh / read / bash）不进拦截面', async () => {
    setProtect(true);
    const { handler } = await mount();
    for (const name of ['pwsh', 'read', 'bash', 'grep']) {
      const r = await run(handler, name, { command: `Set-Content ${join(dataRoot, 'x.txt')} hi` });
      expect(r.passed, `${name} 不在 WRITE_TOOLS 里`).toBe(true);
    }
  });

  it('arguments 是 JSON 字符串也认（有些调用方会序列化）', async () => {
    setProtect(true);
    const { handler } = await mount();
    const r = await run(handler, 'write', JSON.stringify({ file_path: join(dataRoot, 'x.txt') }));
    expect(r.passed).toBe(false);
  });

  it('没有路径参数的写类调用放行（apply_patch 用 patch 文本）', async () => {
    setProtect(true);
    const { handler } = await mount();
    const r = await run(handler, 'apply_patch', { patch: '*** Begin Patch' });
    expect(r.passed).toBe(true);
  });
});

describe('data-root-guard：相对路径按实际 cwd 解析（cwd 逃逸）', () => {
  it('cwd 已在 dataRoot 里 → 相对路径被拦', async () => {
    setProtect(true);
    // 投影说"我现在就在 dataRoot 里"，权限边界 header.cwd 仍是工作区
    const { handler } = await mount({
      stateOf: (_s, k) => (k === 'workingDirectory' ? dataRoot : undefined),
    });
    const r = await run(handler, 'write', { file_path: 'x.txt' }, root);
    expect(r.passed).toBe(false);
    expect(r.decision.reason).toContain('禁止写入插件数据目录');
  });

  it('cwd 在工作区、相对路径也指向工作区 → 放行', async () => {
    setProtect(true);
    const { handler } = await mount({
      stateOf: (_s, k) => (k === 'workingDirectory' ? join(root, 'work') : undefined),
    });
    const r = await run(handler, 'write', { file_path: 'ok.txt' }, root);
    expect(r.passed).toBe(true);
  });

  it('没有投影服务 → 回落 header.cwd（不是崩，也不是 everywhere 都拦）', async () => {
    setProtect(true);
    const { handler } = await mount();
    const r = await run(handler, 'write', { file_path: 'ok.txt' }, join(root, 'work'));
    expect(r.passed).toBe(true);
  });

  it('`../` 绕回 dataRoot 也要拦', async () => {
    setProtect(true);
    const { handler } = await mount({
      stateOf: (_s, k) => (k === 'workingDirectory' ? join(dataRoot, 'sub') : undefined),
    });
    const r = await run(handler, 'write', { file_path: '../x.txt' });
    expect(r.passed).toBe(false);
  });
});
