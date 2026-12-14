/**
 * session-prompt-store 的回归测试（2026-12-14 · 需求 B）。
 *
 * 重点覆盖两件事：
 *   ① **多实例隔离**（MAINTAINER-NOTES §26.0 铁律）——
 *      同 dataRoot 下两个 appId 必须各写各的文件，绝不互相读到。
 *      这条是本次改动的**核心风险**：`dataRootOf()` 在未配置 dataRoot 时会退化成
 *      `{cwd}/dshqqbot`，同 profile 两个号共用 cwd 时 dataRoot 完全相同。
 *   ② **composeRules 的 append / override 语义** ——
 *      只合并 groupPrompt，不动 FIXED_CHANNEL_CONTEXT / refCtx（调用方负责）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ── 定点模拟 fs 失败（复审 Minor：别用 Z: 盘假定不可写）──────────────────
//   原来用 `Z:\__no_such_drive_zzz__` 构造写失败，有两个问题：
//     ① 用户可能真的映射了可写的 Z: ⇒ 写成功、断言必红，还会在临时根外留目录；
//     ② 更严重：基线写在 `root`、失败发生在 `badRoot` —— **两个完全不同的桶**，
//        哪怕退回"原地改 b.table"的有 bug 版本，断言也照样绿（假绿）。
//   改成：只桩掉 renameSync / readFileSync，让失败发生在**同一个 root 桶**上。
const fsCtrl = vi.hoisted(() => ({ failRename: false, failRead: false }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (fsCtrl.failRename) {
        const err = new Error('EACCES: permission denied, rename') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return actual.renameSync(...args);
    },
    readFileSync: ((...args: unknown[]) => {
      if (fsCtrl.failRead) {
        const err = new Error('EIO: i/o error, read') as NodeJS.ErrnoException;
        err.code = 'EIO';
        throw err;
      }
      return (actual.readFileSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.readFileSync,
  };
});

import {
  SESSION_PROMPT_MAX_CHARS,
  __resetSessionPromptBucketsForTest,
  clearSessionPrompt,
  composeRules,
  getSessionPrompt,
  listSessionPrompts,
  sessionPromptFileOf,
  setSessionPrompt,
  type InstanceId,
} from './session-prompt-store.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'qbsess-'));
  __resetSessionPromptBucketsForTest();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  __resetSessionPromptBucketsForTest();
});

const INST_A: InstanceId = { appId: '1905515836' };
const INST_B: InstanceId = { appId: '1905708994' };

const KEY_A1 = 'qqbot:1905515836:group:G1';
const KEY_A2 = 'qqbot:1905515836:c2c:U1';
const KEY_B1 = 'qqbot:1905708994:group:G1';   // ⚠️ peerId 故意和 A 的一样，测隔离

describe('存储：基本读写', () => {
  it('没配置时返回 undefined', () => {
    expect(getSessionPrompt(root, INST_A, KEY_A1)).toBeUndefined();
  });

  it('写入后能读回，字段完整', () => {
    expect(setSessionPrompt(root, INST_A, KEY_A1, { mode: 'append', text: '本群要简洁', enabled: true })).toBe(true);
    const got = getSessionPrompt(root, INST_A, KEY_A1);
    expect(got?.mode).toBe('append');
    expect(got?.text).toBe('本群要简洁');
    expect(got?.enabled).toBe(true);
    expect(got?.updatedAt).toBeGreaterThan(0);
  });

  it('落盘到 .qqbot/session-prompts/<appId>.json', () => {
    setSessionPrompt(root, INST_A, KEY_A1, { mode: 'override', text: 'x', enabled: true });
    const file = sessionPromptFileOf(root, INST_A);
    expect(file).toBe(join(root, '.qqbot', 'session-prompts', '1905515836.json'));
    expect(existsSync(file)).toBe(true);
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { version: number; sessions: Record<string, unknown> };
    expect(raw.version).toBe(1);
    expect(Object.keys(raw.sessions)).toEqual([KEY_A1]);
  });

  it('传 undefined 等于删除（恢复跟随全局）', () => {
    setSessionPrompt(root, INST_A, KEY_A1, { mode: 'append', text: 'x', enabled: true });
    setSessionPrompt(root, INST_A, KEY_A1, undefined);
    expect(getSessionPrompt(root, INST_A, KEY_A1)).toBeUndefined();
  });

  it('clearSessionPrompt 返回是否真的删掉了', () => {
    setSessionPrompt(root, INST_A, KEY_A1, { mode: 'append', text: 'x', enabled: true });
    expect(clearSessionPrompt(root, INST_A, KEY_A1)).toBe(true);
    expect(clearSessionPrompt(root, INST_A, KEY_A1)).toBe(false);
  });

  it('listSessionPrompts 只列本实例的条目', () => {
    setSessionPrompt(root, INST_A, KEY_A1, { mode: 'append', text: 'a', enabled: true });
    setSessionPrompt(root, INST_A, KEY_A2, { mode: 'override', text: 'b', enabled: true });
    setSessionPrompt(root, INST_B, KEY_B1, { mode: 'append', text: 'c', enabled: true });
    const list = listSessionPrompts(root, INST_A);
    expect(list.map((x) => x.sessionKey).sort()).toEqual([KEY_A1, KEY_A2].sort());
  });
});

describe('⭐⭐ 多实例隔离（核心）', () => {
  it('同 dataRoot、不同 appId ⇒ 写到不同文件', () => {
    setSessionPrompt(root, INST_A, KEY_A1, { mode: 'append', text: 'A 的守则', enabled: true });
    setSessionPrompt(root, INST_B, KEY_B1, { mode: 'override', text: 'B 的守则', enabled: true });

    const fa = sessionPromptFileOf(root, INST_A);
    const fb = sessionPromptFileOf(root, INST_B);
    expect(fa).not.toBe(fb);                    // ← 不同文件
    expect(existsSync(fa)).toBe(true);
    expect(existsSync(fb)).toBe(true);
  });

  it('A 读不到 B 的条目（即使 peerId 相同）', () => {
    setSessionPrompt(root, INST_B, KEY_B1, { mode: 'override', text: 'B 的守则', enabled: true });
    // A 用**同名的 peerId** 查，必须查不到
    expect(getSessionPrompt(root, INST_A, KEY_B1)).toBeUndefined();
    // A 的列表里也不能出现 B 的 key
    expect(listSessionPrompts(root, INST_A)).toEqual([]);
    // 但 B 自己能读到
    expect(getSessionPrompt(root, INST_B, KEY_B1)?.text).toBe('B 的守则');
  });

  it('A 的写入不会污染 B 的已有数据（分开存，不用读-改-写整文件）', () => {
    setSessionPrompt(root, INST_B, KEY_B1, { mode: 'override', text: 'B 原始', enabled: true });
    // A 大量写入
    for (let i = 0; i < 5; i += 1) {
      setSessionPrompt(root, INST_A, `qqbot:1905515836:group:G${i}`, { mode: 'append', text: `A${i}`, enabled: true });
    }
    // B 的数据必须原封不动
    expect(getSessionPrompt(root, INST_B, KEY_B1)?.text).toBe('B 原始');
    expect(listSessionPrompts(root, INST_B)).toHaveLength(1);
  });

  it('拿不到 appId 时退化成 <ns>.json，仍然按实例分开', () => {
    const instNs1: InstanceId = { ns: 'im-qqbot' };
    const instNs2: InstanceId = { ns: 'im-qqbot-2' };
    const f1 = sessionPromptFileOf(root, instNs1);
    const f2 = sessionPromptFileOf(root, instNs2);
    expect(f1).not.toBe(f2);
    expect(f1).toContain('im-qqbot.json');
    expect(f2).toContain('im-qqbot-2.json');
  });

  it('appId 含非法文件名字符时会被替换掉（防路径注入）', () => {
    const weird: InstanceId = { appId: '../../etc/passwd' };
    const f = sessionPromptFileOf(root, weird);
    expect(f).not.toContain('..');
    expect(f.startsWith(join(root, '.qqbot', 'session-prompts'))).toBe(true);
  });
});

describe('磁盘变更感知', () => {
  it('外部改了文件后，下次读能拿到新值（mtime 失效缓存）', () => {
    setSessionPrompt(root, INST_A, KEY_A1, { mode: 'append', text: '第一次', enabled: true });
    expect(getSessionPrompt(root, INST_A, KEY_A1)?.text).toBe('第一次');

    // 模拟「另一个模块实例 / 另一个进程」直接改文件
    const file = sessionPromptFileOf(root, INST_A);
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { version: number; sessions: Record<string, unknown> };
    raw.sessions[KEY_A1] = { mode: 'override', text: '外部改的', enabled: true, updatedAt: Date.now() };
    writeFileSync(file, JSON.stringify(raw), 'utf8');

    // 缓存按 mtime 失效 ⇒ 必须读到新值
    expect(getSessionPrompt(root, INST_A, KEY_A1)?.text).toBe('外部改的');
  });

  it('文件损坏时降级成空表，不抛异常', () => {
    const file = sessionPromptFileOf(root, INST_A);
    mkdirSync(join(root, '.qqbot', 'session-prompts'), { recursive: true });
    writeFileSync(file, '{ 这不是合法 JSON', 'utf8');
    expect(() => getSessionPrompt(root, INST_A, KEY_A1)).not.toThrow();
    expect(getSessionPrompt(root, INST_A, KEY_A1)).toBeUndefined();
    // 损坏后仍能正常写入（覆盖掉坏文件）
    expect(setSessionPrompt(root, INST_A, KEY_A1, { mode: 'append', text: 'ok', enabled: true })).toBe(true);
    expect(getSessionPrompt(root, INST_A, KEY_A1)?.text).toBe('ok');
  });

  it('schema 版本不对时当空表', () => {
    const file = sessionPromptFileOf(root, INST_A);
    mkdirSync(join(root, '.qqbot', 'session-prompts'), { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 99, sessions: { [KEY_A1]: { text: 'x' } } }), 'utf8');
    expect(getSessionPrompt(root, INST_A, KEY_A1)).toBeUndefined();
  });
});

describe('composeRules：追加 / 覆盖', () => {
  const GLOBAL = '你是鲸鱼娘，说话要可爱。';

  it('没配置 ⇒ 只用全局', () => {
    expect(composeRules(GLOBAL, undefined)).toBe(GLOBAL);
  });

  it('enabled=false ⇒ 回落全局（保留内容便于临时关闭）', () => {
    expect(composeRules(GLOBAL, { mode: 'override', text: '本群另说', enabled: false, updatedAt: 0 })).toBe(GLOBAL);
  });

  it('append ⇒ 全局 + 本会话，中间空一行', () => {
    const out = composeRules(GLOBAL, { mode: 'append', text: '本群要简洁', enabled: true, updatedAt: 0 });
    expect(out).toBe(`${GLOBAL}\n\n本群要简洁`);
  });

  it('override ⇒ 只有本会话', () => {
    const out = composeRules(GLOBAL, { mode: 'override', text: '本群要简洁', enabled: true, updatedAt: 0 });
    expect(out).toBe('本群要简洁');
  });

  it('override + 空串 ⇒ 彻底静音全局守则', () => {
    expect(composeRules(GLOBAL, { mode: 'override', text: '', enabled: true, updatedAt: 0 })).toBe('');
  });

  it('append + 空串 ⇒ 等于全局（不产生多余分隔）', () => {
    expect(composeRules(GLOBAL, { mode: 'append', text: '   ', enabled: true, updatedAt: 0 })).toBe(GLOBAL);
  });

  it('全局为空时 append 也能正确拼', () => {
    expect(composeRules('', { mode: 'append', text: '只有本会话', enabled: true, updatedAt: 0 })).toBe('只有本会话');
  });
});

describe('边界', () => {
  it('超长文本被截断到上限', () => {
    const long = 'x'.repeat(SESSION_PROMPT_MAX_CHARS + 500);
    setSessionPrompt(root, INST_A, KEY_A1, { mode: 'append', text: long, enabled: true });
    expect(getSessionPrompt(root, INST_A, KEY_A1)?.text.length).toBe(SESSION_PROMPT_MAX_CHARS);
  });

  it('空 sessionKey 直接拒绝', () => {
    expect(getSessionPrompt(root, INST_A, '')).toBeUndefined();
    expect(setSessionPrompt(root, INST_A, '', { mode: 'append', text: 'x', enabled: true })).toBe(false);
    expect(clearSessionPrompt(root, INST_A, '')).toBe(false);
  });

  it('mode 传脏值时归一化成 append', () => {
    setSessionPrompt(root, INST_A, KEY_A1, { mode: 'bogus' as never, text: 'x', enabled: true });
    expect(getSessionPrompt(root, INST_A, KEY_A1)?.mode).toBe('append');
  });
});

describe('⭐⭐ 写盘失败不污染内存（复审 Major #2）', () => {
  beforeEach(() => {
    fsCtrl.failRename = false;
    fsCtrl.failRead = false;
  });
  afterEach(() => {
    fsCtrl.failRename = false;
    fsCtrl.failRead = false;
  });

  it('同一个桶 rename 失败 ⇒ 内存保持原状、不留 .tmp', () => {
    // 基线写在 **同一个 root 桶**
    expect(setSessionPrompt(root, INST_A, KEY_A1, { mode: 'append', text: '原始', enabled: true })).toBe(true);
    expect(getSessionPrompt(root, INST_A, KEY_A1)?.text).toBe('原始');

    fsCtrl.failRename = true;
    const ok = setSessionPrompt(root, INST_A, KEY_A1, { mode: 'override', text: '新值', enabled: true });
    expect(ok).toBe(false);                                     // 明确报失败
    // ★ 同一个桶里内存不能被污染（这才能证明"副本改→提交"真的生效）
    expect(getSessionPrompt(root, INST_A, KEY_A1)?.text).toBe('原始');
    expect(getSessionPrompt(root, INST_A, KEY_A1)?.mode).toBe('append');

    // 失败路径不能留 .tmp
    const dir = join(root, '.qqbot', 'session-prompts');
    expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('clear 也失败时内存不删（不会出现"内存没了但磁盘还在"）', () => {
    setSessionPrompt(root, INST_A, KEY_A1, { mode: 'append', text: '原始', enabled: true });
    fsCtrl.failRename = true;
    expect(clearSessionPrompt(root, INST_A, KEY_A1)).toBe(false);
    fsCtrl.failRename = false;
    expect(getSessionPrompt(root, INST_A, KEY_A1)?.text).toBe('原始');
  });

  it('失败后重试能成功（缓存没被"假提交"）', () => {
    setSessionPrompt(root, INST_A, KEY_A1, { mode: 'append', text: '原始', enabled: true });
    fsCtrl.failRename = true;
    expect(setSessionPrompt(root, INST_A, KEY_A1, { mode: 'append', text: 'x', enabled: true })).toBe(false);
    fsCtrl.failRename = false;
    expect(setSessionPrompt(root, INST_A, KEY_A1, { mode: 'append', text: '新值', enabled: true })).toBe(true);
    expect(getSessionPrompt(root, INST_A, KEY_A1)?.text).toBe('新值');
  });
});

describe('⭐⭐ 读取失败 ≠ 文件损坏（复审 CodeRabbit Major）', () => {
  beforeEach(() => { fsCtrl.failRead = false; fsCtrl.failRename = false; });
  afterEach(() => { fsCtrl.failRead = false; fsCtrl.failRename = false; });

  it('读失败时不清空缓存、不允许写回（否则会把别的内容抹掉）', () => {
    // 先写好两个会话
    setSessionPrompt(root, INST_A, KEY_A1, { mode: 'append', text: 'A 的守则', enabled: true });
    setSessionPrompt(root, INST_A, KEY_A2, { mode: 'override', text: 'B 的守则', enabled: true });
    // 人为让缓存失效（外部改动过 ⇒ stamp 不同），这样才能触发真正的重读
    __resetSessionPromptBucketsForTest();

    fsCtrl.failRead = true;
    // ① 读接口：拿不到就返回空（缓存是空的），但**不能**把 stamp 提交成"已加载"
    expect(getSessionPrompt(root, INST_A, KEY_A1)).toBeUndefined();
    // ② 写接口：必须拒绝（否则会用空表覆盖掉磁盘上的两条）
    expect(setSessionPrompt(root, INST_A, KEY_A1, { mode: 'append', text: '脏写', enabled: true })).toBe(false);
    expect(clearSessionPrompt(root, INST_A, KEY_A2)).toBe(false);

    fsCtrl.failRead = false;
    // ③ 读取恢复后原数据必须完好（证明"读失败没提交空缓存"）
    expect(getSessionPrompt(root, INST_A, KEY_A1)?.text).toBe('A 的守则');
    expect(getSessionPrompt(root, INST_A, KEY_A2)?.text).toBe('B 的守则');
  });

  it('JSON 语法错（真损坏）⇒ 当空表，下次写能覆盖坏文件', () => {
    const file = sessionPromptFileOf(root, INST_A);
    mkdirSync(join(root, '.qqbot', 'session-prompts'), { recursive: true });
    writeFileSync(file, '{ 这不是合法 JSON', 'utf8');
    __resetSessionPromptBucketsForTest();

    expect(getSessionPrompt(root, INST_A, KEY_A1)).toBeUndefined();   // 损坏 ⇒ 空表
    expect(setSessionPrompt(root, INST_A, KEY_A1, { mode: 'append', text: 'ok', enabled: true })).toBe(true);
    expect(getSessionPrompt(root, INST_A, KEY_A1)?.text).toBe('ok');
  });
});

describe('⭐ 外部删文件后内存清空（复审回答）', () => {
  it('删掉文件后 getSessionPrompt 返回 undefined', () => {
    setSessionPrompt(root, INST_A, KEY_A1, { mode: 'append', text: 'x', enabled: true });
    expect(getSessionPrompt(root, INST_A, KEY_A1)?.text).toBe('x');

    rmSync(sessionPromptFileOf(root, INST_A), { force: true });

    // stamp 从「有值」变成 '' ⇒ 与缓存不同 ⇒ 重载 ⇒ 表清空
    expect(getSessionPrompt(root, INST_A, KEY_A1)).toBeUndefined();
    expect(listSessionPrompts(root, INST_A)).toEqual([]);
  });
});

describe('⭐ 实例标识都为空 ⇒ fail-closed', () => {
  it('appId 与 ns 都空时读返回 undefined、写返回 false', () => {
    const empty: InstanceId = {};
    expect(sessionPromptFileOf(root, empty)).toBe('');            // 不落进 default.json
    expect(getSessionPrompt(root, empty, KEY_A1)).toBeUndefined();
    expect(setSessionPrompt(root, empty, KEY_A1, { mode: 'append', text: 'x', enabled: true })).toBe(false);
    expect(clearSessionPrompt(root, empty, KEY_A1)).toBe(false);
    expect(listSessionPrompts(root, empty)).toEqual([]);
  });
});
