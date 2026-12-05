/**
 * 「这次压缩要不要记全局水位」的判据 —— 从 `contextless-trim.ts` 抽出来的纯函数。
 *
 * 为什么单独成一个文件（2026-12-05 · 反重力复审 Q6）：
 * `contextless-trim.ts` 拉着宿主的 session 依赖，纯判据放进它里面就测不动；而这条判据恰恰
 * 最容易被后人"顺手改回去"——改回去之后，全套测试**不会有一盏红灯**。
 *
 * 两套调用方的语义完全不同，不能共用一把尺子：
 *
 *   · `allowRepeat: true` —— **分段压缩**（每回合自动压「上回合结束 → 本回合开始」那一段）：
 *     一次要压多段、而且**倒着压**（后面的段先压 ⇒ `end` 更小）。只要记水位，它就会把
 *     自己后面的段挡住，所以它一直靠 `allowRepeat` 短路检查 —— 那它也就不该参与水位记账。
 *   · 不带 `allowRepeat` —— **AI 主动压缩**（`context_compact` / `context_drop`）：
 *     一次压一段、单调向后，需要水位做幂等。
 *
 * 曾经踩的坑：分段把水位推到"它压到的最远位置"之后，AI 登记的 `context_compact(keep=N)`
 * （不带 allowRepeat）一比对就发现自己的 `end` 比水位靠前 ⇒ 永远判「没有新历史」⇒
 * pending 保留 → 下回合再失败 → **永久卡住**（keep 填大一点就能复现）。
 */
export declare function booksTrimWatermark(opts?: {
    allowRepeat?: boolean;
}): boolean;
//# sourceMappingURL=trim-watermark.d.ts.map