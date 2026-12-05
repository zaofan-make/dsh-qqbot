import { type MdMediaTarget } from './md-media.js';
/** 上一次重写的结果（供扩展/工具做回执；跨模块走 globalThis） */
export interface MediaRewriteResult {
    matched: number;
    converted: number;
    failed: number;
    hint?: string;
    at: number;
}
export declare function lastMediaRewrite(): MediaRewriteResult | undefined;
export declare function setMaterialTargetFactory(fn: (() => MdMediaTarget | undefined) | undefined): void;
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
export declare function normalizeMarkdownImages(text: string): string;
/**
 * 兜底降级（2026-10-30）：把「本地图 markdown」改写成 `[MEDIA:image|本地路径]`。
 *   素材上传不可用 / 单张上传失败时用 —— 让图走普通发图通道(file_type=1)真发出去，
 *   而不是把 `![说明](D:\...\x.jpg)` 这段语法原样当文本发给群友。
 */
export declare function localMarkdownImagesToMediaMarkers(text: string): string;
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
export declare function stripMarkdownImagesForPlainText(text: string): string;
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
export declare function markdownImagesToPlainPlaceholder(text: string): string;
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
export declare function stripMediaImageMarkers(text: string): string;
/**
 * 扫描文本里的 markdown 图片；本地路径的替换成 QQ 引用。
 * @param explicitTarget 调用方自己的句柄（优先）；不传则用全局 factory
 */
export declare function rewriteLocalMarkdownImages(text: string, explicitTarget?: MdMediaTarget): Promise<string>;
//# sourceMappingURL=md-media-rewrite.d.ts.map