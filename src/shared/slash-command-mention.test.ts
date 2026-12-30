import { describe, expect, it } from 'vitest';
import { extractSlashCommandTextForSelf } from './mention-clean.js';
import { fromImMessageEvent, fromSatoriSession } from '../im-bridge/envelope.js';

describe('群聊 @其他机器人 /cmd 隔离与 @自己 / 裸命令放行', () => {
  it('QQ 群聊：@其他机器人 + 斜杠命令不生效', () => {
    expect(extractSlashCommandTextForSelf({
      content: '<@OTHER_BOT_OPENID_32HEX> /preset whale-girl',
      isGroup: true,
      wasMentioned: false,
      mentions: [{ id: 'OTHER_BOT_OPENID_32HEX', is_you: false, is_bot: true }],
      rawEventType: 'GROUP_MESSAGE_CREATE',
      selfHints: ['1000000001'],
    })).toBeNull();

    // mentionGate 之前（wasMentioned 未定）同样按 mentions/appId 判定不生效
    expect(extractSlashCommandTextForSelf({
      content: '<@!1000000002> /status',
      isGroup: true,
      mentions: [{ id: '1000000002', is_you: false }],
      rawEventType: 'GROUP_MESSAGE_CREATE',
      selfHints: ['1000000001'],
    })).toBeNull();

    // 纯文本 @其他机器人 /cmd 同样不生效
    expect(extractSlashCommandTextForSelf({
      content: '@大鲸鱼 /new',
      isGroup: true,
      wasMentioned: false,
      selfHints: ['1000000001'],
    })).toBeNull();
  });

  it('QQ 群聊：@自己 + 斜杠命令正常生效（含同时 @多人且包含自己）', () => {
    expect(extractSlashCommandTextForSelf({
      content: '<@SELF_OPENID> /preset whale-girl',
      isGroup: true,
      wasMentioned: true,
      selfHints: ['1000000001'],
    })).toBe('/preset whale-girl');

    // mentionGate 之前通过 rawEventType / is_you / selfHints 任一信号识别为 @自己
    expect(extractSlashCommandTextForSelf({
      content: '<@!1000000001> /preset',
      isGroup: true,
      rawEventType: 'GROUP_MESSAGE_CREATE',
      selfHints: ['1000000001'],
    })).toBe('/preset');

    expect(extractSlashCommandTextForSelf({
      content: '<@OTHER_ID> <@SELF_ID> /status',
      isGroup: true,
      mentions: [
        { id: 'OTHER_ID', is_you: false },
        { id: 'SELF_ID', is_you: true },
      ],
      rawEventType: 'GROUP_MESSAGE_CREATE',
      selfHints: ['1000000001'],
    })).toBe('/status');
  });

  it('群聊无 @ 的裸斜杠命令对所有机器人正常生效（含参数中带 @群友 的命令）', () => {
    expect(extractSlashCommandTextForSelf({
      content: '/preset',
      isGroup: true,
      wasMentioned: false,
      selfHints: ['1000000001'],
    })).toBe('/preset');

    expect(extractSlashCommandTextForSelf({
      content: '/mute <@BAD_USER_OPENID> 60',
      isGroup: true,
      wasMentioned: false,
      mentions: [{ id: 'BAD_USER_OPENID', is_you: false }],
      rawEventType: 'GROUP_MESSAGE_CREATE',
      selfHints: ['1000000001'],
    })).toBe('/mute <@BAD_USER_OPENID> 60');
  });

  it('Telegram /cmd@bot_username 后缀仅匹配本机时生效，指向其他机器人时忽略', () => {
    expect(extractSlashCommandTextForSelf({
      content: '/preset@other_bot whale',
      isGroup: true,
      wasMentioned: false,
      selfHints: ['my_cat_bot', '123456'],
    })).toBeNull();

    expect(extractSlashCommandTextForSelf({
      content: '/preset@my_cat_bot whale',
      isGroup: true,
      wasMentioned: false,
      selfHints: ['my_cat_bot', '123456'],
    })).toBe('/preset whale');
  });

  it('私聊场景始终放行斜杠命令', () => {
    expect(extractSlashCommandTextForSelf({
      content: '<@ANY_ID> /status',
      isGroup: false,
      wasMentioned: false,
    })).toBe('/status');

    expect(extractSlashCommandTextForSelf({
      content: '/preset whale',
      isGroup: false,
    })).toBe('/preset whale');
  });

  it('官方 IM 信封转换（dsh-im & Satori）：@其他机器人 /cmd 与 /cmd@other 不认领命令', () => {
    const baseEv = {
      bot: { id: 'telegram:111', platform: 'telegram', selfId: '111', username: 'cat_bot' },
      message: {
        key: 'telegram:111|m1',
        seq: 1,
        chat: { key: 'telegram:111|g1', bot: 'telegram:111', ref: { id: 'g1', type: 'group' } },
        sender: { id: 'u1', name: '早饭' },
        content: { type: 'text', attrs: { content: '@whale_bot /preset' }, children: [] },
        text: '@whale_bot /preset',
        mentions: { self: false, all: false, users: [{ id: '222', name: 'whale_bot', self: false }] },
        addressed: false,
        // 即便上游提前把 command 填上了，也要按归属拦截
        command: { name: 'preset', rawInput: '' },
        time: Date.now(),
      },
    };
    const envOtherAt = fromImMessageEvent(baseEv as never, '猫猫', ['cat_bot']);
    expect(envOtherAt.command).toBeUndefined();
    expect(envOtherAt.mentionsSelf).toBe(false);

    const envOtherSuffix = fromImMessageEvent({
      ...baseEv,
      message: {
        ...baseEv.message,
        content: { type: 'text', attrs: { content: '/preset@whale_bot' }, children: [] },
        text: '/preset@whale_bot',
        command: { name: 'preset@whale_bot', rawInput: '' },
      },
    } as never, '猫猫', ['cat_bot']);
    expect(envOtherSuffix.command).toBeUndefined();

    const envSelfSuffix = fromImMessageEvent({
      ...baseEv,
      message: {
        ...baseEv.message,
        content: { type: 'text', attrs: { content: '/preset@cat_bot whale' }, children: [] },
        text: '/preset@cat_bot whale',
        command: undefined,
      },
    } as never, '猫猫', ['cat_bot']);
    expect(envSelfSuffix.command).toEqual({ name: 'preset', rawInput: 'whale' });

    const envBare = fromImMessageEvent({
      ...baseEv,
      message: {
        ...baseEv.message,
        content: { type: 'text', attrs: { content: '/preset' }, children: [] },
        text: '/preset',
        mentions: { self: false, all: false, users: [] },
        command: undefined,
      },
    } as never, '猫猫', ['cat_bot']);
    expect(envBare.command).toEqual({ name: 'preset', rawInput: '' });

    // Satori 兜底路径：bot.username 与显示名 botLabel 不同时，本机 /cmd@username 仍正确解析，其他机器人拒绝
    const satoriOther = fromSatoriSession({
      bot: { id: 'telegram:111', platform: 'telegram', selfId: '111', username: 'cat_bot' },
      message: {
        id: 'm2',
        chat: { id: 'g1', type: 'group' },
        sender: { id: 'u1', name: '早饭' },
        text: '/preset@whale_bot',
        mentions: { self: false, all: false },
      },
    } as never, '猫猫');
    expect(satoriOther.command).toBeUndefined();

    const satoriSelfUsername = fromSatoriSession({
      bot: { id: 'telegram:111', platform: 'telegram', selfId: '111', username: 'cat_bot' },
      message: {
        id: 'm3',
        chat: { id: 'g1', type: 'group' },
        sender: { id: 'u1', name: '早饭' },
        text: '/status@cat_bot',
        mentions: { self: true, all: false },
      },
    } as never, '猫猫');
    expect(satoriSelfUsername.command).toEqual({ name: 'status', rawInput: '' });

    // 群聊回复本机消息（addressed=true）同时发 `/preset@whale_bot` 且上游已剥离 command.name 后缀时，仍必须拦截
    const envReplyOtherSuffix = fromImMessageEvent({
      ...baseEv,
      message: {
        ...baseEv.message,
        content: { type: 'text', attrs: { content: '/preset@whale_bot' }, children: [] },
        text: '/preset@whale_bot',
        addressed: true,
        mentions: { self: false, all: false, users: [] },
        command: { name: 'preset', rawInput: '' },
      },
    } as never, '猫猫', ['cat_bot']);
    expect(envReplyOtherSuffix.command).toBeUndefined();
  });

  it('纯文本 @ 扫描无指数回溯（防 ReDoS），且支持相邻原生提及 @a@b /cmd', () => {
    const t0 = Date.now();
    const evil = '@a,'.repeat(100) + 'x';
    expect(extractSlashCommandTextForSelf({
      content: evil,
      isGroup: true,
      wasMentioned: true,
    })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(100);

    // Satori 相邻 <at> 拼出的 `@cat_bot@other /status` 在 @ 含自己时正常解析，未 @ 自己时仍拒绝
    expect(extractSlashCommandTextForSelf({
      content: '@cat_bot@other /status',
      isGroup: true,
      wasMentioned: true,
    })).toBe('/status');
    expect(extractSlashCommandTextForSelf({
      content: '@botA@botB /status',
      isGroup: true,
      wasMentioned: false,
    })).toBeNull();
  });
});
