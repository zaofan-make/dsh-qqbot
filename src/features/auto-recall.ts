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
const cache = new Map<string, { at: number; file: string; value: AutoRecallCfg | undefined }>();

const TTL_MS = 1000;

function nsCacheKeyOf(cfg: unknown): string {
  const c = cfg as { settingsNs?: string; ns?: string } | undefined;
  return `${resolveProfileName()}\0${String(c?.settingsNs || c?.ns || 'im-qqbot').trim()}`;
}

/** 设置文件路径：与 settings 落盘位置一致（`~/.dsh/qqbot-settings/<profile>/<ns>.json`） */
function settingsFileOf(cfg: unknown): string {
  const c = cfg as { settingsNs?: string; ns?: string } | undefined;
  const prof = resolveProfileName();
  const ns0 = String(c?.settingsNs || c?.ns || 'im-qqbot').trim();
  const paths = nsPathsOf(dshHomePath(), ns0, prof);
  if (existsSync(paths.file)) return paths.file;
  if (existsSync(paths.legacyFile)) return paths.legacyFile;
  return paths.file;
}

/**
 * 解析自动撤回配置：**磁盘（面板值）优先 → 闭包兜底**。
 */
export function resolveAutoRecall(cfg: unknown): AutoRecallCfg | undefined {
  const closure = (cfg as { groupAdmin?: { autoRecall?: AutoRecallCfg } } | undefined)
    ?.groupAdmin?.autoRecall;

  const ck = nsCacheKeyOf(cfg);
  const now = Date.now();
  const hit = cache.get(ck);
  if (hit && now - hit.at < TTL_MS) {
    return hit.value ?? closure;
  }

  const file = settingsFileOf(cfg);
  let disk: AutoRecallCfg | undefined;
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as {
      groupAdmin?: { autoRecall?: AutoRecallCfg };
    };
    disk = j?.groupAdmin?.autoRecall;
  } catch {
    disk = undefined;
  }
  cache.set(ck, { at: now, file, value: disk });
  return disk ?? closure;
}

/**
 * ★★ 4.3（第二版修正）：按文件路径**立刻失效**缓存。
 */
export function invalidateAutoRecallCache(...files: string[]): void {
  const targets = new Set(files.filter(Boolean));
  if (targets.size === 0) return;
  for (const [k, v] of cache) {
    if (targets.has(v.file) || targets.has(k)) cache.delete(k);
  }
}

/** 测试用：清缓存 */
export function __resetAutoRecallCache(): void {
  cache.clear();
}
