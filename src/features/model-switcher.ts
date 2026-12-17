/**
 * 模型切换卡片(2026-10-30)：`/model`、`/bot-model` 不带参数**或参数不是已存在的模型**时，
 * 发一张带按钮的卡片让主人点选，而不是回一行干巴巴的"用法: /xxx provider/model"。
 *
 * 结构完全照 `features/preset-switcher.ts`（主人要求"参考扩展命令/子会话"那套）：
 *   · 每行 2 个按钮、最多 4 行 = 8 个/页，第 5 行留给翻页导航（QQ 按钮最多 5 行）
 *   · 按钮 data = `mdl:<page>:<idx>`
 *   · interaction（INTERACTION_CREATE type=11）解析后直接调 manager.setModelOverride
 *
 * ⚠️ 为什么要做这个（主人原话）：
 *   「参数不对，指的是没有对应的模型，以前没输入错误参数也能"换模型"，但实际上 api 报错」
 *   —— 以前 `setModelOverride` 不校验模型存不存在，传个瞎写的 model 也回"✅ 已切换"，
 *   直到下一句话真的去调 API 才炸。现在改成：**校验不通过就发卡片**，让用户点真实的模型。
 */
import type { QQBotSender } from '../transport/outbound-buffer.js';
import type { SessionManager } from '../session/session-manager.js';
import type { ModelSwitchMode, ModelSwitchModeUsed } from '../session/types.js';
import type { InteractionAckCode } from '../api/group-admin.js';

/** 按钮回调数据前缀 */
const BTN_PREFIX = 'mdl:';
/**
 * 第二步：思考强度卡片（2026-11-08 主人要求）。
 * 选完模型**不立刻切**，先弹这一屏让主人挑强度；也允许「默认(跳过)」直接切。
 * data 形如 `eff:<idx>` / `eff:skip`
 */
const EFF_PREFIX = 'eff:';
/**
 * 第三步（换会话确认卡片，2026-12-17 主人要求）：
 * 当切换目标与当前活跃会话的服务商或模型不同、会触发换会话分支时，
 * 弹出选择卡片由用户决定「新开子会话（保留上下文） / 全新空会话 / 当前会话原地切换 / 取消」。
 * data 形如 `msw:fork` / `msw:fresh` / `msw:inplace` / `msw:cancel`
 */
const MSW_PREFIX = 'msw:';

/** 切换方式确认卡片选项（含 cancel） */
export type SessionSwitchButtonAction = ModelSwitchMode | 'cancel';

/** 待确认切换方式的模型选型 */
export interface PendingModelSwitch {
  provider: string;
  model: string;
  name: string;
  effort?: string;
  /** 仅用于回执展示用户显式点选但被模型清洗掉时的原始请求档位 */
  requestedEffort?: string;
}
/**
 * 布局照 `/子会话` 的模型选择卡（主人 2026-10-30 指定参考）：
 *   每行 **5 个**，最多 **4 行**选项（=20 个/页），第 5 行留给翻页导航；
 *   按钮上显示**字母**（A/B/C…），列表正文里 `**A**. 模型名` 一一对应。
 *   这样一页能塞下 20 个模型，比原先每行 2 个省一半翻页。
 */
const MAX_ROWS = 4;
const COLS = 5;
const PER_PAGE = MAX_ROWS * COLS;
/** 按钮字母（与正文列表对应） */
const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T'];

type ModelCardImpl = (
  target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0],
  scope: 'group' | 'c2c',
  peerId: string,
  page?: number,
) => Promise<string>;

/** 按 ns 注册（多实例：不能只用模块级单例，否则实例间互相覆盖 —— preset-switcher 踩过） */
const modelCardImpls = new Map<string, ModelCardImpl>();

export function setModelCardImpl(ns: string, impl: ModelCardImpl | undefined): void {
  if (impl) modelCardImpls.set(ns, impl);
  else modelCardImpls.delete(ns);
}

/** 命令层调用：发模型选择卡片 */
export async function sendModelCard(
  ns: string,
  target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0],
  scope: 'group' | 'c2c',
  peerId: string,
  page = 0,
): Promise<string> {
  const impl = modelCardImpls.get(ns);
  if (!impl) {
    if (modelCardImpls.size === 1) return (modelCardImpls.values().next().value as ModelCardImpl)(target, scope, peerId, page);
    return '模型选择卡片未就绪（宿主未接线），可用 /model 手动指定 provider/model';
  }
  return impl(target, scope, peerId, page);
}

/** 解析思考强度卡片的按钮 data：`eff:<idx>` 或 `eff:skip`。 */
export function parseEffortButton(data: string | undefined): { idx: number } | 'skip' | null {
  if (!data || !data.startsWith(EFF_PREFIX)) return null;
  const key = data.slice(EFF_PREFIX.length);
  if (key === 'skip') return 'skip';
  const idx = Number(key);
  return Number.isInteger(idx) && idx >= 0 ? { idx } : null;
}

/** 解析「切换方式」确认卡片的按钮 data：`msw:fork|fresh|inplace|cancel`。 */
export function parseSessionSwitchButton(data: string | undefined): SessionSwitchButtonAction | null {
  if (!data || !data.startsWith(MSW_PREFIX)) return null;
  const key = data.slice(MSW_PREFIX.length);
  if (key === 'fork') return 'fork';
  if (key === 'fresh') return 'fresh';
  if (key === 'inplace') return 'in-place';
  if (key === 'cancel') return 'cancel';
  return null;
}

/** 根据实际执行结果构造诚实、清晰的模型切换回执文案 */
export function formatModelSwitchReceipt(
  pick: { provider: string; model: string; name: string },
  applied: { effort?: string; superseded?: boolean; modeUsed?: ModelSwitchModeUsed },
  opts?: { requestedEffort?: string; noEffortOptions?: boolean; effortStale?: boolean },
): string {
  if (applied.superseded) {
    return '⚠️ 本次模型切换已被更新的操作取代，未生效（请以当前会话模型为准）。';
  }
  if (applied.modeUsed === 'unchanged') {
    return `ℹ️ 当前已经是 ${pick.name}（${pick.provider}）了，没有做任何改动。`;
  }
  let effortLine = '';
  if (applied.effort) {
    effortLine = `思考强度：${applied.effort}`;
  } else if (opts?.requestedEffort) {
    effortLine = `思考强度：（该模型不支持 "${opts.requestedEffort}"，已不设档位）`;
  } else if (opts?.noEffortOptions) {
    effortLine = '思考强度：（该模型没有可选的档位，未设置）';
  } else {
    effortLine = '思考强度：模型默认档';
  }
  const modeLine = (() => {
    switch (applied.modeUsed) {
      case 'fork':
        return '🔀 已新开子会话（保留上下文，旧会话已归档），立即生效。';
      case 'fresh':
        return '🆕 已开启全新空会话（清空上下文，旧会话已归档），立即生效。';
      case 'in-place':
        return '⚡ 已在当前会话原地切换（未新开会话），下轮生效。';
      case 'effort-only':
        return '🧠 已在当前会话原地更新思考强度（未新开会话），下轮生效。';
      case 'deferred':
        return '💾 偏好已保存（当前无活跃会话，下次对话自动生效）。';
      case 'degraded':
        return '⚠️ 宿主未能创建子会话，已降级保存偏好并释放旧句柄（下次对话生效）。';
      default:
        return '立即生效，对话上下文保留。';
    }
  })();
  const extra = opts?.effortStale ? '\n（你点的那个档位已不在列表里了）' : '';
  return `✅ 模型已切换: ${pick.name}（\`${pick.provider}\`）\n${effortLine}\n${modeLine}${extra}`;
}

/** 「发思考强度卡片」的实现登记表（按实例 ns），给命令侧复用 */
type EffortPickerImpl = (
  target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0],
  scope: 'group' | 'c2c',
  peerId: string,
  pick: { provider: string; model: string; name: string },
) => Promise<string>;
const effortPickerImpls = new Map<string, EffortPickerImpl>();

/** bootstrap 装配期调用：把 controller 的强度卡片挂到实例 ns 上 */
export function setEffortPickerImpl(ns: string, impl: EffortPickerImpl | undefined): void {
  if (impl) effortPickerImpls.set(ns, impl);
  else effortPickerImpls.delete(ns);
}

/**
 * 命令侧入口：手动 `/bot-model provider/model` 选定后用这个**接着弹强度卡**，
 * 与卡片点击走同一条两步流程（2026-11-08 主人要求）。
 */
export async function pickEffort(
  ns: string,
  target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0],
  scope: 'group' | 'c2c',
  peerId: string,
  pick: { provider: string; model: string; name: string },
): Promise<string> {
  const impl = effortPickerImpls.get(ns);
  if (!impl) {
    if (effortPickerImpls.size === 1) return (effortPickerImpls.values().next().value as EffortPickerImpl)(target, scope, peerId, pick);
    return '思考强度卡片未就绪（宿主未接线），可用 /bot-model provider/model effort 直接指定';
  }
  return impl(target, scope, peerId, pick);
}

/** 「发切换方式确认卡片（是否换会话）」的实现登记表（按实例 ns），给命令侧带 effort 直切时复用 */
type SessionSwitchPickerImpl = (
  target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0],
  scope: 'group' | 'c2c',
  peerId: string,
  pick: PendingModelSwitch,
) => Promise<string>;
const sessionSwitchPickerImpls = new Map<string, SessionSwitchPickerImpl>();

/** bootstrap 装配期调用：把 controller 的换会话确认卡挂到实例 ns 上 */
export function setSessionSwitchPickerImpl(ns: string, impl: SessionSwitchPickerImpl | undefined): void {
  if (impl) sessionSwitchPickerImpls.set(ns, impl);
  else sessionSwitchPickerImpls.delete(ns);
}

/** 命令侧入口：带显式 effort 且会触发换会话时，先弹切换方式确认卡 */
export async function pickSessionSwitch(
  ns: string,
  target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0],
  scope: 'group' | 'c2c',
  peerId: string,
  pick: PendingModelSwitch,
): Promise<string> {
  const impl = sessionSwitchPickerImpls.get(ns);
  if (!impl) {
    if (sessionSwitchPickerImpls.size === 1) {
      return (sessionSwitchPickerImpls.values().next().value as SessionSwitchPickerImpl)(target, scope, peerId, pick);
    }
    return '';
  }
  return impl(target, scope, peerId, pick);
}

export function parseModelButton(data: string | undefined): { page: number; idx: number } | 'prev' | 'next' | null {
  if (!data || !data.startsWith(BTN_PREFIX)) return null;
  const parts = data.slice(BTN_PREFIX.length).split(':');
  if (parts.length !== 2) return null;
  const page = Number(parts[0]);
  if (!Number.isInteger(page) || page < 0) return null;
  const [, key] = parts;
  if (key === 'prev' || key === 'next') return key;
  const idx = Number(key);
  return Number.isInteger(idx) && idx >= 0 ? { page, idx } : null;
}

function pageOfData(data: string | undefined): number {
  if (!data || !data.startsWith(BTN_PREFIX)) return 0;
  const page = Number(data.slice(BTN_PREFIX.length).split(':')[0]);
  return Number.isInteger(page) && page >= 0 ? page : 0;
}

/** 构造键盘（每行 2 个 + 翻页行） */
function modelKeyboard(
  page: number,
  models: Array<{ provider: string; id: string; name?: string }>,
  current?: { provider: string; model: string },
) {
  const pages = Math.max(1, Math.ceil(models.length / PER_PAGE));
  const safePage = Math.min(page, pages - 1);
  const start = safePage * PER_PAGE;
  const shown = models.slice(start, start + PER_PAGE);

  const btn = (label: string, key: string, style: number) => ({
    id: `${BTN_PREFIX}${safePage}:${key}`,
    render_data: {
      label: String(label).slice(0, 24),
      visited_label: String(label).slice(0, 24),
      style,
    },
    action: {
      type: 1,
      // ⚠️ 2026-10-30：模型切换是管理动作 ⇒ 按钮只对**指定用户**可见可点
      //   （permission.type=2 表示"仅指定用户"；这里仍按群里所有人都能看见渲染，
      //     真正的门控在命令侧 authorized + 下面 handleInteraction 里的白名单校验）
      permission: { type: 2 },
      data: `${BTN_PREFIX}${safePage}:${key}`,
      unsupport_tips: '请直接回复 /model provider/model',
    },
  });

  const rows: Array<{ buttons: unknown[] }> = [];
  for (let i = 0; i < shown.length && rows.length < MAX_ROWS; i += COLS) {
    rows.push({
      buttons: shown.slice(i, i + COLS).map((m, j) => {
        const isCur = !!current && current.provider === m.provider && current.model === m.id;
        // 按钮文字用字母（模型名太长会挤成省略号，正文里有对照表）
        return btn(LETTERS[i + j] ?? String(i + j), String(i + j), isCur ? 1 : 0);
      }),
    });
  }
  const nav: Array<ReturnType<typeof btn>> = [];
  if (safePage > 0) nav.push(btn('◀ 上一页', 'prev', 0));
  if (safePage < pages - 1) nav.push(btn('下一页 ▶', 'next', 0));
  if (nav.length) rows.push({ buttons: nav });
  return { content: { rows } };
}

export class ModelSwitcherController {
  /** 按控制器实例隔离待选状态（多实例零串台） */
  private readonly pendingEffort = new Map<string, { provider: string; model: string; name: string }>();
  private readonly pendingSessionSwitch = new Map<string, PendingModelSwitch>();

  /**
   * 取**全部**服务商的模型，按 provider 分组排序（照 `/子会话` 的做法）。
   *
   * 2026-10-30 主人要求：「其余服务商的也要显示出来啊，包括翻页功能」
   *   —— 以前这里 `filter(m => m.provider === current.provider)`，只能看到当前那一家。
   */
  private async allModels(): Promise<Array<{ provider: string; id: string; name?: string }>> {
    const all = await this.manager.listAvailableModels();
    // 先按 provider 聚在一起（同名模型跨 provider 时，靠分组标题区分）
    return [...all].sort((a, b) => String(a.provider).localeCompare(String(b.provider)));
  }

  constructor(
    private readonly manager: SessionManager,
    private readonly sender: QQBotSender,
    private readonly logger: { info?: (m: string) => void; warn?: (m: string) => void },
    /** 主人白名单（config.groupAdmin.owners）。按钮点击也要校验 —— 卡片可能被转发给别人 */
    private readonly owners: () => string[] = () => [],
  ) {}

  /** 点击者是否有权（白名单为空 ⇒ 放行到"提示去配置"那一步，与命令侧一致） */
  private clickerAllowed(ev: { group_member_openid?: string; user_openid?: string }): { ok: boolean; who: string } {
    const who = String(ev?.group_member_openid ?? ev?.user_openid ?? '').trim();
    const list = this.owners().map((x) => String(x ?? '').trim()).filter(Boolean);
    if (list.length === 0) return { ok: true, who };       // 没配名单：交给命令侧那套提示
    return { ok: !!who && list.includes(who), who };
  }

  /** 发模型选择卡片（某页）。返回给人看的摘要文本。 */
  async sendCard(
    target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0],
    scope: 'group' | 'c2c',
    peerId: string,
    page = 0,
  ): Promise<string> {
    const current = this.manager.getEffectiveModel(scope, peerId);
    const models = await this.allModels();
    if (models.length === 0) return '宿主没提供可用模型列表，请用 /bot-model provider/model 手动指定';

    const pages = Math.max(1, Math.ceil(models.length / PER_PAGE));
    const safePage = Math.min(Math.max(0, page), pages - 1);
    const start = safePage * PER_PAGE;
    const shown = models.slice(start, start + PER_PAGE);

    const curLabel = (() => {
      if (!current) return '宿主默认配置';
      return `${current.provider}/${current.model}`;
    })();

    const lines = [
      '### 🤖 切换模型',
      '',
      `**当前:** ${curLabel}`,
      '',
      // 按 provider 分段显示（同 /子会话）：provider 不进按钮文字，只在正文做小标题
      ...(() => {
        const out: string[] = [];
        let lastGroup = '';
        shown.forEach((m, i) => {
          if (m.provider !== lastGroup) {
            out.push('', `**── ${m.provider} ──**`);
            lastGroup = m.provider;
          }
          const isCur = !!current && current.provider === m.provider && current.model === m.id;
          // 2026-10-30 主人补充：「服务商也要显示出来」—— 每条都带上 provider，
          //   翻页把分组切断时也能一眼看出是哪家（前面还有 ── provider ── 小标题）
          out.push(`**${LETTERS[i] ?? i + 1}**. ${m.name || m.id} · \`${m.provider}\`${isCur ? ' ⭐' : ''}`);
        });
        return out;
      })(),
      '',
      pages > 1 ? `第 ${safePage + 1}/${pages} 页 · 点按钮立即切换（共 ${models.length} 个）` : `点按钮立即切换（共 ${models.length} 个）`,
      '',
      '⚠️ 刚才的参数没匹配到任何已存在的模型，避免切到一个会报错的 id，所以改发这张卡。',
    ];
    try {
      await this.sender.sendMarkdownWithKeyboard(target, lines.join('\n'), modelKeyboard(safePage, models, current));
      return `✅ 已发出模型切换卡片（第 ${safePage + 1}/${pages} 页）`;
    } catch (err) {
      this.logger.warn?.(`[model-switcher] 卡片发送失败: ${err instanceof Error ? err.message : String(err)}`);
      return '⚠️ 卡片发送失败，请直接用 /bot-model provider/model 指定';
    }
  }

  /** 命令侧：外部选定模型后，登记 pending 并发强度卡 */
  async beginEffortPick(
    target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0],
    scope: 'group' | 'c2c',
    peerId: string,
    pick: { provider: string; model: string; name: string },
  ): Promise<string> {
    this.pendingEffort.set(`${scope}:${peerId}`, pick);
    return this.sendEffortCard(target, scope, peerId);
  }

  /**
   * 命令侧 / 卡片侧统一收口：若目标模型会触发换会话分支（活跃会话且服务商或模型改变），
   * 先弹「是否换会话」选择卡片；否则直接应用切换。
   */
  async confirmOrApplySwitch(
    target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0],
    scope: 'group' | 'c2c',
    peerId: string,
    pick: PendingModelSwitch,
    opts?: { sendDirectResult?: boolean; noEffortOptions?: boolean; effortStale?: boolean },
  ): Promise<string> {
    const peerKey = `${scope}:${peerId}`;
    const check = this.manager.willSwitchModelChangeSession?.(scope, peerId, {
      provider: pick.provider,
      model: pick.model,
    });
    if (check?.willChange) {
      this.pendingSessionSwitch.set(peerKey, pick);
      return this.sendSessionSwitchCard(target, scope, peerId, pick, check.crossProvider, check.current);
    }
    this.pendingSessionSwitch.delete(peerKey);
    const applied = await this.manager.setModelOverride(scope, peerId, {
      provider: pick.provider,
      model: pick.model,
      ...(pick.effort ? { effort: pick.effort } : {}),
    });
    const resultMsg = formatModelSwitchReceipt(pick, applied, {
      requestedEffort: pick.requestedEffort,
      noEffortOptions: opts?.noEffortOptions,
      effortStale: opts?.effortStale,
    });
    if (opts?.sendDirectResult) {
      try { await this.sender.sendMarkdown(target, resultMsg); } catch { /* ignore */ }
    }
    return resultMsg;
  }

  /** 发「是否换会话」选择卡片（触发换会话分支时弹出） */
  private async sendSessionSwitchCard(
    target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0],
    scope: 'group' | 'c2c',
    peerId: string,
    pick: PendingModelSwitch,
    crossProvider: boolean,
    current?: { provider: string; model: string; effort?: string },
  ): Promise<string> {
    const mk = (label: string, data: string, style: number) => ({
      id: data,
      group_id: 'model-sw',
      render_data: { label: label.slice(0, 24), visited_label: label.slice(0, 24), style },
      action: { type: 1, permission: { type: 2 }, data, unsupport_tips: '请重新发 /model 操作' },
    });
    const rows = [
      {
        buttons: [
          mk('🔀 新开子会话(保留历史)', `${MSW_PREFIX}fork`, 1),
          mk('⚡ 原地切换(不换会话)', `${MSW_PREFIX}inplace`, 0),
        ],
      },
      {
        buttons: [
          mk('🆕 全新空会话(清历史)', `${MSW_PREFIX}fresh`, 0),
          mk('✖ 取消', `${MSW_PREFIX}cancel`, 0),
        ],
      },
    ];
    const curLabel = current ? `${current.provider}/${current.model}` : '当前会话模型';
    const lines = [
      '### 🔀 是否新开会话切换模型？',
      '',
      `**当前:** \`${curLabel}\``,
      `**目标:** **${pick.name}** · \`${pick.provider}\`${pick.effort ? `（思考强度: \`${pick.effort}\`）` : ''}`,
      ...(crossProvider
        ? ['', `> ⚠️ 跨服务商切换（\`${current?.provider ?? '?'}\` → \`${pick.provider}\`），建议「**新开子会话**」或「**全新空会话**」，避免不同服务商上下文/缓存不兼容。`]
        : []),
      '',
      '- **新开子会话**：fork 保留当前上下文，旧会话自动归档（推荐）',
      '- **原地切换**：留在当前会话直接换模型，不新建子会话',
      '- **全新空会话**：不带旧上下文开新档，旧会话自动归档',
    ];
    try {
      await this.sender.sendMarkdownWithKeyboard(target, lines.join('\n'), { content: { rows } });
      return '✅ 已发出切换方式确认卡片（请选择是否新开会话）';
    } catch (err) {
      this.logger.warn?.(`[model-switcher] 切换方式卡片发送失败，自动回落新开子会话: ${err instanceof Error ? err.message : String(err)}`);
      this.pendingSessionSwitch.delete(`${scope}:${peerId}`);
      const applied = await this.manager.setModelOverride(scope, peerId, {
        provider: pick.provider,
        model: pick.model,
        ...(pick.effort ? { effort: pick.effort } : {}),
      }, { mode: 'fork' });
      return formatModelSwitchReceipt(pick, applied, { requestedEffort: pick.requestedEffort });
    }
  }

  /**
   * 发「思考强度」卡片（第二步）。
   *
   * 档位来自 `listModelEfforts(provider, model)` → `llm.resolveModelInfo()` →
   * `reasoning.efforts[].id`，即**这个模型真实支持的档位**。
   * ⚠️ 不要退回 `listReasoningEfforts()` —— 它问的 `llm.reasoningEfforts()` 在宿主门面里
   * **不存在**（0 命中），永远回落硬编码的 `['off','low','high','max']`，
   * 于是"不管什么模型都列这四档"（用户实测：火山豆包没配档位也照样列）。
   * 拿不到能力信息时**不列任何档位**，直接告诉用户这个模型没有可选档 —— 别拿兜底糊上去。
   *
   * 另给一个「默认(跳过)」——注意：默认 ≠ 关闭思考。
   */
  async sendEffortCard(
    target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0],
    scope: 'group' | 'c2c',
    peerId: string,
    opts?: { sendDirectResult?: boolean },
  ): Promise<string> {
    const pending = this.pendingEffort.get(`${scope}:${peerId}`);
    if (!pending) return '没有待选强度的模型，先发 /model 选一个';
    let efforts: string[] = [];
    try { efforts = await this.manager.listModelEfforts(pending.provider, pending.model); } catch { /* ignore */ }
    if (!efforts.length) {
      this.pendingEffort.delete(`${scope}:${peerId}`);
      return this.confirmOrApplySwitch(
        target,
        scope,
        peerId,
        { provider: pending.provider, model: pending.model, name: pending.name },
        { sendDirectResult: opts?.sendDirectResult, noEffortOptions: true },
      );
    }
    const mk = (label: string, data: string, style: number) => ({
      id: data,
      render_data: { label: label.slice(0, 24), visited_label: label.slice(0, 24), style },
      action: { type: 1, permission: { type: 2 }, data, unsupport_tips: '请用 /model 重新选择' },
    });
    const rows: Array<{ buttons: unknown[] }> = [];
    const shown = efforts.slice(0, 5);
    rows.push({ buttons: shown.map((e, i) => mk(String(e), `${EFF_PREFIX}${i}`, 0)) });
    rows.push({ buttons: [mk('默认(跳过)', `${EFF_PREFIX}skip`, 1)] });
    const lines = [
      '### 🧠 思考强度',
      '',
      '已选模型：**' + pending.name + '** · `' + pending.provider + '`',
      '',
      ...shown.map((e, i) => '**' + (LETTERS[i] ?? String(i + 1)) + '**. `' + e + '`'),
      '',
      '点按钮立即应用；「默认(跳过)」= 用模型默认档（**不等于关闭思考**）。',
    ];
    try {
      await this.sender.sendMarkdownWithKeyboard(target, lines.join(String.fromCharCode(10)), { content: { rows } });
      return '✅ 已发出思考强度卡片';
    } catch (err) {
      this.logger.warn?.(`[model-switcher] 强度卡片发送失败: ${err instanceof Error ? err.message : String(err)}`);
      return '⚠️ 强度卡片发送失败，可用 /model provider/model 手动切换';
    }
  }

  /** interaction 回调：`mdl:*` / `eff:*` / `msw:*`。@returns true=已消费 */
  async handleInteraction(
    event: unknown,
    target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0],
    scope: 'group' | 'c2c',
    peerId: string,
    setAckCode?: (code: InteractionAckCode) => void,
  ): Promise<boolean> {
    const e = event as {
      type?: number;
      data?: { type?: number; resolved?: { button_data?: string } };
      group_member_openid?: string;
      user_openid?: string;
    };
    const itType = e?.type ?? e?.data?.type;
    if (itType !== undefined && itType !== 11) return false;
    const peerKey = `${scope}:${peerId}`;

    // ── 第三步：是否换会话确认卡片（2026-12-17）──
    const swAction = parseSessionSwitchButton(e.data?.resolved?.button_data);
    if (swAction !== null) {
      const gateSw = this.clickerAllowed(e);
      if (!gateSw.ok) {
        setAckCode?.(4);
        try { await this.sender.sendMarkdown(target, '⚠️ 切模型只有主人能点哦。'); } catch { /* ignore */ }
        return true;
      }
      const pending = this.pendingSessionSwitch.get(peerKey);
      if (!pending) {
        setAckCode?.(3);
        try { await this.sender.sendMarkdown(target, '这次切换确认已过期，重新发 /model 选一次吧~'); } catch { /* ignore */ }
        return true;
      }
      this.pendingSessionSwitch.delete(peerKey);
      if (swAction === 'cancel') {
        try { await this.sender.sendMarkdown(target, '❎ 已取消本次模型切换，保持当前会话不变。'); } catch { /* ignore */ }
        return true;
      }
      try {
        const applied = await this.manager.setModelOverride(
          scope,
          peerId,
          {
            provider: pending.provider,
            model: pending.model,
            ...(pending.effort ? { effort: pending.effort } : {}),
          },
          { mode: swAction },
        );
        const msg = formatModelSwitchReceipt(pending, applied, {
          requestedEffort: pending.requestedEffort,
        });
        await this.sender.sendMarkdown(target, msg);
        return true;
      } catch (err) {
        this.logger.warn?.(`[model-switcher] 切换方式回调异常: ${err instanceof Error ? err.message : String(err)}`);
        try { await this.sender.sendMarkdown(target, '⚠️ 切换失败，可用 /model provider/model 重试'); } catch { /* ignore */ }
        return true;
      }
    }

    // ── 第二步：思考强度卡片（2026-11-08）──
    const effPick = parseEffortButton(e.data?.resolved?.button_data);
    if (effPick !== null) {
      const gateE = this.clickerAllowed(e);
      if (!gateE.ok) {
        setAckCode?.(4);
        try { await this.sender.sendMarkdown(target, '⚠️ 切模型只有主人能点哦。'); } catch { /* ignore */ }
        return true;
      }
      const pending = this.pendingEffort.get(peerKey);
      if (!pending) {
        setAckCode?.(3);
        await this.sender.sendMarkdown(target, '这次的选择已过期，重新发 /model 选一次吧~');
        return true;
      }
      try {
        if (effPick === 'skip') {
          const curRoute = this.manager.getEffectiveModel(scope, peerId);
          if (curRoute && curRoute.provider === pending.provider && curRoute.model === pending.model) {
            this.pendingEffort.delete(peerKey);
            await this.sender.sendMarkdown(target, `ℹ️ 当前已经是 ${pending.name} 了，没有做任何改动。`);
            return true;
          }
          this.pendingEffort.delete(peerKey);
          await this.confirmOrApplySwitch(
            target,
            scope,
            peerId,
            { provider: pending.provider, model: pending.model, name: pending.name },
            { sendDirectResult: true },
          );
          return true;
        }
        let efforts: string[] = [];
        try { efforts = await this.manager.listModelEfforts(pending.provider, pending.model); } catch { /* ignore */ }
        const effort = efforts[effPick.idx];
        this.pendingEffort.delete(peerKey);
        if (!effort) {
          await this.confirmOrApplySwitch(
            target,
            scope,
            peerId,
            { provider: pending.provider, model: pending.model, name: pending.name },
            { sendDirectResult: true, effortStale: true },
          );
          return true;
        }
        await this.confirmOrApplySwitch(
          target,
          scope,
          peerId,
          {
            provider: pending.provider,
            model: pending.model,
            name: pending.name,
            effort,
            requestedEffort: effort,
          },
          { sendDirectResult: true },
        );
        return true;
      } catch (err) {
        this.logger.warn?.(`[model-switcher] 强度回调异常: ${err instanceof Error ? err.message : String(err)}`);
        await this.sender.sendMarkdown(target, '⚠️ 应用失败，可用 /model provider/model 重试');
        return true;
      }
    }

    const parsed = parseModelButton(e.data?.resolved?.button_data);
    if (parsed === null) return false;

    const gate = this.clickerAllowed(e);
    if (!gate.ok) {
      setAckCode?.(4);
      this.logger.warn?.(`[model-switcher] 按钮被拒（非白名单点击者）: ${gate.who.slice(0, 8)}…`);
      try { await this.sender.sendMarkdown(target, '⚠️ 切模型只有主人能点哦。'); } catch { /* ignore */ }
      return true;
    }

    try {
      const models = await this.allModels();
      const pages = Math.max(1, Math.ceil(models.length / PER_PAGE));

      if (parsed === 'prev') {
        await this.sendCard(target, scope, peerId, Math.max(0, pageOfData(e.data?.resolved?.button_data) - 1));
        return true;
      }
      if (parsed === 'next') {
        await this.sendCard(target, scope, peerId, Math.min(pageOfData(e.data?.resolved?.button_data) + 1, pages - 1));
        return true;
      }

      const pick = models[parsed.page * PER_PAGE + parsed.idx];
      if (!pick) {
        setAckCode?.(3);
        await this.sender.sendMarkdown(target, '这个模型已不在列表里了，重新发 /model 刷一下卡片~');
        return true;
      }
      this.pendingEffort.set(peerKey, {
        provider: pick.provider,
        model: pick.id,
        name: pick.name || pick.id,
      });
      await this.sendEffortCard(target, scope, peerId, { sendDirectResult: true });
      return true;
    } catch (err) {
      this.logger.warn?.(`[model-switcher] 回调异常: ${err instanceof Error ? err.message : String(err)}`);
      await this.sender.sendMarkdown(target, '⚠️ 切换异常，请重试或 /bot-model provider/model 手动切换');
      return true;
    }
  }
}
