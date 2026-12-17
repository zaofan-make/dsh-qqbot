import { describe, expect, it, vi } from 'vitest';
import {
  ModelSwitcherController,
  parseSessionSwitchButton,
} from './model-switcher.js';
import type { InteractionAckCode } from '../api/group-admin.js';

function makeController(overrides?: {
  willChange?: boolean;
  crossProvider?: boolean;
  current?: { provider: string; model: string; effort?: string };
  efforts?: string[];
  owners?: string[];
}) {
  const sendMarkdown = vi.fn(async () => undefined);
  const sendMarkdownWithKeyboard = vi.fn(async () => undefined);
  const setModelOverride = vi.fn(async (_sc: unknown, _pid: unknown, route: { provider: string; model: string; effort?: string }, opts?: { mode?: string }) => ({
    ...route,
    modeUsed: opts?.mode ?? 'fork',
  }));
  const manager = {
    listAvailableModels: vi.fn(async () => [
      { provider: 'deepseek-official', id: 'deepseek-flash', name: 'DeepSeek Flash' },
      { provider: 'opencode', id: 'deepseek-flash', name: 'DeepSeek Flash (OC)' },
    ]),
    listModelEfforts: vi.fn(async () => overrides?.efforts ?? []),
    getEffectiveModel: vi.fn(() => overrides?.current ?? { provider: 'opencode', model: 'deepseek-flash' }),
    willSwitchModelChangeSession: vi.fn(() => ({
      willChange: overrides?.willChange ?? true,
      crossProvider: overrides?.crossProvider ?? true,
      current: overrides?.current ?? { provider: 'opencode', model: 'deepseek-flash' },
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
  return { ctrl, manager, sender, sendMarkdown, sendMarkdownWithKeyboard, setModelOverride };
}

describe('ModelSwitcherController「是否换会话」确认卡片与权限校验', () => {
  it('parseSessionSwitchButton 准确解析 msw:* 四种按钮', () => {
    expect(parseSessionSwitchButton('msw:fork')).toBe('fork');
    expect(parseSessionSwitchButton('msw:fresh')).toBe('fresh');
    expect(parseSessionSwitchButton('msw:inplace')).toBe('in-place');
    expect(parseSessionSwitchButton('msw:cancel')).toBe('cancel');
    expect(parseSessionSwitchButton('mdl:0:1')).toBeNull();
  });

  it('跨服务商换模型触发换会话分支时先弹确认卡片（带跨服务商提醒），点 msw:fork / msw:inplace / msw:fresh / msw:cancel 分别生效', async () => {
    const target = { scope: 'group' as const, targetId: 'G1' };

    for (const [btnData, expectedMode, expectedText] of [
      ['msw:fork', 'fork', '已新开子会话'],
      ['msw:inplace', 'in-place', '原地切换'],
      ['msw:fresh', 'fresh', '全新空会话'],
    ] as const) {
      const { ctrl, sendMarkdown, sendMarkdownWithKeyboard, setModelOverride } = makeController({
        willChange: true,
        crossProvider: true,
        efforts: [],
      });

      // 选定无档位模型 → 触发换会话分支 → 不直接切换，先发确认卡片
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

      // 主人点击对应按钮 → 按选定 mode 执行并发送诚实回执
      const ackCodes: InteractionAckCode[] = [];
      const consumed = await ctrl.handleInteraction(
        { type: 11, data: { type: 11, resolved: { button_data: btnData } }, group_member_openid: 'OWNER_1' },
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
        { mode: expectedMode },
      );
      expect(String(sendMarkdown.mock.calls[0]?.[1] ?? '')).toContain(expectedText);
    }

    // 取消按钮：不调 setModelOverride，给出取消提示
    const cancelCase = makeController({ willChange: true, crossProvider: false });
    await cancelCase.ctrl.confirmOrApplySwitch(target, 'group', 'G1', {
      provider: 'opencode',
      model: 'other-model',
      name: 'Other',
    });
    const consumedCancel = await cancelCase.ctrl.handleInteraction(
      { data: { type: 11, resolved: { button_data: 'msw:cancel' } }, group_member_openid: 'OWNER_1' },
      target,
      'group',
      'G1',
    );
    expect(consumedCancel).toBe(true);
    expect(cancelCase.setModelOverride).not.toHaveBeenCalled();
    expect(String(cancelCase.sendMarkdown.mock.calls[0]?.[1] ?? '')).toContain('已取消');
  });

  it('非主人点击返回 ackCode=4；过期确认卡片点击返回 ackCode=3；同模型仅改强度不弹换会话卡', async () => {
    const target = { scope: 'group' as const, targetId: 'G2' };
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

    // ① 非主人点击 → ackCode=4 且不执行切换
    const nonOwnerCodes: InteractionAckCode[] = [];
    await ctrl.handleInteraction(
      { data: { type: 11, resolved: { button_data: 'msw:fork' } }, group_member_openid: 'STRANGER' },
      target,
      'group',
      'G2',
      (c) => nonOwnerCodes.push(c),
    );
    expect(nonOwnerCodes).toEqual([4]);
    expect(setModelOverride).not.toHaveBeenCalled();

    // ② 主人点完一次后再点同一张卡（已过期）→ ackCode=3
    await ctrl.handleInteraction(
      { data: { type: 11, resolved: { button_data: 'msw:fork' } }, group_member_openid: 'OWNER_1' },
      target,
      'group',
      'G2',
    );
    const expiredCodes: InteractionAckCode[] = [];
    await ctrl.handleInteraction(
      { data: { type: 11, resolved: { button_data: 'msw:fork' } }, group_member_openid: 'OWNER_1' },
      target,
      'group',
      'G2',
      (c) => expiredCodes.push(c),
    );
    expect(expiredCodes).toEqual([3]);

    // ③ 不会换会话（willChange=false，如仅改强度或无活跃会话）→ 不弹确认卡，直接切换
    const directCase = makeController({ willChange: false, crossProvider: false });
    await directCase.ctrl.confirmOrApplySwitch(target, 'group', 'G3', {
      provider: 'opencode',
      model: 'deepseek-flash',
      name: 'DeepSeek Flash',
      effort: 'high',
    });
    expect(directCase.sendMarkdownWithKeyboard).not.toHaveBeenCalled();
    expect(directCase.setModelOverride).toHaveBeenCalledTimes(1);
    expect(sendMarkdownWithKeyboard).toHaveBeenCalledTimes(1);
  });
});
