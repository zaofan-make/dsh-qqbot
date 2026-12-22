/**
 * 会话坐标（`scope + peerId`）的统一推导 —— 2026-11-30。
 *
 * 为什么要有这个文件：这段推导在仓库里被手抄了**八处以上**
 * （`botplay.ts` / `qq-user-questions.ts` / `bootstrap.ts` 三处 / `debounce.ts` 两处 /
 * `middleware-setup.ts` 两处 / `transport/inbound.ts`），而且**算法不一致**：
 *
 * | 位置 | 群聊缺 `groupOpenid` 时 |
 * |---|---|
 * | `botplay.ts` / `qq-user-questions.ts` / `bootstrap.ts` | 回落到 `senderId` |
 * | `gateway/middleware-setup.ts`（原本的 switchPermissionPreset） | 直接空串 ⇒ 拿不到坐标 |
 * | `transport/inbound.ts` | 回落到 `senderId` |
 *
 * 同一条消息在两处算出不同的 key，「按会话」的功能就会**一半生效一半不生效** ——
 * 而这类错**静默发生、单实例测不出来**（2026-11-30 审查 B7 指出）。
 *
 * 约定（与 `transport/inbound.ts` 既有口径一致，别改）：
 *   · 群聊：`groupOpenid || senderId`（**空串也回落** —— 只用 `??` 会让空串漏过去）
 *   · 私聊：`senderId`
 *
 * 现状（2026-11-30）：`middleware-setup` 的两处（`switchPermissionPreset` / `resolveAgent`）
 * 与 `transport/inbound.ts` 都已改用它；其余几处手抄**暂未回填**（改动面大、各有历史原因），
 * **新代码一律用这里**。
 */

/** 一条消息里推导会话坐标需要的最小形状 */
export interface PeerKeySource {
  kind?: string;
  groupOpenid?: string;
  senderId?: string;
  /** 可选：非 QQ 平台（如飞书 oc_xxx / Telegram chat_id / Discord channel_id）显式会话 ID，优先于 senderId */
  peerId?: string;
}

/**
 * 推出 `{ scope, peerId }`；拿不到任何标识时 `peerId` 是空串（调用方自己 fail-closed）。
 * - QQ 消息不填 `m.peerId`，行为与历史口径 100% 一致（group: groupOpenid||senderId；c2c: senderId）。
 * - 官方 IM 平台填 `m.peerId`（chat.id），使私聊会话键与真实发言者 `senderId` 自然解耦。
 */
export function peerOfMessage(m: PeerKeySource | undefined): { scope: 'group' | 'c2c'; peerId: string } {
  const isGroup = m?.kind === 'group';
  const explicit = typeof m?.peerId === 'string' ? m.peerId.trim() : '';
  if (explicit) return { scope: isGroup ? 'group' : 'c2c', peerId: explicit };
  const raw = isGroup ? (m?.groupOpenid || m?.senderId) : m?.senderId;
  return { scope: isGroup ? 'group' : 'c2c', peerId: String(raw ?? '') };
}
