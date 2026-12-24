import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getSessionExtGrants,
  hasPersistedExtGrants,
  readSessionExtGrants,
  recordSessionExtDisable,
  recordSessionExtEnable,
  resetExtGrantStoreForTest,
} from './ext-grant-store.js';
import { _gainToolsTestHooks, applyExtToolVisibility, ensureExtToolsGlobal, waitExtToolsScanIfPending } from '../channel-tools.js';

interface RegisteredTool {
  name: string;
  description?: string;
}

function makeFakeAgentCtx(opts?: { failRegisterOnce?: Set<string> }) {
  const active = new Map<string, RegisteredTool>();
  let registerCalls = 0;
  let disposeCalls = 0;
  const tools = {
    register(tool: RegisteredTool) {
      registerCalls += 1;
      if (opts?.failRegisterOnce?.has(tool.name)) {
        opts.failRegisterOnce.delete(tool.name);
        throw new Error('simulated host register reject');
      }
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
    _gainToolsTestHooks.clearIndex(false);
    _gainToolsTestHooks.resetScanThrottle();
  });

  afterEach(() => {
    resetExtGrantStoreForTest(null);
    _gainToolsTestHooks.clearIndex(false);
    _gainToolsTestHooks.resetScanThrottle();
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('store 基础持久化：三态返回值、空壳自动清理、结构损坏写保护、撤销列表不截断与原型保留键过滤', () => {
    expect(hasPersistedExtGrants('sess-1')).toBe(false);
    expect(recordSessionExtEnable('sess-1', ['session_send__giminichat', 'invalid tool!', 'qq_send__whale'])).toEqual({ status: 'ok' });
    // 重复启用同集合 → noop
    expect(recordSessionExtEnable('sess-1', ['session_send__giminichat'])).toEqual({ status: 'noop' });
    expect(hasPersistedExtGrants('sess-1')).toBe(true);

    // 模拟重启（清空内存缓存，只保留磁盘路径）
    resetExtGrantStoreForTest(storeFile);
    const loaded = getSessionExtGrants('sess-1');
    expect(loaded).toBeDefined();
    expect([...loaded!.granted].sort()).toEqual(['qq_send__whale', 'session_send__giminichat']);
    expect(loaded!.off.size).toBe(0);

    // 关闭两个外部工具且不写 off → 记录归空，直接从 JSON 移除
    expect(recordSessionExtDisable('sess-1', { removeGranted: ['session_send__giminichat', 'qq_send__whale'] })).toEqual({ status: 'ok' });
    resetExtGrantStoreForTest(storeFile);
    expect(getSessionExtGrants('sess-1')).toBeUndefined();
    const rawJson = JSON.parse(readFileSync(storeFile, 'utf8')) as { version: number; sessions: Record<string, unknown> };
    expect(rawJson.version).toBe(1);
    expect(Object.keys(rawJson.sessions)).toEqual([]);

    // 合法空表 {"version":1,"sessions":{}} 允许正常写入
    writeFileSync(storeFile, JSON.stringify({ version: 1, sessions: {} }), 'utf8');
    resetExtGrantStoreForTest(storeFile);
    expect(readSessionExtGrants('sess-qq')).toEqual({ kind: 'missing' });
    expect(recordSessionExtDisable('sess-qq', { addOff: ['note__whale'] })).toEqual({ status: 'ok' });
    resetExtGrantStoreForTest(storeFile);
    expect(getSessionExtGrants('sess-qq')?.off.has('note__whale')).toBe(true);
    expect(recordSessionExtEnable('sess-qq', ['note__whale'])).toEqual({ status: 'ok' });
    resetExtGrantStoreForTest(storeFile);
    expect(getSessionExtGrants('sess-qq')?.off.has('note__whale')).toBe(false);
    expect(getSessionExtGrants('sess-qq')?.granted.has('note__whale')).toBe(true);

    // 撤销列表不应用 128 项截断：129 项输入中的第 129 项必须精准撤销
    expect(recordSessionExtEnable('sess-bulk', ['t128__cat'])).toEqual({ status: 'ok' });
    const bulkRemove = Array.from({ length: 129 }, (_, i) => `t${i}__cat`);
    expect(recordSessionExtDisable('sess-bulk', { removeGranted: bulkRemove })).toEqual({ status: 'ok' });
    resetExtGrantStoreForTest(storeFile);
    expect(getSessionExtGrants('sess-bulk')).toBeUndefined();

    // 原型保留键被安全忽略
    expect(recordSessionExtEnable('__proto__', ['foo__bar'])).toEqual({ status: 'noop' });
    expect(recordSessionExtEnable('constructor', ['foo__bar'])).toEqual({ status: 'noop' });
    expect(readSessionExtGrants('prototype')).toEqual({ kind: 'missing' });

    // 结构损坏与语法损坏 JSON：读盘返回 kind='error'，写入返回 status='error' 且绝不覆盖原文件
    for (const badBody of ['{corrupt json', '[]', '{}', JSON.stringify({ version: 1, sessions: [] }), JSON.stringify({ version: 2, sessions: {} })]) {
      writeFileSync(storeFile, badBody, 'utf8');
      resetExtGrantStoreForTest(storeFile);
      expect(readSessionExtGrants('sess-qq')).toEqual({ kind: 'error' });
      expect(recordSessionExtEnable('sess-new', ['foo__bar'])).toEqual({ status: 'error' });
      expect(readFileSync(storeFile, 'utf8')).toBe(badBody);
    }
  });

  it('formatToolParamsBrief 与 normalizeFlatParams 兼容扁平参数表与标准 JSON Schema', () => {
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

    expect(_gainToolsTestHooks.normalizeFlatParams({
      type: 'object',
      properties: { target: { type: 'string' }, count: { type: 'integer' } },
      required: ['target'],
    })).toEqual({
      target: { type: 'string', required: true },
      count: { type: 'integer' },
    });
  });

  it('非 QQ 会话 enable（含标准 JSON Schema）→ 单次注册 + 参数提示 + list [已启用] + 模拟重启自动恢复 + disable 彻底撤回', async () => {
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
          required: ['limit'],
        },
      },
    ];
    _gainToolsTestHooks.setIndex(sampleTools);

    const gainTool = _gainToolsTestHooks.makeGainTool({}) as {
      execute: (args: Record<string, unknown>, exec: unknown) => Promise<{ ok: boolean; msg: string }>;
    };

    // 1. 首次在非 QQ 会话（子代理）中 enable 两个工具（扁平 + 标准 JSON Schema）
    const first = makeFakeAgentCtx();
    const exec1 = { agent: { ctx: first.ctx, session: { id: 'subagent-sess-42' } } };
    const enRes = await gainTool.execute({ action: 'enable', tool: 'session_send__giminichat,sessions_list__whale-girl' }, exec1);
    expect(enRes.ok).toBe(true);
    expect(enRes.msg).toContain('重启后自动保留');
    expect(enRes.msg).toContain('session_send__giminichat 参数: session_id*(string), text*(string), mode(string), notify(boolean)');
    expect(enRes.msg).toContain('sessions_list__whale-girl 参数: limit*(integer)');
    expect(first.registerCalls).toBe(2);
    expect([...first.active.keys()].sort()).toEqual(['session_send__giminichat', 'sessions_list__whale-girl']);

    // enable 全部找不到时绝不承诺“重启后自动保留”
    const missRes = await gainTool.execute({ action: 'enable', tool: 'nonexistent__tool' }, exec1);
    expect(missRes.ok).toBe(false);
    expect(missRes.msg).not.toContain('重启后自动保留');

    // 2. list / search 显示 [已启用] 标记与顶部已启用摘要
    const listRes = await gainTool.execute({ action: 'list' }, exec1);
    expect(listRes.ok).toBe(true);
    expect(listRes.msg).toContain('当前会话已启用 2 个：session_send__giminichat, sessions_list__whale-girl');
    expect(listRes.msg).toContain('[已启用] session_send__giminichat');
    expect(listRes.msg).toContain('[已启用] sessions_list__whale-girl');

    // 3. 模拟 DSH 重启：全新 agentCtx + 磁盘缓存清空 + 索引尚未扫描完成（冷启动竞态）
    resetExtGrantStoreForTest(storeFile);
    _gainToolsTestHooks.clearIndex(false);
    const afterRestart = makeFakeAgentCtx();
    applyExtToolVisibility(afterRestart.ctx, '', { sessionId: 'subagent-sess-42' });
    expect(afterRestart.active.size).toBe(0);

    // 随后扫盘完成并重放 seen 集合 → 自动恢复注册
    _gainToolsTestHooks.setIndex(sampleTools);
    _gainToolsTestHooks.replaySeen();
    expect([...afterRestart.active.keys()].sort()).toEqual(['session_send__giminichat', 'sessions_list__whale-girl']);
    expect(afterRestart.registerCalls).toBe(2);

    // 重启后直接调 list（未再次 enable）也能看到 [已启用]
    const exec2 = { agent: { ctx: afterRestart.ctx, session: { id: 'subagent-sess-42' } } };
    const listAfterRestart = await gainTool.execute({ action: 'list' }, exec2);
    expect(listAfterRestart.msg).toContain('[已启用] session_send__giminichat');

    // 普通无关 Web 会话零泄漏
    const plainWeb = makeFakeAgentCtx();
    applyExtToolVisibility(plainWeb.ctx, '', { sessionId: 'unrelated-web-99' });
    expect(plainWeb.active.size).toBe(0);

    // 4. disable 后立刻注销，再重启不会复活
    const disRes = await gainTool.execute({ action: 'disable', tool: 'session_send__giminichat,sessions_list__whale-girl' }, exec2);
    expect(disRes.ok).toBe(true);
    expect(afterRestart.active.size).toBe(0);
    expect(afterRestart.disposeCalls).toBe(2);

    resetExtGrantStoreForTest(storeFile);
    const thirdBoot = makeFakeAgentCtx();
    applyExtToolVisibility(thirdBoot.ctx, '', { sessionId: 'subagent-sess-42' });
    expect(thirdBoot.active.size).toBe(0);
  });

  it('v2 复审回归：同步扫描不锁死 inflight、空索引热关闭彻底撤回、读盘临时失败自动重试、注册失败不锁死签名与持久化失败诚实回执', async () => {
    // 1. ensureExtToolsGlobal 同步提前返回（无实例 / 非法 ctx）后 inflight 必须自动清零，绝不永久锁死
    ensureExtToolsGlobal(null);
    await waitExtToolsScanIfPending(500);
    expect(_gainToolsTestHooks.isScanInflight()).toBe(false);
    _gainToolsTestHooks.resetScanThrottle();
    ensureExtToolsGlobal({ tools: { register: () => () => {} } });
    await waitExtToolsScanIfPending(500);
    expect(_gainToolsTestHooks.isScanInflight()).toBe(false);

    const sampleTools = [
      { full: 'own_tool__whale', tag: 'whale', baseName: 'own_tool', description: '本实例工具' },
      { full: 'other_tool__cat', tag: 'cat', baseName: 'other_tool', description: '他实例工具' },
    ];
    _gainToolsTestHooks.setIndex(sampleTools);
    const gainTool = _gainToolsTestHooks.makeGainTool({}) as {
      execute: (args: Record<string, unknown>, exec: unknown) => Promise<{ ok: boolean; msg: string }>;
    };

    // 2. 注册失败不锁死签名：首次失败标 [待生效] 且不承诺重启保留；二次 enable 成功重试并落盘
    const flaky = makeFakeAgentCtx({ failRegisterOnce: new Set(['other_tool__cat']) });
    const flakyExec = { agent: { ctx: flaky.ctx, session: { id: 'flaky-sess' } } };
    const failEn = await gainTool.execute({ action: 'enable', tool: 'other_tool__cat' }, flakyExec);
    expect(failEn.ok).toBe(false);
    expect(failEn.msg).toContain('注册失败');
    expect(failEn.msg).not.toContain('重启后自动保留');
    expect(flaky.active.size).toBe(0);
    expect(getSessionExtGrants('flaky-sess')).toBeUndefined();

    const listPending = await gainTool.execute({ action: 'list' }, flakyExec);
    expect(listPending.msg).toContain('[待生效] other_tool__cat');
    expect(listPending.msg).not.toContain('[已启用] other_tool__cat');

    const retryEn = await gainTool.execute({ action: 'enable', tool: 'other_tool__cat' }, flakyExec);
    expect(retryEn.ok).toBe(true);
    expect(retryEn.msg).toContain('重启后自动保留');
    expect([...flaky.active.keys()]).toEqual(['other_tool__cat']);

    // 3. 热关闭（扫完盘得到空索引 + metaOn=false）必须撤回所有已挂扩展工具
    _gainToolsTestHooks.clearIndex(true);
    (globalThis as unknown as { __qqbotExtMetaOn?: boolean }).__qqbotExtMetaOn = false;
    _gainToolsTestHooks.replaySeen();
    expect(flaky.active.size).toBe(0);
    expect(flaky.disposeCalls).toBe(1);
    (globalThis as unknown as { __qqbotExtMetaOn?: boolean }).__qqbotExtMetaOn = true;

    // 4. 首次读盘临时失败（文件损坏）不锁死 extHydratedCtx；恢复正常后下次 apply 自动恢复授权
    _gainToolsTestHooks.setIndex(sampleTools);
    writeFileSync(storeFile, '{temp-corrupt', 'utf8');
    resetExtGrantStoreForTest(storeFile);
    const recoverAgent = makeFakeAgentCtx();
    applyExtToolVisibility(recoverAgent.ctx, '', { sessionId: 'flaky-sess' });
    expect(recoverAgent.active.size).toBe(0);
    // 磁盘恢复有效数据
    writeFileSync(storeFile, JSON.stringify({
      version: 1,
      sessions: { 'flaky-sess': { granted: ['other_tool__cat'], off: [], updatedAt: Date.now() } },
    }), 'utf8');
    resetExtGrantStoreForTest(storeFile);
    applyExtToolVisibility(recoverAgent.ctx, '', { sessionId: 'flaky-sess' });
    expect([...recoverAgent.active.keys()]).toEqual(['other_tool__cat']);

    // 5. 持久化写入失败时，enable 与 disable 如实警告而不谎报重启保留
    writeFileSync(storeFile, '[]', 'utf8');
    resetExtGrantStoreForTest(storeFile);
    const badDiskAgent = makeFakeAgentCtx();
    const badDiskExec = { agent: { ctx: badDiskAgent.ctx, session: { id: 'bad-disk-sess' } } };
    const badEn = await gainTool.execute({ action: 'enable', tool: 'other_tool__cat' }, badDiskExec);
    expect(badEn.ok).toBe(true);
    expect(badEn.msg).toContain('持久化写入失败');
    expect(badEn.msg).not.toContain('重启后自动保留');
    const badDis = await gainTool.execute({ action: 'disable', tool: 'other_tool__cat' }, badDiskExec);
    expect(badDis.ok).toBe(true);
    expect(badDis.msg).toContain('持久化更新失败');
  });

  it('多实例交叉回调守住 Y31 红线：空 selfTag 绝不覆盖已有本实例 selfTag，且 metaOn 关闭时撤回跨实例工具', () => {
    _gainToolsTestHooks.setIndex([
      { full: 'own_tool__whale', tag: 'whale', baseName: 'own_tool', description: '本实例工具' },
      { full: 'other_tool__cat', tag: 'cat', baseName: 'other_tool', description: '他实例工具' },
    ]);
    recordSessionExtEnable('qq-sess-1', ['other_tool__cat']);

    const qqAgent = makeFakeAgentCtx();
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

  it('v3 复审回归：扫描超时顶替、JSON Schema 同名参数与原型保留、超长名诚实提示、关闭全部意图保留与同会话多 ctx 同步撤权', async () => {
    // 1. 超过总期限的卡死扫描可被新扫描顶替恢复
    _gainToolsTestHooks.simulateStaleScan(30_000);
    expect(_gainToolsTestHooks.isScanInflight()).toBe(true);
    _gainToolsTestHooks.resetScanThrottle();
    ensureExtToolsGlobal(null);
    await waitExtToolsScanIfPending(500);
    expect(_gainToolsTestHooks.isScanInflight()).toBe(false);

    // 2. 已从 JSON Schema properties 展平的真实同名参数（type/title/description）绝不被误删
    expect(_gainToolsTestHooks.formatToolParamsBrief({
      type: 'object',
      properties: {
        type: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
      },
      required: ['type'],
    })).toBe('type*(string), title(string), description(string)');

    // 3. 复制类实例参数 schema 时保留原型 getter
    class ProtoSpec {
      get type(): string { return 'string'; }
    }
    const flatProto = _gainToolsTestHooks.normalizeFlatParams({
      type: 'object',
      properties: { kind: new ProtoSpec() },
      required: ['kind'],
    });
    const kindSpec = flatProto.kind as { type?: string; required?: boolean };
    expect(kindSpec.required).toBe(true);
    expect(kindSpec.type).toBe('string');
    expect(Object.getPrototypeOf(kindSpec)).toBe(ProtoSpec.prototype);

    const gainTool = _gainToolsTestHooks.makeGainTool({}) as {
      execute: (args: Record<string, unknown>, exec: unknown) => Promise<{ ok: boolean; msg: string }>;
    };

    // 4. 超 128 字符工具名 enable 不谎报「重启后自动保留」
    const longBase = 'a'.repeat(122);
    const longFull = `${longBase}__cattool`;
    expect(longFull.length).toBeGreaterThan(128);
    _gainToolsTestHooks.setIndex([
      { full: longFull, tag: 'cattool', baseName: longBase, description: '超长工具名' },
      { full: 'short_tool__cat', tag: 'cat', baseName: 'short_tool', description: '短工具名' },
    ]);
    const longAgent = makeFakeAgentCtx();
    const longExec = { agent: { ctx: longAgent.ctx, session: { id: 'long-name-sess' } } };
    const longEn = await gainTool.execute({ action: 'enable', tool: longFull }, longExec);
    expect(longEn.ok).toBe(true);
    expect(longEn.msg).toContain('不会跨重启保留');
    expect(longEn.msg).not.toContain('重启后自动保留');
    expect(getSessionExtGrants('long-name-sess')).toBeUndefined();

    // 5. 冷启动空索引 + 读盘临时失败时执行无参 disable（关闭全部），磁盘恢复后绝不把旧授权拉回当前进程
    recordSessionExtEnable('offall-sess', ['short_tool__cat']);
    writeFileSync(storeFile, '{temp-broken', 'utf8');
    resetExtGrantStoreForTest(storeFile);
    _gainToolsTestHooks.clearIndex(false);
    const offAllAgent = makeFakeAgentCtx();
    const offAllExec = { agent: { ctx: offAllAgent.ctx, session: { id: 'offall-sess' } } };
    applyExtToolVisibility(offAllAgent.ctx, '', { sessionId: 'offall-sess' });
    const disAll = await gainTool.execute({ action: 'disable' }, offAllExec);
    expect(disAll.ok).toBe(true);
    expect(disAll.msg).toContain('持久化更新失败');
    // 磁盘恢复正常 + 扫盘完成，但本会话已明确关闭全部，绝不重新挂回旧工具
    writeFileSync(storeFile, JSON.stringify({
      version: 1,
      sessions: { 'offall-sess': { granted: ['short_tool__cat'], off: [], updatedAt: Date.now() } },
    }), 'utf8');
    resetExtGrantStoreForTest(storeFile);
    _gainToolsTestHooks.setIndex([
      { full: 'short_tool__cat', tag: 'cat', baseName: 'short_tool', description: '短工具名' },
    ]);
    applyExtToolVisibility(offAllAgent.ctx, '', { sessionId: 'offall-sess' });
    expect(offAllAgent.active.size).toBe(0);

    // 6. 同一 sessionId 下多个存活 agentCtx：disable 同步撤销另一 ctx 的工具，再 enable 同步恢复
    const ctxA = makeFakeAgentCtx();
    const ctxB = makeFakeAgentCtx();
    const execA = { agent: { ctx: ctxA.ctx, session: { id: 'shared-sid-7' } } };
    await gainTool.execute({ action: 'enable', tool: 'short_tool__cat' }, execA);
    applyExtToolVisibility(ctxB.ctx, '', { sessionId: 'shared-sid-7' });
    expect([...ctxA.active.keys()]).toEqual(['short_tool__cat']);
    expect([...ctxB.active.keys()]).toEqual(['short_tool__cat']);

    await gainTool.execute({ action: 'disable', tool: 'short_tool__cat' }, execA);
    expect(ctxA.active.size).toBe(0);
    expect(ctxB.active.size).toBe(0);
    expect(ctxB.disposeCalls).toBe(1);

    await gainTool.execute({ action: 'enable', tool: 'short_tool__cat' }, execA);
    expect([...ctxA.active.keys()]).toEqual(['short_tool__cat']);
    expect([...ctxB.active.keys()]).toEqual(['short_tool__cat']);
  });

  it('v4 复审回归：只读 required getter 原型安全覆盖、零授权同 sid 作用域接收同步 enable、单实例超时保留旧索引与全关阻断本实例回挂', async () => {
    // 1. 原型带只读 get required() { return false; } 时不抛 TypeError，且保留原型 type 与覆盖 required=true
    class ReadonlyReqSpec {
      get type(): string { return 'string'; }
      get required(): boolean { return false; }
    }
    const flatRO = _gainToolsTestHooks.normalizeFlatParams({
      type: 'object',
      properties: { field: new ReadonlyReqSpec() },
      required: ['field'],
    });
    const fieldSpec = flatRO.field as { type?: string; required?: boolean };
    expect(fieldSpec.required).toBe(true);
    expect(fieldSpec.type).toBe('string');
    expect(Object.getPrototypeOf(fieldSpec)).toBe(ReadonlyReqSpec.prototype);

    // 2. 零授权非 QQ 作用域 ctxB 先因 hasWork 早退后，同 sid 的 ctxA 执行 enable 能即时同步到 ctxB
    _gainToolsTestHooks.setIndex([
      { full: 'sync_tool__cat', tag: 'cat', baseName: 'sync_tool', description: '同步测试工具' },
      { full: 'own_only__whale', tag: 'whale', baseName: 'own_only', description: '鲸鱼自有工具' },
    ]);
    const gainTool = _gainToolsTestHooks.makeGainTool({}) as {
      execute: (args: Record<string, unknown>, exec: unknown) => Promise<{ ok: boolean; msg: string }>;
    };
    const zeroCtxB = makeFakeAgentCtx();
    const ctxA = makeFakeAgentCtx();
    applyExtToolVisibility(zeroCtxB.ctx, '', { sessionId: 'zero-sibling-sid' });
    expect(zeroCtxB.active.size).toBe(0);
    const enSync = await gainTool.execute(
      { action: 'enable', tool: 'sync_tool__cat' },
      { agent: { ctx: ctxA.ctx, session: { id: 'zero-sibling-sid' } } },
    );
    expect(enSync.ok).toBe(true);
    expect([...ctxA.active.keys()]).toEqual(['sync_tool__cat']);
    expect([...zeroCtxB.active.keys()]).toEqual(['sync_tool__cat']);

    // 3. 单实例扫描超时返回 { timedOut: true } 并保留该实例上一份 extToolIndex 条目
    const hangingLoader = () => new Promise<never>(() => {});
    const timed = await _gainToolsTestHooks.loadExtensionToolsBounded('fake-root', console as never, 100, hangingLoader);
    expect(timed).toEqual({ timedOut: true });
    const nextIdx = new Map();
    const kept = _gainToolsTestHooks.preservePrevInstanceIndex('cat', nextIdx);
    expect(kept).toBe(1);
    expect(nextIdx.has('sync_tool__cat')).toBe(true);
    expect(nextIdx.has('own_only__whale')).toBe(false);

    // 4. 冷启动空索引下执行无参 disable（关闭全部）后，扫描完成也不应把本实例自有工具重新挂回该作用域
    _gainToolsTestHooks.clearIndex(false);
    const qqOffAll = makeFakeAgentCtx();
    applyExtToolVisibility(qqOffAll.ctx, 'whale', { sessionId: 'qq-offall-sid' });
    await gainTool.execute(
      { action: 'disable' },
      { agent: { ctx: qqOffAll.ctx, session: { id: 'qq-offall-sid' } } },
    );
    _gainToolsTestHooks.setIndex([
      { full: 'own_only__whale', tag: 'whale', baseName: 'own_only', description: '鲸鱼自有工具' },
    ]);
    _gainToolsTestHooks.replaySeen();
    expect(qqOffAll.active.size).toBe(0);
  });
});
