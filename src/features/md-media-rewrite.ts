/**
 * md-media-rewrite.ts — 出站自动把「本地图片 markdown」换成 QQ 能渲染的引用（2026-10-21）
 *
 * 主人口径：正文/卡片里直接写 `![说明](D:/path/x.jpg)`，发到 QQ 时自动：
 *   上传（prepare→PUT→complete→list 核实）→ 解析宽高 → 改写 `![文件名 #Wpx #Hpx](url)`
 *   配额满 100 张自动删最早。
 *
 * 兼容各种写法：正/反斜杠、尖括号、路径带空格、file://、尾部标题。
 * 只处理本地路径；http(s)/qqbot-media 原样放过。失败保留原样，绝不吞正文。
 */
import { appendFileSync } from 'node:fs';
import { uploadMarkdownImage, listMarkdownImages, deleteMarkdownImage, type MdMediaTarget } from './md-media.js';
import { encodeMediaMarkerSource } from '../transport/rich-media.js';
import { mdAltSafe } from '../shared/md-alt.js';
import { dshHomePath } from '../shared/utils.js';

function diag(msg: string): void {
  try {
    appendFileSync(dshHomePath('md-media-diag.log'), new Date().toISOString() + ' ' + msg + String.fromCharCode(10));
  } catch { /* ignore */ }
}

let targetFactory: (() => MdMediaTarget | undefined) | undefined;

/** 上一次重写的结果（供扩展/工具做回执；跨模块走 globalThis） */
export interface MediaRewriteResult {
  matched: number;
  converted: number;
  failed: number;
  hint?: string;
  at: number;
}
let lastResult: MediaRewriteResult | undefined;
export function lastMediaRewrite(): MediaRewriteResult | undefined { return lastResult; }
function setLast(r: MediaRewriteResult): void {
  lastResult = r;
  try {
    (globalThis as unknown as Record<symbol, unknown>)[Symbol.for('im-qqbot.md-media.last')] = r;
  } catch { /* ignore */ }
}

export function setMaterialTargetFactory(fn: (() => MdMediaTarget | undefined) | undefined): void {
  targetFactory = fn;
}

/**
 * 共享 markdown 图片正则（生产侧与清理侧同源，字面量写法避免动态 RegExp 警告）：
 *   1. alt 分支首字符严格互斥（`\` / `[` / 其它非 `\` `[` `]`），杜绝反斜杠 ReDoS；
 *   2. `(` 后使用 `\s*` 兼容换行与空白，目标片段首尾排除 `\s` 与外围空白严格零重叠（实测 4096 空格/换行 < 0.1ms）；
 *   3. 路径内部分隔符 `[ \t\u00a0]+` 支持含空格及不间断空格 U+00A0 的文件名，`\([^()"\n]*\)` 支持一层配对圆括号；
 *   4. 可选尾部标题位于尖括号与普通路径两个分支之外，支持 `<D:/a.png> "标题"` 等组合。
 */
const IMG_RE = /!\[((?:\\.|[^\\\[\]]|\[(?:\\.|[^\\\[\]])*\])*)\]\(\s*(?:<([^>\n]+)>|((?:[^()\s"\n<>]|\([^()"\n]*\))+(?:[ \t\u00a0]+(?:[^()\s"\n<>]|\([^()"\n]*\))+)*))(?:[ \t]+"[^"\n]*")?\s*\)/g;
/** 剥离残余 `[MEDIA:image|…]` 标记的正则（与 rich-media.ts 的 MEDIA_RE 对齐，支持单层配对方括号） */
const MEDIA_IMAGE_MARKER_RE = /\[MEDIA:image\|(?:[^\[\]]|\[[^\[\]]*\])*\]/g;
const MAX_IMAGES = 100;

/**
 * 判断 alt 文本本身是否包含本地路径形态（盘符 / UNC / file:// / 常见 POSIX 绝对路径）。
 * 若包含，则纯文本/降级占位不再保留 alt，避免 `![原图：D:/Users/Alice/a.png](https://...)` 借 alt 泄密。
 */
function looksLikeLocalPath(s: string): boolean {
  if (!s) return false;
  return /(?:^|[\s"'(\[:：,，;；（【「『=])(?:[A-Za-z]:[\\/]|\\\\|file:\/\/\/?|\/(?:Users|home|root|tmp|var|etc|opt|srv|mnt|Volumes|private)\/)/i.test(s);
}

function formatImagePlaceholder(alt: string): string {
  const name = String(alt ?? '').replace(/#\s*\d+px/g, '').replace(/\s+/g, ' ').trim();
  if (!name || looksLikeLocalPath(name)) return '[图片]';
  return `[图片：${name}]`;
}

function isLocalImagePath(u: string): boolean {
  if (!u) return false;
  if (/^(https?:|qqbot-media:|data:)/i.test(u)) return false;
  if (/^file:\/\//i.test(u)) return true;
  // 2026-10-26 修：原来只认 `D:/` 正斜杠，Windows 原生的 `D:\` 反斜杠会被判成"远程图"直接跳过，
  //   表现为正文写反斜杠路径时根本不触发上传（diag 日志里就是 no local image）。
  if (/^[A-Za-z]:[\\/]/.test(u)) return true;
  if (u.startsWith('/')) return true;
  return false;
}

function fromFileUrl(u: string): string {
  try {
    const p = decodeURIComponent(u.replace(/^file:\/\/\/?/i, ''));
    return /^\/[A-Za-z]:\//.test(p) ? p.slice(1) : p;
  } catch {
    return u.replace(/^file:\/\/\/?/i, '');
  }
}

/** 扫出文本里所有「本地图 markdown」（顺序与出现顺序一致） */
function localMarkdownImages(text: string): Array<{ raw: string; alt: string; src: string }> {
  if (!text || text.indexOf('![') < 0) return [];
  const out: Array<{ raw: string; alt: string; src: string }> = [];
  IMG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IMG_RE.exec(text)) !== null) {
    const src = String(m[2] ?? m[3] ?? '').trim();
    if (isLocalImagePath(src)) out.push({ raw: m[0], alt: String(m[1] ?? ''), src });
  }
  return out;
}

/**
 * 兜底降级（2026-10-30）：把「本地图 markdown」改写成 `[MEDIA:image|本地路径]`。
 *   素材上传不可用 / 单张上传失败时用 —— 让图走普通发图通道(file_type=1)真发出去，
 *   而不是把 `![说明](D:\...\x.jpg)` 这段语法原样当文本发给群友。
 */
/**
 * 规范化 markdown 图片语法（2026-10-31，主人实测：整段语法被当文本发出）：
 *
 * 模型经常写出**畸形**的图片语法，QQ 的 markdown 卡（msg_type=2）是严格解析的，
 * 畸形就 400 → 回落纯文本 → 群友看到一堆语法。实测样本：
 *
 * ```
 * ![再说我是大肥鱼 #350 #350
 * #1500px
 * #1500px](qqbot-media://image/v1/…)
 * ```
 *
 * 三个问题：alt 里有换行、尺寸注释重复（同一个属性写 4 遍）、`](...)` 主体被折行断开。
 *
 * 这里统一收拾成合法形态：alt 压成单行、尺寸注释去重保留最多两个、src 去空白。
 */
/** 线性剥离图片目标中的折行（CRLF / LF / 单独 CR）及其两侧缩进，同时保留路径内部空格，杜绝长空格段正则回溯 */
function stripLineBreaksAndIndent(raw: string): string {
  const parts = raw.split(/\r\n|\r|\n/);
  if (parts.length === 1) return raw.trim();
  let out = '';
  for (const p of parts) {
    let start = 0;
    let end = p.length;
    while (start < end && (p[start] === ' ' || p[start] === '\t')) start++;
    while (end > start && (p[end - 1] === ' ' || p[end - 1] === '\t')) end--;
    out += p.slice(start, end);
  }
  return out.trim();
}

export function normalizeMarkdownImages(text: string): string {
  const src = String(text ?? '');
  if (src.indexOf('![') < 0) return src;
  // 允许 alt 与 src 里出现换行（先整体匹配跨行的图片语法）
  return src.replace(/!\[([\s\S]*?)\]\(([\s\S]*?)\)/g, (_m, altRaw: string, srcRaw: string) => {
    const altOne = String(altRaw).replace(/\s+/g, ' ').trim();
    const srcOne = stripLineBreaksAndIndent(String(srcRaw));
    if (!srcOne) return _m;
    // 尺寸注释：取**前两个**（宽、高）。
    // ★★ 2026-11-06（主人实测：正文图片在 QQ 里一直不渲染）：
    //   **这里绝不能去重**！`#200px #200px`（正方形图）宽高相同，
    //   旧逻辑 `if (sizes.includes(n)) continue` 会把第二个删掉 ⇒ sizes 长度=1
    //   ⇒ 下面 `sizes.length === 2 ? ... : ''` 拿到空串 ⇒ **尺寸被整个剥掉**
    //   ⇒ QQ 要求 markdown 图片必须带两个尺寸，缺了就不渲染（不报错、不降级，直接看不见）。
    //   正确做法：不管是否相同，取前两个数字即可；多出来的（畸形语法）忽略。
    const sizeHits = altOne.match(/#\s*(\d{1,5})\s*(?:px)?/g) ?? [];
    const sizes: string[] = [];
    for (const h of sizeHits) {
      const n = (h.match(/\d{1,5}/) ?? [''])[0];
      if (!n) continue;
      sizes.push(n);                     // ← 不去重：宽高可以相同
      if (sizes.length === 2) break;
    }
    // alt 去掉所有尺寸注释后再拼回规范的两个
    const altClean = altOne.replace(/#\s*\d{1,5}\s*(?:px)?/g, '').replace(/\s+/g, ' ').trim();
    const sizePart = sizes.length === 2 ? ` #${sizes[0]}px #${sizes[1]}px` : '';
    // ★ 2026-11-13：模型写的 alt 里可能带 `[` `]`（方括号风格），照样会在第一个 `]` 处断掉
    return `![${mdAltSafe(altClean, '图片')}${sizePart}](${srcOne})`;
  });
}

/**
 * 兜底降级（2026-10-30）：把「本地图 markdown」改写成 `[MEDIA:image|本地路径]`。
 *   素材上传不可用 / 单张上传失败时用 —— 让图走普通发图通道(file_type=1)真发出去，
 *   而不是把 `![说明](D:\...\x.jpg)` 这段语法原样当文本发给群友。
 */
export function localMarkdownImagesToMediaMarkers(text: string): string {
  const hits = localMarkdownImages(text);
  if (hits.length === 0) return text;
  let out = text;
  for (const h of hits) {
    const rawPath = /^file:\/\//i.test(h.src) ? fromFileUrl(h.src) : h.src;
    out = out.split(h.raw).join('[MEDIA:image|' + encodeMediaMarkerSource(rawPath) + ']');
  }
  return out;
}

/**
 * 兜底降级（2026-10-31，主人实测截图）：把**任意** markdown 图片语法从要当纯文本发的内容里拿掉。
 *
 * 为什么要它：`localMarkdownImagesToMediaMarkers` 只认**本地路径**，而上传成功的图已经被改写成
 * `qqbot-media://image/v1/...` 远程引用 —— 那种引用**只有 markdown 消息（msg_type=2）能渲染**，
 * 一旦 markdown 通道失败、回落到普通文本，就会把整段
 * `![说明 #350 #1500px](qqbot-media://image/v1/xxx)` 原样发到群里（群友看到一堆语法）。
 *
 * 处理策略（尽量不丢信息）：
 *  - 本地路径的图 → 仍交给 `[MEDIA:image|路径]`（走普通发图通道真发出去）；
 *  - 已经是 `qqbot-media://` / http(s) 的 → 纯文本发不出去，就把整段语法换成 `[图片]`（保留 alt 作说明）。
 */
export function stripMarkdownImagesForPlainText(text: string): string {
  return String(text ?? '')
    // ![alt](src) —— 复用统一无回溯正则（兼容配对圆括号、尖括号与尾部标题）
    .replace(IMG_RE, (_m, alt: string, angledSrc: string | undefined, plainSrc: string | undefined) => {
      const src = String(angledSrc ?? plainSrc ?? '').trim();
      if (/^file:\/\//i.test(src) || /^[A-Za-z]:[\\/]/.test(src) || src.startsWith('\\\\')) {
        const rawPath = /^file:\/\//i.test(src) ? fromFileUrl(src) : src;
        return '[MEDIA:image|' + encodeMediaMarkerSource(rawPath) + ']';
      }
      return formatImagePlaceholder(alt);
    })
    .trim();
}

/**
 * 纯文本出口专用：把图片统一折成**不含路径**的中文占位（2026-12-06 · 审查 M1）。
 *
 * ⚠️ 别拿上面的 `stripMarkdownImagesForPlainText` 代替 —— 它把**本地路径**输出成
 *   `[MEDIA:image|D:\…]`（因为它的下游 `sendRichOutbound` 会解析这个标记）。
 *   而 `bot.sendText` 不解析 ⇒ 群里会收到**带用户名和目录树的绝对路径**。
 *
 * 真实触发链：图片上传失败 → `rewriteLocalMarkdownImages` 留下本地路径
 *   → `hasMarkdownSyntax()` 九条判据一条都不命中 → 落到 `sendText` → 路径原样进群。
 */
export function markdownImagesToPlainPlaceholder(text: string): string {
  return String(text ?? '')
    // 复用统一线性正则：支持转义方括号、一层嵌套方括号、含空格路径、配对圆括号、尖括号与尾部标题；
    // 若 alt 自身含本地路径形态则一并折成 `[图片]`。
    .replace(IMG_RE, (_m, alt: string) => formatImagePlaceholder(alt))
    // `[MEDIA:image|…]` 与 rich-media.ts 的 MEDIA_RE 同口径：支持单层配对方括号，不截断也不吞后续正文与成功图片。
    .replace(MEDIA_IMAGE_MARKER_RE, '[图片]');
}

/**
 * **md 出口**专用：只剥「残余的」`[MEDIA:image|路径]` 标记（2026-12-06 · 审查 M1b）。
 *
 * ⚠️ 这里**不能**用 `markdownImagesToPlainPlaceholder` —— 那会把**上传成功**的
 * `![说明](qqbot-media://…)` 也压成 `[图片：说明]`，本来能显示的图就没了。
 *
 * 为什么 md 通道也需要它：同一段正文里只要还有**别的** markdown 语法（`**加粗**`、列表…），
 * `hasMarkdownSyntax()` 就为真 ⇒ 走 markdown 卡片通道；而图片上传失败时正文里留下的是
 * 裸的 `[MEDIA:image|D:\…]`，卡片会把这一串**当字面量显示**（绝对路径照样进群）。
 * 纯 `[MEDIA:image|…]` 单独一段时反而侥幸——那种没有 markdown 语法，会落到纯文本出口被占位。
 */
export function stripMediaImageMarkers(text: string): string {
  return String(text ?? '')
    // 残余 / 裸的 MEDIA 标记：与 MEDIA_RE 同口径（支持单层配对方括号），不吞同一行后面的正文和成功图片。
    .replace(MEDIA_IMAGE_MARKER_RE, '[图片]')
    // ★ 2026-12-06（CodeRabbit Major）：**上传失败后仍是 markdown 图**的也要折 ——
    //   判据是 src 还是本地路径（`qqbot-media://` = 上传成功、`http(s)` = 外链，都保留）。
    //   同时支持路径含空格、UNC、配对圆括号、尖括号与尾部标题，防止本地路径漏进群。
    .replace(IMG_RE, (_m, alt: string, angledSrc: string | undefined, plainSrc: string | undefined) => {
      const s = String(angledSrc ?? plainSrc ?? '').trim();
      if (/^(qqbot-media:|https?:)/i.test(s)) return _m;      // 成功的图原样保留
      return formatImagePlaceholder(alt);
    });
}

interface RemoteImageLite { image_id?: string; created_at?: number }

async function ensureQuota(target: MdMediaTarget, need: number): Promise<number> {
  let deleted = 0;
  for (let guard = 0; guard < 20; guard++) {
    const r = await listMarkdownImages(target);
    if (!r.ok) return deleted;
    const d = (r.data ?? {}) as { images?: RemoteImageLite[]; total?: number };
    const list = Array.isArray(d.images) ? d.images : [];
    const total = Number(d.total ?? list.length);
    if (total + need <= MAX_IMAGES) return deleted;
    const oldest = list
      .filter((x) => typeof x.image_id === 'string' && x.image_id)
      .sort((a, b) => Number(a.created_at ?? 0) - Number(b.created_at ?? 0))[0];
    if (!oldest || !oldest.image_id) return deleted;
    const del = await deleteMarkdownImage(target, String(oldest.image_id));
    if (!del.ok) return deleted;
    deleted += 1;
  }
  return deleted;
}

/** 取文件名（不含目录），用作 alt —— 实测 alt 用纯文件名时 QQ 才稳定渲染 */
function baseName(p: string): string {
  const parts = p.split(/[\/]/);
  const last = parts.length ? parts[parts.length - 1] : '';
  return (last || 'image').trim() || 'image';
}

/**
 * 扫描文本里的 markdown 图片；本地路径的替换成 QQ 引用。
 * @param explicitTarget 调用方自己的句柄（优先）；不传则用全局 factory
 */
export async function rewriteLocalMarkdownImages(text: string, explicitTarget?: MdMediaTarget): Promise<string> {
  if (!text || text.indexOf('![') < 0) return text;
  const target = explicitTarget ?? targetFactory?.();
  if (!target) {
    // 2026-10-30: 没有素材句柄不再原样放行 —— 降级成 [MEDIA:image|本地路径]，
    //   交给普通发图通道把图真发出去（以前这里 return text，markdown 语法被当纯文本发给群友）
    const hits = localMarkdownImages(text);
    diag('no target（没有可用的素材句柄）→ 降级 [MEDIA:image] x' + hits.length);
    setLast({ matched: hits.length, converted: 0, failed: 0, at: Date.now() });
    return localMarkdownImagesToMediaMarkers(text);
  }

  const matches: Array<{ raw: string; alt: string; src: string }> = [];
  IMG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IMG_RE.exec(text)) !== null) {
    const alt = String(m[1] ?? '');
    const src = String(m[2] ?? m[3] ?? '').trim();
    if (isLocalImagePath(src)) matches.push({ raw: m[0], alt, src });
  }
  if (matches.length === 0) {
    // 文本里本来就是 http(s)/qqbot-media 的图 —— 正常情况，不报错
    diag('no local image（全是远程/引用图，跳过）');
    setLast({ matched: 0, converted: 0, failed: 0, at: Date.now() });
    return text;
  }
  diag('matched ' + matches.length + ' local image(s): ' + matches.map((x) => x.src).join(' | '));

  await ensureQuota(target, matches.length);

  let out = text;
  let converted = 0;
  let failed = 0;
  for (const item of matches) {
    const path = /^file:\/\//i.test(item.src) ? fromFileUrl(item.src) : item.src;
    try {
      const up = await uploadMarkdownImage(target, path);
      if (!up.ok || !up.url) {
        diag('upload fail: ' + path + ' -> ' + String(up.msg || ''));
        failed += 1;
        continue;
      }
      diag('uploaded: ' + path + ' -> ' + String(up.url).slice(0, 60));
      const dim = up.width && up.height ? ' #' + up.width + 'px #' + up.height + 'px' : '';
      // 2026-10-22（主人口径）：源写法就是 ![说明 #宽px #高px](本地路径) ——
      //   转换后**保留原说明**（剥掉里面的 #Wpx #Hpx），再拼上真实解析出的尺寸。
      const srcAlt = String(item.alt || '').replace(/#s*d+s*px/gi, '').trim();
      const alt = srcAlt || baseName(path);
      const imgSrc = String(up.previewUrl || up.url);
      out = out.split(item.raw).join('![' + alt + dim + '](' + imgSrc + ')');
      converted += 1;
    } catch { /* 单张失败不影响其它 */ }
  }
  // 2026-10-30: 有图没传成功也不留 markdown 语法 —— 没转换成 qqbot-media 的本地图降级成
  //   [MEDIA:image|本地路径]，走普通发图通道（已转换的那些是 qqbot-media:// 引用，不会被碰到）
  if (failed > 0) out = localMarkdownImagesToMediaMarkers(out);
  setLast({ matched: matches.length, converted, failed, at: Date.now() });
  return out;
}

// 暴露给扩展工具（send_md 等）做"先重写、再决定发不发"
try {
  (globalThis as unknown as Record<symbol, unknown>)[Symbol.for('im-qqbot.md-media.rewrite')] =
    (text: string, target?: MdMediaTarget) => rewriteLocalMarkdownImages(text, target);
} catch { /* ignore */ }
