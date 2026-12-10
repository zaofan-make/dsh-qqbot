export type MediaKind = 'image' | 'video' | 'voice' | 'file';
/**
 * 生成 `[MEDIA:kind|<source>]` 时对路径做无损编码（2026-12-06 · CodeRabbit 第七/八轮）：
 *   · 普通路径与单层配对方括号路径（如 `D:\pics\[draft]\a.png`）原样保留，与 MEDIA_RE 直接兼容；
 *   · 含 `|`、未配对/深嵌套方括号、或字面量以 `qqbot-enc:` 开头的来源，
 *     加 `qqbot-enc:` 前缀并编码 `%` `[` `]` `|`，保证不提前结束标记且 `parseOutbound()` 100% 跨平台无损还原；
 *   · 现实相对文件名如 `enc:photo.png` 不受影响。
 */
export declare function encodeMediaMarkerSource(source: string): string;
/** 还原 `encodeMediaMarkerSource` 生成的 `qqbot-enc:` 编码路径；普通路径（含 `enc:photo.png`）原样返回 */
export declare function decodeMediaMarkerSource(raw: string): string;
/** 把带路径的尖括号媒体标记规范化成方括号形式；其余文本原样返回。 */
/**
 * ★★ 4.1（第四版修正）：整串是否**恰好是一个可解析的媒体标记**。
 *
 * 用途：`OutboundBuffer` 的流式媒体过滤状态机在"括号闭合"之后用它**二次校验** ——
 * 只有真能解析成媒体的才收进 `mediaSegments`（走 `sendMedia`），
 * 否则（比如 `<MEDIA:类型|路径>` 这种没有真实路径的格式说明）当普通文本流出去。
 *
 * 这样与静态路径（`sendRichOutbound` → `MEDIA_RE`）**100% 同口径**，不会有正则漂移。
 */
/**
 * ★★ 4.1（第九版修正）：**一次扫完**，把文本里的合法媒体标记提取出来。
 *
 * 为什么需要：`OutboundBuffer` 的流式媒体过滤在"假候选闭合但校验失败"时，
 *   原来只吐掉 7 个字符再重扫 ⇒ 面对 `'<MEDIA:'.repeat(n) + 'x>'` 这种输入是 O(n²)
 *   同步扫描（兔子实测 28KB 要 5600 万次字符扫描）。
 *   改成"整段用同一个 `MEDIA_RE` 扫一遍、能解析的收走、其余当文本" ⇒ 严格 O(N)。
 *
 * 语义与静态路径（`sendRichOutbound` → `MEDIA_RE`）**完全一致**，零正则漂移。
 */
/**
 * ★★ 4.1（第十二版修正）：所有**完整**媒体标记的匹配区间（半开 `[start, end)`）。
 *
 * 用途：`OutboundBuffer` 在放弃外层假候选时要从后往前找"内层未闭合候选的起点"，
 *   但路径里可能**本身就含** `<MEDIA:`（`rich-media` 的 `MEDIA_RE` 允许来源包含它，
 *   例如 `[MEDIA:image|/tmp/<MEDIA:a.png]`）。若不排除这些落在完整标记**内部**的起点，
 *   会把一张合法图片从中间截断、导致 `sendMedia` 不执行。
 *
 * 位置映射说明：`normalizeMediaMarkers` 只把 `<` / `>` 换成 `[` / `]`（等长），
 *   所以区间下标可以直接用于原串。
 */
export declare function mediaMarkerRanges(text: string): Array<{
    start: number;
    end: number;
}>;
export declare function splitMediaMarkers(text: string): {
    markers: string[];
    rest: string;
};
export declare function isExactMediaMarker(text: string): boolean;
export declare function normalizeMediaMarkers(text: string): string;
/** 是否含撤回指令 */
export declare function containsRecall(text: string): boolean;
/** 收集文本里出现的所有撤回指令序号(按出现顺序)。[RECALL]→1。无则返回空数组。 */
export declare function collectRecallIndices(text: string): number[];
export type Segment = {
    type: 'text';
    text: string;
} | {
    type: 'media';
    kind: MediaKind;
    source: string;
};
/** 是否含富媒体指令 */
export declare function containsMedia(text: string): boolean;
/**
 * 把一段 agent 文本拆成 Segment[]：文本段与富媒体段交替。
 * 富媒体标记被剔除；[RECALL] 不在此拆分（由调用方单独处理，避免污染文本段）。
 */
export declare function parseOutbound(text: string): Segment[];
/**
 * 把标记文本清理成"仅剩要展示的纯文本"（去掉富媒体/撤回/引用指令），供降级/预览。
 */
export declare function stripDirectives(text: string): string;
/**
 * 提取引用消息标记：[rf:短消息号]（2026-09-13 主人定）。
 * 命中返回 { index, rest }；rest 为剔除该标记后的剩余文本。无标记返回 undefined。
 * 同一段文本只取第一个标记（一条消息只能引用一条）。
 */
export declare function extractRefTag(text: string): {
    index: string;
    rest: string;
} | undefined;
/**
 * 把 agent 给出的 source 解析为可直接喂给底层 sendImage/sendFile 的来源。
 * 规则：
 *   http(s)://  → 原样(URL)
 *   file://     → 本地绝对路径
 *   Windows 盘符/绝对路径 → 原样
 *   其余(相对) → 相对 cwd 解析为绝对路径
 * 返回 { kind: 'url', url } | { kind: 'localPath', path }，便于底层分发。
 */
export declare function resolveSource(source: string, cwd: string | undefined): {
    kind: 'url';
    url: string;
} | {
    kind: 'localPath';
    path: string;
};
//# sourceMappingURL=rich-media.d.ts.map