/**
 * 图片聚合（issue #40）—— 把"这段时间里收到的几张图"拼成**一张长图**，
 * 随**那条真正唤醒 AI 的消息**一起送进上下文（不是各发各的）。
 *
 * 主人定的规矩（2026-11-06）：
 *  1. 设置里能开关、能设聚合数量（默认 4，最多 8）。
 *  2. 环形缓冲按**到达顺序**：最新的排最下面，最旧的排最上面。
 *  3. **已经聚合过的图片不再聚合**（`sent` 标记）—— 否则同一张图会反复烧 token。
 *  4. 只有当前模型**声明了 image 输入**才走这条；纯文本模型直接跳过（省 token 也免得报错）。
 *  5. 拼接是**异步**的，失败就当没有聚合，绝不阻断入站主链。
 *
 * 设计取舍（主人问过"多图快会不会太耗 token"→ 选长图）：
 *   长图 = 一块 ImageBlock，比 N 块省得多；发送者名字**不画在图上**（省得接中文字体），
 *   改为随图附一句文字说明，模型照样知道每格是谁发的。
 */
import { existsSync, readFileSync, writeFileSync, openSync, readSync, closeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';

/**
 * ⚠️ jimp 必须**动态加载**：它是个大依赖（@jimp/* 一长串），
 *   部署环境里万一没装上，静态 import 会让整个插件在加载期就崩 —— 那是拿主功能换副功能。
 *   动态 import 的好处：没装 = 聚合静默不可用，QQ 机器人照常跑。
 */
type JimpImage = {
  bitmap: { width: number; height: number };
  resize(o: { w: number; h?: number }): unknown;
};
type JimpCtor = {
  new (o: { width: number; height: number; color: number }): JimpImage & {
    composite(img: JimpImage, x: number, y: number): unknown;
    getBuffer(mime: 'image/jpeg', o?: { quality?: number }): Promise<Buffer>;
  };
  read(path: string | Buffer): Promise<JimpImage>;
};

let jimpMod: { Jimp: JimpCtor } | undefined;
async function loadJimp(): Promise<{ Jimp: JimpCtor } | undefined> {
  if (jimpMod) return jimpMod;
  try {
    jimpMod = (await import('jimp')) as unknown as { Jimp: JimpCtor };
    return jimpMod;
  } catch {
    return undefined;
  }
}

/** 环形缓冲里的一张图 */
export interface AggImage {
  /** 本地绝对路径（图库里那张） */
  path: string;
  /** 发送者显示名 */
  sender: string;
  /** 到达时间戳（毫秒） */
  at: number;
  /** 是否已经被聚合进过某张长图（true = 不再重复聚合） */
  sent: boolean;
  /** 是否正被某次在途组包占用（防止并发静默/定时唤醒重复取走同一张图） */
  claimed?: boolean;
}

/** 单格宽度（px）：够看清梗，又不至于把长图撑爆 */
const TILE_W = 400;
/** 长图总高上限（px）：超了就从**最旧**的开始丢 */
const TOTAL_H = 2400;
/** 会话 → 环形缓冲 */
const buffers = new Map<string, AggImage[]>();
/**
 * 会话 → 已经聚合过的图片路径（有上限，只留最近的几十条）。
 *
 * ⚠️ 为什么光靠缓冲里的 `sent` 不够：缓冲满了会把最旧的挤出去，可那张图还在"历史"里 ——
 *   下次从历史里补录时就会被当成新图再拼一遍。主人明确定过"已聚合过的不重复聚合"，
 *   所以这里额外记一份"拼过就别再来"的名单。
 */
const sentPaths = new Map<string, string[]>();
const SENT_KEEP = 64;

/** 每个数据根一份「我们做的附件 id」台账（多实例互不覆盖；同一宿主进程里模块只加载一次） */
interface AttachRegistry { file: string; ids: Set<string> }
const registries = new Map<string, AttachRegistry>();
let defaultRegistry: AttachRegistry = { file: '', ids: new Set<string>() };
const OUR_ATTACH_KEEP = 2000;

/** 取某个数据根的台账；没给数据根就用最后 init 的那份（单实例场景） */
function registryOf(dataRoot?: string): AttachRegistry {
  const key = String(dataRoot ?? '');
  if (!key) return defaultRegistry;
  const got = registries.get(key);
  if (got) return got;
  return defaultRegistry;
}

/** 装配期调用：把我们产出的附件 id 台账绑到数据根上（跨重启也认得） */
export function initAggregateRegistry(dataRoot: string): void {
  try {
    if (!dataRoot) return;
    const reg: AttachRegistry = { file: join(dataRoot, '.qqbot', 'aggregate-ids.json'), ids: new Set<string>() };
    registries.set(String(dataRoot), reg);
    defaultRegistry = reg;
    if (!existsSync(reg.file)) return;
    const arr = JSON.parse(readFileSync(reg.file, 'utf8'));
    if (Array.isArray(arr)) for (const id of arr) if (typeof id === 'string' && id) reg.ids.add(id);
  } catch { /* 台账坏了就当空 */ }
}

/** 登记一个「我们做的」图片附件（写回该实例自己的数据根） */
export function noteOurAttachment(id: string, dataRoot?: string): void {
  try {
    const v = String(id ?? '');
    if (!v) return;
    const reg = registryOf(dataRoot);
    reg.ids.add(v);
    if (reg.ids.size > OUR_ATTACH_KEEP) {
      const drop = reg.ids.size - OUR_ATTACH_KEEP;
      let n = 0;
      for (const k of reg.ids) { if (n >= drop) break; reg.ids.delete(k); n += 1; }
    }
    if (reg.file) {
      try { writeFileSync(reg.file, JSON.stringify([...reg.ids]), 'utf8'); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

/**
 * 这个附件是不是「我们自己拼/发」的图。
 * 给了 dataRoot 只看那个实例；没给就看全部实例（附件 id 是内容寻址的，跨实例同名必是同一张图）。
 */
export function isOurAttachment(id: unknown, dataRoot?: string): boolean {
  const v = String(id ?? '');
  if (!v) return false;
  const key = String(dataRoot ?? '');
  if (key) {
    const reg = registries.get(key) ?? defaultRegistry;
    return reg.ids.has(v);
  }
  if (defaultRegistry.ids.has(v)) return true;
  for (const reg of registries.values()) if (reg.ids.has(v)) return true;
  return false;
}

/** 生成按数据根隔离的图片聚合缓冲键，防止多实例共用同一 groupId 串图 */
export function aggKeyOf(dataRoot: string | undefined, scope: string, peerId: string): string {
  const dr = String(dataRoot ?? '').trim();
  return dr ? `${resolve(dr)}::${scope}:${peerId}` : `${scope}:${peerId}`;
}

/** 宿主注入：判断当前 agent 走的模型是否支持 image 输入 */
type ImageProbe = (agent: unknown) => Promise<boolean | undefined>;
/** 宿主注入：把合成图存成附件（可传调用方 dataRoot 以隔离台账归属） */
type ImageSaver = (
  data: Uint8Array,
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif',
  dataRoot?: string,
) => Promise<{ attachment: unknown; width?: number; height?: number } | undefined>;

let probeImageInput: ImageProbe | undefined;
let saveImage: ImageSaver | undefined;
const hooksByDataRoot = new Map<string, { probeImageInput?: ImageProbe; saveImage?: ImageSaver }>();

/** bootstrap / runner 装配期注入（传 dataRoot 时按实例隔离，互不覆盖） */
export function setImageAggregateHooks(
  hooks: { probeImageInput?: ImageProbe; saveImage?: ImageSaver },
  dataRoot?: string,
): void {
  if (dataRoot && String(dataRoot).trim()) {
    const key = resolve(dataRoot);
    const prev = hooksByDataRoot.get(key) ?? {};
    hooksByDataRoot.set(key, {
      probeImageInput: hooks.probeImageInput ?? prev.probeImageInput,
      saveImage: hooks.saveImage ?? prev.saveImage,
    });
    if (!probeImageInput && hooks.probeImageInput) probeImageInput = hooks.probeImageInput;
    if (!saveImage && hooks.saveImage) saveImage = hooks.saveImage;
    return;
  }
  if (hooks.probeImageInput) probeImageInput = hooks.probeImageInput;
  if (hooks.saveImage) saveImage = hooks.saveImage;
}

/** 实例卸载时回收本实例的图片聚合钩子（同时清理已销毁实例占用的模块级默认槽位） */
export function clearImageAggregateHooks(dataRoot: string): void {
  if (!dataRoot) return;
  const key = resolve(dataRoot);
  const removed = hooksByDataRoot.get(key);
  hooksByDataRoot.delete(key);
  if (removed) {
    if (removed.probeImageInput && probeImageInput === removed.probeImageInput) {
      let nextProbe: ImageProbe | undefined;
      for (const h of hooksByDataRoot.values()) {
        if (h.probeImageInput) { nextProbe = h.probeImageInput; break; }
      }
      probeImageInput = nextProbe;
    }
    if (removed.saveImage && saveImage === removed.saveImage) {
      let nextSave: ImageSaver | undefined;
      for (const h of hooksByDataRoot.values()) {
        if (h.saveImage) { nextSave = h.saveImage; break; }
      }
      saveImage = nextSave;
    }
  }
}

function resolveHooks(dataRoot?: string): { probe?: ImageProbe; save?: ImageSaver } {
  const dr = String(dataRoot ?? '').trim();
  if (dr) {
    const scoped = hooksByDataRoot.get(resolve(dr));
    if (scoped) {
      return {
        probe: scoped.probeImageInput ?? probeImageInput,
        save: scoped.saveImage ?? saveImage,
      };
    }
  }
  return { probe: probeImageInput, save: saveImage };
}

/** 仅单测用：还原全局与实例级宿主钩子，避免用例间串味 */
export function resetImageAggregateHooksForTest(): void {
  probeImageInput = undefined;
  saveImage = undefined;
  hooksByDataRoot.clear();
}

/** 取某会话的缓冲（没有就建） */
function bufferOf(key: string): AggImage[] {
  let arr = buffers.get(key);
  if (!arr) {
    arr = [];
    buffers.set(key, arr);
  }
  return arr;
}

/**
 * 把一条消息里的图片塞进环形缓冲。
 *
 * @param key 会话键（`group:<gid>` / `c2c:<openid>`）
 * @param path 本地图片路径
 * @param sender 发送者显示名
 * @param max 环形缓冲上限（1~8）
 * @returns 缓冲后的条数（0 = 没进去，比如路径不存在/重复）
 */
export function pushAggImage(key: string, path: string, sender: string, max: number): number {
  if (!path || !existsSync(path)) return 0;
  if (sentPaths.get(key)?.includes(path)) return bufferOf(key).length; // 拼过的别再进来
  const cap = Math.max(1, Math.min(8, Math.floor(max) || 4));
  const arr = bufferOf(key);
  // 同一张图（同路径）只留一份——重新发一次同图没意义，还会让长图里出现重复格
  if (arr.some((i) => i.path === path)) return arr.length;
  arr.push({ path, sender: sender || '某人', at: Date.now(), sent: false });
  // 超上限：丢**最旧**的（数组头）
  while (arr.length > cap) arr.shift();
  return arr.length;
}

/** 看某个会话还欠着哪些没聚合且未被在途占用的图（按到达顺序，旧 → 新） */
export function pendingAggImages(key: string): AggImage[] {
  return bufferOf(key).filter((i) => !i.sent && !i.claimed);
}

/** 把这几张标成"已聚合"，之后不再重复进长图 */
export function markAggSent(items: AggImage[]): void {
  for (const i of items) {
    i.sent = true;
    i.claimed = false;
  }
}

/** 记住这些路径已经拼过（缓冲被挤出去以后也照样不让它们回来） */
export function rememberAggSentPaths(key: string, paths: string[]): void {
  if (paths.length === 0) return;
  const list = sentPaths.get(key) ?? [];
  for (const p of paths) if (!list.includes(p)) list.push(p);
  while (list.length > SENT_KEEP) list.shift();
  sentPaths.set(key, list);
}

/** 清空某会话的缓冲（重启/清屏用；正常流程不调） */
export function clearAggImages(key: string): void {
  buffers.delete(key);
}

/**
 * 把若干张图**垂直拼成一张长图**（旧在上、新在下）。
 *
 * @param items 已按到达顺序排好的图片（旧 → 新）
 * @returns JPEG 字节 + 尺寸；全部读失败时返回 undefined
 */
export async function stitchAggImages(items: AggImage[]): Promise<{ data: Uint8Array; width: number; height: number; used: AggImage[] } | undefined> {
  if (items.length === 0) return undefined;
  const jimp = await loadJimp();
  if (!jimp) return undefined;
  const { Jimp } = jimp;
  const loaded: Array<{ img: JimpImage; src: AggImage }> = [];
  for (const it of items) {
    try {
      if (!existsSync(it.path)) continue;
      const img = await Jimp.read(it.path);
      // 统一成 TILE_W 宽（等比），保证每格左右对齐
      const w = img.bitmap.width;
      const h = img.bitmap.height;
      if (w <= 0 || h <= 0) continue;
      if (w !== TILE_W) img.resize({ w: TILE_W, h: Math.max(1, Math.round((h * TILE_W) / w)) });
      loaded.push({ img, src: it });
    } catch {
      /* 单张读不了就跳过，不影响其它格 */
    }
  }
  if (loaded.length === 0) return undefined;

  // 超高就从**最旧**那头丢（保持"最新的总在"）
  let used = loaded;
  let total = used.reduce((s, x) => s + x.img.bitmap.height, 0);
  while (total > TOTAL_H && used.length > 1) {
    total -= used[0]!.img.bitmap.height;
    used = used.slice(1);
  }
  // 只剩一张还超高 → 等比压到上限
  if (total > TOTAL_H) {
    const only = used[0]!;
    const scale = TOTAL_H / total;
    only.img.resize({ w: Math.max(1, Math.round(only.img.bitmap.width * scale)), h: Math.max(1, Math.round(only.img.bitmap.height * scale)) });
    total = only.img.bitmap.height;
  }

  const canvas = new Jimp({ width: TILE_W, height: total, color: 0xffffffff });
  let y = 0;
  for (const { img } of used) {
    canvas.composite(img, 0, y);
    y += img.bitmap.height;
  }
  const buf = await canvas.getBuffer('image/jpeg', { quality: 82 });
  return { data: new Uint8Array(buf), width: TILE_W, height: total, used: used.map((u) => u.src) };
}

/** 拼一句说明：哪几格是谁发的 */
function senderLegend(items: AggImage[]): string {
  const parts = items.map((it, idx) => `第${idx + 1}格 ${it.sender}`);
  return `[图片聚合] 这 ${items.length} 张图按时间从旧到新竖向拼在一起（最上面最旧）：${parts.join('；')}。`;
}

/**
 * 真正干活的那一步：**当前模型支持读图**时，把没聚合过的图拼成一张长图，
 * 返回要追加进消息的 content blocks（一条文字说明 + 一块 ImageBlock）。
 *
 * 任何一环不满足（没图 / 非多模态 / 只有 1 张 / 拼接失败 / 存档失败）都返回 undefined，
 * 调用方原样发原消息即可 —— 本功能**永远不该**让消息发不出去。
 *
 * @param key 会话键
 * @param agent 当前会话 agent（探测模型能力用）
 * @param logger 日志
 */
/**
 * 将组包与「已发送提交」拆开，并共享在途占用状态（2026-12-18 PR #155 复审）：
 * - 准备开始即同步占用 `claimed = true`，防止并发唤醒/静默在异步存图期间重复选中同一批图片；
 * - 调用方确认消息写入/入队成功后调 `commit()` 提交 `sent = true`；
 * - 若写入失败则调 `release()` 释放占用，使图片可供下一次尝试。
 */
export async function prepareAggregateBlocks(
  key: string,
  agent: unknown,
  logger?: { debug?: (m: string) => void; warn?: (m: string) => void },
  dataRoot?: string,
): Promise<{ blocks: ContentBlock[]; commit: () => void; release: () => void } | undefined> {
  const items = pendingAggImages(key);
  if (items.length === 0) return undefined;
  const { probe, save } = resolveHooks(dataRoot);
  if (!probe || !save) {
    logger?.debug?.('[图片聚合] 宿主钩子没注入（没重启 dsh？），跳过');
    return undefined;
  }

  // 同步占用，避免 await 期间被并发的普通/定时唤醒重复选中同一批图片
  for (const it of items) it.claimed = true;
  const releaseAll = (): void => {
    for (const it of items) {
      if (!it.sent) it.claimed = false;
    }
  };

  let capable: boolean | undefined;
  try {
    capable = await probe(agent);
  } catch (e) {
    releaseAll();
    logger?.debug?.(`[图片聚合] 模型能力探测失败，跳过: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
  if (capable !== true) {
    releaseAll();
    logger?.debug?.('[图片聚合] 当前模型不声明 image 输入，跳过（纯文本模型不做聚合）');
    return undefined;
  }

  // ── 只有 1 张：直接原图入库，不拼（BMP 先转码 JPEG，避免带错误 image/jpeg MIME 发送原始 BMP 字节） ──
  if (items.length === 1) {
    const one = items[0]!;
    try {
      const rawBuf = readFileSync(one.path);
      if (rawBuf.length === 0) {
        releaseAll();
        return undefined;
      }
      const isBmp = (rawBuf.length >= 2 && rawBuf[0] === 0x42 && rawBuf[1] === 0x4d)
        || one.path.toLowerCase().endsWith('.bmp');
      let outData: Uint8Array;
      let mt: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
      if (isBmp) {
        const mod = await loadJimp();
        if (!mod?.Jimp) {
          releaseAll();
          logger?.debug?.('[图片聚合] 单张 BMP 需要 jimp 转码但 jimp 不可用，跳过');
          return undefined;
        }
        const img = await mod.Jimp.read(rawBuf) as unknown as {
          getBuffer?: (mime: 'image/jpeg', o?: { quality?: number }) => Promise<Buffer>;
        };
        if (typeof img.getBuffer !== 'function') {
          releaseAll();
          return undefined;
        }
        const jpgBuf = await img.getBuffer('image/jpeg', { quality: 85 });
        outData = new Uint8Array(jpgBuf);
        mt = 'image/jpeg';
      } else {
        outData = new Uint8Array(rawBuf);
        mt = mediaTypeOf(one.path);
      }
      const saved = await save(outData, mt, dataRoot);
      if (!saved || !saved.attachment) {
        releaseAll();
        return undefined;
      }
      logger?.debug?.(`[图片聚合] 单张直接注入: ${one.path}`);
      let settled = false;
      return {
        blocks: [
          { type: 'image', attachment: saved.attachment as never },
          { type: 'text', text: `（↑ ${one.sender} 发的图）` },
        ],
        commit: () => {
          if (settled) return;
          settled = true;
          markAggSent([one]);
          rememberAggSentPaths(key, [one.path]);
        },
        release: () => {
          if (settled) return;
          settled = true;
          releaseAll();
        },
      };
    } catch (e) {
      releaseAll();
      logger?.warn?.(`[图片聚合] 单张注入失败: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    }
  }

  let stitched: Awaited<ReturnType<typeof stitchAggImages>>;
  try {
    stitched = await stitchAggImages(items);
  } catch (e) {
    releaseAll();
    logger?.warn?.(`[图片聚合] 拼图异常，跳过: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
  if (!stitched) {
    releaseAll();
    return undefined;
  }

  let saved: { attachment: unknown } | undefined;
  try {
    saved = await save(stitched.data, 'image/jpeg', dataRoot);
  } catch (e) {
    releaseAll();
    logger?.warn?.(`[图片聚合] 存图失败，跳过: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
  if (!saved || !saved.attachment) {
    releaseAll();
    return undefined;
  }

  // 未被拼进长图的项（例如超出总高被裁掉或单张读失败）立即释放占用
  const usedSet = new Set(stitched.used);
  for (const it of items) {
    if (!usedSet.has(it) && !it.sent) it.claimed = false;
  }
  logger?.debug?.(`[图片聚合] 已拼 ${stitched.used.length} 张 → ${stitched.width}x${stitched.height}`);
  let settled = false;
  return {
    blocks: [
      { type: 'image', attachment: saved.attachment as never },
      { type: 'text', text: senderLegend(stitched.used) },
    ],
    commit: () => {
      if (settled) return;
      settled = true;
      markAggSent(stitched.used);
      rememberAggSentPaths(key, stitched.used.map((u) => u.path));
    },
    release: () => {
      if (settled) return;
      settled = true;
      for (const it of stitched.used) {
        if (!it.sent) it.claimed = false;
      }
    },
  };
}

export async function buildAggregateBlocks(
  key: string,
  agent: unknown,
  logger?: { debug?: (m: string) => void; warn?: (m: string) => void },
  dataRoot?: string,
): Promise<ContentBlock[] | undefined> {
  const prep = await prepareAggregateBlocks(key, agent, logger, dataRoot);
  if (!prep) return undefined;
  prep.commit();
  return prep.blocks;
}

/**
 * 媒体类型：**先看真实字节，后缀只做兜底**（2026-11-13，issue #47）。
 *
 * 图库里存在历史坏名文件（jpg 存了 png 之类）。宿主 `dsh-attachment-local` 会按签名校验
 * 我们声明的类型，声明错了就 `IMAGE_TYPE_MISMATCH` 整张图读不出来 —— 只按后缀猜会二次命中。
 */
function mediaTypeOf(path: string): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' {
  try {
    const fd = openSync(path, 'r');
    try {
      const head = Buffer.alloc(12);
      const n = readSync(fd, head, 0, 12, 0);
      if (n >= 12) {
        if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return 'image/png';
        if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
        if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x38) return 'image/gif';
        if (head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46
          && head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50) return 'image/webp';
      }
    } finally {
      closeSync(fd);
    }
  } catch { /* 读不到就走后缀兜底 */ }
  const p = path.toLowerCase();
  if (p.endsWith('.png')) return 'image/png';
  if (p.endsWith('.webp')) return 'image/webp';
  if (p.endsWith('.gif')) return 'image/gif';
  return 'image/jpeg';
}
