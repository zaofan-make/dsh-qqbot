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
import { randomBytes } from 'node:crypto';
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
 * data 形如 `msw:<reqId>:fork` / `msw:<reqId>:fresh` / `msw:<reqId>:inplace` / `msw:<reqId>:cancel`
 */
const MSW_PREFIX = 'msw:';
/** 待确认卡片有效期（10 分钟）与最大缓存条数（防长跑闲置卡片累积） */
const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING_ENTRIES = 512;

/** 切换方式确认卡片选项（含 cancel） */
export type SessionSwitchButtonAction = ModelSwitchMode | 'cancel';

/** 解析后的换会话确认按钮载荷 */
export interface ParsedSessionSwitchButton {
  reqId: string;
  action: SessionSwitchButtonAction;
}

/** 待确认切换方式的模型选型 */
export interface PendingModelSwitch {
  provider: string;
  model: string;
  name: string;
  effort?: string;
  /** 仅用于回执展示用户显式点选但被模型清洗掉时的原始请求档位 */
  requestedEffort?: string;
}

interface PendingEffortEntry {
  provider: string;
  model: string;
  name: string;
  createdAt: number;
}

interface PendingModelSwitchEntry extends PendingModelSwitch {
  reqId: string;
  seq: number;
  sourceSessionId: string;
  createdAt: number;
  noEffortOptions?: boolean;
  effortStale?: boolean;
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

export function setModelCardImpl(ns: string, impl: ModelCardImpl | undefined): () => void {
  if (impl) {
    modelCardImpls.set(ns, impl);
    return () => {
      if (modelCardImpls.get(ns) === impl) modelCardImpls.delete(ns);
    };
  }
  modelCardImpls.delete(ns);
  return () => {};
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

/** 解析「切换方式」确认卡片的按钮 data：`msw:<reqId>:fork|fresh|inplace|cancel`。 */
export function parseSessionSwitchButton(data: string | undefined): ParsedSessionSwitchButton | null {
  if (!data || !data.startsWith(MSW_PREFIX)) return null;
  const parts = data.slice(MSW_PREFIX.length).split(':');
  if (parts.length !== 2) return null;
  const [reqId, key] = parts;
  if (!reqId || !/^[a-z0-9]{4,16}$/i.test(reqId)) return null;
  if (key === 'fork') return { reqId, action: 'fork' };
  if (key === 'fresh') return { reqId, action: 'fresh' };
  if (key === 'inplace') return { reqId, action: 'in-place' };
  if (key === 'cancel') return { reqId, action: 'cancel' };
  return null;
}

/** 根据实际执行结果构造诚实、清晰的模型切换回执文案 */
export function formatModelSwitchReceipt(
  pick: { provider: string; model: string; name: string },
  applied: {
    effort?: string;
    superseded?: boolean;
    sessionChanged?: boolean;
    modeUsed?: ModelSwitchModeUsed;
    archiveRequested?: boolean;
    noCompletedTurnFallback?: boolean;
  },
  opts?: { requestedEffort?: string; noEffortOptions?: boolean; effortStale?: boolean },
): string {
  if (applied.sessionChanged) {
    return '⚠️ 当前会话已发生变化，本次切换确认已失效，请重新发 /model 选择。';
  }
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
  const archiveSuffix = applied.archiveRequested ? '，旧会话已发起归档' : '';
  const modeLine = (() => {
    switch (applied.modeUsed) {
      case 'fork':
        return `🔀 已新开子会话（保留上下文${archiveSuffix}），立即生效。`;
      case 'fresh':
        if (applied.noCompletedTurnFallback) {
          return `🆕 当前会话尚无已完成回合，已开启全新空会话（未继承历史${archiveSuffix}），立即生效。`;
        }
        return `🆕 已开启全新空会话（清空上下文${archiveSuffix}），立即生效。`;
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

/** bootstrap 装配期调用：把 controller 的强度卡片挂到实例 ns 上（返回按引用校验的注销闭包） */
export function setEffortPickerImpl(ns: string, impl: EffortPickerImpl | undefined): () => void {
  if (impl) {
    effortPickerImpls.set(ns, impl);
    return () => {
      if (effortPickerImpls.get(ns) === impl) effortPickerImpls.delete(ns);
    };
  }
  effortPickerImpls.delete(ns);
  return () => {};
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
    if (!ns && effortPickerImpls.size === 1) return (effortPickerImpls.values().next().value as EffortPickerImpl)(target, scope, peerId, pick);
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

/** bootstrap 装配期调用：把 controller 的换会话确认卡挂到实例 ns 上（返回按引用校验的注销闭包） */
export function setSessionSwitchPickerImpl(ns: string, impl: SessionSwitchPickerImpl | undefined): () => void {
  if (impl) {
    sessionSwitchPickerImpls.set(ns, impl);
    return () => {
      if (sessionSwitchPickerImpls.get(ns) === impl) sessionSwitchPickerImpls.delete(ns);
    };
  }
  sessionSwitchPickerImpls.delete(ns);
  return () => {};
}

/** 命令侧入口：带显式 effort 且会触发换会话时，先弹切换方式确认卡（按 ns 严格隔离，未命中 fail-closed） */
export async function pickSessionSwitch(
  ns: string,
  target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0],
  scope: 'group' | 'c2c',
  peerId: string,
  pick: PendingModelSwitch,
): Promise<string> {
  const impl = sessionSwitchPickerImpls.get(ns);
  if (!impl) {
    if (!ns && sessionSwitchPickerImpls.size === 1) {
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
  /** 按控制器实例隔离待选状态（多实例零串台，带过期与上限裁剪） */
  private readonly pendingEffort = new Map<string, PendingEffortEntry>();
  private readonly pendingSessionSwitch = new Map<string, PendingModelSwitchEntry>();
  /** 按 peerKey 单调递增的切换请求序号（防发卡失败回退在 sanitizeRouteAsync 期间被新请求取代后仍执行旧分叉） */
  private readonly switchSeq = new Map<string, number>();

  private bumpSwitchSeq(peerKey: string): number {
    const next = (this.switchSeq.get(peerKey) ?? 0) + 1;
    this.switchSeq.set(peerKey, next);
    if (this.switchSeq.size > MAX_PENDING_ENTRIES * 2) {
      const oldest = this.switchSeq.keys().next().value;
      if (oldest !== undefined && oldest !== peerKey) this.switchSeq.delete(oldest);
    }
    return next;
  }

  private prunePending<T extends { createdAt: number }>(map: Map<string, T>): void {
    const now = Date.now();
    for (const [k, v] of map.entries()) {
      if (now - v.createdAt > PENDING_TTL_MS) map.delete(k);
    }
    while (map.size > MAX_PENDING_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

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

  /** 点击者是否有权（白名单为空时 fail-closed 拒绝，与命令侧 src/commands/auth.ts 一致） */
  private clickerAllowed(ev: { group_member_openid?: string; user_openid?: string }): { ok: boolean; who: string } {
    const who = String(ev?.group_member_openid ?? ev?.user_openid ?? '').trim();
    const list = this.owners().map((x) => String(x ?? '').trim()).filter(Boolean);
    if (list.length === 0) return { ok: false, who };
    return { ok: !!who && list.includes(who), who };
  }

  /** 发模型选择卡片（某页）。返回给人看的摘要文本。 */
  /** 发模型选择卡片(某页)。支持原地更新的平台翻页时直接改原卡，不支持的平台自动发新卡。 */
  async sendCard(
    target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0],
    scope: 'group' | 'c2c',
    peerId: string,
    page = 0,
    opts?: { updateCardRef?: string },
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
    const content = lines.join('\n');
    const kb = modelKeyboard(safePage, models, current);
    try {
      if (opts?.updateCardRef && this.sender.updateMarkdownCard && this.sender.supportsCardUpdate?.(target)) {
        const res = await this.sender.updateMarkdownCard(opts.updateCardRef, target, content, kb, { fallback: 'send' });
        if (res.updated) {
          return `✅ 已更新模型切换卡片（第 ${safePage + 1}/${pages} 页）`;
        }
        return '⚠️ 卡片更新失败，请直接用 /bot-model provider/model 指定';
      }
      await this.sender.sendMarkdownWithKeyboard(target, content, kb);
      return `✅ 已发出模型切换卡片（第 ${safePage + 1}/${pages} 页）`;
    } catch (err) {
      this.logger.warn?.(`[model-switcher] 卡片发送失败: ${err instanceof Error ? err.message : String(err)}`);
      return '⚠️ 卡片发送失败，请直接用 /bot-model provider/model 指定';
    }
  }

  /** 命令侧：外部选定模型后，登记 pending 并发强度卡（同时清旧换会话待确认项） */
  async beginEffortPick(
    target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0],
    scope: 'group' | 'c2c',
    peerId: string,
    pick: { provider: string; model: string; name: string },
  ): Promise<string> {
    const peerKey = `${scope}:${peerId}`;
    this.bumpSwitchSeq(peerKey);
    this.pendingSessionSwitch.delete(peerKey);
    this.prunePending(this.pendingEffort);
    this.pendingEffort.set(peerKey, { ...pick, createdAt: Date.now() });
    return this.sendEffortCard(target, scope, peerId);
  }

  /**
   * 命令侧 / 卡片侧统一收口：若目标模型会触发换会话分支（活跃会话且服务商或模型改变），
   * 先弹「是否换会话」选择卡片；否则直接应用切换（含 TOCTOU 复检：若等待清洗期间出现了新活跃会话仍转弹确认卡）。
   */
  async confirmOrApplySwitch(
    target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0],
    scope: 'group' | 'c2c',
    peerId: string,
    pick: PendingModelSwitch,
    opts?: { sendDirectResult?: boolean; noEffortOptions?: boolean; effortStale?: boolean; updateCardRef?: string },
  ): Promise<string> {
    const peerKey = `${scope}:${peerId}`;
    const check = this.manager.willSwitchModelChangeSession?.(scope, peerId, {
      provider: pick.provider,
      model: pick.model,
    });
    if (check?.willChange) {
      return this.enqueueAndSendSessionSwitchCard(
        target,
        scope,
        peerId,
        pick,
        check.crossProvider,
        check.current,
        check.sessionId ?? this.manager.getActiveSessionId?.(scope, peerId) ?? '',
        opts,
      );
    }
    this.pendingSessionSwitch.delete(peerKey);
    const applied = await this.manager.setModelOverride(
      scope,
      peerId,
      {
        provider: pick.provider,
        model: pick.model,
        ...(pick.effort ? { effort: pick.effort } : {}),
      },
      { confirmIfActive: true },
    );
    // TOCTOU 兜底：预检时无活跃会话，但在异步 sanitizeRouteAsync 期间有入站消息建起了新会话 ⇒ 仍弹确认卡
    if (applied.modeUsed === 'confirm-needed') {
      return this.enqueueAndSendSessionSwitchCard(
        target,
        scope,
        peerId,
        pick,
        Boolean(applied.crossProvider),
        applied.current,
        applied.sessionId ?? this.manager.getActiveSessionId?.(scope, peerId) ?? '',
        opts,
      );
    }
    const resultMsg = formatModelSwitchReceipt(pick, applied, {
      requestedEffort: pick.requestedEffort,
      noEffortOptions: opts?.noEffortOptions,
      effortStale: opts?.effortStale,
    });
    if (opts?.sendDirectResult) {
      try {
        if (opts.updateCardRef && this.sender.updateMarkdownCard && this.sender.supportsCardUpdate?.(target)) {
          const upd = await this.sender.updateMarkdownCard(opts.updateCardRef, target, resultMsg, undefined, { fallback: 'send' });
          if (!upd.updated) {
            await this.sender.sendMarkdown(target, resultMsg);
          }
        } else {
          await this.sender.sendMarkdown(target, resultMsg);
        }
      } catch { /* ignore */ }
    }
    return resultMsg;
  }

  private async enqueueAndSendSessionSwitchCard(
    target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0],
    scope: 'group' | 'c2c',
    peerId: string,
    pick: PendingModelSwitch,
    crossProvider: boolean,
    current: { provider: string; model: string; effort?: string } | undefined,
    sourceSessionId: string,
    opts?: { sendDirectResult?: boolean; noEffortOptions?: boolean; effortStale?: boolean; updateCardRef?: string },
  ): Promise<string> {
    const peerKey = `${scope}:${peerId}`;
    const seq = this.bumpSwitchSeq(peerKey);
    this.pendingEffort.delete(peerKey);
    this.prunePending(this.pendingSessionSwitch);
    const entry: PendingModelSwitchEntry = {
      ...pick,
      reqId: randomBytes(4).toString('hex'),
      seq,
      sourceSessionId,
      createdAt: Date.now(),
      ...(opts?.noEffortOptions ? { noEffortOptions: true } : {}),
      ...(opts?.effortStale ? { effortStale: true } : {}),
    };
    this.pendingSessionSwitch.set(peerKey, entry);
    return this.sendSessionSwitchCard(target, scope, peerId, entry, crossProvider, current, opts?.sendDirectResult, opts?.updateCardRef);
  }

  /** 发「是否换会话」选择卡片（触发换会话分支时弹出） */
  private async sendSessionSwitchCard(
    target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0],
    scope: 'group' | 'c2c',
    peerId: string,
    entry: PendingModelSwitchEntry,
    crossProvider: boolean,
    current?: { provider: string; model: string; effort?: string },
    sendDirectResult?: boolean,
    updateCardRef?: string,
  ): Promise<string> {
    const mk = (label: string, actionKey: string, style: number) => {
      const data = `${MSW_PREFIX}${entry.reqId}:${actionKey}`;
      return {
        id: data,
        group_id: 'model-sw',
        render_data: { label: label.slice(0, 24), visited_label: label.slice(0, 24), style },
        action: { type: 1, permission: { type: 2 }, data, unsupport_tips: '请重新发 /model 操作' },
      };
    };
    const rows = [
      {
        buttons: [
          mk('🔀 新开子会话(保留历史)', 'fork', 1),
          mk('⚡ 原地切换(不换会话)', 'inplace', 0),
        ],
      },
      {
        buttons: [
          mk('🆕 全新空会话(清历史)', 'fresh', 0),
          mk('✖ 取消', 'cancel', 0),
        ],
      },
    ];
    const archiveEnabled = this.manager.isArchiveOnNewSessionEnabled?.() !== false;
    const archiveNote = archiveEnabled ? '，旧会话将发起归档' : '';
    const curLabel = current ? `${current.provider}/${current.model}` : '当前会话模型';
    const lines = [
      '### 🔀 是否新开会话切换模型？',
      '',
      `**当前:** \`${curLabel}\``,
      `**目标:** **${entry.name}** · \`${entry.provider}\`${entry.effort ? `（思考强度: \`${entry.effort}\`）` : ''}`,
      ...(crossProvider
        ? ['', `> ⚠️ 跨服务商切换（\`${current?.provider ?? '?'}\` → \`${entry.provider}\`），建议「**新开子会话**」或「**全新空会话**」，避免不同服务商上下文/缓存不兼容。`]
        : []),
      '',
      `- **新开子会话**：fork 保留当前上下文${archiveNote}（推荐）`,
      '- **原地切换**：留在当前会话直接换模型，不新建子会话',
      `- **全新空会话**：不带旧上下文开新档${archiveNote}`,
    ];
    try {
      const content = lines.join('\n');
      const kb = { content: { rows } };
      if (updateCardRef && this.sender.updateMarkdownCard && this.sender.supportsCardUpdate?.(target)) {
        const res = await this.sender.updateMarkdownCard(updateCardRef, target, content, kb, { fallback: 'send' });
        // 关键：编辑返回 uncertain 时确认卡可能已经送达平台，严禁转成普通失败去擅自执行默认 fork！
        // 保留待确认项等待用户从卡片选择（或重发 /model）。
        if (res.mode === 'uncertain') {
          const uncMsg = '⚠️ 切换方式确认卡片状态未确认，请查看卡片并选择切换方式（或重新发 /model）';
          this.logger.warn?.(`[model-switcher] 切换方式确认卡片更新状态不确定，保留待确认项等待用户选择: ${res.error ?? ''}`);
          if (sendDirectResult) {
            try { await this.sender.sendMarkdown(target, uncMsg); } catch { /* ignore */ }
          }
          return uncMsg;
        }
        if (!res.updated) {
          throw new Error(res.error || `卡片原地更新失败(${res.mode})`);
        }
        return '✅ 已更新为切换方式确认卡片（请选择是否新开会话）';
      }
      await this.sender.sendMarkdownWithKeyboard(target, content, kb);
      return '✅ 已发出切换方式确认卡片（请选择是否新开会话）';
    } catch (err) {
      this.logger.warn?.(`[model-switcher] 切换方式卡片发送失败: ${err instanceof Error ? err.message : String(err)}`);
      const peerKey = `${scope}:${peerId}`;
      // ★ 2026-12-17（CodeRabbit Major）：发卡失败回退默认 fork 前，必须校验本次请求仍拥有控制权且原会话未变；
      //   若已被较新请求替换或原会话已换代，立即终止回退，绝不能把过期旧目标 fork 到新会话上！
      const curPending = this.pendingSessionSwitch.get(peerKey);
      const isStillCurrent = curPending?.reqId === entry.reqId && Date.now() - entry.createdAt <= PENDING_TTL_MS;
      const liveSid = typeof this.manager.getActiveSessionId === 'function'
        ? (this.manager.getActiveSessionId(scope, peerId) ?? '')
        : '';
      const sessionStillMatches = !entry.sourceSessionId || typeof this.manager.getActiveSessionId !== 'function' || liveSid === entry.sourceSessionId;
      if (!isStillCurrent || !sessionStillMatches) {
        if (curPending?.reqId === entry.reqId) {
          this.pendingSessionSwitch.delete(peerKey);
        }
        const staleMsg = '⚠️ 切换方式确认卡片发送失败，且本次切换请求已被替换或原会话已变更，已跳过执行。';
        if (sendDirectResult) {
          try { await this.sender.sendMarkdown(target, staleMsg); } catch { /* ignore */ }
        }
        return staleMsg;
      }
      this.pendingSessionSwitch.delete(peerKey);
      const applied = await this.manager.setModelOverride(
        scope,
        peerId,
        {
          provider: entry.provider,
          model: entry.model,
          ...(entry.effort ? { effort: entry.effort } : {}),
        },
        {
          mode: 'fork',
          ...(entry.sourceSessionId ? { expectedSessionId: entry.sourceSessionId } : {}),
          isStillValid: () => this.switchSeq.get(peerKey) === entry.seq,
        },
      );
      const receipt = formatModelSwitchReceipt(entry, applied, {
        requestedEffort: entry.requestedEffort,
        noEffortOptions: entry.noEffortOptions,
        effortStale: entry.effortStale,
      });
      const fallbackMsg = `⚠️ 切换方式确认卡片发送失败，已按默认方式继续处理：\n${receipt}`;
      if (sendDirectResult) {
        try { await this.sender.sendMarkdown(target, fallbackMsg); } catch { /* ignore */ }
      }
      return fallbackMsg;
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
    opts?: { sendDirectResult?: boolean; updateCardRef?: string },
  ): Promise<string> {
    const peerKey = `${scope}:${peerId}`;
    const pending = this.pendingEffort.get(peerKey);
    if (!pending || Date.now() - pending.createdAt > PENDING_TTL_MS) {
      if (pending) this.pendingEffort.delete(peerKey);
      return '没有待选强度的模型，先发 /model 选一个';
    }
    let efforts: string[] = [];
    try { efforts = await this.manager.listModelEfforts(pending.provider, pending.model); } catch { /* ignore */ }
    // ★ 2026-12-17（CodeRabbit Minor）：await listModelEfforts 恢复后复检待选项仍是同一条且未过期，
    //   避免慢查询覆盖用户并发发起的新模型选择或新确认卡。
    if (this.pendingEffort.get(peerKey) !== pending || Date.now() - pending.createdAt > PENDING_TTL_MS) {
      if (this.pendingEffort.get(peerKey) === pending) this.pendingEffort.delete(peerKey);
      return '这次的选择已过期或已被新选择取代，请以最新操作为准。';
    }
    if (!efforts.length) {
      this.pendingEffort.delete(peerKey);
      return this.confirmOrApplySwitch(
        target,
        scope,
        peerId,
        { provider: pending.provider, model: pending.model, name: pending.name },
        { sendDirectResult: opts?.sendDirectResult, noEffortOptions: true, updateCardRef: opts?.updateCardRef },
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
      const content = lines.join(String.fromCharCode(10));
      const kb = { content: { rows } };
      if (opts?.updateCardRef && this.sender.updateMarkdownCard && this.sender.supportsCardUpdate?.(target)) {
        const res = await this.sender.updateMarkdownCard(opts.updateCardRef, target, content, kb, { fallback: 'send' });
        if (res.updated) return '✅ 已更新为思考强度卡片';
        return '⚠️ 强度卡片更新失败，可用 /model provider/model 手动切换';
      }
      await this.sender.sendMarkdownWithKeyboard(target, content, kb);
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
      message_id?: string;
      data?: { type?: number; resolved?: { button_data?: string } };
      group_member_openid?: string;
      user_openid?: string;
    };
    const itType = e?.type ?? e?.data?.type;
    if (itType !== undefined && itType !== 11) return false;
    const peerKey = `${scope}:${peerId}`;
    const sourceCardRef = String(e.message_id || target?.msgId || '').trim() || undefined;
    const replyOrUpdateCard = async (text: string): Promise<void> => {
      if (sourceCardRef && this.sender.updateMarkdownCard && this.sender.supportsCardUpdate?.(target)) {
        const upd = await this.sender.updateMarkdownCard(sourceCardRef, target, text, undefined, { fallback: 'send' });
        if (!upd.updated) {
          await this.sender.sendMarkdown(target, text);
        }
      } else {
        await this.sender.sendMarkdown(target, text);
      }
    };

    // ── 第三步：是否换会话确认卡片（2026-12-17）──
    const swParsed = parseSessionSwitchButton(e.data?.resolved?.button_data);
    if (swParsed !== null) {
      const gateSw = this.clickerAllowed(e);
      if (!gateSw.ok) {
        setAckCode?.(4);
        try { await this.sender.sendMarkdown(target, '⚠️ 切模型只有主人能点哦。'); } catch { /* ignore */ }
        return true;
      }
      const pending = this.pendingSessionSwitch.get(peerKey);
      const expired = !pending
        || pending.reqId !== swParsed.reqId
        || Date.now() - pending.createdAt > PENDING_TTL_MS;
      if (expired) {
        // 只有命中当前待确认项（超时）时才删；旧卡 reqId 不匹配绝不误删更新的待确认项！
        if (pending && pending.reqId === swParsed.reqId) {
          this.pendingSessionSwitch.delete(peerKey);
        }
        setAckCode?.(3);
        try { await this.sender.sendMarkdown(target, '这次切换确认已过期，重新发 /model 选一次吧~'); } catch { /* ignore */ }
        return true;
      }
      // 校验原会话是否已换代（若活跃会话已变或已消失，旧确认卡不得再执行到别的会话上）
      if (pending.sourceSessionId && typeof this.manager.getActiveSessionId === 'function') {
        const liveSid = this.manager.getActiveSessionId(scope, peerId) ?? '';
        if (liveSid !== pending.sourceSessionId) {
          if (this.pendingSessionSwitch.get(peerKey)?.reqId === pending.reqId) {
            this.pendingSessionSwitch.delete(peerKey);
          }
          setAckCode?.(3);
          try { await this.sender.sendMarkdown(target, '当前会话已发生变化，这次切换确认已失效，重新发 /model 选一次吧~'); } catch { /* ignore */ }
          return true;
        }
      }
      this.pendingSessionSwitch.delete(peerKey);
      if (swParsed.action === 'cancel') {
        try { await replyOrUpdateCard('❎ 已取消本次模型切换，保持当前会话不变。'); } catch { /* ignore */ }
        return true;
      }
      let applied: Awaited<ReturnType<SessionManager['setModelOverride']>>;
      try {
        applied = await this.manager.setModelOverride(
          scope,
          peerId,
          {
            provider: pending.provider,
            model: pending.model,
            ...(pending.effort ? { effort: pending.effort } : {}),
          },
          {
            mode: swParsed.action,
            ...(pending.sourceSessionId ? { expectedSessionId: pending.sourceSessionId } : {}),
          },
        );
      } catch (err) {
        setAckCode?.(1);
        const reason = err instanceof Error ? err.message : String(err);
        this.logger.warn?.(`[model-switcher] 切换方式回调异常: ${reason}`);
        try { await this.sender.sendMarkdown(target, `⚠️ 切换失败：${reason}（可用 /model provider/model 重试）`); } catch { /* ignore */ }
        return true;
      }
      if (applied.sessionChanged || applied.superseded) {
        setAckCode?.(3);
      }
      const msg = formatModelSwitchReceipt(pending, applied, {
        requestedEffort: pending.requestedEffort,
        noEffortOptions: pending.noEffortOptions,
        effortStale: pending.effortStale,
      });
      // ★ 2026-12-17（CodeRabbit Minor）：回执发送异常与切换提交结果分离，
      //   已成功提交的切换不因 QQ 回执发送失败而误标 ackCode=1 或追加“切换失败”误导文案。
      try {
        await replyOrUpdateCard(msg);
      } catch (sendErr) {
        this.logger.warn?.(`[model-switcher] 切换已提交但回执发送失败: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`);
      }
      return true;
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
      if (!pending || Date.now() - pending.createdAt > PENDING_TTL_MS) {
        if (pending) this.pendingEffort.delete(peerKey);
        setAckCode?.(3);
        try { await this.sender.sendMarkdown(target, '这次的选择已过期，重新发 /model 选一次吧~'); } catch { /* ignore */ }
        return true;
      }
      try {
        if (effPick === 'skip') {
          const curRoute = this.manager.getEffectiveModel(scope, peerId);
          if (curRoute && curRoute.provider === pending.provider && curRoute.model === pending.model) {
            this.pendingEffort.delete(peerKey);
            try { await replyOrUpdateCard(`ℹ️ 当前已经是 ${pending.name} 了，没有做任何改动。`); } catch { /* ignore */ }
            return true;
          }
          this.pendingEffort.delete(peerKey);
          await this.confirmOrApplySwitch(
            target,
            scope,
            peerId,
            { provider: pending.provider, model: pending.model, name: pending.name },
            { sendDirectResult: true, updateCardRef: sourceCardRef },
          );
          return true;
        }
        let efforts: string[] = [];
        try { efforts = await this.manager.listModelEfforts(pending.provider, pending.model); } catch { /* ignore */ }
        // ★ 2026-12-17（CodeRabbit Minor）：await listModelEfforts 后重新校验待选项仍是当前有效项
        if (this.pendingEffort.get(peerKey) !== pending || Date.now() - pending.createdAt > PENDING_TTL_MS) {
          if (this.pendingEffort.get(peerKey) === pending) this.pendingEffort.delete(peerKey);
          setAckCode?.(3);
          try { await this.sender.sendMarkdown(target, '这次的选择已过期，重新发 /model 选一次吧~'); } catch { /* ignore */ }
          return true;
        }
        const effort = efforts[effPick.idx];
        this.pendingEffort.delete(peerKey);
        if (!effort) {
          await this.confirmOrApplySwitch(
            target,
            scope,
            peerId,
            { provider: pending.provider, model: pending.model, name: pending.name },
            { sendDirectResult: true, effortStale: true, updateCardRef: sourceCardRef },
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
          { sendDirectResult: true, updateCardRef: sourceCardRef },
        );
        return true;
      } catch (err) {
        setAckCode?.(1);
        this.logger.warn?.(`[model-switcher] 强度回调异常: ${err instanceof Error ? err.message : String(err)}`);
        try { await this.sender.sendMarkdown(target, '⚠️ 应用失败，可用 /model provider/model 重试'); } catch { /* ignore */ }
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
        await this.sendCard(target, scope, peerId, Math.max(0, pageOfData(e.data?.resolved?.button_data) - 1), { updateCardRef: sourceCardRef });
        return true;
      }
      if (parsed === 'next') {
        await this.sendCard(target, scope, peerId, Math.min(pageOfData(e.data?.resolved?.button_data) + 1, pages - 1), { updateCardRef: sourceCardRef });
        return true;
      }

      const pick = models[parsed.page * PER_PAGE + parsed.idx];
      if (!pick) {
        setAckCode?.(3);
        await this.sender.sendMarkdown(target, '这个模型已不在列表里了，重新发 /model 刷一下卡片~');
        return true;
      }
      this.bumpSwitchSeq(peerKey);
      this.pendingSessionSwitch.delete(peerKey);
      this.prunePending(this.pendingEffort);
      this.pendingEffort.set(peerKey, {
        provider: pick.provider,
        model: pick.id,
        name: pick.name || pick.id,
        createdAt: Date.now(),
      });
      await this.sendEffortCard(target, scope, peerId, { sendDirectResult: true, updateCardRef: sourceCardRef });
      return true;
    } catch (err) {
      setAckCode?.(1);
      this.logger.warn?.(`[model-switcher] 回调异常: ${err instanceof Error ? err.message : String(err)}`);
      try { await this.sender.sendMarkdown(target, '⚠️ 切换异常，请重试或 /bot-model provider/model 手动切换'); } catch { /* ignore */ }
      return true;
    }
  }
}
