/**
 * qq-user-questions.ts — QQ 远程提问: 把 AI 的 ask_user_question 变成 QQ 按钮卡片
 *
 * 机制(与 QQ 远程审批同款): 宿主 ctx 上 `user-questions/request` 是 Agent 作用域的
 * waterfall 事件(dsh-user-questions/lib: UserQuestionService.ask → waterfall 派发)。
 * Web UI 答案器在宿主引导期注册(dsh-client-ui-user-questions), 会在浏览器连着且
 * agent 有 GUI 会话时先 claim —— 所以本监听必须 { prepend: true } 抢在它前面。
 *
 * 形状(@deepseek-ai/dsh-user-questions/types):
 *   request = { questions: [{ id, question, detail?, header?, options?:[{label,...}], multiSelect? }], agent?, signal? }
 *   answer   = { answers: [{ id, selected: string[], custom? }] }
 *
 * 2026-09-11 增强(主人需求, 本轮新增):
 *   ① 按钮 label 带字母前缀(A. / B. / …), 卡片正文列出**全部**选项字母表;
 *   ② **文字选项兜底**: 待答期间直接回文字也算回答 ——
 *        回 `A` / `2`            → 选第 1 / 第 2 个选项(字母与序号都认);
 *        回 `A,C` / `1 3` / `选 1 3` → 多选;
 *        回选项原文(与某个 label 完全一致) → 选它;
 *        回**其它任意文字**       → 作为自由回答(custom)透传给 AI(answers[].custom);
 *   ③ 多问题(questions > 1): 依次发卡, 回答时可用 `#2 B` 指定第 2 问;
 *   ④ 选项超过按钮上限(QQ 卡片最多 5 行 → 5 个可点按钮)时, 卡片正文照样列全, 靠文字兜底补齐;
 *   ⑤ 按钮卡片发送失败时不再放弃提问 —— 退化成纯文字选项清单, pending 保留(文字兜底能收答案)。
 *
 * 2026-09-24 增强(主人需求: 卡片要能"指定 openid 或昵称匹配"):
 *   卡片可点人既认 `<@32位openid>`、也认 **`<@群友昵称>`** —— 昵称会用本地群成员台账
 *   (`{dataRoot}/表情包/group-members.jsonl`, 在群里发过言/申请过入群的人)解析成 openid;
 *   没写 `<@...>` 标注、但 question/header 文本里唯一命中某位成员昵称时同样按点名处理。
 *   解析不到就沿用老逻辑(最近被 @ 的人 → 消息发送者壳 → 会话发起者)。
 */
import type { ReplyTarget } from '@tencent-connect/qqbot-nodejs';
import { markTurnDispatched, healStuckTurn } from '../session/turn-activity.js';
import { isUncertainNetworkError } from './ext-outbound.js';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { join } from 'node:path';
import { extractCardRefFromSendResult, type QQBotSender } from '../transport/outbound-buffer.js';
import type { SessionManager } from '../session/index.js';
import type { InteractionAckCode } from '../api/group-admin.js';
import type { Logger } from '../types.js';
import { readGroupMembers } from './chat-ledger.js';
import { extractQqNudge } from '../shared/qq-nudge.js';

const BTN_PREFIX = 'q:';
/** 抢答按钮前缀（claim）：点击后把回答权转移给点击者，全员可点 */
const CLAIM_PREFIX = 'qc:';
/** 飞书等支持 `<form>` 的官方 IM 多选提问表单提交前缀（一次提交所有勾选选项 + 可选自定义回答） */
const FORM_PREFIX = 'qf:';
/** 选项字母表(文字兜底按它映射) */
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** QQ 卡片按钮上限: 2026-12-17 真机实测已放宽至最多 5 行 × 每行 10 个 = 50 个按钮（>5 列时按钮极窄，仅放单字母） */
const CARD_MAX_ROWS = 5;
const CARD_MAX_COLS = 10;
/** 单个问题的选项上限(超出交回宿主, 不接管) */
const MAX_OPTIONS = 26;
/** 单次提问最多接管几个问题(超出交回宿主) */
const MAX_QUESTIONS = 5;

/** 宿主 intent 特殊提问（如 CUA 授权审批、Plan Review）的处理策略 */
export type IntentQuestionsMode = 'blocking' | 'auto-session' | 'web-only';

/** 宿主 AskUserQuestionIntent 本地最小面（不强绑宿主包版本） */
export interface QuestionIntentApproval {
  kind: 'approval';
  approve: string;
  reject: string;
  remember?: { approve: string; reject: string };
  subject?: { name?: string; icon?: string };
  display?: {
    question?: Record<string, string>;
    detail?: Record<string, string>;
    approve?: Record<string, string>;
  };
}

export interface QuestionIntentPlanReview {
  kind: 'plan-review';
  approve: string;
  callId?: string;
}

export type QuestionIntent =
  | QuestionIntentApproval
  | QuestionIntentPlanReview
  | { kind: string; [k: string]: unknown };

export interface PendingOption {
  /** 宿主期望回传的原始 label（selected 必须回传原值） */
  label: string;
  /** 仅用于展示的友好文案（如 CUA 授权选项的中文显示） */
  displayLabel?: string;
  /** 按钮展示文案（可带短图标） */
  buttonLabel?: string;
  /** 点击后按钮文案 */
  visitedLabel?: string;
  /** QQ 按钮样式：0 灰框 / 1 蓝框 */
  style?: 0 | 1;
}

interface PendingItem {
  qid: string;
  question: string;
  header: string;
  detail: string;
  opts: PendingOption[];
  /** 发起者 openid(群=member_openid, c2c=user_openid); 回调/文字兜底都校验, 防止别人代答 */
  ownerId: string;
  /** 允许作答的显式白名单集合（如 approval 授权题仅限主人白名单）；存在时优先于 ownerId 且 fail-closed */
  allowedIds?: Set<string>;
  /** 宿主附带的特殊提问意图（approval / plan-review 等） */
  intent?: QuestionIntent;
  /**
   * 抢答许可(2026-09-30 主人定): 卡片上多一个「🙋 我来回答」按钮，
   * **所有人都能点**，点一次即把回答权**转移**给点的人（`ownerId` 被改写），
   * 之后原 owner 与其他人再点都会被拒。
   * 用途：机器人把问题问错人 / 被问的人不在 / 想让"谁先看到谁答"的场景。
   * ⚠️ intent 特殊提问（尤其是 CUA 授权审批）强制禁用抢答。
   */
  claimable?: boolean;
  /** 是否已被抢走（抢到后置 true，第二个人再点会被明确拒绝） */
  claimed?: boolean;
  /** 抢答成功者 openid（仅用于回执文案「已被 XXX 抢到」） */
  claimedBy?: string;
  /** 是否多选(宿主给的 multiSelect) */
  multiSelect: boolean;
  /** 会话键 `scope:peerId`: 文字兜底据此判断"这条消息是不是在回答本问题" */
  peerKey: string;
  /** 同批问题共享的组(多问题时按组收集全部答案后统一 resolve) */
  group: PendingGroup;
  /** 本问题在该批中的序号(1 起; 文字兜底用 `#2 B` 指定) */
  index: number;
  /** 该批问题总数 */
  total: number;
  /** 发卡成功后记录的原地更新句柄（支持 cardUpdate 的平台用于结算/超时定格撤按钮） */
  cardRef?: string;
  deadlineAt: number;
}

/** 一批提问(一次 ask_user_question 的全部问题) —— 全部答完/超时后统一 resolve 宿主(阻塞档)或投递回会话(后台档) */
interface PendingGroup {
  /** 该批问题的 qid 顺序(resolve 时按此顺序出答案) */
  qids: string[];
  /** qid → 已收答案 */
  answers: Map<string, { selected: string[]; custom?: string; by?: string }>;
  resolve: (ans: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  /** 该批占用的 pending key(收尾清理用) */
  keys: string[];
  signal?: AbortSignal;
  onAbort?: () => void;
  /** 该批的问题项(后台档组装回执文案 / 超时回退要 question/header/intent) */
  items?: PendingItem[];
  /** 建题时所属会话 ID 快照：后台提问若期间发生 /new 换档，迟到答案不污染继任新会话 */
  originSessionId?: string;
  /** 整组结算原因（用于迟到发卡返回后补做超时/取消定格） */
  settledReason?: 'answered' | 'timeout' | 'abort' | 'dispose';
  /**
   * 发起该批提问的会话记录(结构化类型, 后台档事后投递用)。
   * agent.inject = 回合内安全插入; agent.followup = 唤醒新回合。
   */
  record?: {
    agent?: unknown;
    turnActive?: boolean;
    turnSenderId?: string;
    lastInboundAt?: number;
    /** 发起提问时的回复目标(带 msgId) —— 抢答补发卡片必须用它走被动回复通道 */
    //  ⚠️ scope 必须是 ReplyTarget['scope']（ChatScope 联合类型），不能写 string：
    //     673 行会把它直接当 ReplyTarget 传给 sendMarkdownWithKeyboard，写 string 就会 TS2345。
    replyTarget?: { scope: ReplyTarget['scope']; targetId: string; msgId?: string };
  };
  /** true = 后台档(async): 不 resolve 宿主, 答案改了投递回会话 */
  isAsync?: boolean;
  /** 幂等收尾保护（防超时/abort/作答竞态重复 resolve） */
  settled?: boolean;
}

/** Web 浮层看到的待办提问(去敏) */
export interface WebPendingQuestion {
  /** 唯一键 = qid:token(web 结算回传用) */
  key: string;
  question: string;
  header: string;
  detail: string;
  options: Array<{ label: string }>;
  deadlineAt: number;
}

/** 解析宿主传入的 intent 字段（结构宽松，不抛异常） */
function parseIntent(raw: unknown): QuestionIntent | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const kind = typeof obj.kind === 'string' ? obj.kind.trim() : '';
  if (!kind) return undefined;
  if (kind === 'approval') {
    const approve = typeof obj.approve === 'string' ? obj.approve : '';
    const reject = typeof obj.reject === 'string' ? obj.reject : '';
    const remRaw = obj.remember && typeof obj.remember === 'object' ? (obj.remember as Record<string, unknown>) : undefined;
    const remember = (remRaw && typeof remRaw.approve === 'string' && typeof remRaw.reject === 'string')
      ? { approve: remRaw.approve, reject: remRaw.reject }
      : undefined;
    const subRaw = obj.subject && typeof obj.subject === 'object' ? (obj.subject as Record<string, unknown>) : undefined;
    const subject = subRaw
      ? {
          ...(typeof subRaw.name === 'string' ? { name: subRaw.name } : {}),
          ...(typeof subRaw.icon === 'string' ? { icon: subRaw.icon } : {}),
        }
      : undefined;
    const dispRaw = obj.display && typeof obj.display === 'object' ? (obj.display as Record<string, unknown>) : undefined;
    const strMap = (v: unknown): Record<string, string> | undefined => {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
      const out: Record<string, string> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (typeof val === 'string') out[k] = val;
      }
      return Object.keys(out).length > 0 ? out : undefined;
    };
    const display = dispRaw
      ? {
          ...(strMap(dispRaw.question) ? { question: strMap(dispRaw.question) } : {}),
          ...(strMap(dispRaw.detail) ? { detail: strMap(dispRaw.detail) } : {}),
          ...(strMap(dispRaw.approve) ? { approve: strMap(dispRaw.approve) } : {}),
        }
      : undefined;
    return {
      kind: 'approval',
      approve,
      reject,
      ...(remember ? { remember } : {}),
      ...(subject ? { subject } : {}),
      ...(display ? { display } : {}),
    };
  }
  if (kind === 'plan-review') {
    return {
      kind: 'plan-review',
      approve: typeof obj.approve === 'string' ? obj.approve : '',
      ...(typeof obj.callId === 'string' ? { callId: obj.callId } : {}),
    };
  }
  return { ...obj, kind };
}

function isApprovalIntent(intent?: QuestionIntent): intent is QuestionIntentApproval {
  return intent?.kind === 'approval';
}

/** 取中文优先的展示文案（display.zh > display['zh-CN'] > 原文） */
function zhOr(map: Record<string, string> | undefined, fallback: string): string {
  const zh = map?.zh || map?.['zh-CN'] || map?.['zh-Hans'];
  return (zh && zh.trim()) ? zh.trim() : fallback;
}

/** 给 approval 题的选项补中文展示与样式（⚠️ 绝不修改原始 label，selected 仍回传原英文） */
function enrichOptions(rawOpts: Array<{ label: string }>, intent?: QuestionIntent): PendingOption[] {
  if (!isApprovalIntent(intent)) {
    return rawOpts.map((o) => ({ label: o.label }));
  }
  const zhApprove = zhOr(intent.display?.approve, '本会话允许');
  return rawOpts.map((o) => {
    const label = o.label;
    if (label === intent.approve) {
      return { label, displayLabel: zhApprove, buttonLabel: `✅ ${zhApprove}`, visitedLabel: `✓ ${zhApprove}`, style: 1 };
    }
    if (label === intent.reject) {
      return { label, displayLabel: '拒绝', buttonLabel: '❌ 拒绝', visitedLabel: '✓ 已拒绝', style: 0 };
    }
    if (intent.remember && label === intent.remember.approve) {
      return { label, displayLabel: '始终允许', buttonLabel: '🔓 始终允许', visitedLabel: '✓ 始终允许', style: 1 };
    }
    if (intent.remember && label === intent.remember.reject) {
      return { label, displayLabel: '始终拒绝', buttonLabel: '🚫 始终拒绝', visitedLabel: '✓ 始终拒绝', style: 0 };
    }
    return { label, displayLabel: label, buttonLabel: label, visitedLabel: label, style: 1 };
  });
}

/** 统一作答者权限校验：approval 用显式白名单 allowedIds（fail-closed）；普通题沿用 ownerId */
function isAllowedDecider(item: Pick<PendingItem, 'ownerId' | 'allowedIds'>, senderId: string): boolean {
  const s = String(senderId ?? '').trim();
  if (item.allowedIds && item.allowedIds.size > 0) {
    return s !== '' && item.allowedIds.has(s);
  }
  if (item.ownerId && s && s !== item.ownerId) return false;
  return true;
}

/** 卡片最多能放几个选项按钮（受 QQ 5×10=50 限制；带抢答行时留 1 行给抢答 → 4×10=40） */
function maxCardOptionsFor(item: Pick<PendingItem, 'claimable' | 'claimed' | 'intent'>): number {
  const hasClaim = !item.intent && Boolean(item.claimable && !item.claimed);
  return (hasClaim ? CARD_MAX_ROWS - 1 : CARD_MAX_ROWS) * CARD_MAX_COLS;
}

/**
 * 选项按钮 keyboard（遵守 QQ 实测上限 最多 5 行 × 每行 10 个 = 50 按钮）：
 *  - `intent.kind === 'approval'`：禁用抢答；按 2 列对称排版（2 选项 1×2、4 选项 2×2），蓝/灰框区分允许与拒绝；
 *  - 普通/plan-review：≤ 可用行数（4 或 5）保持每行 1 个竖排；超出时自动切多列网格（最多 10 列，
 *    超过 5 列时按钮宽度极窄仅显示单字符序号/字母，避免截断看不见），
 *    带抢答按钮时最多 4×10=40 选项 + 1 行抢答 = 正好 5 行（可覆盖全部 26 个 A~Z 选项）；
 *  - permission：私聊（c2c）统一 type=2（QQ 端不认 type=0），群聊按 allowedIds / ownerId 填 specify_user_ids。
 */
export function optionsKeyboard(item: PendingItem, token: string, ownerId?: string): { content: { rows: unknown[] } } {
  const isApproval = isApprovalIntent(item.intent);
  const hasClaim = !item.intent && Boolean(item.claimable && !item.claimed);
  const maxOptionRows = hasClaim ? CARD_MAX_ROWS - 1 : CARD_MAX_ROWS;
  const maxShown = maxOptionRows * CARD_MAX_COLS;
  const shown = item.opts.slice(0, maxShown);

  // ★ c2c(私聊)修复: QQ **私聊不下发 permission.type=0(指定用户)按钮** —— 客户端直接拦,
  //   点击连 INTERACTION_CREATE 都不产生(2026-10-16 实测)。私聊一律放成全员可点,
  //   点击人校验由 handleInteraction 的 allowedIds / ownerId 兜底。
  const isC2C = String(item.peerKey ?? '').startsWith('c2c:');
  const specifyIds = (item.allowedIds && item.allowedIds.size > 0)
    ? [...item.allowedIds]
    : (ownerId ? [ownerId] : []);
  const permission: Record<string, unknown> = (!isC2C && specifyIds.length > 0)
    ? { type: 0, specify_user_ids: specifyIds }
    : { type: 2 };

  const perRow = isApproval
    ? (shown.length <= 1 ? 1 : (shown.length <= 4 ? 2 : Math.min(CARD_MAX_COLS, Math.ceil(shown.length / maxOptionRows))))
    : (shown.length <= maxOptionRows ? 1 : Math.min(CARD_MAX_COLS, Math.ceil(shown.length / maxOptionRows)));
  const labelCap = isApproval
    ? 20
    : (perRow === 1 ? 24 : (perRow === 2 ? 16 : (perRow === 3 ? 12 : (perRow <= 5 ? 8 : 2))));

  const buttons = shown.map((opt, idx) => {
    const letter = LETTERS[idx] ?? String(idx + 1);
    // 每行超过 5 列（尤其是 6~10 列）时按钮宽度极窄，QQ 客户端会截断多字文案 → 只放单字母/数字序号，完整选项仍在正文列出
    const rawDisplay = (!isApproval && perRow > 5)
      ? letter
      : (opt.buttonLabel
        ? `${letter}. ${opt.buttonLabel}`
        : `${letter}. ${String(opt.displayLabel ?? opt.label ?? '')}`);
    const label = rawDisplay.slice(0, labelCap);
    const visitedLabel = String(opt.visitedLabel ?? label).slice(0, labelCap);
    const style = opt.style ?? 1;
    return {
      // ★ 2026-12-24 修复（Issue #165）：QQ 在按钮带 group_id 单选互斥时会对 rows.buttons.id 做更严格的长度/字符校验；
      //   若把 deep-ptc 等插件的超长带冒号 qid（如 dpt:card:task-confirm-3:3:0:decision）直接拼进 button.id，会被拒收
      //   "请求参数rows.buttons.id无效"。回调结算只看 action.data、不读 button.id，故 id 固定用短安全串并保留 group_id 互斥变灰。
      id: `q_${token}_${idx}`,
      // 单选互斥变灰（上游实测验证）：必须用固定短字符串，绝不能拼接长题号否则会被 QQ 平台拒收
      ...(!item.multiSelect ? { group_id: 'question' } : {}),
      render_data: { label, visited_label: visitedLabel, style },
      action: {
        type: 1,
        permission,
        data: `${BTN_PREFIX}${item.qid}:${token}:${idx}`,
        unsupport_tips: isApproval
          ? '按钮不可用时, 发 /答 A（对应选项字母）'
          : '按钮不可用时, 发 /答 A (或 /答 你的回答)',
      },
    };
  });

  const rows: Array<{ buttons: unknown[] }> = [];
  for (let i = 0; i < buttons.length; i += perRow) {
    rows.push({ buttons: buttons.slice(i, i + perRow) });
  }

  // ── 抢答按钮（2026-09-30 主人定；intent 特殊提问禁用）────────────────────
  let claimRow: { buttons: unknown[] } | undefined;
  if (hasClaim) {
    const claimLabel = '🙋 我来回答';
    claimRow = {
      buttons: [{
        id: `qc_${token}`,
        render_data: { label: claimLabel, visited_label: claimLabel, style: 1 },
        action: {
          type: 1,
          permission: { type: 2 },
          data: `${CLAIM_PREFIX}${item.qid}:${token}`,
          unsupport_tips: '按钮不可用时, 直接发 /答 A (或 /答 你的回答)',
        },
      }],
    };
    rows.unshift(claimRow);
  }

  // ── 官方 IM 原生 `<form>` 多选提问卡（飞书 Card 2.0 一次勾选提交；支持全部 26 项 A-Z，非表单平台自动忽略并回退 content.rows） ──
  const officialForm = (item.multiSelect && !isApproval && shown.length > 0 && shown.length <= 26)
    ? {
        ...(claimRow ? { auxRows: [claimRow] } : {}),
        form: {
          name: `qform_${token}`,
          fields: [
            ...shown.map((opt, idx) => {
              const letter = LETTERS[idx] ?? String(idx + 1);
              const disp = String(opt.displayLabel ?? opt.label ?? '').trim();
              return {
                kind: 'checkbox' as const,
                name: `opt_${idx}`,
                label: `${letter}. ${disp}`.slice(0, 120),
              };
            }),
            {
              kind: 'text' as const,
              name: 'custom',
              placeholder: '补充说明或自定义回答（可选）',
              maxLength: 300,
            },
          ],
          submit: {
            label: '✅ 提交选择',
            theme: 'primary' as const,
            actionData: `${FORM_PREFIX}${item.qid}:${token}`,
            permission,
            toast: '已收到提交',
          },
        },
      }
    : undefined;

  return {
    content: { rows },
    ...(officialForm ? { officialForm } : {}),
  };
}

/** 选项字母表(卡片正文用): `A. xxx` 一行一个, 列全 */
function optionsLines(opts: PendingOption[], from = 0): string[] {
  return opts.map((o, i) => {
    const letter = LETTERS[i] ?? String(i + 1);
    const disp = o?.displayLabel && o.displayLabel !== o.label
      ? `${o.displayLabel}（${o.label}）`
      : String(o?.label ?? '');
    return `${letter}. ${disp}`;
  }).slice(from);
}

/** 卡片/文字提示的正文 */
export function promptOf(item: PendingItem, timeoutMs: number, forCard: boolean): string {
  const sec = Math.ceil(timeoutMs / 1000);
  if (isApprovalIntent(item.intent)) {
    const subject = String(item.intent.subject?.name ?? '').trim();
    const title = subject ? `🔐 **需要操作授权 · 「${subject}」**` : '🔐 **需要操作授权**';
    const qText = zhOr(item.intent.display?.question, item.question);
    const dText = zhOr(item.intent.display?.detail, item.detail);
    const list = optionsLines(item.opts).map((l) => `  ${l}`).join('\n');
    const tip = forCard
      ? `⏱ ${sec} 秒内点下方按钮确认（超时将自动拒绝；点不动可发 \`/答 ${LETTERS[0] ?? 'A'}\`）`
      : `⏱ ${sec} 秒内回复 \`/答 ${LETTERS[0] ?? 'A'}\` 确认（超时将自动拒绝）`;
    return [title, qText, dText, list, tip].filter(Boolean).join('\n\n');
  }
  const headerText = item.intent?.kind === 'plan-review'
    ? (item.header ? `📋 ${item.header}` : '📋 方案评审')
    : item.header;
  const header = headerText ? `**${headerText}**\n\n` : '';
  const detail = item.detail ? `\n\n${item.detail}` : '';
  const seq = item.total > 1 ? `（第 ${item.index}/${item.total} 问）` : '';
  const ask = `${header}❓ **${item.question}**${seq}${detail}`;
  const list = optionsLines(item.opts).map((l) => `  ${l}`).join('\n');
  const maxShown = maxCardOptionsFor(item);
  const point = forCard && item.opts.length <= maxShown
    ? `⏱ ${sec} 秒内点下方按钮回答：`
    : `⏱ ${sec} 秒内回答：`;
  const tips = [
    `按钮点不动或想自己打字时, 用斜杠回答: \`/答 ${LETTERS[0] ?? 'A'}\`` + (item.multiSelect ? '（多选 `/答 A,C`）' : ''),
    item.total > 1 ? `多个提问并存用 \`/答 #${item.index} 你的选择\`` : '',
    item.opts.length > maxShown ? `选项超过 ${maxShown} 个, 第 ${maxShown + 1} 个起请用 \`/答 字母\` 选择` : '',
    '想自由回答: `/答 你的话`（原样转给 AI）',
  ].filter(Boolean).join('；');
  return `${ask}\n\n${list}\n\n${point}\n（${tips}）`;
}

/** 昵称 → openid 的解析器(群聊用; 数据源=本地群成员台账) */
export interface QuestionOwnerResolver {
  /** 昵称 → openid(命中才返回; 同名取最近发言者, 包含匹配要求唯一) */
  byName(name: string): string | null;
  /** 整段文本里唯一命中的成员昵称 → openid(没有任何 <@...> 标注时兜底用) */
  byText(text: string): string | null;
}

/** 取出文本里所有 `<@内容>` 标注(内容可能是 openid, 也可能是昵称) */
function atTokens(text: string): string[] {
  const out: string[] = [];
  for (const m of String(text || '').matchAll(/<@([^<>\n]{1,64})>/g)) {
    const v = String(m[1] ?? '').trim();
    if (v) out.push(v);
  }
  return out;
}

/** 识别平台用户 ID（兼容 QQ 32 位 openid、飞书 ou_/on_、Telegram/Discord 数字 ID 等） */
function looksLikeOpenid(s: string): boolean {
  return /^(?:[0-9A-Za-z]{32}|(?:ou|on|oc)_[0-9A-Za-z_-]{6,64}|\d{6,24})$/.test(s);
}

/**
 * 解析"这张提问卡片该谁回答"(按钮 permission.type=0 + specify_user_ids 显式指定人):
 *  ① 本次提问的 question/header 文本里的 `<@openid>` **或 `<@昵称>`** —— 显式指定(优先级最高)
 *  ①b 文本里没写任何 `<@...>` 标注、但**唯一**命中某位群成员的昵称 → 也算点名
 *  ② 最近真人 user/message 文本里的 `<@openid>`/`<@昵称>`: 取最后一个(提问目标句末; 前面常是 @bot 自己)
 *  ③ 消息发送者壳 [昵称 (openid)]
 *  ④ 兜底: 会话发起者 record.senderId
 * 注: 群投票/谁都能点可走 permission.type:2(owner 为空时 optionsKeyboard 已处理)。
 * 2026-09-24 增强(主人需求): 支持**昵称匹配** —— 不必手打 32 位 openid, 写 `<@某群友昵称>` 即可。
 */
function resolveCardOwner(
  record: { senderId: string; agent?: { session?: { events?: readonly unknown[] } } },
  inlineText?: string,
  resolver?: QuestionOwnerResolver,
): string {
  /** 标注内容 → openid: 是 openid 直接用; 是昵称则走台账匹配 */
  const fromToken = (tok: string): string | null => {
    if (looksLikeOpenid(tok)) return tok;
    return resolver?.byName(tok) ?? null;
  };
  // ① 提问文本里的点名 = 显式指定(id 或昵称写在 header/question 都算)
  if (inlineText) {
    const toks = atTokens(inlineText);
    for (let i = toks.length - 1; i >= 0; i--) {
      const hit = fromToken(toks[i]!);
      if (hit) return hit;
    }
    // ①b 没写 <@...> 标注时: 文本里唯一出现的成员昵称也算点名
    if (toks.length === 0) {
      const hit = resolver?.byText(inlineText) ?? null;
      if (hit) return hit;
    }
  }
  try {
    const evs = record.agent?.session?.events;
    if (Array.isArray(evs) && evs.length > 0) {
      const from = Math.max(0, evs.length - 60);
      for (let i = evs.length - 1; i >= from; i--) {
        const ev = evs[i] as { type?: string; data?: Record<string, unknown> } | undefined;
        if (!ev || ev.type !== 'user/message') continue;
        const data = ev.data && typeof ev.data === 'object' ? ev.data : (ev as unknown as Record<string, unknown>);
        const src = data.source as { kind?: string } | undefined;
        if (src && src.kind === 'plugin') continue;
        const content = Array.isArray(data.content) ? (data.content as Array<{ text?: string }>) : [];
        const text = content.map((b) => (b?.text ?? '')).join('\n');
        if (!text) continue;
        // ② 最近真人消息点名(取最后一个 @): openid 或昵称都认
        const toks = atTokens(text);
        for (let k = toks.length - 1; k >= 0; k--) {
          const hit = fromToken(toks[k]!);
          if (hit) return hit;
        }
        // ③ 消息发送者壳（兼容 QQ 32 位 openid 与飞书/Telegram/Discord 等官方 IM 用户 ID）
        const shell = text.match(/\[[^\]\n]*?\s*\(([A-Za-z0-9_-]{6,64})\)\]/);
        if (shell && looksLikeOpenid(shell[1]!)) return shell[1]!;
        return record.senderId;
      }
    }
  } catch { /* 解析失败回落 */ }
  return record.senderId;
}

/** 文字兜底的解析结果: 命中选项(可能多选) 或 自由文本 */
export type ParsedQuestionAnswer =
  | { kind: 'option'; indices: number[]; labels: string[] }
  | { kind: 'custom'; text: string };

/**
 * 把一条**文字回复**解析成对某问题的答案(2026-09-11 主人定的文字兜底):
 *   - 先去口语前缀(`选`/`选择`/`选：` 等);
 *   - 用 `,`/`，`/空格/`、`/`;` 切 token;
 *   - token 命中规则: ①单个字母 A-Z → 第 N 个选项 ②纯数字 1-26 → 第 N 个选项
 *     ③与该问题某个选项 label 完全相同(去空白/忽略大小写) → 那个选项;
 *   - 所有 token 都命中 → option(非多选时只取第一个);
 *   - 否则(含"自定义:xxx"这类) → custom, 原文透传给 AI。
 * @returns null = 这条不该当成答案(空文本)
 */
export function parseQuestionAnswer(raw: string, item: Pick<PendingItem, 'opts' | 'multiSelect'>): ParsedQuestionAnswer | null {
  const text = String(raw ?? '').trim();
  if (text === '') return null;

  const body = text.replace(/^(选|选择|选择：|选：|答|答案[:：]?)\s*/u, '').trim();
  if (body === '') return null;
  const norm = (s: string): string => s.replace(/\s+/gu, '').toLowerCase();

  // 先处理有效的单字母/纯数字位置选择（保卡片 A/B/1/2 顺序优先，例如选项为 [{label:'B'},{label:'A'}] 时 /答 A 选第 1 项）
  const bodyUp = body.toUpperCase();
  if (/^[A-Z]$/u.test(bodyUp)) {
    const pos = LETTERS.indexOf(bodyUp);
    if (pos >= 0 && pos < item.opts.length) {
      return { kind: 'option', indices: [pos], labels: [String(item.opts[pos]?.label ?? '')] };
    }
  }
  if (/^\d{1,2}$/u.test(body)) {
    const n = Number(body);
    if (n >= 1 && n <= item.opts.length) {
      return { kind: 'option', indices: [n - 1], labels: [String(item.opts[n - 1]?.label ?? '')] };
    }
  }

  // 再查整句是否完全匹配某个选项原文或中文展示名（支持带空格英文 label 如 "Allow for this session" / "Always allow"）
  const wholeIdx = item.opts.findIndex((o) => {
    const b = norm(body);
    return norm(String(o?.label ?? '')) === b || (o?.displayLabel ? norm(o.displayLabel) === b : false);
  });
  if (wholeIdx >= 0) {
    return { kind: 'option', indices: [wholeIdx], labels: [String(item.opts[wholeIdx]?.label ?? '')] };
  }

  const tokens = body.split(/[,，、;；\s]+/u).filter((t) => t !== '');
  if (tokens.length === 0) return null;

  const idxOf = (tok: string): number | null => {
    const up = tok.toUpperCase();
    // ① 单个字母: A=0, B=1 ...
    if (/^[A-Z]$/u.test(up)) {
      const i = LETTERS.indexOf(up);
      return i >= 0 && i < item.opts.length ? i : null;
    }
    // ② 纯数字: 1=0, 2=1 ...
    if (/^\d{1,2}$/u.test(tok)) {
      const n = Number(tok);
      return n >= 1 && n <= item.opts.length ? n - 1 : null;
    }
    // ③ 与选项文字或展示文案完全相同
    const t = norm(tok);
    const i = item.opts.findIndex((o) => norm(String(o?.label ?? '')) === t || (o?.displayLabel ? norm(o.displayLabel) === t : false));
    return i >= 0 ? i : null;
  };

  const indices: number[] = [];
  for (const tok of tokens) {
    const i = idxOf(tok);
    if (i === null) return { kind: 'custom', text }; // 有任何一个 token 不命中 → 整条当自由文本
    if (!indices.includes(i)) indices.push(i);
  }
  if (indices.length === 0) return { kind: 'custom', text };
  const picked = item.multiSelect ? indices : [indices[0]!];
  return { kind: 'option', indices: picked, labels: picked.map((i) => String(item.opts[i]?.label ?? '')) };
}

/**
 * 从同会话挂起问题中选出本次文字/斜杠回答对应的目标题（优先 approval 授权题，防止遗留后台普通题抢走 /答 A 或 #1）：
 *   - `#N xxx`：先在按 approval 优先排序的列表里找 index === N（approval 优先于普通题的 #N）
 *   - 不带 `#N`：按 approval 优先、其次 index 升序取第一题
 */
function selectTargetItem(
  items: PendingItem[],
  raw: string,
): { target?: PendingItem; body: string; wantIndex?: number } {
  const ordered = items.slice().sort((a, b) => {
    const pa = isApprovalIntent(a.intent) ? 0 : 1;
    const pb = isApprovalIntent(b.intent) ? 0 : 1;
    return pa !== pb ? pa - pb : a.index - b.index;
  });
  const seq = /^#\s*(\d{1,2})\s*([\s\S]*)$/u.exec(raw);
  if (seq) {
    const want = Number(seq[1]);
    const body = String(seq[2] ?? '').trim();
    return { target: ordered.find((p) => p.index === want), body, wantIndex: want };
  }
  return { target: ordered[0], body: raw };
}

export class QqUserQuestionsController {
  private readonly pending = new Map<string, PendingItem>();

  constructor(
    private readonly manager: SessionManager,
    private readonly sender: QQBotSender,
    private readonly logger: Logger,
    private readonly timeoutMsProvider: () => number,
    /**
     * 提问工作方式(现读, live 热更): 'async'=后台提问(默认, 不卡回合) / 'blocking'=旧行为(工具阻塞等答案)。
     * 见 config.questionsMode 与 docs §11.29。
     */
    private readonly modeProvider: () => 'async' | 'blocking' = () => 'async',
    /** openid → 昵称（2026-10-23 主人要求：回执显示谁答的要昵称，不是裸 openid）。拿不到就回落 openid。 */
    private readonly nameResolver?: (target: ReplyTarget, openid: string) => string,
    /**
     * 宿主 intent 特殊提问（如 CUA 电脑操作授权、plan-review）处理策略（现读 live 热更）：
     *   'blocking'     = 默认：强制阻塞等待人工确认（忽略 questionsMode='async'，绝不回占位答案）
     *   'auto-session' = 仅对 approval 类且主人亲自触发的回合自动回「本会话允许」；其余自动降级回 blocking
     *   'web-only'     = 不在 QQ 截胡，直接 next() 交还宿主原生 Web 浮层
     */
    private readonly intentModeProvider: () => IntentQuestionsMode = () => 'blocking',
  ) {}

  private safeAdminOwners(): string[] {
    try {
      const list = this.manager.adminOwners?.();
      if (!Array.isArray(list)) return [];
      return Array.from(new Set(list.map((x) => String(x ?? '').trim()).filter(Boolean)));
    } catch { return []; }
  }

  /**
   * 实时作答者权限校验（防 CWE-863 热撤权绕过）：
   * - 对特殊授权题（approval intent）：每次结算（按钮 / `/答` / 裸文字）均实时复核当前 `adminOwners()`，
   *   而非依赖发卡时的静态 `allowedIds` 快照；主人被热移除或白名单被清空时立即失效（fail-closed）；
   * - 对普通非授权提问：沿用 `isAllowedDecider()`（完整保留抢答转移 `ownerId` 语义）。
   */
  private isDeciderAuthorized(item: PendingItem, senderId: string): boolean {
    if (isApprovalIntent(item.intent)) {
      const s = String(senderId ?? '').trim();
      if (!s) return false;
      const liveOwners = this.safeAdminOwners();
      return liveOwners.includes(s);
    }
    return isAllowedDecider(item, senderId);
  }

  /**
   * 群成员昵称 → openid 解析器(2026-09-24 主人需求: 提问卡片支持"昵称匹配"指定收件人)。
   * 数据源 = 本地群成员台账 `{dataRoot}/表情包/group-members.jsonl`(在群里发过言/申请过入群的人);
   * 群聊之外、或台账里查不到 → 返回 undefined, 调用方按老逻辑回落(会话发起者)。
   * ⚠️ 从没发过言的人查不到(官方群成员列表接口未开放) —— 那种情况请照旧写 <@32位openid>。
   */
  private ownerResolverFor(record: { replyTarget?: { scope?: string; targetId?: string } }): QuestionOwnerResolver | undefined {
    try {
      const scope = record?.replyTarget?.scope;
      const gid = scope === 'group' ? String(record?.replyTarget?.targetId ?? '') : '';
      if (!gid) return undefined;
      const members = readGroupMembers(join(this.manager.dataRoot, '表情包'), gid);
      if (!Array.isArray(members) || members.length === 0) return undefined;
      const byName = (name: string): string | null => {
        const key = String(name ?? '').trim().replace(/^[＠@]+/u, '').trim();
        if (!key) return null;
        // 精确同名: 台账按最近发言倒序 → 第一个就是最近说话的那位
        const exact = members.filter((m) => m.name === key);
        const f = exact[0];
        if (f && f.mid) return f.mid;
        // 包含匹配: 必须唯一命中, 否则宁可不指定(避免绑错人)
        const part = members.filter((m) => typeof m.name === 'string' && m.name.length > 0 && m.name.includes(key));
        const p = part[0];
        if (part.length === 1 && p && p.mid) return p.mid;
        return null;
      };
      const byText = (text: string): string | null => {
        const hits = new Set<string>();
        for (const m of members) {
          const nm = String(m.name ?? '').trim();
          if (nm.length < 2 || !m.mid) continue;
          if (String(text ?? '').includes(nm)) hits.add(m.mid);
        }
        const arr = [...hits];
        return arr.length === 1 ? arr[0]! : null;
      };
      return { byName, byText };
    } catch { return undefined; }
  }

  /**
   * 宿主 user-questions/request 处理器。只 claim"会话可定位 + 每个问题都带选项"的场景;
   * 其余(无会话/无选项/选项过多/问题过多) → next() 交回宿主(Web UI 或原样)。
   * 多问题时依次发卡, 回答用 `#2 B` 指定; 全部答完或超时后一起回给宿主。
   */
  async request(
    req: { questions?: Array<Record<string, unknown>>; agent?: unknown; signal?: AbortSignal },
    next: () => Promise<unknown>,
  ): Promise<unknown> {
    const record = this.manager.findByAgent(req.agent as never);
    if (!record) return next();
    const questions = Array.isArray(req.questions) ? req.questions : [];
    if (questions.length === 0 || questions.length > MAX_QUESTIONS) return next();

    const parsed = questions.map((q) => {
      const raw = q as {
        id?: string; question?: string; detail?: string; header?: string;
        options?: Array<{ label: string; description?: string }>; multiSelect?: boolean;
        intent?: unknown;
      };
      const intent = parseIntent(raw?.intent);
      const rawOpts = (Array.isArray(raw?.options) ? raw.options : []).map((o) => ({ label: String(o?.label ?? '') }));
      return {
        qid: String(raw?.id ?? ''),
        question: String(raw?.question ?? ''),
        header: String(raw?.header ?? ''),
        detail: String(raw?.detail ?? ''),
        multiSelect: raw?.multiSelect === true,
        intent,
        opts: enrichOptions(rawOpts, intent),
      };
    });
    // 只有"每个问题都有选项且不超过上限"才接管 —— 否则答案形状与宿主期望不符, 交回 Web UI 更稳
    if (parsed.some((q) => q.qid === '' || q.opts.length === 0 || q.opts.length > MAX_OPTIONS)) return next();

    const hasIntent = parsed.some((q) => q.intent !== undefined);
    const isApproval = parsed.some((q) => isApprovalIntent(q.intent));
    const intentMode: IntentQuestionsMode = (() => {
      const m = this.intentModeProvider();
      return (m === 'auto-session' || m === 'web-only') ? m : 'blocking';
    })();

    // ── 宿主 intent 特殊提问分流（CUA 授权 / Plan Review）────────────────────
    if (hasIntent && intentMode === 'web-only') {
      this.logger.info(`[qq-questions] intent(${parsed.map((q) => q.intent?.kind ?? 'none').join(',')}) 按设置交回 Web 端处理`);
      return next();
    }

    const timeoutMs = Math.max(5000, this.timeoutMsProvider() || 120000);
    const token = Math.random().toString(36).slice(2, 8);
    const peerKey = `${record.replyTarget.scope}:${record.replyTarget.targetId}`;
    const isC2C = record.replyTarget.scope === 'c2c';
    // 飞书等官方 IM 私聊中 replyTarget.targetId 是聊天 ID（oc_xxx），真实用户 ID 是 record.senderId（ou_xxx）；
    // QQ 私聊中两者相同。鉴权时优先取真实用户 ID，并兼容旧式 targetId 登记。
    const c2cUser = String(record.senderId || record.replyTarget.targetId || '').trim();
    const c2cTarget = String(record.replyTarget.targetId || '').trim();

    let owner = '';
    let allowedIds: Set<string> | undefined;

    if (isApproval) {
      // ★ 安全硬约束（CUA 等高危操作授权）：绝不用 resolveCardOwner，绝不开抢答；
      //   无论群聊还是私聊，均严格仅认显式配置的主人白名单 groupAdmin.owners（对齐 commands/auth.ts）。
      //   注意：QQ 群聊的 member_openid 与私聊的 user_openid 命名空间不同，无法凭未入白名单的私聊 openid 推定为主人；
      //   未配置白名单或私聊对方不在白名单内 ⇒ fail-closed 交回宿主 Web 端审批。
      const adminOwners = this.safeAdminOwners();
      if (adminOwners.length === 0) {
        this.logger.warn('[qq-questions] 收到 approval 授权题但未配置 groupAdmin.owners，为防越权审批已交回 Web 端（请在群聊/私聊分别发 /bot-me 获取 openid 填入白名单）');
        return next();
      }
      // 若存在真实用户 ID（c2cUser），仅在 c2cUser 命中白名单时放行（防止白名单只含聊天 ID oc_xxx 时发出无法作答的死卡）；
      // 仅当 senderId 缺失时才回落 c2cTarget 核对。
      const c2cOwnerHit = c2cUser
        ? adminOwners.includes(c2cUser)
        : Boolean(c2cTarget && adminOwners.includes(c2cTarget));
      if (isC2C && !c2cOwnerHit) {
        this.logger.warn('[qq-questions] 私聊对方不在 groupAdmin.owners 内（注意：私聊 user_openid 与群 member_openid 不同，可在私聊发 /bot-me 加入白名单），approval 授权题已交回 Web 端');
        return next();
      }
      allowedIds = new Set(adminOwners);
      owner = isC2C ? (c2cUser || c2cTarget || adminOwners[0]!) : adminOwners[0]!;

      // 可选档位 auto-session：仅当本回合由白名单主人参与（record.turnSenderId 在白名单内），且每题都是有效 approval，
      // 才自动回「本会话允许」（绝不回 Always allow 避免永久写盘；路人/后台唤醒一律安全降级回 blocking）。
      const allApprovalValid = parsed.every((q) => {
        if (!isApprovalIntent(q.intent) || !q.intent.approve) return false;
        return q.opts.some((o) => o.label === (q.intent as QuestionIntentApproval).approve);
      });
      if (intentMode === 'auto-session' && allApprovalValid) {
        const turnSender = String(record.turnSenderId ?? '').trim();
        const callerAuthorized = Boolean(turnSender) && allowedIds.has(turnSender);
        if (callerAuthorized) {
          const answers = parsed.map((q) => ({
            id: q.qid,
            selected: [(q.intent as QuestionIntentApproval).approve],
          }));
          const subjects = parsed.map((q) => {
            const ap = q.intent as QuestionIntentApproval;
            return String(ap.subject?.name || zhOr(ap.display?.question, q.question)).trim();
          }).filter(Boolean).join('、');
          this.logger.info(`[qq-questions] approval 自动放行(仅本会话): qids=${parsed.map((q) => q.qid).join(',')} subject=${subjects}`);
          try {
            void this.sender.sendMarkdown(record.replyTarget, `🤖 已按设置自动放行（仅本会话）：${subjects || '操作授权'}`).catch(() => undefined);
          } catch { /* ignore */ }
          return { answers };
        }
        this.logger.info('[qq-questions] approval 触发源非白名单主人实时回合（路人/后台唤醒），auto-session 自动降级为 blocking 人工审批');
      }
      this.logger.info(`QQ approval-question deciders: ${adminOwners.map((x) => x.slice(0, 8) + '…').join(', ')}`);
    } else {
      // 卡片可点人: 从最近真人消息解析——被点名的最后一人(@)优先, 其次消息发送者壳, 回落会话发起者
      // (修复: 主人让 bot 问群友时, 卡片应绑被问者而不是 bot/主人, 否则被问者点卡片=无权限)
      owner = resolveCardOwner(record, parsed.map((q) => `${q.header} ${q.question}`).join(' '), this.ownerResolverFor(record));
      this.logger.info(`QQ question owner resolved: ${owner ? owner.slice(0, 8) + '…' : '(全员可点)'}`);
    }

    // ★ 2026-10-07 主人定: 普通提问默认走"后台提问"(async)；
    // ★ 2026-12-15 修复: 任何带 intent（CUA approval / plan-review 等）的提问**强制 blocking**，
    //   绝不回占位答案（否则 CUA 当 denied 结束，plan-review 会把占位文案当成用户修改意见喂给模型）。
    // ★ 2026-12-24 修复（Issue #165）: deep-ptc 等外部插件的决策镜像（qid 以 `dpt:` 开头）本身是挂在后台
    //   长等待的交互桥，不阻塞模型回合；若返回 async 占位 custom 文本会被上游直接当成“修订请求”撤回卡片，故强制 blocking。
    const isMirrorQuestion = parsed.some((q) => q.qid.startsWith('dpt:'));
    const isAsync = !hasIntent && !isMirrorQuestion && this.modeProvider() === 'async';
    // 先注册 pending(防按钮回调/文字回复先于 Promise 建立到达)
    let resolver: (v: unknown) => void = () => undefined;
    const answer = new Promise<unknown>((resolve) => { resolver = resolve; });
    const recSnap = record as unknown as { sessionId?: string; agent?: { session?: { id?: string } } };
    const originSessionId = String(recSnap.sessionId ?? recSnap.agent?.session?.id ?? '').trim() || undefined;
    const group: PendingGroup = {
      qids: parsed.map((q) => q.qid),
      answers: new Map(),
      resolve: resolver,
      timer: setTimeout(() => this.finishGroup(group, 'timeout'), timeoutMs),
      keys: [],
      signal: req.signal,
      isAsync,
      record: record as unknown as PendingGroup['record'],
      originSessionId,
    };
    if (req.signal) {
      group.onAbort = () => this.finishGroup(group, 'abort');
      try { req.signal.addEventListener('abort', group.onAbort, { once: true }); } catch { /* ignore */ }
    }

    const items: PendingItem[] = parsed.map((q, i) => {
      const key = `${q.qid}:${token}`;
      const item: PendingItem = {
        qid: q.qid, question: q.question, header: q.header, detail: q.detail,
        opts: q.opts, ownerId: owner,
        ...(allowedIds ? { allowedIds } : {}),
        ...(q.intent ? { intent: q.intent } : {}),
        multiSelect: q.multiSelect,
        peerKey, group, index: i + 1, total: parsed.length,
        // ── 抢答按钮（2026-09-30 主人定；intent 特殊提问强制禁用）──────────
        claimable: !hasIntent && parsed.length === 1,
        deadlineAt: Date.now() + timeoutMs,
      };
      group.keys.push(key);
      this.pending.set(key, item);
      return item;
    });
    group.items = items; // 后台档组装回执文案 / 超时回退要用

    // 依次发卡(多问题 = 多张卡, 各自带序号与字母表)
    let anyDelivered = false;
    for (const item of items) {
      try {
        const sent = await this.sender.sendMarkdownWithKeyboard(record.replyTarget, promptOf(item, timeoutMs, true), optionsKeyboard(item, token, owner));
        const cardRef = extractCardRefFromSendResult(sent);
        if (cardRef) {
          item.cardRef = cardRef;
          // 迟到发卡兜底：若发卡期间该题已作答/超时/取消，立即补做无按钮终态定格
          if (group.answers.has(item.qid)) {
            const ans = group.answers.get(item.qid)!;
            const shownParts: string[] = [];
            if (ans.selected.length > 0) {
              shownParts.push(...ans.selected.map((sel) => item.opts.find((o) => o.label === sel)?.displayLabel || sel));
            }
            if (ans.custom !== undefined && ans.custom !== '') shownParts.push(ans.custom);
            const shown = shownParts.join(' / ');
            void this.freezeQuestionCard(item, 'answered', shown).catch(() => undefined);
          } else if (group.settled && (group.settledReason === 'timeout' || group.settledReason === 'abort')) {
            void this.freezeQuestionCard(item, group.settledReason).catch(() => undefined);
          }
        }
        anyDelivered = true;
        this.logger.info(`QQ question sent: qid=${item.qid} opts=${item.opts.length} (${item.index}/${item.total})${item.intent ? ` intent=${item.intent.kind}` : ''}`);
      } catch (err) {
        if (isUncertainNetworkError(err)) {
          // 投递结果不确定（原卡片可能已送达平台）：记为已投递，不再补发重复纯文本或交回 Web 制造双界面
          anyDelivered = true;
          this.logger.warn(`QQ question card delivery uncertain (keeping pending without text resend): qid=${item.qid} err=${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
        this.logger.warn(`QQ question card failed: ${err instanceof Error ? err.message : String(err)}`);
        // 卡片明确失败 → 发纯文字选项清单; **保留 pending**(文字兜底能收答案)
        try {
          await this.sender.sendMarkdown(record.replyTarget, promptOf(item, timeoutMs, false));
          anyDelivered = true;
        } catch (err2) {
          this.logger.error(`QQ question fallback text failed: ${err2 instanceof Error ? err2.message : String(err2)} (qid=${item.qid})`);
        }
      }
    }
    // ★ intent 强阻塞提问若 QQ 卡片+纯文本全发失败（且期间未被 Web 浮层结算/取消）：
    //   清理 pending 并交还宿主 Web 原生弹窗，避免无处可批（对齐 qq-approval.ts 双保险）。
    if (hasIntent && !anyDelivered && !group.settled) {
      this.cancelGroupWithoutResolve(group);
      this.logger.warn('[qq-questions] intent 提问 QQ 卡片与纯文本均发送失败，已交还宿主 Web 兜底');
      return next();
    }
    if (isAsync) {
      // 后台提问: 立刻把"占位答案"交回宿主 —— 宿主 ask_user_question 工具随即返回,
      //   她的回合不被挂住, 可以继续和群友聊天/干活。
      // ⚠️ 占位文案必须写明"答案稍后自动送达 + 别重复发问", 否则她可能以为没人理而反复发卡。
      this.logger.info(`QQ question sent(后台 async): qids=${items.map((i) => i.qid).join(',')} 等待 ${Math.round(timeoutMs / 1000)}s`);
      return {
        answers: parsed.map((q) => ({
          id: q.qid,
          selected: [] as string[],
          custom: '（已发出提问卡片，正在等对方作答；答案稍后会自动送回来，你可以先继续手上的事，不要重复发问）',
        })),
      };
    }
    return answer;
  }

  /**
   * 入站文字兜底(2026-09-11 主人需求): 待答提问期间, 发起者发来的文字也算回答 ——
   *   命中选项(字母/序号/选项原文, 支持多选) → 选中结算;
   *   其它文字 → 作为自由回答(custom)透传给 AI。
   * 非本会话/非发起者/斜杠命令 → 不消费(交回正常入站链)。
   * @returns true = 消息已被提问逻辑消费(调用方不要再派发给 agent)
   */
  async handleInbound(
    msg: { kind?: string; peerId?: string; senderId?: string; content?: string; groupOpenid?: string },
    replyTarget: ReplyTarget,
  ): Promise<boolean> {
    if (extractQqNudge(msg)) return false;
    const scope: 'c2c' | 'group' = msg.kind === 'group' ? 'group' : 'c2c';
    const peerId = scope === 'group'
      ? (msg.groupOpenid ?? msg.senderId ?? '')
      : ((msg as { peerId?: string }).peerId ?? replyTarget.targetId ?? msg.senderId ?? '');
    const peerKey = `${scope}:${peerId}`;
    const text = String(msg.content ?? '').trim();
    if (text === '' || text.startsWith('/')) return false;

    const items = [...this.pending.values()].filter((p) => p.peerKey === peerKey);
    if (items.length === 0) return false;

    // 目标是哪一问: `#2 xxx` 指定第 2 问; 否则优先匹配 approval 授权题、再按序号升序
    const sender = String(msg.senderId ?? '');
    const { target, body } = selectTargetItem(items, text);
    if (!target || body === '') return false;
    // 只认目标卡片有权作答的人(approval 实时复核当前主人白名单; 普通题认 ownerId)
    if (!this.isDeciderAuthorized(target, sender)) return false;

    const parsedAnswer = parseQuestionAnswer(body, target);
    if (!parsedAnswer) return false;

    // ★ 复审修（CodeRabbit Major）：必须先同步 settleAnswer，再 await 发回执 ——
    //   避免 await receipt 挂起期间被 Web 浮层先结算后又被旧 target 覆盖。
    if (parsedAnswer.kind === 'option') {
      const shown = parsedAnswer.indices.map((i) => target.opts[i]?.displayLabel || target.opts[i]?.label || '').filter(Boolean);
      this.settleAnswer(target, { selected: parsedAnswer.labels, by: sender });
      await this.receipt(replyTarget, `已选择：${shown.join(' / ')}`);
      return true;
    }
    // ★ approval 授权题禁止把裸聊文字当 custom 结算（否则会被 CUA 直接判 denied）
    if (isApprovalIntent(target.intent)) return false;
    this.settleAnswer(target, { selected: [], custom: parsedAnswer.text, by: sender });
    await this.receipt(replyTarget, `已回复：${parsedAnswer.text}`);
    return true;
  }

  /**
   * 斜杠命令兜底入口(`/答` / `/ans`, 2026-09-11 主人定): 与 handleInbound 同一套解析与结算,
   * 但**不依赖消息在链上的位置** —— 命令层在 @门控之后、延迟聚合之上就执行完并 ctx.stop。
   * 为什么必须有它: 裸文字作答在群里被 mentionGate 拦下, 私聊/群消息又被 debounce 聚合层
   * 直接吞进 agent(那一层自己调 transport.handleInbound, 绕过 message 处理器), 实测无效;
   * 而以 `/` 开头的消息被 debounce 直放行(见 gateway/debounce.ts), 命令层随即处理。
   * @returns ok=false 时 msg 是给用户看的提示(命令层原样回执)
   */
  answerByText(args: { scope: 'c2c' | 'group'; peerId: string; senderId?: string; text: string }): { ok: boolean; msg: string } {
    const peerKey = `${args.scope}:${args.peerId}`;
    const raw = String(args.text ?? '').trim();
    if (raw === '') return { ok: false, msg: '没看到回答内容' };

    const items = [...this.pending.values()].filter((p) => p.peerKey === peerKey);
    if (items.length === 0) return { ok: false, msg: '当前没有待回答的提问(可能已超时或被撤回)。' };

    // `#2 xxx` 指定第 2 问; 否则优先匹配 approval 授权题、再按序号升序
    const sender = String(args.senderId ?? '');
    const { target, body, wantIndex } = selectTargetItem(items, raw);
    if (wantIndex !== undefined) {
      if (!target) return { ok: false, msg: `没有第 ${wantIndex} 个待答提问(当前共 ${items.length} 个)。` };
      if (body === '') return { ok: false, msg: '请在 #N 后面写上你的选择' };
    }
    if (!target) return { ok: false, msg: '当前没有待回答的提问。' };

    // 只认目标卡片有权作答的人(approval 实时复核当前主人白名单; 普通题认 ownerId)
    if (!this.isDeciderAuthorized(target, sender)) {
      return { ok: false, msg: isApprovalIntent(target.intent) ? '这项操作授权仅限主人审批哦~' : '这个问题不是问你的哦~' };
    }

    const parsedAnswer = parseQuestionAnswer(body, target);
    if (!parsedAnswer) return { ok: false, msg: '没看到回答内容' };
    const head = target.total > 1 ? `第 ${target.index}/${target.total} 问：` : '';
    if (parsedAnswer.kind === 'option') {
      this.settleAnswer(target, { selected: parsedAnswer.labels, by: sender });
      const shown = parsedAnswer.indices.map((i) => target!.opts[i]?.displayLabel || target!.opts[i]?.label || '').filter(Boolean);
      return { ok: true, msg: `${head}已选择：${shown.join(' / ')}` };
    }
    // ★ approval 授权题不支持自由文本：不结算、保留 pending，避免打错字直接被宿主判 denied
    if (isApprovalIntent(target.intent)) {
      return { ok: false, msg: '授权确认请点卡片按钮，或发 `/答 A`（对应选项字母），不支持自由文本。' };
    }
    this.settleAnswer(target, { selected: [], custom: parsedAnswer.text, by: sender });
    return { ok: true, msg: `${head}已回复：${parsedAnswer.text}` };
  }

  /** interaction 回调: data = q:<qid>:<token>:<idx> → 按选项 label 组 answer; 仅发起者本人可答 */
  async handleInteraction(
    event: unknown,
    replyTarget: ReplyTarget,
    onAckCode?: (code: InteractionAckCode) => void,
  ): Promise<boolean> {
    const e = event as {
      data?: {
        type?: number;
        resolved?: {
          button_data?: string;
          form_values?: Record<string, unknown>;
        };
      };
      group_member_openid?: string;
      user_openid?: string;
    };
    if (e?.data?.type !== 11) return false;
    const data = e.data.resolved?.button_data;
    if (!data || (!data.startsWith(BTN_PREFIX) && !data.startsWith(CLAIM_PREFIX) && !data.startsWith(FORM_PREFIX))) return false;

    /** 点击者 openid（群聊看 group_member_openid，私聊看 user_openid） */
    const presser = e.group_member_openid ?? e.user_openid ?? '';

    // ── 抢答分支（2026-09-30 主人定）：全员可点、先到先得，点击即转移回答权 ──
    //   带 `claimable` 的问题会多一个「🙋 我来回答」按钮（permission type=2 全员可点）。
    //   第一个人点 → 改写 item.ownerId 为他（此后选项回调与文字兜底都按新 owner 判），
    //   第二个人再点 → 只收到「已被 XXX 抢到」，不会误答。
    if (data.startsWith(CLAIM_PREFIX)) {
      // ★ 2026-12-24 修复（Issue #165）：qid 允许包含冒号（如 deep-ptc 的 dpt:card:task-confirm-3:3:0:decision），
      //   token 为无冒号短串，故从右侧切分出 qid 与 token。
      const claimRest = data.slice(CLAIM_PREFIX.length);
      const lastColon = claimRest.lastIndexOf(':');
      if (lastColon <= 0 || lastColon >= claimRest.length - 1) return false;
      const claimQid = claimRest.slice(0, lastColon);
      const claimToken = claimRest.slice(lastColon + 1);
      const item = this.pending.get(`${claimQid}:${claimToken}`);
      if (!item) {
        onAckCode?.(3);
        try { this.sender.sendMarkdown(replyTarget, '这个问题已经结束啦~').catch(() => undefined); } catch { /* ignore */ }
        return true;
      }
      if (!item.claimable) {
        onAckCode?.(4);
        try { this.sender.sendMarkdown(replyTarget, '该问题不支持抢答哦~').catch(() => undefined); } catch { /* ignore */ }
        return true;
      }
      if (!presser) return true;
      // 白名单（groupAdmin.owners，通常是主人）拥有【无限抢答权】：
      //   不受"只能抢一次"限制，任何时候都能把回答权拿回来（含从别的普通人手里拿回）。
      //   普通人则严格"先到先得、抢到即锁"。
      //   —— 2026-09-30 主人定。
      let isAdmin = false;
      try { isAdmin = this.manager.adminOwners().includes(presser); } catch { isAdmin = false; }
      // 已被别人抢走 → 普通人明确拒绝；白名单直接夺回
      if (item.claimed && item.ownerId && item.ownerId !== presser && !isAdmin) {
        onAckCode?.(3);
        try {
          this.sender.sendMarkdown(replyTarget, `手慢了～已经被 <@${item.ownerId}> 抢到啦`).catch(() => undefined);
        } catch { /* ignore */ }
        return true;
      }
      // 自己已经是 owner（重复点）→ 友好提示
      if (item.ownerId === presser) {
        onAckCode?.(3);
        try {
          this.sender.sendMarkdown(replyTarget, '你已经抢到啦，直接点下面的选项，或发 /答 A').catch(() => undefined);
        } catch { /* ignore */ }
        return true;
      }
      const tookOver = item.claimed && item.ownerId && item.ownerId !== presser;   // 白名单夺回
      // ★ 权限转移：改写 ownerId + 标记已抢；原 owner 与其他人此后都会被拒
      item.ownerId = presser;
      item.claimed = true;
      item.claimedBy = presser;
      this.logger.info(`QQ question claimed: qid=${item.qid} by=${presser.slice(0, 8)}…${isAdmin ? ' (admin)' : ''}${tookOver ? ' 夺回' : ''}`);
      try {
        await this.sender.sendMarkdown(
          replyTarget,
          tookOver
            ? `👑 <@${presser}>（主人）接管了回答权，请点下面的选项，或直接发 /答 A`
            : `✅ <@${presser}> 抢到了回答权，请点下面的选项，或直接发 /答 A（也可自由回答）`,
        );
      } catch { /* ignore */ }
      // 选项按钮的 permission 是"发送时烘焙"的、已发的卡片改不了 →
      // 必须补发一张绑新 owner 的卡片，抢到的人才能点选项。
      // ★ 2026-10-16 修复(私聊兜底结构性失效): 这里原来用交互事件推出的 replyTarget
      //   (只有 scope/targetId, **没有 msgId**) → 等于走"主动消息"通道, c2c 下受主动消息
      //   限制/被拒; 而 sendMarkdownWithKeyboard 失败是直接抛、没有 sendMarkdown 那套降级链,
      //   外层又是空 catch → 表现就是"点抢答只回一句抢到了, 永远不发新卡"。
      //   改用发起提问时记录的 record.replyTarget(带 msgId, 被动回复通道)。
      // 等待文本回执返回后必须复查该题仍未结算且仍在 pending，防止抢答更新覆盖已发生的超时/取消终态卡
      if (item.group.settled || item.group.answers.has(item.qid) || !this.pending.has(`${claimQid}:${claimToken}`)) {
        return true;
      }
      const reCardTarget = item.group.record?.replyTarget ?? replyTarget;
      try {
        const left = item.deadlineAt - Date.now();
        if (left <= 0 || item.group.settled || item.group.answers.has(item.qid)) return true;
        if (item.cardRef && this.sender.updateMarkdownCard && this.sender.supportsCardUpdate?.(reCardTarget)) {
          const upd = await this.sender.updateMarkdownCard(
            item.cardRef,
            reCardTarget,
            promptOf(item, left, true),
            optionsKeyboard(item, claimToken, item.ownerId),
            { fallback: 'send' },
          );
          if (upd.cardHandle || upd.messageId) {
            item.cardRef = upd.cardHandle || upd.messageId;
          }
        } else {
          const sent = await this.sender.sendMarkdownWithKeyboard(
            reCardTarget,
            promptOf(item, left, true),
            optionsKeyboard(item, claimToken, item.ownerId),
          );
          const nextRef = extractCardRefFromSendResult(sent);
          if (nextRef) item.cardRef = nextRef;
        }
        // 若在 await 补发/更新期间题目恰好通过文字/Web 作答、超时或取消，补做一次无按钮终态定格确保按钮不会复活
        if (item.cardRef) {
          if (item.group.answers.has(item.qid)) {
            const ans = item.group.answers.get(item.qid)!;
            const shown = ans.custom !== undefined && ans.custom !== ''
              ? ans.custom
              : ans.selected.map((sel) => item.opts.find((o) => o.label === sel)?.displayLabel || sel).join(' / ');
            void this.freezeQuestionCard(item, 'answered', shown).catch(() => undefined);
          } else if (item.group.settled && (item.group.settledReason === 'timeout' || item.group.settledReason === 'abort')) {
            void this.freezeQuestionCard(item, item.group.settledReason).catch(() => undefined);
          }
        }
      } catch (err) {
        // 不再静默: 补发失败必须留痕(私聊主动消息受限时这里会响)
        this.logger.warn(`QQ question re-card failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return true;
    }

    // ── 官方 IM `<form>` 多选表单提交分支（qf:<qid>:<token> + form_values） ──
    if (data.startsWith(FORM_PREFIX)) {
      const formRest = data.slice(FORM_PREFIX.length);
      const lastColon = formRest.lastIndexOf(':');
      if (lastColon <= 0 || lastColon >= formRest.length - 1) return false;
      const formQid = formRest.slice(0, lastColon);
      const formToken = formRest.slice(lastColon + 1);
      const item = this.pending.get(`${formQid}:${formToken}`);
      if (!item) {
        onAckCode?.(3);
        return false;
      }
      if (!this.isDeciderAuthorized(item, presser)) {
        onAckCode?.(4);
        const denyTip = isApprovalIntent(item.intent) ? '这项操作授权仅限主人审批哦~' : '这个问题不是问你的哦~';
        try { this.sender.sendMarkdown(replyTarget, denyTip).catch(() => undefined); } catch { /* ignore */ }
        return true;
      }

      const formValues = e.data?.resolved?.form_values;
      const pickedLabels: string[] = [];
      const pickedShown: string[] = [];
      if (formValues && typeof formValues === 'object') {
        for (let i = 0; i < item.opts.length; i += 1) {
          const v = formValues[`opt_${i}`];
          if (v === true || v === 'true' || v === 1 || v === '1') {
            const opt = item.opts[i];
            if (opt?.label) {
              pickedLabels.push(opt.label);
              pickedShown.push(opt.displayLabel || opt.label);
            }
          }
        }
      }
      const customText = typeof formValues?.custom === 'string' ? formValues.custom.trim() : '';
      if (pickedLabels.length === 0 && !customText) {
        onAckCode?.(3);
        try {
          this.sender.sendMarkdown(replyTarget, '请至少勾选一个选项，或填写自定义回答后再点提交～').catch(() => undefined);
        } catch { /* ignore */ }
        return true;
      }

      onAckCode?.(0);
      const shownParts = [...pickedShown, ...(customText ? [customText] : [])];
      const shownSummary = shownParts.join(' / ');
      const freezePromise = this.settleAnswer(
        item,
        {
          selected: pickedLabels,
          ...(customText ? { custom: customText } : {}),
          by: presser,
        },
        shownSummary,
      );
      if (!freezePromise) {
        try { this.sender.sendMarkdown(replyTarget, `已提交选择：${shownSummary}`).catch(() => undefined); } catch { /* ignore */ }
      } else {
        void freezePromise.then((res) => {
          if (!res || (!res.updated && res.mode !== 'uncertain')) {
            return this.sender.sendMarkdown(replyTarget, `已提交选择：${shownSummary}`);
          }
          return undefined;
        }).catch(() => undefined);
      }
      return true;
    }

    // ★ 2026-12-24 修复（Issue #165）：从右切分 q:<qid>:<token>:<idx>，允许 qid 本身含冒号
    const optRest = data.slice(BTN_PREFIX.length);
    const o2 = optRest.lastIndexOf(':');
    const o1 = o2 > 0 ? optRest.lastIndexOf(':', o2 - 1) : -1;
    const idxRaw = o2 > 0 ? optRest.slice(o2 + 1) : '';
    if (o1 <= 0 || o2 <= o1 + 1 || !/^\d+$/.test(idxRaw)) return false;
    const qid = optRest.slice(0, o1);
    const token = optRest.slice(o1 + 1, o2);
    const idx = Number(idxRaw);
    const key = `${qid}:${token}`;
    const item = this.pending.get(key);
    if (!item) {
      onAckCode?.(3);
      return false;
    }

    // 防别人代答: approval 实时复核当前主人白名单; 普通题认当前 ownerId（可能已被抢答改写）
    if (!this.isDeciderAuthorized(item, presser)) {
      onAckCode?.(4);
      const denyTip = isApprovalIntent(item.intent) ? '这项操作授权仅限主人审批哦~' : '这个问题不是问你的哦~';
      try { this.sender.sendMarkdown(replyTarget, denyTip).catch(() => undefined); } catch { /* ignore */ }
      return true;
    }
    onAckCode?.(0);

    const opt = item.opts[idx];
    const label = opt?.label ?? '';
    if (!label) return false;
    const shownLabel = opt?.displayLabel || label;
    // 先同步结算答案，再根据实际原地定格结果决定是否需要补发文本回执（明确失败/不支持时补发，uncertain 不重发卡片）
    const freezePromise = this.settleAnswer(item, { selected: [label], by: presser }, shownLabel);
    if (!freezePromise) {
      try { this.sender.sendMarkdown(replyTarget, `已选择：${shownLabel}`).catch(() => undefined); } catch { /* ignore */ }
    } else {
      void freezePromise.then((res) => {
        if (!res || (!res.updated && res.mode !== 'uncertain')) {
          return this.sender.sendMarkdown(replyTarget, `已选择：${shownLabel}`);
        }
        return undefined;
      }).catch(() => undefined);
    }
    return true;
  }

  /** 将已作答、超时或取消的提问卡片原地定格为无按钮终态卡（仅支持 cardUpdate 的渠道触发） */
  private freezeQuestionCard(
    item: PendingItem,
    status: 'answered' | 'timeout' | 'abort',
    shownAnswer?: string,
  ): Promise<{ updated: boolean; mode: string } | undefined> {
    const rt = item.group.record?.replyTarget as ReplyTarget | undefined;
    if (!item.cardRef || !rt || !this.sender.updateMarkdownCard || !this.sender.supportsCardUpdate?.(rt)) {
      return Promise.resolve(undefined);
    }
    const title = item.header || item.question || '提问';
    const md = status === 'answered'
      ? [
        `### ✅ ${title}`,
        '',
        item.question && item.question !== title ? item.question : '',
        '',
        `**已选择：** ${shownAnswer || '已提交'}`,
      ].filter((line, idx, arr) => line !== '' || (idx > 0 && arr[idx - 1] !== '')).join('\n')
      : status === 'abort'
        ? [
          `### ❎ ${title}（已取消）`,
          '',
          item.question && item.question !== title ? item.question : '',
          '',
          '关联任务已取消，提问按钮已关闭。',
        ].filter((line, idx, arr) => line !== '' || (idx > 0 && arr[idx - 1] !== '')).join('\n')
        : [
          `### ⏱ ${title}（已超时）`,
          '',
          item.question && item.question !== title ? item.question : '',
          '',
          '该提问已超过等待时间，按钮已关闭。',
        ].filter((line, idx, arr) => line !== '' || (idx > 0 && arr[idx - 1] !== '')).join('\n');
    return this.sender
      .updateMarkdownCard(item.cardRef, rt, md, undefined, { fallback: 'none' })
      .catch(() => ({ updated: false, mode: 'failed' }));
  }

  /** 回执(QQ 直发, 失败不影响结算) */
  private async receipt(replyTarget: ReplyTarget, text: string): Promise<void> {
    try { await this.sender.sendMarkdown(replyTarget, text); } catch { /* ignore */ }
  }

  /** 取消整组 pending 而不 resolve（用于双发送失败后把请求交还宿主 next()） */
  private cancelGroupWithoutResolve(group: PendingGroup): void {
    group.settled = true;
    clearTimeout(group.timer);
    if (group.signal && group.onAbort) {
      try { group.signal.removeEventListener('abort', group.onAbort); } catch { /* ignore */ }
    }
    for (const [k, v] of [...this.pending]) {
      if (v.group === group) this.pending.delete(k);
    }
  }

  /** 结算单个问题: 写进组, 该批全部答完 → 一次交回宿主（幂等：已结算过的题不覆盖） */
  private settleAnswer(
    item: PendingItem,
    ans: { selected: string[]; custom?: string; by?: string },
    shownAnswer?: string,
  ): Promise<{ updated: boolean; mode: string } | undefined> | undefined {
    const group = item.group;
    if (group.settled || group.answers.has(item.qid)) return undefined;
    for (const [k, v] of this.pending) {
      if (v === item) {
        this.pending.delete(k);
        break;
      }
    }
    group.answers.set(item.qid, ans);
    const displayAns = shownAnswer
      || (ans.custom !== undefined && ans.custom !== ''
        ? ans.custom
        : ans.selected.map((sel) => item.opts.find((o) => o.label === sel)?.displayLabel || sel).join(' / '));
    const rt = group.record?.replyTarget as ReplyTarget | undefined;
    const willFreeze = Boolean(item.cardRef && rt && this.sender.updateMarkdownCard && this.sender.supportsCardUpdate?.(rt));
    const freezePromise = willFreeze ? this.freezeQuestionCard(item, 'answered', displayAns) : undefined;
    if (group.answers.size >= group.qids.length) this.finishGroup(group, 'answered');
    return freezePromise;
  }

  /**
   * 该批提问收尾: 清定时器/监听 + 清理未答项的 pending + 按 qid 顺序组装宿主 answer。
   * 超时/取消时：approval 题显式回 `[intent.reject]`（fail-closed）；普通题给空答案 `selected: []`。
   */
  private finishGroup(group: PendingGroup, reason: 'answered' | 'timeout' | 'abort' | 'dispose' = 'answered'): void {
    if (group.settled) return;
    group.settled = true;
    group.settledReason = reason;
    clearTimeout(group.timer);
    if (group.signal && group.onAbort) {
      try { group.signal.removeEventListener('abort', group.onAbort); } catch { /* ignore */ }
    }
    for (const [k, v] of [...this.pending]) {
      if (v.group === group) this.pending.delete(k);
    }
    if ((reason === 'timeout' || reason === 'abort') && group.items) {
      for (const it of group.items) {
        if (!group.answers.has(it.qid)) {
          void this.freezeQuestionCard(it, reason).catch(() => undefined);
        }
      }
    }
    if (group.isAsync) {
      // 后台档: 宿主早就拿着占位答案往下走了 → 这里不再 resolve, 改成把真答案投递回会话
      this.deliverAnswers(group);
      return;
    }
    const autoRejectedApprovals: PendingItem[] = [];
    const timedOutPlanReviews: PendingItem[] = [];
    const answers = group.qids.map((qid) => {
      const a = group.answers.get(qid);
      if (!a) {
        const it = (group.items ?? []).find((x) => x.qid === qid);
        if (it && isApprovalIntent(it.intent) && it.intent.reject && it.opts.some((o) => o.label === (it.intent as QuestionIntentApproval).reject)) {
          autoRejectedApprovals.push(it);
          return { id: qid, selected: [it.intent.reject] };
        }
        if (it && it.intent?.kind === 'plan-review') {
          timedOutPlanReviews.push(it);
        }
        return { id: qid, selected: [] };
      }
      return a.custom === undefined
        ? { id: qid, selected: a.selected }
        : { id: qid, selected: a.selected, custom: a.custom };
    });
    // ★ 复审修（CodeRabbit Minor）：超时通知只列出实际未答且带有效 intent.reject 的审批项，不把已答题或普通题混进来
    if (reason === 'timeout' && group.record?.replyTarget) {
      if (autoRejectedApprovals.length > 0) {
        const subj = autoRejectedApprovals.map((it) => {
          const ap = it.intent as QuestionIntentApproval;
          return String(ap.subject?.name || zhOr(ap.display?.question, it.question)).trim();
        }).filter(Boolean).join('、');
        void this.receipt(group.record.replyTarget, `⏱ 授权请求已超时，已自动拒绝：${subj || '操作授权'}`);
      } else if (timedOutPlanReviews.length > 0) {
        void this.receipt(group.record.replyTarget, '⏱ 方案评审已超时，已自动取消。');
      }
    }
    group.resolve({ answers });
  }

  /**
   * 后台提问的答案投递(2026-10-07 主人定: "ai 可以等 qq 返回结果，期间还可以继续和群友对话"):
   *   把答案组装成一条 "[提问卡片·回执]" 消息送回她的会话 ——
   *     · 她还在回合里(忙) → `agent.inject`(不唤醒, 排到下个轮次边界, 与 debounce 插话同款通道);
   *     · 她已经空闲/回合结束 → `agent.followup` **唤醒**她接着处理(主人原话: "忙时插话、空闲唤醒")。
   *   投递后刷新 `lastInboundAt` 并置 `turnActive`(与真人消息同语义, "适配主动"据此判断最近有人在说话)。
   * 投递失败只记日志, 不影响 QQ 侧回执与结算(答案不会丢在磁盘上, 但也不会重投 —— 保留 pending 语义)。
   */
  private deliverAnswers(group: PendingGroup): void {
    const rec = group.record;
    if (!rec) return;
    // 防换档串话：后台提问发问后若该聊天已切到新会话（sessionId 变化），放弃向继任新会话注入旧题答案
    const curRec = rec as unknown as { sessionId?: string; agent?: { session?: { id?: string } } };
    const curSessionId = String(curRec.sessionId ?? curRec.agent?.session?.id ?? '').trim();
    if (group.originSessionId && curSessionId && curSessionId !== group.originSessionId) {
      this.logger.info(
        `[qq-questions] 跳过后台答案投递: 会话已切换 (${group.originSessionId.slice(0, 8)}… -> ${curSessionId.slice(0, 8)}…)`,
      );
      if (rec.replyTarget) {
        void this.receipt(rec.replyTarget, 'ℹ️ 原提问所属会话已切换，本次回答未写入新会话。');
      }
      return;
    }
    const qOf = (qid: string, i: number): string => {
      const it = (group.items ?? []).find((x) => x.qid === qid);
      return String(it?.header || it?.question || `问题${i + 1}`);
    };
    const lines = group.qids.map((qid, i) => {
      const a = group.answers.get(qid);
      const shown = !a
        ? '超时未答'
        : (() => {
            const parts: string[] = [];
            if (a.selected.length > 0) parts.push(a.selected.join(' / '));
            if (a.custom !== undefined && a.custom !== '') parts.push(a.custom);
            return parts.length > 0 ? parts.join(' / ') : '未选';
          })();
      let byTag = '';
            if (a?.by) {
              if (a.by === 'web') byTag = '（Web 浮层作答）';
              else {
                let nm = '';
                try { nm = this.nameResolver?.(rec.replyTarget as ReplyTarget, a.by) || ''; } catch { nm = ''; }
                byTag = nm && nm !== a.by ? '（由 ' + nm + ' 作答）' : '（由 <@' + a.by + '> 作答）';
              }
            }
      return `「${qOf(qid, i)}」→ ${shown}${byTag}`;
    });
    const text = `[提问卡片·回执] 你之前发出的提问有结果了(后台送达, 已标注实际作答人)：\n${lines.join('\n')}`;
    const agent = rec.agent as { inject?: (m: unknown) => void; followup?: (m: unknown) => void } | undefined;
    if (!agent) {
      this.logger.warn('[qq-questions] 答案投递失败: 该会话 agent 已不可用');
      return;
    }
    let msg: unknown;
    try {
      msg = createUserMessage({ content: [{ type: 'text' as const, text }], source: { kind: 'user' as const } });
    } catch (err) {
      this.logger.warn(`[qq-questions] 回执消息构造失败: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    try {
      // ★ 2026-12-06（审查 S-a）：这条路径**不经过** inbound / debounce，所以必须自己也自愈。
      //   否则 turnActive 卡死时，用户点「我来回答 / 确认」会被 inject 塞进一个**不存在的回合**
      //   ⇒ 答案没人消费、AI 永远不响应，而这条路径永远不会自愈（用户看到的是"点了没反应"）。
      if (healStuckTurn(rec as never)) {
        try { console.warn('[qq-questions] 卡死回合标记已自愈（turn/end 丢失？）'); } catch { /* ignore */ }
      }
      if (rec.turnActive === true && typeof agent.inject === 'function') {
        agent.inject(msg);
        this.logger.info('[qq-questions] 答案已投递(她正忙 → 插进当前回合)');
        return;
      }
      if (typeof agent.followup === 'function') {
        // 唤醒路径: 与真人入站同款(置 turnActive + 刷 lastInboundAt), outbound 的 turn/end 会复位
        rec.lastInboundAt = Date.now();
        const hostBusy = (rec as { turnDispatched?: boolean }).turnDispatched === true;
        // 提问卡片回执可能汇聚多名群友作答，新回合不继承上一回合发起者（fail-closed）
        if (!hostBusy) rec.turnSenderId = undefined;
        agent.followup(msg);
        markTurnDispatched(rec as never, Date.now(), { refresh: !hostBusy });
        this.logger.info('[qq-questions] 答案已投递(她空闲 → 唤醒处理)');
        return;
      }
      if (typeof agent.inject === 'function') {
        agent.inject(msg);
        this.logger.info('[qq-questions] 答案已投递(inject 兜底, 不唤醒)');
        return;
      }
      this.logger.warn('[qq-questions] 答案投递失败: agent 既无 inject 也无 followup');
    } catch (err) {
      this.logger.warn(`[qq-questions] 答案投递异常: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Web 浮层拉取待办问题列表（approval 题展示友好中文，结算仍回传宿主原始 label） */
  listPendingForWeb(): WebPendingQuestion[] {
    const out: WebPendingQuestion[] = [];
    for (const [key, p] of this.pending) {
      const ap = isApprovalIntent(p.intent) ? p.intent : undefined;
      const subj = ap ? String(ap.subject?.name ?? '').trim() : '';
      out.push({
        key,
        question: ap ? zhOr(ap.display?.question, p.question) : p.question,
        header: ap ? (subj ? `🔐 操作授权 · ${subj}` : '🔐 操作授权') : p.header,
        detail: ap ? zhOr(ap.display?.detail, p.detail) : p.detail,
        options: p.opts.map((o) => ({ label: o.displayLabel || o.label })),
        deadlineAt: p.deadlineAt,
      });
    }
    return out.sort((a, b) => a.deadlineAt - b.deadlineAt);
  }

  /** Web 浮层点选项: key + 选项下标 → 与 QQ 按钮同源结算(先到先得，selected 回传原 label) */
  decideByWeb(key: string, optIdx: number): { ok: boolean; msg: string } {
    const item = this.pending.get(key);
    if (!item) return { ok: false, msg: '该问题不存在或已过期' };
    const opt = item.opts[optIdx];
    const label = opt?.label;
    if (!label) return { ok: false, msg: '无效选项' };
    this.settleAnswer(item, { selected: [label], by: 'web' });
    return { ok: true, msg: `已选择：${opt.displayLabel || label}` };
  }

  dispose(): void {
    for (const group of new Set([...this.pending.values()].map((p) => p.group))) {
      if (group.isAsync) {
        // 后台档: 占位答案早已交回宿主 → 卸载/热重载时只需清 pending, 不再往会话里投递(agent 可能已在销毁)
        this.cancelGroupWithoutResolve(group);
        continue;
      }
      this.finishGroup(group, 'dispose');
    }
  }
}

// ── 按实例(ns)注册的提问控制器注册表 —— Web 提问浮层(settings-host 同源路由)经此读写 ──
const questionControllers = new Map<string, QqUserQuestionsController>();

export function registerQuestionController(ns: string, c: QqUserQuestionsController | undefined): () => void {
  if (c) {
    questionControllers.set(ns, c);
    return () => {
      if (questionControllers.get(ns) === c) questionControllers.delete(ns);
    };
  }
  questionControllers.delete(ns);
  return () => {};
}

/** 汇总所有实例的待办提问 */
export function listAllPendingQuestionsWeb(): Array<WebPendingQuestion & { ns: string }> {
  const out: Array<WebPendingQuestion & { ns: string }> = [];
  for (const [ns, c] of questionControllers) {
    for (const p of c.listPendingForWeb()) out.push({ ns, ...p });
  }
  return out.sort((a, b) => a.deadlineAt - b.deadlineAt);
}

/** 跨实例结算提问 */
export function decideQuestionByWebAny(key: string, optIdx: number): { ok: boolean; ns?: string; msg: string } {
  for (const [ns, c] of questionControllers) {
    const r = c.decideByWeb(key, optIdx);
    if (r.ok) return { ok: true, ns, msg: r.msg };
  }
  return { ok: false, msg: '该问题不存在或已过期' };
}

/**
 * 斜杠命令(`/答` / `/ans`)的结算入口: 按实例 ns 找到提问控制器 → 把文字当答案结算(2026-09-11 主人定)。
 * 命令层在 @门控之后、延迟聚合之上执行, 是**唯一可靠**的用户文字作答通道
 * (裸文字在群里被 mentionGate 拦、私聊被 debounce 聚合层直接吞进 agent, 实测无效)。
 */
export function answerPendingQuestionByText(args: {
  ns?: string;
  scope: 'c2c' | 'group';
  peerId: string;
  senderId?: string;
  text: string;
}): { ok: boolean; msg: string } {
  const ns = String(args.ns ?? '').trim();
  const c = ns !== ''
    ? questionControllers.get(ns)
    : (questionControllers.size === 1 ? [...questionControllers.values()][0] : undefined);
  if (!c) return { ok: false, msg: `提问控制器未注册(ns=${ns || '(未指定)'})` };
  return c.answerByText({ scope: args.scope, peerId: args.peerId, senderId: args.senderId, text: args.text });
}
