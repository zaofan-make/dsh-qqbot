/**
 * strip-protocol-tails.mjs — 出站前清掉模型漏出来的工具协议残尾
 *
 * 适用：@zaofan/dsh-qqbot 的 outbound 扩展。
 * 安装：放到 `{dataRoot}/.qqbot-extensions/outbound/` 下即可（只扫直接子文件，
 * 按文件名升序执行）；改完文件会被热重载扫描到。
 *
 * 来历：issue #122 的建议 2。核心**故意不做**这层清洗（往每个群里静默吞正文的代价太大），
 * 这里给的是"想要就用"的示例 —— 觉得自己的会话撞上过这类残尾，复制过去即可。
 *
 * 背景：QQ 会话里出现过模型把工具调用协议的闭合标签当正文输出，形如：
 *   </｜｜DSML｜｜ parameter> / </｜｜DSML｜｜ invoke> / </｜｜DSML｜｜ calls>
 *   </parameter> / </invoke> / </function_calls>
 *   </result> / </function_results> / </function_calls>
 * 共同特征：只出现在「工具返回之后的第一段正文」，且整段只有闭合标签、
 * 没有开始标签和参数。
 *
 * ⚠️ 竖线数量：DSML 标记两侧各是**两个**连续全角竖线（U+FF5C ×2），
 *    不是常见的单竖线写法。按单竖线写正则会一个都匹配不到。
 *
 * 策略：只剥**结尾**的协议残尾，正文中间的标签一律不动（免得吃掉正常讨论）。
 * 剥完为空 → annihilate（等同本回合没说话）；否则 rewrite。
 *
 * 反例（这些必须原样保留，实测见文件末尾注释）：
 *   · Markdown 表格 `| a | b |`
 *   · 正文中间提到 `</invoke>` 的技术讨论
 *   · 代码块里的标签（结尾是 ``` 而不是标签）
 */

export const name = 'strip-protocol-tails';

const TAIL =
  /(?:[ \t]*\r?\n)*[ \t]*(?:<\/?(?:parameter|invoke|function_calls|function_results|result)\b[^>]*>|<\/?\uFF5C\uFF5CDSML\uFF5C\uFF5C[^>]*>)[ \t]*$/i;

export default async function onOutbound(ctx, next) {
  try {
    // ★ rewrite 只在 send 阶段用。turnEnd 阶段宿主把 rewrite 当成
    //   "扩展要求补发正文"（那是给"回合结束配图/改写"扩展开的口子），
    //   会把 result.text 再发一遍，实测同一段正文变成两条消息。
    //   所以 turnEnd 里什么都不做，只清 send 那一次。
    if (ctx && ctx.phase === 'turnEnd') return next();

    const raw = String((ctx && ctx.text) || '');
    if (!raw) return next();

    let out = raw;
    for (;;) {
      const stripped = out.replace(TAIL, '');
      if (stripped === out) break;
      out = stripped;
    }
    out = out.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();

    if (out === raw) return next();
    if (!out.trim()) {
      ctx.annihilate('protocol-tail-only');
      return;
    }
    ctx.rewrite(out);
  } catch {
    /* 扩展失败绝不能挡正文 */
  }
  return next();
}

/* ── 复查用的实测用例（node 跑一遍，期望值写在右边）──────────────────────
 * 正例（会被剥）：
 *   "你好呀\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>"   → "你好呀"
 *   "看这个 </result>"                                      → "看这个"
 *   "</｜｜DSML｜｜ parameter>"（整条只有标签）              → 空 ⇒ annihilate
 * 反例（必须原样）：
 *   "| a | b |"                    Markdown 表格，结尾是 `|` 不是标签
 *   "正文里提到 </invoke> 这个标签"  标签在中间，TAIL 只认结尾
 *   "```\n</invoke>\n```"          代码块，结尾是 ```
 */
