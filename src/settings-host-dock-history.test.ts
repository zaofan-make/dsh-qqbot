import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as liveMsgHistory from './features/msg-history.js';

let mockMsgHistoryOverride: Partial<typeof liveMsgHistory> | null = null;
let mockMsgHistoryThrowOnRead: Error | null = null;

vi.mock('../dist/features/msg-history.js', () => ({
  get KEEP_DAYS() {
    return mockMsgHistoryOverride?.KEEP_DAYS ?? liveMsgHistory.KEEP_DAYS;
  },
  historyPeerDirName: (...args: Parameters<typeof liveMsgHistory.historyPeerDirName>) => {
    if (mockMsgHistoryOverride?.historyPeerDirName) return mockMsgHistoryOverride.historyPeerDirName(...args);
    return liveMsgHistory.historyPeerDirName(...args);
  },
  readMsgHistory: (...args: Parameters<typeof liveMsgHistory.readMsgHistory>) => {
    if (mockMsgHistoryThrowOnRead) throw mockMsgHistoryThrowOnRead;
    if (mockMsgHistoryOverride?.readMsgHistory) return mockMsgHistoryOverride.readMsgHistory(...args);
    return liveMsgHistory.readMsgHistory(...args);
  },
}));

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function localDayStr(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function writePrimaryJsonl(dataRoot: string, scope: 'group' | 'c2c', peerId: string, day: string, lines: string[]) {
  const dir = join(dataRoot, '.qqbot', 'msg-history', liveMsgHistory.historyPeerDirName(scope, peerId));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${day}.jsonl`), lines.join('\n') + '\n', 'utf8');
}

describe('A4: /api/qqbot-settings/dock-data?what=history', () => {
  const routes = new Map<string, any>();
  const disposers: (() => void)[] = [];
  let root: string;

  beforeAll(async () => {
    mkdirSync(resolve('.tmp'), { recursive: true });
    root = mkdtempSync(resolve('.tmp/dock-history-a4-'));
    const profile = join(root, 'profiles', 'web');
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, 'cordis.patch.yml'), '[]\n');
    vi.stubEnv('DSH_HOME', root);
    vi.stubEnv('DSH_PROFILE_DIR', profile);
    vi.stubEnv('DSH_PROFILE', 'web');
    const { apply } = await import('../settings-host.js');
    apply({
      settings: { describe: () => [{ ns: 'im-qqbot', value: {}, revision: 1 }] },
      webServer: {
        register: (route: any) => { routes.set(route.path, route.handler); return () => routes.delete(route.path); },
      },
      effect: (cb: () => (() => void) | undefined) => {
        const d = cb();
        if (typeof d === 'function') disposers.push(d);
      },
      on: () => () => {},
      emit: vi.fn(),
    });
  });

  afterEach(() => {
    mockMsgHistoryOverride = null;
    mockMsgHistoryThrowOnRead = null;
    vi.useRealTimers();
  });

  afterAll(() => {
    for (const d of disposers.reverse()) d();
    vi.unstubAllEnvs();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function request(url: string) {
    const handler = routes.get('/api/qqbot-settings/dock-data');
    expect(handler).toBeTypeOf('function');
    const req = Object.assign(Readable.from([]), {
      method: 'GET',
      url,
      headers: { host: 'localhost' },
    });
    let status: number | undefined;
    let text = '';
    await handler(req, {
      writeHead: (code: number) => { status = code; },
      end: (v: string) => { text = v; },
    });
    return { status, body: JSON.parse(text) };
  }

  it('基线复现：现行 group_demo 目录可读、三条取二返回第 2/3 条（旧→新）、且不外泄 _nx', async () => {
    const now = new Date(2026, 11, 29, 12, 0, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const dataRoot = join(root, 'dr-basic');
    const day = localDayStr(now);
    writePrimaryJsonl(dataRoot, 'group', 'demo', day, [
      JSON.stringify({ id: 'm1', s: 'u1', n: '一', t: now.getTime() - 30_000, k: 'text', x: '第一条' }),
      'not-valid-json{',
      JSON.stringify({ id: 'm2', s: 'u2', n: '二', t: now.getTime() - 20_000, k: 'text', x: '第二条' }),
      JSON.stringify({ id: 'm3', s: 'u3', n: '三', t: now.getTime() - 10_000, k: 'text', x: '第三条' }),
    ]);

    const r2 = await request(`/api/qqbot-settings/dock-data?what=history&scope=group&peer=demo&limit=2&dataRoot=${encodeURIComponent(dataRoot)}`);
    expect(r2.status).toBe(200);
    expect(r2.body.ok).toBe(true);
    expect(r2.body.messages.map((m: any) => m.id)).toEqual(['m2', 'm3']);
    for (const m of r2.body.messages) {
      expect(m).not.toHaveProperty('_nx');
    }

    const r1 = await request(`/api/qqbot-settings/dock-data?what=history&scope=group&peer=demo&limit=1&dataRoot=${encodeURIComponent(dataRoot)}`);
    expect(r1.body.messages.map((m: any) => m.id)).toEqual(['m3']);
  });

  it('群和私聊同 ID 严格隔离 + 两个 dataRoot 严格隔离', async () => {
    const now = new Date(2026, 11, 29, 12, 0, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const dr1 = join(root, 'dr-iso-1');
    const dr2 = join(root, 'dr-iso-2');
    const day = localDayStr(now);

    writePrimaryJsonl(dr1, 'group', 'same-id', day, [
      JSON.stringify({ id: 'g1', s: 'u1', n: '群', t: now.getTime() - 1000, k: 'text', x: 'dr1-group' }),
    ]);
    writePrimaryJsonl(dr1, 'c2c', 'same-id', day, [
      JSON.stringify({ id: 'c1', s: 'u2', n: '私', t: now.getTime() - 1000, k: 'text', x: 'dr1-c2c' }),
    ]);
    writePrimaryJsonl(dr2, 'group', 'same-id', day, [
      JSON.stringify({ id: 'g2', s: 'u3', n: '群2', t: now.getTime() - 1000, k: 'text', x: 'dr2-group' }),
    ]);

    const rg1 = await request(`/api/qqbot-settings/dock-data?what=history&scope=group&peer=same-id&dataRoot=${encodeURIComponent(dr1)}`);
    const rc1 = await request(`/api/qqbot-settings/dock-data?what=history&scope=c2c&peer=same-id&dataRoot=${encodeURIComponent(dr1)}`);
    const rg2 = await request(`/api/qqbot-settings/dock-data?what=history&scope=group&peer=same-id&dataRoot=${encodeURIComponent(dr2)}`);

    expect(rg1.body.messages.map((m: any) => m.id)).toEqual(['g1']);
    expect(rc1.body.messages.map((m: any) => m.id)).toEqual(['c1']);
    expect(rg2.body.messages.map((m: any) => m.id)).toEqual(['g2']);
  });

  it('含标点 ID（如 Matrix 房间号）按 historyPeerDirName 精确命中且不互相碰撞', async () => {
    const now = new Date(2026, 11, 29, 12, 0, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const dr = join(root, 'dr-punct');
    const day = localDayStr(now);

    writePrimaryJsonl(dr, 'group', '!room:foo.bar', day, [
      JSON.stringify({ id: 'p1', s: 'u1', n: 'A', t: now.getTime() - 1000, k: 'text', x: 'room1' }),
    ]);
    writePrimaryJsonl(dr, 'group', '!room:fo.obar', day, [
      JSON.stringify({ id: 'p2', s: 'u2', n: 'B', t: now.getTime() - 1000, k: 'text', x: 'room2' }),
    ]);

    const r1 = await request(`/api/qqbot-settings/dock-data?what=history&scope=group&peer=${encodeURIComponent('!room:foo.bar')}&dataRoot=${encodeURIComponent(dr)}`);
    const r2 = await request(`/api/qqbot-settings/dock-data?what=history&scope=group&peer=${encodeURIComponent('!room:fo.obar')}&dataRoot=${encodeURIComponent(dr)}`);
    expect(r1.body.messages.map((m: any) => m.id)).toEqual(['p1']);
    expect(r2.body.messages.map((m: any) => m.id)).toEqual(['p2']);
  });

  it('跨日拼接（旧→新）、空目录、limit=200 上限与旧目录仅在现行目录不存在时兼容', async () => {
    const now = new Date(2026, 11, 29, 0, 10, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const dr = join(root, 'dr-misc');

    // 跨日
    writePrimaryJsonl(dr, 'group', 'cross', '2026-12-28', [
      JSON.stringify({ id: 'y1', s: 'u1', n: '昨1', t: new Date(2026, 11, 28, 23, 50, 0).getTime(), k: 'text', x: '昨天1' }),
      JSON.stringify({ id: 'y2', s: 'u1', n: '昨2', t: new Date(2026, 11, 28, 23, 55, 0).getTime(), k: 'text', x: '昨天2' }),
    ]);
    writePrimaryJsonl(dr, 'group', 'cross', '2026-12-29', [
      JSON.stringify({ id: 't1', s: 'u2', n: '今1', t: new Date(2026, 11, 29, 0, 5, 0).getTime(), k: 'text', x: '今天1' }),
    ]);
    const rCross = await request(`/api/qqbot-settings/dock-data?what=history&scope=group&peer=cross&limit=2&dataRoot=${encodeURIComponent(dr)}`);
    expect(rCross.body.messages.map((m: any) => m.id)).toEqual(['y2', 't1']);

    // 空目录
    mkdirSync(join(dr, '.qqbot', 'msg-history', 'group_empty'), { recursive: true });
    const rEmpty = await request(`/api/qqbot-settings/dock-data?what=history&scope=group&peer=empty&dataRoot=${encodeURIComponent(dr)}`);
    expect(rEmpty.body).toEqual({ ok: true, messages: [] });

    // limit=200（写 210 条）
    const many: string[] = [];
    for (let i = 1; i <= 210; i++) {
      many.push(JSON.stringify({ id: `lim-${i}`, s: 'u1', n: '多', t: now.getTime() - (220 - i) * 1000, k: 'text', x: `msg-${i}` }));
    }
    writePrimaryJsonl(dr, 'group', 'many', '2026-12-29', many);
    const r200 = await request(`/api/qqbot-settings/dock-data?what=history&scope=group&peer=many&limit=999&dataRoot=${encodeURIComponent(dr)}`);
    expect(r200.body.messages).toHaveLength(200);
    expect(r200.body.messages[0].id).toBe('lim-11');
    expect(r200.body.messages[199].id).toBe('lim-210');

    // 旧目录兼容（现行目录不存在时读 scope/peer）
    const legacyDir = join(dr, '.qqbot', 'msg-history', 'group', 'oldpeer');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, '2026-12-29.jsonl'), JSON.stringify({ id: 'old-1', s: 'u1', n: '旧', t: now.getTime() - 1000, k: 'text', x: '旧结构' }) + '\n', 'utf8');
    const rOld = await request(`/api/qqbot-settings/dock-data?what=history&scope=group&peer=oldpeer&dataRoot=${encodeURIComponent(dr)}`);
    expect(rOld.body.ok).toBe(true);
    expect(rOld.body.messages.map((m: any) => m.id)).toEqual(['old-1']);

    // 现行目录存在（哪怕为空）时绝不混拼旧目录
    mkdirSync(join(dr, '.qqbot', 'msg-history', 'group_oldpeer'), { recursive: true });
    const rNoMix = await request(`/api/qqbot-settings/dock-data?what=history&scope=group&peer=oldpeer&dataRoot=${encodeURIComponent(dr)}`);
    expect(rNoMix.body).toEqual({ ok: true, messages: [] });
  });

  it('模块读取异常时返回 ok:false，不得伪装成正常空历史', async () => {
    const now = new Date(2026, 11, 29, 12, 0, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const dr = join(root, 'dr-err');
    writePrimaryJsonl(dr, 'group', 'boom', '2026-12-29', [
      JSON.stringify({ id: 'b1', s: 'u1', n: '甲', t: now.getTime() - 1000, k: 'text', x: 'hello' }),
    ]);

    mockMsgHistoryThrowOnRead = new Error('disk io failure');
    const rErr = await request(`/api/qqbot-settings/dock-data?what=history&scope=group&peer=boom&dataRoot=${encodeURIComponent(dr)}`);
    expect(rErr.body.ok).toBe(false);
    expect(String(rErr.body.reason || '')).toContain('disk io failure');
  });

  it('真实文件系统读盘失败（EISDIR）返回 ok:false 且不缓存 dirty 空结果，修复后立即可读', async () => {
    const now = new Date(2026, 11, 29, 12, 0, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const dr = join(root, 'dr-real-eisdir');
    const day = localDayStr(now);
    const peerDir = join(dr, '.qqbot', 'msg-history', liveMsgHistory.historyPeerDirName('group', 'eisdir'));
    const badFileAsDir = join(peerDir, `${day}.jsonl`);
    // 用同名目录模拟真实文件读盘失败（EISDIR）
    mkdirSync(badFileAsDir, { recursive: true });

    const rFail = await request(`/api/qqbot-settings/dock-data?what=history&scope=group&peer=eisdir&dataRoot=${encodeURIComponent(dr)}`);
    expect(rFail.body.ok).toBe(false);
    expect(rFail.body.messages).toEqual([]);

    // 修复文件后再次查询：绝不能命中先前缓存的空数组
    rmSync(badFileAsDir, { recursive: true, force: true });
    writeFileSync(badFileAsDir, JSON.stringify({ id: 'recovered-1', s: 'u1', n: '修好', t: now.getTime() - 1000, k: 'text', x: '恢复正常' }) + '\n', 'utf8');

    const rOk = await request(`/api/qqbot-settings/dock-data?what=history&scope=group&peer=eisdir&dataRoot=${encodeURIComponent(dr)}`);
    expect(rOk.body.ok).toBe(true);
    expect(rOk.body.messages.map((m: any) => m.id)).toEqual(['recovered-1']);
  });

  it('空旧目录 group/<peer> 不阻断继续回退到旧目录 <peer>', async () => {
    const now = new Date(2026, 11, 29, 12, 0, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const dr = join(root, 'dr-legacy-fallthrough');
    // 现行目录 group_fall 不存在；旧目录 group/fall 为空；旧目录 fall 有记录
    mkdirSync(join(dr, '.qqbot', 'msg-history', 'group', 'fall'), { recursive: true });
    const legacyFlat = join(dr, '.qqbot', 'msg-history', 'fall');
    mkdirSync(legacyFlat, { recursive: true });
    writeFileSync(join(legacyFlat, '2026-12-29.jsonl'), JSON.stringify({ id: 'flat-1', s: 'u1', n: '旧平铺', t: now.getTime() - 1000, k: 'text', x: '平铺历史' }) + '\n', 'utf8');

    const r = await request(`/api/qqbot-settings/dock-data?what=history&scope=group&peer=fall&dataRoot=${encodeURIComponent(dr)}`);
    expect(r.body.ok).toBe(true);
    expect(r.body.messages.map((m: any) => m.id)).toEqual(['flat-1']);
  });

  it('会话目录被替换为普通文件（ENOTDIR）时 strict 模式返回 ok:false，不伪装成空历史', async () => {
    const now = new Date(2026, 11, 29, 12, 0, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const dr = join(root, 'dr-enotdir');
    const histRoot = join(dr, '.qqbot', 'msg-history');
    mkdirSync(histRoot, { recursive: true });
    // 把会话目录 group_notdir 建成普通文件，触发 ENOTDIR
    writeFileSync(join(histRoot, liveMsgHistory.historyPeerDirName('group', 'notdir')), 'not a dir', 'utf8');

    const r = await request(`/api/qqbot-settings/dock-data?what=history&scope=group&peer=notdir&dataRoot=${encodeURIComponent(dr)}`);
    expect(r.body.ok).toBe(false);
    expect(r.body.messages).toEqual([]);
  });
});
