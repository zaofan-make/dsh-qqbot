/**
 * scope 提取工具
 *
 * 从 SDK 命令上下文中提取 scope + peerId。
 */
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';
import { peerOfMessage, type PeerKeySource } from './peer-key.js';

/**
 * 从命令上下文提取 scope + peerId（兼容非 QQ 官方 IM 私聊 peerId !== senderId）
 */
export function getScopePeer(cmdCtx: SlashCommandHandlerContext): { scope: 'c2c' | 'group'; peerId: string } {
  return peerOfMessage(cmdCtx.message as unknown as PeerKeySource);
}
