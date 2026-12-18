/**
 * web-direct.ts — DSH 宿主界面直发（user-rpc）回合的共享常量与工具函数。
 *
 * 独立成小模块，避免 channel-tools ↔ session-manager 之间互相 import 常量造成环依赖与硬编码漂移。
 */

/**
 * DSH 宿主界面直发回合在**未配置主人白名单**时写入 `record.turnSenderId` 的哨兵值。
 * 只用于「本回合仍是界面直发」的同源校验；不是任何真实 openid（扩展拿到的 `env.user.openid` 为空）。
 */
export const WEB_DIRECT_ACTOR = '__dsh_web_direct__';

/** 主人白名单统一归一化：转字符串、去首尾空白、去空项（会话侧与工具侧必须同一口径） */
export function normalizeOwners(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((x) => String(x ?? '').trim()).filter(Boolean);
}

/** 宿主 Session 对象的规范 id：优先 `header.id`（session/event 口径），兼容 `id` */
export function sessionIdOf(session: unknown): string {
  const s = session as { header?: { id?: unknown }; id?: unknown } | undefined;
  return String(s?.header?.id ?? s?.id ?? '').trim();
}
