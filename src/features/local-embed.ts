/**
 * local-embed.ts — 本地小模型语义嵌入(2026-09-13 主人定)
 *
 * 用途(全部零 token): ① 群聊价值评分(KNN 样例近邻) ② 表情包语义搜索 ③ notifyWhen 粗筛
 * 模型: bge-small-zh-v1.5 (ONNX q8 ≈ 23MB, 中文专训) —— 比 dsh 自带 e5-small(129MB) 小 5.5 倍、CPU 快 ~3×、中文更强
 * 依赖: 复用宿主已装的 @huggingface/transformers(v4) —— 本插件**不新增依赖**(插件部署在宿主 node_modules 内, 可直接解析)
 * 位置: 默认 `{~/.dsh}/models/bge-small-zh`(用户级共享, 跨工作区一份; 可用配置覆盖)
 * 降级: 模型缺失/加载失败/开关关闭 → 所有能力静默返回 undefined, 绝不影响主流程
 *
 * 用法注意(bge-zh 官方口径, 实测有效):
 *  - pooling 用 'cls' + normalize(不是默认 mean)
 *  - 查询侧加前缀「为这个句子生成表示以用于检索相关文章：」; 文档侧不加
 */
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { Logger } from '../types.js';
import { createLexicalEmbedder } from './lexical-embed.js';
import type { LexicalEmbedder } from './lexical-embed.js';

/** bge-zh 官方查询前缀(查询侧) */
const QUERY_PREFIX = '为这个句子生成表示以用于检索相关文章：';

/** 模型资产清单(任一缺失即不可用) */
const ASSETS = ['onnx/model_quantized.onnx', 'tokenizer.json', 'config.json'] as const;

/** 默认模型目录(用户级): {DSH_HOME|~/.dsh}/models/bge-small-zh */
/**
 * 全局重置所有已缓存的 embedder（面板「🔄 重新检测」用）。
 * 场景：某次加载失败会把该实例标记为不可用；用户想"立刻再试一次"而不重启进程时调用它。
 * @returns 被重置的实例数
 */
export function resetAllEmbedders(): number {
  let n = 0;
  try { assetsCache.clear(); } catch { /* ignore */ }
  try {
    for (const e of embedders.values()) {
      try { e.reset?.(); n++; } catch { /* 单个失败继续 */ }
    }
  } catch { /* ignore */ }
  return n;
}

export function defaultModelDir(): string {
  const dshHome = (process.env.DSH_HOME && process.env.DSH_HOME.trim()) || join(homedir(), '.dsh');
  return join(dshHome, 'models', 'bge-small-zh');
}

/**
 * ★ Batch 2.8①：资产检查加 30s 缓存。
 *
 * 原来每次调用要 4 次 existsSync + statSync —— 而它出现在 status() / available() /
 * load() 里，面板轮询 + 每条消息判断都会打一遍。加了缓存后 status() 才便宜到
 * 可以在热路径上调用（缓存键要带嵌入模式，就得先能便宜地取到 mode）。
 * 30s 足够短：用户往模型目录里放文件后，半分钟内就会被发现。
 */
const assetsCache = new Map<string, { at: number; r: { ok: boolean; missing: string[]; bytes: number } }>();
const ASSETS_TTL_MS = 30_000;

/**
 * 检查模型资产是否齐全(纯本地, 不加载模型)
 *
 * @param opts.fresh 绕过 30s 缓存重新查盘。
 *   ★ 2026-12-08（CodeRabbit Minor）：**`load()` 必须传 true** —— 原来它读缓存，
 *   于是"刚缓存了文件缺失 → 用户马上补齐文件 → 30s 内首次加载"会拿旧结论判失败，
 *   而失败一旦开了 lexicalFallback 就置上 lexical、之后 load() 直接走词法返回，
 *   **再也不会尝试模型**（用户看到的就是"文件明明放好了，评分永远是字面模式"）。
 *   面板轮询的 status()/available() 仍走缓存 —— 那才是加缓存的初衷。
 */
export function checkModelAssets(
  modelDir: string,
  opts: { fresh?: boolean } = {},
): { ok: boolean; missing: string[]; bytes: number } {
  if (!opts.fresh) {
    const hit = assetsCache.get(modelDir);
    if (hit && Date.now() - hit.at < ASSETS_TTL_MS) return hit.r;
  }
  const missing: string[] = [];
  let bytes = 0;
  for (const rel of ASSETS) {
    const p = join(modelDir, rel);
    if (!existsSync(p)) {
      missing.push(rel);
      continue;
    }
    try { bytes += statSync(p).size; } catch { /* 读不到大小不影响判定 */ }
  }
  const r = { ok: missing.length === 0, missing, bytes };
  assetsCache.set(modelDir, { at: Date.now(), r });
  return r;
}

export interface EmbedderStatus {
  /** 是否可用(已加载成功 or 资产齐全但未加载) */
  available: boolean;
  /** 模型目录 */
  modelDir: string;
  /** 不可用原因 */
  reason?: string;
  /** 实际生效的模式(2026-09-30): model=本地小模型 / lexical=程序兜底 */
  mode?: 'model' | 'lexical';
  /** 向量维度(加载后可知) */
  dims?: number;
  /** 加载耗时 ms */
  loadMs?: number;
}

export interface LocalEmbedder {
  /** 强制重置加载状态（失败退避 / 已加载实例都清掉），下次用到时重新加载 */
  reset?: () => void;
  /** 单调递增的重置代次（每次 reset() 自增，供上层段落向量缓存联动失效） */
  generation?: () => number;
  readonly modelDir: string;
  /** 当前状态(不触发加载) */
  status(): EmbedderStatus;
  /** 是否可用 */
  available(): boolean;
  /** 查询侧嵌入(带 bge 前缀)。不可用/失败 → undefined */
  embedQuery(text: string): Promise<number[] | undefined>;
  /** 文档侧嵌入(不带前缀)，批量。不可用/失败 → undefined */
  embedPassages(texts: string[]): Promise<number[][] | undefined>;
  /**
   * ★ Batch 2.8①：当前**实际**生效的嵌入模式。
   *
   * 缓存键必须带上它：model（bge-small-zh 语义向量）与 lexical（字符 n-gram 词法向量）
   * 出来的数字长得一样（都是 number[]），但语义完全不同。切模式后若继续复用旧缓存，
   * 余弦值会静默变成一坨噪声 —— 不报错、只是分数不对，最难查。
   */
  currentMode(): 'model' | 'lexical' | 'pending';
  /** 后台预热(不阻塞, 失败静默) */
  warmup(): void;
}

interface TransformersLike {
  pipeline: (task: string, model: string, opts?: Record<string, unknown>) => Promise<unknown>;
  env: Record<string, unknown>;
}

type ExtractorFn = (input: string[], opts: Record<string, unknown>) => Promise<{ tolist(): number[][] }>;

/** 程序兜底全局开关(桥侧 settings-host 同步; 面板勾选后无需重启) */
let lexicalFallbackWanted = false;
/** 设置程序兜底开关(桥侧 /api/qqbot-settings/local-model/status 同步) */
export function setLexicalFallback(v: boolean): void { lexicalFallbackWanted = v === true; }
/** 读取程序兜底开关 */
export function isLexicalFallback(): boolean { return lexicalFallbackWanted; }

const embedders = new Map<string, LocalEmbedder>();

/**
 * 创建(或复用)本地嵌入器。同 modelDir 单例复用 —— 模型只加载一次。
 */
export function createLocalEmbedder(opts: { modelDir?: string; logger?: Logger; enabled?: boolean; lexicalFallback?: boolean } = {}): LocalEmbedder {
  const modelDir = (opts.modelDir ?? '').trim() || defaultModelDir();
  const cached = embedders.get(modelDir);
  if (cached) return cached;

  const logger = opts.logger;
  let extractor: ExtractorFn | undefined;
  /** 程序兜底嵌入器(模型不可用且开关打开时启用) */
  let lexical: LexicalEmbedder | undefined;
  // ⚠️ 2026-09-27 修（主人反馈"智能回复失效、评分窗口只剩图片"）：
  //   原来是 `let failed = false` —— **一次加载失败就永久关闭**，之后 load() 永远直接返回 false，
  //   所有评分静默变成 undefined（只有"无分也记录"的图片条目还留在 value-scores.jsonl 里，
  //   看起来就像"模型坏了、文字消息完全不评分"）。实测 22:49:33 之后一条有分数的记录都没有。
  //   现在改成 `failedAt`（时间戳）：退避期结束后**允许重新尝试**，并提供 reset() 供面板"重新检测"强制重载。
  let failedAt = 0;              // 0 = 从未失败
  let failureReason = '';
  let loading: Promise<boolean> | undefined;
  let gen = 0;                   // 代次：防 reset() 后旧在途 load() 的成功/失败/finally 回写污染新状态
  let dims: number | undefined;
  let loadMs: number | undefined;

  /** 失败后的退避窗口：这段时间内不重复尝试（避免每条消息都触发一次加载风暴） */
  const RETRY_BACKOFF_MS = 60_000;
  const isLexAllowed = (): boolean => lexicalFallbackWanted || opts.lexicalFallback === true;

  async function load(): Promise<boolean> {
    if (extractor) return true;
    if (lexical && isLexAllowed()) return true;   // 程序兜底已生效
    if (lexical) lexical = undefined;             // 开关关掉 → 回到模型优先
    if (failedAt) {
      // 兜底开关打开且模型已经失败过 → 直接走兜底, 不再每 60s 重试模型(安卓上模型必然失败, 白等窗口)
      if (isLexAllowed()) {
        lexical = createLexicalEmbedder({ dims: 512 });
        dims = lexical.dims;
        logger?.info('[im-qqbot] 智能回复: 模型此前已失败 → 直接使用程序兜底(不再重试小模型)');
        return true;
      }
      const waited = Date.now() - failedAt;
      if (waited < RETRY_BACKOFF_MS) return false;      // 退避中
      // 退避结束 → 允许再试一次（清掉失败标记，让下面的加载流程跑起来）
      failedAt = 0;
      failureReason = '';
      logger?.info('[im-qqbot] 智能回复：退避结束，重新尝试加载本地小模型…');
    }
    if (loading) return loading;
    const myGen = gen;
    loading = (async (): Promise<boolean> => {
      const t0 = Date.now();
      try {
        // ★ fresh=true：真加载前必须**现查盘**，不能沿用可能写着"文件缺失"的 30s 缓存
        const assets = checkModelAssets(modelDir, { fresh: true });
        if (!assets.ok) throw new Error(`模型文件缺失(${assets.missing.join(', ')}) —— 请在面板「单会话设置」里下载或指定目录`);
        const mod = (await import('@huggingface/transformers' as string)) as unknown as TransformersLike;
        if (!mod?.pipeline) throw new Error('@huggingface/transformers 不可用');
        mod.env.allowRemoteModels = false;              // 全离线, 不上传任何内容
        mod.env.localModelPath = dirname(modelDir);     // 与 dsh 同款: 指到父目录
        const name = basename(modelDir);
        const loadedExtractor = (await mod.pipeline('feature-extraction', name, { dtype: 'q8' })) as ExtractorFn;
        if (myGen !== gen) return false;                // 在途期间被 reset()，丢弃过期结果
        extractor = loadedExtractor;
        lexical = undefined;
        loadMs = Date.now() - t0;
        logger?.info(`[im-qqbot] 智能回复(本地小模型)就绪: ${name} (${loadMs}ms)`);
        return true;
      } catch (e) {
        if (myGen !== gen) return false;                // 在途期间被 reset()，绝不污染新状态
        failedAt = Date.now();
        failureReason = e instanceof Error ? e.message : String(e);
        logger?.warn(`[im-qqbot] 智能回复不可用(本地小模型 ${modelDir}): ${failureReason}`);
        // 程序兜底(2026-09-30): 小模型不可用(如安卓缺 onnxruntime-node 的 android 原生绑定)时,
        // 改用零依赖的字符 n-gram 向量 —— 价值评分/语义搜索在无模型环境下仍可用(仅字面相似)
        if (isLexAllowed()) {
          lexical = createLexicalEmbedder({ dims: 512 });
          dims = lexical.dims;
          loadMs = Date.now() - t0;
          logger?.info(`[im-qqbot] 智能回复: 本地小模型不可用(${failureReason}) → 已启用程序兜底(字符 n-gram, ${lexical.dims} 维, 仅字面相似; 门槛建议先用「只记录」观察)`);
          return true;
        }
        return false;
      } finally {
        if (myGen === gen) loading = undefined;
      }
    })();
    return loading;
  }

  async function run(texts: string[], isQuery: boolean): Promise<number[][] | undefined> {
    if (opts.enabled === false || texts.length === 0) return undefined;
    if (!(await load())) return undefined;
    const runGen = gen;
    if (!extractor && lexical && isLexAllowed()) {
      try {
        return texts.map((t) => lexical!.embedOne(t));
      } catch (e) {
        logger?.warn(`[im-qqbot] 智能回复(程序兜底)失败: ${e instanceof Error ? e.message : String(e)}`);
        return undefined;
      }
    }
    const fn = extractor;
    if (!fn) return undefined;
    try {
      const input = texts.map((t) => (isQuery ? QUERY_PREFIX + t : t));
      // bge-zh: CLS pooling + 归一化(点积即余弦)
      const out = await fn(input, { pooling: 'cls', normalize: true });
      if (runGen !== gen) return undefined; // 推理期间发生 reset()，丢弃过期结果防跨空间混算
      const arr = out.tolist();
      if (dims === undefined && Array.isArray(arr[0])) dims = arr[0].length;
      return arr;
    } catch (e) {
      if (runGen !== gen) return undefined;
      logger?.warn(`[im-qqbot] 智能回复推理失败: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    }
  }

  /** 强制重置：清掉失败标记与已加载实例，下次用到时重新加载（面板「重新检测」与下载完成后调用） */
  function reset(): void {
    gen += 1;
    assetsCache.delete(modelDir);   // Batch 2.8①：重置时一并作废资产缓存，否则 30s 内仍读旧结论
    failedAt = 0;
    failureReason = '';
    extractor = undefined;
    lexical = undefined;
    loading = undefined;
    dims = undefined;
    loadMs = undefined;
    logger?.info('[im-qqbot] 智能回复：已重置本地小模型状态，下次使用会重新加载');
  }

  // 热路径查询向量短 LRU 缓存（消除单条消息内 scorer / recallLines / four-source 重复 3~5 次 ONNX 推理）
  const QUERY_CACHE_MAX = 64;
  const queryVecCache = new Map<string, number[]>();
  const clearQueryCache = (): void => { queryVecCache.clear(); };
  const resetWithCache = (): void => { clearQueryCache(); reset(); };

  const embedder: LocalEmbedder = {
    modelDir,
    reset: resetWithCache,
    generation: () => gen,
    status(): EmbedderStatus {
      const assets = checkModelAssets(modelDir);
      if (lexical && isLexAllowed()) return { available: true, modelDir, dims, loadMs, mode: 'lexical', reason: '程序兜底(字符 n-gram; 仅字面相似)' };
      if (failedAt) {
        const left = Math.max(0, RETRY_BACKOFF_MS - (Date.now() - failedAt));
        return {
          available: false, modelDir, dims, loadMs,
          reason: failureReason + (left > 0 ? '（' + Math.ceil(left / 1000) + ' 秒后自动重试；也可点「重新检测」立即重载）' : ''),
        };
      }
      if (extractor) return { available: true, modelDir, dims, loadMs, mode: 'model' };
      if (!assets.ok) {
        return { available: false, modelDir, reason: `模型文件缺失(${assets.missing.join(', ')})` };
      }
      return { available: true, modelDir, reason: '待加载(首次使用时加载)' };
    },
    available(): boolean {
      if (opts.enabled === false) return false;
      // ★ 2026-12-06（审计 1.7①）：**程序兜底（词法检索）生效时也算可用**。
      //   load() / run() 里都有这条判断，唯独 available() 漏了 ⇒ 面板和上层看着"不可用"
      //   就直接跳过检索，兜底等于白做（模型没下、但字面匹配明明能顶一阵的场景全废）。
      if (isLexAllowed()) return true;
      if (failedAt && Date.now() - failedAt < RETRY_BACKOFF_MS) return false;
      return extractor !== undefined || checkModelAssets(modelDir).ok;
    },
    currentMode(): 'model' | 'lexical' | 'pending' {
      if (extractor) return 'model';
      if (lexical && isLexAllowed()) return 'lexical';
      return 'pending';
    },
    async embedQuery(text: string): Promise<number[] | undefined> {
      const genBefore = gen;
      const modeBefore = embedder.currentMode();
      if (modeBefore !== 'pending') {
        const ck = `${modeBefore}\0${text}`;
        const hit = queryVecCache.get(ck);
        if (hit) {
          queryVecCache.delete(ck);
          queryVecCache.set(ck, hit);
          return hit;
        }
      }
      const res = await run([text], true);
      if (genBefore !== gen) return undefined;
      const vec = res?.[0];
      const modeAfter = embedder.currentMode();
      if (vec && modeAfter !== 'pending') {
        if (modeBefore === 'lexical' && modeAfter === 'model') queryVecCache.clear();
        const ck = `${modeAfter}\0${text}`;
        queryVecCache.delete(ck);
        queryVecCache.set(ck, vec);
        if (queryVecCache.size > QUERY_CACHE_MAX) {
          const oldest = queryVecCache.keys().next().value;
          if (oldest !== undefined) queryVecCache.delete(oldest);
        }
      }
      return vec;
    },
    embedPassages: (texts) => run(texts, false),
    warmup(): void {
      if (opts.enabled === false) return;
      void load();
    },
  };
  embedders.set(modelDir, embedder);
  return embedder;
}
