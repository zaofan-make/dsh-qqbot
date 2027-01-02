/**
 * strip-artifacts.ts — 出站清洗：剔掉**上下文渲染痕迹**（issue #72）
 *
 * ## 为什么需要
 *
 * 入站侧为了"时间感知"和"表情可读化"做了两件事，而它们的产物会被模型**照抄**：
 *
 *   · 每回合第一条消息盖行首时间头 `[2026-11-19 周四 09:52]`
 *   · QQ face 表情转写成 `【表情: 微笑】`（官方 API 发不了 face）
 *
 * 模型把这些当成了"群消息的标准格式"，出站时自己披一个 —— 而且**它意识不到**
 * （issue #72 实证：assistant reasoning 里只规划了内容，输出时自动加上
 *  `\n\n[2026-11-19 周四 11:05]\n\n\n\n啊呜`）。
 *
 * ⚠️ 写群守则压不住：`groupPrompt` 每会话只注入一次，而上下文里每条 user 消息
 *    都带时间头（几十个"示范"）+ assistant 自带头的历史持续自我强化，单次提醒打不过 pattern。
 *
 * 所以只能在**出站侧**做结构级 strip —— 这是最后一道可靠的关。
 *
 * ## 判据
 *
 * 时间头**必须含 `HH:MM` 才删**：`[2026-11-19 更新版已发]` 这种正常引用不能误伤。
 */

/** 行首时间头：`[YYYY-MM-DD 周四 HH:MM]` 或 `[HH:MM]`（必须含 HH:MM） */
const TIME_HEAD_RE = /^[ \t]*(?:\[\d{4}-\d{2}-\d{2}[^\]\n]{0,16}?\d{1,2}:\d{2}\]|\[\d{1,2}:\d{2}(?::\d{2})?\])[ \t]*/gm;

/**
 * 独占一行的时间头 —— 连**换行一起**吃掉，否则删完会留一串空行。
 *
 * 模型披的头通常是 `\n\n[时间]\n\n\n\n正文` 这种（issue #72 的实证样本），
 * 只删标记不删换行，正文前面就多出三个空行，看着还是脏。
 */
const TIME_HEAD_WHOLE_LINE_RE = /^[ \t]*(?:\[\d{4}-\d{2}-\d{2}[^\]\n]{0,16}?\d{1,2}:\d{2}\]|\[\d{1,2}:\d{2}(?::\d{2})?\])[ \t]*\r?\n/gm;

/** 表情占位符：`【表情: 微笑】` / `【表情：狂笑】` */
const FACE_PLACEHOLDER_RE = /【表情[:：]\s*[^】]{1,24}】/g;

/**
 * 内部思考/推理泄漏块（无条件剥离，仅匹配成对完整块并保护 Markdown 代码块/行内代码）：
 * - DeepSeek 反引号思考块：`` `think`...`/think` ``（仅在围栏代码块/多反引号代码外生效）
 * - XML 思考块：`<think>...</think>` / `<thinking>...</thinking>`（在围栏代码块与所有行内代码外生效）
 */
const BACKTICK_THINK_RE = /`think`[\s\S]*?`\/think`/gi;
const XML_THINK_BLOCKS: readonly RegExp[] = [
  /<think\b[^>]*>[\s\S]*?<\/think>/gi,
  /<thinking\b[^>]*>[\s\S]*?<\/thinking>/gi,
];

/** 匹配多反引号行内代码（``...``） */
const MULTI_INLINE_CODE_RE = /(`{2,})[\s\S]*?\1/g;
/** 匹配单反引号行内代码（`...`，不跨行） */
const SINGLE_INLINE_CODE_RE = /`[^`\r\n]+`/g;

const OPEN_FENCE_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;

/**
 * CommonMark 规则扫描围栏代码块（支持闭合围栏长度 >= 开启围栏长度、0-3 空格缩进互异，O(N) 零回溯）。
 * 返回掩码后的文本与还原函数，供 strip-artifacts 与 im-bridge 共用。
 */
export function maskMarkdownFencedBlocks(
  input: string,
  placeholderPrefix = '\uE001FNC',
): { text: string; restore: (s: string) => string } {
  const lines = input.match(/[^\r\n]*(?:\r?\n|$)/g);
  if (!lines || lines.length === 0) return { text: input, restore: (s) => s };
  // match 末尾总会多一个空串，移除之
  if (lines[lines.length - 1] === '') lines.pop();

  const out: string[] = [];
  const held: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceBuf: string[] = [];

  for (const rawLine of lines) {
    const lineNoNl = rawLine.replace(/\r?\n$/, '');
    if (!inFence) {
      const m = OPEN_FENCE_RE.exec(lineNoNl);
      if (m) {
        const marker = m[1]!;
        const info = m[2] ?? '';
        // CommonMark: 反引号围栏的 info 字符串不能含反引号
        if (!(marker[0] === '`' && info.includes('`'))) {
          inFence = true;
          fenceChar = marker[0]!;
          fenceLen = marker.length;
          fenceBuf = [rawLine];
          continue;
        }
      }
      out.push(rawLine);
    } else {
      fenceBuf.push(rawLine);
      const cm = CLOSE_FENCE_RE.exec(lineNoNl);
      if (cm && cm[1]![0] === fenceChar && cm[1]!.length >= fenceLen) {
        const idx = held.length;
        held.push(fenceBuf.join(''));
        out.push(`${placeholderPrefix}${idx}\uE002`);
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        fenceBuf = [];
      }
    }
  }
  if (inFence && fenceBuf.length > 0) {
    const idx = held.length;
    held.push(fenceBuf.join(''));
    out.push(`${placeholderPrefix}${idx}\uE002`);
  }

  return {
    text: out.join(''),
    restore: (s: string) => {
      let res = s;
      for (let i = held.length - 1; i >= 0; i -= 1) {
        res = res.replace(`${placeholderPrefix}${i}\uE002`, () => held[i]!);
      }
      return res;
    },
  };
}

/**
 * 检查一段前缀文本末尾是否仍处于未闭合的 CommonMark 围栏代码块内；
 * 若在，返回用于恢复上下文的开启围栏标记（如 ```` ``` ```` 或 `~~~~`），否则返回 null。
 */
export function openMarkdownFenceAtEnd(prefix: string): string | null {
  if (!prefix || (!prefix.includes('```') && !prefix.includes('~~~'))) return null;
  const lines = prefix.split(/\r?\n/);
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  for (const line of lines) {
    if (!inFence) {
      const m = OPEN_FENCE_RE.exec(line);
      if (m) {
        const marker = m[1]!;
        const info = m[2] ?? '';
        if (!(marker[0] === '`' && info.includes('`'))) {
          inFence = true;
          fenceChar = marker[0]!;
          fenceLen = marker.length;
        }
      }
    } else {
      const cm = CLOSE_FENCE_RE.exec(line);
      if (cm && cm[1]![0] === fenceChar && cm[1]!.length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
    }
  }
  return inFence ? fenceChar.repeat(fenceLen) : null;
}

function stripLeakedThinkBlocks(input: string): string {
  if (
    !/`think`/i.test(input)
    && !/<think\b/i.test(input)
    && !/<thinking\b/i.test(input)
  ) {
    return input;
  }

  const held: string[] = [];
  const mask = (m: string): string => {
    const idx = held.length;
    held.push(m);
    return `\uE001THK${idx}\uE002`;
  };

  // 阶段 1：先按 CommonMark 规则保护围栏代码块，再保护多反引号行内代码，再剥离 DeepSeek 裸 `think`...`/think`
  const fenced = maskMarkdownFencedBlocks(input, '\uE001THF');
  let out = fenced.text.replace(MULTI_INLINE_CODE_RE, (m) => mask(m));
  out = out.replace(BACKTICK_THINK_RE, '');

  // 阶段 2：再保护单反引号行内代码（如 ``用 `<think>` 开始，用 `</think>` 结束。``），再剥离 XML 思考块
  if (/<think\b/i.test(out) || /<thinking\b/i.test(out)) {
    out = out.replace(SINGLE_INLINE_CODE_RE, (m) => mask(m));
    for (const re of XML_THINK_BLOCKS) {
      out = out.replace(re, '');
    }
  }

  for (let i = held.length - 1; i >= 0; i -= 1) {
    out = out.replace(`\uE001THK${i}\uE002`, () => held[i]!);
  }
  return fenced.restore(out);
}

export interface StripArtifactsConfig {
  stripTimeHead?: boolean;
  stripFacePlaceholder?: boolean;
}

/**
 * 清洗一段将要发出去的正文。
 *
 * ⚠️ **两个开关默认都关**（2026-11-19 主人定）：默认行为与旧版逐字一致，
 *    用户觉得碍眼时自己去面板勾上。安全类默认收紧、清洗类默认放开 ——
 *    后者改的是用户看得见的内容，不该替所有人做决定。
 *
 * @returns 清洗后的文本。**可能为空串**（整段只剩时间行/占位符）—— 调用方据此决定丢不丢这条。
 */
export function stripOutboundArtifacts(text: string, cfg: StripArtifactsConfig | undefined): string {
  let out = String(text ?? '');
  if (!out) return out;

  // 始终剥离成对泄漏的内部思考标签（保护 Markdown 围栏代码块与行内代码中的正常示例）
  out = stripLeakedThinkBlocks(out);

  if (cfg?.stripTimeHead === true) {
    // 顺序要紧：先吃"独占一行"的（连换行），再去掉"行首但后面还有正文"的。
    // 反过来的话，前一种会先被削成空行，再删标记就没东西可删了。
    out = out.replace(TIME_HEAD_WHOLE_LINE_RE, '');
    out = out.replace(TIME_HEAD_RE, '');
  }
  if (cfg?.stripFacePlaceholder === true) {
    // 占位符被当成整段内容时，连同它前后多余的空格一起收掉
    // 轻8（2026-11-19 审查）：直接删会留双空格（`你好 【表情: 微笑】 呀` → `你好  呀`）。
    //   删的时候把**紧贴占位符**的横向空白一起吃掉，再补一个空格占位 ——
    //   这样句中断开的地方仍然有分隔，又不会留一串空格。
    out = out.replace(FACE_PLACEHOLDER_RE, '\u0000').replace(/[ \t]*\u0000[ \t]*/g, ' ');
    out = out.replace(/\u0000/g, ' ');
  }

  if (out === text) return text;   // 没改动就原样返回，避免无谓的 trim 副作用
  // 只在真的清洗过时才收拾首尾 —— 中间的空行/缩进属于用户内容，不动。
  // 用 trim 而不是只收空行：删掉行首/行尾的占位符后可能留下一个孤零零的空格
  // （`【表情: 微笑】你好` → ` 你好`），那是删除残留，不是用户排版的缩进。
  return out.replace(/^(?:[ \t]*\r?\n)+/, '').trim();
}
