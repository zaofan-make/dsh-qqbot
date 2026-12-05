/**
 * `text_wait` 的停顿毫秒数夹紧（2026-12-05，原 `text_break` 改造）。
 *
 * 单独放在这里而不是塞在 `channel-tools.ts` 里：那个文件顶层会 import
 * `@deepseek-ai/dsh-tools`（宿主依赖），单测 import 它会连宿主一起加载，
 * 本机缺 `@deepseek-ai/dsh-scope` 时直接报 "Cannot find package"。
 * 夹紧规则是纯函数，没有理由被宿主依赖绑住。
 *
 * 为什么必须夹：模型可能写 `0`（等于没停顿，拆条失效）、负数、或 `60000`
 * （把整个回合拖住，用户以为卡死）；`undefined` / `"abc"` 这类脏输入也不能变成
 * NaN 传进 setTimeout（会立刻 resolve，等于 0ms）。规则必须是确定的：
 * **默认 800，范围 [200, 5000]，整数**。
 */
export function clampTextWaitMs(raw) {
    // ⚠️ `null` / `''` / **纯空白串** 要先挡掉：`Number(null)`、`Number('')`、`Number('   ')`
    //    都是 0，会走进「下限 200」那条路 —— 但它们的语义是"没给"，该用默认 800。
    if (raw === null || raw === undefined)
        return 800;
    if (typeof raw === 'string' && raw.trim() === '')
        return 800;
    const n = Number(raw);
    if (!Number.isFinite(n))
        return 800;
    return Math.min(5000, Math.max(200, Math.floor(n)));
}
//# sourceMappingURL=text-wait.js.map