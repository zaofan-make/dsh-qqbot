/**
 * 入站 @bot 长 id 清洗(2026-09-11 主人要求省 token):
 * QQ 群消息里 @bot 时, content 会带 `<@botOpenid>`(32 位 hex 的 bot openid),
 * 原样喂 LLM 每条都耗一截 token(当前消息 + 历史折叠都带)。
 * 策略:
 *  ① 从 mentions 数组(is_you === true)拿 bot 自身 id → 精确替换成短标记 `@bot`;
 *  ② 无 mentions 元数据且 wasMentioned 时, 若 content 里恰好只有 1 个 @ 标记
 *     (群聊 @bot 消息通常只 @ 自己) → 兜底替换成 `@bot`;
 *  ③ 多个 @ 标记且无法区分 → 不动(避免误伤 @ 其他群友, 那些有语义)。
 * 只清入站, 出站 AI 回复里的 <@对方openid>(用于 @ 人)原样保留。
 */

export interface MentionLike {
  id?: string;
  is_you?: boolean;
  is_bot?: boolean;
}

/**
 * 清除 QQ 昵称/入站正文中的 Unicode 双向控制字符与常见不可见零宽字符
 * （U+00AD / U+061C / U+200B–U+200C / U+200E–U+200F / U+202A–U+202E / U+2060 / U+2066–U+206F / U+FEFF）。
 * 保留 U+200D（ZWJ），避免破坏复合 emoji（如 👨‍👩‍👧‍👦）。
 * 思路参考社区维护版 Bemly/dsh-plug（清洁室 TS 实现）。
 */
const BIDI_AND_ZWSP_RE = /[\u00ad\u061c\u200b\u200c\u200e\u200f\u202a-\u202e\u2060\u2066-\u206f\ufeff]/g;

export function cleanInboundText(text: string | undefined | null): string {
  return String(text ?? '').replace(BIDI_AND_ZWSP_RE, '');
}

/**
 * 剥掉**行首连续的 @ 标记**（`<@openid>` / `<@!openid>`），用于斜杠命令识别。
 *
 * ★ 2026-10-31（issue #36 + 群友实测截图）：
 *   群里 @ 机器人后，入站 content 是 `<@botOpenid> /preset` —— **@ 标记在正文最前面**。
 *   而所有 `startsWith('/')` 的判断都发生在剥 @ 之前 ⇒ 命令被当成普通聊天交给 AI。
 *   反过来，`/preset whale-girl @bot` 这种"命令在前、@ 在后"的写法，参数里也会残留
 *   `<@openid>` ⇒ 人格名匹配失败（报"找不到人格「whale-girl @鲸鱼娘（万能ai）」"）。
 *
 * 所以两处都要剥，但**剥的位置不同**：
 *   - 行首：用本函数（`^` 锚定 + 只剥开头的连续 @，绝不误伤正文里的普通 @ 文本）
 *   - 参数内：命令参数解析时单独 strip（见 stripMentions）
 */
export function stripLeadingMentions(text: string | undefined | null): string {
  return cleanInboundText(text).replace(/^(?:\s*<@!?[^>]+>\s*)+/, '').trim();
}

/** 剥掉**任意位置**的 @ 标记（用于命令参数，如人格 id 后面跟的 @） */
export function stripMentions(text: string | undefined | null): string {
  return cleanInboundText(text).replace(/<@!?[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

export function replaceBotMention(
  content: string | undefined | null,
  mentions?: MentionLike[] | null,
  wasMentioned?: boolean,
): string {
  const text = cleanInboundText(content);
  if (!text) return text;

  // ① mentions 精确匹配(is_you → bot 自身 openid)
  const botIds: string[] = [];
  if (Array.isArray(mentions)) {
    for (const m of mentions) {
      if (m?.is_you && m.id) botIds.push(m.id);
    }
  }
  if (botIds.length > 0) {
    let out = text;
    for (const bid of botIds) {
      try {
        out = out.replace(new RegExp(`<@!?${bid}>`, 'g'), '@bot');
      } catch { /* 非法 id 跳过 */ }
    }
    return out;
  }

  // ② 无 is_you:true 元数据 + wasMentioned + 恰好 1 个 @ 标记 → 兜底替换；
  //    但若 mentions 已明确把该被提及 ID 标成 is_you:false（例如只 @ 群友，晚挂点
  //    decide({ mention: 'force' }) 强置 wasMentioned），严禁把群友误替换成 @bot。
  if (wasMentioned) {
    const all = [...text.matchAll(/<@!?([A-Za-z0-9]+)>/g)];
    if (all.length === 1) {
      const onlyId = all[0]![1]!;
      const explicitlyNotYou = Array.isArray(mentions)
        && mentions.some((m) => m && m.is_you === false && (!m.id || m.id === onlyId));
      if (!explicitlyNotYou) {
        return text.replace(/<@!?[A-Za-z0-9]+>/g, '@bot');
      }
    }
  }

  return text;
}

/**
 * 这条消息 @ 的是**别人**（不是她）吗？
 *
 * 2026-09-15 主人修正过一次语义："**不是**没人@她的时候降低评分, 是**有人@别人**的时候降低评分"。
 *   · 没被 @ ≠ 不该回话 —— 那恰恰是她该主动挑话插的常态，扣分会把她变成"等点名才说话"；
 *   · 真正该扣的是"这句 @ 的是别人"：那轮对话的方向是那个人，她基本不该插嘴。
 *
 * 为什么用 QQ 的 mentions 元数据而不是正文里的 `@某某` 字样：
 *   正文里 @ 别人的标记形式不固定，而 mentions 是平台给的权威列表。
 *   ⚠️ 两个平台细节：① 她被 @ 时（GROUP_AT_MESSAGE_CREATE）QQ 的 mentions **不含 bot 自身**，
 *   所以要先看 wasMentioned；② 没被 @ 时（GROUP_MESSAGE_CREATE）mentions = 这条 @ 的全部人。
 */
export function mentionsOthers(mentions: MentionLike[] | null | undefined, wasMentioned: boolean): boolean {
  if (wasMentioned) return false;                          // @ 的就是她 → 走"必回"那条路，不扣
  if (!Array.isArray(mentions) || mentions.length === 0) return false;
  return mentions.some((m) => m && m.is_you !== true);
}

export interface SlashCommandMentionContext {
  /** 消息正文（可能带行首 `<@openid>` / `@名称` 或 Telegram `/cmd@bot` 后缀） */
  content: string | undefined | null;
  /** 是否为群聊（私聊不存在其他机器人，恒视为针对本机） */
  isGroup: boolean;
  /**
   * 明确已知的「本条是否 @ 了本机器人」判定（如 `mentionGate` 后的 `ctx.state.mention.wasMentioned`
   * 或官方 IM 的 `mentionsSelf || addressed`）。
   * 传 `undefined` 时按 `rawEventType` / `mentions.is_you` / 行首 `<@selfHint>` 自动推导。
   */
  wasMentioned?: boolean;
  /** QQ mentions 数组（`wasMentioned` 未显式给出时用于兜底识别 `is_you`） */
  mentions?: readonly MentionLike[] | null;
  /** QQ rawEventType（`wasMentioned` 未显式给出时，`GROUP_AT_MESSAGE_CREATE` 视为已 @ 本机） */
  rawEventType?: string;
  /** 本机标识候选（QQ `appId`、官方 IM `selfId` / `botUsername` / `botLabel` 等） */
  selfHints?: readonly (string | undefined | null)[];
}

/**
 * 提取「面向本机器人（或无 @ 广播）的斜杠命令」文本（标准化为 `/cmd ...`）；
 * 若群聊中命令前带有 @ 其他机器人/群友（如 `<@otherId> /preset`、`@小鲸 /status`），
 * 或带有指向其他机器人的 `/cmd@other_bot` 后缀，则返回 `null`（本机不执行该斜杠指令）。
 *
 * 规则：
 * 1. 私聊（`isGroup = false`）：始终视为面向本机，允许执行；
 * 2. 群聊带行首 @ 标记（`<@openid> /cmd` 或 `@昵称 /cmd`）：
 *    - @ 了本机 → 剥除行首 @，允许执行；
 *    - 未 @ 本机（@ 了其他机器人/群友）→ 返回 `null`，不生效；
 * 3. 群聊无行首 @（裸 `/cmd` 或 `/cmd <@someone>` 参数内带 @）：
 *    - 若命令名带 `@targetBot` 后缀（Telegram 风格 `/cmd@bot_username`），且目标不匹配本机 → 返回 `null`；
 *    - 否则允许执行（所有机器人照常响应无 @ 的斜杠指令）。
 */
export function extractSlashCommandTextForSelf(input: SlashCommandMentionContext): string | null {
  const raw = cleanInboundText(input.content).trim();
  if (!raw) return null;

  const selfSet = new Set<string>();
  if (Array.isArray(input.selfHints)) {
    for (const h of input.selfHints) {
      const norm = String(h ?? '').trim().replace(/^@/, '').toLowerCase();
      if (norm) selfSet.add(norm);
    }
  }

  const leadingAngleMatch = /^(?:<@!?[^>\s]+>\s*)+/.exec(raw);
  const leadingAngleIds = leadingAngleMatch
    ? [...leadingAngleMatch[0].matchAll(/<@!?([^>\s]+)>/g)].map((m) => String(m[1] ?? '').trim().toLowerCase())
    : [];

  const targetedSelf = !input.isGroup
    || (typeof input.wasMentioned === 'boolean'
      ? input.wasMentioned
      : (input.rawEventType === 'GROUP_AT_MESSAGE_CREATE'
        || (Array.isArray(input.mentions) && input.mentions.some((m) => m?.is_you === true))
        || (selfSet.size > 0 && leadingAngleIds.some((id) => selfSet.has(id)))));

  let cmdText = raw;

  if (leadingAngleMatch) {
    // 行首有 `<@openid>` / `<@!openid>`：群聊里仅当 @ 了本机才生效
    if (!targetedSelf) return null;
    cmdText = raw.slice(leadingAngleMatch[0].length).trim();
    if (!cmdText.startsWith('/')) return null;
  } else if (raw.startsWith('@')) {
    // 行首有纯文本 `@名称 /cmd`：单次 O(n) 线性扫描（避免正则字符类重叠导致 ReDoS），
    // 仅允许连续的 `@名称` + 分隔符（空白/逗号/冒号）紧接 `/cmd`，且群聊里仅当明确 @ 了本机才生效。
    let pos = 0;
    const n = raw.length;
    let sawPlainMention = false;
    while (pos < n && raw.charCodeAt(pos) === 64 /* @ */) {
      let i = pos + 1;
      while (i < n) {
        const ch = raw[i]!;
        if (ch === '/' || ch === '@' || ch === ',' || ch === '，' || ch === ':' || ch === '：' || /\s/.test(ch)) break;
        i += 1;
      }
      if (i === pos + 1) return null; // 孤立 `@` 无名称
      // 允许相邻原生提及（如 Satori 拼出的 `@cat_bot@other /status`）直接继续扫描下一个 `@`
      if (i < n && raw.charCodeAt(i) === 64 /* @ */) {
        sawPlainMention = true;
        pos = i;
        continue;
      }
      let j = i;
      while (j < n) {
        const ch = raw[j]!;
        if (ch === ',' || ch === '，' || ch === ':' || ch === '：' || /\s/.test(ch)) j += 1;
        else break;
      }
      if (j === i) return null; // 名称后必须有分隔符（或紧接下一个 @）
      sawPlainMention = true;
      pos = j;
      if (pos < n && raw[pos] === '/') break;
    }
    if (!sawPlainMention || pos >= n || raw[pos] !== '/') return null;
    if (!targetedSelf) return null;
    cmdText = raw.slice(pos).trim();
    if (!cmdText.startsWith('/')) return null;
  } else if (!raw.startsWith('/')) {
    return null;
  }

  // 校验 Telegram 风格 `/cmd@targetBot` 后缀（仅作用于命令名本身，不影响参数中的 @）
  const mTarget = /^\/([^\s@]+)@([^\s]+)(?:\s+([\s\S]*))?$/.exec(cmdText);
  if (mTarget) {
    const cmdName = mTarget[1]!;
    const targetBot = mTarget[2]!.trim().toLowerCase();
    const rest = mTarget[3] ?? '';
    if (input.isGroup && targetBot) {
      if (selfSet.size > 0) {
        if (!selfSet.has(targetBot)) return null;
      } else if (!targetedSelf) {
        return null;
      }
    }
    cmdText = rest ? `/${cmdName} ${rest}` : `/${cmdName}`;
  }

  return cmdText.startsWith('/') ? cmdText : null;
}
