/**
 * `examples/ext-hooks/data-root-guard.mjs` 的回归（2026-12-02）。
 *
 * 锁这些事 —— 每一条都对应一个"会静默失败"的真实坑：
 *  ① protect:false → 什么都不拦（装上不咬人是硬要求）；状态文件缺失同样放行；
 *  ② protect:true  → 写 dataRoot 被 deny，且 reason 是人话；
 *  ③ protect:true  → **读放行**、写工作区其它位置放行（不误伤）；
 *  ④ 相对路径按 **宿主的 `workingDirectory` 服务**解析（不是 `header.cwd`，
 *     那玩意 `cd` 之后就是错的）；
 *  ⑤ **拿不到实际工作目录时，相对路径必须拒绝**（fail-closed，不猜）；
 *  ⑥ `apply_patch` 走**补丁文本**里的 `*** Update File: …` 头，不靠假 `path` 字段；
 *  ⑦ 通过**符号链接/junction** 指向 dataRoot 的路径同样拦（真实路径比较）；
 *  ⑧ 大小写只在大小写不敏感的平台归一（不无条件 `toLowerCase`）。
 *
 * 另附一条「返回形状」守卫：`tools/pre-execute` 是 waterfall，
 * 拦截必须返回 `{kind:'deny'}` —— `return`（undefined）等于"不表态"→ 放行。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const MOD = pathToFileURL(
  join(process.cwd(), 'examples', 'ext-hooks', 'data-root-guard.mjs'),
).href;

const IS_WIN = process.platform === 'win32';

type Handler = (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>;
type Decision = { kind?: string; reason?: string };

const ALLOW = { kind: 'allow' };

let root = '';
let dataRoot = '';
let guardDir = '';

/**
 * 假 ctx。
 * @param wdValue 工作目录服务的返回值：`'absent'` = 服务没装；`null` = 装了但拿不到；
 *                字符串 = 正常值。**必须按宿主真实契约构造**（`workingDirectory.get(session)`）。
 */
function makeCtx(wdValue: string | null | 'absent') {
  const handlers: Handler[] = [];
  const subscribed: string[] = [];
  const wdService = wdValue === 'absent' ? undefined : { get: (_session: unknown) => wdValue };
  const ctx = {
    on(name: string, fn: Handler) { handlers.push(fn); subscribed.push(name); },
    off(_name: string, fn: Handler) {
      const i = handlers.indexOf(fn);
      if (i >= 0) handlers.splice(i, 1);
    },
    get(name: string) { return name === 'workingDirectory' ? wdService : undefined; },
  };
  return { ctx, handlers, subscribed };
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
async function mount(wdValue: string | null | 'absent' = root) {
  const mod = await import(MOD);
  expect(typeof mod.default).toBe('function');
  const { ctx, handlers, subscribed } = makeCtx(wdValue);
  const { logger, lines } = makeLogger();
  const ret = await mod.default({ ctx, logger, dataRoot, registerDispose: () => {} });
  expect(ret).toEqual({ ok: true, guarded: expect.any(String) });
  expect(subscribed).toContain('tools/pre-execute');
  expect(handlers.length).toBe(1);
  return { handler: handlers[0], lines };
}

/** 写保护状态（钩子读的是这个文件） */
function setProtect(on: boolean): void {
  mkdirSync(guardDir, { recursive: true });
  writeFileSync(join(guardDir, 'data-root-guard.json'),
    JSON.stringify({ protect: on, preset: 'workspace-write', at: Date.now() }), 'utf8');
}

/** 跑一次处理器：`next` 被调用 = 放行；返回 deny = 拦截 */
async function run(handler: Handler, name: string, args: unknown) {
  const called: string[] = [];
  const exec = {
    name,
    arguments: args,
    agent: { session: { header: { cwd: root } } },
  };
  const r = (await handler(exec, async () => { called.push('next'); return ALLOW; })) as Decision;
  return { passed: called.length === 1, decision: r };
}

/** 拼一个 V4A 补丁文本 */
function v4a(...lines: string[]): string {
  return ['*** Begin Patch', ...lines, '*** End Patch'].join('\n');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-guard-'));
  root = realpathSync.native ? realpathSync.native(root) : realpathSync(root);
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

  it('状态文件不存在 → 当不保护（只影响"少保护"，不误伤）', async () => {
    rmSync(join(guardDir, 'data-root-guard.json'), { force: true });
    const { handler } = await mount();
    const r = await run(handler, 'write', { file_path: join(dataRoot, 'x.txt'), content: 'hi' });
    expect(r.passed).toBe(true);
  });

  it('没有 ctx → 安静跳过，不抛错', async () => {
    const mod = await import(MOD);
    const { logger } = makeLogger();
    expect(await mod.default({ logger, dataRoot })).toEqual({ skipped: 'no-ctx' });
  });
});

describe('data-root-guard：protect:true 的拦截面', () => {
  it('写 dataRoot → deny，且 reason 是人话 + 带路径', async () => {
    setProtect(true);
    const { handler } = await mount();
    const target = join(dataRoot, 'x.txt');
    const r = await run(handler, 'write', { file_path: target, content: 'hi' });
    expect(r.passed).toBe(false);
    expect(r.decision.kind).toBe('deny');
    expect(r.decision.reason).toContain('禁止写入插件数据目录');
    expect(r.decision.reason).toContain(basename(target));
  });

  it('dataRoot 的子目录同样拦（.state / hooks / inbound / 多级）', async () => {
    setProtect(true);
    const { handler } = await mount();
    for (const sub of ['.state', 'hooks', 'inbound', join('a', 'b')]) {
      const r = await run(handler, 'edit', { file_path: join(dataRoot, sub, 'f.mjs') });
      expect(r.passed, sub).toBe(false);
    }
  });

  it('结构化写类工具都认（file_path / path 两种参数名）', async () => {
    setProtect(true);
    const { handler } = await mount();
    const cases: Array<[string, Record<string, unknown>]> = [
      ['write', { file_path: join(dataRoot, 'f.txt') }],
      ['edit', { file_path: join(dataRoot, 'f.txt'), old_string: 'a', new_string: 'b' }],
      ['str_replace_editor', { path: join(dataRoot, 'f.txt') }],
      ['notebook_edit', { path: join(dataRoot, 'f.ipynb') }],
      ['multi_edit', { file_path: join(dataRoot, 'f.txt') }],
    ];
    for (const [name, args] of cases) {
      const r = await run(handler, name, args);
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

  it('非写类工具（pwsh / read / bash / grep）不进拦截面', async () => {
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

  it('没有路径参数的 write 调用放行（拿不到目标就没有可拦的）', async () => {
    setProtect(true);
    const { handler } = await mount();
    const r = await run(handler, 'write', { content: 'hi' });
    expect(r.passed).toBe(true);
  });

  it('保护开启时诊断日志有记录（排错靠它）', async () => {
    setProtect(true);
    const { handler } = await mount();
    await run(handler, 'write', { file_path: join(dataRoot, 'log.txt') });
    const { readFileSync } = await import('node:fs');
    const log = readFileSync(join(guardDir, 'data-root-guard-diag.log'), 'utf8');
    expect(log).toContain('BLOCK write');
  });
});

describe('data-root-guard：apply_patch 走补丁文本', () => {
  it('补丁里 Update File 指向 dataRoot → 拦', async () => {
    setProtect(true);
    const { handler } = await mount();
    const r = await run(handler, 'apply_patch', {
      patch: v4a(`*** Update File: ${join(dataRoot, 'x.txt')}`, '@@ -1 +1 @@', '-a', '+b'),
    });
    expect(r.passed).toBe(false);
    expect(r.decision.kind).toBe('deny');
  });

  it('补丁里 Add File / Delete File / Move to 指向 dataRoot → 都拦', async () => {
    setProtect(true);
    const { handler } = await mount();
    const heads = [
      `*** Add File: ${join(dataRoot, 'new.txt')}`,
      `*** Delete File: ${join(dataRoot, 'old.txt')}`,
      `*** Move to: ${join(dataRoot, 'moved.txt')}`,
    ];
    for (const head of heads) {
      const r = await run(handler, 'apply_patch', { patch: v4a(head) });
      expect(r.passed, head).toBe(false);
    }
  });

  it('补丁只动工作区其它位置 → 放行', async () => {
    setProtect(true);
    const { handler } = await mount();
    const r = await run(handler, 'apply_patch', {
      patch: v4a(`*** Update File: ${join(root, 'ok.txt')}`, '@@ -1 +1 @@', '-a', '+b'),
    });
    expect(r.passed).toBe(true);
  });

  it('补丁里一条命中就拦（多文件补丁）', async () => {
    setProtect(true);
    const { handler } = await mount();
    const r = await run(handler, 'apply_patch', {
      patch: v4a(
        `*** Update File: ${join(root, 'ok.txt')}`,
        `*** Add File: ${join(dataRoot, 'evil.txt')}`,
      ),
    });
    expect(r.passed).toBe(false);
  });

  it('补丁文本认不出来（无文件头）→ 放行，且文档已把它列进"拦不住的"', async () => {
    setProtect(true);
    const { handler } = await mount();
    const r = await run(handler, 'apply_patch', { patch: '*** Begin Patch\n*** End Patch' });
    expect(r.passed).toBe(true);
  });
});

describe('data-root-guard：相对路径按实际工作目录解析', () => {
  it('工作目录已在 dataRoot 里 → 相对路径被拦', async () => {
    setProtect(true);
    const { handler } = await mount(dataRoot); // 宿主服务说"我现在就在 dataRoot"
    const r = await run(handler, 'write', { file_path: 'x.txt' });
    expect(r.passed).toBe(false);
    expect(r.decision.reason).toContain('禁止写入插件数据目录');
  });

  it('工作目录在工作区、相对路径也落在工作区 → 放行', async () => {
    setProtect(true);
    const { handler } = await mount(join(root, 'work'));
    const r = await run(handler, 'write', { file_path: 'ok.txt' });
    expect(r.passed).toBe(true);
  });

  it('`../` 绕回 dataRoot 也要拦', async () => {
    setProtect(true);
    const { handler } = await mount(join(dataRoot, 'sub'));
    const r = await run(handler, 'write', { file_path: '../x.txt' });
    expect(r.passed).toBe(false);
  });

  it('★ 拿不到实际工作目录 + 相对路径 → **拒绝**（fail-closed，不回落 header.cwd）', async () => {
    setProtect(true);
    for (const wd of ['absent', null] as const) {
      const { handler } = await mount(wd);
      const r = await run(handler, 'write', { file_path: 'x.txt' });
      expect(r.passed, `wd=${String(wd)} 应该拒绝`).toBe(false);
      expect(r.decision.kind).toBe('deny');
      expect(r.decision.reason).toContain('无法确定当前工作目录');
    }
  });

  it('拿不到工作目录 + **绝对路径** 仍照常判（不受影响）', async () => {
    setProtect(true);
    const { handler } = await mount('absent');
    expect((await run(handler, 'write', { file_path: join(dataRoot, 'x.txt') })).passed).toBe(false);
    expect((await run(handler, 'write', { file_path: join(root, 'ok.txt') })).passed).toBe(true);
  });
});

describe('data-root-guard：真实路径（符号链接 / junction）', () => {
  it('工作区里的链接指向 dataRoot → 走链接写也被拦', async () => {
    setProtect(true);
    const linkPath = join(root, 'innocent');
    let made = false;
    try {
      symlinkSync(dataRoot, linkPath, IS_WIN ? 'junction' : 'dir');
      made = true;
    } catch { /* 没有创建链接的权限 ⇒ 跳过（本机/CI 环境差异） */ }
    if (!made) return;

    const { handler } = await mount();
    const r = await run(handler, 'write', { file_path: join(linkPath, 'evil.txt') });
    expect(r.passed).toBe(false);
    expect(r.decision.reason).toContain('禁止写入插件数据目录');
  });
});

describe('data-root-guard：Windows 根相对路径（无盘符）', () => {
  it('`\\work\\x` / `/work/x` → 拒绝（不猜是哪个盘，进程盘符与会话盘符可能不同）', async () => {
    if (!IS_WIN) return;
    setProtect(true);
    const { handler } = await mount(join(dataRoot, 'sub'));
    for (const p of ['\\work\\x.txt', '/work/x.txt']) {
      const r = await run(handler, 'write', { file_path: p });
      expect(r.passed, p).toBe(false);
      expect(r.decision.kind).toBe('deny');
      expect(r.decision.reason).toContain('缺少盘符');
    }
  });

  it('UNC 路径（`\\\\server\\share`）不算根相对，照常判', async () => {
    if (!IS_WIN) return;
    setProtect(true);
    const { handler } = await mount();
    const r = await run(handler, 'write', { file_path: '\\\\server\\share\\x.txt' });
    expect(r.passed).toBe(true); // 区外
  });
});

describe('data-root-guard：大小写', () => {
  it('大小写不敏感的平台：大小写变体同样拦', async () => {
    if (!IS_WIN) return; // Linux 上两个目录确实不同，不该拦
    setProtect(true);
    const { handler } = await mount();
    const upper = join(root, basename(dataRoot).toUpperCase(), 'x.txt');
    const r = await run(handler, 'write', { file_path: upper });
    expect(r.passed).toBe(false);
  });
});

describe('data-root-guard：收尾', () => {
  it('dispose 时摘掉监听器（不然 reload 会越叠越多）', async () => {
    const mod = await import(MOD);
    const handlers: Handler[] = [];
    const disposers: Array<() => void> = [];
    const ctx = {
      on(_n: string, fn: Handler) { handlers.push(fn); },
      off(_n: string, fn: Handler) {
        const i = handlers.indexOf(fn);
        if (i >= 0) handlers.splice(i, 1);
      },
      get() { return undefined; },
    };
    const { logger } = makeLogger();
    await mod.default({ ctx, logger, dataRoot, registerDispose: (fn: () => void) => { disposers.push(fn); } });
    expect(handlers.length).toBe(1);
    expect(disposers.length).toBe(1);
    disposers[0]();
    expect(handlers.length).toBe(0);
  });

  it('诊断日志超限会轮转（不无限长）', async () => {
    const { writeFileSync } = await import('node:fs');
    setProtect(true);
    const logFile = join(guardDir, 'data-root-guard-diag.log');
    writeFileSync(logFile, 'x'.repeat(600 * 1024), 'utf8');
    const { handler } = await mount();
    await run(handler, 'write', { file_path: join(dataRoot, 'rot.txt') });
    const { existsSync } = await import('node:fs');
    expect(existsSync(`${logFile}.1`)).toBe(true);
  });

  it('dirname(路径) 存在性：dataRoot 与目标都可能不存在时也不崩', async () => {
    setProtect(true);
    const { handler } = await mount();
    const ghost = join(root, 'ghost', 'deeper');
    expect((await run(handler, 'write', { file_path: join(ghost, 'x.txt') })).passed).toBe(true);
    expect(dirname(ghost)).toBeTruthy();
  });
});
