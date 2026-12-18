/**
 * interject-owner.ts — 合成消息即时插话的「可选主人身份」校验与归一化（2026-12-18）
 *
 * 规则（fail-closed）：
 *   1. 默认 `asOwner !== true`：绝不赋予主人身份（返回 `{ ok: true, ownerId: undefined }`）；
 *   2. `asOwner === true` 且未指定 `ownerOpenid`：取本实例主人白名单 `owners[0]`；
 *      若 `owners` 为空，返回 `{ ok: false, reason }` 拒绝（不伪造主人 openid）；
 *   3. `asOwner === true` 且显式传入 `ownerOpenid`：必须在 `owners` 白名单内，否则返回 `{ ok: false, reason }` 拒绝。
 */

export interface InterjectOptions {
  /**
   * 是否以主人身份插话（默认 `false`）：
   * - `true`：绑定白名单主人 openid 到本回合 `turnSenderId`（`env.user.isOwner === true`），
   *   **不**授予 `panelTurnAuthorized`（面板管理仍走独立单回合授权）。
   * - `false` / 省略：不赋予主人身份（空闲起新回合清 `turnSenderId`，忙回合不改写现有归属）。
   */
  asOwner?: boolean;
  /** 可选指定白名单内的某位主人 openid（仅在 `asOwner: true` 时生效；省略时默认取 `owners[0]`） */
  ownerOpenid?: string;
}

export type ResolvedInterjectOwner =
  | { ok: true; ownerId: string | undefined }
  | { ok: false; reason: string };

export function normalizeOwnerList(owners: readonly unknown[] | undefined): string[] {
  if (!Array.isArray(owners)) return [];
  const out: string[] = [];
  for (const x of owners) {
    const s = String(x ?? '').trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

export function resolveInterjectOwner(
  owners: readonly unknown[] | undefined,
  opts?: InterjectOptions,
): ResolvedInterjectOwner {
  if (opts?.asOwner !== true) return { ok: true, ownerId: undefined };
  const list = normalizeOwnerList(owners);
  if (opts.ownerOpenid !== undefined) {
    const want = String(opts.ownerOpenid ?? '').trim();
    if (!want || !list.includes(want)) {
      return { ok: false, reason: `指定的 ownerOpenid(${want || '空'}) 不在主人白名单中` };
    }
    return { ok: true, ownerId: want };
  }
  if (list.length === 0) {
    return { ok: false, reason: '未配置主人白名单（groupAdmin.owners 为空），无法以主人身份插话' };
  }
  return { ok: true, ownerId: list[0] };
}
