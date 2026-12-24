import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  QqUserQuestionsController,
  optionsKeyboard,
  parseQuestionAnswer,
  type IntentQuestionsMode,
} from './qq-user-questions.js';

function makeEnv(opts?: {
  scope?: 'group' | 'c2c';
  targetId?: string;
  senderId?: string;
  turnSenderId?: string;
  owners?: string[];
  mode?: 'async' | 'blocking';
  intentMode?: IntentQuestionsMode;
  timeoutMs?: number;
  cardFails?: boolean;
  textFails?: boolean;
}) {
  const agent = { id: 'agent-1', session: { events: [] } };
  const record = {
    agent,
    scope: opts?.scope ?? 'group',
    peerId: opts?.targetId ?? 'group-1',
    senderId: opts?.senderId ?? 'user-a',
    turnSenderId: opts?.turnSenderId,
    replyTarget: {
      scope: (opts?.scope ?? 'group') as 'group' | 'c2c',
      targetId: opts?.targetId ?? 'group-1',
      msgId: 'msg-1',
    },
  };
  const manager = {
    dataRoot: '',
    findByAgent: vi.fn((a: unknown) => (a === agent ? record : undefined)),
    adminOwners: vi.fn(() => opts?.owners ?? ['owner-1']),
  };
  const sentCards: Array<{ target: unknown; text: string; keyboard: { content: { rows: Array<{ buttons: Array<Record<string, unknown>> }> } } }> = [];
  const sentTexts: Array<{ target: unknown; text: string }> = [];
  const sender = {
    sendMarkdownWithKeyboard: vi.fn(async (target: unknown, text: string, keyboard: unknown) => {
      if (opts?.cardFails) throw new Error('card disabled');
      sentCards.push({ target, text, keyboard: keyboard as never });
    }),
    sendMarkdown: vi.fn(async (target: unknown, text: string) => {
      if (opts?.textFails) throw new Error('send failed');
      sentTexts.push({ target, text });
    }),
  };
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  const controller = new QqUserQuestionsController(
    manager as never,
    sender as never,
    logger as never,
    () => opts?.timeoutMs ?? 60_000,
    () => opts?.mode ?? 'async',
    undefined,
    () => opts?.intentMode ?? 'blocking',
  );
  return { agent, record, manager, sender, logger, controller, sentCards, sentTexts };
}

function cuaAppAccessQuestion(offerRemember = true) {
  const options = [{ label: 'Allow for this session' }, { label: 'Deny' }];
  if (offerRemember) options.push({ label: 'Always allow' }, { label: 'Always deny' });
  return {
    id: 'cua-app-access',
    question: 'Allow computer use to launch if needed, read, capture, and control Microsoft Edge?',
    detail: 'Once allowed, the agent can view and control this application.',
    options,
    intent: {
      kind: 'approval',
      approve: 'Allow for this session',
      reject: 'Deny',
      ...(offerRemember ? { remember: { approve: 'Always allow', reject: 'Always deny' } } : {}),
      subject: { name: 'Microsoft Edge' },
      display: {
        question: { en: 'Allow app?', zh: '允许智能体自动操作此应用吗？' },
        detail: { en: 'Detail', zh: '允许后，智能体将能够查看并操作此应用。' },
        approve: { en: 'Allow for this session', zh: '本会话允许' },
      },
    },
  };
}

function planReviewQuestion() {
  return {
    id: 'plan-review',
    header: 'Plan review',
    question: 'Approve this plan and leave plan mode?',
    detail: '1. Refactor module\n2. Add tests',
    options: [{ label: 'Approve' }, { label: 'Keep planning' }],
    intent: {
      kind: 'plan-review',
      approve: 'Approve',
      callId: 'call-1',
    },
  };
}

describe('QqUserQuestionsController — intent 特殊提问适配', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('approval 题在 questionsMode=async + intentQuestionsMode=blocking 下强制阻塞，不回占位答案，点按钮回传原英文 label 且无 custom', async () => {
    const { agent, controller, sentCards, record } = makeEnv({ mode: 'async', intentMode: 'blocking', owners: ['owner-1'] });
    const next = vi.fn(async () => ({ answers: [] }));

    let resolved: unknown = null;
    const promise = controller.request({ agent, questions: [cuaAppAccessQuestion(true)] }, next).then((v) => { resolved = v; return v; });
    await vi.advanceTimersByTimeAsync(0);

    // 未作答前必须仍处于挂起状态，不能立刻回 async 占位答案
    expect(resolved).toBeNull();
    expect(next).not.toHaveBeenCalled();
    expect(sentCards).toHaveLength(1);

    const card = sentCards[0]!;
    // 中文标题 + 应用名 + 官方中文说明
    expect(card.text).toContain('🔐 **需要操作授权 · 「Microsoft Edge」**');
    expect(card.text).toContain('允许智能体自动操作此应用吗？');
    // 4 选项排成 2×2，无抢答行，蓝/灰区分 style，群聊 permission 仅限主人
    const rows = card.keyboard.content.rows;
    expect(rows).toHaveLength(2);
    expect(rows[0]!.buttons).toHaveLength(2);
    expect(rows[1]!.buttons).toHaveLength(2);
    expect((rows[0]!.buttons[0]!.render_data as { style: number; label: string }).style).toBe(1);
    expect((rows[0]!.buttons[0]!.render_data as { label: string }).label).toBe('A. ✅ 本会话允许');
    expect((rows[0]!.buttons[1]!.render_data as { style: number }).style).toBe(0);
    expect((rows[0]!.buttons[0]!.action as { permission: { type: number; specify_user_ids: string[] } }).permission).toEqual({
      type: 0,
      specify_user_ids: ['owner-1'],
    });

    // 非主人点击按钮必须被拒且不结算
    const alwaysAllowData = (rows[1]!.buttons[0]!.action as { data: string }).data;
    await controller.handleInteraction({
      data: { type: 11, resolved: { button_data: alwaysAllowData } },
      group_member_openid: 'stranger-99',
    }, record.replyTarget);
    expect(resolved).toBeNull();

    // 主人点击「始终允许」→ 回传原英文 'Always allow' 且不含 custom
    await controller.handleInteraction({
      data: { type: 11, resolved: { button_data: alwaysAllowData } },
      group_member_openid: 'owner-1',
    }, record.replyTarget);

    const ans = await promise as { answers: Array<{ id: string; selected: string[]; custom?: string }> };
    expect(ans).toEqual({
      answers: [{ id: 'cua-app-access', selected: ['Always allow'] }],
    });
    expect('custom' in ans.answers[0]!).toBe(false);
  });

  it('auto-session：主人亲自触发的回合自动回 intent.approve（仅本会话），绝不回 Always allow', async () => {
    const { agent, controller, sentCards, sentTexts } = makeEnv({
      mode: 'async',
      intentMode: 'auto-session',
      owners: ['owner-1'],
      turnSenderId: 'owner-1',
    });
    const next = vi.fn();

    const ans = await controller.request({ agent, questions: [cuaAppAccessQuestion(true)] }, next);
    expect(ans).toEqual({
      answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }],
    });
    expect(sentCards).toHaveLength(0);
    expect(sentTexts.some((t) => t.text.includes('自动放行') && t.text.includes('Microsoft Edge'))).toBe(true);
    expect(next).not.toHaveBeenCalled();
  });

  it('auto-session 安全边界：群友触发或后台唤醒(turnSenderId=undefined)强制降级为 blocking 等主人审批', async () => {
    const { agent, controller, sentCards } = makeEnv({
      mode: 'async',
      intentMode: 'auto-session',
      owners: ['owner-1'],
      turnSenderId: 'member-2',
    });
    let resolved: unknown = null;
    const promise = controller.request({ agent, questions: [cuaAppAccessQuestion(true)] }, vi.fn()).then((v) => { resolved = v; return v; });
    await vi.advanceTimersByTimeAsync(0);

    expect(resolved).toBeNull();
    expect(sentCards).toHaveLength(1);

    // 清理 pending 避免挂起
    controller.dispose();
    const res = await promise as { answers: Array<{ id: string; selected: string[] }> };
    expect(res.answers[0]!.selected).toEqual(['Deny']);
  });

  it('web-only：任何 intent 题直接 next() 交还宿主 Web', async () => {
    const { agent, controller, sentCards } = makeEnv({ intentMode: 'web-only', owners: ['owner-1'] });
    const next = vi.fn(async () => ({ answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] }));
    const res = await controller.request({ agent, questions: [cuaAppAccessQuestion(true)] }, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(sentCards).toHaveLength(0);
    expect(res).toEqual({ answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] });
  });

  it('群聊未配置 owners 时，approval 题绝不发全员可点卡，而是交回 next() 给 Web', async () => {
    const { agent, controller, sentCards } = makeEnv({ scope: 'group', owners: [] });
    const next = vi.fn(async () => ({ answers: [{ id: 'cua-app-access', selected: ['Deny'] }] }));
    await controller.request({ agent, questions: [cuaAppAccessQuestion(true)] }, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(sentCards).toHaveLength(0);
  });

  it('私聊未在 groupAdmin.owners 白名单内（无关用户或未配私聊 openid）时，approval 题严格交回 Web，不发私聊审批卡', async () => {
    const { agent, controller, sentCards } = makeEnv({
      scope: 'c2c',
      targetId: 'stranger-c2c-openid',
      senderId: 'stranger-c2c-openid',
      turnSenderId: 'stranger-c2c-openid',
      owners: ['owner-group-openid'],
      intentMode: 'blocking',
    });
    const next = vi.fn(async () => ({ answers: [{ id: 'cua-app-access', selected: ['Deny'] }] }));
    const res = await controller.request({ agent, questions: [cuaAppAccessQuestion(true)] }, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(sentCards).toHaveLength(0);
    expect(res).toEqual({ answers: [{ id: 'cua-app-access', selected: ['Deny'] }] });
  });

  it('私聊已显式配置在 groupAdmin.owners 白名单内的主人，blocking 可手动审批且 auto-session 可自动放行（仅本会话）', async () => {
    // 1) blocking：已确认私聊主人正常发卡并点按钮通过
    const envBlock = makeEnv({
      scope: 'c2c',
      targetId: 'owner-c2c-openid',
      senderId: 'owner-c2c-openid',
      turnSenderId: 'owner-c2c-openid',
      owners: ['owner-group-openid', 'owner-c2c-openid'],
      intentMode: 'blocking',
    });
    const p = envBlock.controller.request({ agent: envBlock.agent, questions: [cuaAppAccessQuestion(true)] }, vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    expect(envBlock.sentCards).toHaveLength(1);
    const allowData = (envBlock.sentCards[0]!.keyboard.content.rows[0]!.buttons[0]!.action as { data: string }).data;
    await envBlock.controller.handleInteraction({
      data: { type: 11, resolved: { button_data: allowData } },
      user_openid: 'owner-c2c-openid',
    }, envBlock.record.replyTarget);
    expect(await p).toEqual({ answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] });

    // 2) auto-session：已确认私聊主人实时回合自动回「本会话允许」
    const envAuto = makeEnv({
      scope: 'c2c',
      targetId: 'owner-c2c-openid',
      senderId: 'owner-c2c-openid',
      turnSenderId: 'owner-c2c-openid',
      owners: ['owner-group-openid', 'owner-c2c-openid'],
      intentMode: 'auto-session',
    });
    const autoAns = await envAuto.controller.request({ agent: envAuto.agent, questions: [cuaAppAccessQuestion(true)] }, vi.fn());
    expect(autoAns).toEqual({ answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] });
    expect(envAuto.sentCards).toHaveLength(0);
  });

  it('plan-review 强制 blocking、不受 auto-session 自动放行、且允许 /答 自由文本透传 custom', async () => {
    const { agent, controller, sentCards } = makeEnv({
      mode: 'async',
      intentMode: 'auto-session',
      owners: ['owner-1'],
      senderId: 'owner-1',
      turnSenderId: 'owner-1',
    });
    let resolved: unknown = null;
    const promise = controller.request({ agent, questions: [planReviewQuestion()] }, vi.fn()).then((v) => { resolved = v; return v; });
    await vi.advanceTimersByTimeAsync(0);

    // 不能被 auto-session 自动放行，也不能走 async 占位
    expect(resolved).toBeNull();
    expect(sentCards).toHaveLength(1);
    // 无抢答按钮（同时校验新短 id 前缀 qc_ 与 action.data 前缀 qc:）
    expect(
      sentCards[0]!.keyboard.content.rows.every((r) =>
        r.buttons.every((b) =>
          !String(b.id).startsWith('qc_') &&
          !String(b.id).startsWith('qc:') &&
          !String((b.action as { data?: string } | undefined)?.data ?? '').startsWith('qc:'),
        ),
      ),
    ).toBe(true);

    const r = controller.answerByText({ scope: 'group', peerId: 'group-1', senderId: 'owner-1', text: '第二步先补单测' });
    expect(r.ok).toBe(true);
    const ans = await promise;
    expect(ans).toEqual({
      answers: [{ id: 'plan-review', selected: [], custom: '第二步先补单测' }],
    });
  });

  it('approval 题拒绝自由文本 /答（保留 pending 不误判 denied），支持字母、中文展示名和英文原文', async () => {
    const { agent, controller, record } = makeEnv({ owners: ['owner-1'] });
    const promise = controller.request({ agent, questions: [cuaAppAccessQuestion(true)] }, vi.fn());
    await vi.advanceTimersByTimeAsync(0);

    // 裸聊天文字不消费、不误判 denied
    const consumed = await controller.handleInbound({ kind: 'group', groupOpenid: 'group-1', senderId: 'owner-1', content: '等我看看' }, record.replyTarget);
    expect(consumed).toBe(false);

    // /答 自由文本返回提示且不结算
    const bad = controller.answerByText({ scope: 'group', peerId: 'group-1', senderId: 'owner-1', text: '好的没问题' });
    expect(bad.ok).toBe(false);
    expect(bad.msg).toContain('不支持自由文本');

    // /答 支持带空格英文原文或中文展示名
    const ok = controller.answerByText({ scope: 'group', peerId: 'group-1', senderId: 'owner-1', text: '本会话允许' });
    expect(ok.ok).toBe(true);

    const ans = await promise;
    expect(ans).toEqual({
      answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }],
    });
  });

  it('approval 超时显式回 [intent.reject] 并发送超时提示', async () => {
    const { agent, controller, sentTexts } = makeEnv({ owners: ['owner-1'], timeoutMs: 10_000 });
    const promise = controller.request({ agent, questions: [cuaAppAccessQuestion(true)] }, vi.fn());
    await vi.advanceTimersByTimeAsync(10_000);

    const ans = await promise;
    expect(ans).toEqual({
      answers: [{ id: 'cua-app-access', selected: ['Deny'] }],
    });
    expect(sentTexts.some((t) => t.text.includes('超时') && t.text.includes('自动拒绝'))).toBe(true);
  });

  it('intent 题卡片与纯文本双发失败时清理 pending 并交还 next() 给 Web', async () => {
    const { agent, controller } = makeEnv({ owners: ['owner-1'], cardFails: true, textFails: true });
    const next = vi.fn(async () => ({ answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] }));
    const ans = await controller.request({ agent, questions: [cuaAppAccessQuestion(true)] }, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(controller.listPendingForWeb()).toHaveLength(0);
    expect(ans).toEqual({ answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] });
  });

  it('QQ 与 Web 浮层并发结算严格先到先得、幂等只 resolve 一次，且 Web 浮层展示中文但回传原英文 label', async () => {
    const { agent, controller, sentCards, record } = makeEnv({ owners: ['owner-1'] });
    const promise = controller.request({ agent, questions: [cuaAppAccessQuestion(true)] }, vi.fn());
    await vi.advanceTimersByTimeAsync(0);

    const webList = controller.listPendingForWeb();
    expect(webList).toHaveLength(1);
    expect(webList[0]!.header).toContain('Microsoft Edge');
    expect(webList[0]!.options[0]!.label).toBe('本会话允许');

    // Web 先点「始终允许」(下标 2)
    const webRes = controller.decideByWeb(webList[0]!.key, 2);
    expect(webRes.ok).toBe(true);

    // QQ 后点「拒绝」(下标 1) → 已被删，返回 false
    const denyData = (sentCards[0]!.keyboard.content.rows[0]!.buttons[1]!.action as { data: string }).data;
    const qqHandled = await controller.handleInteraction({
      data: { type: 11, resolved: { button_data: denyData } },
      group_member_openid: 'owner-1',
    }, record.replyTarget);
    expect(qqHandled).toBe(false);

    const ans = await promise;
    expect(ans).toEqual({ answers: [{ id: 'cua-app-access', selected: ['Always allow'] }] });
  });

  it('多按钮网格排版：支持放宽后的 5×10 上限（22 选项带抢答排 4×6 + 1 行抢答 = 5 行，>5 列退化为单字母；26 选项无抢答排 5×6 全覆盖）', () => {
    const makeOpts = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `选项${i + 1}` }));
    const kbClaim = optionsKeyboard({
      qid: 'q1', question: '挑一个', header: '', detail: '',
      opts: makeOpts(22), ownerId: 'u1', claimable: true, multiSelect: false,
      peerKey: 'group:g1', group: {} as never, index: 1, total: 1, deadlineAt: Date.now() + 60_000,
    }, 'tok', 'u1');
    // 1 行抢答 + 4 行选项（ceil(22/4)=6 列，全部 22 选项均放进按钮且不超 5 行；>5 列时按钮文案仅单字母防截断）
    expect(kbClaim.content.rows).toHaveLength(5);
    expect((kbClaim.content.rows[0] as { buttons: unknown[] }).buttons).toHaveLength(1);
    const row1Btns = (kbClaim.content.rows[1] as { buttons: Array<{ render_data: { label: string } }> }).buttons;
    expect(row1Btns).toHaveLength(6);
    expect(row1Btns[0].render_data.label).toBe('A');

    const kb26 = optionsKeyboard({
      qid: 'q2', question: '挑一个', header: '', detail: '',
      opts: makeOpts(26), ownerId: 'u1', claimable: false, multiSelect: false,
      peerKey: 'group:g1', group: {} as never, index: 1, total: 1, deadlineAt: Date.now() + 60_000,
    }, 'tok', 'u1');
    // 26 个选项：ceil(26/5)=6 列 × 5 行（前 4 行 6 列 + 第 5 行 2 列），A~Z 全部覆盖
    expect(kb26.content.rows).toHaveLength(5);
    expect((kb26.content.rows[0] as { buttons: unknown[] }).buttons).toHaveLength(6);
    expect((kb26.content.rows[4] as { buttons: unknown[] }).buttons).toHaveLength(2);
  });

  it('parseQuestionAnswer 保留单字母/数字位置优先级，同时支持带空格英文原 label 与中文展示名整句匹配', () => {
    const opts = [
      { label: 'Allow for this session', displayLabel: '本会话允许' },
      { label: 'Deny', displayLabel: '拒绝' },
      { label: 'Always allow', displayLabel: '始终允许' },
    ];
    expect(parseQuestionAnswer('Allow for this session', { opts, multiSelect: false })).toEqual({
      kind: 'option',
      indices: [0],
      labels: ['Allow for this session'],
    });
    expect(parseQuestionAnswer('始终允许', { opts, multiSelect: false })).toEqual({
      kind: 'option',
      indices: [2],
      labels: ['Always allow'],
    });
    // 位置选择优先于字面量（防 [{label:'B'},{label:'A'}] 时 /答 A 误选第二项）
    expect(parseQuestionAnswer('A', { opts: [{ label: 'B' }, { label: 'A' }], multiSelect: false })).toEqual({
      kind: 'option',
      indices: [0],
      labels: ['B'],
    });
    expect(parseQuestionAnswer('1', { opts: [{ label: '2' }, { label: '1' }], multiSelect: false })).toEqual({
      kind: 'option',
      indices: [0],
      labels: ['2'],
    });
  });

  it('普通题回归：async 模式仍立即回占位答案、保留抢答按钮、支持 /答 自由文本', async () => {
    const { agent, controller, sentCards } = makeEnv({ mode: 'async', intentMode: 'blocking', senderId: 'user-a' });
    const next = vi.fn();
    const res = await controller.request({
      agent,
      questions: [{
        id: 'normal-q1',
        question: '今晚吃啥？',
        options: [{ label: '火锅' }, { label: '烧烤' }],
      }],
    }, next) as { answers: Array<{ id: string; selected: string[]; custom?: string }> };

    expect(next).not.toHaveBeenCalled();
    expect(res.answers[0]!.selected).toEqual([]);
    expect(res.answers[0]!.custom).toContain('已发出提问卡片');
    // 单题普通提问仍有抢答按钮（首行 id 为短安全串 qc_<token>，action.data 为 qc:<qid>:<token>）
    expect(sentCards).toHaveLength(1);
    const claimBtn = sentCards[0]!.keyboard.content.rows[0]!.buttons[0]!;
    expect(String(claimBtn.id)).toMatch(/^qc_[a-z0-9]+$/);
    expect(String((claimBtn.action as { data: string }).data)).toMatch(/^qc:normal-q1:/);

    // 自由文本 /答 正常结算为 custom
    const ansRes = controller.answerByText({ scope: 'group', peerId: 'group-1', senderId: 'user-a', text: '去吃拉面吧' });
    expect(ansRes.ok).toBe(true);
    expect(ansRes.msg).toContain('去吃拉面吧');
  });

  it('handleInbound 先同步结算再 await 回执：挂起期间 Web 并发结算不能覆盖或被覆盖', async () => {
    const { agent, controller, sender, record } = makeEnv({
      scope: 'c2c',
      targetId: 'owner-1',
      senderId: 'owner-1',
      owners: ['owner-1'],
      mode: 'blocking',
    });
    let releaseReceipt!: () => void;
    sender.sendMarkdown.mockImplementationOnce(() => new Promise<void>((r) => { releaseReceipt = r; }));

    const promise = controller.request({
      agent,
      questions: [
        cuaAppAccessQuestion(false),
        { id: 'q2', question: '补充确认', options: [{ label: '好' }, { label: '算了' }] },
      ],
    }, vi.fn());
    await vi.advanceTimersByTimeAsync(0);

    const pendingKeys = controller.listPendingForWeb().map((p) => p.key);
    expect(pendingKeys).toHaveLength(2);

    // handleInbound 回答第 1 题（选 A = Allow for this session），在 await receipt 处挂起
    const inboundTask = controller.handleInbound(
      { kind: 'c2c', senderId: 'owner-1', content: 'A' },
      record.replyTarget,
    );
    // 紧接着 Web 尝试拒绝第 1 题（下标 1 = Deny）→ 因为 handleInbound 已先同步结算，Web 应被判已过期，绝不会覆盖或被覆盖
    const webRes = controller.decideByWeb(pendingKeys[0]!, 1);
    expect(webRes.ok).toBe(false);

    releaseReceipt();
    expect(await inboundTask).toBe(true);

    // 完成第 2 题
    expect(controller.decideByWeb(pendingKeys[1]!, 0).ok).toBe(true);
    const ans = await promise;
    expect(ans).toEqual({
      answers: [
        { id: 'cua-app-access', selected: ['Allow for this session'] },
        { id: 'q2', selected: ['好'] },
      ],
    });
  });

  it('同批混合题超时通知只列出未答且带有效 reject 的审批项，已答审批与普通题不误报', async () => {
    const { agent, controller, sentTexts } = makeEnv({
      owners: ['owner-1'],
      timeoutMs: 10_000,
    });
    const promise = controller.request({
      agent,
      questions: [
        cuaAppAccessQuestion(false),
        { id: 'q-normal', question: '顺便问一句', options: [{ label: '行' }, { label: '不行' }] },
      ],
    }, vi.fn());
    await vi.advanceTimersByTimeAsync(0);

    // 先批准第 1 题 Edge 授权，让第 2 题普通问题超时
    const r = controller.answerByText({ scope: 'group', peerId: 'group-1', senderId: 'owner-1', text: 'A' });
    expect(r.ok).toBe(true);

    await vi.advanceTimersByTimeAsync(10_000);
    const ans = await promise;
    expect(ans).toEqual({
      answers: [
        { id: 'cua-app-access', selected: ['Allow for this session'] },
        { id: 'q-normal', selected: [] },
      ],
    });
    // Edge 已批准，不应发送「已自动拒绝」通知
    expect(sentTexts.some((t) => t.text.includes('已自动拒绝'))).toBe(false);
  });

  it('Issue #165：带多冒号超长 qid（dpt:card:...）的单选卡 button.id 用短安全串并保留 group_id，点击按钮与抢答均正确结算', async () => {
    const { agent, controller, sentCards, record } = makeEnv({
      scope: 'c2c',
      targetId: 'user-a',
      senderId: 'user-a',
      mode: 'async',
    });
    const dptQid = 'dpt:card:task-confirm-3:3:0:decision';
    let resolved: unknown = null;
    const promise = controller.request({
      agent,
      questions: [{
        id: dptQid,
        header: '任务确认',
        question: '确认执行该任务吗？',
        options: [{ label: '确认执行' }, { label: '取消' }],
      }],
    }, vi.fn()).then((v) => { resolved = v; return v; });
    await vi.advanceTimersByTimeAsync(0);

    // dpt: 镜像题在 questionsMode='async' 下也必须强制阻塞，绝不返回占位 custom 文案
    expect(resolved).toBeNull();
    expect(sentCards).toHaveLength(1);

    const rows = sentCards[0]!.keyboard.content.rows;
    // 第 0 行为抢答按钮，第 1~2 行为选项按钮
    const claimBtn = rows[0]!.buttons[0]!;
    const optBtn0 = rows[1]!.buttons[0]!;
    expect(String(claimBtn.id)).toMatch(/^qc_[a-z0-9]+$/);
    expect(String(optBtn0.id)).toMatch(/^q_[a-z0-9]+_0$/);
    expect(String(optBtn0.id)).not.toContain(':');
    expect(optBtn0.group_id).toBe('question');

    // 抢答按钮（qc:<带冒号qid>:<token>）从右切分可正常命中
    const claimData = String((claimBtn.action as { data: string }).data);
    const claimHandled = await controller.handleInteraction({
      data: { type: 11, resolved: { button_data: claimData } },
      user_openid: 'user-b',
    }, record.replyTarget);
    expect(claimHandled).toBe(true);
    expect(resolved).toBeNull();

    // 选项按钮（q:<带冒号qid>:<token>:0）从右切分可正常结算，且只有抢答后的新 owner（user-b）可点
    const optData = String((optBtn0.action as { data: string }).data);
    const ackCodes: number[] = [];
    const optHandled = await controller.handleInteraction({
      data: { type: 11, resolved: { button_data: optData } },
      user_openid: 'user-b',
    }, record.replyTarget, (c) => ackCodes.push(c));
    expect(optHandled).toBe(true);
    expect(ackCodes).toEqual([0]);

    const ans = await promise;
    expect(ans).toEqual({
      answers: [{ id: dptQid, selected: ['确认执行'] }],
    });
  });

  it('Issue #165：dpt: 镜像题被 Web 端取消（signal.abort）时干净清理 pending 并结束等待', async () => {
    const { agent, controller } = makeEnv({ mode: 'async' });
    const ac = new AbortController();
    const promise = controller.request({
      agent,
      signal: ac.signal,
      questions: [{
        id: 'dpt:card:plan-1:1:0:decision',
        question: '确认方案？',
        options: [{ label: '批准' }, { label: '退回' }],
      }],
    }, vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.listPendingForWeb()).toHaveLength(1);

    ac.abort();
    const ans = await promise;
    expect(ans).toEqual({ answers: [{ id: 'dpt:card:plan-1:1:0:decision', selected: [] }] });
    expect(controller.listPendingForWeb()).toHaveLength(0);
  });
});
