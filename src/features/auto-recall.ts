/**
 * 自动撤回配置的**唯一解析入口**。
 *
 * 为什么需要它（2026-11-14，CodeRabbit 复审指出）：
 *   `middleware-setup.ts` 和 `gateway/bootstrap.ts` **各读各的** ——
 *   前者走"磁盘优先"（面板刚存的值），后者只读闭包里的 `config.groupAdmin.autoRecall`（可能还是旧值）。
 *   后果：面板把 `dryRun` 改成 true 之后，中间件那条按磁盘放行（不 return），
 *   消息继续流到 bootstrap —— bootstrap 按**闭包里的 dryRun=false** 判定 ⇒ **照样真撤回 + 禁言**。
 *   演练模式等于失效，而且两处都静默。
 *
 * 所以：**同一份已解析的配置，必须同时决定"放不放行"和"撤不撤回"**。
 *
 * 顺带解决另一条（审查台账 #13）：原来每条群消息都 `readFileSync + JSON.parse`，
 * 位置还在 debounce **之前**，直接阻塞整条入站链。这里加 1 秒 TTL 缓存。
 */
import { existsSync, readFileSync } from 'node:fs';
import { dshHomePath, resolveProfileName } from '../shared/utils.js';
import { nsPathsOf } from './ns-guard.js';

export interface AutoRecallCfg {
  enabled?: boolean;
  mode?: string;
  keywords?: string[];
  kinds?: string[];
  muteSeconds?: number;
  dryRun?: boolean;
}

/**
 * 磁盘快照缓存（TTL 1s）：同一条消息链上两处调用只会读一次盘。
 *
 * ★★ 4.3：**必须按文件分桶（Map）** —— 原来是**单槽** `let cache`，
 *   多账号时 A 读一次、B 读一次会互相顶掉 ⇒ 命中率 0%（等于每次调用都读盘 + parse）。
 */
const cache = new Map<string, { at: number; value: AutoRecallCfg | undefined }>();

const TTL_MS = 1000;

/** 设置文件路径：与 settings 落盘位置一致（`~/.dsh/qqbot-settings/<profile>/<ns>.json`） */
function settingsFileOf(cfg: unknown): string {
  const c = cfg as { settingsNs?: string; ns?: string } | undefined;
  // ★★ 4.3：**不要硬编码 profile** —— 原来写死 `DSH_PROFILE || 'web'`，
  //   而 `settings-host.js` / `index.ts` 走的是 `resolveProfileName()`（DSH_PROFILE → 代码位置 → 扫描）。
  //   两边不一致时这里会读到**别的 profile** 的设置（面板改了不生效 / 用了别人机器的规则）。
  const prof = resolveProfileName();
  const ns0 = String(c?.settingsNs || c?.ns || 'im-qqbot').trim();
  // 与写入方同口径：新路径优先 → 老路径兜底（老数据不丢）
  const paths = nsPathsOf(dshHomePath(), ns0, prof);
  if (existsSync(paths.file)) return paths.file;
  if (existsSync(paths.legacyFile)) return paths.legacyFile;
  return paths.file;   // 都不存在 → 返回新路径（读失败走闭包兜底）
  // ★★ 2026-11-14（CodeRabbit 抓到）：默认命名空间必须与**写入方**一致。
  //   src/index.ts:172/213 的默认是 'im-qqbot'（主账号），这里我照抄旧代码写成了
  //   'im-qqbot-2' ⇒ 主实例（settingsNs 未设置）会去读**别人的** im-qqbot-2.json：
  //   读不到 → 回退闭包（面板设置不生效）；读得到 → 直接用另一台机器人的撤回/禁言规则。

}

/**
 * 解析自动撤回配置：**磁盘（面板值）优先 → 闭包兜底**。
 *
 * 注意：磁盘读失败（文件不存在 / JSON 坏）时退回闭包值，这是**故意**的 ——
 * 读不到盘不该让自动撤回整体失效。这与"实例归属解析必须 fail-closed"是两回事：
 * 这里兜的是同一实例内的两份配置副本，不是另一个实例的状态。
 */
export function resolveAutoRecall(cfg: unknown): AutoRecallCfg | undefined {
  const closure = (cfg as { groupAdmin?: { autoRecall?: AutoRecallCfg } } | undefined)
    ?.groupAdmin?.autoRecall;

  const file = settingsFileOf(cfg);
  const now = Date.now();
  const hit = cache.get(file);
  if (hit && now - hit.at < TTL_MS) {
    return hit.value ?? closure;
  }

  let disk: AutoRecallCfg | undefined;
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as {
      groupAdmin?: { autoRecall?: AutoRecallCfg };
    };
    disk = j?.groupAdmin?.autoRecall;
  } catch {
    disk = undefined;
  }
  cache.set(file, { at: now, value: disk });
  return disk ?? closure;
}

/**
 * ★★ 4.3（第二版修正）：按文件路径**立刻失效**缓存。
 *
 * 为什么需要：`recall_keywords` 写完设置文件后，本模块的 1s TTL 缓存里可能还是旧值 ——
 * 工具描述写着"改完 live 生效"，实际最多要等 1 秒，且如果同一 tick 内被读会读到旧规则。
 * 传多个路径（新 + 老）是因为读取时会按"新优先、老兜底"选，两个键都得清。
 */
export function invalidateAutoRecallCache(...files: string[]): void {
  for (const f of files) {
    if (f) cache.delete(f);
  }
}

/** 测试用：清缓存 */
export function __resetAutoRecallCache(): void {
  cache.clear();
}
