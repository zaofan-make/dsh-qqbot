/**
 * mount-gen.ts — 内置工具挂载代次（Batch 3.4）
 *
 * 为什么单独一个模块：`channel-tools` 已经 import 了 `extension-store`（扫扩展工具），
 * 后者不能反向 import 前者（循环）。代次又必须两边都能递增，所以抽到这里。
 *
 * 为什么存 `globalThis` 而不是模块变量：
 *   `hotReloadChannelTools` 用 `?hot=<mtime>` 动态 import `channel-tools.js` ⇒ 热刷后
 *   进程里同时存在**两份模块实例**。模块级变量各记各的 gen，`reloadAllChannelTools()`
 *   改的那份、静态 import 读的那份对不上 ⇒ 缓存失效会静默失灵（评审实锤 · §4.7/§19 同款坑）。
 */
const MOUNT_GEN_SYMBOL = Symbol.for('qqbot.builtinMount.gen');

interface GenBox {
  n: number;
}

function box(): GenBox {
  const g = globalThis as unknown as Record<symbol, GenBox | undefined>;
  let s = g[MOUNT_GEN_SYMBOL];
  if (!s) {
    s = { n: 0 };
    g[MOUNT_GEN_SYMBOL] = s;
  }
  return s;
}

/** 当前挂载代次 */
export function builtinMountGen(): number {
  return box().n;
}

/**
 * 递增挂载代次 —— 工具目录/可见性发生**外部变化**时调用，让所有 agentCtx 的挂载缓存失效。
 * 调用点：`reloadAllChannelTools()`（`/tools-reload`、`tools_reload`）、示例覆盖铺设完成。
 */
export function bumpBuiltinMountGen(): void {
  box().n += 1;
}
