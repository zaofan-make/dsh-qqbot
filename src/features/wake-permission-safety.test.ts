/**
 * `wake-permission.mjs` 的**安全阀**行为测试（2026-12-01 审查要求）。
 *
 * ## 这里锁的是三件事
 *
 * ① **有活就不切** —— 切权限会 abort 正在跑的 workflow（`sandbox mode changed`）
 *    或在本会话有 pty 时直接抛错，所以 `busy` 非空时不能切；
 * ② **欠账不能给错人**（A1）—— 欠账是**上一回合**的判据，本回合判据变了就必须作废：
 *    否则「上回合主人在场 → 欠 full-access；本回合只有路人」会让**路人拿到全权**；
 * ③ **欠账也不能白丢** —— 判据没变就等下一回合补上，不能"忙一次就永远不切"。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const EXT_FILE = fileURLToPath(new URL('../../examples/ext-inbound/wake-permission.mjs', import.meta.url));

let root = '';
let seq = 0;

/** 每个用例装一份**全新模块**（模块内有 lastSwitchAt / pendingPreset 两份状态表，必须隔离） */
async function freshExt(): Promise<{ onWake: (w: unknown) => Promise<void> }> {
  seq += 1;
  return (await import(`${pathToFileURL(EXT_FILE).href}?t=${Date.now()}-${seq}`)) as never;
}

/** 写一份配置（enabled=true + 指定覆盖项） */
function writeCfg(over: Record<string, unknown> = {}): void {
  const dir = join(root, '.qqbot-extensions', '.state', 'ext-config');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'wake-permission.json'),
    JSON.stringify({ enabled: true, scopeMode: 'both', minSwitchIntervalSec: 0, debug: false, ...over }),
    'utf8',
  );
}

const OWNER = 'OWNER-1';
const OTHER = 'OTHER-1';

function fakeLogger(): unknown {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
}

/** 造一个 wake；`speakers` 决定这一段里谁说过话 */
function wakeOf(opts: {
  speakers: string[];
  preset?: string;
  busy?: unknown;
  switches?: string[];
}): unknown {
  const switches = opts.switches ?? [];
  return {
    dataRoot: root,
    scope: 'group',
    peerId: 'G1',
    messageId: 'M1',
    senderId: opts.speakers[opts.speakers.length - 1] ?? OTHER,
    isOwner: opts.speakers.includes(OWNER),
    owners: [OWNER],
    path: 'followup',
    origin: 'message',
    segment: {
      items: opts.speakers.map((s, i) => ({ id: `m${i}`, s, n: s, t: Date.now(), x: 'hi' })),
      hasOwner: opts.speakers.includes(OWNER),
      ownerCount: opts.speakers.filter((s) => s === OWNER).length,
      total: opts.speakers.length,
      capturedAt: Date.now(),
    },
    busy: opts.busy,
    currentPermissionPreset: () => String(opts.preset ?? 'workspace-write'),
    switchPermissionPreset: async (p: string) => { switches.push(p); return { ok: true, msg: 'ok' }; },
    logger: fakeLogger(),
  };
}

const BUSY_JOBS = { pty: false, jobs: 1, children: 0, reason: '1 jobs' };
const IDLE = { pty: false, jobs: 0, children: 0, reason: '' };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-wakeperm-'));
  writeCfg();
});

afterEach(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows 偶发占用 */ }
});

describe('wake-permission · busy 安全阀', () => {
  it('★ 有活就不切，但把目标档记成欠账', async () => {
    const ext = await freshExt();
    const switches: string[] = [];
    await ext.onWake(wakeOf({ speakers: [OTHER], preset: 'workspace-write', busy: BUSY_JOBS, switches }));
    expect(switches).toEqual([]);   // 没切
  });

  it('★ 欠账只在「本轮判据仍要它」时才补（A1）', async () => {
    const ext = await freshExt();
    // 回合 1：只有路人 + 有活 ⇒ 欠 read-only
    const s1: string[] = [];
    await ext.onWake(wakeOf({ speakers: [OTHER], preset: 'workspace-write', busy: BUSY_JOBS, switches: s1 }));
    expect(s1).toEqual([]);

    // 回合 2：**主人在场** + 不忙 ⇒ 判据变成 full-access，旧账（read-only）必须作废
    const s2: string[] = [];
    await ext.onWake(wakeOf({ speakers: [OWNER], preset: 'workspace-write', busy: IDLE, switches: s2 }));
    expect(s2).toEqual(['danger-full-access']);   // ★ 不能是 ['read-only']
  });

  it('★A1 场景2：欠账绝不能给不在场的人升权', async () => {
    const ext = await freshExt();
    // 回合 1：主人在场 + 有活 ⇒ 欠 full-access
    const s1: string[] = [];
    await ext.onWake(wakeOf({ speakers: [OWNER], preset: 'read-only', busy: BUSY_JOBS, switches: s1 }));
    expect(s1).toEqual([]);

    // 回合 2：**只有路人** + 不忙 ⇒ 必须降只读，不能把 full-access 补给他
    const s2: string[] = [];
    await ext.onWake(wakeOf({ speakers: [OTHER], preset: 'danger-full-access', busy: IDLE, switches: s2 }));
    expect(s2).toEqual(['read-only']);            // ★ 不能是 ['danger-full-access']
  });

  it('判据没变 ⇒ 下一回合补切（欠账不白丢）', async () => {
    const ext = await freshExt();
    const s1: string[] = [];
    await ext.onWake(wakeOf({ speakers: [OTHER], preset: 'workspace-write', busy: BUSY_JOBS, switches: s1 }));
    expect(s1).toEqual([]);

    const s2: string[] = [];
    await ext.onWake(wakeOf({ speakers: [OTHER], preset: 'workspace-write', busy: IDLE, switches: s2 }));
    expect(s2).toEqual(['read-only']);            // 补切成功
  });

  it('busy 缺省（老内核 / 服务没装）⇒ 等同于不忙，行为与旧版一致', async () => {
    const ext = await freshExt();
    const switches: string[] = [];
    await ext.onWake(wakeOf({ speakers: [OTHER], preset: 'workspace-write', switches }));
    expect(switches).toEqual(['read-only']);
  });

  it('skipWhenBusy=false 时照旧切（尊重用户关掉开关）', async () => {
    writeCfg({ skipWhenBusy: false });
    const ext = await freshExt();
    const switches: string[] = [];
    await ext.onWake(wakeOf({ speakers: [OTHER], preset: 'workspace-write', busy: BUSY_JOBS, switches }));
    expect(switches).toEqual(['read-only']);
  });

  it('已是这档 ⇒ 不切也不欠账', async () => {
    const ext = await freshExt();
    const switches: string[] = [];
    await ext.onWake(wakeOf({ speakers: [OTHER], preset: 'read-only', busy: IDLE, switches }));
    expect(switches).toEqual([]);
    // 下一回合忙起来也不该"补切"（压根没欠）
    const s2: string[] = [];
    await ext.onWake(wakeOf({ speakers: [OTHER], preset: 'read-only', busy: IDLE, switches: s2 }));
    expect(s2).toEqual([]);
  });

  it('pty 也算忙（这条最硬：切了会直接抛错）', async () => {
    const ext = await freshExt();
    const switches: string[] = [];
    await ext.onWake(wakeOf({
      speakers: [OTHER], preset: 'workspace-write', switches,
      busy: { pty: true, jobs: 0, children: 0, reason: 'pty' },
    }));
    expect(switches).toEqual([]);
  });

  it('★ 先欠了账、之后关掉 skipWhenBusy ⇒ 该切还是得切（CodeRabbit #117）', async () => {
    const ext = await freshExt();
    // 回合 1：默认开关开着 + 有活 ⇒ 只记账、不切
    const s1: string[] = [];
    await ext.onWake(wakeOf({ speakers: [OTHER], preset: 'workspace-write', busy: BUSY_JOBS, switches: s1 }));
    expect(s1).toEqual([]);

    // 用户改配置关掉开关
    writeCfg({ skipWhenBusy: false });

    // 回合 2：**仍然忙**，但开关关了 ⇒ 欠账分支不能再用 isBusy 挡住，必须切
    const s2: string[] = [];
    await ext.onWake(wakeOf({ speakers: [OTHER], preset: 'workspace-write', busy: BUSY_JOBS, switches: s2 }));
    expect(s2).toEqual(['read-only']);   // 旧实现这里是 []（永远卡在欠账分支）
  });
});
