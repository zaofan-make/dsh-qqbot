/**
 * interject-owner.ts — 合成消息即时插话的「可选主人身份」校验与归一化（2026-12-18）
 *
 * 规则（fail-closed）：
 *   1. 默认 `asOwner !== true`：绝不赋予主人身份（返回 `{ ok: true, ownerId: undefined }`）；
 *   2. `asOwner === true` 且未指定 `ownerOpenid`：取本实例主人白名单 `owners[0]`；
 *      若 `owners` 为空，返回 `{ ok: false, reason }` 拒绝（不伪造主人 openid）；
 *   3. `asOwner === true` 且显式传入 `ownerOpenid`：必须在 `owners` 白名单内，否则返回 `{ ok: false, reason }` 拒绝。
 */
export function normalizeOwnerList(owners) {
    if (!Array.isArray(owners))
        return [];
    const out = [];
    for (const x of owners) {
        const s = String(x ?? '').trim();
        if (s && !out.includes(s))
            out.push(s);
    }
    return out;
}
export function resolveInterjectOwner(owners, opts) {
    if (opts?.asOwner !== true)
        return { ok: true, ownerId: undefined };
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
//# sourceMappingURL=interject-owner.js.map