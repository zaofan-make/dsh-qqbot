import { describe, expect, it, vi } from 'vitest';
import {
  formatModelSwitchReceipt,
  ModelSwitcherController,
  parseSessionSwitchButton,
} from './model-switcher.js';
import type { InteractionAckCode } from '../api/group-admin.js';

function extractButtonDataBySuffix(
  keyboardCall: unknown[] | undefined,
  suffix: ':fork' | ':inplace' | ':fresh' | ':cancel',
): string {
  const kb = keyboardCall?.[2] as { content?: { rows?: Array<{ buttons?: Array<{ action?: { data?: string } }> }> } } | undefined;
  const rows = kb?.content?.rows ?? [];
  for (const r of rows) {
    for (const b of r.buttons ?? []) {
      const d = b.action?.data ?? '';
      if (d.endsWith(suffix)) return d;
    }
  }
  throw new Error(`button with suffix ${suffix} not found in keyboard`);
}

function makeController(overrides?: {
  willChange?: boolean;
  crossProvider?: boolean;
  current?: { provider: string; model: string; effort?: string };
  activeSessionId?: string;
  archiveOnNewSession?: boolean;
  efforts?: string[];
  owners?: string[];
  sendKeyboardError?: Error;
  setModelOverrideImpl?: (...args: unknown[]) => Promise<unknown>;
}) {
  let activeSid = overrides?.activeSessionId ?? 'sid-live-1';
  const sendMarkdown = vi.fn(async () => undefined);
  const sendMarkdownWithKeyboard = vi.fn(async () => {
    if (overrides?.sendKeyboardError) throw overrides.sendKeyboardError;
  });
  const setModelOverride = vi.fn(
    overrides?.setModelOverrideImpl
      ?? (async (_sc: unknown, _pid: unknown, route: { provider: string; model: string; effort?: string }, opts?: { mode?: string }) => ({
        ...route,
        modeUsed: opts?.mode ?? 'fork',
        archiveRequested: overrides?.archiveOnNewSession ?? true,
      })),
  );
  const manager = {
    listAvailableModels: vi.fn(async () => [
      { provider: 'deepseek-official', id: 'deepseek-flash', name: 'DeepSeek Flash' },
      { provider: 'opencode', id: 'deepseek-flash', name: 'DeepSeek Flash (OC)' },
    ]),
    listModelEfforts: vi.fn(async () => overrides?.efforts ?? []),
    getEffectiveModel: vi.fn(() => overrides?.current ?? { provider: 'opencode', model: 'deepseek-flash' }),
    getActiveSessionId: vi.fn(() => activeSid),
    isArchiveOnNewSessionEnabled: vi.fn(() => overrides?.archiveOnNewSession ?? true),
    willSwitchModelChangeSession: vi.fn(() => ({
      willChange: overrides?.willChange ?? true,
      crossProvider: overrides?.crossProvider ?? true,
      current: overrides?.current ?? { provider: 'opencode', model: 'deepseek-flash' },
      sessionId: activeSid,
    })),
    setModelOverride,
  };
  const sender = { sendMarkdown, sendMarkdownWithKeyboard };
  const logger = { info: vi.fn(), warn: vi.fn() };
  const ctrl = new ModelSwitcherController(
    manager as never,
    sender as never,
    logger,
    () => overrides?.owners ?? ['OWNER_1'],
  );
  return {
    ctrl,
    manager,
    sender,
    sendMarkdown,
    sendMarkdownWithKeyboard,
    setModelOverride,
    setActiveSid: (next: string) => { activeSid = next; },
  };
}

describe('ModelSwitcherController「是否换会话」确认卡片与权限校验', () => {
  it('parseSessionSwitchButton 准确解析 msw:<reqId>:<action> 四种按钮并拒绝无 reqId 旧串', () => {
    expect(parseSessionSwitchButton('msw:a1b2c3d4:fork')).toEqual({ reqId: 'a1b2c3d4', action: 'fork' });
    expect(parseSessionSwitchButton('msw:a1b2c3d4:fresh')).toEqual({ reqId: 'a1b2c3d4', action: 'fresh' });
    expect(parseSessionSwitchButton('msw:a1b2c3d4:inplace')).toEqual({ reqId: 'a1b2c3d4', action: 'in-place' });
    expect(parseSessionSwitchButton('msw:a1b2c3d4:cancel')).toEqual({ reqId: 'a1b2c3d4', action: 'cancel' });
    expect(parseSessionSwitchButton('msw:fork')).toBeNull();
    expect(parseSessionSwitchButton('mdl:0:1')).toBeNull();
  });

  it('跨服务商换模型触发换会话分支时先弹确认卡片（用实际按钮 data 驱动回调），fork/inplace/fresh/cancel 分别生效', async () => {
    const target = { scope: 'group' as const, targetId: 'G1' };

    for (const [suffix, expectedMode, expectedText] of [
      [':fork', 'fork', '已新开子会话'],
      [':inplace', 'in-place', '原地切换'],
      [':fresh', 'fresh', '全新空会话'],
    ] as const) {
      const { ctrl, sendMarkdown, sendMarkdownWithKeyboard, setModelOverride } = makeController({
        willChange: true,
        crossProvider: true,
        efforts: [],
      });

      const res = await ctrl.beginEffortPick(target, 'group', 'G1', {
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        name: 'DeepSeek Flash',
      });
      expect(res).toContain('切换方式确认卡片');
      expect(setModelOverride).not.toHaveBeenCalled();
      expect(sendMarkdownWithKeyboard).toHaveBeenCalledTimes(1);
      const cardMd = String(sendMarkdownWithKeyboard.mock.calls[0]?.[1] ?? '');
      expect(cardMd).toContain('跨服务商切换');

      // 从实际下发的键盘中提取按钮 action.data 驱动回调（不手写 data）
      const actualBtnData = extractButtonDataBySuffix(sendMarkdownWithKeyboard.mock.calls[0], suffix);
      const ackCodes: InteractionAckCode[] = [];
      const consumed = await ctrl.handleInteraction(
        { type: 11, data: { type: 11, resolved: { button_data: actualBtnData } }, group_member_openid: 'OWNER_1' },
        target,
        'group',
        'G1',
        (c) => ackCodes.push(c),
      );
      expect(consumed).toBe(true);
      expect(ackCodes).toEqual([]);
      expect(setModelOverride).toHaveBeenCalledWith(
        'group',
        'G1',
        { provider: 'deepseek-official', model: 'deepseek-flash' },
        { mode: expectedMode, expectedSessionId: 'sid-live-1' },
      );
      const receipt = String(sendMarkdown.mock.calls[0]?.[1] ?? '');
      expect(receipt).toContain(expectedText);
      // 保留无档位提示（noEffortOptions 透传）
      expect(receipt).toContain('没有可选的档位');
    }

    // 取消按钮
    const cancelCase = makeController({ willChange: true, crossProvider: false });
    await cancelCase.ctrl.confirmOrApplySwitch(target, 'group', 'G1', {
      provider: 'opencode',
      model: 'other-model',
      name: 'Other',
    });
    const cancelData = extractButtonDataBySuffix(cancelCase.sendMarkdownWithKeyboard.mock.calls[0], ':cancel');
    const consumedCancel = await cancelCase.ctrl.handleInteraction(
      { data: { type: 11, resolved: { button_data: cancelData } }, group_member_openid: 'OWNER_1' },
      target,
      'group',
      'G1',
    );
    expect(consumedCancel).toBe(true);
    expect(cancelCase.setModelOverride).not.toHaveBeenCalled();
    expect(String(cancelCase.sendMarkdown.mock.calls[0]?.[1] ?? '')).toContain('已取消');
  });

  it('每张卡片独立 reqId + 原会话绑定：旧卡不会误消费或误取消新请求；会话换代后旧卡失效(code=3)', async () => {
    const target = { scope: 'group' as const, targetId: 'G_ISOLATE' };
    const { ctrl, sendMarkdownWithKeyboard, setModelOverride, setActiveSid } = makeController({
      willChange: true,
      crossProvider: true,
      activeSessionId: 'sid-A',
    });

    // ① 发出旧卡 X，再发出新卡 Y
    await ctrl.confirmOrApplySwitch(target, 'group', 'G_ISOLATE', {
      provider: 'provider-x',
      model: 'model-x',
      name: 'Model X',
    });
    const oldFreshData = extractButtonDataBySuffix(sendMarkdownWithKeyboard.mock.calls[0], ':fresh');
    const oldCancelData = extractButtonDataBySuffix(sendMarkdownWithKeyboard.mock.calls[0], ':cancel');

    await ctrl.confirmOrApplySwitch(target, 'group', 'G_ISOLATE', {
      provider: 'provider-y',
      model: 'model-y',
      name: 'Model Y',
    });
    const newForkData = extractButtonDataBySuffix(sendMarkdownWithKeyboard.mock.calls[1], ':fork');

    // 点旧卡的 fresh 与 cancel → 均返回 ackCode=3 且不得消费/取消 Y
    const oldCodes: InteractionAckCode[] = [];
    await ctrl.handleInteraction(
      { data: { type: 11, resolved: { button_data: oldFreshData } }, group_member_openid: 'OWNER_1' },
      target, 'group', 'G_ISOLATE', (c) => oldCodes.push(c),
    );
    await ctrl.handleInteraction(
      { data: { type: 11, resolved: { button_data: oldCancelData } }, group_member_openid: 'OWNER_1' },
      target, 'group', 'G_ISOLATE', (c) => oldCodes.push(c),
    );
    expect(oldCodes).toEqual([3, 3]);
    expect(setModelOverride).not.toHaveBeenCalled();

    // 点新卡 Y 仍可正常执行
    const okCodes: InteractionAckCode[] = [];
    await ctrl.handleInteraction(
      { data: { type: 11, resolved: { button_data: newForkData } }, group_member_openid: 'OWNER_1' },
      target, 'group', 'G_ISOLATE', (c) => okCodes.push(c),
    );
    expect(okCodes).toEqual([]);
    expect(setModelOverride).toHaveBeenCalledWith(
      'group', 'G_ISOLATE', { provider: 'provider-y', model: 'model-y' }, { mode: 'fork', expectedSessionId: 'sid-A' },
    );

    // ② 发新卡 Z，随后原会话 sid-A 被换代为 sid-B → 点 Z 必须被拦截(code=3)
    await ctrl.confirmOrApplySwitch(target, 'group', 'G_ISOLATE', {
      provider: 'provider-z',
      model: 'model-z',
      name: 'Model Z',
    });
    const zForkData = extractButtonDataBySuffix(sendMarkdownWithKeyboard.mock.calls[2], ':fork');
    setActiveSid('sid-B');
    const staleSidCodes: InteractionAckCode[] = [];
    await ctrl.handleInteraction(
      { data: { type: 11, resolved: { button_data: zForkData } }, group_member_openid: 'OWNER_1' },
      target, 'group', 'G_ISOLATE', (c) => staleSidCodes.push(c),
    );
    expect(staleSidCodes).toEqual([3]);
    expect(setModelOverride).toHaveBeenCalledTimes(1);
  });

  it('非主人点击与空 owners 名单均 fail-closed 返回 ackCode=4；卡片发送失败降级 fork 且通过 sendDirectResult 补发回执', async () => {
    const target = { scope: 'group' as const, targetId: 'G2' };
    // ① 空主人名单 → 拒绝（fail-closed）
    const emptyOwners = makeController({ willChange: true, owners: [] });
    await emptyOwners.ctrl.confirmOrApplySwitch(target, 'group', 'G2', {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      name: 'DeepSeek Flash',
    });
    const emptyBtn = extractButtonDataBySuffix(emptyOwners.sendMarkdownWithKeyboard.mock.calls[0], ':fork');
    const emptyCodes: InteractionAckCode[] = [];
    await emptyOwners.ctrl.handleInteraction(
      { data: { type: 11, resolved: { button_data: emptyBtn } }, group_member_openid: 'ANYONE' },
      target, 'group', 'G2', (c) => emptyCodes.push(c),
    );
    expect(emptyCodes).toEqual([4]);
    expect(emptyOwners.setModelOverride).not.toHaveBeenCalled();

    // ② 非主人点击 → ackCode=4；过期再点 → ackCode=3
    const { ctrl, setModelOverride, sendMarkdownWithKeyboard } = makeController({
      willChange: true,
      crossProvider: true,
      owners: ['OWNER_1'],
    });
    await ctrl.confirmOrApplySwitch(target, 'group', 'G2', {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      name: 'DeepSeek Flash',
    });
    const forkBtn = extractButtonDataBySuffix(sendMarkdownWithKeyboard.mock.calls[0], ':fork');
    const nonOwnerCodes: InteractionAckCode[] = [];
    await ctrl.handleInteraction(
      { data: { type: 11, resolved: { button_data: forkBtn } }, group_member_openid: 'STRANGER' },
      target, 'group', 'G2', (c) => nonOwnerCodes.push(c),
    );
    expect(nonOwnerCodes).toEqual([4]);
    expect(setModelOverride).not.toHaveBeenCalled();

    await ctrl.handleInteraction(
      { data: { type: 11, resolved: { button_data: forkBtn } }, group_member_openid: 'OWNER_1' },
      target, 'group', 'G2',
    );
    const expiredCodes: InteractionAckCode[] = [];
    await ctrl.handleInteraction(
      { data: { type: 11, resolved: { button_data: forkBtn } }, group_member_openid: 'OWNER_1' },
      target, 'group', 'G2', (c) => expiredCodes.push(c),
    );
    expect(expiredCodes).toEqual([3]);

    // ③ 发卡失败且 sendDirectResult=true → 降级 fork 并补发含 noEffortOptions 的回执
    const failCard = makeController({
      willChange: true,
      crossProvider: true,
      sendKeyboardError: new Error('keyboard permission denied'),
    });
    await failCard.ctrl.confirmOrApplySwitch(
      target, 'group', 'G2',
      { provider: 'deepseek-official', model: 'deepseek-flash', name: 'DeepSeek Flash' },
      { sendDirectResult: true, noEffortOptions: true },
    );
    expect(failCard.setModelOverride).toHaveBeenCalledWith(
      'group',
      'G2',
      { provider: 'deepseek-official', model: 'deepseek-flash' },
      expect.objectContaining({ mode: 'fork', expectedSessionId: 'sid-live-1', isStillValid: expect.any(Function) }),
    );
    expect(failCard.sendMarkdown).toHaveBeenCalledTimes(1);
    const fallbackText = String(failCard.sendMarkdown.mock.calls[0]?.[1] ?? '');
    expect(fallbackText).toContain('确认卡片发送失败');
    expect(fallbackText).toContain('没有可选的档位');
  });

  it('归档文案与 archiveOnNewSession 一致；TOCTOU confirm-needed 触发确认卡', async () => {
    const target = { scope: 'group' as const, targetId: 'G3' };
    // archiveOnNewSession=false 时卡片和回执均不得声称归档
    const noArchive = makeController({ willChange: true, archiveOnNewSession: false });
    await noArchive.ctrl.confirmOrApplySwitch(target, 'group', 'G3', {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      name: 'DeepSeek Flash',
    });
    expect(String(noArchive.sendMarkdownWithKeyboard.mock.calls[0]?.[1] ?? '')).not.toContain('归档');
    const receiptNoArchive = formatModelSwitchReceipt(
      { provider: 'p', model: 'm', name: 'M' },
      { modeUsed: 'fork', archiveRequested: false },
    );
    expect(receiptNoArchive).not.toContain('归档');
    const receiptWithArchive = formatModelSwitchReceipt(
      { provider: 'p', model: 'm', name: 'M' },
      { modeUsed: 'fork', archiveRequested: true },
    );
    expect(receiptWithArchive).toContain('已发起归档');

    // TOCTOU：预检 willChange=false，但 setModelOverride 返回 confirm-needed → 自动转弹确认卡
    const toctou = makeController({
      willChange: false,
      setModelOverrideImpl: async () => ({
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        modeUsed: 'confirm-needed',
        sessionId: 'sid-raced',
        crossProvider: true,
        current: { provider: 'opencode', model: 'deepseek-flash' },
      }),
    });
    const res = await toctou.ctrl.confirmOrApplySwitch(target, 'group', 'G3', {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      name: 'DeepSeek Flash',
    });
    expect(res).toContain('切换方式确认卡片');
    expect(toctou.sendMarkdownWithKeyboard).toHaveBeenCalledTimes(1);
  });

  it('发卡失败时若请求已被新卡替换则终止回退不 fork；回执发送失败不把已提交切换标为 ackCode=1', async () => {
    const target = { scope: 'group' as const, targetId: 'G4' };
    // ① 请求 X 发卡挂起 → 期间发出请求 Y → X 发送失败 → X 必须跳过回退，不得调 setModelOverride！
    let rejectFirstSend!: (err: Error) => void;
    let sendCalls = 0;
    const ctrlCase = makeController({ willChange: true, activeSessionId: 'sid-G4' });
    ctrlCase.sendMarkdownWithKeyboard.mockImplementation(() => {
      sendCalls += 1;
      if (sendCalls === 1) {
        return new Promise((_res, rej) => { rejectFirstSend = rej; });
      }
      return Promise.resolve();
    });
    const pX = ctrlCase.ctrl.confirmOrApplySwitch(target, 'group', 'G4', {
      provider: 'provider-x',
      model: 'model-x',
      name: 'Model X',
    });
    await vi.waitFor(() => expect(sendCalls).toBe(1));
    await ctrlCase.ctrl.confirmOrApplySwitch(target, 'group', 'G4', {
      provider: 'provider-y',
      model: 'model-y',
      name: 'Model Y',
    });
    rejectFirstSend(new Error('network timeout'));
    const xRes = await pX;
    expect(xRes).toContain('已跳过执行');
    expect(ctrlCase.setModelOverride).not.toHaveBeenCalled();

    // ② setModelOverride 已提交成功但 sendMarkdown 回执发送失败 → 绝不标 ackCode=1，也不追加“切换失败”
    const receiptFail = makeController({ willChange: true, activeSessionId: 'sid-G4' });
    await receiptFail.ctrl.confirmOrApplySwitch(target, 'group', 'G4', {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      name: 'DeepSeek Flash',
    });
    const forkData = extractButtonDataBySuffix(receiptFail.sendMarkdownWithKeyboard.mock.calls[0], ':fork');
    receiptFail.sendMarkdown.mockRejectedValueOnce(new Error('qq send failed'));
    const acks: InteractionAckCode[] = [];
    await receiptFail.ctrl.handleInteraction(
      { data: { type: 11, resolved: { button_data: forkData } }, group_member_openid: 'OWNER_1' },
      target, 'group', 'G4', (c) => acks.push(c),
    );
    expect(receiptFail.setModelOverride).toHaveBeenCalledTimes(1);
    expect(acks).toEqual([]);
    expect(receiptFail.sendMarkdown).toHaveBeenCalledTimes(1);

    // ③ 确认操作被并发 /new 取代（superseded: true）→ 必须返回失效码 ackCode=3
    const supCase = makeController({
      willChange: true,
      activeSessionId: 'sid-G4',
      setModelOverrideImpl: async () => ({ provider: 'deepseek-official', model: 'deepseek-flash', superseded: true }),
    });
    await supCase.ctrl.confirmOrApplySwitch(target, 'group', 'G4', {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      name: 'DeepSeek Flash',
    });
    const supBtn = extractButtonDataBySuffix(supCase.sendMarkdownWithKeyboard.mock.calls[0], ':fork');
    const supAcks: InteractionAckCode[] = [];
    await supCase.ctrl.handleInteraction(
      { data: { type: 11, resolved: { button_data: supBtn } }, group_member_openid: 'OWNER_1' },
      target, 'group', 'G4', (c) => supAcks.push(c),
    );
    expect(supAcks).toEqual([3]);
  });
});
