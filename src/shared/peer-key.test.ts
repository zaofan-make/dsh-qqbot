/**
 * `shared/peer-key.ts` 的回归（2026-11-30）。
 *
 * 这个文件是"同一段推导被手抄八处、算法还不一致"的收口点（审查 B7）。
 * 它本身没状态、没依赖，所以测试就盯死一件事：**边界输入下算出什么**。
 * 特别是「空串要不要回落」—— 这正是 `??` 和 `||` 分叉的地方，也是老代码踩过的坑。
 */
import { describe, expect, it } from 'vitest';
import { peerOfMessage } from './peer-key.js';

describe('peerOfMessage', () => {
  it('群聊：用 groupOpenid', () => {
    expect(peerOfMessage({ kind: 'group', groupOpenid: 'G1', senderId: 'U1' }))
      .toEqual({ scope: 'group', peerId: 'G1' });
  });

  it('★ 群聊 groupOpenid 是**空串**时回落 senderId（`??` 会在这里漏，`||` 不会）', () => {
    // 这一条就是换实现时唯一的行为变化 —— 抹成 `??` 这里会变成 peerId: ''
    expect(peerOfMessage({ kind: 'group', groupOpenid: '', senderId: 'U1' }))
      .toEqual({ scope: 'group', peerId: 'U1' });
  });

  it('群聊 groupOpenid 缺失（undefined）也回落 senderId', () => {
    expect(peerOfMessage({ kind: 'group', senderId: 'U1' }))
      .toEqual({ scope: 'group', peerId: 'U1' });
  });

  it('私聊：永远用 senderId（哪怕带了 groupOpenid）', () => {
    expect(peerOfMessage({ kind: 'c2c', senderId: 'U1', groupOpenid: 'G1' }))
      .toEqual({ scope: 'c2c', peerId: 'U1' });
  });

  it('都不是（kind 缺失）⇒ 当私聊处理', () => {
    expect(peerOfMessage({ senderId: 'U1' })).toEqual({ scope: 'c2c', peerId: 'U1' });
  });

  it('★ fail-closed：什么标识都没有 ⇒ peerId 空串（调用方据此拒绝，别猜）', () => {
    expect(peerOfMessage({ kind: 'group' })).toEqual({ scope: 'group', peerId: '' });
    expect(peerOfMessage({ kind: 'c2c' })).toEqual({ scope: 'c2c', peerId: '' });
    expect(peerOfMessage(undefined)).toEqual({ scope: 'c2c', peerId: '' });
  });
});
