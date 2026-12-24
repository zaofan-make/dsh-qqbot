import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getSessionExtGrants,
  hasPersistedExtGrants,
  recordSessionExtDisable,
  recordSessionExtEnable,
  resetExtGrantStoreForTest,
} from './ext-grant-store.js';
import { _gainToolsTestHooks, applyExtToolVisibility } from '../channel-tools.js';

interface RegisteredTool {
  name: string;
  description?: string;
}

function makeFakeAgentCtx() {
  const active = new Map<string, RegisteredTool>();
  let registerCalls = 0;
  let disposeCalls = 0;
  const tools = {
    register(tool: RegisteredTool) {
      registerCalls += 1;
      active.set(tool.name, tool);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        disposeCalls += 1;
        if (active.get(tool.name) === tool) active.delete(tool.name);
      };
    },
  };
  const ctx = {
    tools,
    get(name: string) {
      return name === 'tools' ? tools : undefined;
    },
  };
  return {
    ctx,
    active,
    get registerCalls() { return registerCalls; },
    get disposeCalls() { return disposeCalls; },
  };
}

describe('ext-grant-store & gain_qq_tools 跨重启持久化与列表体验', () => {
  let tmpDir = '';
  let storeFile = '';

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'qqbot-ext-grants-'));
    storeFile = join(tmpDir, 'ext-grants.json');
    resetExtGrantStoreForTest(storeFile);
    _gainToolsTestHooks.clearIndex();
  });

  afterEach(() => {
    resetExtGrantStoreForTest(null);
    _gainToolsTestHooks.clearIndex();
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('store 基础持久化：enable 跨重启保留、disable 外部工具清零不留空壳、损坏文件不误覆盖', () => {
    expect(hasPersistedExtGrants('sess-1')).toBe(false);
    expect(recordSessionExtEnable('sess-1', ['session_send__giminichat', 'invalid tool!', 'qq_send__whale'])).toBe(true);
    expect(hasPersistedExtGrants('sess-1')).toBe(true);

    // 模拟重启（清空内存缓存，只保留磁盘路径）
    resetExtGrantStoreForTest(storeFile);
    const loaded = getSessionExtGrants('sess-1');
    expect(loaded).toBeDefined();
    expect([...loaded!.granted].sort()).toEqual(['qq_send__whale', 'session_send__giminichat']);
    expect(loaded!.off.size).toBe(0);

    // 关闭两个外部工具且不写 off → 记录归空，直接从 JSON 移除
    expect(recordSessionExtDisable('sess-1', { removeGranted: ['session_send__giminichat', 'qq_send__whale'] })).toBe(true);
    resetExtGrantStoreForTest(storeFile);
    expect(getSessionExtGrants('sess-1')).toBeUndefined();
    const rawJson = JSON.parse(readFileSync(storeFile, 'utf8')) as { sessions: Record<string, unknown> };
    expect(Object.keys(rawJson.sessions)).toEqual([]);

    // 自身工具关闭写入 off，重新 enable 后移出 off
    expect(recordSessionExtDisable('sess-qq', { addOff: ['note__whale'] })).toBe(true);
    resetExtGrantStoreForTest(storeFile);
    expect(getSessionExtGrants('sess-qq')?.off.has('note__whale')).toBe(true);
    expect(recordSessionExtEnable('sess-qq', ['note__whale'])).toBe(true);
    resetExtGrantStoreForTest(storeFile);
    expect(getSessionExtGrants('sess-qq')?.off.has('note__whale')).toBe(false);
    expect(getSessionExtGrants('sess-qq')?.granted.has('note__whale')).toBe(true);

    // 损坏 JSON：读盘 fail-soft 返回空，且写入中止绝不覆盖损坏原文件
    writeFileSync(storeFile, '{corrupt json', 'utf8');
    resetExtGrantStoreForTest(storeFile);
    expect(getSessionExtGrants('sess-qq')).toBeUndefined();
    expect(recordSessionExtEnable('sess-new', ['foo__bar'])).toBe(false);
    expect(readFileSync(storeFile, 'utf8')).toBe('{corrupt json');
  });

  it('formatToolParamsBrief 同时兼容扁平参数表与标准 JSON Schema', () => {
    expect(_gainToolsTestHooks.formatToolParamsBrief({
      session_id: { type: 'string', required: true },
      text: { type: 'string', required: true },
      notify: { type: 'boolean' },
    })).toBe('session_id*(string), text*(string), notify(boolean)');

    expect(_gainToolsTestHooks.formatToolParamsBrief({
      type: 'object',
      properties: {
        target: { type: 'string' },
        count: { type: 'integer' },
      },
      required: ['target'],
      additionalProperties: false,
    })).toBe('target*(string), count(integer)');
  });

  it('非 QQ 会话 enable → 单次注册 + 参数提示 + list [已启用] + 模拟重启自动恢复（含冷启动先到后扫）+ disable 彻底撤回', async () => {
    const sampleTools = [
      {
        full: 'session_send__giminichat',
        tag: 'giminichat',
        baseName: 'session_send',
        description: '向指定会话发消息',
        inputSchema: {
          session_id: { type: 'string', required: true },
          text: { type: 'string', required: true },
          mode: { type: 'string' },
          notify: { type: 'boolean' },
        },
      },
      {
        full: 'sessions_list__whale-girl',
        tag: 'whale-girl',
        baseName: 'sessions_list',
        description: '列出所有会话',
        inputSchema: {
          type: 'object',
          properties: { limit: { type: 'integer' } },
        },
      },
    ];
    _gainToolsTestHooks.setIndex(sampleTools);

    const gainTool = _gainToolsTestHooks.makeGainTool({}) as {
      execute: (args: Record<string, unknown>, exec: unknown) => Promise<{ ok: boolean; msg: string }>;
    };

    // 1. 首次在非 QQ 会话（子代理）中 enable
    const first = makeFakeAgentCtx();
    const exec1 = { agent: { ctx: first.ctx, session: { id: 'subagent-sess-42' } } };
    const enRes = await gainTool.execute({ action: 'enable', tool: 'session_send__giminichat' }, exec1);
    expect(enRes.ok).toBe(true);
    expect(enRes.msg).toContain('重启后自动保留');
    expect(enRes.msg).toContain('session_send__giminichat 参数: session_id*(string), text*(string), mode(string), notify(boolean)');
    // 验证消除重复注册 bug：只注册 1 次
    expect(first.registerCalls).toBe(1);
    expect([...first.active.keys()]).toEqual(['session_send__giminichat']);

    // 2. list / search 显示 [已启用] 标记与顶部已启用摘要
    const listRes = await gainTool.execute({ action: 'list' }, exec1);
    expect(listRes.ok).toBe(true);
    expect(listRes.msg).toContain('当前会话已启用 1 个：session_send__giminichat');
    expect(listRes.msg).toContain('[已启用] session_send__giminichat');
    expect(listRes.msg).not.toContain('[已启用] sessions_list__whale-girl');

    // 3. 模拟 DSH 重启：全新 agentCtx + 磁盘缓存清空 + 索引尚未扫描完成（冷启动竞态）
    resetExtGrantStoreForTest(storeFile);
    _gainToolsTestHooks.clearIndex();
    const afterRestart = makeFakeAgentCtx();
    // 冷启动阶段 agent/created 先到（此时 extToolIndex 为空）
    applyExtToolVisibility(afterRestart.ctx, '', { sessionId: 'subagent-sess-42' });
    expect(afterRestart.active.size).toBe(0);

    // 随后 ensureExtToolsGlobal 扫完盘并重放 seen 集合 → 自动恢复注册，且绝不泄露未领工具
    _gainToolsTestHooks.setIndex(sampleTools);
    _gainToolsTestHooks.replaySeen();
    expect([...afterRestart.active.keys()]).toEqual(['session_send__giminichat']);
    expect(afterRestart.registerCalls).toBe(1);

    // 重启后直接调 list（未再次 enable）也能看到 [已启用]
    const exec2 = { agent: { ctx: afterRestart.ctx, session: { id: 'subagent-sess-42' } } };
    const listAfterRestart = await gainTool.execute({ action: 'list' }, exec2);
    expect(listAfterRestart.msg).toContain('[已启用] session_send__giminichat');

    // 普通无关 Web 会话零泄漏
    const plainWeb = makeFakeAgentCtx();
    applyExtToolVisibility(plainWeb.ctx, '', { sessionId: 'unrelated-web-99' });
    expect(plainWeb.active.size).toBe(0);

    // 4. disable 后立刻注销，再重启不会复活
    const disRes = await gainTool.execute({ action: 'disable', tool: 'session_send__giminichat' }, exec2);
    expect(disRes.ok).toBe(true);
    expect(afterRestart.active.size).toBe(0);
    expect(afterRestart.disposeCalls).toBe(1);

    resetExtGrantStoreForTest(storeFile);
    const thirdBoot = makeFakeAgentCtx();
    applyExtToolVisibility(thirdBoot.ctx, '', { sessionId: 'subagent-sess-42' });
    expect(thirdBoot.active.size).toBe(0);
  });

  it('多实例交叉回调守住 Y31 红线：空 selfTag 绝不覆盖已有本实例 selfTag，且 metaOn 关闭时撤回跨实例工具', () => {
    _gainToolsTestHooks.setIndex([
      { full: 'own_tool__whale', tag: 'whale', baseName: 'own_tool', description: '本实例工具' },
      { full: 'other_tool__cat', tag: 'cat', baseName: 'other_tool', description: '他实例工具' },
    ]);
    recordSessionExtEnable('qq-sess-1', ['other_tool__cat']);

    const qqAgent = makeFakeAgentCtx();
    // 实例 A 挂入本实例工具 + 持久化恢复的他实例工具
    applyExtToolVisibility(qqAgent.ctx, 'whale', { sessionId: 'qq-sess-1' });
    expect([...qqAgent.active.keys()].sort()).toEqual(['other_tool__cat', 'own_tool__whale']);

    // 实例 B 对同一 ctx 传空 selfTag → 不得抹掉 whale，也不得抖动重注册
    const regBefore = qqAgent.registerCalls;
    applyExtToolVisibility(qqAgent.ctx, '', { sessionId: 'qq-sess-1' });
    expect([...qqAgent.active.keys()].sort()).toEqual(['other_tool__cat', 'own_tool__whale']);
    expect(qqAgent.registerCalls).toBe(regBefore);

    // 关闭全局 extMetaTool 开关 → 撤回跨实例工具，保留本实例自有工具
    (globalThis as unknown as { __qqbotExtMetaOn?: boolean }).__qqbotExtMetaOn = false;
    applyExtToolVisibility(qqAgent.ctx, '', { sessionId: 'qq-sess-1' });
    expect([...qqAgent.active.keys()]).toEqual(['own_tool__whale']);
    (globalThis as unknown as { __qqbotExtMetaOn?: boolean }).__qqbotExtMetaOn = true;
    vi.restoreAllMocks();
  });
});
