import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSelfEchoTracker,
  formatHistoryQuoteSender,
  formatOtherBotLabel,
  isMessageFromBot,
} from './bot-attribution.js';
import { appendMsgHistory, findSenderByQuote, initMsgHistory, readMsgHistory } from '../features/msg-history.js';
import { buildUserMessage } from '../transport/inbound.js';
import { buildInterjectText, mergeWindowWithStore } from '../gateway/debounce.js';
import { chatLedgerRecorder, groupMembersPath, ledgerPath, readGroupMembers, readLedger } from '../features/chat-ledger.js';
import { closeFileAsync, flushAll } from './async-append.js';

describe('多机器人消息历史台账、回声过滤与归属区分', () => {
  const cleanups: string[] = [];

  afterEach(async () => {
    await flushAll();
    while (cleanups.length > 0) {
      rmSync(cleanups.pop()!, { recursive: true, force: true });
    }
  });

  function mkTempDir(prefix: string): string {
    mkdirSync('.tmp', { recursive: true });
    const dir = mkdtempSync(resolve(`.tmp/${prefix}-`));
    cleanups.push(dir);
    return dir;
  }

  it('createSelfEchoTracker 按本实例出站 messageId 精准去重并受上限约束', () => {
    const tracker = createSelfEchoTracker(16);
    tracker.remember('self-msg-1');
    expect(tracker.has('self-msg-1')).toBe(true);
    expect(tracker.has('other-bot-msg-1')).toBe(false);
    for (let i = 0; i < 20; i += 1) tracker.remember(`m-${i}`);
    expect(tracker.has('self-msg-1')).toBe(false);
    expect(tracker.has('m-19')).toBe(true);
  });

  it('同名其他机器人按 senderId 短码彻底区分，不与本机或其他机器人混用标签', () => {
    const a = formatOtherBotLabel('鲸鱼娘', 'AAAA1111BBBB2222CCCC3333DDD111111');
    const b = formatOtherBotLabel('鲸鱼娘', 'AAAA1111BBBB2222CCCC3333DDD222222');
    expect(a).toBe('其他机器人:鲸鱼娘#111111');
    expect(b).toBe('其他机器人:鲸鱼娘#222222');
    expect(a).not.toBe(b);

    expect(formatHistoryQuoteSender({ s: 'self', n: '机器人', me: true })).toEqual({
      senderName: '你',
      senderId: 'self',
      me: true,
    });
    expect(formatHistoryQuoteSender({ s: 'BOT_ID_ABCDEF', n: '鲸鱼娘', bot: true })).toEqual({
      senderName: '其他机器人:鲸鱼娘#ABCDEF',
      senderId: 'BOT_ID_ABCDEF',
      bot: true,
    });
  });

  it('msg-history 区分 me:true 与 bot:true，引用归属回填自己显「你」、其他机器人显「其他机器人:名字#短码」', () => {
    const root = mkTempDir('bot-attr-history');
    initMsgHistory(root);
    const gid = 'G_MULTI_BOT';
    const now = Date.now();
    // 兼容历史遗留的 n:'机器人' + me:true 自己记录
    appendMsgHistory('group', gid, { id: 'm-self', s: 'self', n: '机器人', t: now - 3000, k: 'text', x: '本喵刚刚发的测试消息' , me: true }, root);
    // 同群其他机器人（fromSelf=false，但 bot=true）
    appendMsgHistory('group', gid, { id: 'm-bot2', s: 'BOT2_OPENID_998877', n: '小鲸鱼', t: now - 2000, k: 'text', x: '隔壁机器人发的一句话', bot: true }, root);
    // 普通群友
    appendMsgHistory('group', gid, { id: 'm-human', s: 'HUMAN_OPENID_123456', n: '做早饭', t: now - 1000, k: 'text', x: '群友发的一句话' }, root);

    const selfOnly = readMsgHistory('group', gid, { fromSelf: true, limit: 10 }, root);
    expect(selfOnly.map((r) => r.id)).toEqual(['m-self']);

    const qSelf = findSenderByQuote('group', gid, '本喵刚刚发的测试消息', undefined, root);
    expect(qSelf?.senderName).toBe('你');
    expect(qSelf?.me).toBe(true);

    const qBot2 = findSenderByQuote('group', gid, '隔壁机器人发的一句话', undefined, root);
    expect(qBot2?.senderName).toBe('其他机器人:小鲸鱼#998877');
    expect(qBot2?.bot).toBe(true);

    const qHuman = findSenderByQuote('group', gid, '群友发的一句话', undefined, root);
    expect(qHuman?.senderName).toBe('做早饭');
  });

  it('当前消息、防抖合并历史与插话均清晰区分其他机器人与普通群友', () => {
    expect(isMessageFromBot({ senderIsBot: true })).toBe(true);
    expect(isMessageFromBot({ raw: { author: { bot: true } } })).toBe(true);
    expect(isMessageFromBot({ sender: { isBot: true } })).toBe(true);
    expect(isMessageFromBot({ senderId: 'u1', senderName: '早饭' })).toBe(false);

    const msgLine = buildUserMessage(
      '你好呀',
      '',
      'BOT_OPENID_XYZ789',
      '鲸鱼娘',
      true,
      false,
      '1230a',
      undefined,
      'OWNER_ID',
      '做早饭',
      undefined,
      false,
      true,
    );
    expect(msgLine).toContain('[其他机器人:鲸鱼娘#XYZ789 #1230a]:');

    const interject = buildInterjectText(
      [
        {
          msg: {
            kind: 'group',
            groupOpenid: 'G1',
            senderId: 'BOT_OPENID_XYZ789',
            senderName: '鲸鱼娘',
            senderIsBot: true,
            content: '我也来说一句',
          },
          wasMentioned: false,
          ts: Date.now(),
        },
      ],
      '(插话)',
    );
    expect(interject).toContain('[其他机器人:鲸鱼娘#XYZ789] 我也来说一句');

    const merged = mergeWindowWithStore(
      [
        { messageId: 'h1', timestamp: 1000, senderId: 'self', senderName: '机器人', content: '我之前说的', me: true } as never,
        { messageId: 'h2', timestamp: 2000, senderId: 'BOT_2_112233', senderName: '鲸鱼娘', content: '别的机器人说的', isBot: true } as never,
      ],
      [],
    );
    expect(merged[0]?.me).toBe(true);
    expect(merged[1]?.isBot).toBe(true);
  });

  it('chatLedgerRecorder 不把其他机器人写入 group-members，也不拿机器人昵称覆盖群名', async () => {
    const dir = mkTempDir('bot-attr-ledger');
    const mw = chatLedgerRecorder(dir);
    await mw(
      {
        message: {
          kind: 'group',
          groupOpenid: 'G_LEDGER',
          senderId: 'OTHER_BOT_ID',
          senderName: '隔壁机器人',
          senderIsBot: true,
        },
      } as never,
      async () => {},
    );
    await mw(
      {
        message: {
          kind: 'group',
          groupOpenid: 'G_LEDGER',
          senderId: 'HUMAN_ID_1',
          senderName: '真群友',
          senderIsBot: false,
        },
      } as never,
      async () => {},
    );
    await closeFileAsync(groupMembersPath(dir));
    await closeFileAsync(ledgerPath(dir));

    const members = readGroupMembers(dir, 'G_LEDGER', 50);
    expect(members.map((m) => m.mid)).toEqual(['HUMAN_ID_1']);
    const chats = readLedger(dir);
    expect(chats.some((c) => c.name === '隔壁机器人')).toBe(false);
    expect(chats.some((c) => c.name === '真群友')).toBe(true);
  });
});
