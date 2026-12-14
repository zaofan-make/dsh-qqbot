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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  it('父目录不可写 ⇒ 落盘失败，内存保持原状', () => {
    // 先正常写一次，建立基线
    setSessionPrompt(root, INST_A, KEY_A1, { mode: 'append', text: '原始', enabled: true });
    expect(getSessionPrompt(root, INST_A, KEY_A1)?.text).toBe('原始');

    // 用一个**不存在且无法创建**的根（Windows 上非法盘符 / 超长路径）⇒ mkdirSync 必失败
    const badRoot = process.platform === 'win32' ? 'Z:\\__no_such_drive_zzz__' : '/proc/__no_such_dir_zzz__';
    if (existsSync(badRoot)) return;   // 环境意外存在就跳过（不该发生）

    const ok = setSessionPrompt(badRoot, INST_A, KEY_A1, { mode: 'override', text: '新值', enabled: true });
    expect(ok).toBe(false);            // 明确报失败，不再"假成功"

    // ★ 关键：**好根上的内存不能被污染**（这是复审 Major #2 的核心）
    expect(getSessionPrompt(root, INST_A, KEY_A1)?.text).toBe('原始');
    expect(getSessionPrompt(root, INST_A, KEY_A1)?.mode).toBe('append');
    // 也不能把失败项带到别的地方
    expect(getSessionPrompt(badRoot, INST_A, KEY_A1)).toBeUndefined();
  });

  it('落盘失败后重试能成功（缓存没被"假提交"）', () => {
    setSessionPrompt(root, INST_A, KEY_A1, { mode: 'append', text: '原始', enabled: true });
    const badRoot = process.platform === 'win32' ? 'Z:\\__no_such_drive_zzz__' : '/proc/__no_such_dir_zzz__';
    if (existsSync(badRoot)) return;

    expect(setSessionPrompt(badRoot, INST_A, KEY_A1, { mode: 'append', text: 'x', enabled: true })).toBe(false);
    // 换回好根重试 —— 如果散落在内存里的"失败项"被顺带提交，这里会看到脏数据
    expect(setSessionPrompt(root, INST_A, KEY_A1, { mode: 'append', text: '新值', enabled: true })).toBe(true);
    expect(getSessionPrompt(root, INST_A, KEY_A1)?.text).toBe('新值');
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
