/**
 * turn-once.mjs —— **一回合只发一条**（把中间正文块全部抑制，回合结束时一次发出）
 *
 * ## 它解决什么
 *
 * 模型在"正文 → 工具 → 正文"这种多段回合里，会把**入站渲染产物**（`[昵称 #短号]: "…"` 记录行、
 * 宿主注入的时间采样块、`<system-reminder>` 之类）当成"接下来该写的正文"续写出去。
 * 这些泄漏几乎总出现在**中间块**的尾部。
 *
 * 本扩展的做法很粗暴：**中间块一条都不发**，等回合真正结束，把攒下来的内容一次发出去。
 *
 * ⚠️ 注意它**只是延迟并合并，不过滤内容**。如果第一块里已经混进了假对话行
 *   （`[昵称 #短号]: "…"`），把它和第二块拼起来之后，**那行字仍然在正文里**。
 *   本扩展挡掉的是"中间块单独作为一条消息发出去"这个**暴露面**，
 *   不是"内容里的脏东西"—— 要过滤得另定规则，别指望把它当清洗器。
 *
 * ## 前提（重要）
 *
 * 1. **需要插件 ≥ 1.13.39**：这一版才让 `turnEnd` 的 `ctx.rewrite()` 真正生效
 *    （旧版里它返回 `true` 但结果没人消费，属于静默假装成功）。
 * 2. **强烈建议关掉流式**（`streaming: false`）：私聊被动回复 + 流式成功时，
 *    正文走的是 `session.update()`，**根本不进出站扩展链**，本扩展看不到。
 * 3. **passive 出站模式下可能漏一条**：中间块虽然被 `annihilate` 了，但
 *    `noteGenerated` 在发送之前就记了账，`st.count > 5` 时 `maybeResendLastBlock`
 *    会绕过扩展链直接补发最后一块。用 adaptive（默认）或主动模式没有这个问题。
 *
 * ## 代价
 *
 * **没有流式输出了** —— 用户要等整个回合结束才看到回复。这是拿体验换格式稳定，
 * 建议只在"模型容易漏格式"的场景（flash 级模型、长回合）下开启。
 *
 * ## 设置面板
 *
 * 文件**顶层**声明一个 `qqbotSettingsPage` 对象（`title` / `desc` / `schema` 三个字段），面板据此生成表单。
 * 两处都读**全文**（1.13.41 起）：
 *   · 列表发现（哪个扩展显示 ⚙ 按钮、标题是什么）—— 曾经只读前 4KB，声明写在文件后半会不显示；
 *   · 打开设置页（真正解析 schema）—— 一直是全文。
 * ⇒ 声明位置随意（顶层即可），**没有"必须放在前 4KB"这种限制**。
 *
 * ⚠️ **别在注释里照抄声明那一行**（带 `= {` 的那种）。老版本解析器只取**第一个**正则匹配，
 * 会先命中注释里那行，然后求值炸掉 ⇒ 这个扩展的设置页会**凭空消失**（2026-11-30 真踩到）。
 */

// 放在文件哪里都行（面板读全文），这里放前面只是习惯
export const qqbotSettingsPage = {
  title: '一回合只发一条 · 设置',
  desc:
    '开启后，本回合中途产生的正文块都不单独发出，等回合结束时把完整内容一次性发出去。' +
    '把回合内的正文块延迟到末尾合并成一条发出（**只延迟合并，不过滤内容**：' +
    '混进正文的假对话行不会因此被删掉，只是不再单独作为一条消息出现），' +
    '代价是**没有流式输出**，要等回合结束才看到回复。',
  schema: [
    {
      key: 'enabled',
      type: 'bool',
      label: '启用（一回合只发一条）',
      default: false,
      hint: '关着的时候本扩展完全不介入，行为和平时一样。',
    },
    {
      key: 'separator',
      type: 'select',
      label: '块之间怎么拼',
      default: '空一行',
      options: ['原样拼接', '空一行', '分隔线'],
      hint: '原样拼接=直接连起来（模型输出本来就有分段）；空一行=块之间加 \\n\\n；分隔线=加一条 ---。',
    },
    {
      key: 'keepAliveMs',
      type: 'number',
      label: '暂存保留上限（毫秒）',
      default: 180000,
      hint: '回合异常中断没走到 turnEnd 时，超过这个时间自动丢弃，防止串到下一回合。默认 180 秒。',
    },
    {
      key: 'debug',
      type: 'bool',
      label: '打诊断日志',
      default: false,
      hint: '开启后每次拦截/合并都会写一行日志，排查时用。',
    },
  ],
};

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 扩展文件名（不含扩展名）——与面板侧 extConfigPathOf 的规则一致 */
const EXT_ID = 'turn-once';

/** 内存暂存：turnId → { parts: string[], at: number } */
const pending = new Map();

/** passive 提示只打一次（每进程） */
let warnedPassive = false;

/** 读自己的设置（值落在 {dataRoot}/.qqbot-extensions/.state/ext-config/turn-once.json） */
function readSettings(ctx) {
  const fallback = {
    enabled: false,
    separator: '空一行',
    keepAliveMs: 180000,
    debug: false,
  };
  try {
    const root = String(ctx?.dataRoot ?? '');
    if (!root) return fallback;
    const p = join(root, '.qqbot-extensions', '.state', 'ext-config', `${EXT_ID}.json`);
    if (!existsSync(p)) return fallback;
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    if (!raw || typeof raw !== 'object') return fallback;
    return {
      enabled: raw.enabled === true,
      separator: typeof raw.separator === 'string' ? raw.separator : fallback.separator,
      keepAliveMs: Number.isFinite(Number(raw.keepAliveMs)) ? Math.max(5000, Number(raw.keepAliveMs)) : fallback.keepAliveMs,
      debug: raw.debug === true,
    };
  } catch {
    return fallback;
  }
}

/**
 * 归组键 —— **必须做到「多实例 / 多会话」都不串**。
 *
 * 用它：`ctx.turnId`（插件 1.13.39 起普通块也会给），值就是 `sessionKey`，
 * 形如 `qqbot:<appId>:<scope>:<peerId>`：
 *   - 含 **appId** ⇒ 同一个群里两个 bot 实例也分得开
 *   - 含 **scope + peerId** ⇒ 同实例的不同群/私聊也分得开
 * 而 `pending` 是**模块级 Map，同一进程里多个实例共用一份**，所以键必须自带实例标识。
 *
 * ⚠️⚠️ **不要再回落到 `ctx.target.targetId`**（这里曾经这么写过，是个串台 bug）：
 *   `targetId` 是群 openid，**不含 appId** ⇒ 同一个群里 A、B 两个实例拿到的 `targetId`
 *   完全一样 ⇒ A 攒的正文会被拼进 B 的回复里。这种错**静默发生、测试全绿、只有真机上
 *   两个实例恰好同群才暴露** —— 典型的"分桶键不唯一"。
 *
 * 拿不到 `turnId` 就返回空串 ⇒ 本扩展**直接放行、不工作**（fail-closed）：
 * 少一个功能，总比把别人的话拼到你脸上好。
 */
function keyOf(ctx) {
  const turnId = String(ctx?.turnId ?? '');
  if (!turnId) return '';
  // ★ 2026-11-29：**key 里必须带 dataRoot**。
  //   `pending` 是模块级 Map；同进程里只要扩展文件路径相同，就是**同一个模块实例**
  //   （ESM 按 URL 缓存）⇒ 两个不同 dataRoot 的实例会共用同一份 pending。
  //   turnId（sessionKey）虽然含 appId，但不同 dataRoot 完全可能是**同一套 appId + peerId**
  //   （比如两台号多开、或者测试用不同的临时目录），那样照样会串。
  //   加上 dataRoot 前缀，隔离就是结构性的，不依赖"路径不同"这种巧合。
  const root = String(ctx?.dataRoot ?? '');
  return `${root}::${turnId}`;
}

/** 清掉过期的暂存（回合异常中断没走到 turnEnd 时兜底） */
function sweep(keepAliveMs) {
  if (!Number.isFinite(keepAliveMs) || keepAliveMs <= 0) return;
  const now = Date.now();
  for (const [k, v] of pending) {
    if (now - v.at > keepAliveMs) pending.delete(k);
  }
}

function joinParts(parts, separator) {
  if (separator === '空一行') return parts.join('\n\n');
  if (separator === '分隔线') return parts.join('\n\n---\n\n');
  return parts.join('');
}

export default async function onOutbound(ctx, next) {
  const cfg = readSettings(ctx);
  if (!cfg.enabled) return next();

  // ⚠️ 这段必须放在 enabled 判断**之后**：否则没启用的人（默认就是关的）也会收到警告，
  //   内容还是误导的（"你开的那个功能不支持"——可他根本没开）。

  // ★★ 2026-11-29（子代理复审 🟡-10）：**passive 模式必须主动退让**。
  //   passive 收尾（正文块 > 5 时补发最后一块）是 `sendMarkdown` 直发、**绕过出站扩展链**的，
  //   本扩展拦不住它 ⇒ 会把攒下的最后一块再单独发一遍（用户看到重复，且静默无报错）。
  //   与其让人开了设置却踩坑，不如直接跳过并说清楚。
  if (String(ctx.outboundMode || '') === 'passive') {
    if (!warnedPassive) {
      warnedPassive = true;
      try { ctx.note('[turn-once] 当前是 passive 出站模式，回合末汇总会和 passive 收尾重复发，已跳过。建议改用 adaptive（默认）或 silent。'); } catch { /* note 永不抛 */ }
      try { ctx.logger?.warn?.('[turn-once] passive 模式不支持回合末汇总，已跳过（passive 收尾绕过扩展链，会导致重复发）；建议 outboundMode 改成 adaptive'); } catch { /* logger 可能没有 */ }
    }
    return next();
  }

  sweep(cfg.keepAliveMs);

  const key = keyOf(ctx);
  if (!key) return next(); // 归不了组就别乱来

  const log = (msg) => {
    if (cfg.debug) {
      try { ctx.note(`[turn-once] ${msg}`); } catch { /* note 永不抛，这里再兜一层 */ }
    }
  };

  // ★★ 2026-12-01（CodeRabbit #118）：**收集型扩展的代发退让契约**。
  //   内核在 turnEnd 把扩展 rewrite 出的正文**重新走一遍出站链**发出去（分块/[MEDIA:]/引用都在那条管道里），
  //   那一趟 `ctx.reattach === true`。本扩展属于"缓存 + annihilate"的收集型，
  //   如果不退让，就会把**别人回合末的产物**再收走一次 ⇒ 用户收不到本回合正文。
  //   （光靠内核的 skipExtensions 挡不住：多个收集型扩展里，第一个 annihilate 后链就终止，
  //     第二个压根没跑过、也就没进过 rewrittenBy，重发那趟它才是第一次见到正文。）
  if (ctx.reattach) {
    log('reattach 代发，收集型放行');
    return next();
  }
  // ── 回合结束：把攒的拼起来，交给内核按正常正文管道发出 ──
  if (ctx.phase === 'turnEnd') {
    const rec = pending.get(key);
    if (!rec || rec.parts.length === 0) {
      log(`turnEnd 时没有暂存内容（key=${key}）`);
      return next(); // 没攒到东西 ⇒ 保持内核原行为
    }
    const full = joinParts(rec.parts, cfg.separator).trim();
    if (!full) {
      pending.delete(key);
      return next();
    }
    // ★ 这一步依赖插件 1.13.39+：内核会消费 turnEnd 的返回值，走 sendRichOutbound
    //   （分块 / [MEDIA:] / 引用短号 / passive 配额都在那条管道里）。
    ctx.rewrite(full);
    log(`turnEnd 合并 ${rec.parts.length} 块 → ${full.length} 字`);

    // ★★ 2026-11-29（子代理审查 🔴-2）：**先别删缓存，等 next() 跑完再决**。
    //   下游扩展可能在这条上调 annihilate（典型：`anti-similar-style` 那种「太像上一条就撤掉」的查重）。
    //   要是我们提前把缓存删了，内容就**两头落空**：中间块被我们自己 annihilate 过、
    //   合并后的这条又被下游杀掉 ⇒ **整回合一个字都不出**，而且旧版这里不报错、不告警。
    await next();
    if (ctx.killed) {
      // ★★ 2026-11-29（子代理复审 🔴-A）：**下游明确否决 ⇒ 直接丢弃，不要放回去**。
      //   上一版是 `pending.set(key, rec)` 放回 —— 实测更糟：`parts` 只增不减、
      //   而每回合新块都会刷新 `rec.at` ⇒ `keepAliveMs` 永远不到期。下游连续 kill 3 回合后，
      //   第 4 回合用户会收到 `第1回合\n\n第2回合\n\n第3回合\n\n第4回合` —— 
      //   把"一次静默丢失"换成了"跨回合错乱 + 无界增长"，还把下游**明确否决过的内容**偷偷补发。
      //   语义上就该这样：下游说别发，那就别发。内核那边已经 warn 留痕了。
      pending.delete(key);
      log(`合并后的正文被下游扩展消灭，已丢弃 ${rec.parts.length} 块暂存`);
    } else {
      pending.delete(key);
    }
    return;
}

  // ── 普通块：攒起来，不发 ──
  // 只处理正文；工具结果、回合报错、媒体都不要拦（它们不是"模型续写的废话"，
  // 拦了会让用户看不到报错/工具输出）。
  if (ctx.source !== 'assistant/message') return next();
  if (ctx.kind && ctx.kind !== 'text' && ctx.kind !== 'markdown') return next();

  const text = String(ctx.text ?? '');
  if (!text.trim()) return next(); // 空块直接放行（内核本来也会跳）

  // ★★ 2026-11-29（主人实测指出）：**含媒体标记的块也要拦**。
  //
  //   之前这里有一条 "if (/\[MEDIA:|\[图片:|!\[/.test(text)) return next();" —— 为了防
  //   "web 静默回合里图被吞"，代价是**含图的那块会独立发出去**，把合并效果打断（主人实测：
  //   "如果你正文有发表情包标签的话，好像会回退成分条发送"）。
  //
  //   其实不必：`sendRichOutbound` 本来就认 `[MEDIA:image|…]`，合并后的完整正文照样能解析，
  //   图会在**正确的位置**发出去。而"web 静默时别吞图"这件事，内核已经用媒体豁免兜住了
  //   （`(!webSilent || _commitHasMedia)`）—— 扩展这边不该再为它牺牲合并。

  const rec = pending.get(key) ?? { parts: [], at: Date.now() };
  rec.parts.push(text);
  rec.at = Date.now();
  pending.set(key, rec);

  ctx.annihilate('turn-once: 等回合结束一起发');
  log(`暂存第 ${rec.parts.length} 块（key=${key}, ${text.length} 字）`);
  return next();
}
