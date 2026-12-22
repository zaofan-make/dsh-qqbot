import { peerOfMessage } from './peer-key.js';
/**
 * 从命令上下文提取 scope + peerId（兼容非 QQ 官方 IM 私聊 peerId !== senderId）
 */
export function getScopePeer(cmdCtx) {
    return peerOfMessage(cmdCtx.message);
}
//# sourceMappingURL=scope.js.map