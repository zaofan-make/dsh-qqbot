import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildOfficialButtonCardElement,
  OfficialButtonRegistry,
  OfficialControlStateStore,
  OFFICIAL_CHECK_ID_PREFIX,
  OFFICIAL_SELECT_ID_PREFIX,
} from './buttons.js';
import { createOfficialImSender } from './sender.js';
import { StreamResumeStore } from './stream-resume-store.js';
import { installOfficialImBridge } from './hook.js';
import type { OfficialImCheckPayload, OfficialImSelectPayload } from './runner.js';
import type {
  ImButtonEventLike,
  ImCheckEventLike,
  ImMessageHandleLike,
  ImPublishContextLike,
  ImSelectEventLike,
  ImServiceLike,
  SatoriElementLike,
} from './types.js';
import { buildChannelInfo } from '../features/channel-capabilities.js';
import { optionsKeyboard } from '../features/qq-user-questions.js';
import { registerGatewayEventListener } from '../features/ext-gateway-events.js';

const noop = () => {};
const silentLogger = { info: noop, warn: noop, debug: noop, error: noop } as never;

function makeLarkFormChannel() {
  return buildChannelInfo({
    platform: 'lark',
    transport: 'official-im',
    satoriId: 'lark:cli_form',
    capabilities: {
      buttonMode: 'callback',
      markdown: true,
      inlineKeyboard: true,
      buttonInputFill: false,
      buttonCallback: true,
      buttonConfirm: true,
      buttonToast: true,
      buttonLink: true,
      cardUpdate: true,
      cardForm: true,
      recall: false,
      quoteReply: true,
      mediaSend: true,
      memberList: true,
      groupAdmin: false,
      suggestPrompt: false,
      reactions: true,
      threads: true,
    },
    limits: { buttonsPerRow: 5, buttonRows: 5, maxEdits: 20 },
  });
}

function makeTelegramNoFormChannel() {
  return buildChannelInfo({
    platform: 'telegram',
    transport: 'official-im',
    satoriId: 'telegram:tg_1',
    capabilities: {
      buttonMode: 'callback',
      markdown: true,
      inlineKeyboard: true,
      buttonInputFill: false,
      buttonCallback: true,
      buttonConfirm: false,
      buttonToast: true,
      buttonLink: true,
      cardUpdate: true,
      cardForm: false,
      recall: false,
      quoteReply: true,
      mediaSend: true,
      memberList: false,
      groupAdmin: false,
      suggestPrompt: false,
      reactions: false,
      threads: true,
    },
    limits: { buttonsPerRow: 5, buttonRows: 5, maxEdits: 20 },
  });
}

describe('PR-E: 表单多选卡片、独立 select/check 控件与细粒度防抖', () => {
  it('buildOfficialButtonCardElement：飞书优先渲染 <form> 复选框+提交按钮（并外置 auxRows），非表单渠道优雅回退普通按钮行', () => {
    const item = {
      qid: 'dpt:card:multi:1',
      question: '请选择要开启的功能（可多选）',
      opts: [
        { label: '日志采集', displayLabel: '日志采集' },
        { label: '性能分析', displayLabel: '性能分析' },
        { label: '错误告警', displayLabel: '错误告警' },
      ],
      multiSelect: true,
      claimable: true,
      claimed: false,
      peerKey: 'group:oc_g1',
      ownerId: 'ou_owner_1',
    } as never;

    const kb = optionsKeyboard(item, 'tok123', 'ou_owner_1');
    // QQ SDK 仍可直接消费 content.rows
    expect(kb.content.rows.length).toBeGreaterThan(0);

    // 1. 飞书（cardForm=true）：渲染 auxRows（抢答按钮）+ <form>（3 checkbox + 1 custom text + 1 submit button），不重复输出 A/B/C 按钮行
    const larkReg = new OfficialButtonRegistry();
    const larkBuilt = buildOfficialButtonCardElement({
      markdownText: '请多选：',
      keyboard: kb,
      channel: makeLarkFormChannel(),
      registry: larkReg,
      chatKey: 'lark:cli_form|oc_g1',
      scope: 'group',
      peerId: 'oc_g1',
    });
    expect(larkBuilt).not.toBeNull();
    expect(larkBuilt!.usedForm).toBe(true);
    larkReg.commit(larkBuilt!.registeredIds);

    const children = larkBuilt!.element.children ?? [];
    const formEl = children.find((c): c is SatoriElementLike => typeof c !== 'string' && c.type === 'form');
    const outerBtnGroups = children.filter((c): c is SatoriElementLike => typeof c !== 'string' && c.type === 'button-group');
    expect(formEl).toBeDefined();
    // 只有 1 组外置抢答按钮，没有重复渲染普通 A/B/C 按钮行
    expect(outerBtnGroups).toHaveLength(1);
    const formKids = (formEl!.children ?? []).filter((c): c is SatoriElementLike => typeof c !== 'string');
    const checkboxes = formKids.filter((c) => c.type === 'input' && c.attrs?.type === 'checkbox');
    const textInputs = formKids.filter((c) => c.type === 'input' && c.attrs?.type === 'text');
    const submitGroup = formKids.find((c) => c.type === 'button-group');
    const submitBtn = (submitGroup?.children?.[0] as SatoriElementLike | undefined);
    expect(checkboxes).toHaveLength(3);
    expect(checkboxes.every((c) => c.attrs?.id === undefined)).toBe(true); // 表单内不带 id，提交时一次性回传
    expect(textInputs).toHaveLength(1);
    expect(submitBtn?.attrs?.type).toBe('submit');
    const submitId = String(submitBtn?.attrs?.id ?? '');
    expect(OfficialButtonRegistry.isOurs(submitId)).toBe(true);
    expect(larkReg.get(submitId)?.actionData).toBe('qf:dpt:card:multi:1:tok123');
    expect(larkReg.get(submitId)?.isFormSubmit).toBe(true);

    // 2. Telegram（cardForm=false）：忽略 officialForm，回退到 content.rows 普通按钮
    const tgReg = new OfficialButtonRegistry();
    const tgBuilt = buildOfficialButtonCardElement({
      markdownText: '请多选：',
      keyboard: kb,
      channel: makeTelegramNoFormChannel(),
      registry: tgReg,
      chatKey: 'telegram:tg_1|-1001',
      scope: 'group',
      peerId: '-1001',
    });
    expect(tgBuilt).not.toBeNull();
    expect(tgBuilt!.usedForm).toBeUndefined();
    const tgChildren = tgBuilt!.element.children ?? [];
    expect(tgChildren.some((c) => typeof c !== 'string' && c.type === 'form')).toBe(false);
    expect(tgChildren.filter((c) => typeof c !== 'string' && c.type === 'button-group').length).toBeGreaterThanOrEqual(2);

    // 3. v2 回归：若 form.fields 过滤后全为空（如空 options 的 select），绝不丢弃回退 content.rows
    const fallbackReg = new OfficialButtonRegistry();
    const fallbackBuilt = buildOfficialButtonCardElement({
      markdownText: '表单字段全无效时回退普通按钮：',
      keyboard: {
        content: {
          rows: [{ buttons: [{ render_data: { label: '兜底按钮' }, action: { type: 1, data: 'ok' } }] }],
        },
        officialForm: {
          form: {
            fields: [{ kind: 'select', name: 'emptySel', options: [] }],
            submit: { label: '提交', actionData: 'qf:x:1' },
          },
        },
      },
      channel: makeLarkFormChannel(),
      registry: fallbackReg,
      chatKey: 'lark:cli_form|oc_g1',
      scope: 'group',
      peerId: 'oc_g1',
    });
    expect(fallbackBuilt).not.toBeNull();
    expect(fallbackBuilt!.usedForm).toBeUndefined();
    expect((fallbackBuilt!.element.children ?? []).some((c) => typeof c !== 'string' && c.type === 'button-group')).toBe(true);

    // 4. v2 回归：25 个选项的多选题全部进入表单复选框（不再在第 20 项静默截断）
    const manyItem = {
      qid: 'q_25',
      question: '25选多选',
      opts: Array.from({ length: 25 }, (_, i) => ({ label: `项${i + 1}`, displayLabel: `项${i + 1}` })),
      multiSelect: true,
      claimable: false,
      claimed: false,
      peerKey: 'group:oc_g1',
      ownerId: 'ou_owner_1',
    } as never;
    const kb25 = optionsKeyboard(manyItem, 't25', 'ou_owner_1');
    const reg25 = new OfficialButtonRegistry();
    const built25 = buildOfficialButtonCardElement({
      markdownText: '25项：',
      keyboard: kb25,
      channel: makeLarkFormChannel(),
      registry: reg25,
      chatKey: 'lark:cli_form|oc_g1',
      scope: 'group',
      peerId: 'oc_g1',
    });
    const form25 = (built25!.element.children ?? []).find((c): c is SatoriElementLike => typeof c !== 'string' && c.type === 'form')!;
    const cb25 = (form25.children ?? []).filter((c): c is SatoriElementLike => typeof c !== 'string' && c.type === 'input' && c.attrs?.type === 'checkbox');
    expect(cb25).toHaveLength(25);
  });

  it('独立 select/checkbox 控件登记 + 按 (controlId, userId, valueSignature) 细粒度防抖 + 禁用控件不进注册表', () => {
    const reg = new OfficialButtonRegistry();
    const built = buildOfficialButtonCardElement({
      markdownText: '偏好设置：',
      keyboard: {
        controls: [
          {
            kind: 'select',
            name: 'env',
            multiple: true,
            placeholder: '选择环境',
            actionData: 'ext:deploy:env',
            options: [
              { value: 'dev', label: '开发' },
              { value: 'prod', label: '生产' },
            ],
          },
          { kind: 'checkbox', name: 'dryRun', label: '仅演练', actionData: 'ext:deploy:dry' },
          { kind: 'checkbox', name: 'locked', label: '锁定项', actionData: 'ext:deploy:lock', disabled: true },
        ],
      },
      channel: makeLarkFormChannel(),
      registry: reg,
      chatKey: 'lark:cli_form|oc_g1',
      scope: 'group',
      peerId: 'oc_g1',
    });
    expect(built).not.toBeNull();
    reg.commit(built!.registeredIds);
    // 2 个活跃控件进注册表，禁用 checkbox 不进注册表
    expect(built!.registeredIds).toHaveLength(2);
    const selId = built!.registeredIds.find((id) => id.startsWith(OFFICIAL_SELECT_ID_PREFIX))!;
    const chkId = built!.registeredIds.find((id) => id.startsWith(OFFICIAL_CHECK_ID_PREFIX))!;
    expect(selId).toBeTruthy();
    expect(chkId).toBeTruthy();

    const owners = new Set(['ou_owner']);
    const t0 = 1_700_000_000_000;

    // 同一秒内连选不同值（dev → dev+prod）：放行，绝不误拦「操作太快啦」
    const s1 = reg.verifyControlEvent({
      controlId: selId, kind: 'select', valueSignature: 'sel:dev',
      chatKey: 'lark:cli_form|oc_g1', userId: 'ou_u1', eventId: 'ev1', owners, now: t0,
    });
    const s2 = reg.verifyControlEvent({
      controlId: selId, kind: 'select', valueSignature: 'sel:dev\0prod',
      chatKey: 'lark:cli_form|oc_g1', userId: 'ou_u1', eventId: 'ev2', owners, now: t0 + 200,
    });
    expect(s1.ok).toBe(true);
    expect(s2.ok).toBe(true);

    // 1.5s 内完全相同值再次触发（不同 eventId）：命中细粒度防抖 rate-limited
    const s3 = reg.verifyControlEvent({
      controlId: selId, kind: 'select', valueSignature: 'sel:dev\0prod',
      chatKey: 'lark:cli_form|oc_g1', userId: 'ou_u1', eventId: 'ev3', owners, now: t0 + 400,
    });
    expect(s3.ok).toBe(false);
    if (!s3.ok) expect(s3.code).toBe('rate-limited');

    // 同 eventId 重投：静默 duplicate-event
    const sDup = reg.verifyControlEvent({
      controlId: selId, kind: 'select', valueSignature: 'sel:dev\0prod',
      chatKey: 'lark:cli_form|oc_g1', userId: 'ou_u1', eventId: 'ev2', owners, now: t0 + 450,
    });
    expect(sDup.ok).toBe(false);
    if (!sDup.ok) expect(sDup.code).toBe('duplicate-event');

    // 复选框快速连续切换 true → false → true（200ms 内切回原值）：全部放行不失步！
    const c1 = reg.verifyControlEvent({
      controlId: chkId, kind: 'check', valueSignature: 'chk:1',
      chatKey: 'lark:cli_form|oc_g1', userId: 'ou_u1', eventId: 'cev1', owners, now: t0,
    });
    const c2 = reg.verifyControlEvent({
      controlId: chkId, kind: 'check', valueSignature: 'chk:0',
      chatKey: 'lark:cli_form|oc_g1', userId: 'ou_u1', eventId: 'cev2', owners, now: t0 + 100,
    });
    const c3 = reg.verifyControlEvent({
      controlId: chkId, kind: 'check', valueSignature: 'chk:1',
      chatKey: 'lark:cli_form|oc_g1', userId: 'ou_u1', eventId: 'cev3', owners, now: t0 + 200,
    });
    expect(c1.ok).toBe(true);
    expect(c2.ok).toBe(true);
    expect(c3.ok).toBe(true);
    // 紧接着再发相同 chk:1（连续重复值）→ 命中 rate-limited
    const c4 = reg.verifyControlEvent({
      controlId: chkId, kind: 'check', valueSignature: 'chk:1',
      chatKey: 'lark:cli_form|oc_g1', userId: 'ou_u1', eventId: 'cev4', owners, now: t0 + 300,
    });
    expect(c4.ok).toBe(false);
    if (!c4.ok) expect(c4.code).toBe('rate-limited');

    // 跨会话重放被拒绝
    const wrongChat = reg.verifyControlEvent({
      controlId: chkId, kind: 'check', valueSignature: 'chk:0',
      chatKey: 'lark:cli_form|oc_other', userId: 'ou_u1', eventId: 'cev5', owners, now: t0 + 2000,
    });
    expect(wrongChat.ok).toBe(false);
    if (!wrongChat.ok) expect(wrongChat.code).toBe('wrong-chat');

    // 独立状态缓存按 (chatKey, messageId, userId) 累积并隔离
    const store = new OfficialControlStateStore();
    store.setSelect('lark:cli_form|oc_g1', 'om_1', 'ou_u1', 'env', ['dev', 'prod'], t0);
    const snap = store.setCheck('lark:cli_form|oc_g1', 'om_1', 'ou_u1', 'dryRun', true, t0 + 10);
    expect(snap).toEqual({ env: ['dev', 'prod'], dryRun: true });
    expect(store.getSnapshot('lark:cli_form|oc_g1', 'om_1', 'ou_u2', t0 + 10)).toEqual({});
  });
});

describe('PR-E: 端到端飞书 <form> 多选提问卡、im/select & im/check、im/publish 与流式 resumeHandle 续写', () => {
  let tmpDir = '';

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'qqbot-pre-'));
  });

  afterEach(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it('端到端：飞书多选提问卡经 <form> 一次提交结算并原地定格；im/select & im/check 启动闸门豁免与零唤醒透传；im/publish 只读观测', async () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const sentElements: SatoriElementLike[] = [];
    const sentMarkdown: string[] = [];
    const editedElements: Array<{ handle: unknown; content: unknown }> = [];
    const followupSpy = vi.fn();
    const liveAgents = new Map<string, unknown>();
    const debugLogs: string[] = [];

    const testLogger = {
      info: noop,
      warn: noop,
      error: noop,
      debug: (msg: string) => { debugLogs.push(String(msg)); },
    } as never;

    const larkBot = {
      id: 'lark:cli_pre_1',
      platform: 'lark',
      modes: {
        card: {
          elements: {
            has: (k: string) => [
              'element.markdown',
              'element.button.action',
              'element.button.submit',
              'element.button.link',
              'element.form',
              'element.select',
              'element.input',
            ].includes(k),
          },
          limits: { 'limit.buttons.row': 5, 'limit.buttons.rows': 5, 'limit.update.count': 20 },
        },
      },
      editPayload: async () => {},
      edit: vi.fn(async (handle: unknown, content: unknown) => {
        editedElements.push({ handle, content });
        return { status: 'confirmed', handle };
      }),
    };

    let msgSeq = 0;
    const im: Partial<ImServiceLike> = {
      send: vi.fn(async (_chatKey: string, content: unknown) => {
        sentElements.push(content as SatoriElementLike);
        const id = `om_card_${++msgSeq}`;
        return {
          status: 'confirmed' as const,
          handle: { bot: 'lark:cli_pre_1', mode: 'card', parts: [{ id }] },
        };
      }),
      sendMarkdown: vi.fn(async (_chatKey: string, text: string) => {
        sentMarkdown.push(text);
        return { status: 'confirmed' as const, handle: { parts: [{ id: `om_md_${++msgSeq}` }] } };
      }),
      chat: () => undefined,
      bot: () => larkBot,
    };

    let resolveLoader!: () => void;
    const loaderReady = new Promise<void>((r) => { resolveLoader = r; });

    const rootCtx = {
      get: (name: string) => {
        if (name === 'im') return im;
        if (name === 'loader') return { await: () => loaderReady };
        return undefined;
      },
      on: (ev: string, fn: (...args: unknown[]) => unknown) => {
        const arr = listeners.get(ev) ?? [];
        arr.push(fn);
        listeners.set(ev, arr);
        return () => {
          const list = listeners.get(ev);
          if (!list) return;
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        };
      },
      root: undefined as unknown,
    };
    rootCtx.root = rootCtx;

    const agents = {
      get: (sid: string) => liveAgents.get(sid),
      resume: vi.fn(async ({ resumeSessionId }: { resumeSessionId: string }) => {
        const agent = { id: resumeSessionId, ctx: {}, session: { id: resumeSessionId, events: [] }, cancel: vi.fn(), followup: followupSpy, inject: vi.fn(), whenIdle: async () => {} };
        liveAgents.set(resumeSessionId, agent);
        return { agent, dispose: async () => { liveAgents.delete(resumeSessionId); } };
      }),
      create: vi.fn(async ({ sessionId }: { sessionId: string }) => {
        const agent = { id: sessionId, ctx: {}, session: { id: sessionId, events: [] }, cancel: vi.fn(), followup: followupSpy, inject: vi.fn(), whenIdle: async () => {} };
        liveAgents.set(sessionId, agent);
        return { agent, dispose: async () => { liveAgents.delete(sessionId); } };
      }),
    } as never;

    const handle = installOfficialImBridge(rootCtx as never, agents, {
      appId: 'cli_pre_1',
      appSecret: '',
      cwd: tmpDir,
      dataRoot: tmpDir,
      settingsNs: 'im-lark-pre',
      ownedByInstance: true,
      outboundMode: 'adaptive',
      requireMention: false,
      enableUserQuestions: true,
      questionsMode: 'blocking',
      access: { c2cMode: 'open', c2cAllow: [], groupMode: 'open', groupAllow: [] },
      behavior: {
        freeIntervalSec: 0,
        mentionIntervalSec: 0,
        directIntervalSec: 0,
        debounce: { enabled: false, maxWaitSec: 0, silenceSec: 0, maxMessages: 20, busyMode: 'queue' },
      },
      sticker: { gates: { enabled: false, bannedGroups: [] } },
      groupAdmin: { enabled: false, owners: ['ou_owner_1'], manageGroup: '', maxMuteMinutes: 60, autoApprove: false },
      botplayEvents: [],
    } as never, testLogger, {
      claimsOverride: ['lark:cli_pre_1'],
      ownedByInstance: true,
      holdUntilLoaderSettled: true,
    });

    const selectEvents: OfficialImSelectPayload[] = [];
    const checkEvents: OfficialImCheckPayload[] = [];
    const offSel = registerGatewayEventListener(
      { settingsNs: 'im-lark-pre', appId: 'cli_pre_1', dataRoot: tmpDir },
      'IM_SELECT',
      (_t, d) => { selectEvents.push(d as OfficialImSelectPayload); },
    );
    const offChk = registerGatewayEventListener(
      { settingsNs: 'im-lark-pre', appId: 'cli_pre_1', dataRoot: tmpDir },
      'IM_CHECK',
      (_t, d) => { checkEvents.push(d as OfficialImCheckPayload); },
    );

    try {
      // 1. 启动闸门期间：外部前缀 select/check 绝不劫持；本插件前缀 select/check 立即回 Toast
      const otherRespond = vi.fn();
      const ourHoldRespond = vi.fn();
      for (const fn of [...(listeners.get('im/select') ?? [])]) {
        fn({
          id: 'other:sel:1',
          values: ['x'],
          chat: { key: 'lark:cli_pre_1|oc_g1', bot: 'lark:cli_pre_1', ref: { id: 'oc_g1', type: 'group' } },
          user: { id: 'ou_owner_1' },
          raw: { id: 'other:sel:1', values: ['x'], respond: otherRespond },
        } as ImSelectEventLike);
        fn({
          id: `${OFFICIAL_SELECT_ID_PREFIX}hold1`,
          values: ['x'],
          chat: { key: 'lark:cli_pre_1|oc_g1', bot: 'lark:cli_pre_1', ref: { id: 'oc_g1', type: 'group' } },
          user: { id: 'ou_owner_1' },
          raw: { id: `${OFFICIAL_SELECT_ID_PREFIX}hold1`, values: ['x'], respond: ourHoldRespond },
        } as ImSelectEventLike);
      }
      expect(otherRespond).not.toHaveBeenCalled();
      expect(ourHoldRespond).toHaveBeenCalledWith({ toast: { type: 'info', content: '机器人正在启动，请稍后再试' } });

      // 放行启动闸门
      resolveLoader();
      await new Promise((r) => setTimeout(r, 30));

      // 2. 先入站一条消息建立会话，随后通过宿主 user-questions/request 触发多选提问卡
      for (const fn of [...(listeners.get('im/message') ?? [])]) {
        await fn({
          message: {
            key: 'lark:cli_pre_1|om_in_1',
            seq: 1,
            chat: { key: 'lark:cli_pre_1|oc_g1', bot: 'lark:cli_pre_1', ref: { id: 'oc_g1', type: 'group' } },
            sender: { id: 'ou_owner_1', name: '主人' },
            content: { type: 'text', attrs: { content: '帮我选配置' }, children: [] },
            text: '帮我选配置',
            addressed: true,
            time: Date.now(),
          },
          reply: async () => ({ status: 'confirmed' }),
          send: async () => ({ status: 'confirmed' }),
        }, async () => ({ kind: 'ignored' }));
      }
      expect(followupSpy).toHaveBeenCalledTimes(1);

      const liveAgent = [...liveAgents.values()][0];
      const uqHandlers = listeners.get('user-questions/request') ?? [];
      expect(uqHandlers.length).toBeGreaterThan(0);

      const askPromise = (uqHandlers[0] as (req: unknown, next: () => Promise<unknown>) => Promise<unknown>)(
        {
          agent: liveAgent,
          questions: [{
            id: 'dpt:multi:q1',
            question: '需要启用哪些检查？',
            multiSelect: true,
            options: [
              { label: '类型检查' },
              { label: '单元测试' },
              { label: '安全扫描' },
            ],
          }],
        },
        async () => ({ answers: [] }),
      );

      await new Promise((r) => setTimeout(r, 30));
      // 验证发出的多选卡片使用了原生 <form> + submit 按钮
      const qCardEl = sentElements[sentElements.length - 1]!;
      const formEl = (qCardEl.children ?? []).find((c): c is SatoriElementLike => typeof c !== 'string' && c.type === 'form');
      expect(formEl).toBeDefined();
      const submitBtn = ((formEl!.children ?? []).find(
        (c): c is SatoriElementLike => typeof c !== 'string' && c.type === 'button-group',
      )?.children?.[0]) as SatoriElementLike;
      const submitId = String(submitBtn.attrs?.id ?? '');
      expect(OfficialButtonRegistry.isOurs(submitId)).toBe(true);

      // 2a. 空表单提交（未勾任何选项且无自定义文本）→ 不结算，给出提示
      const emptyToast = vi.fn();
      for (const fn of [...(listeners.get('im/button') ?? [])]) {
        fn({
          id: submitId,
          values: { opt_0: false, opt_1: false, opt_2: false, custom: '' },
          chat: { key: 'lark:cli_pre_1|oc_g1', bot: 'lark:cli_pre_1', ref: { id: 'oc_g1', type: 'group' } },
          user: { id: 'ou_owner_1', name: '主人' },
          raw: {
            id: submitId,
            referrer: { event_id: 'ev-form-empty' },
            message: { id: 'om_card_1' },
            respond: emptyToast,
          },
        } as ImButtonEventLike);
      }
      await new Promise((r) => setTimeout(r, 40));
      expect(sentMarkdown.some((t) => t.includes('请至少勾选一个选项'))).toBe(true);

      // 2b. 在完全相同的 messageId（om_card_1）上 1.5s 内补勾第 1、3 项并附补充说明重提 → 表单值摘要不同，不被误拦，一次结算！
      const submitToast = vi.fn();
      for (const fn of [...(listeners.get('im/button') ?? [])]) {
        fn({
          id: submitId,
          values: { opt_0: true, opt_1: false, opt_2: true, custom: '加上构建校验' },
          chat: { key: 'lark:cli_pre_1|oc_g1', bot: 'lark:cli_pre_1', ref: { id: 'oc_g1', type: 'group' } },
          user: { id: 'ou_owner_1', name: '主人' },
          raw: {
            id: submitId,
            referrer: { event_id: 'ev-form-ok' },
            message: { id: 'om_card_1' },
            respond: submitToast,
          },
        } as ImButtonEventLike);
      }
      const askResult = await askPromise as { answers: Array<{ id: string; selected: string[]; custom?: string }> };
      expect(askResult.answers).toHaveLength(1);
      expect(askResult.answers[0]).toEqual({
        id: 'dpt:multi:q1',
        selected: ['类型检查', '安全扫描'],
        custom: '加上构建校验',
      });
      expect(submitToast).toHaveBeenCalledWith({ toast: { type: 'info', content: '已收到提交' } });
      // 原地定格更新卡片（撤除表单）
      await new Promise((r) => setTimeout(r, 30));
      expect(editedElements.length).toBeGreaterThanOrEqual(1);

      // 2c. v2 P0 回归：默认 async 后台提问模式下同时勾选与填补充说明，deliverAnswers 注入给 AI 的正文必须同时保留两部分！
      handle.syncLiveConfig({
        appId: 'cli_pre_1',
        appSecret: '',
        cwd: tmpDir,
        dataRoot: tmpDir,
        settingsNs: 'im-lark-pre',
        ownedByInstance: true,
        outboundMode: 'adaptive',
        requireMention: false,
        enableUserQuestions: true,
        questionsMode: 'async',
        access: { c2cMode: 'open', c2cAllow: [], groupMode: 'open', groupAllow: [] },
        behavior: {
          freeIntervalSec: 0,
          mentionIntervalSec: 0,
          directIntervalSec: 0,
          debounce: { enabled: false, maxWaitSec: 0, silenceSec: 0, maxMessages: 20, busyMode: 'queue' },
        },
        sticker: { gates: { enabled: false, bannedGroups: [] } },
        groupAdmin: { enabled: false, owners: ['ou_owner_1'], manageGroup: '', maxMuteMinutes: 60, autoApprove: false },
        botplayEvents: [],
      } as never);

      const injectedTexts: string[] = [];
      const agentObj = liveAgent as { inject: ReturnType<typeof vi.fn>; followup: ReturnType<typeof vi.fn> };
      const origInject = agentObj.inject;
      agentObj.inject = vi.fn((m: unknown) => {
        const blocks = (m as { content?: Array<{ text?: string }> })?.content ?? [];
        injectedTexts.push(blocks.map((b) => b.text ?? '').join(''));
      });
      await (uqHandlers[0] as (req: unknown, next: () => Promise<unknown>) => Promise<unknown>)(
        {
          agent: liveAgent,
          questions: [{
            id: 'q_async_multi_1',
            question: '后台混合提交测试',
            multiSelect: true,
            options: [{ label: '选项甲' }, { label: '选项乙' }],
          }],
        },
        async () => ({ answers: [] }),
      );
      await new Promise((r) => setTimeout(r, 20));
      const asyncCardEl = sentElements[sentElements.length - 1]!;
      const asyncForm = (asyncCardEl.children ?? []).find((c): c is SatoriElementLike => typeof c !== 'string' && c.type === 'form')!;
      const asyncSubmitBtn = ((asyncForm.children ?? []).find(
        (c): c is SatoriElementLike => typeof c !== 'string' && c.type === 'button-group',
      )?.children?.[0]) as SatoriElementLike;
      const asyncSubmitId = String(asyncSubmitBtn.attrs?.id ?? '');

      for (const fn of [...(listeners.get('im/button') ?? [])]) {
        fn({
          id: asyncSubmitId,
          values: { opt_0: true, opt_1: false, custom: '补充细节说明' },
          chat: { key: 'lark:cli_pre_1|oc_g1', bot: 'lark:cli_pre_1', ref: { id: 'oc_g1', type: 'group' } },
          user: { id: 'ou_owner_1', name: '主人' },
          raw: {
            id: asyncSubmitId,
            referrer: { event_id: 'ev-async-mixed' },
            message: { id: 'om_async_card' },
            respond: vi.fn(),
          },
        } as ImButtonEventLike);
      }
      await new Promise((r) => setTimeout(r, 40));
      expect(injectedTexts.length).toBeGreaterThanOrEqual(1);
      const deliveredText = injectedTexts[injectedTexts.length - 1]!;
      expect(deliveredText).toContain('选项甲');
      expect(deliveredText).toContain('补充细节说明');
      agentObj.inject = origInject;

      // 3. 独立 im/select & im/check 端到端：通过 sender 发带 controls 的卡 → 快速连点不同勾选/选择 → 同步 Toast + 状态累积 + 零 AI 唤醒
      const { getManagerByNs } = await import('../features/session-registry.js');
      const liveSender = getManagerByNs('im-lark-pre')!.sender!;
      await liveSender.sendMarkdownWithKeyboard(
        { scope: 'group', targetId: 'oc_g1' },
        '独立控件测试',
        {
          controls: [
            { kind: 'checkbox', name: 'c_a', label: '开关A', actionData: 'ext:panel:a' },
            { kind: 'checkbox', name: 'c_b', label: '开关B', actionData: 'ext:panel:b' },
            {
              kind: 'select',
              name: 'mode',
              multiple: true,
              actionData: 'ext:panel:mode',
              options: [
                { value: 'fast', label: '极速' },
                { value: 'safe', label: '稳健' },
              ],
            },
          ],
        },
      );
      const ctrlCard = sentElements[sentElements.length - 1]!;
      const chkEls = (ctrlCard.children ?? []).filter(
        (c): c is SatoriElementLike => typeof c !== 'string' && c.type === 'input' && c.attrs?.type === 'checkbox',
      );
      const selEl = (ctrlCard.children ?? []).find(
        (c): c is SatoriElementLike => typeof c !== 'string' && c.type === 'select',
      )!;
      const chkAId = String(chkEls[0]!.attrs!.id);
      const chkBId = String(chkEls[1]!.attrs!.id);
      const selId = String(selEl.attrs!.id);

      const toastA = vi.fn();
      const toastB = vi.fn();
      const toastSel = vi.fn();
      for (const fn of [...(listeners.get('im/check') ?? [])]) {
        // 测试仅携带 message.key 而无 raw.message.id 时，runner 也能正确抽取出 om_ctrl 保持卡片快照隔离
        fn({
          id: chkAId,
          checked: true,
          chat: { key: 'lark:cli_pre_1|oc_g1', bot: 'lark:cli_pre_1', ref: { id: 'oc_g1', type: 'group' } },
          user: { id: 'ou_owner_1', name: '主人' },
          message: { key: 'lark:cli_pre_1|om_ctrl', seq: 1, chat: { key: 'lark:cli_pre_1|oc_g1', bot: 'lark:cli_pre_1', ref: { id: 'oc_g1', type: 'group' } }, sender: { id: 'cli_pre_1', self: true }, content: '', text: '' },
          raw: { id: chkAId, checked: true, referrer: { event_id: 'ce1' }, respond: toastA },
        } as ImCheckEventLike);
        fn({
          id: chkBId,
          checked: true,
          chat: { key: 'lark:cli_pre_1|oc_g1', bot: 'lark:cli_pre_1', ref: { id: 'oc_g1', type: 'group' } },
          user: { id: 'ou_owner_1', name: '主人' },
          raw: { id: chkBId, checked: true, message: { id: 'om_ctrl' }, referrer: { event_id: 'ce2' }, respond: toastB },
        } as ImCheckEventLike);
      }
      for (const fn of [...(listeners.get('im/select') ?? [])]) {
        fn({
          id: selId,
          values: ['fast', 'safe'],
          chat: { key: 'lark:cli_pre_1|oc_g1', bot: 'lark:cli_pre_1', ref: { id: 'oc_g1', type: 'group' } },
          user: { id: 'ou_owner_1', name: '主人' },
          raw: { id: selId, values: ['fast', 'safe'], message: { id: 'om_ctrl' }, referrer: { event_id: 'se1' }, respond: toastSel },
        } as ImSelectEventLike);
      }

      expect(toastA).toHaveBeenCalledTimes(1);
      expect(toastB).toHaveBeenCalledTimes(1);
      expect(toastSel).toHaveBeenCalledTimes(1);
      expect(checkEvents).toHaveLength(2);
      expect(selectEvents).toHaveLength(1);
      expect(selectEvents[0]!.values).toEqual(['fast', 'safe']);
      expect(selectEvents[0]!.stateSnapshot).toEqual({ c_a: true, c_b: true, mode: ['fast', 'safe'] });
      // 独立控件回调绝不自动唤醒 AI（仍是前面那 1 次）
      expect(followupSpy).toHaveBeenCalledTimes(1);

      // 4. im/publish 只读观测：对已认领机器人记录降级诊断并原样透传结果；未认领机器人零日志透传
      const pubHandlers = listeners.get('im/publish') ?? [];
      expect(pubHandlers.length).toBeGreaterThan(0);
      const fakeRes = { status: 'partial', report: { degraded: [{ tag: 'table' }], dropped: [] } };
      const pubCtxClaimed: ImPublishContextLike = {
        chat: 'lark:cli_pre_1|oc_g1',
        chatInfo: { key: 'lark:cli_pre_1|oc_g1', bot: 'lark:cli_pre_1', ref: { id: 'oc_g1', type: 'group' } },
        final: true,
      };
      const pubOut = await (pubHandlers[0] as (ctx: ImPublishContextLike, next: () => Promise<unknown>) => Promise<unknown>)(
        pubCtxClaimed,
        async () => fakeRes,
      );
      expect(pubOut).toBe(fakeRes);
      expect(debugLogs.some((l) => l.includes('[im-bridge][publish]') && l.includes('degraded=1'))).toBe(true);
    } finally {
      offSel();
      offChk();
      await handle.dispose();
    }
  });

  it('StreamResumeStore 与 openStream：崩溃遗留单分片句柄在重启后自动 resumeHandle 原地续写，不兼容模式无痛降级新建流', async () => {
    const validHandle: ImMessageHandleLike = {
      bot: 'telegram:tg_stream',
      target: { chat: { id: '-10088', type: 'group' } },
      mode: 'edit',
      parts: [{ id: 'msg_live_1' }],
      createdAt: Date.now(),
      edits: 1,
    };

    // 1. 进程 1（bootId='boot-1', pid=1，模拟容器 PID 1）：开启流并在 onOpen 后意外崩溃（未调用 complete）
    const store1 = new StreamResumeStore({ dataRoot: tmpDir, satoriId: 'telegram:tg_stream', bootId: 'boot-1', pid: 1 });
    const im1: Partial<ImServiceLike> = {
      send: vi.fn(async () => ({ status: 'confirmed' as const })),
      sendMarkdown: vi.fn(async () => ({ status: 'confirmed' as const })),
      stream: vi.fn(async (_chatKey, opts) => {
        opts?.onOpen?.(validHandle);
        return { update: () => {}, close: async () => ({ status: 'confirmed' }) };
      }),
    };
    const sender1 = createOfficialImSender({
      satoriId: 'telegram:tg_stream',
      platform: 'telegram',
      getIm: () => im1 as ImServiceLike,
      dataRoot: tmpDir,
      streamResumeStore: store1,
      logger: silentLogger,
    });
    const st1 = sender1.openStream({ scope: 'group', targetId: '-10088' });
    await st1.update('第一段未说完…');
    // 不调用 st1.complete()，模拟进程 1 崩溃！

    // 1b. 同进程（同 bootId='boot-1'）另一实例不得抢占仍在途的句柄
    const sameBootStore = new StreamResumeStore({ dataRoot: tmpDir, satoriId: 'telegram:tg_stream', bootId: 'boot-1', pid: 1 });
    expect(sameBootStore.peek('telegram:tg_stream|-10088', 'telegram:tg_stream')).toBeUndefined();

    // 2. 进程 2（新 bootId='boot-2'，即便容器内 PID 仍为 1）：自动预占遗留句柄续写，且同进程并发第二个 openStream 不会拿到重复 resumeHandle
    const store2 = new StreamResumeStore({ dataRoot: tmpDir, satoriId: 'telegram:tg_stream', bootId: 'boot-2', pid: 1 });
    const seenStreamOpts: Array<Record<string, unknown>> = [];
    let releaseFirstStream!: () => void;
    const firstStreamGate = new Promise<void>((r) => { releaseFirstStream = r; });
    const im2: Partial<ImServiceLike> = {
      send: vi.fn(async () => ({ status: 'confirmed' as const })),
      sendMarkdown: vi.fn(async () => ({ status: 'confirmed' as const })),
      stream: vi.fn(async (_chatKey, opts) => {
        seenStreamOpts.push({ ...(opts as Record<string, unknown>) });
        if (seenStreamOpts.length === 1) await firstStreamGate;
        return { update: () => {}, close: async () => ({ status: 'confirmed' }) };
      }),
    };
    const sender2 = createOfficialImSender({
      satoriId: 'telegram:tg_stream',
      platform: 'telegram',
      getIm: () => im2 as ImServiceLike,
      dataRoot: tmpDir,
      streamResumeStore: store2,
      logger: silentLogger,
    });
    const st2 = sender2.openStream({ scope: 'group', targetId: '-10088' });
    const st2Concurrent = sender2.openStream({ scope: 'group', targetId: '-10088' });
    const p1 = st2.update('重启后续写完成！');
    const p2 = st2Concurrent.update('并发第二条应新建流');
    releaseFirstStream();
    await Promise.all([p1, p2]);
    await st2.complete();
    await st2Concurrent.complete();

    expect(seenStreamOpts).toHaveLength(2);
    expect((seenStreamOpts[0]!.resumeHandle as ImMessageHandleLike | undefined)?.parts?.[0]?.id).toBe('msg_live_1');
    expect(seenStreamOpts[1]!.resumeHandle).toBeUndefined();

    // complete 清盘后，进程 3（bootId='boot-3'）再开流不应再携带旧 resumeHandle
    const storeCheck = new StreamResumeStore({ dataRoot: tmpDir, satoriId: 'telegram:tg_stream', bootId: 'boot-3', pid: 1 });
    expect(storeCheck.resumableCount).toBe(0);

    // 3. 当目标模式同步抛错拒绝 resumeHandle（例如 im-core 同步校验 patch 模式抛 invalid）→ 自动降级新建流，且不被旧句柄覆盖
    const storeFallback = new StreamResumeStore({ dataRoot: tmpDir, satoriId: 'lark:cli_patch', bootId: 'boot-4a', pid: 1 });
    storeFallback.recordOpen('lark:cli_patch|oc_p1', 'lark:cli_patch', {
      bot: 'lark:cli_patch',
      target: { chat: { id: 'oc_p1', type: 'group' } },
      mode: 'card',
      parts: [{ id: 'om_old_patch' }],
    }, 'old_stream_1');

    const freshHandle: ImMessageHandleLike = {
      bot: 'lark:cli_patch',
      target: { chat: { id: 'oc_p1', type: 'group' } },
      mode: 'card',
      parts: [{ id: 'om_fresh_patch' }],
    };
    const callHistory: Array<{ hasResume: boolean }> = [];
    const imPatch: Partial<ImServiceLike> = {
      send: vi.fn(async () => ({ status: 'confirmed' as const })),
      sendMarkdown: vi.fn(async () => ({ status: 'confirmed' as const })),
      // 故意使用同步函数（非 async）抛错，验证 Promise.resolve().then(...) 能捕获同步异常并降级
      stream: vi.fn((_chatKey, opts) => {
        const hasResume = Boolean(opts?.resumeHandle);
        callHistory.push({ hasResume });
        if (hasResume) throw new Error('PlatformError(invalid): sync reject patch resumeHandle');
        opts?.onOpen?.(freshHandle);
        return Promise.resolve({ update: () => {}, close: async () => ({ status: 'confirmed' }) });
      }),
    };
    const storePatchRestart = new StreamResumeStore({ dataRoot: tmpDir, satoriId: 'lark:cli_patch', bootId: 'boot-4b', pid: 1 });
    const senderPatch = createOfficialImSender({
      satoriId: 'lark:cli_patch',
      platform: 'lark',
      getIm: () => imPatch as ImServiceLike,
      dataRoot: tmpDir,
      streamResumeStore: storePatchRestart,
      logger: silentLogger,
    });
    const stPatchA = senderPatch.openStream({ scope: 'group', targetId: 'oc_p1' });
    await stPatchA.update('新流A首帧');
    expect(callHistory).toEqual([{ hasResume: true }, { hasResume: false }]);

    // 4. 所有权隔离：同聊天连续开流 B 后旧流 A 才收尾，A 的 complete 绝不误删 B 的持久化句柄！
    const handleB: ImMessageHandleLike = {
      bot: 'lark:cli_patch',
      target: { chat: { id: 'oc_p1', type: 'group' } },
      mode: 'card',
      parts: [{ id: 'om_stream_B' }],
    };
    (imPatch.stream as ReturnType<typeof vi.fn>).mockImplementationOnce((_chatKey: string, opts?: { onOpen?: (h: ImMessageHandleLike) => void }) => {
      opts?.onOpen?.(handleB);
      return Promise.resolve({ update: () => {}, close: async () => ({ status: 'confirmed' }) });
    });
    const stPatchB = senderPatch.openStream({ scope: 'group', targetId: 'oc_p1' });
    await stPatchB.update('新流B首帧');
    await stPatchA.complete(); // 旧流 A 迟到收尾

    const verifyB = new StreamResumeStore({ dataRoot: tmpDir, satoriId: 'lark:cli_patch', bootId: 'boot-4c', pid: 1 });
    expect(verifyB.consume('lark:cli_patch|oc_p1', 'lark:cli_patch')?.parts?.[0]?.id).toBe('om_stream_B');
  });
});
