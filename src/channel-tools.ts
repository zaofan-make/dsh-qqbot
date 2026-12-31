/**
 * channel-tools.ts — QQ 通道工具插件(send_media / recall_message)
 *
 * 标准 dsh-tool 插件：由 dsh-qqbot 在 QQ 会话的 setup 事务内(agentCtx)装载，
 * 因此只对 QQ 会话可见；任意 preset 走 QQ 都会带上；web 会话不经过 setup → 没有。
 *
 * 铁律：@deepseek-ai/dsh-tools 只经 peerDependencies 由宿主解析，本文件不得被
 * 复制进共享 node_modules，也不得在 dependencies 里自带 dsh-tools(避免双包)。
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import {
  beginAgentRegistryMount,
  canUseAgentRegistry,
  ensureAgentToolRegistry,
  getAgentToolRegistry,
  isLatestAgentRegistryMount,
  loadAgentToolRegistryCtor,
  peekAgentToolRegistryCtor,
  probeToolVisibility,
  visibleToolNamesSyncFirst,
  type AgentToolRegistryLike,
} from './features/tool-visibility.js';
import type { ImQQBotConfig, ToolScope, DockTabCap } from './config.js';
import { rootOf } from './shared/root-ctx.js';
import { formatOtherBotLabel } from './shared/bot-attribution.js';
import { uploadMarkdownImage, listMarkdownImages, deleteMarkdownImage } from './features/md-media.js';
import { setMaterialTargetFactory } from './features/md-media-rewrite.js';
import type { Context } from '@deepseek-ai/cordis';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, dirname, resolve } from 'node:path';
import { dshHomePath, resolveProfileName } from './shared/utils.js';
import { writeTextAtomic } from './shared/debounced-json.js';
import { nsPathsOf } from './features/ns-guard.js';
import { isContradictoryReplyFalse } from './shared/reply-gate-reason.js';
import { dataRootOf } from './gateway/data-root.js';
import type { SessionManager } from './session/session-manager.js';
import { WEB_DIRECT_ACTOR, normalizeOwners, sessionIdOf } from './session/web-direct.js';
import type { QQBotSender } from './transport/outbound-buffer.js';
import { getStickerStore } from './features/sticker-store.js';
import { autoTagImage } from './features/sticker-tagger.js';
import { isStickerGateDenied } from './features/sticker-gate.js';
import { getScheduleStore } from './features/schedule-store.js';
import { clampTextWaitMs } from './features/text-wait.js';
import { switchOutboundMode } from './features/outbound-mode-switch.js';
import { loadExtensionTools } from './features/extension-store.js';
import {
  isPersistableExtToolName,
  readSessionExtGrants,
  recordSessionExtDisable,
  recordSessionExtEnable,
} from './features/ext-grant-store.js';
import { diagWrite } from './shared/diag.js';
import { builtinMountGen, bumpBuiltinMountGen } from './shared/mount-gen.js';
// 对外仍从本模块导出（session-manager 等历史 import 路径不变）
export { builtinMountGen, bumpBuiltinMountGen };
import { makeExtCaps } from './features/ext-capabilities.js';
import { createQqChannelInfo, probeOfficialChannelInfo, type ChannelInfo } from './features/channel-capabilities.js';
import { verifyHuman, groupRegistryPath, type PanelRecord } from './api/group-admin.js';
import { buildPanelGuidePrompt, getCommandCatalog, isValidPanelListResult } from './features/panel-manager.js';
import { readGroupMembers } from './features/chat-ledger.js';
import type { MsgKind } from './features/msg-history.js';
import { readMsgHistory, latestMsgHistory, findMsgHistoryByIds, historyDebug, latestGroupId } from './features/msg-history.js';
import * as broadcastQueue from './features/broadcast.js';
import { wakeSessionAgent, safeAppendUserMessage } from './features/group-hub.js';
import { managersOf, findManagerByPeer, findManagerBySessionId } from './features/session-registry.js';
// botplay 自定义事件(2026-10-05): 面板出口转发(status/reload) —— host 半边只能经本文件拿到 controller
import { botplayExtStatus as botplayExtStatusOf, reloadBotplayExt as reloadBotplayExtOf } from './features/botplay.js';
import { handleInbound } from './transport/inbound.js';
import { getQuote } from './features/quote-cache.js';
import {
  appendMemoLine,
  bindMemoAlias,
  deleteMemo,
  listMemos,
  lookupLedgerNames,
  readMemo,
  resolveMemoKey,
  USER_ID_LIKE_RE,
} from './features/people-memo.js';
import { stickerDirOf } from './gateway/data-root.js';
import {
  loadQunCookie, saveQunCookie, qunLoginStart, qunLoginPoll, qunLoginPending,
  qunGroups, qunResolveGc, qunMembers, qunKick,
} from './features/qun-admin.js';
import {
  qunBrowserLoginStart, qunBrowserLoginWait, qunLoginSessionAlive,
} from './features/qun-login.js';
import {
  appendMemo as appendContextMemo, clearMemo as clearContextMemo, deleteMemo as deleteContextMemo,
  editMemo as editContextMemo, listMemo as listContextMemo,
} from './features/context-memo.js';
import { downloadOfficialImMedia } from './im-bridge/media.js';
import type { ImServiceLike } from './im-bridge/types.js';

const RECALL_WINDOW_MS = 120_000;
const RECALL_ADMIN_DEFAULT_MINUTES = 10;
const RECALL_ADMIN_MAX_MINUTES = 7 * 24 * 60;
const RECALL_SEARCH_DEFAULT_LIMIT = 20;
const RECALL_SEARCH_MAX_LIMIT = 50;
const RECALL_BATCH_MAX = 20;
const RECALL_REF_TTL_MS = 5 * 60_000;
const RECALL_REF_MAX_ENTRIES = 500;
const RECALL_REF_PREFIX = 'rc_';

type RecallCandidateRec = { me?: boolean; bot?: boolean; s: string; n: string; k: MsgKind; x: string; msgId: string; t?: number };
type BotRecallRole = 'admin' | 'member' | 'unknown';

async function resolveBotRecallRole(
  client: {
    peekBotState?: (gid: string) => { member_role?: string } | undefined;
    getBotState?: (gid: string) => Promise<{ ok: boolean; data?: { member_role?: string } }>;
  },
  gid: string,
): Promise<BotRecallRole> {
  try {
    const cached = client.peekBotState?.(gid);
    let role = String(cached?.member_role ?? '').trim().toLowerCase();
    if (!role && typeof client.getBotState === 'function') {
      const res = await client.getBotState(gid);
      if (res?.ok && res.data?.member_role) {
        role = String(res.data.member_role).trim().toLowerCase();
      }
    }
    if (role === 'admin' || role === 'owner') return 'admin';
    if (role === 'member') return 'member';
  } catch { /* 查状态失败时交由平台 API 裁决 */ }
  return 'unknown';
}

function resolveRecallWindow(
  role: BotRecallRole,
  rawWithinMinutes: unknown,
): { withinMs: number | undefined; label: string; restrictedSelfOnly: boolean } {
  if (role === 'member') {
    return {
      withinMs: RECALL_WINDOW_MS,
      label: '最近 2 分钟（非管理员仅可撤回自己 2 分钟内消息）',
      restrictedSelfOnly: true,
    };
  }
  if (role === 'admin') {
    if (typeof rawWithinMinutes === 'number' || (typeof rawWithinMinutes === 'string' && rawWithinMinutes.trim() !== '')) {
      const n = Number(rawWithinMinutes);
      if (Number.isFinite(n) && n === 0) {
        return { withinMs: undefined, label: '全部 7 天台账', restrictedSelfOnly: false };
      }
      if (Number.isFinite(n) && n > 0) {
        const mins = Math.min(RECALL_ADMIN_MAX_MINUTES, Math.max(1, Math.trunc(n)));
        return { withinMs: mins * 60_000, label: `最近 ${mins} 分钟`, restrictedSelfOnly: false };
      }
    }
    return {
      withinMs: RECALL_ADMIN_DEFAULT_MINUTES * 60_000,
      label: `最近 ${RECALL_ADMIN_DEFAULT_MINUTES} 分钟`,
      restrictedSelfOnly: false,
    };
  }
  return { withinMs: RECALL_WINDOW_MS, label: '最近 2 分钟', restrictedSelfOnly: false };
}
type RecallRefEntry = { dataRoot: string; gid: string; msgId: string; rec: RecallCandidateRec; expiresAt: number };
const RECALL_REF_STORE_KEY = Symbol.for('im-qqbot.recallRefStore');
/** 进程级共享候选引用表（跨单工具热重挂与 ?hot= 热刷保持一致；每条严格绑定 dataRoot + gid） */
const recallRefStore: Map<string, RecallRefEntry> = (() => {
  const g = globalThis as unknown as Record<symbol, Map<string, RecallRefEntry> | undefined>;
  let m = g[RECALL_REF_STORE_KEY];
  if (!m) {
    m = new Map<string, RecallRefEntry>();
    g[RECALL_REF_STORE_KEY] = m;
  }
  return m;
})();

function pruneRecallRefs(now: number): void {
  for (const [k, v] of recallRefStore) {
    if (now >= v.expiresAt) recallRefStore.delete(k);
  }
}

function issueRecallRef(dataRoot: string, gid: string, rec: RecallCandidateRec): string {
  const now = Date.now();
  pruneRecallRefs(now);
  let token = '';
  do {
    token = `${RECALL_REF_PREFIX}${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  } while (recallRefStore.has(token));
  recallRefStore.set(token, { dataRoot, gid, msgId: rec.msgId, rec, expiresAt: now + RECALL_REF_TTL_MS });
  while (recallRefStore.size > RECALL_REF_MAX_ENTRIES) {
    const oldest = recallRefStore.keys().next();
    if (oldest.done) break;
    recallRefStore.delete(oldest.value);
  }
  return token;
}

function resolveRecallRef(token: string, dataRoot: string, gid: string): RecallRefEntry | undefined {
  const entry = recallRefStore.get(token);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    recallRefStore.delete(token);
    return undefined;
  }
  if (entry.dataRoot !== dataRoot || entry.gid !== gid) return undefined;
  return entry;
}

/** 仅供单测清理模块级候选引用表 */
export function _clearRecallRefsForTest(): void {
  recallRefStore.clear();
}

function maskIdentity(id: string): string {
  const s = String(id ?? '').trim();
  if (!s) return '未知发送者';
  return s.length <= 6 ? `…${s}` : `…${s.slice(-6)}`;
}

function formatSenderLabel(m: { s?: string; n?: string; me?: boolean; bot?: boolean }): string {
  if (m.me === true || m.s === 'self') return '你';
  if (m.bot === true) return formatOtherBotLabel(m.n, m.s);
  const nick = String(m.n ?? '').trim();
  const sid = String(m.s ?? '').trim();
  if (nick && nick !== sid && !/^[0-9A-Za-z]{20,}$/u.test(nick)) return nick;
  return maskIdentity(sid);
}

/** 诊断日志路径: 默认关闭; 需要排查时设环境变量 QQBOT_DIAG_FILE 指向日志文件 */
const DIAG_FILE = process.env.QQBOT_DIAG_FILE || '';
/** 大文件异步发送阈值: 本地文件 >= 5MB 时走后台任务(SDK 分片上传耗时, 避免阻塞 LLM 回合) */
const FILE_ASYNC_MIN = 5 * 1024 * 1024;
/** 等回合空闲的最长时间(ms); 与 QQ 入站 debounce 排队/group-hub safeAppend 同款语义 */
const TURN_WAIT_MS = 60_000;
let bgSeq = 0;
function fmtMB(n: number): string { return (n / 1048576).toFixed(1) + 'MB'; }
/** 从 exec 取 logger(ctx.logger), 拿不到用 console 兜底(类型兼容 Logger) */
function loggerLike(exec: { agent?: unknown }): import('./types.js').Logger {
  try {
    const a = exec.agent as { ctx?: { logger?: import('./types.js').Logger } } | undefined;
    if (a?.ctx?.logger) return a.ctx.logger;
  } catch { /* 忽略 */ }
  const c = console;
  return {
    info: (m: string, ...args: unknown[]) => c.info(m, ...args),
    warn: (m: string, ...args: unknown[]) => c.warn(m, ...args),
    error: (m: string, ...args: unknown[]) => c.error(m, ...args),
    debug: (m: string, ...args: unknown[]) => c.debug(m, ...args),
  };
}
/**
 * 把后台任务结果作为 user/message 写回会话(不唤醒, 与入群申请通知同款; 失败静默)。
 * 🔒 回合安全(主人硬约束 2026-09-09): LLM 回合进行中严禁 session.append(拆散 tool_calls 坏记录),
 *    先 agent.whenIdle() 等回合结束再写(与 QQ 入站 debounce 排队同款); 无 whenIdle/超时放弃。
 */
async function notifySession(agent: unknown, text: string): Promise<void> {
  try {
    const a = agent as { whenIdle?: () => Promise<void>; session?: { append?: (t: string, d: unknown, o?: unknown) => unknown } };
    const session = a?.session;
    if (!session || typeof session.append !== 'function') return;
    if (typeof a.whenIdle === 'function') {
      try {
        await Promise.race([a.whenIdle(), new Promise((r) => setTimeout(r, TURN_WAIT_MS))]);
      } catch { /* whenIdle 超时/异常 → 放弃写回(不坏记录) */ }
    }
    session.append('user/message', {
      id: 'bg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
      role: 'user',
      content: [{ type: 'text', text: text }],
      source: { kind: 'user' },
    }, { surfaceOp: 'append' });
  } catch { /* 通知失败不影响发送结果 */ }
}
function diag(line: string): void {
  if (!DIAG_FILE) return;
  try { appendFileSync(DIAG_FILE, `${new Date().toISOString()} ${line}\n`); } catch { /* ignore */ }
}

/**
 * 扩展工具注册诊断（排查"扩展没进工具列表"用）。
 *
 * ⚠️ 2026-10-04 修补：原来是**无脑 append、无上限无轮转** —— 实测在用户 C 盘长到了 **28.4 MB** ✗
 *   现在超过 2 MB 就先截断、只留尾部 512 KB 再追加：诊断还在，垃圾没了。
 */
function extDiag(line: string): void {
  // ★ 2026-10-06 收口：改走统一诊断底座（默认关 / 2MB 上限 / 自动轮转）。
  diagWrite('qqbot-ext-diag', line);
}

/** qqChannel service 形状：由 dsh-qqbot 在 QQ 会话 ctx 上 provide */
export interface QQChannel {
  manager: SessionManager;
  sender: QQBotSender;
}

export const name = 'qqbot-channel-tools';
// ⚠️ 2026-10-02 事故：曾在此加 "systemPrompt" —— 但**宿主未提供该服务**，cordis 会一直等它，
//   插件报 "never started" ⇒ 所有钩子永不注册 ⇒ 群守则/小传/智能提示/工具刷新全部失效。
//   那条 systemPrompt 通道已废弃（提示现并入群守则 body 走 pre-step），故只声明 tools。
export const inject = ['tools'];

/**
 * 运行时按当前执行 agent 解析 qqChannel service。
 * 解析顺序: ①exec.agent.ctx.get('qqChannel')(agent ctx, setup 时 provide);
 * ②全局桥 channelBridge(bootstrap 直接注入 manager+sender)——不依赖 setup/provide,
 *   防止 setup 未执行/竞态导致"不是 QQ 会话"误判(线上踩坑: 重启后 setup 未跑到)。
 */
let channelBridges: QQChannel[] = [];

/** 全局懒扫节流（2026-10-10）：ensureExtToolsGlobal 挂在"每 step 都触发"的钩子上，别每次都扫盘 */
let lastExtGlobAt = 0;

/**
 * **插件 apply 时的 ctx** —— 普通扩展工具（apply 里的 `ctx.tools.register`）就注册在它上面，
 * 所以只有 QQ 会话（插件的子 agent）继承得到，非 QQ 会话看不见。
 *
 * ★★ 2026-10-31（主人第三次纠正，要求"详查到底怎么注册的"）：
 *   `expose:'all'` 以前注册到的是 **session-manager 传进来的 this.ctx**（中途还试过 `ctx.root`
 *   和 `ctx.get('tools')`），跟"普通工具那个 ctx"根本不是同一个作用域对象 ⇒ 怎么改都还是全局可见。
 *   现在统一用这个记下来的 apply ctx，与普通工具**同一个对象**。
 */
let pluginApplyCtx: unknown = undefined;

/**
 * expose:'all' 全局注册的**专用诊断**（2026-10-10 排查用）。
 * ⚠️ 无条件写：不走 diagWrite/diagLog 那套（那套默认关，害我以为"没跑"，其实是"没记"）。
 * 行程：~/.dsh/qqbot-extglob.log —— 定位完可整段删。
 */
function extGlobDiag(line: string): void {
  // ★ 2026-10-10 主人提醒（人家的疏忽）：**不该再有"无条件写自有文件"的日志** ——
  //   别的用户不需要它，而且没有轮转会一直吃盘（1.7.3 就为这个还过债）。
  //   现在改走统一诊断底座：受设置页 ⑤「诊断日志落盘」开关控制（**默认关**）、2MB 自动轮转、只留 1 份旧档。
  //   ⇒ 需要排查时把那个开关打开即可，平时一个字节都不写。
  diagWrite('qqbot-extglob', line);
}

/** 工作区标识兜底：cwd 末级目录名（清洗后）。仅在实例没配 preset 时使用 */
function workspaceTagOf(cwd: string | undefined): string {
  const base = String(cwd ?? '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
  const asciiOnly = base.replace(/[^A-Za-z0-9_-]+/g, ''); if (asciiOnly.length >= 2) return asciiOnly.toLowerCase().slice(0, 24); let hsh = 0; const srcT = String(cwd ?? base); for (let i = 0; i < srcT.length; i++) hsh = (hsh * 31 + srcT.charCodeAt(i)) | 0; return 'ws' + Math.abs(hsh).toString(36).slice(0, 6);
}

/** 某实例的标识：优先**人设 id**（config.preset），没配才回落工作区目录名 */
export function instanceTagOfManager(m: unknown): string {
  const cfg = (m as { config?: { preset?: string } } | undefined)?.config;
  const p = String(cfg?.preset ?? '').trim();
  return p || workspaceTagOf((m as { cwd?: string } | undefined)?.cwd);
}

/** 按标识找人设实例的通道桥（先查全局桥，再退会话注册表） */
function findChannelByTag(tag: string): { manager?: unknown; sender?: unknown } | undefined {
  if (!tag) return undefined;
  for (const b of channelBridges) {
    if (b?.manager && instanceTagOfManager(b.manager) === tag) return { manager: b.manager, sender: (b as { sender?: unknown }).sender };
  }
  try {
    for (const m of managersOf()) {
      if (instanceTagOfManager(m) === tag) {
        const b = channelBridges.find((x) => x.manager === m) as { sender?: unknown } | undefined;
        return { manager: m, sender: b?.sender };
      }
    }
  } catch { /* ignore */ }
  return undefined;
}

/**
 * 构造"人设 / 工作区的 QQ 账号包"（expose:'all' 专用；非 QQ 会话的唯一入口）。
 * @param tag       人设 id（如 whale）
 * @param dataRoot  插件数据根（群台账在这里）
 */
// 2026-10-21: 出站自动传图需要 groupAdmin 句柄；取**任一**桥（不依赖当前会话）
setMaterialTargetFactory(() => {
  try {
    // 2026-10-21 修：channelBridges 实测是空的（同文件 204 行注释也写了），要用 managersOf()
    for (const m of managersOf()) {
      const cc = m.groupAdmin;
      if (cc) return { apiCall: cc.apiCall.bind(cc) };
    }
  } catch { /* ignore */ }
  return undefined;
});

/**
 * 主人白名单的**唯一真源**（2026-12-06 · 审计 1.7④）。
 *
 * `config.groupAdmin.owners` 才是真源（schema 见 config.ts，40+ 处都读它；
 * `middleware-setup.ts` 里也早写着「主人白名单在 config.groupAdmin.owners，不是 config.owners」）。
 * 顶层 `config.owners` **在插件 schema 里根本不存在** ⇒ 运行时恒 `undefined`，所以之前读它的
 * 三处其实一直是假的：
 *   · `env.qq.owners` 恒空数组；
 *   · `env.isOwner` 恒 `false`；
 *   · `env.user.isOwner` 恒 `false`。
 * 抽成一个函数，避免同一语义在同一文件里被实现四遍（那种只要改一处就等于没改）。
 *
 * ⚠️⚠️ 扩展工具的身份与权限统一绑定 `record.turnSenderId`（当前回合归属者），**绝不能**传
 *   `record.senderId`（建会话者，复用时永不更新）—— 否则不仅 `isOwner` 会错，连
 *   `env.owners.includes(env.user.openid)` 这种按契约推荐的写法也会误判成主人。
 *   拿不到 `turnSenderId` 时一律按 undefined / false 处理（fail-closed）。
 */
function ownerWhitelistOf(mgr: unknown): string[] {
  const raw = (mgr as { config?: { groupAdmin?: { owners?: unknown } } } | undefined)
    ?.config?.groupAdmin?.owners;
  // 与 session-manager 同一归一化口径（去空白、去空项），否则 owners: ['', 'OWNER_1'] 会取到空首项
  return normalizeOwners(raw);
}

function buildWorkspaceQqPack(tag: string, dataRoot: string): Record<string, unknown> | undefined {
  const hit = findChannelByTag(tag);
  if (!hit) return undefined;
  const mgr = hit.manager as {
    config?: { appId?: string; appSecret?: string; owners?: string[]; preset?: string };
    dataRoot?: string;
    cwd?: string;
    listSessions?: () => Array<{ scope?: string; peerId?: string; name?: string }>;
    groupAdmin?: { apiCall?: (m: 'GET' | 'POST' | 'PATCH' | 'DELETE', p: string, b?: unknown) => Promise<unknown> };
  } | undefined;
  // ⚠️ 2026-10-10：**别从桥里拿 sender** —— channelBridges 未必被填充（实测是空的），
  //   真正的 sender 在 manager 上：installChannelSender() → this.channelSender。
  const mgrSender = (mgr as { channelSender?: unknown } | undefined)?.channelSender;
  extGlobDiag('pack tag=' + tag + ' bridgeSender=' + (hit.sender ? 'Y' : 'N') + ' mgrSender=' + (mgrSender ? 'Y' : 'N'));
  const sender = (hit.sender ?? mgrSender) as {
    sendText?: (t: unknown, s: string) => Promise<unknown>;
    sendMarkdown?: (t: unknown, s: string) => Promise<unknown>;
    sendMedia?: (t: unknown, k: string, s: unknown) => Promise<unknown>;
  } | undefined;
  const root = String(mgr?.dataRoot ?? dataRoot ?? '');
  // ⚠️ 只造 `{scope, targetId}` —— **故意不带** `msgId` / `eventId`。
  //   这两个是"被动回复锚点"，谁带谁被动（SDK 规则：msgId 优先于 eventId，都没有才走主动）。
  //   `send()` 里那套"先被动、失败转主动"是**分两步构造**的：
  //     ① 被动尝试：`{ ...toTarget(...), msgId: 会话最近的 msgId }`
  //     ② 失败转主动：`toTarget(...)` 原样 ⇒ 没有任何锚点 ⇒ 一定是主动消息
  //   所以**不要**图省事把 `rec.replyTarget` 直接透传 —— 它可能带着 eventId，
  //   那样你想"转主动"时 SDK 仍按 eventId 走被动，重试永远失败。
  const toTarget = (scope: string, id: string): { scope: 'group' | 'c2c'; targetId: string } => ({
    scope: scope === 'c2c' ? 'c2c' : 'group', targetId: id,
  });
  // 已知聊天目标 = 群注册表(groups.json) ＋ 各实例活跃会话；同一目标按"最新者胜"
  const known = new Map<string, { scope: 'group' | 'c2c'; id: string; name: string; lastAt: number }>();
  const add = (scope: 'group' | 'c2c', id: string, name: string, lastAt = 0): void => {
    if (!id) return;
    const key = scope + ':' + id;
    const cur = known.get(key);
    if (!cur) { known.set(key, { scope, id, name, lastAt }); return; }
    if (lastAt > cur.lastAt) { cur.lastAt = lastAt; if (name) cur.name = name; return; }
    if (!cur.name && name) cur.name = name;
  };
  try {
    const reg = JSON.parse(readFileSync(groupRegistryPath(root), 'utf8')) as Record<string, { name?: string; lastAt?: number }>;
    for (const [gid, v] of Object.entries(reg ?? {})) add('group', gid, String(v?.name ?? ''), Number(v?.lastAt ?? 0));
  } catch { /* 没有注册表就跳过 */ }
  try {
    for (const m of managersOf()) {
      try {
        for (const s of (m.listSessions?.() ?? [])) {
          // ⚠️ listSessions() 只给 scope/peerId（没有 name）→ 群名靠 groups.json 注册表补
          add(s.scope === 'c2c' ? 'c2c' : 'group', String(s.peerId ?? ''), '');
        }
      } catch { /* 单个实例失败无妨 */ }
    }
  } catch { /* ignore */ }
  const all = [...known.values()].sort((a, b) => b.lastAt - a.lastAt);
  return {
    preset: String(mgr?.config?.preset ?? tag),
    tag,
    cwd: String(mgr?.cwd ?? ''),
    dataRoot: root,
    appId: mgr?.config?.appId,
    appSecret: mgr?.config?.appSecret,
    owners: ownerWhitelistOf(mgr),
    groups: all.filter((x) => x.scope === 'group').slice(0, 200).map((x) => ({ gid: x.id, name: x.name, lastAt: x.lastAt })),
    c2c: all.filter((x) => x.scope === 'c2c').slice(0, 200).map((x) => ({ openid: x.id, name: x.name, lastAt: x.lastAt })),
    sender,
    /**
     * 发文本到指定目标：sendText('group', openid, '文本') / sendText('c2c', openid, '文本')
     * ★ 2026-10-10 主人定：先走被动通道（带会话的最近 msgId），失败自动转主动。
     *   ① 查目标会话最近一条入站消息的 msgId
     *      （manager.getSessionRecord(scope, peerId).replyTarget.msgId，每次入站都会刷新）
     *      ⇒ 带上它发 = 被动回复（不消耗主动消息配额、QQ 也不吞）；
     *   ② 没有窗口 / msg_id 已过期 / 被动配额用尽 ⇒ 去掉 msgId 重发 = 主动（QQ 允许的兜底）。
     *   返回据实；两条路径都有诊断留痕（~/.dsh/qqbot-extglob.log）。
     */
    sendText: async (scope: string, id: string, text: string) => {
      if (!id) return false;
      const snd = sender as {
        sendText?: (t: unknown, s: string) => Promise<unknown>;
        sendMarkdown?: (t: unknown, s: string) => Promise<unknown>;
      } | undefined;
      if (!snd) return false;
      const target = toTarget(scope, id);
      let passiveMsgId = '';
      try {
        const rec = (mgr as unknown as {
          getSessionRecord?: (s: string, p: string) => { replyTarget?: { msgId?: string } } | undefined;
        } | undefined)?.getSessionRecord?.(target.scope, id);
        passiveMsgId = String(rec?.replyTarget?.msgId ?? '');
        // 诊断（2026-10-10）：被动窗口到底有没有 —— 排查"为何走了主动通道"用
        try { extGlobDiag('send window=' + (passiveMsgId ? ('Y/' + passiveMsgId.slice(0, 10)) : 'N') + ' rec=' + (rec ? 'Y' : 'N') + ' key=' + String(rec && (rec as { sessionKey?: string }).sessionKey || '') + ' -> ' + target.scope + ':' + id.slice(0, 12)); } catch { /* ignore */ }
      } catch { /* ignore */ }
      if (passiveMsgId && typeof snd.sendMarkdown === 'function') {
        try {
          await snd.sendMarkdown({ ...target, msgId: passiveMsgId }, String(text));
          extGlobDiag('send PASSIVE ok -> ' + target.scope + ':' + id);
          return true;
        } catch (e) {
          extGlobDiag('send PASSIVE fail, 转主动 -> ' + target.scope + ':' + id + ' :: ' + ((e instanceof Error ? e.message : String(e)) || '').slice(0, 140));
        }
      }
      try {
        if (typeof snd.sendText === 'function') { await snd.sendText(target, String(text)); extGlobDiag('send ACTIVE ok -> ' + target.scope + ':' + id); return true; }
        if (typeof snd.sendMarkdown === 'function') { await snd.sendMarkdown(target, String(text)); extGlobDiag('send ACTIVE ok(md) -> ' + target.scope + ':' + id); return true; }
      } catch (e) {
        extGlobDiag('send ACTIVE fail -> ' + target.scope + ':' + id + ' :: ' + ((e instanceof Error ? e.message : String(e)) || '').slice(0, 140));
        return false;
      }
      return false;
    },
    sendMarkdown: (scope: string, id: string, md: string) =>
      (typeof sender?.sendMarkdown === 'function' && id ? Promise.resolve(sender.sendMarkdown(toTarget(scope, id), String(md))).then(() => true).catch(() => false) : Promise.resolve(false)),
    sendImage: (scope: string, id: string, src: string) =>
      (typeof sender?.sendMedia === 'function' && id ? Promise.resolve(sender.sendMedia(toTarget(scope, id), 'image', src)).then(() => true).catch(() => false) : Promise.resolve(false)),
    // 2026-10-22（主人定）：素材上传等本来**不需要群管理权限** —— 这里直接用机器人自己的
    //   access_token 通道（与 api/group-admin.ts 同源），不再借 groupAdmin，也不依赖本实例是否启用群管理。
    apiCall: ((): ((m: string, p: string, b?: unknown) => Promise<unknown>) | undefined => {
      const cred = (globalThis as unknown as { __qqbotAppCred?: { appId?: string; appSecret?: string } }).__qqbotAppCred;
      const appId = String(mgr?.config?.appId || cred?.appId || '');
      const appSecret = String(mgr?.config?.appSecret || cred?.appSecret || '');
      if (!appId || !appSecret) return undefined;
      const g = globalThis as unknown as { __qqbotBotToken?: Map<string, { t: string; at: number }> };
      if (!g.__qqbotBotToken) g.__qqbotBotToken = new Map();
      const cache = g.__qqbotBotToken;
      const token = async (): Promise<string | undefined> => {
        const hit = cache.get(appId);
        if (hit && Date.now() < hit.at) return hit.t;
        try {
          const res = await fetch('https://bots.qq.com/app/getAppAccessToken', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ appId, clientSecret: appSecret }),
          });
          const j = (await res.json()) as { access_token?: string; expires_in?: number };
          if (!j.access_token) return undefined;
          cache.set(appId, { t: j.access_token, at: Date.now() + ((j.expires_in ?? 7200) - 60) * 1000 });
          return j.access_token;
        } catch { return undefined; }
      };
      return async (method: string, path: string, body?: unknown) => {
        const tk = await token();
        if (!tk) return { ok: false, err: { code: 'no-token', human: '取不到 access_token（appId/appSecret 缺失或网络失败）' } };
        try {
          const res = await fetch('https://api.sgroup.qq.com' + path, {
            method,
            headers: { Authorization: 'QQBot ' + tk, 'content-type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
          });
          const text = await res.text();
          let data: unknown = {};
          try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
          return { ok: res.ok, data, err: res.ok ? undefined : { code: res.status, human: text.slice(0, 200) } };
        } catch (e) {
          return { ok: false, err: { code: 'net', human: (e as Error)?.message ?? String(e) } };
        }
      };
    })(),
  };
}

/** 全局「智能判断」开关（由 session-manager 初始化时注入；照 setChannelBridge 同款做法） */
// 2026-12-05（外部审查）：原来这里有 `ctxSmartGlobal` / `setContextlessSmartGlobal()` /
// `getContextlessSmartGlobal()` 三件套 —— 全仓**零调用**（工具可见性早就不看这个进程级开关了，
// 走的是 `contextlessSmartOf(sessionKey, config.contextlessSmart)`）。已整体删除。
// 别再为了"消 TS6133"把 getter 加回来：需要开关值就直接读 config。

/** 无上下文·智能判断：取当前会话的 dataRoot + sessionKey */
/**
 * 从工具执行上下文里取**当前会话 id**（取不到返回空串）。
 *
 * 用途：`context_compact` / `context_drop` 只「登记」请求，真正执行在下一回合的 pre-step。
 * 登记时把目标会话 id 一起写进 pending 文件 —— 否则**历史会话**（`/bot-new` 之后，
 * 它的 id 仍能经派生反查映射回同一个 sessionKey）会把这条请求当成自己的，裁掉自己的历史。
 */
function execSessionId(exec: unknown): string {
  try {
    const a = (exec as { agent?: { session?: { id?: string } } } | undefined)?.agent;
    return String(a?.session?.id ?? '').trim();
  } catch { return ''; }
}

async function resolveCtxMemoEnv(exec: unknown): Promise<{ dataRoot: string; sessionKey: string } | undefined> {  // ★ 优先用注册时记住的会话坐标（工具里的 exec.agent 与 pre-step 的 agent 是两个不同对象，反查常失败）
  //   ⚠️ 必须要求 sessionKey 非空：备忘/压缩都按会话分文件存，空 key 会让所有会话串到同一份。
  const cached = ctxEnvOf(exec);
  if (cached && cached.sessionKey) return cached;
  try {
    const got = findSessionRec(channelOf(exec as never), exec as never) as
      | { ch?: { manager?: { config?: { dataRoot?: string } } }; rec?: { sessionKey?: string } }
      | undefined;
    const dataRoot = got?.ch?.manager?.config?.dataRoot;
    const sessionKey = got?.rec?.sessionKey;
    if (!dataRoot || !sessionKey) return undefined;
    return { dataRoot: String(dataRoot), sessionKey: String(sessionKey) };
  } catch { return undefined; }
}

/**
 * 只要 dataRoot 的场景（QQ 群管理工具）。
 * pre-step 里 sessionKey 经常是**空**的（实测 [ctxtool-env] sk= 为空），
 * 所以这里不能像备忘那样要求 sessionKey —— 群管理只跟数据目录有关，与会话无关。
 */
async function resolveCtxDataRoot(exec: unknown): Promise<string | undefined> {
  const cached = ctxEnvOf(exec);
  if (cached && cached.dataRoot) return cached.dataRoot;
  try {
    const got = findSessionRec(channelOf(exec as never), exec as never) as
      | { ch?: { manager?: { config?: { dataRoot?: string } } } }
      | undefined;
    const dataRoot = got?.ch?.manager?.config?.dataRoot;
    if (dataRoot) return String(dataRoot);
  } catch { /* ignore */ }
  return undefined;
}

/** 登记文件路径（工具只登记，真正压缩在下一回合 pre-step） */
function ctxPendingPath(dataRoot: string, sessionKey: string): string {
  // ⚠️ 同上：不能保留冒号（Windows 文件名禁用 `:`，会导致 pending 写不进/读不到）
  const safe = String(sessionKey).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 60);
  return join(dataRoot, '.qqbot', 'pending-compact', safe + '.json');
}
/** 写登记（工具侧用；原子写入并返回成功与否，失败必须留痕，不能静默返回 ok:true） */
export function writeContextPending(dataRoot: string, sessionKey: string, o: unknown): boolean {
  const dst = ctxPendingPath(dataRoot, sessionKey);
  const tmp = `${dst}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(tmp, JSON.stringify(o), 'utf8');
    renameSync(tmp, dst);
    return true;
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    sumDiag('write-pending', sessionKey, e);
    return false;
  }
}
/** 读登记（session-manager 的 pre-step 用） */
export function readContextPending(
  dataRoot: string,
  sessionKey: string,
  expectSessionId?: string,
): { mode?: string; keep?: number; sessionId?: string; summary?: ContextSummaryRecord | null; phase?: string; at?: number; droppedAnchorId?: number } | undefined {
  try {
    const o = JSON.parse(readFileSync(ctxPendingPath(dataRoot, sessionKey), 'utf8')) as
      | { mode?: string; keep?: number; sessionId?: string; summary?: ContextSummaryRecord | null; phase?: string; at?: number; droppedAnchorId?: number }
      | undefined;
    if (!o) return undefined;
    // ★★ 2026-11-28（CodeRabbit：按会话键登记的历史派生会话会误消费）
    //   pending 文件是按 **sessionKey** 命名的，而 `/bot-new` 之后**历史会话**的 id 仍能经
    //   派生反查映射回同一个 key（`derive(key)` 是确定性的）。于是"打开历史会话"会让它
    //   读走**当前会话**登记的压缩请求，把历史会话自己的历史裁掉，而当前会话的请求被吞掉。
    //   这条裁剪不可逆，只有 note 里的要点留得下。
    //   兜法：登记时记下目标会话 id，读取时对不上就当作没有（**不删**，留给真正的主人）。
    //   旧格式（没有 sessionId）不拦，保持向后兼容。
    const want = String(expectSessionId ?? '').trim();
    const got = String(o.sessionId ?? '').trim();
    if (want && got && got !== want) return undefined;
    return o;
  } catch { return undefined; }
}
export function clearContextPending(dataRoot: string, sessionKey: string, expectSessionId?: string): void {
  try {
    if (expectSessionId) {
      const existing = readContextPending(dataRoot, sessionKey, expectSessionId);
      if (!existing) return;
    }
    rmSync(ctxPendingPath(dataRoot, sessionKey), { force: true });
  } catch { /* ignore */ }
}

/**
 * ★★ 2026-12-08（极简两文件 + 独立 ID + 会话绑定）：
 *   · `<key>.summary.txt`        压缩前的总结 JSON `{ id, sessionId, text, at }`（context_compact 写）
 *   · `<key>.summary.ready.txt`  压缩成功后的待交付摘要（由 `.txt` 提升而来；若同会话已有未交付
 *                                ready 则合并两份正文再原子替换，避免同回合二次压缩把 S1 覆盖丢）
 *
 *   时序：
 *     ① 压缩执行成功（done === true）→ 立刻清 pending、校验 sessionId 后提升为 `.ready.txt` 并
 *        在**本回合**注入 `dec.messages`（避免压缩后出现一回合失忆盲区）；
 *     ② 下一回合开头（在全部裁剪之前）：检查 `surface` 中是否已有 `[ctxsum:<id>]`：
 *        - 已落库 → 删 `.ready.txt`；
 *        - 未落库（上一回合被取消）→ 原地再注一次。
 */
function ctxSummaryDir(dataRoot: string): string {
  return join(dataRoot, '.qqbot', 'pending-compact');
}
function safeKeyOf(sessionKey: string): string {
  return String(sessionKey).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 60);
}
/**
 * ★ 2026-12-08（CodeRabbit Outside diff 修）：摘要文件**按会话隔离**。
 *
 *   原来只按 sessionKey 命名，而 `/new`、`forkCurrentSession` 之后**同一个 sessionKey 会对应
 *   不同的会话 id**：会话 A 的 `.ready` 还没交付时，会话 B 提升摘要会把它当成"自己的旧文件"
 *   合并/覆盖掉，A 的摘要就没了（而且在 A 的 surface 里再也确认不到）。
 *   现在文件名带上会话 id 的尾段 ⇒ 两份摘要天然并存，谁也不碰谁。
 *   （不带 id 的旧文件保留兼容：读取时按"无 tag"再试一次。）
 */
function sidTag(sessionId?: string): string {
  const s = String(sessionId ?? '').trim();
  return s ? '.' + s.replace(/[^A-Za-z0-9]/g, '').slice(-10) : '';
}
function summaryTextPath(dataRoot: string, sessionKey: string, sessionId?: string): string {
  return join(ctxSummaryDir(dataRoot), safeKeyOf(sessionKey) + sidTag(sessionId) + '.summary.txt');
}
function summaryReadyPath(dataRoot: string, sessionKey: string, sessionId?: string): string {
  return join(ctxSummaryDir(dataRoot), safeKeyOf(sessionKey) + sidTag(sessionId) + '.summary.ready.txt');
}
/** 兜底指纹（仅兼容旧格式无 id 字段的摘要文件） */
export function summaryFingerprint(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return h.toString(36);
}
/** 诊断：摘要相关失败**不许静默**（只记操作/会话键/错误码，绝不记摘要正文） */
function sumDiag(op: string, sessionKey: string, err: unknown): void {
  try {
    const msg = err instanceof Error ? err.message : String(err ?? '');
    diagWrite('qqbot-context-summary', `[${new Date().toISOString()}] ${op} key=${String(sessionKey).slice(0, 40)} err=${msg.slice(0, 160)}`);
  } catch { /* 诊断本身失败不能影响主链 */ }
}
/** 退回"文件不存在"= 正常（没有摘要），不算故障 */
function isNoent(e: unknown): boolean {
  return !!e && typeof e === 'object' && (e as { code?: string }).code === 'ENOENT';
}
/** 原子写入文件（唯一临时名 + renameSync 原子替换；失败时清理 .tmp 且保留原文件，不回退覆盖复制） */
function atomicWriteFile(dst: string, body: string): void {
  const tmp = `${dst}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(tmp, body, 'utf8');
    renameSync(tmp, dst);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
}

/**
 * 归一化 `keep`。
 * ★ 2026-12-08（M1 修）：原来只判 `Number.isFinite(Number(raw))` —— 而 `Number(null)` /
 *   `Number('')` / `Number(false)` **都是 0**，于是模型传 `keep: null`（它只是想表达"用默认"）
 *   会被当成 **0 = 把历史全清**。这里显式判：只有真的数字（或非空数字字符串）才采信。
 */
export function normalizeKeep(raw: unknown, dflt = 3): number {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return dflt;
  if (typeof raw === 'string' && raw.trim() === '') return dflt;
  const n = Number(raw);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(0, Math.trunc(n));
}

export interface ContextSummaryRecord {
  id: string;
  sessionId: string;
  text: string;
  at: number;
}

/**
 * 写入摘要（每次生成独立随机 id，存 JSON 并绑 `sessionId`）。
 * @returns 写成功与否；调用方必须看返回值：写失败就别登记压缩。
 */
export function writeContextSummary(
  dataRoot: string,
  sessionKey: string,
  text: string,
  sessionId?: string,
): boolean {
  try {
    const clean = String(text ?? '');
    const body = JSON.stringify({
      id: randomUUID().slice(0, 8),
      sessionId: String(sessionId ?? '').trim(),
      text: clean,
      at: Date.now(),
    });
    atomicWriteFile(summaryTextPath(dataRoot, sessionKey, sessionId), body);
    return true;
  } catch (e) {
    sumDiag('write', sessionKey, e);
    return false;
  }
}

type SummaryReadResult =
  | { kind: 'ok'; record: ContextSummaryRecord }
  | { kind: 'missing' }
  | { kind: 'mismatch' }
  | { kind: 'corrupt' }
  | { kind: 'error' };

function validateSummaryRecord(
  o: Partial<ContextSummaryRecord> | null | undefined,
  expectSessionId?: string,
): SummaryReadResult {
  const text = String(o?.text ?? '');
  if (!text.trim()) return { kind: 'corrupt' };
  const want = String(expectSessionId ?? '').trim();
  const got = String(o?.sessionId ?? '').trim();
  // ★ C4：会话 id 对不上 → 当"不属于我"（调用方**不许**因此删文件）
  if (want && got && got !== want) return { kind: 'mismatch' };
  const id = String(o?.id ?? '').trim() || summaryFingerprint(text);
  return { kind: 'ok', record: { id, sessionId: got, text, at: Number(o?.at) || 0 } };
}

/** 读一条摘要 JSON（内部用）：显式区分 missing / error / corrupt / mismatch / ok */
function readSummaryFile(p: string, sessionKey: string, expectSessionId?: string): SummaryReadResult {
  let raw: string;
  try {
    raw = readFileSync(p, 'utf8');
  } catch (e) {
    if (isNoent(e)) return { kind: 'missing' };
    sumDiag('read', sessionKey, e);
    return { kind: 'error' };
  }
  try {
    const o = JSON.parse(raw) as Partial<ContextSummaryRecord>;
    return validateSummaryRecord(o, expectSessionId);
  } catch (e) {
    sumDiag('read-json', sessionKey, e);
    return { kind: 'corrupt' };
  }
}

/**
 * 压缩**成功**后调用：校验 sessionId 后把随 pending 登记（或旧版 `.summary.txt`）的摘要提升为 `.summary.ready.txt`。
 * ★ M3：若同会话已有一份尚未确认落库的 `.ready.txt`，将两份正文合并后以新 id 原子替换，
 *   防止 Turn N+2 刚注入 S1 又提升 S2 时若本回合取消导致 S1 永久丢失。
 * ★ CodeRabbit r4838290082 / r4838290101：保留纯原子替换（不回退 copyFileSync）；
 *   inlineSummary === null 表示本次压缩明确不带摘要，不兜底提升任何残留 `.summary.txt`。
 * @returns true = 提升成功；false = 无本会话摘要或提升失败
 */
export function promoteContextSummary(
  dataRoot: string,
  sessionKey: string,
  expectSessionId?: string,
  inlineSummary?: ContextSummaryRecord | null,
): boolean {
  const src = summaryTextPath(dataRoot, sessionKey, expectSessionId);
  const dst = summaryReadyPath(dataRoot, sessionKey, expectSessionId);
  try {
    let incoming: ContextSummaryRecord | undefined;
    const fromInline = inlineSummary !== undefined;
    if (inlineSummary === null) return false;
    if (inlineSummary) {
      const checked = validateSummaryRecord(inlineSummary, expectSessionId);
      if (checked.kind !== 'ok') return false;
      incoming = checked.record;
    } else {
      const readIn = readSummaryFile(src, sessionKey, expectSessionId);
      if (readIn.kind !== 'ok') return false;
      incoming = readIn.record;
    }
    const existing = readSummaryFile(dst, sessionKey, expectSessionId);
    if (existing.kind === 'error') return false;
    if (existing.kind === 'ok') {
      // ★ 2026-12-08（CodeRabbit Outside diff 修）：**不做截断**。
      //   两份合法的 8000 字摘要 + 分隔符会超过 16000，原来这里 `.slice(-16000)` 会把
      //   旧摘要的**开头**切掉 —— 而这回合要是又被取消，下一次重注只能用被截断的文件，
      //   信息永久缺失。宁可文件大一点（最多 16K 字符 ≈ 磁盘上 30KB），也不能丢内容。
      const mergedText = existing.record.text + '\n\n---\n\n' + incoming.text;
      const body = JSON.stringify({
        id: randomUUID().slice(0, 8),
        sessionId: incoming.sessionId || existing.record.sessionId || String(expectSessionId ?? '').trim(),
        text: mergedText,
        at: Date.now(),
      });
      atomicWriteFile(dst, body);
      if (!fromInline) {
        try { rmSync(src, { force: true }); } catch (e) { sumDiag('promote-rm', sessionKey, e); }
      }
      return true;
    }
    if (fromInline) {
      atomicWriteFile(dst, JSON.stringify({
        id: incoming.id,
        sessionId: incoming.sessionId || String(expectSessionId ?? '').trim(),
        text: incoming.text,
        at: incoming.at || Date.now(),
      }));
    } else {
      renameSync(src, dst);
    }
    return true;
  } catch (e) {
    sumDiag('promote', sessionKey, e);
    return false;
  }
}

/** 读待注入摘要（只读，**绝不删**）。没有 / 属于别的会话 / 读失败 → undefined；调用方据返回值决定要不要动。 */
export function readReadySummary(
  dataRoot: string,
  sessionKey: string,
  expectSessionId?: string,
): { id: string; text: string; at: number } | undefined {
  const tagged = summaryReadyPath(dataRoot, sessionKey, expectSessionId);
  const got = readSummaryFile(tagged, sessionKey, expectSessionId);
  if (got.kind === 'ok') return { id: got.record.id, text: got.record.text, at: got.record.at };
  // ★ 2026-12-08（CodeRabbit Major）：兼容**升级前遗留的「无 tag」文件**。
  //   带 sessionId 的新路径没读到，就回退试一次旧路径；`readSummaryFile` 会做会话校验，
  //   身份不符返回 mismatch ⇒ 这里什么都不做（既不删也不迁，别人的还是别人的）。
  //   校验通过就顺手 rename 到新路径 —— 下次直接命中，不用每次多探一个文件。
  // ★ 2026-12-08（CodeRabbit Major）：**只有带 tag 的文件确实不存在（missing）才迁移**。
  //   升级后可能同时留了旧路径 A 和新路径 B；如果 B 只是临时 EACCES 读不出来、而目录仍可写，
  //   拿 A 去 rename 会把 B 直接覆盖掉 —— B 的待交付正文就没了。
  //   遇到 error / mismatch / corrupt 一律不动目标文件（只把 A 留在原地）。
  if (got.kind === 'missing' && expectSessionId) {
    const legacy = summaryReadyPath(dataRoot, sessionKey);
    if (legacy !== tagged) {
      const old = readSummaryFile(legacy, sessionKey, expectSessionId);
      if (old.kind === 'ok') {
        try { renameSync(legacy, tagged); } catch { /* 迁移失败不影响本次返回 */ }
        return { id: old.record.id, text: old.record.text, at: old.record.at };
      }
    }
  }
  return undefined;
}

/** 这条路（压缩前）的摘要是否存在 */
export function hasUnpromotedSummary(dataRoot: string, sessionKey: string, sessionId?: string): boolean {
  try { return existsSync(summaryTextPath(dataRoot, sessionKey, sessionId)); } catch { return false; }
}

/** 交付完成（surface 里确认到了、且属于本会话）→ 删掉；指定 expectSessionId 时仅在确认匹配后才删 */
export function dropReadySummary(dataRoot: string, sessionKey: string, expectSessionId?: string): void {
  try {
    const p = summaryReadyPath(dataRoot, sessionKey, expectSessionId);
    if (expectSessionId) {
      const got = readSummaryFile(p, sessionKey, expectSessionId);
      if (got.kind !== 'ok') return; // missing 无需删；mismatch / error / corrupt 绝不误删
    }
    rmSync(p, { force: true });
  } catch (e) { sumDiag('drop', sessionKey, e); }
}
/**
 * ready 槽位是否被占 —— **只看文件在不在**，不做内容解析。
 * ★ 2026-12-08：临时 `EACCES`/`EIO` 时 `readReadySummary` 会返回 undefined，
 *   调用方若拿它判断"槽位空闲"，紧接着的 promote（`renameSync`）就会把那份
 *   只是临时读不出来的**未交付摘要**直接覆盖掉。存在性判断没有这个洞。
 */
export function hasReadySummaryFile(dataRoot: string, sessionKey: string, sessionId?: string): boolean {
  try { return existsSync(summaryReadyPath(dataRoot, sessionKey, sessionId)); } catch (e) { sumDiag('has-ready-err', sessionKey, e); return false; }
}

/**
 * ready 槽位状态（★ 2026-12-08 · CodeRabbit Major）：
 *   `free`    = 确实没有（可以补提升）
 *   `blocked` = 有内容 / 读不出来（EACCES、EIO、归属不符）/ 隔离失败 —— 一律不许覆盖
 *
 * 与 `hasReadySummaryFile` 的区别：**确认损坏（corrupt）的文件可以挪走**，
 * 否则一份坏 JSON 会把恢复队列里的 A 永久挡死（它读不出来，也永远等不到槽位空）。
 * 挪走是保留原始字节的（改名到 `.corrupt.<ts>`），不是删除。
 */
export function checkReadySummarySlot(
  dataRoot: string,
  sessionKey: string,
  expectSessionId?: string,
): 'free' | 'blocked' {
  const p = summaryReadyPath(dataRoot, sessionKey, expectSessionId);
  const got = readSummaryFile(p, sessionKey, expectSessionId);
  if (got.kind === 'missing') {
    // ★ 2026-12-08（CodeRabbit Minor）：带 tag 的确实没有，但**旧版无 tag 的 ready 可能还在**
    //   （之前 readReadySummary 读到了它、rename 迁移却失败）。这时如果返回 free，
    //   新摘要会以带 tag 的名字写进去，把旧文件永久遮蔽。所以 legacy 也探一眼。
    // ★★ 2026-12-08：**只有"确认属于本会话"或"暂时读不出归属"才挡**。
    //   legacy 是**无 tag** 的老路径，别的会话（/new 之前）也能躺一个文件在那里：
    //   · `mismatch` = 明确属于别的会话 ⇒ 与当前会话无关，不该挡；
    //   · `corrupt`  = 坏文件，也挡不住当前会话（新文件名字不同）；
    //   只有 `ok`（真是本会话的）和 `error`（EACCES/EIO，归属未知）必须保护。
    if (expectSessionId) {
      const legacy = summaryReadyPath(dataRoot, sessionKey);
      if (legacy !== p) {
        const old = readSummaryFile(legacy, sessionKey, expectSessionId);
        if (old.kind === 'ok' || old.kind === 'error') return 'blocked';
      }
    }
    return 'free';
  }
  if (got.kind === 'corrupt') {
    const quarantine = `${p}.corrupt.${Date.now()}`;
    try {
      renameSync(p, quarantine);
      sumDiag('ready-quarantine', sessionKey, 'moved');
      return 'free';
    } catch (e) {
      sumDiag('ready-quarantine-err', sessionKey, e);
      return 'blocked';
    }
  }
  // ok / error（EACCES/EIO）/ mismatch：一律保护原文件
  return 'blocked';
}

/** 清掉"写了但压缩没成功"的摘要；指定 expectSessionId 时仅在确认匹配后才删 */
export function clearUnpromotedSummary(dataRoot: string, sessionKey: string, expectSessionId?: string): void {
  try {
    const p = summaryTextPath(dataRoot, sessionKey, expectSessionId);
    if (expectSessionId) {
      const got = readSummaryFile(p, sessionKey, expectSessionId);
      if (got.kind !== 'ok') return;
    }
    rmSync(p, { force: true });
  } catch (e) { sumDiag('clear-unpromoted', sessionKey, e); }
}

/**
 * ★ 2026-12-08：**「裁剪已完成、摘要待提升」拆成「一条一个文件」**。
 *
 *   原来所有待恢复摘要挤在一个共享文件里，带来两个结构性毛病：
 *     · 旧文件读不出来（EACCES/EIO）时，不敢写新摘要 B —— 写了就等于把 A 冲掉；
 *       不写则 B 的正文彻底没地方存（pending 马上就要删）。
 *     · 清理只能整文件删，B 提升成功会把还在等提升的 A 一起带走。
 *   ⇒ 现在：
 *     · `<key><sid>.need-promote.file.json`    —— 磁盘上的 `.summary.txt` 待提升（无 id）
 *     · `<key><sid>.need-promote.<id>.json`    —— 内联摘要待提升（一条一个文件）
 *   写 B 不再依赖读 A；清 B 也不会碰到 A。旧的单文件 `<key><sid>.need-promote` 读取时兼容。
 */
function needPromotePrefix(sessionKey: string, sessionId?: string): string {
  return safeKeyOf(sessionKey) + sidTag(sessionId) + '.need-promote';
}
function needPromoteItemPath(dataRoot: string, sessionKey: string, sessionId: string | undefined, id: string): string {
  return join(ctxSummaryDir(dataRoot), needPromotePrefix(sessionKey, sessionId) + '.' + id + '.json');
}
function needPromoteFilePath(dataRoot: string, sessionKey: string, sessionId?: string): string {
  return join(ctxSummaryDir(dataRoot), needPromotePrefix(sessionKey, sessionId) + '.file.json');
}
/** 旧版单文件（没有扩展名），只读兼容用 */
function needPromoteLegacyPath(dataRoot: string, sessionKey: string, sessionId?: string): string {
  return join(ctxSummaryDir(dataRoot), needPromotePrefix(sessionKey, sessionId));
}

/**
 * 恢复记录里额外携带的 Write-Ahead 信息。
 * ★ 2026-12-08（CodeRabbit Major）：把「这次要裁到哪里」也存进来 ——
 *   `droppedAnchorId` 裁剪一提交就会从 surface 里消失，它本身就是「裁剪已完成」的凭据，
 *   进程崩在任何一点都能靠它判重，不依赖内存水位。
 */
export interface NeedPromoteExtra {
  droppedAnchorId?: number;
  /** 'pre-trim' = 裁剪前预写（还没确认裁完）；缺省 = 旧的"已裁完、待提升" */
  stage?: string;
}
export type PendingSummaryRecord = ContextSummaryRecord & NeedPromoteExtra;

export interface NeedPromoteState {
  at?: number;
  items: PendingSummaryRecord[];
  /** 是否还有磁盘上的 `.summary.txt` 待提升 */
  needFile?: boolean;
  /**
   * ★ 2026-12-08（CodeRabbit Major）：**磁盘文件型标记也要带 Write-Ahead 字段**。
   *   原来 `.file` 只写 `{at}`，一旦裁剪提交失败，下回合会把从未裁剪的 `.summary.txt`
   *   当"已裁完"直接解锁交付。现在它和 items 走同一套 stage/anchor 判定。
   */
  fileStage?: string;
  fileAnchor?: number;
}
export type ReadNeedPromoteResult =
  | { kind: 'ok'; state: NeedPromoteState }
  | { kind: 'missing' }
  | { kind: 'error' };

export function hasSummaryNeedPromote(dataRoot: string, sessionKey: string, sessionId?: string): boolean {
  try {
    const dir = ctxSummaryDir(dataRoot);
    const prefix = needPromotePrefix(sessionKey, sessionId) + '.';
    if (readdirSync(dir).some((n) => n.startsWith(prefix))) return true;
    return existsSync(needPromoteLegacyPath(dataRoot, sessionKey, sessionId));
  } catch (e) {
    // ★ 2026-12-08（CodeRabbit Minor）：探测失败必须留痕，别和"没有恢复记录"混为一谈。
    //   ⚠️ 但 ENOENT（冷启动目录还没建）是正常状态，不该刷日志。
    if (!isNoent(e)) sumDiag('has-need-promote-err', sessionKey, e);
    return false;
  }
}

export function readSummaryNeedPromote(
  dataRoot: string,
  sessionKey: string,
  sessionId?: string,
): ReadNeedPromoteResult {
  const dir = ctxSummaryDir(dataRoot);
  const prefix = needPromotePrefix(sessionKey, sessionId) + '.';
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.startsWith(prefix) && n.endsWith('.json'));
  } catch (e) {
    if (isNoent(e)) return { kind: 'missing' };
    sumDiag('need-promote-read-dir', sessionKey, e);
    return { kind: 'error' };
  }
  const state: NeedPromoteState = { at: 0, items: [], needFile: false };
  let sawAny = false;
  let sawErr = false;
  const takeFile = (raw: string): void => {
    const o = JSON.parse(raw) as { at?: number; stage?: string; droppedAnchorId?: number } | null;
    if (!o || typeof o !== 'object' || Array.isArray(o)) { sawErr = true; return; }
    state.needFile = true;
    state.at = Math.max(state.at || 0, Number(o.at) || 0);
    // ★ 2026-12-08（CodeRabbit Major）：文件型标记也带 Write-Ahead 字段
    if (typeof o.stage === 'string' && o.stage) state.fileStage = o.stage;
    if (typeof o.droppedAnchorId === 'number' && Number.isFinite(o.droppedAnchorId)) state.fileAnchor = o.droppedAnchorId;
  };
  const takeItem = (raw: string): void => {
    const o = JSON.parse(raw) as (Partial<ContextSummaryRecord> & NeedPromoteExtra) | null;
    if (!o || typeof o !== 'object' || Array.isArray(o)) { sawErr = true; return; }
    const v = validateSummaryRecord(o, sessionId);
    if (v.kind !== 'ok') { sawErr = true; return; }
    // ★ 2026-12-08：把 Write-Ahead 附带的 stage / droppedAnchorId 一起带出来
    state.items.push({
      ...v.record,
      ...(typeof o.droppedAnchorId === 'number' && Number.isFinite(o.droppedAnchorId)
        ? { droppedAnchorId: o.droppedAnchorId } : {}),
      ...(typeof o.stage === 'string' && o.stage ? { stage: o.stage } : {}),
    });
    state.at = Math.max(state.at || 0, Number(v.record.at) || 0);
  };
  for (const n of names) {
    sawAny = true;
    try {
      const raw = readFileSync(join(dir, n), 'utf8');
      if (n.endsWith('.file.json')) takeFile(raw); else takeItem(raw);
    } catch (e) {
      sawErr = true;
      sumDiag('need-promote-read-item:' + n, sessionKey, e);
    }
  }
  // 旧版单文件：`{ at }` = 磁盘 .summary.txt 待提升；`{ at, inline }` = 一条内联摘要
  const legacy = needPromoteLegacyPath(dataRoot, sessionKey, sessionId);
  if (existsSync(legacy)) {
    sawAny = true;
    try {
      const raw = readFileSync(legacy, 'utf8');
      const o = JSON.parse(raw) as { at?: number; inline?: unknown } | null;
      if (!o || typeof o !== 'object' || Array.isArray(o)) { sawErr = true; }
      else if (o.inline) takeItem(JSON.stringify(o.inline));
      else takeFile(raw);          // 旧版只有 {at} ⇒ 一律当"文件待提升"，别让调用方当空壳删掉
    } catch (e) {
      sawErr = true;
      sumDiag('need-promote-read-legacy', sessionKey, e);
    }
  }
  if (!sawAny) return { kind: 'missing' };
  if (sawErr && state.items.length === 0 && !state.needFile) return { kind: 'error' };
  state.items.sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
  return { kind: 'ok', state };
}

/**
 * 登记"待提升"：**写自己的文件，不读旧文件** —— 所以旧文件读不出来也不影响新摘要落盘。
 * @returns 是否写成功（调用方必须看：失败时**不能**删 pending，否则正文就没了）
 */
export function markSummaryNeedPromote(
  dataRoot: string,
  sessionKey: string,
  sessionId?: string,
  inlineSummary?: ContextSummaryRecord | null,
  extra?: NeedPromoteExtra,
): boolean {
  try {
    mkdirSync(ctxSummaryDir(dataRoot), { recursive: true });
    if (inlineSummary) {
      const v = validateSummaryRecord(inlineSummary as Partial<ContextSummaryRecord>, sessionId);
      const text = String((inlineSummary as { text?: string }).text ?? '');
      // id 缺失就用内容指纹兜底（与 validateSummaryRecord 同口径），保证一条一个文件
      const id = v.kind === 'ok' ? v.record.id : summaryFingerprint(text);
      const rec: ContextSummaryRecord = v.kind === 'ok'
        ? v.record
        : { ...(inlineSummary as ContextSummaryRecord), id, text };
      atomicWriteFile(
        needPromoteItemPath(dataRoot, sessionKey, sessionId, id),
        JSON.stringify({ ...rec, at: Date.now(), ...(extra ?? {}) }),
      );
    } else {
      atomicWriteFile(needPromoteFilePath(dataRoot, sessionKey, sessionId), JSON.stringify({ at: Date.now(), ...(extra ?? {}) }));
    }
    return true;
  } catch (e) {
    sumDiag('need-promote-write', sessionKey, e);
    return false;
  }
}

/**
 * 清理待提升记录。
 * @param doneKey 不传 = **整删**（`/new` 换代）；`'file'` = 只清磁盘文件待提升标记；id = 只摘那一项。
 */
export function clearSummaryNeedPromote(
  dataRoot: string,
  sessionKey: string,
  sessionId?: string,
  doneKey?: string,
): void {
  const dir = ctxSummaryDir(dataRoot);
  const prefix = needPromotePrefix(sessionKey, sessionId) + '.';
  try {
    if (!doneKey) {
      for (const n of readdirSync(dir)) {
        if (n.startsWith(prefix)) rmSync(join(dir, n), { force: true });
      }
      rmSync(needPromoteLegacyPath(dataRoot, sessionKey, sessionId), { force: true });
      return;
    }
    if (doneKey === 'file') {
      rmSync(needPromoteFilePath(dataRoot, sessionKey, sessionId), { force: true });
      return;
    }
    rmSync(needPromoteItemPath(dataRoot, sessionKey, sessionId, doneKey), { force: true });
  } catch (e) { sumDiag('need-promote-clear', sessionKey, e); }
}

export function clearSessionCompactArtifacts(dataRoot: string, sessionKey: string, expectSessionId?: string): void {
  clearContextPending(dataRoot, sessionKey, expectSessionId);
  clearUnpromotedSummary(dataRoot, sessionKey, expectSessionId);
  dropReadySummary(dataRoot, sessionKey, expectSessionId);
  clearSummaryNeedPromote(dataRoot, sessionKey, expectSessionId);
}

export function setChannelBridge(b: QQChannel | undefined): void {
  if (!b) return;
  const i = channelBridges.findIndex((x) => x.manager === b.manager);
  if (i >= 0) channelBridges[i] = b; else channelBridges.push(b);
}
export function removeChannelBridge(manager: SessionManager | undefined): void {
  if (!manager) return;
  channelBridges = channelBridges.filter((x) => x.manager !== manager);
}
function channelOf(exec: { agent?: unknown }): QQChannel | undefined {
  try {
    const agent = exec.agent as { ctx?: Context; id?: unknown } | undefined;
    const ctx = agent?.ctx;
    if (ctx) {
      const ch = ctx.get('qqChannel') as QQChannel | undefined;
      if (ch) return ch;
      diag('channelOf: agent.ctx 无 qqChannel, 尝试全局桥');
    } else {      diag(`channelOf: 无 agent.ctx (agent=${typeof agent}${agent ? ` keys=${Object.keys(agent).slice(0, 8).join(',')}` : ''})`);
    }
  } catch (e) {
    diag(`channelOf: ctx.get 异常 ${e instanceof Error ? e.message : String(e)}, 尝试全局桥`);
  }
  // ⚠️ C类修复(2026-09-11): 多实例下不能直接回退 channelBridges[0](可能是别的实例的桥)。
  //    先按 exec.agent 精确匹配所属实例的桥(不会张冠李戴), 匹配不到才回退第一个。
  if (exec.agent) {
    for (const b of channelBridges) {
      try {
        if (b.manager?.findByAgent(exec.agent as never)) return b;
      } catch { /* ignore */ }
    }
  }
  if (channelBridges.length) {
    diag('channelOf: 走全局桥成功');
    return channelBridges[0];
  }
  return undefined;
}

/** findByAgent 返回的非空记录类型 */
type SessionRec = Exclude<ReturnType<SessionManager['findByAgent']>, undefined>;
/**
 * 解析"当前执行 agent → 会话 + 通道"(多账号/热更新后 agent 引用可能跨实例或换新对象):
 * ① ctx 通道的 manager 按引用/id 找(findByAgent 已含 id 兜底); ② 找不到→遍历所有实例桥再找。
 */
/**
 * 按 **dataRoot** 找到实例对应的 SessionManager（2026-11-17，CodeRabbit 指出）。
 *
 * 为什么需要它：`sess`（按 agent/sessionId 反查）失败时，原来两条路各自回落到
 * "第一个桥" —— 结果**能力包（caps）选了 A 实例、可见性判断（enabled）选了 B 实例**，
 * 同一个扩展在两处看到不同的 `manager.config`，条件判定给出相反答案。
 *
 * 归一化只在 win32 折叠大小写：POSIX 上 `/srv/Bot` 与 `/srv/bot` 是两个实例。
 */
function normRootPath(s: unknown): string {
  let p = String(s ?? '');
  const isWin = process.platform === 'win32';
  // ★ 反斜杠归一化**只在 Windows 做**（CodeRabbit）：POSIX 上 `\` 是合法的目录名字符，
  //   `/srv/a\b` 与 `/srv/a/b` 是两个不同目录；无脑替换会让它们撞成同一个实例。
  if (isWin) p = p.replace(/[\\/]+/g, '/');
  p = p.replace(/\/+$/, '');
  // ★ 先 resolve 成绝对路径再比（CodeRabbit Major）：`opts.dataRoot` 可能是 `./bot-a`，
  //   而 `manager.dataRoot` 经 `dataRootOf()` 已是绝对路径 —— 不 resolve 永远比不中。
  try {
    if (p) p = resolve(p);
  } catch { /* 解析失败就用原串 */ }
  // resolve 在 Windows 上可能又吐出反斜杠，这里再折一次；POSIX 不动
  if (isWin) p = p.replace(/[\\/]+/g, '/').toLowerCase();
  return p;
}

/** 在已注册实例里找 `dataRoot` 与给定值相同的那个 */
function findManagerByRoot(extRoot: unknown): unknown {
  try {
    const want = normRootPath(extRoot);
    if (!want) return undefined;
    for (const m of managersOf()) {
      if (normRootPath((m as unknown as { dataRoot?: string }).dataRoot) === want) return m;
    }
  } catch { /* ignore */ }
  return undefined;
}

function findSessionRec(ch: QQChannel | undefined, exec: { agent?: unknown }): { ch: QQChannel; rec: SessionRec } | undefined {
  // ★★ 2026-11-06（主人实测：web 回合里 send_media 一直报「通道未就绪」）：
  //   **根因在这里** —— 原来只按 `findByAgent(exec.agent)` 匹配。
  //   而 `record.agent` 是 **QQ 入站时**创建的那个 agent 实例；web/桌面发起的回合用
  //   宿主自己恢复/新建的 agent（**同一个 sessionId、不同 agent 对象**）⇒ 引用永远对不上
  //   ⇒ 工具拿不到 record ⇒ 什么发不出去。
  //   补一条按 **session.id** 反查：sessionId 是稳定的（`4a2c0243` 那种），跨 agent 实例不变。
  const tryOne = (c: QQChannel | undefined): { ch: QQChannel; rec: SessionRec } | undefined => {
    if (!c?.manager || !exec.agent) return undefined;
    const sid0 = String((exec.agent as { session?: { id?: string } })?.session?.id ?? '');
    const byAgent = c.manager.findByAgent(exec.agent as never);
    if (byAgent) return { ch: c, rec: byAgent } as { ch: QQChannel; rec: SessionRec };
    if (sid0) {
      const bySid = c.manager.findBySessionId(sid0) as SessionRec | undefined;
      if (bySid) {
        diag(`findSessionRec: 按 sessionId 命中 ${sid0.slice(0, 8)}（agent 引用不同，web 回合常见）`);
        return { ch: c, rec: bySid } as { ch: QQChannel; rec: SessionRec };
      }
    }
    return undefined;
  };
  if (ch) { const r = tryOne(ch); if (r) return r; }
  for (const b of channelBridges) {
    if (b === ch) continue;
    const r = tryOne(b);
    if (r) return r;
  }
  return undefined;
}

/**
 * 按当前执行 agent 会话归属的账号实例取图库/定时 store(多账号: 各实例 cwd 各库)。
 * 解析优先级: ① findSessionRec(undefined, exec) —— 遍历全部实例桥、按 exec.agent 精确匹配 record
 *             (不会张冠李戴; 旧代码 findSessionRec(channelOf(exec),…) 在 agent 未命中时会错落 primary);
 *            ② channelOf(exec) —— agent.ctx 的 qqChannel(本实例通道), 退而求其次;
 *            ③ 回退 primary 单例库。
 */
function stickerStoreOf(exec: { agent?: unknown }): ReturnType<typeof getStickerStore> {
  try {
    const s = findSessionRec(undefined, exec);
    if (s) {
      diag(`stickerStoreOf: 按 agent 命中实例 dir=${s.ch.manager.stickerDataDir}`);
      return getStickerStore(s.ch.manager.stickerDataDir);
    }
    const ch = channelOf(exec as never);
    if (ch) {
      diag(`stickerStoreOf: 走 agent.ctx 通道 dir=${ch.manager.stickerDataDir}`);
      return getStickerStore(ch.manager.stickerDataDir);
    }
  } catch (e) {
    diag(`stickerStoreOf: 解析异常 ${e instanceof Error ? e.message : String(e)}`);
  }
  // 回退 primary(2026-09-11 B类: 尽力按 exec 所属实例 ns 取, 避免串到别的实例的库)
  let ns: string | undefined;
  try {
    const s2 = findSessionRec(undefined, exec);
    ns = s2?.ch.manager.settingsNs;
  } catch { /* ignore */ }
  diag(`stickerStoreOf: 回退 primary${ns ? ` ns=${ns}` : ''}`);
  return getStickerStore(undefined, undefined, ns);
}

/** 装载本插件时把 qqChannel 一并注入(由 dsh-qqbot setup 提供) */
/**
 * @param opts.dataRoot 本实例的数据根（**显式传**，不要让函数自己去猜）。
 *   ★ 2026-11-06 事故：多实例下 `extRoot` 原来按
 *   `qqCh?.dataRoot || 全局桥[最后一个]?.dataRoot || ctx.cwd || process.cwd()` 解析，
 *   而 `channelBridges` 末尾可能是**另一个实例**的桥 ⇒ 加载了隔壁的数据根
 *   ⇒ 本实例 `.qqbot-extensions/tools` 里那 30 个工具一个都没注册（只剩有 expose 的 5 个）。
 *   调用方（session-manager）知道自己是谁，必须把根传进来。
 * @param opts.cwd 本实例的工作目录（扩展 runner 的 env.cwd）
 */
/**
 * @param opts.config 当前插件配置（2026-11-26，issue #94 加）。
 *   装载方 SessionManager 手里有 `this.config`，沿参数链传进来即可 ——
 *   这样工具可见性判定能读到用户配置，不必去猜或读全局。
 */
export async function apply(
  ctx: Context,
  opts?: { dataRoot?: string; cwd?: string; agent?: unknown; config?: ImQQBotConfig },
): Promise<void> {

  // ★★★ 2026-10-31：记住本插件的 apply ctx —— expose:'all' 的工具必须注册到**这个** ctx 上，
  //   才能和普通扩展工具（下面的 `ctx.tools.register`）处在同一个作用域。
  pluginApplyCtx = ctx;

  const toolsAny = (ctx as { tools?: unknown }).tools as { register?: (t: unknown) => unknown } | undefined;
  diag(`apply 调用: tools=${typeof toolsAny} register=${typeof toolsAny?.register} ctxKeys=${Object.keys(ctx as object).slice(0, 12).join(',')}`);

  const sendMediaTool = defineTool({
    name: 'send_media',
    description: '在当前 IM 会话（QQ / 飞书等已接入通道）给对方发送富媒体(图片/语音/视频/文件)。kind=image|voice|video|file；source=本地文件绝对路径 或 http(s) 网址。',
    parameters: {
      kind: { type: 'string', required: true, enum: ['image', 'voice', 'video', 'file'], description: '媒体类型' },
      source: { type: 'string', required: true, description: '本地绝对路径或 http(s) 网址' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [
        { type: 'text' as const, text: v.ok ? '已发送' : `发送失败: ${v.msg}` },
      ],
    },
    async execute(args, exec) {
      const _sess = findSessionRec(channelOf(exec as never), exec);
      if (!_sess) return { ok: false, msg: '未找到当前 IM 会话：可能刚重启或会话已空闲回收 —— 请回到**原来那个**聊天窗口发一条消息激活（群里如需 @ 请先 @ 我；在别的会话发只会新建记录，救不了这条）' };
      const ch = _sess.ch;
      const rec = _sess.rec;
      try {
        const srcOpt = /^https?:\/\//i.test(args.source)
          ? { url: args.source }
          : { localPath: args.source };
        // 本地大文件(>=5MB): 走后台任务——SDK 自动分片上传(prepare->parts->complete)耗时较长,
        // 工具立即返回不阻塞回合; 完成后/失败把系统消息写回会话, LLM 下轮自然知晓。
        if (srcOpt.localPath && typeof srcOpt.localPath === 'string') {
          let big = false;
          try { big = statSync(srcOpt.localPath).size >= FILE_ASYNC_MIN; } catch { big = false; }
          if (big && typeof srcOpt.localPath === 'string') {
            const lp = srcOpt.localPath as string;
            const st = statSync(lp);
            const fname = (lp.split(String.fromCharCode(92)).pop() || '').split('/').pop() || 'file';
            const seq = ++bgSeq;
            const agent = rec.agent as unknown;
            void ch.sender.sendMedia(rec.replyTarget, args.kind as never, { localPath: lp } as never)
              .then(async (r) => {
                await notifySession(agent, '[系统] 后台任务 #' + seq + ' 完成：已发送 ' + fname + '(' + fmtMB(st.size) + ')。');
                if (r && r.id) {
                  try {
                    const store = getStickerStore(ch.manager.stickerDataDir);
                    const sid = lookupId(store, lp);
                    if (sid) store.markUsed(sid);
                  } catch { /* 统计失败不影响发送 */ }
                }
                diag('bgSend #' + seq + ' ok ' + fname);
              })
              .catch(async (e) => {
                const msg = e instanceof Error ? e.message : String(e);
                await notifySession(agent, '[系统] 后台任务 #' + seq + ' 失败：' + msg + '（未发送完成, 可重试或改用小文件）');
                diag('bgSend #' + seq + ' fail ' + fname + ': ' + msg);
              });
            return { ok: true, msg: '📤 大文件 ' + fname + '(' + fmtMB(st.size) + ') 已提交后台任务 #' + seq + '——分片上传耗时较长, 完成/失败后会有系统消息通知' };
          }
        }
        const r = await ch.sender.sendMedia(rec.replyTarget, args.kind as never, srcOpt as never);
        // 发送成功且是图库里的本地图 → 标记"用过"(升正式区, 不入滚动清理)
        if (r?.id && srcOpt.localPath) {
          try {
            const store = getStickerStore(ch.manager.stickerDataDir);
            const sid = lookupId(store, srcOpt.localPath as string);
            if (sid) store.markUsed(sid);
          } catch { /* 统计失败不影响发送 */ }
        }
        return { ok: true, msg: r?.id ? String(r.id) : '' };
      } catch (e) {
        // 表情包闸门拒绝: 明确告知"不要重试", 避免 LLM 换图/反复尝试刷闸
        if (isStickerGateDenied(e)) {
          return { ok: false, msg: `表情包闸门拦截, 本轮不再尝试发图: ${e.message.replace(/^\[sticker-gate\]\s*/, '')}` };
        }
        return { ok: false, msg: e instanceof Error ? e.message : String(e) };
      }
    },
  });

  const downloadImMediaTool = defineTool({
    name: 'download_im_media',
    description: '按需下载当前官方 IM 会话（飞书 / Telegram / Discord 等）中的文件、视频、语音或未落盘图片到本地。当消息或聊天记录中出现 `im-media:#seq.index` 引用且需要查看/处理该附件时调用，仅限当前会话、自动缓存复用。',
    parameters: {
      ref: { type: 'string', required: true, description: '媒体引用，例如 im-media:#63.1 或 #63.1' },
      filename: { type: 'string', description: '可选：建议保存的文件名（便于保留后缀）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          ref: { type: 'string', required: true },
          localPath: { type: 'string' },
          filename: { type: 'string' },
          mime: { type: 'string' },
          bytes: { type: 'number' },
          cached: { type: 'boolean' },
          error: { type: 'string' },
        },
      },
      render: (_a, v: {
        ok: boolean;
        ref: string;
        localPath?: string;
        filename?: string;
        mime?: string;
        bytes?: number;
        cached?: boolean;
        error?: string;
      }) => {
        if (!v.ok) return [{ type: 'text' as const, text: `下载失败 (${v.ref}): ${v.error ?? '未知错误'}` }];
        const sizeStr = typeof v.bytes === 'number'
          ? (v.bytes >= 1048576 ? `${(v.bytes / 1048576).toFixed(2)}MB` : v.bytes >= 1024 ? `${(v.bytes / 1024).toFixed(1)}KB` : `${v.bytes}B`)
          : '';
        const meta = [v.mime, sizeStr, v.cached ? '命中本地缓存' : '已下载'].filter(Boolean).join(' · ');
        return [{ type: 'text' as const, text: `本地路径: ${v.localPath}${meta ? `\n(${meta})` : ''}` }];
      },
    },
    async execute(args, exec) {
      const _sess = findSessionRec(channelOf(exec as never), exec);
      if (!_sess) {
        return { ok: false, ref: String(args.ref ?? ''), error: '未找到当前 IM 会话，请先回到原聊天窗口发一条消息激活' };
      }
      const { ch, rec } = _sess;
      const mgrAny = ch.manager as unknown as {
        config?: ImQQBotConfig & { transport?: string; officialSatoriId?: string };
        ctx?: unknown;
      };
      const cfg = mgrAny.config;
      if (!cfg || cfg.transport !== 'official-im') {
        return { ok: false, ref: String(args.ref ?? ''), error: 'download_im_media 仅用于官方 IM 接管会话' };
      }
      const senderAny = ch.sender as unknown as {
        getImService?: () => ImServiceLike | undefined;
        getPeerContext?: (peerId: string) => { chatKey?: string } | undefined;
      };
      const platRef = rec.replyTarget?.platformRef as { chatKey?: string } | undefined;
      const chatKey = String(
        platRef?.chatKey
        || senderAny.getPeerContext?.(rec.peerId)?.chatKey
        || (cfg.officialSatoriId && rec.peerId ? `${cfg.officialSatoriId}|${rec.peerId}` : ''),
      ).trim();
      const imSvc = senderAny.getImService?.()
        ?? ((rootOf(mgrAny.ctx as never) as { get?: (k: string) => unknown } | undefined)?.get?.('im') as ImServiceLike | undefined);
      const res = await downloadOfficialImMedia({
        im: imSvc,
        chatKey,
        ref: args.ref,
        dataRoot: dataRootOf(cfg),
        filename: args.filename,
        logger: loggerLike(exec as never),
        signal: (exec as { signal?: AbortSignal }).signal,
      });
      if (!res.ok) return { ok: false, ref: res.ref, error: res.error };
      return {
        ok: true,
        ref: res.ref,
        localPath: res.localPath,
        filename: res.filename,
        mime: res.mime,
        bytes: res.bytes,
        cached: res.cached,
      };
    },
  });

  const recallTool = defineTool({
    name: 'recall_message',
    description: '撤回本机器人最近发给当前 QQ 会话的消息。index 缺省 1(=最近一条)，2=倒数第 2 条，以此类推。',
    parameters: {
      index: { type: 'integer', description: '要撤的倒数第几条(默认1)' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [
        { type: 'text' as const, text: v.ok ? '已撤回' : `撤回失败: ${v.msg}` },
      ],
    },
    async execute(args, exec) {
      const _sess = findSessionRec(channelOf(exec as never), exec);
      if (!_sess) return { ok: false, msg: '未找到当前 QQ 会话：可能刚重启或会话已空闲回收 —— 请回到**原来那个** QQ 会话发一条消息激活（群里要 @ 我；在别的会话发只会新建记录，救不了这条）' };
      const ch = _sess.ch;
      const rec = _sess.rec;
      const rawIdx = (args as { index?: number }).index;
      const idx = rawIdx == null || !Number.isFinite(rawIdx) ? 1 : rawIdx;
      try {
        const ok = await ch.sender.recallByIndex(rec.replyTarget, idx);
        return ok ? { ok: true, msg: '' } : { ok: false, msg: `第${idx}条无可撤回消息或已超时` };
      } catch (e) {
        return { ok: false, msg: e instanceof Error ? e.message : String(e) };
      }
    },
  });

  const listStickersTool = defineTool({
    name: 'list_stickers',
    // 2026-11-13：只读工具标记为并发安全 —— 宿主 (tools/batch) 会把同一 step 内的多个 safe 调用并行跑
    isConcurrencySafe: () => true,
    description: '(聊天加分项,气氛对就大胆用!)按情绪关键词搜本地表情包库, 挑最贴切的一张用 send_media(kind=image, source=路径) 发出去(一次最多一张); 实在查不到贴切的才回纯文字。',
    parameters: {
      query: { type: 'string', description: '语义关键词(可空=最近收藏; 匹配标签与描述)' },
      tag: { type: 'string', description: '标签过滤(可空)' },
      limit: { type: 'integer', description: '返回条数 1~20(默认 3)' },
      // 2026-11-11：默认输出**精简版**（desc 截 60 字 + 带 id），省 token；
      // 需要完整描述时显式传 verbose=true（外部作者反馈"模型挑图得吃完整 desc，又慢又费 token"）
      verbose: { type: 'boolean', description: '返回完整描述(默认精简,只给前 60 字)' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          msg: { type: 'string', required: true },
          items: {
            type: 'array', required: true,
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                path: { type: 'string', required: true },
                tags: { type: 'array', required: true, items: { type: 'string' } },
                desc: { type: 'string', required: true },
                used: { type: 'integer', required: true },
                formal: { type: 'boolean', required: true },
                src: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_a, v: { ok: boolean; msg: string; items: Array<{ id?: string; path: string; tags: string[]; desc: string; used: number; formal: boolean; src: string }> }) => {
        if (!v.ok) return [{ type: 'text' as const, text: `查询失败: ${v.msg}` }];
        if (v.items.length === 0) {
          return [{ type: 'text' as const, text: '表情包库中无匹配,不建议发图,只回文字即可' }];
        }
        return v.items.map((it, i) => ({
          type: 'text' as const,
          text: `${i + 1}. [${it.tags.length > 0 ? it.tags.join('/') : '未打标'}] 用过${it.used}次${it.desc ? `\n   描述: ${it.desc.slice(0, 120)}` : ''}\n   → ${it.path}`,
        }));
      },
    },
    async execute(args, exec) {
      try {
        const store = stickerStoreOf(exec as never);
        const limitRaw = (args as { limit?: number }).limit;
        // 默认 3 条(2026-09-12 token 瘦身: 每条含描述+路径, 5 条≈白烧几十 token, 3 条足够挑图)
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(20, Math.floor(limitRaw ?? 3))) : 3;
        const hits = store.search({
          q: (args as { query?: string }).query ?? '',
          tag: (args as { tag?: string }).tag ?? '',
          limit,
        });
        return {
          ok: true,
          msg: '',
          items: hits.map(h => ({
            id: h.id,
            path: h.path,
            tags: h.tags,
            desc: String(h.desc ?? '').slice(0, (args as { verbose?: boolean }).verbose ? 400 : 60),
            used: h.useCount,
            formal: h.layer === 'library',
            src: h.sourceGroup ?? '',
          })),
        };
      } catch (e) {
        return { ok: false, msg: e instanceof Error ? e.message : String(e), items: [] };
      }
    },
  });

  /** 按 path / id 前缀 / 来源URL 定位条目(list_stickers 的 path、或群消息里那张图的 URL 都行) */
  const lookupId = (store: ReturnType<typeof getStickerStore>, ref: string): string | undefined => {
    const r = (ref ?? '').trim();
    if (!r) return undefined;
    const direct = store.get(r);
    if (direct) return direct.id;
    if (/^https?:\/\//i.test(r)) {
      const byUrl = store.findBySourceUrl(r);
      if (byUrl) return byUrl.id;
    }
    if (r.includes('\\') || r.includes('/')) {
      const hit = store.search({ q: '', limit: 200, includeTrash: true }).find((h) => h.path === r);
      if (hit) return hit.id;
    }
    for (const it of store.search({ q: '', limit: 200, includeTrash: true })) {
      if (it.id.startsWith(r)) return it.id;
    }
    return undefined;
  };

  const tagStickerTool = defineTool({
    name: 'sticker_tag',
    description: '(主动维护)看到值得留的图就收藏+打标(群友发的有梗/好图, 不管这轮发不发): tags=逗号分隔中文短标签(如 爆笑,元气), desc=一句"画面+情绪+适用场合"; 缺标签的图(见 sticker_untagged)也用它补。想省视觉额度可传 vision=false(只对已在库的图打标)。',
    parameters: {
      sticker: { type: 'string', required: true, description: '图片URL 或 本地绝对路径(也可传 list_stickers 返回的路径)' },
      tags: { type: 'string', description: '逗号分隔中文标签,如 开心,元气,打招呼' },
      desc: { type: 'string', description: '一句中文详细描述(画面+情绪+适合场合)' },
      vision: { type: 'boolean', description: '图不在库时是否先识图生成草稿,默认true' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.ok ? v.msg : `失败: ${v.msg}` }],
    },
    async execute(args, exec) {
      try {
        const a = args as { sticker?: string; tags?: string; desc?: string; vision?: boolean };
        const store = stickerStoreOf(exec as never);
        const sticker = (a.sticker ?? '').trim();
        if (!sticker) return { ok: false, msg: 'sticker 不能为空' };
        const userTags = (a.tags ?? '').split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
        const userDesc = (a.desc ?? '').trim() || undefined;
        if (!userTags.length && !userDesc && a.vision === false) {
          return { ok: false, msg: 'tags/desc 至少给一个(或允许 vision 识图生成草稿)' };
        }

        let id = lookupId(store, sticker);
        let created = false;
        if (!id) {
          if (/^https?:\/\//i.test(sticker)) {
            const r = await store.capture(sticker, { sourceUrl: sticker }, undefined);
            if (r.status === 'error') return { ok: false, msg: `下载收藏失败: ${r.error}` };
            id = r.id;
            created = r.status === 'new';
          } else if (existsSync(sticker)) {
            const r = await store.importLocalFile(sticker);   // 2026-09-13 起 async(内部要算感知哈希 dHash)
            if (r.status === 'error') return { ok: false, msg: `导入失败: ${r.error}` };
            id = r.id;
            created = r.status === 'new';
          } else {
            return { ok: false, msg: '找不到这张图(图不在库里,且给的不是有效URL/路径)' };
          }
        }

        const userHas = userTags.length > 0 || !!userDesc;
        if (!created) {
          // 已在库: 给了内容→部分更新; 没给内容→不覆盖现有, 仅当该图本来空(待整理)才识图补
          const meta = store.get(id as string);
          if (userHas) {
            store.setDescTags(id as string, userTags.length ? userTags : undefined, userDesc);
            store.promote(id as string); // 主动打标=认可这张图 → 升正式区, 不入自动滚动清理
            return { ok: true, msg: '已更新标签/描述 ✓(并标记为收藏保留)' };
          }
          if (meta?.needsDescribe && a.vision !== false) {
            try {
              const p = store.pathOf(id as string);
              if (p) {
                const draft = await autoTagImage(p, '');
                if (draft) {
                  store.setDescTags(id as string, draft.tags, draft.desc);
                  return { ok: true, msg: `该图原无标签/描述,已识图补标: [${draft.tags.join('/')}]` };
                }
              }
            } catch { /* 草稿失败则提示用户手填 */ }
            return { ok: true, msg: '该图原无标签/描述,识图失败,请传 tags/desc 手动补' };
          }
          const cur = store.get(id as string);
          return {
            ok: true,
            msg: `该图已在库里(标签: ${(cur?.tags ?? []).join('/') || '无'}${cur?.desc ? `; 描述: ${cur.desc.slice(0, 60)}` : ''})。想改请传 tags/desc`,
          };
        }

        // 新收藏: 识图草稿(默认) + 用户内容覆盖
        let t: string[] | undefined = userTags.length ? userTags : undefined;
        let d: string | undefined = userDesc;
        const needDraft = !t && !d;
        if (needDraft && a.vision !== false) {
          try {
            const p = store.pathOf(id as string);
            if (p) {
              const draft = await autoTagImage(p, '');
              if (draft) { t = draft.tags; d = draft.desc; }
            }
          } catch { /* 草稿失败则留待整理 */ }
        }
        if (t || d) store.setDescTags(id as string, t, d);
        store.promote(id as string); // 主动收藏 → 正式区(不参与自动滚动清理)
        const tagsShown = (t ?? []).join('/') || '无';
        return { ok: true, msg: `已收藏并打标 [${tagsShown}]` };
      } catch (e) {
        return { ok: false, msg: e instanceof Error ? e.message : String(e) };
      }
    },
  });

  const deleteStickerTool = defineTool({
    name: 'sticker_delete',
    description: '把表情包库里的某张图送进回收站(30天后自动清,期间可用 sticker_restore 找回)。当这张图不合适/不想要/发出去被嫌弃时用。sticker=那张图的本地路径(来自 list_stickers)或群图URL。',
    parameters: {
      sticker: { type: 'string', required: true, description: '要操作的图: list_stickers 查到的本地路径 / 或当时群消息里那张图的图片URL' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.ok ? '已送回收站(30天内可找回)' : `失败: ${v.msg}` }],
    },
    async execute(args, exec) {
      try {
        const store = stickerStoreOf(exec as never);
        const id = lookupId(store, (args as { sticker?: string }).sticker ?? '');
        if (!id) return { ok: false, msg: '找不到这张图(请先用 list_stickers 拿到准确 path)' };
        store.markTrash(id);
        return { ok: true, msg: '' };
      } catch (e) {
        return { ok: false, msg: e instanceof Error ? e.message : String(e) };
      }
    },
  });

  const restoreStickerTool = defineTool({
    name: 'sticker_restore',
    description: '从回收站找回一张图(取消删除)。sticker=回收站里那张图的路径或URL。',
    parameters: {
      sticker: { type: 'string', required: true, description: '回收站中那张图的路径或URL' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.ok ? '已找回 ✓' : `失败: ${v.msg}` }],
    },
    async execute(args, exec) {
      try {
        const store = stickerStoreOf(exec as never);
        const id = lookupId(store, (args as { sticker?: string }).sticker ?? '');
        if (!id) return { ok: false, msg: '找不到(请确认在回收站且路径准确)' };
        store.restore(id);
        return { ok: true, msg: '' };
      } catch (e) {
        return { ok: false, msg: e instanceof Error ? e.message : String(e) };
      }
    },
  });

  const statsStickerTool = defineTool({
    name: 'sticker_stats',
    // 2026-11-13：只读工具标记为并发安全 —— 宿主 (tools/batch) 会把同一 step 内的多个 safe 调用并行跑
    isConcurrencySafe: () => true,
    description: '查看表情包库概况(总数/各分区/未打标数/占用)。想了解库存或准备整理时用: 若"未打标"数大于0, 接着用 sticker_untagged 翻出未整理图并 sticker_tag 补标, 保持弹药库好用。',
    parameters: {},
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.msg }],
    },
    async execute(_args, exec) {
      try {
        const s = stickerStoreOf(exec as never).stats();
        const mb = (s.totalBytes / 1024 / 1024).toFixed(1);
        return {
          ok: true,
          msg: `表情包库: 共${s.total}张(候选${s.candidate}/正式${s.library}/回收站${s.trash}/负${s.negative}), 未打标${s.untagged}张, 占用${mb}MB`,
        };
      } catch (e) {
        return { ok: false, msg: e instanceof Error ? e.message : String(e) };
      }
    },
  });

  const untaggedStickerTool = defineTool({
    name: 'sticker_untagged',
    // 2026-11-13：只读工具标记为并发安全 —— 宿主 (tools/batch) 会把同一 step 内的多个 safe 调用并行跑
    isConcurrencySafe: () => true,
    description: '(日常整理巡检,AI应主动做)列出表情包库里还没整理完的图(缺标签或缺介绍)。群里没活/或想维护图库时先调它(也可先 sticker_stats 看有没有未打标), 发现有图就逐张用 sticker_tag 补标签和一句描述; 库越干净, list_stickers 搜图越准。参数 a: 1=全部(候选+收藏) 2=只看收藏(正式文件夹)。可选 limit(每批条数, 默认20, 上限100)、offset(跳过前N条, 翻页用)。',
    parameters: {
      a: { type: 'integer', enum: [1, 2], required: true, description: '1=查全部 2=只查收藏文件夹(正式)' },
      limit: { type: 'integer', description: '每批返回条数(1-100, 默认20)' },
      offset: { type: 'integer', description: '跳过前 N 条(翻页用, 默认0)' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.msg }],
    },
    async execute(args, exec) {
      try {
        const store = stickerStoreOf(exec as never);
        const onlyLibrary = args.a === 2;
        const limit = Math.min(100, Math.max(1, Math.floor(args.limit ?? 20)));
        const offset = Math.max(0, Math.floor(args.offset ?? 0));
        // untagged 查询语义=标签与介绍都空; 这里要"缺任一即算未整理", 故全量取回后过滤
        const all = store.queryAll({ layer: onlyLibrary ? 'library' : undefined, q: undefined, untagged: false, includeTrash: false });
        const miss = all.filter((it) => it.layer !== 'negative' && ((!it.tags || it.tags.length === 0) || !it.desc));
        const total = miss.length;
        const end = Math.min(total, offset + limit);
        const page = miss.slice(offset, end);
        const lines = page.map((it, i) => {
          const lackTag = !it.tags || it.tags.length === 0;
          const lackDesc = !it.desc;
          const lack = lackTag && lackDesc ? '缺标签+介绍' : lackTag ? '缺标签' : '缺介绍';
          return `${offset + i + 1}. [${it.layer === 'library' ? '收藏' : '候选'}] ${lack} ${it.path || ''}`;
        });
        const scopeTxt = onlyLibrary ? '收藏文件夹' : '全部(候选+收藏)';
        const more = total > end ? `\n(还有 ${total - end} 张, 想看更多请传 offset=${end} 继续翻页)` : '';
        return {
          ok: true,
          msg: total === 0
            ? `🎉 ${scopeTxt}里的图都整理好了(都带标签和介绍)`
            : `未整理完的图(${scopeTxt}): 共 ${total} 张, 显示第 ${offset + 1}-${end} 张:\n${lines.join('\n')}${more}\n想补的用 sticker_tag 打标/写介绍(图路径就是上面返回的)。`,
        };
      } catch (e) {
        return { ok: false, msg: e instanceof Error ? e.message : String(e) };
      }
    },
  });

  const scheduleTimerTool = defineTool({
    name: 'schedule_timer',
    description: '给自己(当前 QQ 会话)安排定时任务: 到点后系统会把 prompt 作为新消息注入本会话, 你会带着上下文处理并回复到 QQ。kind=once(一次性, 默认)或 daily(每天固定时刻)。once 用 seconds(N 秒后, ≥30) 或 atTime(今天 HH:MM, 已过则明天); daily 必填 atTime(HH:MM)。seconds 与 atTime 至少给一个。同一会话同一时刻的每日任务不要重复建。',
    parameters: {
      kind: { type: 'string', enum: ['once', 'daily'], description: 'once=一次性(默认); daily=每天固定时刻' },
      seconds: { type: 'integer', description: '多少秒后触发(仅 once; ≥30)' },
      atTime: { type: 'string', description: '几点几分 24h 制 HH:MM(如 08:30; once 且无 seconds 时=今天该点已过则明天; daily 必填)' },
      prompt: { type: 'string', required: true, description: '到点后注入本会话的提示内容(≤800字), 写清要你做什么' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.ok ? v.msg : `定时失败: ${v.msg}` }],
    },
    async execute(args, exec) {
      const _sess = findSessionRec(channelOf(exec as never), exec);
      if (!_sess) return { ok: false, msg: '未找到当前 QQ 会话：可能刚重启或会话已空闲回收 —— 请回到**原来那个** QQ 会话发一条消息激活（群里要 @ 我；在别的会话发只会新建记录，救不了这条）' };
      const ch = _sess.ch;
      const rec = _sess.rec;
      try {
        const store = getScheduleStore(ch.manager.scheduleDataDir);
        const r = store.add({
          kind: (args.kind as 'once' | 'daily' | undefined) ?? undefined,
          scope: rec.scope,
          peerId: rec.peerId,
          seconds: args.seconds,
          atTime: args.atTime,
          prompt: args.prompt,
        });
        if (!r.ok || !r.id) return { ok: false, msg: r.error ?? '创建失败' };
        const job = store.get(r.id);
        let whenDesc = '';
        if (job) {
          if (job.kind === 'daily') {
            whenDesc = `每天 ${job.atTime}`;
          } else {
            const nf = store.nextFireAt(job);
            whenDesc = nf ? new Date(nf).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '稍后';
          }
        }
        return { ok: true, msg: `✅ 已创建${job?.kind === 'daily' ? '每日' : '一次性'}定时任务(id=${r.id}, ${whenDesc}触发)。到点我会自动收到提示并处理。可用 schedule_cancel 查看/取消。` };
      } catch (e) {
        return { ok: false, msg: e instanceof Error ? e.message : String(e) };
      }
    },
  });

  const scheduleCancelTool = defineTool({
    name: 'schedule_cancel',
    description: '取消/删除当前会话的定时任务。不带 id 调用会列出本会话全部定时任务(id+时间+内容)供挑选; 带 id 则删除该任务。',
    parameters: {
      id: { type: 'string', description: '要删除的任务 id(不填=列出本会话所有定时任务)' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.msg }],
    },
    async execute(args, exec) {
      const _sess = findSessionRec(channelOf(exec as never), exec);
      if (!_sess) return { ok: false, msg: '未找到当前 QQ 会话：可能刚重启或会话已空闲回收 —— 请回到**原来那个** QQ 会话发一条消息激活（群里要 @ 我；在别的会话发只会新建记录，救不了这条）' };
      const ch = _sess.ch;
      const rec = _sess.rec;
      const store = getScheduleStore(ch.manager.scheduleDataDir);
      if (!args.id) {
        const mine = store.list().filter(j => j.scope === rec.scope && j.peerId === rec.peerId);
        if (mine.length === 0) return { ok: true, msg: '本会话暂无定时任务。' };
        const lines = mine.map(j => {
          const when = j.kind === 'daily'
            ? `每天 ${j.atTime}`
            : j.dueAt
              ? new Date(j.dueAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
              : '';
          return `- id=${j.id} ${j.kind === 'daily' ? '每日' : '一次性'} ${when}${j.enabled ? '' : ' [已停用]'} | ${(j.prompt ?? '').slice(0, 60)}`;
        });
        return { ok: true, msg: `本会话定时任务共 ${mine.length} 条:\n${lines.join('\n')}\n要删除哪条, 请带对应 id 再调用 schedule_cancel。` };
      }
      const job = store.get(args.id);
      if (!job || job.scope !== rec.scope || job.peerId !== rec.peerId) {
        return { ok: false, msg: `任务 ${args.id} 不存在或不属于本会话` };
      }
      store.remove(args.id);
      return { ok: true, msg: `🗑️ 已删除定时任务 ${args.id}` };
    },
  });

  // text_wait: 分条连发的「停顿」工具（2026-12-05 主人定，原 text_break 退役）——
  //   机制没变：每次工具调用都会结束当前 assistant message ⇒ 正文被切成独立的一条条消息。
  //   变的是语义和参数：从「随便填个占位、纯打断」改成「等 N 毫秒再返回」，于是
  //     ① 模型不用再"先打点、后开口"（issue #122 里 47/47 次空正文前置的诱因之一）；
  //     ② QQ 上真的会有间隔，像真人说一段、停一下、再说下一段；
  //     ③ 参数只有一个数字，没有"随便填"的歧义。
  //   ⚠️ 它仍然是工具调用（工具块照样会收尾），所以 #122 建议的「出站清洗协议残尾」仍要做。
  //   ⚠️ 数量不限制: 连发条数由「出站方式」控制(适配主动默认=同一条入站消息前5条被动回复、
  //     第6条起自动转主动), 工具本身无 5 条限制; 5 条上限是旧「被动回复同一 msg」的 QQ 限制。
  const textWaitTool = defineTool({
    name: 'text_wait',
    description: '分条连发的「停顿」：先写一段正文，再调用本工具（ms=停顿毫秒数），等它返回后继续写下一段 —— 对方会先收到上一段，隔一会儿再收到下一段。⚠️ 正文还没写时不要调用它（那等于"还没开口先停一下"，会把这一轮该说的话挤丢）；一次回复最多用 2~3 次，常用 600~1500ms。',
    parameters: {
      // ⚠️ 2026-12-05（子代理审查）：原来写 `required: true`，但宿主在 execute 之前就会校验参数 ——
      //   缺必填直接判 INVALID_ARGS，`clampTextWaitMs` 的"默认 800"分支在生产路径上**永远到不了**。
      //   改成可选（定义类型里 required 只允许字面量 true，所以**省略字段**即"可选"）：
      //   模型偶尔漏参数时按 800ms 走，而不是整条工具调用失败。
      ms: { type: 'number', description: '停顿毫秒数：常用 600~1500；允许 200~5000，超出会被夹到边界；不填默认 800' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true } },
      },
      // ⚠️ 2026-09-30 修: render 空文本 → 空 tool_result → DeepSeek 400 INVALID_REQUEST
      render: () => [{ type: 'text' as const, text: '·' }],
    },
    async execute(args, exec) {
      const ms = clampTextWaitMs(args.ms);
      await new Promise<void>((resolve) => {
        const signal = (exec as unknown as { signal?: AbortSignal } | undefined)?.signal;
        let timer: ReturnType<typeof setTimeout> | undefined;
        // ★ 2026-12-05（外部审查 P2）：正常到点时**必须摘掉 abort 监听** ——
        //   宿主在 caller === wrapper 时直接把回合级 signal 透传进来（不复制、dispose 是空函数），
        //   不摘的话每次 text_wait 都会在同一条 signal 上叠一个闭包。
        const finish = (): void => {
          if (timer !== undefined) clearTimeout(timer);
          timer = undefined;
          try { signal?.removeEventListener('abort', onAbort); } catch { /* ignore */ }
          resolve();
        };
        // 回合被 abort（用户发新消息 / reply_gate）时就立刻收手，别把回合拖在那儿。
        const onAbort = (): void => { finish(); };
        timer = setTimeout(finish, ms);
        if (!signal) return;
        if (signal.aborted) { finish(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
      });
      return { ok: true };
    },
  });

  // reply_gate: 回复闸门(实验, 2026-09-05, 主人设想: 让 AI"自主判定要不要回", 判定不吃瓜时由宿主硬终止回合,
  // 实现"真·静默吃瓜"。机制参考 dsh-task-control: agent.cancel({kind:'user'},{keepInbox:true}) 立即切断当前回合输出)。
  // ⚠️ 描述只讲"什么时候该用它"和两个分支的效果, 不给具体场景规则(写死规则会导致静默率过高)。
  const replyGateTool = defineTool({
    name: 'reply_gate',
    // ★ 2026-10-29（主人定，纠正旧语义）：这是**"闭嘴"开关，不是"开口"开关**。
    //   旧描述写「开始回复前先调用它」，但实测模型根本不会每轮都调（该回的轮次它直接回了）——
    //   说明"每轮都要调用"既做不到、也不必要；真正必须的是**每轮都要判断**。
    //   ⇒ 描述改成「判断要回就直接回、不用调；判断不该说话才调用」，顺带消掉 issue #28 的结构问题：
    //     回复路径上不再多一条工具回执，上下文末尾仍是群友那句话。
    description: '回复闸门（**只在你不回复时**才调用）: 每轮先自己判断"这一轮该不该说话"——判断要回，就**直接回复**，不要调用本工具; 判断这一轮不该说话(没@你、话题与你无关、没必要插嘴)，就调用它传 reply:false，本回合立即静默终止，你不会再输出任何内容(这条消息就像没发生过)。默认行为是"正常回复"，所以不调用它 = 照常说话。' +
      '\n✅ **收到 reply:false 后，你会看到一条 `tool call aborted` 之类的"报错" —— 那正是「静默成功」本身**（本工具就是靠中断输出实现的，设计如此），不是工具坏了、也不是调用失败。看到它请直接收手，什么都不用做、也不用重试。' +
      '\n⛔ **不要为了"想安静"去动别的开关**（例如把出站模式切成 silent/静默）：那会影响**后续所有回合**，而你要的只是"这一轮别说话"。要静默，只走本工具。' +
      '\n⚠️ 传 reply:false 后**不要再调用任何工具**(包括记笔记、记喜好、发表情包): 本回合已经关闭, 那些调用会被直接中止 —— 想记录的话, 留到下一次开口的回合里做。' +
      '\n🚫 **私聊(c2c)里、或被 @ 时，永远不要调用本工具**：私聊是主人一对一找你说话，静默等于不回话；被 @ 是明确在叫你。这两种情况直接回，闸门只用于群里「旁观」的回合。' +
      '\n⚠️ **reply 语义只看布尔值**：reply:false = 这一轮静默；reply:true = 继续回复。reason 必须与 reply 一致 —— 如果 reason 里明确写着"该回/必须回/需要回"，就不要传 reply:false；而「不需要回复」「已经有群友回答了」这类是**否定/已答语境**，传 reply:false 是**对的**，不会被拦。',
    parameters: {
      reply: { type: 'boolean', required: true, description: 'false=静默终止本回合(不再输出任何内容); true=正常继续(一般用不到 —— 想说话就直接说, 不必调本工具)' },
      reason: { type: 'string', required: true, description: '为什么这一轮不说话, 如"未@且话题无关" / "只是别人在聊天" / "已经问过她了"' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          stopped: { type: 'boolean', required: true },
          note: { type: 'string', description: '被私聊拦下时的回执说明（此时 stopped=false，本回合照常开口）' },
        },
      },
      render: (_a, v: { ok: boolean; stopped: boolean; note?: string }) => [
        { type: 'text' as const, text: v.note ? String(v.note) : v.stopped
          ? '(已静默: 本回合终止, 不再回复)'
          // ★ 2026-10-29（issue #28）：原来是「(继续回复)」—— 括号舞台提示体，天然被读成"接着演"，
          //   而闸门把回合劈成两段后，待回的那条消息已被挤到上下文中间，末尾只剩这句提示 ⇒
          //   模型最省力的行为就是**续写聊天记录 / 代写群友台词**。这里把输出契约直接写进回执。
          : '(闸门已开：只写你自己这一条要发的话 —— 不要替群友写台词、不要输出 [昵称] 形式的对话行、不要续写后面的对话)' },
      ],
    },
    async execute(args, exec) {
      if (args.reply === false) {
        let sessionKey = '';
        try { sessionKey = (await resolveCtxMemoEnv(exec))?.sessionKey ?? ''; } catch { /* ignore */ }
        // ★ 2026-11-27（实测事故）：私聊里闸门恒开 —— 私聊是主人一对一找它说话，静默等于不回话。
        //   本地 27B 在无思考档位下会把本工具当成"开口开关"，连传 reply:false（reason 里却写着"要回复"），
        //   cancel 掉整个回合 ⇒ 用户只看到 tool call aborted、一个字都没收到（11-27 夜里连续复现）。
        //   所以在真正取消之前先判会话类型：c2c 一律放行（stopped:false + 回执说清楚），不 cancel。
        // ⚠️ c2c 判定要**与出站侧同源**（那边用 `record.scope`）：只嗅 sessionKey 字符串不够稳 ——
        //   `resolveCtxMemoEnv` 拿不到时会回空串，而 `''.includes(':c2c:') === false`
        //   ⇒ 私聊被当成群聊 ⇒ 照旧 cancel（本 bug 原样复活）。所以优先取记录里的 scope。
        let scopeOfSession = '';
        try {
          const gotOf = findSessionRec(channelOf(exec as never), exec as never) as { rec?: { scope?: string } } | undefined;
          scopeOfSession = String(gotOf?.rec?.scope ?? '');
        } catch { /* ignore */ }
        const isC2c = scopeOfSession === 'c2c' || (!!sessionKey && sessionKey.includes(':c2c:'));
        if (isC2c) {
          return { ok: true, stopped: false, note: '(私聊必须开口：闸门在私聊恒开 —— 直接写你要说的那句话，不要静默)' };
        }
        // ★ 2026-11-28（实测事故）：小傻龙群里 @ 提问，模型传 reply:false 且 reason="用户直接@我提问，需要回复"，
        //   闸门照单 cancel ⇒ turn/end aborted(hook reply_gate: 本轮静默)，用户只看到 tool call aborted。
        //   这是 27B 无思考档位下的布尔语义反转：reason 说要回，reply 却传了 false。
        //   命中矛盾时不 cancel，返回明确回执让模型直接开口；正常静默仍走原 cancel 路径。
        //   ⚠️ 判定**不能**按"整串里有没有某几个词"—— 否定是**分句局部**的：
        //      「未@我，不需要回复」「已经有群友回答了」都是正常静默，
        //      而「群友已经@我了，必须回复」是矛盾 —— 三者都含"已经/回答"类词，
        //      只有**逐处就近判否定**才分得开（见 shared/reply-gate-reason.ts）。
        const reason = typeof args.reason === 'string' ? args.reason : '';
        // ⚠️ 判定收在 `shared/reply-gate-reason.ts` —— 与 outbound 的出站静默**共用一份**，
        //   别在这里再写一条正则（两处不同步就是"工具放行了、出站还在静默"这类怪象）。
        //   否定 / 已答语境优先：「未@我，不需要回复」「已经有群友回答了」都**不算**矛盾。
        if (isContradictoryReplyFalse(reason)) {
          return { ok: true, stopped: false, note: '(自相矛盾：reason 说要回复却传 reply=false —— 直接写你要说的那句话，不要再调本工具，也不要静默)' };
        }
        try {
          const agent = (exec as unknown as { agent?: unknown }).agent as
            | { cancel?: (kind: unknown, opts?: unknown) => unknown }
            | undefined;
          if (agent && typeof agent.cancel === 'function') {
            // ★ 2026-11-23（主人实测）：原来用 `{kind:'user'}` —— 宿主会把它当成**用户主动取消**，
            //   界面显示"已停止"，并且此后该会话的入站容易被标成"(插话)"（与别的会话在思考的时间重合，
            //   看起来像串会话）。语义上我们只是"插件判定本轮不开口"，用 hook 取消才准确。
            agent.cancel({ kind: 'hook', reason: 'reply_gate: 本轮静默' }, { keepInbox: true });
          }
        } catch {
          /* cancel 抛错也按静默处理 */
        }
        return { ok: true, stopped: true };
      }
      return { ok: true, stopped: false };
    },
  });

  // outbound_mode: 出站模式开关(2026-09-07, 主人定) —— 让 AI 自己决定三档(不含 nothink!)
  // ⚠️ 安全边界: nothink(完全不思考)禁止 AI 自切(防锁死, 主人只能在设置页配; 唤醒走 /outmode 斜杠)。
  // 切换走 outbound-mode-switch 注册表 → live 热生效 + settings 持久化 → dock/设置一致。
  const outboundModeTool = defineTool({
    name: 'outbound_mode',
    description:
      '出站模式开关(自己决定, 热更新不用重启): adaptive=适配主动(默认: 真人消息前5条带引用、连发自动转独立消息不被QQ吞); detail=详细主动(聊天同 adaptive, 额外把工具调用/工具结果也推到QQ —— 主人要看进度时用, 消息会变多, 用完切回); passive=被动(始终回最后一条, 连发约4~5条后被QQ吞); silent=完全不出站(照常思考但不发, 潜水观察)。nothink 那档只能主人在设置页配。' +
      '\n怎么选: 正常聊天/被@→adaptive · 主人要看工具进度→detail · 想保持引用感→passive · 判断不该在群里说话→silent',
    parameters: {
      mode: { type: 'string', required: true, enum: ['adaptive', 'detail', 'passive', 'silent'], description: '目标模式: adaptive(默认推荐) / detail(详细主动: 连工具调用一起推) / passive / silent' },
      reason: { type: 'string', required: true, description: '为什么切到这档(简短理由)' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true }, mode: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string; mode: string }) => [
        { type: 'text' as const, text: v.ok ? `(出站模式 → ${v.mode})` : `切换失败: ${v.msg}` },
      ],
    },
    async execute(args, exec) {
      if (args.mode !== 'adaptive' && args.mode !== 'detail' && args.mode !== 'passive' && args.mode !== 'silent') {
        return { ok: false, msg: '只允许 adaptive/detail/passive/silent(nothink 需主人在设置页配置)', mode: String(args.mode ?? '') };
      }
      // 多实例修复(2026-09-11): 按当前会话所属实例(ns)切换 —— 原全局单例 writer 会被多实例覆盖,
      // 导致切到别的实例的 config(dock 显示与实际不符)。
      let ns: string | undefined;
      try {
        const _sess0 = findSessionRec(channelOf(exec as never), exec as never);
        ns = _sess0?.ch.manager.settingsNs;
      } catch { /* 解析失败则交给 switchOutboundMode 单实例兜底 */ }
      const r = await switchOutboundMode(args.mode, ns);
      if (!r.ok) return { ok: false, msg: r.msg, mode: r.mode };
      // 切换成功后用 bot 直发确认消息(绕过出站路由): 即使切到 silent(不出站)/被动,
      // 主人也一定能收到"模式已切换"的通知(与 send_media 同款工具直发通道, 不受 outboundMode 拦截)。
      const MODE_LABEL: Record<string, string> = {
        adaptive: '适配主动(推荐默认): 真人消息前5条带引用回你, 连发自动转独立消息',
        detail: '详细主动: 聊天同适配主动, 额外把工具调用/工具结果也推给你(看进度用)',
        passive: '被动: 始终回复你那条(连发约4~5条后被QQ吞)',
        silent: '完全不出站: 照常思考但这条回复不发出(潜水观察用; web上仍可对话)',
      };
      try {
        const _sess = findSessionRec(channelOf(exec as never), exec as never);
        if (_sess) {
          const confirm = `⇄ 出站模式已切换: **${r.mode}**\n${MODE_LABEL[r.mode] ?? ''}\n(由 outbound_mode 工具切换, bot 直发确认)`;
          await _sess.ch.sender.sendMarkdown(_sess.rec.replyTarget, confirm);
        }
      } catch (err) {
        diag(`outbound_mode 确认消息直发失败: ${err instanceof Error ? err.message : String(err)}`);
      }
      return { ok: true, msg: r.msg, mode: r.mode };
    },
  });

  // ── QQ 群管理工具组(2026-09-05, P2; 依赖 config.groupAdmin.enabled + 机器人=群管理员) ──
  // 危险写操作(审批/禁言)仅按主人指示执行(工具描述写死约束); owners 白名单接入留待后续,
  // 官方未开放能力(踢人/成员列表)由 client FEATURE_GATES 返回人话, 不在本层重复。
  // 目标群解析(2026-09-05 主人定): QQ 群会话 → 当前群; web/非群会话 → config.groupAdmin.manageGroup
  // ("对话里管一个群"不依赖会话形态; 多群管理走设置 UI⑥ P3)。
  // ⚠️ 升级 0.1.2-rc.1 后补强(2026-09-05): web 直连 agent 可能不在 SessionManager 会话表里,
  //    findSessionRec 失败 → 旧逻辑直接 return undefined, manageGroup 兜底形同虚设。
  //    改为: 找不到会话也回退到全局桥 manager(groupAdmin.enabled 且 manageGroup 非空即可用)。
  function groupAdminOf(exec: unknown): { client: NonNullable<SessionManager['groupAdmin']>; gid?: string } | undefined {
    try {
      const s = findSessionRec(channelOf(exec as never), exec as never);
      if (s) {
        const client = s.ch.manager.groupAdmin;
        if (!client) return undefined;
        // 2026-10-20 修(主人定)：群工具**不该让人传 gid** —— 默认就该是"当前会话所在的群"。
        //   优先用会话自己的 peerId（= 入站 group openid，最可靠）；
        //   replyTarget 只是"最近一次出站目标"，发过一次别的群就会被带歪（实测踩过）。
        const peer = String((s.rec as { peerId?: string }).peerId ?? '').trim();
        const t = s.rec.replyTarget;
        const gid = peer
          || (t && t.scope === 'group' ? t.targetId : undefined)
          || s.ch.manager.manageGroup
          || undefined;
        return { client, gid };
      }
      // 会话表无此 agent(web 直连等): 遍历全局桥, 找第一个"群管理开启 + 配了 manageGroup"的实例
      for (const b of channelBridges) {
        try {
          const client = b.manager.groupAdmin;
          if (!client) continue;
          const mg = b.manager.manageGroup;
          if (mg) return { client, gid: mg };
        } catch { /* 跳过坏桥 */ }
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  const listJoinRequestsTool = defineTool({
    name: 'group_join_requests',
    // 2026-11-13：只读工具标记为并发安全 —— 宿主 (tools/batch) 会把同一 step 内的多个 safe 调用并行跑
    isConcurrencySafe: () => true,
    description: '群管理(读): 看待审批入群申请(**默认只给本页 5 条**, 用 page 翻页; 同一人重复申请只留最新)。传 gid 可查指定群, 不填=当前群/manageGroup。仅主人要求时调用; 需开启"QQ群管理"且机器人为群管理员。跨群审批请显式带 gid。' +
      '\n示例: {gid:"<群openid>"} · {gid:"<群openid>", page:2} · {limit:20 看全}',
    parameters: {
      gid: { type: 'string', description: '目标群 openid(可选)。不填=当前会话群或 manageGroup' },
      page: { type: 'integer', description: '第几页(默认 1)' },
      limit: { type: 'integer', description: '本页条数 1~20(默认 5; 要一次看全可传 20)' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.ok ? v.msg : `失败: ${v.msg}` }],
    },
    async execute(args, exec) {
      const ga = groupAdminOf(exec);
      if (!ga) return { ok: false, msg: '群管理未开启(设置→QQ群管理)或非群会话' };
      const gid = args.gid || ga.gid;
      if (!gid) return { ok: false, msg: '当前不是群会话且未指定 gid, 无法确定目标群' };
      const r = await ga.client.listJoinRequests(gid);
      if (!r.ok) return { ok: false, msg: r.err.human };
      // 补群名(官方 info 接口, 失败不阻断)
      let gname = '';
      try {
        const gi = await ga.client.getGroupInfo(gid);
        if (gi.ok && gi.data?.group_name) gname = gi.data.group_name;
      } catch { /* 群名失败不影响 */ }
      const raw = r.data.list;
      if (raw.length === 0) return { ok: true, msg: `当前没有待审批的入群申请 ✓(群 ${gname ? `「${gname}」` : ''}${gid})` };
      // 去重(2026-09-12 主人要求): 同一人反复申请只留**最新**一条 —— 官方列表按时间倒序, 故首次出现即最新
      const seen = new Set<string>();
      const list = raw.filter((j) => {
        const key = String(j.member_openid ?? '');
        if (key === '' || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      // 分页(2026-09-12 token 瘦身): 默认只回 5 条, 其余用 page 翻
      const lim = Math.max(1, Math.min(20, Math.round(Number(args.limit)) || 5));
      const totalPages = Math.max(1, Math.ceil(list.length / lim));
      const page = Math.min(Math.max(1, Math.round(Number(args.page)) || 1), totalPages);
      const start = (page - 1) * lim;
      const slice = list.slice(start, start + lim);
      const head = `入群申请 共 ${raw.length} 条(去重后 ${list.length} 条 · 第 ${page}/${totalPages} 页 · 每页 ${lim} 条) 群 ${gname ? `「${gname}」` : ''}${gid}:`;
      const lines = slice.map((j, i) => `${start + i + 1}. ${j.username ?? '?'} (${j.member_openid}) 来源:${j.apply_source ?? '?'} 验证:${verifyHuman(j.verify_info) || '-'}${j.risk_tips ? ` ⚠️${j.risk_tips}` : ''}`);
      const more = list.length > start + slice.length ? `\n（还有 ${list.length - start - slice.length} 条 → 再调本工具传 page=${page + 1}）` : '';
      return { ok: true, msg: `${head}\n${lines.join('\n')}${more}` };
    },
  });

  const approveJoinTool = defineTool({
    name: 'group_approve_join',
    description:
      '群管理(写,危险): 审批入群申请(approve 放行 / decline 拒绝可带理由), 支持批量 member_openids。仅主人明确要求时调用; 调用前先用 group_join_requests 核对申请人。⚠️跨群审批务必显式传 gid(不传=当前会话所在群, 会批错群)。' +
      '\n示例: {gid:"<群openid>", member_openids:["<id1>","<id2>"], op:"approve", reason:"-"} · 拒绝: op:"decline", reason:"答非所问"',
    parameters: {
      gid: { type: 'string', description: '目标群 openid(可选)。不填=当前会话群或 manageGroup; 填了则审批指定群的申请' },
      member_openids: { type: 'array', description: '批量审批: 申请人 member_openid 数组(来自 group_join_requests), 一次批多人' },
      member_openid: { type: 'string', description: '单个申请人 member_openid(批量时可不填)' },
      op: { type: 'string', required: true, enum: ['approve', 'decline'], description: 'approve 放行 / decline 拒绝' },
      reason: { type: 'string', required: true, description: '拒绝理由(decline 时填; approve 或不需要可填 "-")' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.ok ? v.msg : `失败: ${v.msg}` }],
    },
    async execute(args, exec) {
      const ga = groupAdminOf(exec);
      if (!ga) return { ok: false, msg: '群管理未开启或非群会话' };
      const gid = args.gid || ga.gid;
      if (!gid) return { ok: false, msg: '当前不是群会话且未指定 gid' };
      const targets = Array.isArray(args.member_openids) && args.member_openids.length
        ? args.member_openids
        : (args.member_openid ? [args.member_openid] : []);
      if (targets.length === 0) return { ok: false, msg: '请提供要审批的 member_openid(可多个)' };
      // join_request_id 官方审批必填(缺省报 40103007): 先拉列表按 member_openid 匹配自动补上
      const listR = await ga.client.listJoinRequests(gid);
      if (!listR.ok) return { ok: false, msg: listR.err.human };
      const list = listR.data.list ?? [];
      const results: string[] = [];
      let failed = 0;
      for (const midRaw of targets) {
        const mid = String(midRaw);
        const found = list.find((j) => j.member_openid === mid);
        const r = await ga.client.approveJoinRequest(gid, mid, args.op as 'approve' | 'decline', {
          ...(found ? { join_request_id: String(found.join_request_id ?? '') } : {}),
          ...(args.op === 'decline' && String(args.reason ?? '') && String(args.reason) !== '-'
            ? { reject_reason: String(args.reason) }
            : {}),
        });
        if (r.ok) {
          results.push(`${String(mid).slice(0, 10)}… ${args.op === 'approve' ? '✅放行' : '已拒绝'}${found ? `(${String(found.username ?? '')})` : ''}`);
        } else {
          failed++;
          results.push(`${String(mid).slice(0, 10)}… ❌ ${r.err.human}`);
        }
      }
      if (failed === 0) {
        return { ok: true, msg: `${args.op === 'approve' ? '✅ 已全部放行' : '已全部拒绝'} ${targets.length} 人:\n${results.join('\n')}` };
      }
      return { ok: failed === targets.length ? false : true, msg: `${targets.length - failed}/${targets.length} 成功:\n${results.join('\n')}` };
    },
  });

  /**
   * 入群申请「自动审批」(2026-09-12 主人要求): 给一组关键词 —— **验证消息命中的程序直接放行, 不命中的直接拒绝**。
   * ⚠️ 基于**官方待审列表**(`join_request_list`), **不是**本地 pending 流水 —— 后者含已处理/重复事件, 照着批会报错。
   * ⚠️ 拒绝不可逆: 默认直接执行(主人风格), 想先看结果传 `dry_run=true`。
   * 拒绝理由一律中性(默认"答非所问"), **绝不写暗号/答案/内部判据**。
   */
  const autoApproveJoinTool = defineTool({
    name: 'group_join_auto',
    description: '群管理(写,危险,**仅主人明确要求时调用**): 按关键词批量审批入群申请 —— 验证消息**命中任一关键词的放行**, 其余直接拒绝。基于官方待审列表(不含本地历史流水)。拒绝不可逆; 想先看结果传 dry_run=true。' +
      '\n示例: {gid:"<群openid>", keywords:["早饭"], rejectReason:"答非所问"} · 只放行不拒: {..., rejectUnmatched:false} · 预览: {..., dry_run:true}',
    parameters: {
      gid: { type: 'string', description: '目标群 openid(**可选**：不填=当前会话所在的群；跨群操作才传)' },
      keywords: { type: 'array', items: { type: 'string' }, required: true, description: '放行关键词(任一命中即放行; 不区分大小写)' },
      rejectUnmatched: { type: 'boolean', description: 'true(默认)=未命中的一律拒绝; false=只放行命中的, 其余不动' },
      rejectReason: { type: 'string', description: '拒绝理由(默认"答非所问"; 不要写暗号/答案)' },
      dry_run: { type: 'boolean', description: 'true=只返回"将放行/拒绝哪些人", 不执行' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.ok ? v.msg : `失败: ${v.msg}` }],
    },
    async execute(args, exec) {
      const ga = groupAdminOf(exec);
      if (!ga) return { ok: false, msg: '群管理未开启(设置→QQ群管理)或非群会话' };
      const gid = String(args.gid || ga.gid || '');
      if (!gid) return { ok: false, msg: '当前不是群会话且未指定 gid, 无法确定目标群' };
      const kws = (Array.isArray(args.keywords) ? args.keywords : [])
        .map((k) => String(k).trim().toLowerCase())
        .filter(Boolean);
      if (kws.length === 0) return { ok: false, msg: 'keywords 至少给一个(放行关键词)' };
      const r = await ga.client.listJoinRequests(gid);
      if (!r.ok) return { ok: false, msg: r.err.human };
      const raw = r.data.list;
      if (raw.length === 0) return { ok: true, msg: '当前没有待审批的入群申请 ✓(无需自动审批)' };
      // 同一人重复申请只留最新(官方列表按时间倒序 → 首次出现即最新)
      const seen = new Set<string>();
      const list = raw.filter((j) => {
        const k = String(j.member_openid ?? '');
        if (k === '' || seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      const hitList: typeof list = [];
      const missList: typeof list = [];
      for (const j of list) {
        const text = verifyHuman(j.verify_info).toLowerCase();
        (kws.some((k) => text.includes(k)) ? hitList : missList).push(j);
      }
      const rejectUnmatched = args.rejectUnmatched !== false;
      const nameOf = (j: (typeof list)[number]): string => `${j.username ?? '?'}(…${String(j.member_openid).slice(-4)})`;
      if (args.dry_run === true) {
        return {
          ok: true,
          msg: `【dry-run, 未执行】待审 ${list.length} 条(去重后):\n` +
            `将放行 ${hitList.length} 人: ${hitList.slice(0, 5).map(nameOf).join('、') || '(无)'}\n` +
            `将拒绝 ${rejectUnmatched ? missList.length : 0} 人: ${rejectUnmatched ? (missList.slice(0, 5).map(nameOf).join('、') || '(无)') : '(已关闭)'}`,
        };
      }
      let okA = 0; let failA = 0; let okD = 0; let failD = 0;
      const errs: string[] = [];
      for (const j of hitList) {
        const rr = await ga.client.approveJoinRequest(gid, String(j.member_openid), 'approve', {
          join_request_id: String(j.join_request_id ?? ''),
        });
        if (rr.ok) okA++; else { failA++; errs.push(`${nameOf(j)} 放行失败: ${rr.err.human}`); }
      }
      if (rejectUnmatched) {
        const reason = String(args.rejectReason ?? '').trim() || '答非所问';
        for (const j of missList) {
          const rr = await ga.client.approveJoinRequest(gid, String(j.member_openid), 'decline', {
            join_request_id: String(j.join_request_id ?? ''),
            reject_reason: reason,
          });
          if (rr.ok) okD++; else { failD++; errs.push(`${nameOf(j)} 拒绝失败: ${rr.err.human}`); }
        }
      }
      return {
        ok: true,
        msg: [
          `✅ 自动审批完成: 放行 ${okA}/${hitList.length}${rejectUnmatched ? ` · 拒绝 ${okD}/${missList.length}` : ''}(待审共 ${list.length} 条)`,
          hitList.length ? `放行: ${hitList.slice(0, 5).map(nameOf).join('、')}${hitList.length > 5 ? ` …等 ${hitList.length} 人` : ''}` : '',
          rejectUnmatched && missList.length ? `拒绝: ${missList.slice(0, 5).map(nameOf).join('、')}${missList.length > 5 ? ` …等 ${missList.length} 人` : ''}` : '',
          errs.length ? `⚠️ 失败 ${failA + failD} 条: ${errs.slice(0, 3).join('; ')}` : '',
        ].filter(Boolean).join('\n'),
      };
    },
  });

  const sessionListTool = defineTool({
    name: 'session_list',
    // 2026-11-13：只读工具标记为并发安全 —— 宿主 (tools/batch) 会把同一 step 内的多个 safe 调用并行跑
    isConcurrencySafe: () => true,
    description: '会话(读): 列出全部活跃会话(范围/peer/群名/活跃时间), 用于跨会话寻址。**默认 peer/sender 只给尾号**(省 token); 需要完整 openid 时传 full=true。',
    parameters: {
      full: { type: 'boolean', description: 'true=给完整 openid; 默认 false(只给尾号, 寻址用群名/备注即可)' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.ok ? v.msg : `失败: ${v.msg}` }],
    },
    async execute(args, exec) {
      const full = args?.full === true;
      const lines: string[] = [];
      // 遍历全部已注册实例(module 级注册表, 重启后仍可枚举; 不依赖 channelBridges)
      const managers = managersOf();
      if (managers.length === 0) {
        const ch = channelOf(exec as never);
        const manager = ch?.manager;
        if (manager) managers.push(manager);
      }
      if (managers.length === 0) return { ok: false, msg: '找不到会话管理器实例(无已注册实例)' };
      let n = 0;
      for (const manager of managers) {
        const list = manager.listSessions();
        const ns = manager.settingsNs;
        // 群名映射(注册表 {cwd}/.qqbot/groups.json: gid → {name}) —— 让 AI 能用"群名"寻址, 不必抄 openid
        // 群名取自**数据根**注册表({dataRoot}/.qqbot/groups.json, 本机=cwd\dshqqbot\.qqbot) —— 2026-09-12 修正:
        // 以前用 manager.cwd(=**工作目录** <工作目录>) 读, 拿到的是旧位置那份, 群名过时
        // (「群C」显示成「AI（旧备注）」)、新群(群B)整个缺席。
        let reg: Record<string, { name?: string }> = {};
        try {
          reg = JSON.parse(readFileSync(groupRegistryPath(manager.dataRoot), 'utf8')) as Record<string, { name?: string }>;
        } catch { reg = {}; }
        for (const s of list) {
          n++;
          const label = s.scope === 'group' && reg[s.peerId]?.name ? ` "${reg[s.peerId]!.name}"` : '';
          // 2026-09-12 token 瘦身(主人定): **默认只给 peer/sender 尾号** —— 完整 32 位 openid 每行 20+ token,
          // 而寻址用"群名/备注"就够(broadcast_send / target_group 都支持按名解析); 要完整 id 传 full=true。
          const peerShown = full ? s.peerId : '…' + String(s.peerId).slice(-4);
          const senderShown = full ? s.senderId : '…' + String(s.senderId).slice(-4);
          lines.push(`${n}. [${s.scope}]${ns !== 'im-qqbot' ? `(${ns})` : ''} peer=${peerShown}${label} sender=${senderShown} id=${s.sessionId}${s.agentPreset ? ` (${s.agentPreset})` : ''} 活跃=${new Date(s.lastActivity).toLocaleTimeString()}`);
        }
        // 潜在会话: 群注册表里的群可能还没 getOrCreate(无活跃记录), 但 sessionId 可确定性算出
        try {
          const ids = new Set(list.map((s) => s.sessionId));
          for (const gid of Object.keys(reg ?? {})) {
            const sid = manager.sessionIdFor('group', gid);
            if (!ids.has(sid)) lines.push(`[潜在群] ${reg[gid]?.name ?? ''} peer=${gid} id=${sid} 活跃=未创建`);
          }
        } catch { /* 注册表异常则跳过 */ }
      }
      if (lines.length === 0) return { ok: true, msg: '当前无活跃会话, 也无已注册群' };
      return { ok: true, msg: `会话 ${lines.length} 个:\n${lines.join('\n')}` };
    },
  });

  /**
   * 群发目标解析(2026-09-12): 完整 openid 直接用; 否则按**群名/备注**模糊匹配
   * (注册表 {cwd}/.qqbot/groups.json + 各实例活跃会话)。命中 0 个或多个 → 只回候选清单,
   * **绝不猜着发**(这是"默认不 dry-run"还能安全的原因)。
   */
  function resolveBroadcastTargets(rawTargets: string[], root: string): { targets: broadcastQueue.BroadcastTarget[]; error?: string } {
    const isOpenid = (s: string): boolean => /^[A-Za-z0-9_-]{20,40}$/.test(s);
    // 合并多份 groups.json：同一目标**按 lastAt 最新者胜**。
    // ⚠️ 2026-09-12 实测踩到：旧位置的注册表(`{cwd}/.qqbot/groups.json`)还在、名字是过时的 ——
    // 同一个群在旧文件里叫「AI（旧备注）」，在 dataRoot 那份里才叫「群C」；
    // 而「群B」只存在于 dataRoot 那份里，只读旧文件就完全查不到。
    const known = new Map<string, { scope: 'group' | 'c2c'; peerId: string; name: string; lastAt: number }>();
    const add = (scope: 'group' | 'c2c', peerId: string, name: string, lastAt = 0): void => {
      const k = `${scope}:${peerId}`;
      const cur = known.get(k);
      if (!cur) { known.set(k, { scope, peerId, name, lastAt }); return; }
      if (lastAt > cur.lastAt) { cur.lastAt = lastAt; if (name) cur.name = name; return; }
      if (!cur.name && name) cur.name = name;
    };
    const readReg = (dir: string): void => {
      try {
        const reg = JSON.parse(readFileSync(groupRegistryPath(dir), 'utf8')) as Record<string, { name?: string; lastAt?: number }>;
        for (const [gid, v] of Object.entries(reg ?? {})) add('group', gid, String(v?.name ?? ''), Number(v?.lastAt ?? 0));
      } catch { /* 该目录没有注册表则跳过 */ }
    };
    const managers = managersOf();
    const dirs = new Set<string>();
    // 只认**数据根**：manager.dataRoot = dataRootOf(config) = config.dataRoot(=cwd\dshqqbot) ——
    // 数据目录早就定好了, 不该再去 cwd 捞旧注册表(2026-09-12 主人指正: 就是 cwd\dshqqbot, 别绕)。
    for (const m of managers) dirs.add(m.dataRoot);
    dirs.add(root);
    for (const d of dirs) readReg(d);
    // 🗂 自定义分组(dock「📇 群组管理 → 🗂 分组」; 2026-09-12 起由浏览器搬到 host) → **与主人共用同一份**:
    // 主人在面板上点几下分的组, AI 直接写分组名就能群发。结构: [{ id, name, members:['group:xxx'|'c2c:yyy'] }]
    const targetGroups = new Map<string, string[]>();
    for (const d of dirs) {
      try {
        const o = JSON.parse(readFileSync(join(d, '.qqbot', 'target-groups.json'), 'utf8')) as { groups?: Array<{ name?: string; members?: string[] }> };
        for (const g of (Array.isArray(o?.groups) ? o.groups : [])) {
          if (g?.name && Array.isArray(g.members) && g.members.length > 0) targetGroups.set(String(g.name), g.members.map(String));
        }
      } catch { /* 该数据根没有分组文件则跳过 */ }
    }
    for (const m of managers) {
      try {
        for (const s of m.listSessions()) add(s.scope as 'group' | 'c2c', s.peerId, '');
      } catch { /* ignore */ }
    }
    const all = [...known.values()];

    const targets: broadcastQueue.BroadcastTarget[] = [];
    for (const raw of rawTargets) {
      // ① 分组名(优先于群名): "群友" 或 "分组:群友" → 展开成组内全部目标(与 dock 同一份分组数据)
      const gname = raw.replace(/^分组[:：]\s*/u, '');
      const members = targetGroups.get(raw) ?? targetGroups.get(gname);
      if (members) {
        for (const m of members) {
          const mm = /^(group|c2c):(.+)$/i.exec(m);
          if (!mm) continue;
          const scope = mm[1]!.toLowerCase() === 'c2c' ? ('c2c' as const) : ('group' as const);
          const peerId = mm[2]!.trim();
          const hit = all.find((x) => x.scope === scope && x.peerId === peerId);
          targets.push({ scope, peerId, ...(hit?.name ? { name: hit.name } : {}) });
        }
        continue;
      }
      const prefixed = /^(group|c2c):(.+)$/i.exec(raw);
      if (prefixed) {
        const scope = prefixed[1]!.toLowerCase() === 'c2c' ? ('c2c' as const) : ('group' as const);
        const peerId = prefixed[2]!.trim();
        const hit = all.find((x) => x.scope === scope && x.peerId === peerId);
        targets.push({ scope, peerId, ...(hit?.name ? { name: hit.name } : {}) });
        continue;
      }
      if (isOpenid(raw)) {
        const hit = all.find((x) => x.peerId === raw);
        targets.push({ scope: hit?.scope ?? 'group', peerId: raw, ...(hit?.name ? { name: hit.name } : {}) });
        continue;
      }
      const kw = raw.toLowerCase();
      const hits = [...new Map(all.filter((x) => x.name && x.name.toLowerCase().includes(kw)).map((h) => [h.peerId, h])).values()];
      if (hits.length === 1) {
        const h = hits[0]!;
        targets.push({ scope: h.scope, peerId: h.peerId, ...(h.name ? { name: h.name } : {}) });
      } else if (hits.length === 0) {
        const list = all.filter((x) => x.name).map((x) => `· ${x.name} — ${x.peerId}`).join('\n');
        return { targets: [], error: `没找到叫「${raw}」的群/私聊。已知目标:\n${list || '(暂无带备注的目标, 请用完整 openid)'}\n\n请用上面的名字或完整 openid 再调一次。` };
      } else {
        const list = hits.map((x) => `· ${x.name} — ${x.peerId}`).join('\n');
        return { targets: [], error: `「${raw}」匹配到多个目标, 请指定一个:\n${list}` };
      }
    }
    return { targets: [...new Map(targets.map((t) => [`${t.scope}:${t.peerId}`, t])).values()] };
  }

  /** 群发任务 → 人话摘要(逐目标状态 + message_id + 失败原因 + 撤回提示) */
  function fmtBroadcastTask(t: broadcastQueue.BroadcastTask | undefined, fallbackId?: string): string {
    if (!t) return `任务不存在(可能已被清理); task_id=${fallbackId ?? '(未给)'}`;
    // 2026-09-12 token 瘦身: 逐目标明细最多列 5 个(超出只报数量), 免得一次群发 20 个目标把结果灌爆上下文
    const shownTargets = t.targets.slice(0, 5);
    const rows = shownTargets.map((tg) => {
      const r = t.results[tg.peerId];
      const who = tg.name ? `${tg.name}(${tg.peerId})` : tg.peerId;
      if (!r) return `· ${who} ⏳ 待发`;
      if (r.ok) return `· ${who} ✅ message_id=${r.message_id ?? '(无)'}`;
      return `· ${who} ❌ ${r.err ?? '失败'}(已重试 ${t.retries[tg.peerId] ?? 0} 次)`;
    });
    if (t.targets.length > shownTargets.length) rows.push(`…还有 ${t.targets.length - shownTargets.length} 个目标(省略)`);
    const okN = t.targets.filter((tg) => t.results[tg.peerId]?.ok).length;
    const done = t.state === 'done' || t.state === 'partial_failed' || t.state === 'cancelled';
    const head = done
      ? `群发${t.state === 'done' ? '完成' : t.state === 'cancelled' ? '已取消' : '部分失败'}: ${okN}/${t.targets.length} 成功 task_id=${t.task_id}`
      : `群发进行中(${t.state}): ${okN}/${t.targets.length} 已成功 task_id=${t.task_id} —— 后台队列会继续推进, 稍后用 action="status" 查`;
    return [
      head,
      ...rows,
      okN > 0 ? `（2 分钟内可撤回：action="recall", task_id="${t.task_id}", targets=[要撤的目标]）` : '',
    ].filter(Boolean).join('\n');
  }

  /**
   * 群发工具(2026-09-12 主人要求): 把插件现成的**广播队列**(features/broadcast.ts)接给 agent。
   * 设计(主人定): **默认直接发**, 不做 dry-run 预览 —— 主人当场指挥、自己就是发起人, 多一轮确认纯属烧 token;
   *   只有"按群名解析"命中 0 个/多个候选时才回一轮(那是必要信息, 不猜着发);
   *   护栏 = 工具描述写死"仅主人明确要求时调用" + **2 分钟撤回窗口**(返回 task_id 与 message_id)。
   * 白拿的队列能力: 串行逐目标、失败指数退避重试 3 次、任务落盘 {dataRoot}/.qqbot/broadcast-tasks.json、与 dock 面板同一份任务。
   * ⚠️ 不支持文件/图片群发(QQ 上传接口按群隔离 + 占主动消息配额), 资源请在正文放链接。
   */
  const broadcastSendTool = defineTool({
    name: 'broadcast_send',
    description:
      '群发(写,高影响,**仅主人明确要求时调用**): 同一段内容一次发到多个 QQ 群/私聊, 走插件广播队列(串行+失败重试, 与 dock「📤 群发 · 广播」同一份任务, 2 分钟内可逐目标撤回)。targets 写**分组名/群名或备注**或完整 openid; 名字有歧义时只列候选让你确认, 不猜着发。默认直接发送(dry_run=true 才预览)。不支持发文件/图片 —— 资源把链接写进正文。' +
      '\n最小示例(照抄改值):\n' +
      '· 发分组 {targets:["群友"], text:"早上好呀各位～"}\n' +
      '· 发指定群 {targets:["群A","群B"], text:"公告:…"}\n' +
      '· 撤回/查进度 {action:"recall", task_id:"bc-xxx", targets:["群友"]} / {action:"status", task_id:"bc-xxx"}',
    parameters: {
      targets: { type: 'array', items: { type: 'string' }, required: true, description: '目标: 分组名(如"群友") / 群名或群备注(模糊匹配) / 完整 openid(32位) / "group:xxx" / "c2c:xxx"' },
      text: { type: 'string', description: '群发内容(text ≤2000 字 / markdown ≤8000 字); 链接直接写在里面' },
      type: { type: 'string', enum: ['text', 'markdown'], description: '默认 text(纯文本最稳); markdown 需模板权限(已开通)' },
      dry_run: { type: 'boolean', description: 'true=只预览"发给谁+内容"; 默认 false 直接发' },
      action: { type: 'string', enum: ['send', 'recall', 'status'], description: '默认 send; recall=撤回(需 task_id+targets, 2 分钟内); status=查进度' },
      task_id: { type: 'string', description: 'recall/status 用的任务 id(从发送结果里拿)' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.ok ? v.msg : `失败: ${v.msg}` }],
    },
    async execute(args, exec) {
      const a = args as { targets?: unknown; text?: unknown; type?: unknown; dry_run?: unknown; action?: unknown; task_id?: unknown };
      const ga = groupAdminOf(exec as never);
      const ch = channelOf(exec as never);
      // ⚠️ 数据根 ≠ 工作目录: manager.dataRoot = dataRootOf(config)(本机=<cwd>\AI\dshqqbot),
      // 而 manager.cwd = config.cwd(本机=<cwd>\AI)。2026-09-12 主人实测发现我一开始写成了 cwd,
      // 结果广播任务落到 AI\.qqbot\(旧位置), dock 在 dshqqbot\.qqbot\ 里根本看不到。
      const root = ch?.manager?.dataRoot ?? managersOf()[0]?.dataRoot ?? managersOf()[0]?.cwd;
      if (!root) return { ok: false, msg: '找不到数据根(无已注册实例)' };
      if (!ga) return { ok: false, msg: '群管理未开启(设置页→QQ群管理): 群发要走官方接口, 需要机器人凭据' };
      const action = String(a.action ?? 'send');
      const rawTargets = Array.isArray(a.targets) ? (a.targets as unknown[]).map((t) => String(t).trim()).filter(Boolean) : [];
      if (rawTargets.length === 0) return { ok: false, msg: 'targets 至少给一个(群名或 openid)' };

      if (action === 'status') {
        const t = a.task_id ? broadcastQueue.getTask(root, String(a.task_id)) : undefined;
        if (!t) return { ok: false, msg: '没找到该任务(或没传 task_id)' };
        return { ok: true, msg: fmtBroadcastTask(t) };
      }

      const resolved = resolveBroadcastTargets(rawTargets, root);
      if (resolved.error) return { ok: false, msg: resolved.error };

      if (action === 'recall') {
        const taskId = String(a.task_id ?? '');
        if (!taskId) return { ok: false, msg: 'recall 需要 task_id(从发送结果里拿)' };
        const out: string[] = [];
        for (const tg of resolved.targets) {
          const r = await broadcastQueue.recallTaskMessage(root, taskId, tg.peerId, ga.client);
          out.push(`${r.ok ? '✅ 已撤回' : '❌ 撤回失败'} ${tg.name ?? ''}(${tg.peerId})${r.err ? ' — ' + r.err : ''}`);
        }
        return { ok: true, msg: out.join('\n') };
      }

      // ── send ──
      const text = String(a.text ?? '');
      const type: 'text' | 'markdown' = a.type === 'markdown' ? 'markdown' : 'text';
      const limit = type === 'markdown' ? 8000 : 2000;
      if (!text.trim()) return { ok: false, msg: 'text 必填(要群发的内容)' };
      if (text.length > limit) return { ok: false, msg: `内容过长: ${text.length} 字(${type} 上限 ${limit} 字)` };
      if (resolved.targets.length > 20) return { ok: false, msg: `目标太多(${resolved.targets.length} 个), 单次最多 20 个` };

      if (a.dry_run === true) {
        return {
          ok: true,
          msg: `【dry-run, 未发送】将发到 ${resolved.targets.length} 个目标:\n` +
            resolved.targets.slice(0, 5).map((t) => `· ${t.name ?? '(无备注)'}`).join('\n') +
            (resolved.targets.length > 5 ? `\n…还有 ${resolved.targets.length - 5} 个(省略)` : '') +
            `\n\n内容(${type}, ${text.length} 字):\n${text.slice(0, 200)}${text.length > 200 ? '…' : ''}`,
        };
      }

      const task = broadcastQueue.createTask(root, { type, content: text, targets: resolved.targets, created_by: 'agent' });
      broadcastQueue.confirmTask(root, task.task_id);
      // 同步推进: 每次一个目标, 最多等 ~20 秒; 目标多/网络慢时交给 host 的定时器继续, 用 action=status 查。
      // 目标之间隔 1.5s —— 群发是**主动消息**, 官方频控 Bot 维度 60/qpm(认证)/30/qpm(未认证),
      // 留余量给被动回复与别的推送(原来无间隔, 目标一多会瞬时打满额度)。
      const STEP_MS = 1500;
      const deadline = Date.now() + 20_000;
      let cur = broadcastQueue.getTask(root, task.task_id);
      while (cur && (cur.state === 'queued' || cur.state === 'sending') && Date.now() < deadline) {
        cur = await broadcastQueue.advanceTask(root, task.task_id, ga.client);
        if (cur && (cur.state === 'queued' || cur.state === 'sending') && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, STEP_MS));
        }
      }
      return { ok: true, msg: fmtBroadcastTask(cur, task.task_id) };
    },
  });

  /**
   * 目标分组管理(2026-09-12 主人要求"AI 也要能编辑分组"):
   * 读写的就是 dock「📇 群组管理 → 🗂 分组」那份 host 数据({dataRoot}/.qqbot/target-groups.json),
   * 所以 AI 建/改的分组主人刷新面板就能看到; 反过来主人分的组, AI 直接拿来群发(targets 写分组名)。
   */
  const targetGroupTool = defineTool({
    name: 'target_group',
    // 2026-11-13：只读工具标记为并发安全 —— 宿主 (tools/batch) 会把同一 step 内的多个 safe 调用并行跑
    isConcurrencySafe: () => true,
    description:
      '目标分组管理(与 dock「📇 群组管理 → 🗂 分组」共用同一份数据, 改完主人刷新面板就能看到): 查看/新建/改名/删除分组, 或把目标加进/移出分组。建好后 broadcast_send 的 targets 直接写**分组名**即可群发。改动类动作仅主人明确要求时调用; 重名/找不到会明确报错。' +
      '\n最小示例: {action:"list"} · {action:"create", name:"开发群"} · {action:"add", name:"群友", targets:["群A"]} · {action:"remove", name:"群友", targets:["群B"]}',
    parameters: {
      action: { type: 'string', enum: ['list', 'create', 'rename', 'delete', 'add', 'remove'], required: true, description: 'list=查看全部分组 / create=新建 / rename=改名 / delete=删除 / add=把 targets 加进分组 / remove=把 targets 移出分组' },
      name: { type: 'string', description: '分组名(除 list 外必填)' },
      new_name: { type: 'string', description: 'rename 时的新分组名' },
      targets: { type: 'array', items: { type: 'string' }, description: 'add/remove 的目标(群名/群备注/完整 openid/分组名 均可, 写法同 broadcast_send)' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.ok ? v.msg : `失败: ${v.msg}` }],
    },
    async execute(args, exec) {
      const a = args as { action?: unknown; name?: unknown; new_name?: unknown; targets?: unknown };
      const ch = channelOf(exec as never);
      const root = ch?.manager?.dataRoot ?? managersOf()[0]?.dataRoot ?? managersOf()[0]?.cwd;
      if (!root) return { ok: false, msg: '找不到数据根(无已注册实例)' };
      const file = join(root, '.qqbot', 'target-groups.json');
      type TG = { id?: string; name?: string; members?: string[] };
      const read = (): TG[] => {
        try {
          const o = JSON.parse(readFileSync(file, 'utf8')) as { groups?: TG[] };
          return Array.isArray(o?.groups) ? o.groups : [];
        } catch { return []; }
      };
      const save = (groups: TG[]): void => {
        try {
          mkdirSync(join(root, '.qqbot'), { recursive: true });
          writeFileSync(file, JSON.stringify({ groups }, null, 1), 'utf8');
        } catch { /* 落盘失败: 内存结果照常返回, 主人可重试 */ }
      };
      const fmt = (g: TG): string => {
        const ms = g.members ?? [];
        const tail = ms.slice(0, 6).map((m) => '…' + String(m).replace(/^[a-z]+:/i, '').slice(-4)).join(', ');
        return `· ${g.name}(${ms.length})${ms.length ? ' — ' + tail + (ms.length > 6 ? ' …' : '') : ''}`;
      };

      const action = String(a.action ?? 'list');
      const name = String(a.name ?? '').trim();
      let groups = read();

      if (action === 'list') {
        if (groups.length === 0) return { ok: true, msg: '当前没有任何分组(dock「📇 群组管理 → 🗂 分组」可新建, 也可以让我建)' };
        return { ok: true, msg: `分组 ${groups.length} 个:\n${groups.map(fmt).join('\n')}` };
      }
      if (name === '') return { ok: false, msg: `${action} 需要 name(分组名)` };
      const idx = groups.findIndex((g) => String(g.name ?? '') === name);

      if (action === 'create') {
        if (idx >= 0) return { ok: false, msg: `分组「${name}」已经存在了` };
        groups.push({ id: 'tg-' + Date.now().toString(36), name, members: [] });
        save(groups);
        return { ok: true, msg: `✅ 已新建分组「${name}」(空组) —— 可以用 action=add 加目标, 或让主人在面板勾选加入` };
      }
      if (idx < 0) return { ok: false, msg: `找不到分组「${name}」。现有: ${groups.map((g) => g.name).join('、') || '(无)'}` };

      if (action === 'rename') {
        const nn = String(a.new_name ?? '').trim();
        if (nn === '') return { ok: false, msg: 'rename 需要 new_name' };
        if (groups.some((g) => String(g.name ?? '') === nn)) return { ok: false, msg: `已经有个分组叫「${nn}」了` };
        groups[idx]!.name = nn;
        save(groups);
        return { ok: true, msg: `✅ 分组「${name}」已改名为「${nn}」` };
      }
      if (action === 'delete') {
        const n = (groups[idx]!.members ?? []).length;
        groups = groups.filter((_, i) => i !== idx);
        save(groups);
        return { ok: true, msg: `✅ 已删除分组「${name}」(${n} 个成员; 只是取消分组, 不影响这些群/人本身)` };
      }
      if (action === 'add' || action === 'remove') {
        const rawTargets = Array.isArray(a.targets) ? (a.targets as unknown[]).map((t) => String(t).trim()).filter(Boolean) : [];
        if (rawTargets.length === 0) return { ok: false, msg: `${action} 需要 targets(至少一个)` };
        const resolved = resolveBroadcastTargets(rawTargets, root);
        if (resolved.error) return { ok: false, msg: resolved.error };
        const cur = new Set(groups[idx]!.members ?? []);
        const before = cur.size;
        for (const t of resolved.targets) {
          const k = `${t.scope}:${t.peerId}`;
          if (action === 'add') cur.add(k);
          else cur.delete(k);
        }
        groups[idx]!.members = [...cur];
        save(groups);
        const delta = action === 'add' ? cur.size - before : before - cur.size;
        return {
          ok: true,
          msg: `✅ 分组「${name}」${action === 'add' ? '加入' : '移出'} ${delta} 个目标, 现共 ${cur.size} 个${delta < resolved.targets.length ? '(重复的已跳过)' : ''}\n${resolved.targets.slice(0, 5).map((t) => '· ' + (t.name || t.peerId)).join('\n')}${resolved.targets.length > 5 ? `\n…还有 ${resolved.targets.length - 5} 个(省略)` : ''}`,
        };
      }
      return { ok: false, msg: `未知 action: ${action}` };
    },
  });

  /** 发到目标 QQ 群/私聊: 若给了 media 先发图(用目标 manager 归属的 sender), 再发带来源文本; 无 sender 则 groupAdmin 文本兜底 */
  async function sendQQWithMedia(
    manager: SessionManager,
    scope: 'group' | 'c2c',
    peer: string,
    body: string,
    media: string,
    exec: unknown,
  ): Promise<string> {
    const ch = channelBridges.find((b) => b.manager === manager);
    const sent: string[] = [];
    if (media) {
      if (ch?.sender) {
        try {
          const src = /^https?:\/\//i.test(media) ? { url: media } : { localPath: media };
          await ch.sender.sendMedia({ scope, targetId: peer }, 'image', src);
          sent.push('🖼️图');
        } catch {
          sent.push('⚠️发图失败');
        }
      } else {
        sent.push('⚠️无发送通道');
      }
    }
    const ga = groupAdminOf(exec as never);
    if (ga) {
      if (scope === 'c2c') {
        // c2c 主动推送必须走官方 is_wakeup 召回通道(30天窗), 自建 REST sendC2cText 无 is_wakeup
        // → 被动回复窗口外不投递(web LLM 已唤醒但 QQ 收不到, 2026-09-10 主人实测 bug)。
        // 优先 ch.sender.sendC2cWakeup(SDK sendWakeup); 无 sender 才退自建 REST。
        if (ch?.sender && typeof ch.sender.sendC2cWakeup === 'function') {
          try {
            await ch.sender.sendC2cWakeup({ scope, targetId: peer }, body);
            sent.push('📨已发到QQ 私聊');
          } catch (err) {
            sent.push(`⚠️QQ私聊发送失败: ${err instanceof Error ? err.message : String(err)}`);
          }
        } else {
          const sr = await ga.client.sendC2cText(peer, body);
          sent.push(sr.ok ? '📨已发到QQ 私聊(降级)' : `⚠️QQ发送失败: ${sr.err.human}`);
        }
      } else {
        const sr = await ga.client.sendGroupText(peer, body);
        sent.push(sr.ok ? '📨已发到QQ 群' : `⚠️QQ发送失败: ${sr.err.human}`);
      }
    } else {
      sent.push('⚠️群管理未开启');
    }
    return `；${sent.join(' ')}`;
  }

  const sessionWakeTool = defineTool({
    name: 'session_wake',
    description:
      '跨会话(写,谨慎,**仅主人明确要求时调用**): 向指定会话发一条消息。mode=wake(默认)唤醒对方 LLM; mode=append 只写上下文不唤醒(省 token 的喇叭模式)。同时经 QQ 通道把消息发到该会话绑定的群/私聊。目标用 session_id(见 session_list) 或 peer_id+scope。' +
      '\n最小示例(照抄改值):\n' +
      '· 唤醒单发 {session_id:"<uuid>", text:"帮我看下这个"}\n' +
      '· 跨群喇叭不唤醒 {peer_id:"<群openid>", scope:"group", text:"公告:…", mode:"append"}\n' +
      '· 批量(每项自带 text) {batch:[{peer_id:"<g1>",scope:"group",text:"A"},{peer_id:"<g2>",scope:"group",text:"B",media:"D:/pic.png"}]} ← 用 batch 时**不要再传顶层 text**',
    parameters: {
      session_id: { type: 'string', description: '目标会话 id(完整 sessionId, 来自 session_list)' },
      peer_id: { type: 'string', description: '或按 peer 寻址: 群 openid/私聊 openid(需带 scope)' },
      scope: { type: 'string', enum: ['group', 'c2c'], description: 'peer_id 寻址时的范围(group=群 / c2c=私聊)' },
      text: { type: 'string', description: '要发送的消息内容(单发必填; 用 batch 时**不要**传这个, 每项自带 text)' },
      mode: { type: 'string', enum: ['wake', 'append'], description: 'wake=唤醒 LLM 开回合(默认); append=只追加上下文不唤醒(省 token, 喇叭模式)' },
      send_qq: { type: 'boolean', description: '是否同时发到绑定的 QQ 群/私聊(给人看, 默认 true)。false=只处理 LLM 侧不走 QQ 通道' },
      media: { type: 'string', description: '跨群发图: 图片本地路径或 http(s) URL, 随消息发到目标群(需 send_qq=true)' },
      batch: { type: 'array', description: '批量模式(2026-09-10): 一次向多个会话各发不同文本。每项: {session_id 或 peer_id+scope, text, mode?, send_qq?, media?}。单发参数与 batch 二选一, batch 优先。', items: {
        type: 'object', additionalProperties: false, properties: {
          session_id: { type: 'string', description: '目标会话 id' },
          peer_id: { type: 'string', description: '或 peer 寻址: 群/私聊 openid' },
          scope: { type: 'string', enum: ['group', 'c2c'], description: 'peer 寻址范围' },
          text: { type: 'string', required: true, description: '该会话要发的消息内容' },
          mode: { type: 'string', enum: ['wake', 'append'], description: '默认 wake' },
          send_qq: { type: 'boolean', description: '默认 true' },
          media: { type: 'string', description: '该会话随消息发的图片' },
        },
      } },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.ok ? v.msg : `失败: ${v.msg}` }],
    },
    async execute(args, exec) {
      // 来源标注(便于对方直接会话): 优先当前执行 agent 的 id(=会话 id); 再取当前会话记录;
      // 再回退 groupAdmin 的 hub 会话; 最后 'web'
      const from = (() => {
        try {
          const aid = (exec.agent as { id?: unknown } | undefined)?.id;
          if (typeof aid === 'string' && aid.length >= 8) return aid.slice(0, 8) + '…';
          const ch0 = channelOf(exec as never);
          const src = findSessionRec(ch0, exec as never);
          if (src?.rec?.sessionId) return src.rec.sessionId.slice(0, 8) + '…';
        } catch { /* 忽略 */ }
        return 'web';
      })();
      const map: Record<string, string> = {
        ok: '✅ 已发送并唤醒',
        'no-session': `❌ 会话不存在: 目标会话不在任何已注册实例中(或已重建/换绑)`,
        'no-followup': '❌ 该会话 agent 不支持 followup 唤醒',
        'no-append': '❌ 该会话 agent 不支持上下文追加',
        'no-agent': '❌ 找不到目标会话 agent',
        busy: '⏳ 目标会话正忙(回合进行中且无安全注入通道)',
        fail: '❌ 处理异常',
      };
      /** 单条发送(单发与 batch 共用): one={session_id?|peer_id?+scope?, text, mode?, send_qq?, media?} */
      const sendOne = async (one: Record<string, unknown>): Promise<string> => {
        const text = String(one.text || '');
        if (!text) return '❌ 缺少 text —— 单发请传顶层 text; 用 batch 时**每项自带 text**(顶层 text 不必传, 传了也不算错)。最小示例见本工具描述';
        const body = `【来自会话 ${from}】\n${text}${one.media ? `\n[附带图片: ${one.media}]` : ''}`;
        const sid = String(one.session_id || '');
        if (sid) {
          // ① session_id 寻址: module 级注册表跨全部实例精确命中(重启后仍可查)
          const manager = findManagerBySessionId(sid);
          if (!manager) return `❌ 会话不存在: ${sid.slice(0, 8)}…(不在任何已注册实例)`;
          const mode = String(one.mode || 'wake');
          let r: string;
          if (mode === 'append') {
            const rec0 = manager.findBySessionId(sid);
            const targetAgent = rec0?.agent
              ?? manager.findHostAgent(sid)?.agent
              ?? (await manager.resumeHostAgent(sid).catch(() => undefined))?.agent;
            if (!targetAgent) r = 'no-session';
            else r = await safeAppendUserMessage(targetAgent, body, loggerLike(exec as never));
          } else {
            r = await wakeSessionAgent(manager, sid, loggerLike(exec as never), body);
          }
          let extra = '';
          if (one.send_qq !== false) {
            // 目标 peer: ⚠️ 不能只问 findManagerBySessionId 返回的 manager——它可能经 findHostAgent 命中
            // 错误实例(宿主 registry 全局), 导致 rec=undefined → 静默不发(2026-09-10 04:35 实测)。
            let qScope: 'group' | 'c2c' | undefined;
            let qPeer = '';
            let ownerManager: SessionManager | undefined;
            for (const m of managersOf()) {
              try {
                const r2 = m.findBySessionId(sid);
                if (r2) { ownerManager = m; qScope = r2.scope; qPeer = r2.peerId; break; }
              } catch { /* 单实例异常跳过 */ }
            }
            if (!ownerManager) {
              for (const m of managersOf()) {
                try {
                  const raw = readFileSync(groupRegistryPath(m.cwd), 'utf8');
                  const reg = JSON.parse(raw) as Record<string, unknown>;
                  for (const gid of Object.keys(reg ?? {})) {
                    if (m.sessionIdFor('group', gid) === sid) { ownerManager = m; qScope = 'group'; qPeer = gid; break; }
                  }
                  if (ownerManager) break;
                } catch { /* 无注册表则跳过 */ }
              }
            }
            if (ownerManager && qScope && qPeer) {
              extra = await sendQQWithMedia(ownerManager, qScope, qPeer, body, String(one.media || ''), exec as never);
            } else {
              const diag = `未找到目标会话的 QQ peer(findBySessionId 与群注册表均 miss, sid=${sid.slice(0, 8)}…)`;
              try { loggerLike(exec as never).warn(`[session_wake] ${diag}`); } catch { /* */ }
              extra = `；⚠️${diag}`;
            }
          }
          return `${map[r] ?? r} (${sid.slice(0, 8)}…)${extra}`;
        }
        // ② peer 寻址
        const peer = String(one.peer_id || '');
        const sc = String(one.scope || '') as 'group' | 'c2c';
        if (!peer || !sc) return '请给 session_id, 或 scope+peer_id';
        let manager = findManagerByPeer(sc, peer);
        if (!manager) {
          const curCh = channelOf(exec as never);
          if (curCh?.manager && curCh.manager.findByPeer(sc, peer)) manager = curCh.manager;
          else if (curCh?.manager) manager = curCh.manager;
        }
        if (!manager) return '找不到会话管理器实例(无已注册实例)';
        let rec = manager.findByPeer(sc, peer);
        if (!rec) {
          if (sc === 'c2c') {
            return `❌ 未找到该私聊对象的真实会话(${peer.slice(0, 8)}…): 请先让对方主动私聊本 bot 一次(dock「💬聊天」里能直接发), 或用 session_id 寻址。原因: openid 按 bot 应用隔离, 乱建会话会发到错误实例`;
          }
          rec = await manager.getOrCreate(sc, peer, 'master', { scope: sc, targetId: peer });
          if (!rec) return `会话创建失败: ${sc} ${peer.slice(0, 8)}…`;
        }
        const sid2 = rec.sessionId;
        const mode2 = String(one.mode || 'wake');
        let r: string;
        if (mode2 === 'append') {
          r = rec.agent
            ? await safeAppendUserMessage(rec.agent, body, loggerLike(exec as never))
            : 'no-session';
        } else {
          r = await wakeSessionAgent(manager, sid2, loggerLike(exec as never), body);
        }
        let extra = '';
        if (one.send_qq !== false) {
          extra = await sendQQWithMedia(manager, sc, peer, body, String(one.media || ''), exec as never);
        }
        return `${map[r] ?? r} (${sid2.slice(0, 8)}…)${extra}`;
      };
      // batch 优先(2026-09-10 主人: 多参数=一次多个会话各发不同文本)
      if (Array.isArray(args.batch) && args.batch.length > 0) {
        const results: string[] = [];
        for (const item of args.batch) {
          if (!item || typeof item !== 'object') { results.push('❌ batch 项无效'); continue; }
          try { results.push(await sendOne(item as Record<string, unknown>)); } catch (e) { results.push(`❌ 发送异常: ${String((e as Error)?.message || e)}`); }
        }
        return { ok: results.every((x) => x.startsWith('✅')), msg: `批量 ${results.length} 条:\n` + results.map((x, i) => `${i + 1}. ${x}`).join('\n') };
      }
      const oneR = await sendOne(args as Record<string, unknown>);
      return { ok: oneR.startsWith('✅'), msg: oneR };
    },
  });

  const muteStateTool = defineTool({
    name: 'group_mute_state',
    description: '群管理(读): 查看当前群禁言状态(全员模式 + 正在禁言中的成员及到期时间)。仅主人要求时调用。',
    parameters: {
      gid: { type: 'string', description: '目标群 openid(**可选**：不填=当前会话所在的群；跨群操作才传)' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.ok ? v.msg : `失败: ${v.msg}` }],
    },
    async execute(args, exec) {
      const ga = groupAdminOf(exec);
      if (!ga) return { ok: false, msg: '群管理未开启或非群会话' };
      const ctxRoot = await resolveCtxDataRoot(exec);
      const gid = String(args.gid ?? '').trim() || ga.gid || latestGroupId(ctxRoot);
      if (!gid) return { ok: false, msg: '当前不是群会话且未指定 gid, 无法确定目标群' };
      const r = await ga.client.getMuteState(gid);
      if (!r.ok) return { ok: false, msg: r.err.human };
      const mode = r.data.global_rule?.mode ?? 'none';
      const members = r.data.members ?? [];
      const lines = members.map((m) => `${m.username ?? String(m.member_openid).slice(0, 10)}… 禁言至 ${m.mute_expire_at ?? '?'}`);
      return { ok: true, msg: `全员禁言: ${mode === 'always' ? '开启' : mode === 'schedule' ? '定时' : '关闭'}\n禁言中 ${members.length} 人:\n${lines.length ? lines.join('\n') : '(无)'}` };
    },
  });

  /**
   * 撤回群消息（2026-10-20 主人需求；2026-12-31 区分管理员与普通成员规则）：
   *   - 群管理员/群主：撤回普通群成员消息**无 2 分钟限制**（可查 7 天本地台账，默认最近 10 分钟，支持 within_minutes）；
   *   - 非管理员（普通成员）：仅可撤回**机器人自己**在 **2 分钟内**发送的消息。
   */
  const groupRecallTool = defineTool({
    name: 'group_recall',
    description: '群管理(写,危险): 撤回群消息。'
      + '\n权限规则: 机器人是**群管理员**时可撤普通群成员的消息且**无 2 分钟限制**（撤机器人自己的消息仍限 2 分钟）；**非管理员**仅能撤回机器人**自己 2 分钟内**的消息。'
      + '\nmember=按成员 openid 撤其最近一条; 不传 member=撤群里最近一条; 也可直接给 msg_id; within_minutes 可指定管理员回溯分钟数（默认 10, 0=查全部 7 天台账）。仅主人明确要求时调用。'
      + '\n示例: {member:"<openid>"} / {member:"<openid>", within_minutes:60} / {msg_id:"ROBOT1.0_xxx"}',
    parameters: {
      gid: { type: 'string', description: '目标群 openid(**可选**：不填=当前会话所在的群；只有要操作别的群(机器人也是那个群的管理员)时才传)' },
      member: { type: 'string', description: '成员 openid(可选): 撤该成员最近一条（仅管理员可用）' },
      msg_id: { type: 'string', description: '直接指定 message_id(可选, 优先于 member)' },
      within_minutes: { type: 'integer', description: `管理员回溯分钟数(可选: 管理员默认 ${RECALL_ADMIN_DEFAULT_MINUTES}, 最大 ${RECALL_ADMIN_MAX_MINUTES}=7天, 0=全部 7 天台账; 非管理员固定 2 分钟)` },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `失败: ${v.msg}` }],
    },
    async execute(args, exec) {
      const ga = groupAdminOf(exec);
      if (!ga) return { ok: false, msg: '群管理未开启或非群会话' };
      const ctxRoot = await resolveCtxDataRoot(exec);
      const gid = String(args.gid ?? '').trim() || ga.gid || latestGroupId(ctxRoot);
      if (!gid) return { ok: false, msg: '当前不是群会话且未指定 gid, 无法确定目标群' };
      const role = await resolveBotRecallRole(ga.client, gid);
      const win = resolveRecallWindow(role, args.within_minutes);
      let msgId = String(args.msg_id ?? '').trim();
      let who = '';
      if (msgId === '') {
        const member = String(args.member ?? '').trim();
        if (win.restrictedSelfOnly && member) {
          return { ok: false, msg: '当前机器人不是群管理员，只能撤回机器人自己 2 分钟内发送的消息，无法撤回其他群成员消息' };
        }
        const rec = win.restrictedSelfOnly
          ? readMsgHistory('group', gid, { fromSelf: true, withinMs: RECALL_WINDOW_MS, limit: 1 }, ctxRoot)[0]
          : latestMsgHistory('group', gid, { senderId: member || undefined, withinMs: win.withinMs, selfWithinMs: RECALL_WINDOW_MS }, ctxRoot);
        if (!rec) {
          return {
            ok: false,
            msg: win.restrictedSelfOnly
              ? '没找到机器人自己 2 分钟内发送的可撤回消息（非管理员只能撤回自己 2 分钟内的消息）'
              : member
                ? `没找到该成员在${win.label}内的消息（管理员可传更大的 within_minutes 或 0 查全部 7 天台账）`
                : `群里在${win.label}内没有记录到可撤回的消息`,
          };
        }
        msgId = rec.id;
        who = rec.n || rec.s;
      } else if (win.restrictedSelfOnly) {
        const known = findMsgHistoryByIds('group', gid, [msgId], ctxRoot).get(msgId);
        if (!known) {
          return { ok: false, msg: '当前机器人不是群管理员，无法在本地 7 天台账中确认该消息归属与发送时间，已拒绝撤回（仅可撤回机器人自己 2 分钟内的消息）' };
        }
        if (!known.me) {
          return { ok: false, msg: '当前机器人不是群管理员，只能撤回机器人自己发送的消息' };
        }
        if (Date.now() - known.t > RECALL_WINDOW_MS) {
          return { ok: false, msg: '当前机器人不是群管理员，仅可撤回 2 分钟内自己发送的消息' };
        }
      }
      const r = await ga.client.recallMessage(gid, msgId, 'group');
      if (!r.ok) return { ok: false, msg: r.err.human };
      return { ok: true, msg: `✅ 已撤回${who ? ` ${who} 的` : ''}消息（msg_id=${msgId.slice(0, 18)}…）` };
    },
  });

  /**
   * 撤回候选查询: 管理员可按 within_minutes 检索最多 7 天本地台账（默认 10 分钟）；
   * 非管理员自动收窄为「仅机器人自己 + 最近 2 分钟」。
   * 返回限本群、短期有效的候选引用 ref=rc_... 供 group_recall_batch 精确撤回，避免截断前缀冲突与敏感标识外泄。
   */
  const msgSearchTool = defineTool({
    name: 'group_msg_search',
    description: '群管理(读): 撤回候选查询——检索本群台账消息（**含机器人自己发的**），返回本群短期候选引用 ref 供 group_recall_batch 批量撤回。'
      + `\n权限规则: 机器人是**群管理员**时撤回普通成员消息**无 2 分钟限制**（默认查最近 ${RECALL_ADMIN_DEFAULT_MINUTES} 分钟，可用 within_minutes 扩到最多 7 天或传 0 查全部 7 天）；**非管理员**仅可检索并撤回**机器人自己 2 分钟内**的消息。`
      + `\n默认返回 ${RECALL_SEARCH_DEFAULT_LIMIT} 条，上限 ${RECALL_SEARCH_MAX_LIMIT} 条。请勿将内部身份或完整消息标识发到群中。`,
    parameters: {
      gid: { type: 'string', description: '目标群 openid(**可选**：不填=当前会话所在的群；只有要操作别的群(机器人也是那个群的管理员)时才传)' },
      keyword: { type: 'string', description: '关键词(子串匹配正文; 不填=不筛)' },
      kind: { type: 'string', enum: ['text', 'image', 'voice', 'video', 'file'], description: '消息类型筛选(可选)' },
      from_self: { type: 'boolean', description: 'true=只搜机器人自己发的; false=只搜别人发的; 不填=都搜（非管理员自动固定为 true）' },
      within_minutes: { type: 'integer', description: `回溯分钟数(可选: 管理员默认 ${RECALL_ADMIN_DEFAULT_MINUTES}, 最大 ${RECALL_ADMIN_MAX_MINUTES}=7天, 0=全部 7 天台账; 非管理员固定 2 分钟)` },
      limit: { type: 'integer', description: `最多返回条数(默认 ${RECALL_SEARCH_DEFAULT_LIMIT}, 上限 ${RECALL_SEARCH_MAX_LIMIT})` },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `失败: ${v.msg}` }],
    },
    async execute(args, exec) {
      const ga = groupAdminOf(exec);
      if (!ga) return { ok: false, msg: '群管理未开启或非群会话' };
      const ctxRoot = await resolveCtxDataRoot(exec);
      const gid = String(args.gid ?? '').trim() || ga.gid || latestGroupId(ctxRoot);
      if (!gid) return { ok: false, msg: '当前不是群会话且未指定 gid' };
      const role = await resolveBotRecallRole(ga.client, gid);
      const win = resolveRecallWindow(role, args.within_minutes);
      if (win.restrictedSelfOnly && args.from_self === false) {
        return { ok: true, msg: '当前机器人不是群管理员，只能撤回机器人自己 2 分钟内发送的消息，无法检索其他成员的可撤回消息。' };
      }
      const rawLimit = Number(args.limit);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(RECALL_SEARCH_MAX_LIMIT, Math.trunc(rawLimit))
        : RECALL_SEARCH_DEFAULT_LIMIT;
      const effectiveFromSelf = win.restrictedSelfOnly ? true : (typeof args.from_self === 'boolean' ? args.from_self : undefined);
      const effectiveWithinMs = effectiveFromSelf === true
        ? Math.min(win.withinMs ?? RECALL_WINDOW_MS, RECALL_WINDOW_MS)
        : win.withinMs;
      const effectiveLabel = effectiveFromSelf === true
        && !win.restrictedSelfOnly
        && (win.withinMs === undefined || win.withinMs >= RECALL_WINDOW_MS)
        ? '最近 2 分钟（机器人自己的消息仅限 2 分钟内撤回）'
        : win.label;
      const list = readMsgHistory('group', gid, {
        withinMs: effectiveWithinMs,
        selfWithinMs: RECALL_WINDOW_MS,
        keyword: args.keyword ? String(args.keyword) : undefined,
        kind: (args.kind ? String(args.kind) : undefined) as MsgKind | undefined,
        fromSelf: effectiveFromSelf,
        limit,
      }, ctxRoot);
      if (list.length === 0) {
        return { ok: true, msg: `台账里没有命中的可撤回消息（仅查${effectiveLabel}窗口）。` + historyDebug('group', gid, ctxRoot) };
      }
      const rootKey = ctxRoot ?? '';
      const lines = list.map((m, i) => {
        const ref = issueRecallRef(rootKey, gid, { me: m.me, bot: m.bot, s: m.s, n: m.n, k: m.k, x: m.x, msgId: m.id, t: m.t });
        const snippet = (m.x || '(无正文)').slice(0, 80);
        return `${i + 1}. ${m.me || m.bot ? '🤖' : '👤'}${formatSenderLabel(m)} [${m.k ?? 'text'}] ${snippet}｜ref=${ref}｜${new Date(m.t).toLocaleTimeString('zh-CN')}`;
      });
      return {
        ok: true,
        msg: `命中 ${list.length} 条可撤回候选（${effectiveLabel}，默认 ${RECALL_SEARCH_DEFAULT_LIMIT} 上限 ${RECALL_SEARCH_MAX_LIMIT}）:\n${lines.join('\n')}\n→ 用 group_recall_batch 传 msg_ids:[ref] 批量撤回（ref 仅限本群短期有效；也可以直接给它 keyword/kind 让它自己挑）`,
      };
    },
  });

  /**
   * 批量撤回 + 可选批量禁言（2026-10-20 主人需求）
   */
  /**
   * 自动撤回关键词管理（2026-10-20 主人要求：让 AI 自己维护"命中即撤/禁言"的关键词）。
   * 直接读写当前 profile 的 settings json，改完 live 生效（中间件读的是盘上兜底）。
   */
  const recallKeywordsTool = defineTool({
    name: 'recall_keywords',
    description: '自动撤回关键词管理(写): 查看/添加/删除「命中即撤回(可顺带禁言)」的关键词。全局规则(不分群)。' +
      '\naction: list(默认) / add(追加) / remove(删除) / set(整体替换) / clear(清空)' +
      '\nwords: 关键词, 多个用逗号/顿号/换行分隔' +
      '\nmuteSeconds/enable: 可选, 一起改「命中后禁言秒数」和「是否启用」；不传就不动' +
      '\n改完立刻生效(live)，不需要重启。',
    parameters: {
      action: { type: 'string', description: 'list / add / remove / set / clear', enum: ['list', 'add', 'remove', 'set', 'clear'] },
      words: { type: 'string', description: '关键词(多个用逗号/顿号/换行分隔)' },
      muteSeconds: { type: 'integer', description: '可选: 命中后顺带禁言秒数(0=不禁言); 不传则不改' },
      enable: { type: 'boolean', description: '可选: 同时开启/关闭自动撤回; 不传则不改' },
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, msg: { type: 'string' }, keywords: { type: 'array', items: { type: 'string' } } },
        additionalProperties: false,
      },
      render: (_a, v) => [{ type: 'text', text: v.ok ? String(v.msg || '') : `失败: ${String(v.msg || '')}` }],
    },
    execute: async (args: { action?: string; words?: string; muteSeconds?: number; enable?: boolean }) => {
      try {
        // ★★ 4.3：**按当前实例定位设置文件** —— 原来硬编码 `DSH_PROFILE || 'web'` +
        //   `im-qqbot-2.json`，多账号时会把"本实例的撤回关键词"读写到**别人**的文件里
        //   （面板改 A 账号，实际改了 B；主实例还会因为找不到 im-qqbot-2.json 而落到"最近修改的那个"）。
        //   现在与 `src/index.ts` 的写入方完全同口径：resolveProfileName() + nsPathsOf。
        const prof = resolveProfileName();
        const cfgAny = opts?.config as { settingsNs?: string; ns?: string } | undefined;
        const nsOfInstance = String(cfgAny?.settingsNs || cfgAny?.ns || 'im-qqbot').trim();
        const paths = nsPathsOf(dshHomePath(), nsOfInstance, prof);
        // ★★ 4.3（第二版修正）：**读写路径必须分离**。
        //   读：新路径优先 → 老路径兜底（老数据不丢）；
        //   写：**一律写新路径**（ns-guard 的契约：写入新路径后下次读取自然命中，等于自动搬家）。
        //   原来写回 legacyFile 会让**另一个同 ns 的 profile** 通过 auto-recall 读到本 profile 的改动。
        const readFile = existsSync(paths.file) ? paths.file
          : (existsSync(paths.legacyFile) ? paths.legacyFile : '');
        const writeFile = paths.file;
        if (!readFile) {
          return { ok: false, msg: '找不到设置文件: ' + writeFile, keywords: [] };
        }
        const raw = JSON.parse(readFileSync(readFile, 'utf8')) as Record<string, unknown>;
        const ga = (raw.groupAdmin = (raw.groupAdmin || {}) as Record<string, unknown>);
        const ar = (ga.autoRecall = Object.assign(
          { enabled: false, mode: 'keep', keywords: [], kinds: [], muteSeconds: 0, dryRun: false },
          (ga.autoRecall || {}) as Record<string, unknown>,
        )) as { enabled?: boolean; keywords?: string[]; muteSeconds?: number };
        let list: string[] = Array.isArray(ar.keywords) ? ar.keywords.map(String) : [];
        const action = String(args.action || 'list');
        const words = String(args.words || '').split(/[,，、\r\n]+/u).map((x) => x.trim()).filter(Boolean);
        if (action === 'add') {
          if (words.length === 0) return { ok: false, msg: 'add 需要 words', keywords: list };
          const set = new Set(list);
          for (const w of words) set.add(w);
          list = Array.from(set);
        } else if (action === 'remove') {
          if (words.length === 0) return { ok: false, msg: 'remove 需要 words', keywords: list };
          const rm = new Set(words);
          list = list.filter((w) => !rm.has(w));
        } else if (action === 'set') {
          list = words;
        } else if (action === 'clear') {
          list = [];
        }
        // ★★ 4.3：**`list` 是纯只读**，绝不写盘 ——
        //   原来无条件 `writeFileSync`，连"只想看看有哪些词"都会把补了默认值的 raw 写回磁盘
        //   （用户手工整理过的格式被冲掉；多实例并发时还会互相覆盖）。
        //   只有真正改了东西（add/remove/set/clear，或显式传了 muteSeconds/enable）才写。
        const touched = action !== 'list'
          || typeof args.muteSeconds === 'number'
          || typeof args.enable === 'boolean';
        if (touched) {
          ar.keywords = list;
          if (typeof args.muteSeconds === 'number') ar.muteSeconds = Math.max(0, Math.round(args.muteSeconds));
          if (typeof args.enable === 'boolean') ar.enabled = args.enable;
          // ★ 4.3：**原子写 + 建目录**（这份文件存着整套实例凭据，裸 writeFileSync 写坏就全废）
          mkdirSync(dirname(writeFile), { recursive: true });
          // ★ 4.3：**必须 0600** —— 这份文件存着整套实例凭据（appSecret）
          writeTextAtomic(writeFile, JSON.stringify(raw, null, 2), { mode: 0o600 });
          // ★ 4.3：写后立刻失效 auto-recall 的 1s TTL 缓存（工具描述写着"改完 live 生效"）
          try {
            void import('./features/auto-recall.js').then((m) => m.invalidateAutoRecallCache(paths.file, paths.legacyFile)).catch(() => {});
          } catch { /* ignore */ }
        }
        const head = action === 'list' ? '当前关键词' : '已更新';
        return {
          ok: true,
          msg: head + '(' + list.length + ' 个, 启用=' + String(ar.enabled === true) + ', 禁言=' + String(ar.muteSeconds || 0) + 's): ' + (list.join(' / ') || '(空)'),
          keywords: list,
        };
      } catch (e) {
        return { ok: false, msg: '操作失败: ' + (e instanceof Error ? e.message : String(e)), keywords: [] };
      }
    },
  });
  /** 踢人（2026-10-20 加；2026-11-17 官方把「批量移除」从内邀改成正式开放，实测可用） */
  const kickMemberTool = defineTool({
    name: 'group_kick',
    description:
      '群管理(写,危险): 把成员移出群(踢人)，可批量 ≤20。需机器人是群管理员、且平台后台勾选了「移除群成员」。**仅主人明确要求时调用**。不填 gid = 当前会话所在的群。'
      + '\n\n'
      + '⚠️ **和 `qq_group_admin`（老网页版）的分工**：\n'
      + '· 本工具走**官方 bot 接口**：不用扫码、用机器人凭据、**只认 openid**（官方成员列表还在内邀中，所以拿不到名单）。\n'
      + '· `qq_group_admin` 走 qun.qq.com 老 cgi：要主人 QQ 扫码，但**能看到 QQ 号（uin）**。\n'
      + '· **主人说"踢掉 QQ 号 123"→ 那种只能走 qq_group_admin**；手里有 openid 想免扫码批量踢 → 用本工具。',
    parameters: {
      gid: { type: 'string', description: '目标群 openid(可选; 不填=当前会话所在的群)' },
      member_openids: { type: 'array', items: { type: 'string' }, description: '要移出的成员 openid(≤20 个)' },
      // ★ 2026-11-17：官方文档已删掉这个字段（请求体只剩 member_openids），
      //   但实测服务端仍认、响应里也还回 add_to_member_blacklist_fail_openids。
      //   当 deprecated 用：默认不传，只有明确要拉黑才带上。
      add_to_blacklist: { type: 'boolean', description: '（已弃用，官方 2026-11-16 从文档移除）同时加入成员黑名单(默认 false，可能随时失效)' },
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, msg: { type: 'string' } },
        additionalProperties: false,
      },
      render: (_a: unknown, v: { ok?: boolean; msg?: string }) => [
        { type: 'text' as const, text: v.ok ? String(v.msg || '') : '失败: ' + String(v.msg || '') },
      ],
    },
    execute: async (args: { gid?: string; member_openids?: string[]; add_to_blacklist?: boolean }, exec: unknown) => {
      try {
        const ga = groupAdminOf(exec);
        if (!ga) return { ok: false, msg: '群管理未开启或非群会话' };
        const ctxRoot = await resolveCtxDataRoot(exec);
        const gid = String(args.gid ?? '').trim() || ga.gid || latestGroupId(ctxRoot);
        if (!gid) return { ok: false, msg: '当前不是群会话且未指定 gid' };
        const ids = (Array.isArray(args.member_openids) ? args.member_openids : [])
          .map((x) => String(x).trim())
          .filter(Boolean)
          .slice(0, 20);
        if (ids.length === 0) return { ok: false, msg: 'member_openids 为空' };
        // ApiResult 失败结构是 { ok:false, err:{ code, human } }
        const r = (await ga.client.removeMembers(gid, ids, args.add_to_blacklist === true)) as unknown as {
          ok?: boolean;
          err?: { code?: string; human?: string };
          data?: { add_to_member_blacklist_fail_openids?: string[] };
        };
        if (r?.ok !== true) {
          const code = String(r?.err?.code || '');
          const human = String(r?.err?.human || '');
          // 2026-11-17：mapErrHuman 已覆盖 40103011/40103012（两条都是"开关没开"），
          //   所以 human 里已经带了**下一步该去哪开**，这里不再叠一堆猜的原因。
          const tail = human && /→/.test(human) ? '' : '（常见原因: 平台未勾选该权限 / 机器人非管理员 / 对方是群主或管理员）';
          return {
            ok: false,
            msg: '踢人失败: ' + (human || code || '(平台无返回)') + (code ? ' [code=' + code + ']' : '') + tail,
          };
        }
        const failN = Array.isArray(r.data?.add_to_member_blacklist_fail_openids)
          ? r.data.add_to_member_blacklist_fail_openids.length
          : 0;
        return {
          ok: true,
          msg: '✅ 已提交移出 ' + ids.length + ' 人' + (failN > 0 ? '；加黑名单失败 ' + failN + ' 人' : ''),
        };
      } catch (e) {
        return { ok: false, msg: '踢人异常: ' + (e instanceof Error ? e.message : String(e)) };
      }
    },
  });

  /** 素材管理（2026-10-21 新接口 /v2/media-images/*：本地图 → qqbot-media:// 引用串） */
  function anyAdminOf(exec: unknown): { client: NonNullable<SessionManager['groupAdmin']>; dataRoot: string } | undefined {
    try {
      const s = findSessionRec(channelOf(exec as never), exec as never);
      const client = s?.ch?.manager?.groupAdmin;
      const root = String((s?.ch?.manager as unknown as { config?: { dataRoot?: string } } | undefined)?.config?.dataRoot ?? '');
      if (client) return { client, dataRoot: root };
      for (const b of channelBridges) {
        try {
          const c = b.manager.groupAdmin;
          if (c) return { client: c, dataRoot: String((b.manager as unknown as { config?: { dataRoot?: string } }).config?.dataRoot ?? '') };
        } catch { /* 跳过坏桥 */ }
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  const materialTool = defineTool({
    name: 'qq_material',
    description: 'QQ 素材管理(Markdown 图片): 把**本地图片**传到 QQ 平台换 qqbot-media:// 引用串，可直接写进 markdown 消息（不再需要公网图床）。限制: 单张 ≤10MB、png/jpeg/gif/webp、单机器人最多 100 张、图片滑动过期 90 天(每次被引用顺延)。action=upload 传图 / list 看已传列表 / delete 删除释放配额。',
    parameters: {
      action: { type: 'string', enum: ['upload', 'list', 'delete'], description: '默认 upload' },
      image: { type: 'string', description: 'upload: 本地图片绝对路径' },
      image_id: { type: 'string', description: 'delete: 图片 ID（list 里能看到）' },
      cursor: { type: 'string', description: 'list: 翻页游标（首页不传）' },
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, msg: { type: 'string' }, url: { type: 'string' }, markdown: { type: 'string' } },
        additionalProperties: false,
      },
      render: (_a, v) => [{ type: 'text' as const, text: String(v.msg || (v.ok ? 'ok' : '失败')) }],
    },
    execute: async (args: { action?: string; image?: string; image_id?: string; cursor?: string }, exec) => {
      const mat = anyAdminOf(exec);
      if (!mat) return { ok: false, msg: '拿不到机器人实例（没有已连接的本）' };
      const target = { apiCall: mat.client.apiCall.bind(mat.client) };
      const action = String(args.action ?? 'upload').trim() || 'upload';

      if (action === 'upload') {
        const r = await uploadMarkdownImage(target, String(args.image ?? '').trim());
        if (!r.ok) return { ok: false, msg: '上传失败: ' + String(r.msg || '') };
        const name = String(args.image ?? '').split(/[\\/]/).pop() || 'image';
        const dim = r.width && r.height ? ' #' + r.width + 'px #' + r.height + 'px' : '';
        const markdown = '![' + name + dim + '](' + String(r.url) + ')';
        const head = (r.cached ? '✅ 命中本地缓存，未重复上传' : '✅ 已上传')
          + '（' + Math.round((r.bytes ?? 0) / 1024) + 'KB'
          + (r.width ? '，' + r.width + '×' + r.height : '') + '）';
        return { ok: true, url: String(r.url), markdown, msg: head + '\n' + markdown };
      }

      if (action === 'list') {
        const r = await listMarkdownImages(target, String(args.cursor ?? ''));
        if (!r.ok) return { ok: false, msg: '查询失败: ' + String(r.msg || '') };
        const d = (r.data ?? {}) as {
          images?: Array<{ image_id?: string; file_name?: string; expires_at?: number }>;
          total?: number;
          next_cursor?: string;
        };
        const list = Array.isArray(d.images) ? d.images : [];
        const lines = list.slice(0, 20).map((x, i) => {
          const exp = x.expires_at ? ' | 到期 ' + new Date(Number(x.expires_at) * 1000).toISOString().slice(0, 10) : '';
          return i + 1 + '. ' + String(x.file_name || '?') + ' | ' + String(x.image_id || '') + exp;
        });
        const more = d.next_cursor ? '（还有下一页，cursor=' + d.next_cursor + '）' : '';
        return {
          ok: true,
          msg: '共 ' + String(d.total ?? list.length) + ' 张' + more + (lines.length ? '\n' + lines.join('\n') : '\n（列表为空）'),
        };
      }

      if (action === 'delete') {
        const id = String(args.image_id ?? '').trim();
        if (!id) return { ok: false, msg: 'delete 需要 image_id' };
        const r = await deleteMarkdownImage(target, id);
        return r.ok
          ? { ok: true, msg: '✅ 已删除 ' + id + '（配额已释放；已发出的消息不受影响）' }
          : { ok: false, msg: '删除失败: ' + String(r.msg || '') };
      }

      return { ok: false, msg: '未知 action: ' + action + '（可选 upload / list / delete）' };
    },
  });

  const recallBatchTool = defineTool({
    name: 'group_recall_batch',
    description: '群管理(写,危险): 批量撤回消息 + 可选批量禁言发送者。'
      + `\n权限规则: 机器人是**群管理员**时撤回普通成员消息**无 2 分钟限制**（按 keyword/kind 挑时默认查最近 ${RECALL_ADMIN_DEFAULT_MINUTES} 分钟，可用 within_minutes 扩到 7 天或 0=全部 7 天）；**非管理员**仅可撤回**机器人自己 2 分钟内**的消息且不可禁言。`
      + '\n① msg_ids 直接给 group_msg_search 返回的候选引用 ref(rc_...) 或完整 message_id 列表; 或 ② 留空并给 keyword/kind 自动筛选(最多 20 条; 两者皆空将拒绝执行)。'
      + '\nmute_seconds>0 → 仅对**撤回成功**消息对应的**普通成员**批量禁言(撤回失败/未知、机器人及未知作者均跳过)。'
      + '\ndry_run=true 只回显要撤哪些、不执行。仅主人明确要求时调用。',
    parameters: {
      gid: { type: 'string', description: '目标群 openid(**可选**：不填=当前会话所在的群；只有要操作别的群(机器人也是那个群的管理员)时才传)' },
      msg_ids: { type: 'array', items: { type: 'string' }, description: '要撤的候选引用(rc_...)或完整 message_id 列表(可空: 空则按 keyword/kind 从台账挑)' },
      keyword: { type: 'string', description: '按关键词挑(与 msg_ids 二选一)' },
      kind: { type: 'string', enum: ['text', 'image', 'voice', 'video', 'file'], description: '按类型挑(可选)' },
      within_minutes: { type: 'integer', description: `按 keyword/kind 挑时的回溯分钟数(可选: 管理员默认 ${RECALL_ADMIN_DEFAULT_MINUTES}, 最大 ${RECALL_ADMIN_MAX_MINUTES}=7天, 0=全部 7 天台账; 非管理员固定 2 分钟)` },
      mute_seconds: { type: 'integer', description: '同时禁言撤回成功消息发送者的秒数(0/不填=不禁言; 非管理员不支持)' },
      dry_run: { type: 'boolean', description: 'true=只列出、不执行' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `失败: ${v.msg}` }],
    },
    async execute(args, exec) {
      const ga = groupAdminOf(exec);
      if (!ga) return { ok: false, msg: '群管理未开启或非群会话' };
      const ctxRoot = await resolveCtxDataRoot(exec);
      const gid = String(args.gid ?? '').trim() || ga.gid || latestGroupId(ctxRoot);
      if (!gid) return { ok: false, msg: '当前不是群会话且未指定 gid' };
      const role = await resolveBotRecallRole(ga.client, gid);
      const win = resolveRecallWindow(role, args.within_minutes);

      type RecallCandidate = { msgId: string; rec?: RecallCandidateRec };

      const brief = (c: RecallCandidate): string => {
        const tail = `…${c.msgId.slice(-6)}`;
        if (!c.rec) return `👤未知发送者 [未知] (${tail})`;
        return `${c.rec.me || c.rec.bot ? '🤖' : '👤'}${formatSenderLabel(c.rec)} [${c.rec.k ?? 'text'}] ${(c.rec.x ?? '').slice(0, 24) || '(无正文)'} (${tail})`;
      };

      // 1. 选人阶段（只生成一份候选，供 dry_run 与实际执行共用）
      const rootKey = ctxRoot ?? '';
      const rawExplicit = (Array.isArray(args.msg_ids) ? args.msg_ids : [])
        .map((v) => String(v ?? '').trim())
        .filter(Boolean);
      const resolvedExplicit: Array<{ msgId: string; refRec?: RecallCandidateRec }> = [];
      const seenExplicit = new Set<string>();
      const invalidRefs: string[] = [];
      for (const item of rawExplicit) {
        if (item.startsWith(RECALL_REF_PREFIX)) {
          const hit = resolveRecallRef(item, rootKey, gid);
          if (!hit) {
            invalidRefs.push(item);
            continue;
          }
          if (seenExplicit.has(hit.msgId)) continue;
          seenExplicit.add(hit.msgId);
          resolvedExplicit.push({ msgId: hit.msgId, refRec: hit.rec });
        } else {
          if (seenExplicit.has(item)) continue;
          seenExplicit.add(item);
          resolvedExplicit.push({ msgId: item });
        }
        if (resolvedExplicit.length >= RECALL_BATCH_MAX) break;
      }

      const candidates: RecallCandidate[] = [];
      const skippedByMemberRule: string[] = [];
      if (rawExplicit.length > 0) {
        if (resolvedExplicit.length === 0) {
          return {
            ok: false,
            msg: `候选引用已失效或不属于当前群（${invalidRefs.join(', ')}），请重新调用 group_msg_search 获取`,
          };
        }
        // 先截断至 20 再按精确 ID 查全量 7 天台账（无 200/500 行截断），既支持管理员关联作者，也能让非管理员准确校验归属与 2 分钟窗口
        const foundById = findMsgHistoryByIds('group', gid, resolvedExplicit.map((e) => e.msgId), ctxRoot);
        const byId = new Map<string, RecallCandidateRec>();
        for (const [id, r] of foundById) {
          byId.set(id, { me: r.me, bot: r.bot, s: r.s, n: r.n, k: r.k, x: r.x, msgId: r.id, t: r.t });
        }
        const now = Date.now();
        for (const entry of resolvedExplicit) {
          const rec = byId.get(entry.msgId) ?? entry.refRec;
          if (win.restrictedSelfOnly) {
            if (!rec) {
              skippedByMemberRule.push(`…${entry.msgId.slice(-6)}(台账未记录，无法验证归属)`);
              continue;
            }
            if (!rec.me) {
              skippedByMemberRule.push(`…${entry.msgId.slice(-6)}(非机器人自己)`);
              continue;
            }
            if (typeof rec.t !== 'number' || now - rec.t > RECALL_WINDOW_MS) {
              skippedByMemberRule.push(`…${entry.msgId.slice(-6)}(超2分钟)`);
              continue;
            }
          }
          candidates.push({ msgId: entry.msgId, rec });
        }
      } else {
        const kw = String(args.keyword ?? '').trim();
        const kind = String(args.kind ?? '').trim();
        if (!kw && !kind) {
          return { ok: false, msg: '未提供 msg_ids 且缺少有效的 keyword 或 kind 筛选条件，已拒绝执行（不默认全选）' };
        }
        const matched = readMsgHistory('group', gid, {
          withinMs: win.withinMs,
          selfWithinMs: RECALL_WINDOW_MS,
          keyword: kw || undefined,
          kind: (kind || undefined) as MsgKind | undefined,
          fromSelf: win.restrictedSelfOnly ? true : undefined,
          limit: RECALL_BATCH_MAX * 2,
        }, ctxRoot);
        const seen = new Set<string>();
        for (const r of matched) {
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          candidates.push({
            msgId: r.id,
            rec: { me: r.me, bot: r.bot, s: r.s, n: r.n, k: r.k, x: r.x, msgId: r.id, t: r.t },
          });
          if (candidates.length >= RECALL_BATCH_MAX) break;
        }
      }

      if (candidates.length === 0) {
        if (skippedByMemberRule.length > 0) {
          return {
            ok: false,
            msg: `非管理员仅可撤回机器人自己 2 分钟内的消息，已跳过: ${skippedByMemberRule.join(', ')}`,
          };
        }
        return { ok: false, msg: `没有要撤的消息（仅查${win.label}窗口，或筛选条件未命中）` };
      }

      const rawSecs = Number(args.mute_seconds);
      const secs = !win.restrictedSelfOnly && Number.isFinite(rawSecs) && rawSecs > 0
        ? Math.min(30 * 86_400, Math.round(rawSecs))
        : 0;
      const invalidRefNote = [
        invalidRefs.length > 0 ? `\n已跳过失效/非本群引用: ${invalidRefs.join(', ')}` : '',
        skippedByMemberRule.length > 0 ? `\n已跳过非管理员不可撤回项: ${skippedByMemberRule.join(', ')}` : '',
      ].join('');

      // 2. 预览阶段（无副作用）
      if (args.dry_run === true) {
        const eligible = new Set(
          candidates
            .filter((c) => c.rec && !c.rec.me && !c.rec.bot && /^[0-9A-Za-z]{32}$/u.test(c.rec.s))
            .map((c) => c.rec!.s),
        );
        const mutePreview = secs > 0
          ? `\n禁言预览: 仅在撤回成功时联动禁言对应普通成员 ${secs} 秒（当前候选可禁言 ${eligible.size} 人；失败/未知、机器人及未知作者不禁言）`
          : '';
        return {
          ok: true,
          msg: `[dry-run] 候选撤回 ${candidates.length} 条:\n${candidates.map((c, i) => `${i + 1}. ${brief(c)}`).join('\n')}${mutePreview}${invalidRefNote}`,
        };
      }

      // 3. 执行阶段（逐 ID 记录 ok / fail / unknown）
      type RecallOutcome = { msgId: string; status: 'ok' | 'fail' | 'unknown'; reason?: string; rec?: RecallCandidateRec };
      const recallResults: RecallOutcome[] = [];
      for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i]!;
        try {
          const r = await ga.client.recallMessage(gid, c.msgId, 'group');
          if (r && r.ok === true) {
            recallResults.push({ msgId: c.msgId, status: 'ok', rec: c.rec });
          } else if (r && r.ok === false) {
            recallResults.push({ msgId: c.msgId, status: 'fail', reason: r.err?.human || '撤回失败', rec: c.rec });
          } else {
            recallResults.push({ msgId: c.msgId, status: 'unknown', reason: '平台返回状态未知', rec: c.rec });
          }
        } catch (e) {
          recallResults.push({
            msgId: c.msgId,
            status: 'unknown',
            reason: e instanceof Error ? e.message : String(e),
            rec: c.rec,
          });
        }
        if (i + 1 < candidates.length) {
          await new Promise((res) => setTimeout(res, 80));
        }
      }

      const okList = recallResults.filter((r) => r.status === 'ok');
      const failList = recallResults.filter((r) => r.status === 'fail');
      const unknownList = recallResults.filter((r) => r.status === 'unknown');

      // 4. 联动禁言（仅对 r.ok === true 的消息提取合法非机器人作者并去重）
      let muteNote = '';
      if (secs > 0) {
        const senderMap = new Map<string, string>(); // openid -> safe display label
        for (const item of okList) {
          const rec = item.rec;
          if (!rec || rec.me || rec.bot || !/^[0-9A-Za-z]{32}$/u.test(rec.s)) continue;
          if (!senderMap.has(rec.s)) {
            senderMap.set(rec.s, formatSenderLabel(rec));
          }
          if (senderMap.size >= RECALL_BATCH_MAX) break;
        }
        const senders = [...senderMap.entries()];
        if (senders.length > 0) {
          const pad = (n: number): string => String(n).padStart(2, '0');
          // 固定换算北京时间 +08:00，避免非 UTC+8 宿主机本地时区导致禁言时间偏移
          const ex = new Date(Date.now() + secs * 1000 + 8 * 3600_000);
          const rfc = `${ex.getUTCFullYear()}-${pad(ex.getUTCMonth() + 1)}-${pad(ex.getUTCDate())}T${pad(ex.getUTCHours())}:${pad(ex.getUTCMinutes())}:${pad(ex.getUTCSeconds())}+08:00`;
          let mOk = 0;
          let mFail = 0;
          let mUnknown = 0;
          const mDetails: string[] = [];
          for (let i = 0; i < senders.length; i++) {
            const [sid, label] = senders[i]!;
            try {
              const mr = await ga.client.setMemberMute(gid, sid, rfc);
              if (mr && mr.ok === true) {
                mOk++;
              } else if (mr && mr.ok === false) {
                mFail++;
                mDetails.push(`${label}: 失败(${mr.err?.human || '禁言失败'})`);
              } else {
                mUnknown++;
                mDetails.push(`${label}: 未知(平台返回状态未知)`);
              }
            } catch (e) {
              mUnknown++;
              mDetails.push(`${label}: 未知(${e instanceof Error ? e.message : String(e)})`);
            }
            if (i + 1 < senders.length) {
              await new Promise((res) => setTimeout(res, 120));
            }
          }
          const mHead = `禁言(${secs} 秒): 成功 ${mOk}/${senders.length} 人`
            + (mFail || mUnknown ? `（失败 ${mFail} / 未知 ${mUnknown}）` : '');
          muteNote = `\n${mHead}${mDetails.length ? `\n  ${mDetails.slice(0, 10).join('\n  ')}` : ''}`;
        } else {
          muteNote = '\n禁言: 未执行（无符合条件的撤回成功普通成员）';
        }
      }

      const head = okList.length > 0
        ? `✅ 撤回: 成功 ${okList.length}/${candidates.length} 条${failList.length || unknownList.length ? `（失败 ${failList.length} / 未知 ${unknownList.length}）` : ''}`
        : `❌ 撤回: 成功 0/${candidates.length} 条（失败 ${failList.length} / 未知 ${unknownList.length}）`;
      const itemLines = recallResults.map((r) => {
        const tail = `…${r.msgId.slice(-6)}`;
        if (r.status === 'ok') return `${tail}: 成功`;
        if (r.status === 'fail') return `${tail}: 失败(${r.reason || '未知原因'})`;
        return `${tail}: 未知(${r.reason || '状态不明'})`;
      });
      return { ok: okList.length > 0, msg: `${head}${muteNote}${invalidRefNote}\n明细:\n${itemLines.join('\n')}` };
    },
  });

  const muteMemberTool = defineTool({
    name: 'group_mute_member',
    description: '群管理(写,危险): 禁言/解除群成员(**可批量, 单次最多 20 人**)。action=mute 禁言(seconds 秒, 默认600); unmute=解除。只能禁普通成员(群主/管理员禁不了)。' +
      '\n想按昵称禁言先用 id_lookup 拿 openid; 仅主人明确要求时调用。' +
      '\n示例: {member_openids:["<openid>"], action:"mute", seconds:600}',
    parameters: {
      gid: { type: 'string', description: '目标群 openid(**可选**：不填=当前会话所在的群；跨群操作才传)' },
      member_openids: { type: 'array', items: { type: 'string' }, required: true, description: '目标成员 openid 数组(只禁 1 个也传数组; ≤20 个; 可先用 id_lookup 按昵称查)' },
      action: { type: 'string', required: true, enum: ['mute', 'unmute'], description: 'mute 禁言 / unmute 解除' },
      seconds: { type: 'number', required: true, description: '禁言秒数(mute 时; 不需要可填 600)' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.ok ? v.msg : `失败: ${v.msg}` }],
    },
    async execute(args, exec) {
      const ga = groupAdminOf(exec);
      if (!ga) return { ok: false, msg: '群管理未开启或非群会话' };
      const ctxRoot = await resolveCtxDataRoot(exec);
      const gid = String(args.gid ?? '').trim() || ga.gid || latestGroupId(ctxRoot);
      if (!gid) return { ok: false, msg: '当前不是群会话且未指定 gid, 无法确定目标群' };
      const secs = Math.max(1, Math.min(30 * 86400, Math.round(Number(args.seconds ?? 600))));
      const pad = (n: number): string => String(n).padStart(2, '0');
      const expire = args.action === 'mute' ? new Date(Date.now() + secs * 1000) : null;
      const rfc = expire
        ? `${expire.getFullYear()}-${pad(expire.getMonth() + 1)}-${pad(expire.getDate())}T${pad(expire.getHours())}:${pad(expire.getMinutes())}:${pad(expire.getSeconds())}+08:00`
        : null;
      const all = (Array.isArray(args.member_openids) ? args.member_openids : [])
        .map((v) => String(v).trim()).filter(Boolean)
        .map((v) => (v.startsWith('<@') && v.endsWith('>') ? v.slice(2, -1) : v)) // 容错: 直接贴 <@openid> 也认
        .filter((v, i, arr) => arr.indexOf(v) === i);
      if (all.length === 0) return { ok: false, msg: 'member_openids 至少给一个 openid' };
      const ids = all.slice(0, 20); // 官方单次 ≤20 人
      let okCount = 0; const errs: string[] = [];
      for (const id of ids) {
        const rr = await ga.client.setMemberMute(gid, id, rfc);
        if (rr.ok) okCount++; else errs.push(`…${id.slice(-4)}: ${rr.err.human}`);
        if (ids.length > 1) await new Promise((res) => setTimeout(res, 120)); // 略停, 别撞频控
      }
      if (okCount === 0) return { ok: false, msg: errs[0] ?? '禁言失败' };
      const over = all.length > 20 ? ` (超出 20 人的 ${all.length - 20} 个已忽略, 请分两次)` : '';
      const failNote = errs.length ? ` · 失败 ${errs.length} 人(${errs.slice(0, 3).join('; ')})` : '';
      return {
        ok: true,
        msg: args.action === 'mute'
          ? `✅ 已禁言 ${okCount}/${ids.length} 人, ${Math.round(secs / 60)} 分钟后自动解除${failNote}${over}`
          : `✅ 已解除禁言 ${okCount}/${ids.length} 人${failNote}${over}`,
      };
    },
  });

  /**
   * 昵称/群名 → openid(2026-09-12 主人要求) —— AI 想**主动 @ 一个没 @ 过她的人**、或按名字禁言时,
   * 必须先拿到 openid 才能写出 `<@openid>`。官方「群成员列表」未开放(调用得 11253),
   * 所以数据源是: ①本地群成员台账 `{dataRoot}/表情包/group-members.jsonl`(在群里发过言的人 + 入群申请写入的人)
   * ②群注册表 groups.json(群名 → 群 openid)。
   * ⚠️ 从没发过言、没申请过入群的人查不到 —— 官方不给名单导致的硬限制, 不是 bug。
   */
  const idLookupTool = defineTool({
    name: 'id_lookup',
    description: '按**昵称/群名**查 openid(主动 @ 人、禁言、跨群发消息前用它拿 id)。**支持一次查多个名字**。' +
      '\n数据源: 群注册表(群名) + 本地群成员台账(在群里发过言/申请过入群的人)。' +
      '\n⚠️ 从没发过言、没申请过入群的人查不到(官方群成员列表接口未开放)。' +
      '\n示例: {names:["小云","阿水"]} · {names:["小云"], gid:"<群openid>"} · {names:["测试群"], kind:"group"}',
    parameters: {
      names: { type: 'array', items: { type: 'string' }, required: true, description: '一个或多个昵称/群名片段(最多 10 个; 单个也传数组; 空格分隔=多词全命中)' },
      gid: { type: 'string', description: '限定某个群的成员(可选; 不填=查全部已知群)' },
      kind: { type: 'string', enum: ['member', 'group', 'all'], description: 'member=只查人(默认) / group=只查群 / all=都查' },
      limit: { type: 'number', description: '**每个**名字最多返回几条(1~10, 默认 3)' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.ok ? v.msg : `失败: ${v.msg}` }],
    },
    async execute(args) {
      const raw = Array.isArray(args.names) ? args.names : (args.names ?? (args as { name?: unknown }).name);
      const kws = (Array.isArray(raw) ? raw : [raw])
        .map((v) => String(v ?? '').trim().toLowerCase()).filter(Boolean).slice(0, 10);
      if (kws.length === 0) return { ok: false, msg: 'names 至少给一个昵称' };
      const wantGid = String(args.gid ?? '').trim();
      const kind = String(args.kind ?? 'member');
      const limit = Math.max(1, Math.min(10, Math.round(Number(args.limit ?? 3))));
      const roots = new Set<string>();
      for (const m of managersOf()) roots.add(m.dataRoot);
      // 群注册表(gid → 群名/最近活跃): 多个 dataRoot 聚合, lastAt 新者胜
      const groups = new Map<string, { name: string; lastAt: number }>();
      for (const root of roots) {
        try {
          const reg = JSON.parse(readFileSync(groupRegistryPath(root), 'utf8')) as Record<string, { name?: string; lastAt?: number }>;
          for (const [gid, v] of Object.entries(reg ?? {})) {
            const name = String(v?.name ?? '');
            const lastAt = Number(v?.lastAt ?? 0);
            const cur = groups.get(gid);
            if (!cur || lastAt > cur.lastAt) groups.set(gid, { name: name || cur?.name || '', lastAt });
          }
        } catch { /* 该 root 没有注册表 */ }
      }
      // 台账只读一次(按词重复读纯浪费), 按 openid 合并群列表
      const people = new Map<string, { name: string; gids: Set<string>; lastSeen: number; count: number }>();
      if (kind !== 'group') {
        for (const root of roots) {
          try {
            for (const m of readGroupMembers(join(root, '表情包'), wantGid || undefined)) {
              const cur = people.get(m.mid);
              if (!cur) { people.set(m.mid, { name: m.name ?? '', gids: new Set([m.gid]), lastSeen: m.lastSeen, count: m.count }); continue; }
              cur.gids.add(m.gid);
              if (m.lastSeen > cur.lastSeen) { cur.lastSeen = m.lastSeen; if (m.name) cur.name = m.name; }
              cur.count += m.count;
            }
          } catch { /* 无台账则跳过 */ }
        }
      }
      const gName = (gid: string): string => groups.get(gid)?.name || `群…${gid.slice(-4)}`;
      const out: string[] = [];
      for (const kw of kws) {
        let hit = 0;
        if (kind !== 'group') {
          const matched = [...people.entries()]
            .filter(([, v]) => v.name.toLowerCase().includes(kw))
            .sort((a, b) => b[1].lastSeen - a[1].lastSeen)
            .slice(0, limit);
          for (const [mid, v] of matched) {
            out.push(`${v.name} ${mid}  在: ${[...v.gids].map(gName).join(', ')}`);
            hit++;
          }
        }
        if (kind !== 'member') {
          for (const [gid, v] of groups) {
            if (hit >= limit) break;
            if (!v.name.toLowerCase().includes(kw)) continue;
            out.push(`群 ${v.name} ${gid}`);
            hit++;
          }
        }
        if (hit === 0) out.push(`${kw} → 没查到(台账只记发过言 / 申请过入群的人)`);
      }
      return { ok: true, msg: out.join('\n') };
    },
  });
  // tools_reload: 热刷新 QQ 通道工具(2026-09-08, 主人建议)——AI 自己写完扩展工具后,
  // 调本工具即可让新扩展注册进当前会话(等价于 /tools-reload 斜杠), 不再依赖主人手发。
  const toolsReloadTool = defineTool({
    name: 'tools_reload',
    description: '热刷新 QQ 通道工具与扩展命令: 重新扫描扩展目录(.qqbot-extensions 的 tools 与 commands)并重载内置工具。写完/更新扩展工具或扩展命令后调用一次, 下条消息即可用新工具(等价于 /tools-reload)。开发/装配用, 平时不需要调。',
    parameters: {},
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.ok ? v.msg : `失败: ${v.msg}` }],
    },
    async execute(_args, exec) {
      const sess = findSessionRec(channelOf(exec as never), exec);
      if (!sess) return { ok: false, msg: '未找到当前 QQ 会话：可能刚重启或会话已空闲回收 —— 请回到**原来那个** QQ 会话发一条消息激活（群里要 @ 我；在别的会话发只会新建记录，救不了这条）' };
      try {
        const summary = await sess.ch.manager.reloadAllChannelTools();
        return { ok: true, msg: summary };
      } catch (e) {
        return { ok: false, msg: e instanceof Error ? e.message : String(e) };
      }
    },
  });

  // quote_view: 查看引用内容(2026-09-13 主人定, 省 token) ——
  //   引用原文超过 60 字时, 入站上下文只给**前 60 字**, 全文落在
  //   `{dataRoot}/.qqbot/quote-cache.json`(**每会话最多 10 条**), 需要时用本工具取完整原文。
  //   ⚠️ 工具描述**刻意写四个字**(主人要求): 描述进 system prompt, 越短越省。
  const quoteViewTool = defineTool({
    name: 'quote_view',
    description: '查看引用内容',
    parameters: {
      idx: { type: 'integer', description: '引用编号(默认最新一条)' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          msg: { type: 'string', required: true },
          text: { type: 'string' },
        },
      },
      render: (_a, v: { ok: boolean; msg: string; text?: string }) => [
        { type: 'text' as const, text: v.ok ? (v.text || '') : `查询失败: ${v.msg}` },
      ],
    },
    async execute(args, exec) {
      try {
        const s = findSessionRec(channelOf(exec as never), exec as never);
        const mgr = s?.ch?.manager as unknown as { dataRoot?: string } | undefined;
        const rec = s?.rec as unknown as { scope?: string; peerId?: string } | undefined;
        const dataRoot = String(mgr?.dataRoot || '');
        if (!dataRoot || !rec?.scope || !rec?.peerId) return { ok: false, msg: '未找到当前 QQ 会话：可能刚重启或会话已空闲回收 —— 请回到**原来那个** QQ 会话发一条消息激活（群里要 @ 我；在别的会话发只会新建记录，救不了这条）' };
        const rawIdx = (args as { idx?: number }).idx;
        const idx = typeof rawIdx === 'number' && Number.isFinite(rawIdx) ? rawIdx : undefined;
        const e = getQuote(dataRoot, `${rec.scope}:${rec.peerId}`, idx);
        if (!e) return { ok: false, msg: '没有缓存的引用(短引用不缓存; 或这条引用是更早的、已被 10 条上限挤掉)' };
        return { ok: true, msg: `引用#${e.id}`, text: `引用#${e.id}${e.sender ? `（${e.sender}）` : ''}: ${e.text}` };
      } catch (err) {
        return { ok: false, msg: err instanceof Error ? err.message : String(err) };
      }
    },
  });

  // people_memo: 群友小传（2026-09-13 主人定）—— 文字版好感度的本体。
  //   记一行(同一人一天最多一条) / 查看 / 删除（群里一句"别记人家"就删）。描述刻意写短。
  





const peopleMemoTool = defineTool({
    name: 'people_memo',
    description: '群友小传: 记一行/查看/删除/续接绑定。当群友说出自己的喜好/经历/身份等"旁人能复述的事实"时, 顺手记一条(同一人一天最多 3 条); 想归到八栏就带前缀, 如"喜好：最近在玩XX"(不带前缀则进记事区); 只写事实, 不写评价与猜测。换 appId 后自动按昵称续接旧小传，对方改名时可用 bind 把新 openid 绑到旧小传 key',
    parameters: {
      who: { type: 'string', required: true, description: '群友昵称或 openid（也可填"主人"）' },
      line: { type: 'string', description: '要记的一行; 不传=只看' },
      del: { type: 'boolean', description: 'true=删掉这个人的小传' },
      bind: { type: 'string', description: '可选：把 who 对应的新 openid 绑定到已有老小传的文件 key（换 appId 且对方改名时手动续接）' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.msg }],
    },
    async execute(args, exec) {
      try {
        const a = args as { who?: string; line?: string; del?: boolean; bind?: string };
        const s = findSessionRec(channelOf(exec as never), exec as never);
        const mgr = s?.ch?.manager as unknown as {
          dataRoot?: string;
          config?: ImQQBotConfig & { transport?: string; platform?: string; officialSatoriId?: string };
        } | undefined;
        const rec = s?.rec as unknown as { scope?: string; peerId?: string } | undefined;
        const dataRoot = String(mgr?.dataRoot || '');
        if (!dataRoot) return { ok: false, msg: '未找到当前会话的数据根' };
        const stickerDir = mgr?.config ? stickerDirOf(mgr.config) : join(dataRoot, '表情包');
        const owners = Array.isArray(mgr?.config?.groupAdmin?.owners)
          ? (mgr!.config!.groupAdmin!.owners as unknown[]).map((x) => String(x ?? '').trim()).filter(Boolean)
          : [];
        const allowAutoBind = mgr?.config?.transport !== 'official-im'
          || mgr?.config?.platform === 'qq'
          || String(mgr?.config?.officialSatoriId ?? '').startsWith('qq:');

        // who → 平台用户 ID（兼容 QQ 32位 hex、飞书 ou_/oc_/on_、TG/DC 数字 ID、Slack U/C 前缀）:
        // 非 ID 才按昵称查群成员表，同时保留原始昵称 nameHint 供换 appId 后回查老小传
        const rawWho = String(a.who || '').trim();
        let key = rawWho;
        const looksLikeUserId = USER_ID_LIKE_RE.test(key);
        /** 是否已解析为明确平台主体 ID（含非正则形态的群成员 mid / 私聊 peerId / 主人 ID / 显式 ID） */
        let isPlatformSubject = looksLikeUserId;
        let nameHint: string | undefined = looksLikeUserId ? undefined : rawWho;
        let isOwner = looksLikeUserId && owners.length === 1 && owners.includes(key);
        const hasBind = typeof a.bind === 'string' && a.bind.trim() !== '';
        const strictMatchOnly = a.del === true || hasBind;

        if (!looksLikeUserId && rawWho === '主人') {
          if (owners.length > 1) {
            return {
              ok: false,
              msg: `当前配置了多位主人，请指定具体主人 ID：${owners.join(', ')}`,
            };
          }
          isOwner = true;
          if (owners[0]) {
            key = owners[0];
            isPlatformSubject = true;
          }
        } else if (!looksLikeUserId && rec?.scope === 'group' && rec.peerId) {
          try {
            const mems = readGroupMembers(stickerDir, rec.peerId) || [];
            const exact = mems.find((m) => m && m.name === key);
            let hit = exact;
            if (!hit && !strictMatchOnly) {
              const partials = mems.filter((m) => m && typeof m.name === 'string' && m.name.includes(key));
              const uniqMids = new Set(partials.map((m) => m.mid).filter(Boolean));
              if (uniqMids.size === 1) hit = partials[0];
            }
            if (hit && hit.mid) {
              key = hit.mid;
              isPlatformSubject = true;
              if (hit.name) nameHint = hit.name;
              if (owners.length === 1 && owners.includes(key)) isOwner = true;
            }
          } catch { /* 用昵称兜底当 key */ }
        } else if (!looksLikeUserId && rec?.scope === 'c2c' && rec.peerId) {
          // 私聊中若 who 正好匹配当前私聊对象的台账昵称，关联到其 peerId（避免新建裸昵称文件导致后续召回不到）
          try {
            const peerNames = lookupLedgerNames(dataRoot, rec.peerId, stickerDir);
            if (peerNames.some((n) => n.trim().toLowerCase() === rawWho.toLowerCase())) {
              key = rec.peerId;
              isPlatformSubject = true;
              if (owners.length === 1 && owners.includes(key)) isOwner = true;
            }
          } catch { /* ignore */ }
        }
        // 非 QQ 平台对平台主体 ID 严格隔离（不按昵称跨平台读写 QQ 小传），显式昵称查询仍允许按昵称查找
        const allowNameFallback = isPlatformSubject ? allowAutoBind : true;

        const groupId = rec?.scope === 'group' && rec.peerId ? rec.peerId : undefined;
        let bindPrefix = '';
        if (hasBind) {
          const br = bindMemoAlias(dataRoot, key, a.bind!.trim());
          if (!br.ok || (!a.line && !a.del)) return { ok: br.ok, msg: br.msg };
          bindPrefix = `${br.msg}；`;
        }
        if (a.del) {
          const r = deleteMemo(dataRoot, key, { name: nameHint, stickerDir, groupId, isOwner, allowNameFallback });
          return {
            ok: r.ok,
            msg: bindPrefix + (r.ok && r.deleted !== false ? '好, 已经把 ' + a.who + ' 那份小传删掉了, 以后也不记他' : r.msg),
          };
        }
        if (a.line) {
          const r = appendMemoLine(dataRoot, key, a.line, {
            name: nameHint || a.who,
            force: false,
            stickerDir,
            groupId,
            isOwner,
            autoBind: allowAutoBind,
            allowNameFallback,
          });
          return { ok: r.ok, msg: bindPrefix + (r.ok ? '记下了: ' + a.line.slice(0, 60) : r.msg) };
        }
        const resolved = resolveMemoKey(dataRoot, key, {
          name: nameHint,
          stickerDir,
          groupId,
          autoBind: allowAutoBind,
          allowNameFallback,
          isOwner,
        });
        if (resolved.exists) {
          const cur = readMemo(dataRoot, resolved.resolvedKey, { stickerDir });
          if (cur) return { ok: true, msg: cur.slice(0, 1200) };
        }
        if (resolved.ambiguous && resolved.ambiguous.length > 1) {
          const desc = resolved.ambiguous.map((x) => x.title ? `${x.key} (${x.title})` : x.key).join(', ');
          return { ok: true, msg: `找到多份名为 ${a.who} 的小传，请用具体 key 查看或用 bind 绑定：${desc}` };
        }
        const all = listMemos(dataRoot, { stickerDir });
        const summary = all.slice(0, 15).map((x) => x.title ? `${x.key} (${x.title})` : x.key).join(', ');
        return { ok: true, msg: '还没有 ' + a.who + ' 的小传。现有 ' + all.length + ' 份: ' + summary };
      } catch (e) {
        return { ok: false, msg: e instanceof Error ? e.message : String(e) };
      }
    },
  });

  // 逐个注册并记录结果(便于线上定位是哪个工具失败)
    // 供 syncContextTools 动态挂载用（apply 早于 pre-step，填好即可）
  // ⚠️ 2026-10-07 修（主人实测："明明没开无上下文模式，也冒出 context_compact / context_drop /
  //   context_memo 三个工具"）：
  //   这里原来写死 `syncContextTools(ctx, true)` ⇒ 把三个上下文工具**无条件**注册进了**插件作用域**；
  //   而真正按会话开关裁决的是 pre-step 那次（作用在 **agent 作用域**）—— **两次是不同对象**，
  //   所以"开则保持、关则注销"压根够不到 apply 这一份 ⇒ **没开的会话也能调用**（与设计
  //   "只在「无上下文模式+智能判断」开启时出现"冲突）。
  //   现在传 false：插件作用域不再预注册这三个工具（②段的 QQ 群管理工具照旧挂，语义不变），
  //   三者完全交给 pre-step 按会话裁决 —— 开了的会话照挂，没开的会话真的没有。
  //   ⛔ 别再改回 true：那等于给所有会话开后门。
  //   代价：插件作用域不再"提前"备一份，开启的会话若在极早期回合看不到工具，等下一个 step
  //   （pre-step 每个 step 都跑）即出现 —— 比"人人都有"划算得多。
  // ⚠️ 2026-10-09 **第二次修正**（实测抓到；主人定的"注册不动 + 实时剪枝"要落地必须这样）：
  //   ⛔ **不要在这里注册那三个上下文工具** —— 本函数是"每会话"被调用的
  //      （session-manager 传进来的是 **agentCtx**），在这儿 register 等于注册进**该 agent 作用域**；
  //      而 `restrict({deny})` 按宿主文档**只过滤"继承来的"（全局层 + 祖先层）工具，
  //      管不到本作用域自己注册的** ⇒ 剪枝永远打空
  //      （trace 原话：`restrict 失败: names unknown global tools "context_memo","context_compact","context_drop"`）。
  //   ✅ 全局注册统一交给 session-manager 的 pre-step 用**插件根 ctx** 做：
  //      `ensureContextToolsGlobal(this.ctx)` —— 它内部用 `ctx.get('tools')` 取服务，绕开 inject 限制。
  //   这里只保留下面 ②段"QQ 群管理工具"的按会话注册（那本来就是会话级工具）。

/**
 * 工具定义（2026-11-26，issue #94）。
 *
 * ★ `scope` 是**必填**的：它决定这个工具在「只要私聊」这类配置下会不会被注册。
 *   必填的意义 —— 新增工具时忘了标记，TypeScript 直接报错，而不是运行时静默漏掉，
 *   让用户再提一次「XX 工具关不掉」（这正是 issue #94 的成因）。
 *     · group  纯群治理（没有群就是空壳）
 *     · cross  跨会话投递（私聊用户也可能要）
 *     · memo   人物记忆
 *     · base   其余：媒体 / 表情 / 会话控制 / 定时
 */
const toolDefs: Array<{ name: string; tool: unknown; scope: ToolScope }> = [
    { name: 'send_media', tool: sendMediaTool, scope: 'base' },
    { name: 'download_im_media', tool: downloadImMediaTool, scope: 'base' },
    { name: 'recall_message', tool: recallTool, scope: 'base' },
    { name: 'text_wait', tool: textWaitTool, scope: 'base' },
    { name: 'quote_view', tool: quoteViewTool, scope: 'base' },
    { name: 'people_memo', tool: peopleMemoTool, scope: 'memo' },
    // ⚠️ 2026-12-05（外部审查）：这里原来有个永远为空的三元 spread（两个分支都是 `[]`），
    //   注释却写着「全局开关开启时才出现」，纯误导。那三个工具
    //   （context_memo / context_compact / context_drop）早就按会话动态注册了，
    //   见 `syncChannelScopedTools`。连带的进程级开关三件套也已删除。
    { name: 'tools_reload', tool: toolsReloadTool, scope: 'base' },
    { name: 'reply_gate', tool: replyGateTool, scope: 'base' },
    { name: 'outbound_mode', tool: outboundModeTool, scope: 'base' },
    { name: 'group_join_requests', tool: listJoinRequestsTool, scope: 'group' },
    { name: 'group_approve_join', tool: approveJoinTool, scope: 'group' },
    { name: 'group_join_auto', tool: autoApproveJoinTool, scope: 'group' },
    { name: 'group_mute_state', tool: muteStateTool, scope: 'group' },
    { name: 'group_mute_member', tool: muteMemberTool, scope: 'group' },
    { name: 'group_recall', tool: groupRecallTool, scope: 'group' },
    { name: 'group_msg_search', tool: msgSearchTool, scope: 'group' },
    { name: 'group_recall_batch', tool: recallBatchTool, scope: 'group' },
    { name: 'recall_keywords', tool: recallKeywordsTool, scope: 'group' },
    { name: 'group_kick', tool: kickMemberTool, scope: 'group' },
    { name: 'qq_material', tool: materialTool, scope: 'base' },
    { name: 'id_lookup', tool: idLookupTool, scope: 'cross' },
    { name: 'session_list', tool: sessionListTool, scope: 'cross' },
    { name: 'session_wake', tool: sessionWakeTool, scope: 'cross' },
    { name: 'broadcast_send', tool: broadcastSendTool, scope: 'cross' },
    { name: 'target_group', tool: targetGroupTool, scope: 'cross' },
    { name: 'list_stickers', tool: listStickersTool, scope: 'base' },
    { name: 'sticker_tag', tool: tagStickerTool, scope: 'base' },
    { name: 'sticker_delete', tool: deleteStickerTool, scope: 'base' },
    { name: 'sticker_restore', tool: restoreStickerTool, scope: 'base' },
    { name: 'sticker_stats', tool: statsStickerTool, scope: 'base' },
    { name: 'sticker_untagged', tool: untaggedStickerTool, scope: 'base' },
    { name: 'schedule_timer', tool: scheduleTimerTool, scope: 'base' },
    { name: 'schedule_cancel', tool: scheduleCancelTool, scope: 'base' },
  ];
  // ★ 2026-11-26（issue #94）：内置工具终于也有「条件可见」了 ——
  //   照抄扩展工具那套 `enabled(env)` 的语义（见 extension-store.ts 的同名注释）：
  //   **注册前判定，返回 false 就 continue ⇒ AI 完全看不见**，
  //   而不是"看得见但报错"。这样它的 describe 也不再每轮占 context。
  //   判定为假时顺手回收旧句柄（若之前注册过），实现「关了就是真关」。
  const skipped: string[] = [];
  const myDisposers = disposerBucketOf(ctx);   // ★ P0-4：按本 agent 分桶
  let okCount = 0;                              // ★ P1-4：真实注册成功数（原口径把失败也算进去了）

  // ★★ Batch 3.4：签名缓存 —— 同一 agentCtx 上「代次 + 可见性配置 + 可见工具集合」都没变，
  //   直接跳过整轮 register。`ensureChannelTools` 是**每条入站消息**调 2~3 次，
  //   原先每次都全量重跑几十个 `ctx.tools.register`、靠 "already registered" 异常兜底，
  //   等于每步白烧几十次注册尝试 + 每步都在拍工具表。
  //   失效条件任一命中即重挂（gen 由 reloadAllChannelTools / 示例覆盖递增）。
  //   ⚠️ 必须同时要求 `myDisposers.size > 0`：桶空了说明上次注册的早就没了（铁律 8 教训），
  //   这时"缓存说挂过了"就是假的，必须重来。
  const visibleDefs = toolDefs.filter((t) => toolVisible(t.name, t.scope, opts?.config));
  const mountSig = `${builtinMountGen()}|${JSON.stringify(opts?.config?.visibility?.tools ?? null)}|${visibleDefs.map((t) => t.name).join(',')}`;
  const prevMount = builtinMountStateOf().get(ctx as object);
  // ★ 评审 Major：`visibleDefs.length === 0`（用户把内置工具全隐藏了）时桶本来就是空的，
  //   不能因为 `size === 0` 就每回合空转重挂一次。
  const mountUnchanged = prevMount?.sig === mountSig
    && (myDisposers.size > 0 || visibleDefs.length === 0);

  if (mountUnchanged) {
    diag(`内置工具签名未变(${visibleDefs.length} 个)，跳过重复挂载`);
  } else {
    // ★ 评审 Major：只要有一个工具**真的注册失败**（不是 already registered），
    //   就不能缓存签名 —— 否则下条消息看到「签名相同 + 桶非空」直接跳过，
    //   失败的那个工具永远不会自动重试（显式 /tools-reload 才能救）。
    let hasRegError = false;
    for (const t of toolDefs) {
      if (!toolVisible(t.name, t.scope, opts?.config)) {
        const stale = myDisposers.get(t.name);
        if (stale) {
          try { stale(); } catch { /* 旧句柄已失效 */ }
          myDisposers.delete(t.name);
        }
        skipped.push(t.name);
        diag(`条件隐藏(配置关闭): ${t.name}`);
        continue;
      }
      try {
        // ★ 收下 disposer（original 是直接丢弃的，于是「热关闭」不可能 —— issue #94 的另一半）
        const dispose = ctx.tools.register(t.tool as never);
        if (typeof dispose === 'function') myDisposers.set(t.name, dispose as () => void);
        okCount += 1;
        ctx.logger?.info?.(`[channel-tools] 已注册: ${t.name}`);
        diag(`注册成功: ${t.name}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // 重复注册(already registered)= 幂等全量重跑的正常现象, 静默跳过不刷日志
        if (/already registered/i.test(msg)) {
          diag(`注册幂等跳过(已存在): ${t.name}`);
          continue;
        }
        hasRegError = true;
        ctx.logger?.warn?.(`[channel-tools] 注册失败 ${t.name}: ${msg}`);
        diag(`注册失败: ${t.name} → ${msg}`);
      }
    }
    if (hasRegError) {
      // 不写签名（并删掉旧的）⇒ 下条消息会重新走一遍，失败的工具有机会自愈
      builtinMountStateOf().delete(ctx as object);
    } else {
      builtinMountStateOf().set(ctx as object, { sig: mountSig });
    }
  }
  // 一行可验证的收尾日志（issue #94 的验收标准：从「能关」变成「能验证关了」）
  // ★ P1-3：ensureChannelTools 是**每条入站消息**调一次，全量打 info 会把日志淹掉。
  //   只在「本次有隐藏」或「隐藏集合变了」时打 info，其余降到 diag。
  //   ★ Batch 3.4：跳过挂载的那几次不打日志（否则每条消息都刷一行）。
  const sig = skipped.join(',') || '(none)';
  if (mountUnchanged) {
    /* 没动工具表，不刷日志 */
  } else if (sig !== lastVisibilitySig) {
    lastVisibilitySig = sig;
    if (skipped.length > 0) {
      ctx.logger?.info?.(`[channel-tools] 按配置隐藏 ${skipped.length} 个工具（${okCount}/${toolDefs.length} 已注册）: ${skipped.join(', ')}`);
    } else {
      ctx.logger?.info?.(`[channel-tools] 全部 ${toolDefs.length} 个工具已注册（未配置隐藏）`);
    }
  } else {
    diag(`可见性未变: ${okCount}/${toolDefs.length} 已注册, 隐藏 ${skipped.length}`);
  }

  // ══════════════════════════════════════════════════════════════════════════
  // expose:'all' 支撑（2026-10-10 主人定）—— 扩展工具的"跨通道"能力
  // ══════════════════════════════════════════════════════════════════════════
  // 背景：扩展工具的执行体一直靠 `findSessionRec(当前 agent)` 拿 manager/sender，
  //   而这条链**只在 QQ 会话里成立** —— 在 web / 终端会话里调用，manager 是空的，
  //   工具就变成空壳（拿不到 appId，也发不出消息）。
  // 做法：工具文件里声明 `expose: 'all'` 之后 ——
  //   ① 注册名带上**人设 id**（`<name>@<preset>`，如 `send_texts@whale`）标明归属；
  //   ② 执行时注入 `env.qq` = 该人设实例的"QQ 账号包"：
  //      { preset, appId, appSecret, owners, groups[], c2c[], sender,
  //        sendText / sendMarkdown / sendImage, apiCall }
  //      ⇒ 非 QQ 会话也能把消息发进**指定的群 / 私聊**。
  // 不声明 expose 的工具**行为完全不变**（向后兼容）。
  // ⚠️ 安全性：这些参数只交给本机 `.qqbot-extensions/tools/*.mjs`（主人自己写的代码），
  //    与内置工具同权限；别把它当成"对外暴露的口子"。

  // ── P4.2 用户扩展工具: 扫描 {cwd}/.qqbot-extensions/tools/ 并注册 ──
  // 扩展文件 run(args, env) 可拿: { cwd, manager, sender, replyTarget, logger }
  // (调用方 session-manager 已 await mountChannelTools, 此处 await 加载不影响时序)。
  try {
    const qqCh = (() => {
      try { return (ctx as unknown as { get?: (n: string) => unknown }).get?.('qqChannel') as QQChannel | undefined; } catch { return undefined; }
    })();
    // 扫描根解析: 扩展目录挂在插件数据根(dataRoot=config.dataRoot||cwd), 与工作区其他文件分离。
    //  ①agent ctx qqChannel; ②全局桥(热刷/自愈路径 ctx 可能无 qqChannel); ③ctx.cwd; ④进程 cwd
    const bridgeCh = channelBridges.length ? channelBridges[channelBridges.length - 1] : undefined;
    // ★★ 2026-11-06：**显式参数最优先**（多实例下其余几条都不可靠，见函数头注释）
    const extRoot = (opts?.dataRoot && String(opts.dataRoot).trim())
      || (qqCh?.manager?.dataRoot as string | undefined)
      || (bridgeCh?.manager?.dataRoot as string | undefined)
      || (qqCh?.manager?.cwd as string | undefined)
      || (bridgeCh?.manager?.cwd as string | undefined)
      || (ctx as { cwd?: string }).cwd
      || process.cwd();
    const workCwd = (opts?.cwd && String(opts.cwd).trim())
      || (qqCh?.manager?.cwd as string | undefined)
      || (bridgeCh?.manager?.cwd as string | undefined)
      || (ctx as { cwd?: string }).cwd
      || process.cwd();
    const defs = await loadExtensionTools(extRoot, (ctx.logger ?? console) as Parameters<typeof loadExtensionTools>[1]);
    extDiag(`apply extRoot=${extRoot} defs=${defs.length} qqCh=${!!qqCh} bridge=${!!bridgeCh}`);
    // ── 同名扩展工具「热替换」(2026-09-15 主人踩坑后加) ──────────────────────
    //  症状: 改**已有**扩展工具的逻辑 → tools_reload 报"完成"，但跑的还是旧实现
    //        （dsh 的 registry 对重名直接抛 'already registered'，这里只能 catch 跳过）。
    //  根因: 上一版只"新增"，没有回收入口。而 `ctx.tools.register()` 其实**返回 disposer**
    //        （dsh-tools 的 `register(definition): () => void`）→ 先 dispose 旧的再注册新的即可。
    //  ⚠️ disposer 不能存在模块变量里: 热刷是用 `?hot=<ts>` 重新 import 本模块的，
    //     新模块的模块级 Map 是空的、认不出上次注册的东西 → 必须存在 **globalThis 上的
    //     WeakMap(ctx)** 才跨模块实例可见（也顺带不污染 ctx 对象）。
    //  安全边界: 只 dispose"我们自己注册过、且名字对得上"的工具；别人注册的同名工具照旧走
    //     原来的 catch 跳过分支（行为不变）。
    const disposeStore = (() => {
      const g = globalThis as unknown as Record<symbol, WeakMap<object, Map<string, () => void>> | undefined>;
      const KEY = Symbol.for('im-qqbot.extToolDisposers');
      let store = g[KEY];
      if (!store) { store = new WeakMap(); g[KEY] = store; }
      return store;
    })();
    const myDisposers = ((): Map<string, () => void> => {
      const k = ctx as unknown as object;
      let m = disposeStore.get(k);
      if (!m) { m = new Map(); disposeStore.set(k, m); }
      return m;
    })();
    // ★★ 2026-11-06（主人："v1.11.42 为什么没这问题？它只在 QQ 入站后注册"）：
    //   **根因就是"反复拆装"**。v1.11.42 只有 inbound 一条路径，且重名时静默跳过
    //   ⇒ 工具只被"加"过一次，之后一直用着。
    //   现在多了 agent/created / claimed / getOrCreate×2 / 预热 五条路径，
    //   每回合都跑一遍这段，而下面的热替换是**先 dispose 旧的、再 register 新的** ——
    //   只要 register 有一次失败（schema 不合、依赖加载异常…），
    //   旧的就没了、新的也没上 ⇒ **工具永久消失**。
    //   resource_lookup 最惨：它最早注册、disposer 在 globalThis 留得最久，
    //   "先拆"的次数最多，而它偏偏有外部依赖（opencc-js），最容易注册失败。
    //
    //   **修法**：签名缓存 —— 这份 defs 和上次注册的**一模一样**时，
    //   一根手指都不动（不拆、不建、零风险）。只有你真的改了 .mjs，才走热替换。
    const extSigStore = (() => {
      const g = globalThis as unknown as Record<symbol, WeakMap<object, string> | undefined>;
      const KEY = Symbol.for('im-qqbot.extToolSig');
      let st = g[KEY];
      if (!st) { st = new WeakMap(); g[KEY] = st; }
      return st;
    })();
    const extSigOf = (list: typeof defs): string => {
      try {
        // ★★ 2026-11-14（主人实测：修了扩展的 ReferenceError，tools_reload 之后照旧报旧错）：
        //   签名以前只比 name/description/schema/expose —— **改实现不改 schema 时签名一模一样**，
        //   于是走"未变化，跳过重复注册" ⇒ 新模块永远进不来，热刷形同虚设。
        //   现在把每个工具的源文件 mtime 一起算进来（extension-store 加载时已带上 `def.mtime`）。
        return list
          .map((d) => `${d.name}|${String(d.expose ?? '')}|${String(d.mtime ?? '')}`
            + `|${String(d.description ?? '').slice(0, 40)}|${JSON.stringify(d.inputSchema ?? {})}`)
          .join('\n');
      } catch { return ''; }
    };
    const curSig = extSigOf(defs);
    const prevSig = extSigStore.get(ctx as unknown as object);
    // ★★ 2026-12-15（反重力破案 · DSH 0.3 的 ToolStep.declares 引用恒等）：
    //   0.3 每一步开头 AgentLoop 把 ctx.tools.getAll(agent) 捕获为 ToolStep，
    //   之后模型调用时必须 `entries.get(name) === definition`（严格同一个对象引用）。
    //   而 `hasConditional` 在 0.3 上恒 true（whenSupported=false + 有 enabled 工具）
    //   ⇒ 每轮 mountChannelTools 都全量热替换（prev() 注销旧对象 → defineTool 新对象）
    //   ⇒ 快照里的旧对象和注册表里的新对象对不上 ⇒ unknown tool。
    //   ⇒ 逐工具签名：没变的工具**不碰**（引用恒定），只有该 .mjs 真改了才重建。
    const extItemSigStore = (() => {
      const g = globalThis as unknown as Record<symbol, WeakMap<object, Map<string, string>> | undefined>;
      const KEY = Symbol.for('im-qqbot.extToolItemSig');
      let st = g[KEY];
      if (!st) { st = new WeakMap(); g[KEY] = st; }
      return st;
    })();
    // ★ 复审修（反重力 Major #1）：**计数器也必须挂 globalThis** ——
    //   原来 `let extRegIdNext = 1` 是函数局部变量，每次进 mountChannelTools 都重置 ⇒
    //   registry 重建后的新对象又拿到 id=1 ⇒ ar:<id> 与 setSig 的「重建检测」全废。
    const extRegState = (() => {
      const g = globalThis as unknown as Record<symbol, { ids: WeakMap<object, number>; next: number } | undefined>;
      const KEY = Symbol.for('im-qqbot.extToolRegIds');
      let st = g[KEY];
      if (!st) { st = { ids: new WeakMap(), next: 1 }; g[KEY] = st; }
      return st;
    })();
    const extRegIdOf = (r: unknown): number => {
      if (!r || typeof r !== 'object') return 0;
      let id = extRegState.ids.get(r as object);
      if (!id) { id = extRegState.next++; extRegState.ids.set(r as object, id); }
      return id;
    };
    // ★ 复审修（兔子 Major + Gemini/反重力）：**注册通道 tag 必须进签名** ——
    //   raw ↔ agent-registry 切换（或 registry 重建）要重新 register，否则缓存会跳过迁移
    //   ⇒ reg.set() 报 unregistered tool ⇒ 整批条件工具被清空。
    //   同时：description 取全文（不再截 40 字）、JSON.stringify 包 try/catch（防 schema 序列化异常炸掉循环）。
    const extItemSigOf = (d: (typeof defs)[number], channelTag: string): string => {
      try {
        return `${d.name}|${String(d.expose ?? '')}|${String(d.mtime ?? '')}|${String(d.description ?? '')}|${JSON.stringify(d.inputSchema ?? {})}|${channelTag}`;
      } catch {
        return `${d.name}|${String(d.mtime ?? '')}|${channelTag}`;
      }
    };
    /** AgentToolRegistry.set() 幂等：按 agent 记上次 names 签名（不变就跳过 set，避免每轮空刷） */
    const extArSetSigStore = (() => {
      const g = globalThis as unknown as Record<symbol, WeakMap<object, string> | undefined>;
      const KEY = Symbol.for('im-qqbot.extToolArSetSig');
      let st = g[KEY];
      if (!st) { st = new WeakMap(); g[KEY] = st; }
      return st;
    })();
    let extItemSigs = extItemSigStore.get(ctx as unknown as object);
    if (!extItemSigs) { extItemSigs = new Map<string, string>(); extItemSigStore.set(ctx as unknown as object, extItemSigs); }
    // ★ 2026-11-14（主人实测：改完 lib / 重启后工具还是隐藏）：
    //   签名缓存只比 name/desc/schema —— `enabled` 是**运行时**判据（Key/provider 变了它就该变），
    //   不能参与"没变化就跳过"的短路，否则配置改了也不会重新求值。
    //   ⇒ 只要有一个工具声明了 enabled，就每次注册都重新走一遍（判定很轻，纯内存）。
    // ★★ 2026-11-14（宿主 0.2.2+ 的 `register(def, { when })` —— 官方条件可见性）：
    //   以前只能"注册/不注册"二选一，而且判据在**注册时刻**求值，拿不到"这一步用哪个模型服务商"；
    //   现在宿主给了步骤级条件：每步算一次，入参 `{ agent, modelSelection, signal }`，
    //   `modelSelection.provider/model` 就是这一步真实要用的路由（与工具表快照同一份），
    //   返回 false 会**同时**从「描述」「PTC 绑定」「执行集合」里移除（比"压根没注册"更准）。
    //   能力探测：`ctx.tools.resolve` 是 when 的配套标记（0.2.2-alpha.2 起才有，之前没有）。
    //   ⚠️ 不能硬要求新宿主：peer 下限仍是 dsh-tools >= 0.1.1-rc.2，旧宿主继续走"注册时判一次"的老路。
    // ★★ 2026-12-13（DSH 0.3.0-alpha.1）：**只探测 `resolve` 会误判**。
    //   0.3 把 `resolve()` 与 `register(def, { when })` 的第二参数一起删了，
    //   于是旧探测恒 false ⇒ 静默退化成 mount-time，而且日志里看不出原因。
    //   现在改成三路探测（见 features/tool-visibility.ts）：
    //     · 'when'           = 0.2.2 线，继续保持步骤级（最强，行为一字不改）
    //     · 'agent-registry' = 0.3 线，用 ctx.tools.include + AgentToolRegistry 按 Agent set
    //     · 'mount-time'     = 更老的宿主，挂载时判一次（既有兜底）
    // ★ 2026-12-13（三轮审查）：**不能无条件 await 探测**。
    //   0.2.2 上 `await` 哪怕命中缓存也会让出一个微任务，而 agent/inbox/claimed 是
    //   `void mountChannelTools(...)` 同步派发、紧跟宿主就拍工具表快照 ——
    //   多这一个 await 会让扩展工具落到快照之后，违背「0.2.2 行为一字不变」。
    //   所以先同步判断：只有「没有 resolve 但有 include」（= 0.3 线）才去探测。
    const rawToolsForProbe = ctx.tools as unknown as { include?: unknown } | undefined;
    const needAgentRegistryProbe = typeof rawToolsForProbe?.include === 'function';
    let agentRegistryCtor: (new () => AgentToolRegistryLike) | undefined;
    if (needAgentRegistryProbe) {
      const peeked = peekAgentToolRegistryCtor();
      agentRegistryCtor = peeked === undefined ? await loadAgentToolRegistryCtor() : (peeked ?? undefined);
    }
    const visProbe = probeToolVisibility(ctx.tools, agentRegistryCtor !== undefined);
    // ⚠️ 0.3 线的前提：**本次挂载必须拿得到 agent**。
    //    AgentToolRegistry.getAll(scope) 对「没 set 过的 Agent」返回空数组 ⇒
    //    拿不到 agent 还用它就等于把工具整个抹掉（比退化更糟），那种情况一律回落 mount-time。
    /**
     * 本实例的 manager —— **唯一来源**，三处共用（enabled 入参 / 反查 agent / 解析路由）。
     * ⚠️ 必须在 lookupAgentByCtx **之前**初始化：
     *   函数体内读取尚未初始化的 const 不会报编译错，运行时会抛 ReferenceError；
     *   而 lookupAgentByCtx 内部 catch 会把它静默吞掉 ⇒ 反查恒 undefined ⇒ 0.3 分支死代码。
     */
    const mgrForMount = (findManagerByRoot(extRoot) ?? qqCh?.manager ?? bridgeCh?.manager) as unknown as {
      sessions?: Map<string, { agentCtx?: unknown; agent?: { ctx?: unknown }; sessionKey?: string; sessionId?: string }>;
      modelResolver?: { getEffectiveRoute?: (k: string, id?: string) => { provider?: string; model?: string } | undefined };
    } | undefined;
    /**
     * 解析某个 agent 的运行时路由（provider + model）。
     * `enabled(env)` 与 `run(args, env)` **共用**它，避免"看得见"和"跑起来"两处判据不一致。
     * 顺序与老路径一致：requestContext → modelResolver.getEffectiveRoute。
     * 回退扫描时补 `rec.agent === agentObj`：挂载 ctx 可能是回合子作用域（ctx !== rec.agentCtx）。
     */
    const resolveRouteForAgent = (agentObj: unknown): { provider: string; model: string } => {
      let provider = '';
      let model = '';
      try {
        const rc = (agentObj as { session?: { requestContext?: () => { provider?: string; model?: string } } } | undefined)
          ?.session?.requestContext?.();
        if (rc?.provider) provider = String(rc.provider);
        if (rc?.model) model = String(rc.model);
      } catch { /* 读不到运行时路由 → 回退持久映射 */ }
      // ★ 2026-12-13（Gemini 边界）：按**字段**分别兜底 —— 只回退了 provider 时
      //   model 也要补；只回退了 model 时不能把运行时拿到的 model 覆盖掉。
      //   匹配顺序：先按 agent 对象精确匹配（多会话共享作用域时最准），再回落按 ctx。
      if (!provider || !model) {
        try {
          const sessions = [...(mgrForMount?.sessions?.values() ?? [])];
          const byAgent = agentObj != null ? sessions.find((rec) => rec?.agent === agentObj) : undefined;
          const rec = byAgent ?? sessions.find((r) => r?.agentCtx === ctx || r?.agent?.ctx === ctx);
          if (rec) {
            const route = mgrForMount?.modelResolver?.getEffectiveRoute?.(String(rec.sessionKey ?? ''), rec.sessionId);
            if (!provider && route?.provider) provider = String(route.provider);
            if (!model && route?.model) model = String(route.model);
          }
        } catch { /* ignore */ }
      }
      return { provider, model };
    };
    /**
     * 同源渠道信息解析器：供 `buildEnabledEnv`、`whenFn` 与执行期 `makeExtCaps` 三处共用。
     * 仅做只读解析（绝不触发注册或发送），优先读当前实例 sender 的动态 `channelInfo()`，
     * 缺失时按实例配置回落为自研 QQ 静态能力快照。
     */
    const resolveChannelForMgr = (mgrCandidate: unknown, senderOverride?: unknown): ChannelInfo => {
      const s = (senderOverride ?? (mgrCandidate as { sender?: unknown } | undefined)?.sender) as
        | { channelInfo?: () => ChannelInfo }
        | undefined;
      if (s && typeof s.channelInfo === 'function') {
        try {
          const info = s.channelInfo();
          if (info && typeof info === 'object' && typeof info.has === 'function') return info;
          extDiag('动态 channelInfo() 返回了无效的 ChannelInfo 对象，已回落基线快照');
        } catch (err) {
          extDiag('动态 channelInfo() 抛错，已回落基线快照 :: ' + (err instanceof Error ? err.message : String(err)));
        }
      }
      const cfg = (mgrCandidate as {
        config?: {
          transport?: string;
          platform?: string;
          officialSatoriId?: string;
          appId?: string;
          groupAdmin?: { enabled?: boolean };
        };
      } | undefined)?.config;
      if (cfg?.transport === 'official-im') {
        const plat = String(cfg.platform || 'unknown').trim() || 'unknown';
        const sid = String(cfg.officialSatoriId || (cfg.appId ? `${plat}:${cfg.appId}` : '')).trim() || undefined;
        return probeOfficialChannelInfo({ platform: plat, satoriId: sid });
      }
      return createQqChannelInfo({ groupAdminEnabled: cfg?.groupAdmin?.enabled === true });
    };

    /**
     * `enabled(env)` 入参的**唯一**构造点。
     * mount-time 与 agent-registry 两条路共用，避免 provider 缺失 / manager 串台。
     */
    const buildEnabledEnv = (agentObj: unknown) => {
      const { provider, model } = resolveRouteForAgent(agentObj);
      return {
        ctx,
        agent: agentObj,
        provider,
        model,
        manager: mgrForMount as never,
        dataRoot: extRoot,
        logger: ctx.logger,
        channel: resolveChannelForMgr(mgrForMount),
      };
    };

    // ★ 2026-12-13（复审修正）：调用点里 `mountChannelTools(ctx, { dataRoot, cwd, config })`
    //   普遍**没带 agent**，只看 opts.agent 会让 0.3 分支永远回落 mount-time。
    //   ⚠️ 但我们**不去改调用点**：`opts.agent` 也参与 mount-time 的 enabled 判据，
    //      补参数等于改变 0.2.2 的行为（与「旧版一字不变」冲突）。
    //   ⇒ 改为在这里按 ctx 反查（与 mount-time 的 agentOf 同一套扫描）：
    //      agent/ctx 对得上就认，认不出就老实回落。
    const lookupAgentByCtx = (): unknown => {
      try {
        const mgr = mgrForMount;
        for (const rec of mgr?.sessions?.values() ?? []) {
          if (rec?.agentCtx === ctx) return rec.agent;
          if (rec?.agent && rec.agent.ctx === ctx) return rec.agent;
        }
      } catch { /* ignore */ }
      return undefined;
    };
    const mountAgent = (opts as { agent?: unknown } | undefined)?.agent ?? lookupAgentByCtx();
    const useAgentRegistry = canUseAgentRegistry(visProbe, mountAgent);
    /** 0.4+ 线：先注册进 AgentToolRegistry、循环结束后统一 set() 可见名 */
    const pendingConditional: Array<{ name: string; def: (typeof defs)[number] }> = [];
    const hasConditional = defs.some((d) => typeof d.enabled === 'function');
    if (!hasConditional && curSig && prevSig === curSig && myDisposers.size > 0) {
      // 完全没变化 ⇒ 直接返回，避免"先拆后建"带来的永久丢失风险
      extDiag(`扩展工具未变化(${defs.length} 个)，跳过重复注册`);
      return;
    }
    // 记录新签名（注册过程中的个别失败不影响后续判定；只要 defs 不变就不再重试）
    if (curSig) extSigStore.set(ctx as unknown as object, curSig);
    // ★ 复审修（反重力 Major #2）：0.3 的 AgentToolRegistry 若等到第 1 个条件工具注册时才创建，
    //   那之前算的 channelTag 是 `ar:0`（getAgentToolRegistry 还没值）→ 第 2 轮变 `ar:1`。
    //   ⇒ 第 1 个条件工具必然被误判「通道变了」而重建一次（又撞 ToolStep 引用恒等）。
    //   ⇒ 循环前先把 registry 建出来（只有 0.3 且确有条件工具时才建）。
    if (useAgentRegistry && defs.some((d) => typeof d.enabled === 'function')) {
      try {
        ensureAgentToolRegistry(ctx, agentRegistryCtor!, (r) => (ctx.tools as unknown as { include: (x: unknown) => unknown }).include(r));
      } catch { /* ignore：后面注册时还会再试 */ }
    }
    for (const def of defs) {
      // ★ 2026-11-14（主人要求「没配 API 就不让 AI 看见这些工具」）：**条件可见**
      //   def.enabled(env) 返回 false ⇒ **不注册**（AI 完全看不见，不是"看得见但报错"）。
      //   注册是按会话走的，新会话 / `/tools-reload` 都会重新求值 ⇒ 改配置后下一轮就生效。
      //   同时回收它上次注册的那份（配置从"有"变"没有"时，旧工具必须消失）。
      // ★ 2026-11-14（主人要求「没配 API 就不让 AI 看见这些工具」）：**条件可见**
      //   两条路，按宿主能力分支：
      //   · 新宿主（有 `ctx.tools.resolve`）→ **交给 `{ when }`**（见下面注册处），
      //     这里**不求值、不跳过** —— 否则工具永远注册不上，when 也就没机会跑。
      //   · 老宿主 → 老办法：判 false 就不注册（配置从"有"变"没有"时把旧的那份也回收）。
      if (typeof def.enabled === 'function' && !useAgentRegistry) {
        let vis = true;
        // ★ 2026-11-14（主人："可以给钩子传 agent 啊"）：把 **agent 对象**一并交给钩子 ——
        //   `agent.session.requestContext()` 能拿到本会话真实的 {provider, model}，
        //   扩展据此判断"当前模型是不是 DeepSeek 官方"，比读插件配置精确。
        //   agent 优先取**调用方显式传的**（session-manager 的 rec.agent 最准）；
        //   没有再按 agentCtx 反查（热刷时 ctx 可能是新对象，只比 agentCtx 会 miss）。
        const agentFromOpts = (opts as { agent?: unknown } | undefined)?.agent;
        const agentOf = ((): unknown => {
          if (agentFromOpts) return agentFromOpts;
          try {
            const mgr = (qqCh?.manager ?? bridgeCh?.manager) as unknown as
              { sessions?: Map<string, { agentCtx?: unknown; agent?: { ctx?: unknown } }> } | undefined;
            const sessions = mgr?.sessions;
            if (sessions) {
              for (const rec of sessions.values()) {
                if (rec?.agentCtx === ctx) return rec.agent;
                if (rec?.agent && rec.agent.ctx === ctx) return rec.agent;
              }
            }
          } catch { /* ignore */ }
          return undefined;
        })();
        // ★ 2026-11-14（主人："我们插件里早就写过查当前的服务商"）：
        //   除了 agent 的运行时路由，再补一条**我们自己的真相源** ——
        //   `manager.modelResolver.getEffectiveRoute(sessionKey, sessionId)`（持久化在 model-prefs.json）。
        //   两条都拿不到才交给扩展自己的兜底逻辑。

        try {
          // ★ 与 agent-registry 路径**共用**同一份入参（provider/model/manager 同源）
          vis = (await def.enabled(buildEnabledEnv(agentOf))) !== false;
        } catch (err) {
          vis = false;
          extDiag(`enabled() 抛错 ⇒ 按不可见处理: ${def.name} :: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!vis) {
          const stale = myDisposers.get(def.name);
          if (stale) {
            try { stale(); } catch { /* 旧句柄已失效 */ }
            myDisposers.delete(def.name);
            extItemSigs.delete(def.name);
          }
          extDiag('条件隐藏(未启用): ' + def.name);
          continue;
        }
      }
      // ★ expose:'all' 的工具**不在这里注册** —— 交给 ensureExtToolsGlobal 挂到插件根
      //   （只有挂到那一层，web / 终端等非 QQ 会话才继承得到；在这儿重复注册的话，
      //    QQ 会话会同时看到「带后缀」和「不带后缀」两套工具）
      // ★ 2026-10-10 修（主人实测抓到）：工具可能被改成 expose:'all'（或改回）⇒
      //   注册名会在「原名 ↔ 原名__人设ID」之间切换。旧名字那份**必须回收**，
      //   否则会同时存在两份同样的工具（同一份 schema 进上下文两次 ⇒ 白占 token）。
      if (def.expose === 'all') {
        const stale = myDisposers.get(def.name);
        if (stale) {
          try { stale(); } catch { /* 旧句柄已失效 */ }
          myDisposers.delete(def.name);
          extItemSigs.delete(def.name);
          extDiag('回收旧注册(该工具已改为 expose:all): ' + def.name);
        }
        continue;
      }
      try {
        // 注：expose:'all' 的工具已在循环开头 continue（它们由 ensureExtToolsGlobal 全局注册）。
        //     走到这里的都是"只服务 QQ 会话"的工具 ⇒ 名字保持原名，不带 @人设id
        const scopedName = def.name;
        // ⚠️ 兜底闸门（同上）：扩展工具作者若写了中文名，这里直接不注册 —— 别把整条链路带崩
        if (!/^[a-zA-Z0-9_-]+$/.test(scopedName)) { extDiag('跳过非法工具名(中文等): ' + scopedName); continue; }
        // 同一个 ctx 再来一遍（热刷）= 更新已有工具：先摘掉我们自己上次注册的那份
        // ★★ 2026-12-15（0.3 引用恒等）：逐工具签名没变 + 已注册 ⇒ **不碰**（不 prev、不 defineTool）
        const isCond = typeof def.enabled === 'function';
        const curRegForTag = (useAgentRegistry && isCond) ? getAgentToolRegistry(ctx) : undefined;
        const channelTag = (useAgentRegistry && isCond) ? `ar:${extRegIdOf(curRegForTag)}` : 'raw';
        const itemSig = extItemSigOf(def, channelTag);
        if (extItemSigs.get(scopedName) === itemSig && myDisposers.has(scopedName)) {
          // 条件工具在 0.3 分支仍需登记 pendingConditional（可见性每轮重算；set() 只换名字集合，不换对象）
          if (useAgentRegistry && isCond) {
            pendingConditional.push({ name: scopedName, def });
          }
          continue;
        }
        const prev = myDisposers.get(scopedName);
        if (prev) {
          try { prev(); } catch { /* 旧句柄已失效，忽略 */ }
          myDisposers.delete(scopedName);
          extItemSigs.delete(scopedName);   // ★ 复审修：摘旧时顺带清签名
          extDiag(`热替换: 先注销旧 ${def.name}`);
        }
        const tool = defineTool({
          name: scopedName,
          description: def.description + ' (用户扩展工具)',
          parameters: def.inputSchema as never,
          output: {
            schema: {
              type: 'object', additionalProperties: false,
              properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.ok ? v.msg : `失败: ${v.msg}` }],
          },
          async execute(args, exec) {
            const sess = findSessionRec(channelOf(exec as never), exec as never);
            // ★ 2026-11-14：`enabled` 与 `run` 必须看到同一份信息。
            //   以前执行 env 只有 {cwd, manager, sender, replyTarget, exec, ctx, logger} ——
            //   没有 dataRoot / provider / agent ⇒ 扩展在"可见性判定"里能认出 deepseek、
            //   跑起来又不认，同一个判据两处给出相反答案（dskit 就栽在这）。
            const sessAgent = (sess?.rec as { agent?: unknown } | undefined)?.agent
              ?? (exec as { agent?: unknown } | undefined)?.agent;
            const env: Record<string, unknown> = {
              cwd: workCwd, // 注入给扩展工具的工作目录保持 agent cwd(扫描根已用数据根)
              dataRoot: extRoot,
              agent: sessAgent,
              provider: providerFromAgent(sessAgent),
              // ★ 2026-12-13（兔子 Minor）：执行环境缺 model ⇒ 工具在 enabled 里按 env.model
              //   选了分支、run 里却拿到 undefined。补上与 buildEnabledEnv 同源的解析结果。
              model: resolveRouteForAgent(sessAgent).model,
              manager: sess?.ch.manager,
              sender: sess?.ch.sender,
              replyTarget: sess?.rec.replyTarget,
              exec,
              // ⚠️ 2026-10-01 加：把宿主 ctx 与方法暴露给扩展工具。
              //   起因（主人需求）：想让扩展工具**自助**调用宿主的上下文压缩
              //   （`ctx.compaction.compactNow(agent, signal, cmdId)`，用法见 dsh-command-compact），
              //   并在压缩后把"想说的话"拼回上下文。原来 env 只有
              //   {cwd, manager, sender, replyTarget, exec}，扩展工具拿不到任何宿主服务，
              //   只能做"纯本地/纯发消息"的事。
              //   安全性：与内置工具同等权限（同源于插件自身的 ctx），
              //   且只对本机文件系统里的 .qqbot-extensions/tools/*.mjs 生效 —— 即"主人自己写的代码"。
              ctx,
              logger: (ctx as { logger?: unknown }).logger,
            };
            // ★ 2026-10-06 统一能力包（见 features/ext-capabilities.ts）：
            //   把「发消息 / 官方 API / 持久化 / 上下文 / 身份」这套**成品能力**也交给扩展工具，
            //   免得作者为了发一张 markdown 还得专门写一个工具（历史上的 send_md.mjs 就是这个）。
            //   ⚠️ 只补不覆盖：cwd/manager/sender/replyTarget/exec/ctx/logger 保持原样。
            try {
              // ★ 2026-11-17 修（实测 11255「资源不存在」的根因）：
              //   `sess` 找不到时（agent 反查失败：web 回合 / 刚重启 / 多实例），原来直接回落
              //   `qqCh?.manager` —— 而 qqCh 自己也是"第一个桥"的回落 ⇒ **appId 串到别的实例**，
              //   发出去报 11255。这里补一层：**按 dataRoot 匹配实例**（extRoot 是本调用方算好的，
              //   一定属于当前实例），匹配不上才走老回落。
              //   ⚠️ 归一化**只在 win32 折叠大小写**（CodeRabbit）：POSIX 上 /srv/Bot 与 /srv/bot
              //      是两个不同实例，统一 toLowerCase 会把它们判成同一个 → 又串台。
              // 与 enabled(env) 同源：统一走 findManagerByRoot（CodeRabbit）
              const mgrByRoot = findManagerByRoot(extRoot) as never;
              const mgr = (sess?.ch.manager ?? mgrByRoot ?? qqCh?.manager ?? bridgeCh?.manager) as unknown as {
                config?: { appId?: string; appSecret?: string; owners?: string[] };
                groupAdmin?: { apiCall?: (m: 'GET' | 'POST' | 'PATCH' | 'DELETE', p: string, b?: unknown) => Promise<unknown> };
              } | undefined;
              const recAny = sess?.rec as unknown as {
                scope?: string; peerId?: string; sessionId?: string; senderId?: string; turnSenderId?: string; agent?: unknown; replyTarget?: unknown;
              } | undefined;
              const ga = mgr?.groupAdmin;
              // ★ 2026-12-06（审计 1.7④ + DSH P1 + 主人定）：
              //   身份（user.openid / senderOpenid / openid / actorOpenid）与权限（isOwner / user.isOwner）
              //   统一绑定 `record.turnSenderId`（当前回合归属者：新开回合的发起人，或回合中主人亲自 inject 授意），
              //   以及主人在 DSH 宿主界面直发（`source.kind==='user' && typeof source.rpcId==='string'`，`isWebDirectTurn`）。
              //   缺失时 fail-closed（openid=undefined, isOwner=false）并留痕。
              const execSid = sessionIdOf((exec.agent as { session?: unknown } | undefined)?.session) || String(recAny?.sessionId ?? '');
              const ownersForTool = ownerWhitelistOf(mgr);
              // ★ 2026-12-18：Web 直发 = 主人在自己机器上打字，**不依赖主人白名单**即判 isOwner；
              //   身份与权限同源 —— 命中时 openid 取 owners[0]（没配则为空），不再沿用可能残留的普通群友 turnSenderId。
              const isWebDirect = !!execSid
                && typeof (mgr as { isWebDirectTurn?: (sid: string) => boolean } | undefined)?.isWebDirectTurn === 'function'
                && (mgr as { isWebDirectTurn: (sid: string) => boolean }).isWebDirectTurn(execSid);
              const rawTurnSender = recAny?.turnSenderId ? String(recAny.turnSenderId) : '';
              const turnActorOpenid = isWebDirect
                ? (ownersForTool[0] || undefined)
                : (rawTurnSender && rawTurnSender !== WEB_DIRECT_ACTOR ? rawTurnSender : undefined);
              const turnIsOwner = (() => {
                if (isWebDirect) return true;
                if (!turnActorOpenid) {
                  try { diagWrite('qqbot-extglob', '[isOwner] record.turnSenderId 缺失，按 false 处理（非 QQ 回合或无发言人）'); } catch { /* ignore */ }
                  return false;
                }
                return ownersForTool.includes(turnActorOpenid);
              })();
              const caps = makeExtCaps({
                dataRoot: extRoot,
                logger: (ctx as { logger?: unknown }).logger as never,
                appId: mgr?.config?.appId,
                appSecret: mgr?.config?.appSecret,
                settingsNs: (mgr as { settingsNs?: string } | undefined)?.settingsNs,   // ★ 本实例的 ns（非默认实例别串到 im-qqbot）
                // 动态解析当前会话通道能力（与 enabled(env) / whenFn 共用同源解析）
                channel: () => resolveChannelForMgr(mgr, sess?.ch.sender),
                owners: ownerWhitelistOf(mgr),
                // 2026-10-25：按 docs/extension-contract.md §2 补齐 user / peer 命名空间（见下方），
                //   并额外给一个**顶层 isOwner 布尔值** —— 这是最省事的判据，
                //   扩展直接 `if (!env.isOwner) return` 即可，不必自己比对 owners 数组。
                // 2026-10-25：扩展可能从 env.config.appId/appSecret 自取凭证换 token
                config: { appId: mgr?.config?.appId, appSecret: mgr?.config?.appSecret },
                isOwner: turnIsOwner,
                senderOpenid: turnActorOpenid,
                userOpenid: turnActorOpenid,
                openid: turnActorOpenid,
                // sender 合并而非覆盖：保留原字段（别的扩展可能读 name/card 等）
                // 额外带上 openid —— 部分扩展按 `ctx.sender.openid` 找发送者
                // ⚠️ 2026-11-14 更正：**曾经以为**这里的 `{...sess.ch.sender}` 会丢原型方法（因为
                //   QQBotSender 在类型上是个 interface），据此误判过一次故障根因。核对 `gateway/bootstrap.ts`
                //   后确认：`sender` 是**对象字面量**，方法都是自有属性，展开不会丢。
                //   现在改成「同原型的新对象」纯属**防御**：将来 sender 若换成 class 实例，这里不会突然全废。
                //   （那次真实故障是 `findSessionRec()` 间歇性拿不到会话 ⇒ sender 是空壳，
                //     而能力包对"没有通道"是静默 false、不写日志 —— 已单独修掉留痕。）
                sender: (() => {
                  const raw = sess?.ch.sender as object | undefined;
                  if (!raw) return { openid: turnActorOpenid } as never;
                  let proto: object | null = null;
                  try { proto = Object.getPrototypeOf(raw) as object | null; } catch { proto = null; }
                  return Object.assign(Object.create(proto), raw, { openid: turnActorOpenid }) as never;
                })(),
                // ★ 2026-10-25：补齐 docs/extension-contract.md §2 承诺的命名空间
                //   文档写的是 `env.user.openid/name/isOwner` 与 `env.peer.scope/peerId`，
                //   但实现一直没给 —— 文档声明「本文写的就是当前真实实现」，
                //   于是照文档写的扩展拿到 undefined（proactive-companion 就栽在这）。
                user: {
                  openid: turnActorOpenid,
                  name: ((sess?.ch.sender && typeof sess.ch.sender === 'object')
                    ? (sess.ch.sender as { name?: string }).name
                    : undefined),
                  isOwner: turnIsOwner,
                },
                peer: {
                  scope: recAny?.scope,
                  peerId: recAny?.peerId,
                },
                replyTarget: (recAny?.replyTarget ?? sess?.rec.replyTarget),
                agent: recAny?.agent as never,
                scope: recAny?.scope,
                peerId: recAny?.peerId,
                actorOpenid: turnActorOpenid,
                apiCall: typeof ga?.apiCall === 'function'
                  ? ((mm: 'GET' | 'POST' | 'PATCH' | 'DELETE', p: string, b?: unknown) => ga.apiCall!(mm, p, b)) as never
                  : undefined,
                selfName: def.name,
                kind: 'tools',
                ...(def.absPath ? { extFilePath: def.absPath } : {}),
                // ★ 内核句柄：把插件的 cordis ctx 原样交给扩展（"遥控器"）
                kernel: ctx,
              });
              for (const [k, v] of Object.entries(caps)) if (!(k in env)) env[k] = v;
              env.caps = caps;
              // 注：expose:'all' 的工具带 env.qq 的那份在 ensureExtToolsGlobal 里全局注册
              //     （非 QQ 会话只有继承到那一份才能用），这里不再重复注入。
            } catch (err) {
              extDiag(`能力包构造失败(不影响工具本身): ${err instanceof Error ? err.message : String(err)}`);
            }
            try {
              const r = await def.run(args as Record<string, unknown>, env) as { ok?: boolean; msg?: string; message?: string; error?: string } | string | undefined | null;
              if (r && typeof r === 'object') {
                // 2026-10-25 兼容三种写法：{ok,msg} / {ok,message} / 裸对象（如 get 直接返回查询结果）
                //   之前只认 r.msg，导致作者写 {ok:true, message:'已开启'} 也显示成 "已完成: done"，
                //   而 get 分支返回裸对象时 r.ok 是 undefined → 显示成 "失败: done"。
                const rr = r as Record<string, unknown>;
                const okFlag = typeof rr.ok === 'boolean' ? rr.ok : !rr.error;
                const text = rr.msg ?? rr.message ?? rr.error ?? 'done';
                return { ok: okFlag, msg: String(text) };
              }
              return { ok: true, msg: r === undefined || r === null ? 'done' : String(r) };
            } catch (err) {
              return { ok: false, msg: err instanceof Error ? err.message : String(err) };
            }
          },
        });
        // DSH 0.4.0+：条件工具统一进入 AgentToolRegistry 按 Agent 动态 set()，其余直接注册
        let dispose: unknown;
        if (useAgentRegistry && typeof def.enabled === 'function') {
          const reg = ensureAgentToolRegistry(
            ctx,
            agentRegistryCtor!,
            (r) => (ctx.tools as unknown as { include: (x: unknown) => unknown }).include(r),
          );
          dispose = reg.register(tool as never);
          pendingConditional.push({ name: String((tool as { name?: unknown }).name ?? scopedName), def });
        } else {
          dispose = ctx.tools.register(tool as never);
        }
        // 收下 disposer —— 下次(热刷/重装配)靠它做同名替换，不然只能重启宿主
        if (typeof dispose === 'function') myDisposers.set(scopedName, dispose as () => void);
        extItemSigs.set(def.name, itemSig);
        ctx.logger?.info?.(`[channel-tools] 已注册扩展工具: ${scopedName}`);
        diag(`扩展工具注册成功: ${def.name}`);
        extDiag(`注册成功: ${def.name}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/already registered/i.test(msg)) {
          extDiag(`already registered: ${def.name}`);
          continue;
        }
        ctx.logger?.warn?.(`[channel-tools] 扩展工具注册失败 ${def.name}: ${msg}`);
        diag(`扩展工具注册失败: ${def.name} → ${msg}`);
        extDiag(`注册失败: ${def.name} → ${msg}`);
      }
    }
    // ★★ 2026-12-13（DSH 0.3.0-alpha.1）：按 Agent 一次性决定可见集合。
    //   判据与 mount-time 老路**完全一致**（enabled 抛错 ⇒ **不可见**，fail-closed），
    //   只是换成注册表的 set()：0.3 的 AgentToolRegistry 要求先 set(agent, names)，
    //   没 set 过的 Agent 什么都看不见。
    if (useAgentRegistry && pendingConditional.length === 0) {
      // 条件工具全没了（删光/注册失败）：把该 Agent 的旧集合清空，避免旧状态残留。
      const existing = getAgentToolRegistry(ctx);
      if (existing) {
        const gen = beginAgentRegistryMount(ctx, mountAgent);
        if (isLatestAgentRegistryMount(ctx, mountAgent, gen)) {
          try { existing.set(mountAgent, []); extArSetSigStore.delete(mountAgent as object); } catch { /* 清空失败只能放弃 */ }
        }
      }
    }
    if (useAgentRegistry && pendingConditional.length > 0) {
      const includeReg = (r: unknown) =>
        (ctx.tools as unknown as { include: (x: unknown) => unknown }).include(r);
      let reg: AgentToolRegistryLike | undefined;
      let mountGen = 0;
      try {
        reg = ensureAgentToolRegistry(ctx, agentRegistryCtor!, includeReg);
        // ★ 兔子 Major：并发重挂时只认最新一代，避免旧挂载覆盖新结果
        mountGen = beginAgentRegistryMount(ctx, mountAgent);
        const envForAgent = buildEnabledEnv(mountAgent);
        // ★ 2026-12-13（同步快路径）：全同步的 enabled 不产生微任务，避免 0.3 第 1 步工具表为空。
        //   有任何一项返回 thenable 时自动转异步，语义不变（fail-closed 由 sync-first 内部保证）。
        const evaluated = visibleToolNamesSyncFirst(
          pendingConditional,
          (item) => {
            const fn = (item.def as { enabled?: (env: unknown) => unknown }).enabled;
            if (typeof fn !== 'function') return true;
            return fn(envForAgent) as boolean | PromiseLike<boolean>;
          },
          (item, err) => {
            extDiag(`enabled 抛错(按不可见处理): ${item.name} → ${err instanceof Error ? err.message : String(err)}`);
          },
        );
        const names = Array.isArray(evaluated) ? evaluated : await evaluated;
        if (!isLatestAgentRegistryMount(ctx, mountAgent, mountGen)) {
          extDiag(`AgentToolRegistry: 已有更新的挂载接管，本次跳过 set(${names.length} 个)`);
        } else {
          // ★ 复审自查修：把 registry 实例 id 也拼进 set 签名 —— registry 重建后 id 变，
          //   否则 names 相同会幂等跳过 ⇒ 新 registry 里没 set 过该 agent ⇒ 条件工具全不可见。
          const setSig = extRegIdOf(reg) + '|' + names.join(',');
          const prevSetSig = extArSetSigStore.get(mountAgent as object);
          if (prevSetSig !== setSig) {
            reg.set(mountAgent, names);
            extArSetSigStore.set(mountAgent as object, setSig);
            extDiag(`AgentToolRegistry: set ${names.length}/${pendingConditional.length} 可见 (provider=${envForAgent.provider || '-'})`);
          }
        }
      } catch (err) {
        // ★ 2026-12-13（三轮审查）：**不要**在这里「放行全部」。
        //   visibleToolNames 与 buildEnabledEnv 内部已吞掉各自异常，能抛到这里的基本只有
        //   ensureAgentToolRegistry / reg.set 本身；再拿全集重试既大概率同样失败，
        //   一旦成功还会把本该隐藏的高危/收费工具全部放出去 —— 与刚统一的 fail-closed 相反。
        extDiag(`AgentToolRegistry.set 失败(保持不可见): ${err instanceof Error ? err.message : String(err)}`);
        // ★ 兔子 Major：只记日志还不够 —— 0.3 的 AgentToolRegistry 在 set 抛错时会**保留旧映射**，
        //   旧集合里本该隐藏的工具会继续可见。仍是最新一代时显式清空（空数组不触发
        //   "unregistered tool" 校验），严格 fail-closed。晚到的旧挂载不清，避免误清新状态。
        if (reg && isLatestAgentRegistryMount(ctx, mountAgent, mountGen)) {
          extArSetSigStore.delete(mountAgent as object);
          try { reg.set(mountAgent, []); } catch { /* 清空失败只能放弃 */ }
        }
      }
    }
  // ★ 2026-10-24（主人实测驱动）：回收「本轮没扫到」的旧工具。
  //   原实现只在 for(def of defs) 里按名字替换 —— 停用/删除的扩展**不在 defs 里**，
  //   于是它上次注册的 disposer 永远躺在 myDisposers 里不被调用 ⇒ 工具残留在 AI 侧，
  //   表现就是"能热启动、不能热关闭"。这里循环结束后统一比对，多余的统统 dispose。
  try {
    const current = new Set(defs.map((d) => d.name));
    for (const [name, dispose] of [...myDisposers]) {
      if (current.has(name)) continue;
      try { dispose(); } catch { /* 旧句柄已失效 */ }
      myDisposers.delete(name);
      extItemSigs?.delete(name);
      extDiag('回收停用/删除的扩展工具: ' + name);
    }
  } catch { /* 清理失败不影响主流程 */ }
  } catch (err) {
    ctx.logger?.warn?.(`[channel-tools] 扩展工具加载异常(已忽略): ${err instanceof Error ? err.message : String(err)}`);
    extDiag(`加载异常: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * host 面板用(2026-09-13 主人要的「让ai写」按钮):
 * **照抄定时任务的做法** —— 伪造一条消息直接调 handleInbound 唤醒该群/私聊的 AI 回合
 * (见 features/scheduler.ts fireTask: 与 SDK 消息同形, messageId 空 → 出站自动走主动推送;
 *  senderName 用中性名、不打假 (@you), 防污染主人交互记忆)。
 *
 * 为什么不复用高层轮子: wakeSessionAgent 要先配"群组管理器会话"; injectSynthetic 是塞聚合窗口(要等人停口);
 *  而面板按钮要的是**立刻触发** —— 与"定时任务到点必须触发回合"同理, 直调 handleInbound 最贴合。
 *
 * host 半边(settings-host.js) 通过 import('@zaofan/dsh-qqbot/channel-tools') 调用(manager 只在插件侧)。
 */
export async function askAiToWriteSamples(
  ns: string,
  scope: 'group' | 'c2c',
  peerId: string,
): Promise<{ ok: boolean; msg: string }> {
  const root = (() => {
    try {
      const managers = managersOf();
      const nsOf = (m: unknown): string => String((m as { settingsNs?: string })?.settingsNs ?? '');
      const mgr = managers.find((m) => nsOf(m) === ns) ?? managers[0];
      return String((mgr as unknown as { dataRoot?: string })?.dataRoot ?? '');
    } catch { return ''; }
  })();
  const prompt = [
    '【样例库维护】主人点了面板上的「让ai写(有聊天记录最好)」, 请你来维护本地小模型的"开口标准"样例库。',
    `· 样例库(你要写的): ${root}/.qqbot/value-samples.jsonl —— 一行一条 {"m":"群消息文本","y":1} / y=0; 1=你会想接话, 0=你不会理`,
    `· 评分记录(你来读): ${root}/.qqbot/value-scores.jsonl —— 一行一行 JSON, 字段: text=消息原文, score=本地小模型给的分, worth=是否判值得接, min=本会话门槛, gate=当时生效的模式(block=低分不唤醒/log=只记录不拦), conf=置信度(越接近1越有把握), mention=是否被@, top=最近邻样例, agg=聚合条数`,
    '做法: ①读评分记录最近 100~200 条(用文件工具) ②挑出标注可疑的 —— 尤其 conf<0.5(地图上没这类样本)、mention=true 却 worth=false(被点名却没打算回)、内容与分数明显不符的',
    '③对照真人群聊语境, 提炼 20~40 条新样例 ④用文件工具把它们**追加**写入样例库(不要覆盖整库) ⑤回报加了几条、都补了哪类。',
    '样例写法(一行一条 JSON): {"m":"消息文本","y":1或0} —— y=1 她会想接话(提问/求助/@她/她接得住的梗) / y=0 她不会理(群友互聊/短应答/表情)。',
  ].join('\n');
  return askAiToWriteFakeMsg(ns, scope, peerId, '样例库维护', prompt);
}

/**
 * 「伪造一条用户消息 → 直调 handleInbound 唤醒该会话 AI」的共用实现(2026-10-05 抽出来)。
 *
 * 原实现只服务"让ai写样例库"; botplay 自定义事件也要同一条路(面板「🤖 让 AI 写」),
 * 于是把可复用的骨架抽到这里, 只有 senderName/正文不同 —— 两处行为完全一致, 少一套要维护的语义。
 *
 * 细节(继承自 2026-09-13 的样例库版本, 不要改):
 *   · messageId 留空 → 出站自动走**主动推送**(不受 5 条被动回复限制);
 *   · senderName 用中性名、正文不打假 (@you) → 防污染主人交互记忆;
 *   · 与定时任务 fireTask 同姿势(伪造消息唤醒回合), 而不是塞聚合窗口(那个要等人停口)。
 */
export async function askAiToWriteFakeMsg(
  ns: string,
  scope: 'group' | 'c2c',
  peerId: string,
  senderName: string,
  prompt: string,
): Promise<{ ok: boolean; msg: string }> {
  try {
    const managers = managersOf();
    if (managers.length === 0) return { ok: false, msg: '还没有活跃的机器人实例' };
    const nsOf = (m: unknown): string => String((m as { settingsNs?: string })?.settingsNs ?? '');
    const mgr = managers.find((m) => nsOf(m) === ns) ?? managers[0];
    if (!mgr) return { ok: false, msg: '找不到该机器人实例' };
    if (!peerId) return { ok: false, msg: '请先在面板上方选一个群/私聊目标' };
    const cfg = (mgr as unknown as { config?: unknown }).config;
    if (!cfg) return { ok: false, msg: '该实例配置未就绪' };
    const now = new Date();
    const pad = (n: number): string => String(n).padStart(2, '0');
    const ts = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const fakeMsg = {
      kind: scope,
      senderId: scope === 'c2c' ? peerId : 'master',
      senderName: String(senderName || '面板任务'),
      content: `[面板任务 ${ts}] ${prompt}`,
      messageId: '',
      timestamp: now.toISOString(),
      groupOpenid: scope === 'group' ? peerId : undefined,
      msgType: 0,
      attachments: undefined,
    };
    const noop = (): void => {};
    const logger = { info: noop, warn: noop, debug: noop, error: noop } as unknown as Parameters<typeof handleInbound>[3];
    // ★ 2026-11-01（issue #37 同源问题）：面板按钮 / "让 AI 写" 这类**人为触发**的伪造入站，
    //   以前也传 `undefined` ⇒ 同样会被价值评分拦（且伪造消息不带 @ ⇒ mentioned 也为 false）。
    //   语义上和定时任务一样：值不值得回在"点按钮那一刻"就定了，不该由评分二次裁决。
    await handleInbound(fakeMsg, mgr, cfg as Parameters<typeof handleInbound>[2], logger, {
      qqInboundForceWake: true,
      qqInboundForceWakeReason: 'panel-task',
    });
    return { ok: true, msg: `已伪造一条消息唤醒 ${scope === 'group' ? '群' : '私聊'} …${peerId.slice(-6)} 的 AI 回合, 稍等她回复 ✧` };
  } catch (e) {
    return { ok: false, msg: `异常: ${e instanceof Error ? e.message : String(e)}` };
  }
}

// ── botplay 自定义事件: 面板出口(2026-10-05) ────────────────────────────────
// host 半边(settings-host.js)只能 `import('@zaofan/dsh-qqbot/channel-tools')`, 拿不到 manager/controller;
// 所以自定义事件相关的三件事(模块状态 / 热重载 / 让AI写)都在这里做转发, 与 askAiToWriteSamples
// 「桥只负责递话、实现留在插件侧」同一姿势。

/**
 * 面板用: 某实例的自定义事件模块状态(路径/是否存在/mtime/hooks/加载错误)。
 * 未注册实例返回 [] (面板显示"未就绪", 不报错)。
 */
export function botplayExtStatus(ns: string) {
  return botplayExtStatusOf(ns);
}

/** 面板「🔄 重载模块」用: 热重载指定模块(空=全部); 不重启宿主 */
export function reloadBotplayExt(ns: string, file?: string): { ok: boolean; msg: string } {
  return reloadBotplayExtOf(ns, file);
}

/**
 * 「让 AI 写」自定义事件: 把拼好的提示词当作**用户消息**唤醒该群/私聊的 AI 回合。
 *
 * 为什么不能用函数参数把提示词传进来: host 半边是**另一份模块实例**(它 import 的是 dist 里的同一份
 * 文件, 但跨模块传函数/大对象容易撞上"参数必须是纯数据"的边界, 也难排查)。
 * 于是照抄 settings-host 里"写样例库"的既有做法 —— 用 setXxxPrompt 先递数据, 再调无参入口。
 *
 * ⚠️ 提示词由 host 现拼(需求原文 + 接口文档索引摘录 + 契约 + 环境信息), 这里只负责"送进去"。
 */
let botplayWritePrompt = '';
export function setBotplayWritePrompt(text: string): void {
  botplayWritePrompt = String(text ?? '');
}

/**
 * 「让 AI 写」自定义事件: 把拼好的提示词当作**用户消息**唤醒该群/私聊的 AI 回合。
 *
 * 提示词由 host 现拼(需求原文 + 官方文档链接 + 自定义事件契约 + 环境信息 + 要求), 这里只负责"送进去"。
 * 参考资料给的是**官方文档链接**(不随包塞本地镜像) —— 理由见 settings-host.js 的 apiV2DocLinks 注释。
 */
export async function askAiToWriteBotplayEvent(ns: string, scope: 'group' | 'c2c', peerId: string): Promise<{ ok: boolean; msg: string }> {
  const prompt = botplayWritePrompt;
  if (!prompt.trim()) return { ok: false, msg: '内部错误: 写作请求内容为空(请重试)' };
  // 借用既有的"伪造一条用户消息唤醒 AI"链路(与「让ai写样例库」完全同一条路, 不新开渠道)
  return askAiToWriteFakeMsg(ns, scope, peerId, 'botplay自定义事件', prompt);
}

/**
 * Dock 单会话设置「🤖 让 AI 帮配指令面板」桥接出口：
 *  1. 严格精确匹配目标运行实例（绝不回退 managers[0] 串打其他账号）；
 *  2. 前置检查 outboundMode === 'nothink'，避免未唤醒却误报成功；
 *  3. 按需向当前会话注册 `qq_panel_manage` 工具并授予一次性 Dock 回合信任；
 *  4. 拼装一次性指令面板指南（区分查询失败与真实空列表）并复用同一经过验证的 mgr 唤醒 AI。
 */
export async function askAiToConfigurePanels(
  ns: string,
  scope: 'group' | 'c2c',
  peerId: string,
  requirement?: string,
): Promise<{ ok: boolean; msg: string; toolEnabled?: boolean }> {
  try {
    const reqNs = String(ns ?? '').trim();
    const pid = String(peerId ?? '').trim();
    if (!pid) return { ok: false, msg: '请先在面板上方选一个群/私聊目标' };

    const managers = managersOf();
    if (managers.length === 0) return { ok: false, msg: '还没有活跃的机器人实例' };
    const nsOf = (m: unknown): string => String((m as { settingsNs?: string })?.settingsNs ?? '').trim();
    // 严格按 settingsNs 精确匹配运行实例，绝不将 AppID 混作命名空间，避免数字命名空间撞车
    const mgr = reqNs
      ? managers.find((m) => nsOf(m) === reqNs)
      : (managers.length === 1 ? managers[0] : undefined);
    if (!mgr) {
      return {
        ok: false,
        msg: `找不到运行中的机器人实例「${reqNs || '(未指定)'}」（可能已停用或未连接），已拒绝由其他账号代办`,
      };
    }

    const cfg = (mgr as unknown as { config?: { outboundMode?: string; groupAdmin?: { owners?: string[] } } }).config;
    if (!cfg) return { ok: false, msg: '该实例配置未就绪' };
    if (cfg.outboundMode === 'nothink') {
      return {
        ok: false,
        msg: '当前账号处于 nothink（不思考）模式，未启用工具也未唤醒 AI；请先切换出站模式后重试',
      };
    }

    const realNs = nsOf(mgr) || reqNs || 'im-qqbot';
    const mgrAny = mgr as unknown as {
      hasPanelToolForPeer?: (sc: 'group' | 'c2c', p: string) => boolean;
      getPanelToolLeaseGen?: (sc: 'group' | 'c2c', p: string) => number;
      enablePanelToolForPeer?: (sc: 'group' | 'c2c', p: string) => boolean;
      revokePanelToolForPeer?: (sc: 'group' | 'c2c', p: string, expectedGen?: number) => void;
      mediaApi?: {
        listPanels: (s: 'group' | 'c2c', o?: { limit?: number }) => Promise<{ ok: boolean; data?: { records?: PanelRecord[]; is_end?: boolean }; err?: { human?: string } }>;
        getPanel: (id: string) => Promise<{ ok: boolean; data?: PanelRecord }>;
      };
      groupAdmin?: {
        listPanels: (s: 'group' | 'c2c', o?: { limit?: number }) => Promise<{ ok: boolean; data?: { records?: PanelRecord[]; is_end?: boolean }; err?: { human?: string } }>;
        getPanel: (id: string) => Promise<{ ok: boolean; data?: PanelRecord }>;
      };
    };

    let existingPanels: PanelRecord[] | undefined;
    let panelsFetchNote: string | undefined;
    const api = mgrAny.mediaApi ?? mgrAny.groupAdmin;
    if (api) {
      try {
        const [gRes, cRes] = await Promise.all([
          api.listPanels('group', { limit: 50 }),
          api.listPanels('c2c', { limit: 50 }),
        ]);
        const list: PanelRecord[] = [];
        const fails: string[] = [];
        const gValid = isValidPanelListResult(gRes);
        const cValid = isValidPanelListResult(cRes);
        if (gValid) {
          if (Array.isArray(gRes.data?.records)) list.push(...gRes.data.records);
        } else {
          fails.push(`群聊面板查询失败(${gRes.ok ? '返回缺少 records 数组' : (gRes.err?.human ?? '未知')})`);
        }
        if (cValid) {
          if (Array.isArray(cRes.data?.records)) list.push(...cRes.data.records);
        } else {
          fails.push(`私聊面板查询失败(${cRes.ok ? '返回缺少 records 数组' : (cRes.err?.human ?? '未知')})`);
        }
        if (!gValid && !cValid) {
          existingPanels = undefined;
          panelsFetchNote = `现有面板拉取失败（${fails.join('；')}），当前配置未知，请先调用 qq_panel_manage(action="list_panels") 核实，切勿假设当前无面板。`;
        } else {
          const toDetail = list.filter((p) => p.scope === scope && p.target_type === 'specific').slice(0, 10);
          let detailFails = 0;
          await Promise.all(toDetail.map(async (p) => {
            const det = await api.getPanel(p.panel_id);
            if (det.ok && det.data) {
              p.group_openids = det.data.group_openids;
              p.user_openids = det.data.user_openids;
            } else {
              detailFails += 1;
            }
          }));
          existingPanels = list;
          const notes = [...fails];
          if (detailFails > 0) notes.push(`${detailFails} 个 specific 面板的绑定详情未拉取到`);
          if (notes.length > 0) panelsFetchNote = `快照不完整（${notes.join('；')}），修改前请用 qq_panel_manage 核实。`;
        }
      } catch (err) {
        existingPanels = undefined;
        panelsFetchNote = `拉取现有面板异常（${err instanceof Error ? err.message : String(err)}），现有配置未知，请先调用 qq_panel_manage(action="list_panels") 核实。`;
      }
    }

    // 确认运行实例仍在线后再登记按会话工具，并把单回合面板授权严格绑定到本次实际派发的回合
    if (!managersOf().includes(mgr)) {
      return { ok: false, msg: `实例「${realNs}」在准备期间已下线，已中止唤醒` };
    }
    const hadToolBefore = mgrAny.hasPanelToolForPeer?.(scope, pid) === true;
    const toolEnabled = mgrAny.enablePanelToolForPeer?.(scope, pid) === true;
    const leaseGen = mgrAny.getPanelToolLeaseGen?.(scope, pid);

    const guide = buildPanelGuidePrompt({
      ns: realNs,
      scope,
      peerId: pid,
      commands: getCommandCatalog(realNs),
      existingPanels,
      panelsFetchNote,
      requirement: String(requirement ?? '').trim(),
    });

    const owners = Array.isArray(cfg.groupAdmin?.owners)
      ? cfg.groupAdmin!.owners!.map((x) => String(x ?? '').trim()).filter(Boolean)
      : [];
    const now = new Date();
    const pad = (n: number): string => String(n).padStart(2, '0');
    const ts = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
    // 私聊 senderId 必须固定为所选对象的 pid（peerOfMessage 靠 senderId 定位私聊目标），绝不能用 owners[0] 替代！
    const fakeMsg = {
      kind: scope,
      senderId: scope === 'c2c' ? pid : (owners[0] || 'master'),
      senderName: '指令面板配置',
      content: `[面板任务 ${ts}] ${guide}`,
      messageId: '',
      timestamp: now.toISOString(),
      groupOpenid: scope === 'group' ? pid : undefined,
      msgType: 0,
      attachments: undefined,
    };
    const noop = (): void => {};
    const logger = { info: noop, warn: noop, debug: noop, error: noop } as unknown as Parameters<typeof handleInbound>[3];
    const inboundResult: { dispatched: boolean; reason?: string } = { dispatched: false };
    try {
      await handleInbound(fakeMsg, mgr, cfg as Parameters<typeof handleInbound>[2], logger, {
        qqInboundForceWake: true,
        qqInboundForceWakeReason: 'panel-task',
        qqInboundPanelAuthorized: true,
        qqInboundResult: inboundResult,
      });
    } catch (err) {
      if (!hadToolBefore) mgrAny.revokePanelToolForPeer?.(scope, pid, leaseGen);
      throw err;
    }
    if (!inboundResult.dispatched) {
      if (!hadToolBefore) mgrAny.revokePanelToolForPeer?.(scope, pid, leaseGen);
      const reasonMsg = (inboundResult.reason === 'busy-non-owner' || inboundResult.reason === 'busy')
        ? '当前会话正忙，请等本轮结束后再点「让 AI 帮配」'
        : `未能派发到目标会话（${inboundResult.reason || '会话未就绪'}），已取消本次面板授权`;
      return { ok: false, toolEnabled: false, msg: reasonMsg };
    }
    return {
      ok: true,
      toolEnabled,
      msg: `已为实例「${realNs}」的${scope === 'group' ? '群' : '私聊'} …${pid.slice(-6)} ${toolEnabled ? '启用 qq_panel_manage 工具' : '登记工具（将在建会话时挂载）'}并唤醒 AI 回合 ✧`,
    };
  } catch (e) {
    return { ok: false, msg: `唤醒异常（若此前已登记工具，下次该会话由主人触发仍可用）: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** 每个 agentCtx 已注册的上下文工具 disposer（WeakMap：多会话互不影响） */
/** 三个上下文工具定义（在 apply() 里赋值 —— 那里才拿得到 defineTool 的产物） */
var contextMemoTool = defineTool({
name: 'context_memo',
description:
  '查看/追加/修改/删除/清空「你自己的备忘」。备忘存在独立文件里，压缩或丢弃历史时**永远不会被丢**；'
  + '用来长期留着跨话题需要记住的事（对方偏好、未完成的事、之前聊过什么）。',
parameters: {
  action: {
    type: 'string',
    required: true,
    enum: ['list', 'append', 'edit', 'delete', 'clear'],
    description: 'list=查看全部 / append=追加一条 / edit=改某条 / delete=删某条 / clear=全清',
  },
  text: { type: 'string', description: 'append/edit 时的内容（要留下的要点）' },
  id: { type: 'string', description: 'edit/delete 时的条目 id（先 list 拿到）' },
},
output: {
  schema: {
    type: 'object',
    additionalProperties: true,
    properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
  },
  render: (_a: unknown, v: { msg?: string }) => [{ type: 'text' as const, text: String(v?.msg ?? '') }],
},
async execute(args, exec) {
  const r = await resolveCtxMemoEnv(exec as never);
  if (!r) return { ok: false, msg: '未找到当前会话，无法读写备忘' };
  const a = (args ?? {}) as { action?: string; text?: string; id?: string };
  const action = String(a.action || 'list');
  try {
    if (action === 'list') {
      const items = listContextMemo(r.dataRoot, r.sessionKey);
      return {
        ok: true,
        msg: items.length ? items.map((x) => '[' + x.id + '] ' + x.text).join('\n') : '(备忘是空的)',
      };
    }
    if (action === 'append') {
      const it = appendContextMemo(r.dataRoot, r.sessionKey, String(a.text || ''));
      return it ? { ok: true, msg: '已追加备忘 [' + it.id + ']' } : { ok: false, msg: 'text 不能为空' };
    }
    if (action === 'edit') {
      const ok = editContextMemo(r.dataRoot, r.sessionKey, String(a.id || ''), String(a.text || ''));
      return { ok, msg: ok ? '已修改 [' + String(a.id) + ']' : '没找到该 id，或 text 为空' };
    }
    if (action === 'delete') {
      const ok = deleteContextMemo(r.dataRoot, r.sessionKey, String(a.id || ''));
      return { ok, msg: ok ? '已删除 [' + String(a.id) + ']' : '没找到该 id' };
    }
    if (action === 'clear') {
      const cnt = clearContextMemo(r.dataRoot, r.sessionKey);
      return { ok: true, msg: '已清空 ' + cnt + ' 条' };
    }
    return { ok: false, msg: '未知 action' };
  } catch (e) {
    return { ok: false, msg: String((e as Error)?.message ?? e) };
  }
},
});

var contextCompactTool = defineTool({
  name: 'context_compact',
  description:
    '压缩本会话的上下文：把旧历史压掉、只留最近几条，真正释放 token。'
    + '本工具只**登记**，会在下一个回合开始时执行（回合内无法直接压）。'
    + 'note 参数用来写「压缩后仍然需要记住的要点」——它存进你的备忘，压缩碰不到，适合一两句话。'
    + 'summary 参数是**详细的上下文摘要**，与 note 分工不同：note 走长期备忘、只适合短要点；'
    + 'summary 可以把即将被压掉的历史**完整写下来**（聊了什么、定了什么结论、做到哪、还差什么、'
    + '对方说过哪些原话），长度不限（上限 8000 字），下一回合会**尝试**执行裁剪；**裁剪成功的那一回合**当即注入给首个请求（可压内容不足时请求保留、下回合再试）。未确认落库前会自动重试，直到确认进入上下文，'
    + '之后不再保留。两者可以同时写——note 留长期、summary 补细节。',
  parameters: {
    note: { type: 'string', description: '要点：压缩后仍需要记住的信息（会存进备忘，建议一两句话）' },
    summary: {
      type: 'string',
      description:
        '详细摘要：把即将被压掉的上下文完整总结下来，可写很长（建议 500~3000 字，上限 8000）。'
        + '下一回合会尝试执行裁剪；仅在**裁剪成功的那一回合**注入给首个请求（可压内容不足则请求保留、下回合再试）。未确认落库前自动重试，确认进入上下文后不再重复。'
        + '建议写：① 在做什么任务、进行到哪；② 已确认的结论/决定（含理由）；'
        + '③ 对方的关键原话与偏好；④ 还没做完的事、下一步；⑤ 任何"忘了就会重犯"的坑。',
    },
    keep: { type: 'number', description: '保留最近几条消息（默认 3；0 = 全清）' },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
    },
    render: (_a: unknown, v: { msg?: string }) => [{ type: 'text' as const, text: String(v?.msg ?? '') }],
  },
  async execute(args, exec) {
    const r = await resolveCtxMemoEnv(exec as never);
    if (!r) return { ok: false, msg: '未找到当前会话' };
    const a = (args ?? {}) as { note?: string; keep?: number; summary?: string };
    // ★ 2026-12-08（CodeRabbit Minor）：note 挪到**摘要 + 压缩登记都成功之后**再存 ——
    //   否则摘要写失败 → 工具让模型重试 → 同一句话又被追加一条备忘（ID 不同、正文相同），
    //   白占备忘条数上限。
    const noteText = String(a.note ?? '').trim();
    // ★ 2026-12-08（主人要求）：详细摘要只随 pending 走 —— **不进长期备忘**，
    //   因为备忘每条都常驻注入、写长了会把每轮上下文撑大；摘要是一次性的。
    //   上限 8000 字（比 note 的 500 大得多，主人要求"允许写得很详细"）。
    const summary = String(a.summary ?? '').trim().slice(0, 8000);
    const sid = execSessionId(exec) || undefined;
    const now = Date.now();
    // ★ Batch 2.8② / M1 / M5 / CodeRabbit r4838290101：
    //   pending 与本次 summary 作为单一原子提交单元写入 `<key>.json`：
    //   - 写入失败 → 原先已登记的 pending 与摘要原样保留（不覆写、不删除、不写 note）；
    //   - 写入成功 → 原子替换旧请求（无 summary 时显式置 summary: null），随后再顺手清理旧版遗留的独立 `.summary.txt`。
    const okPend = writeContextPending(r.dataRoot, r.sessionKey, {
      mode: 'compact',
      keep: normalizeKeep(a.keep, 3),
      at: now,
      sessionId: sid,
      summary: summary
        ? { id: randomUUID().slice(0, 8), sessionId: sid ?? '', text: summary, at: now }
        : null,
    });
    if (!okPend) {
      return {
        ok: false,
        msg: summary
          ? '摘要与压缩登记写入失败（磁盘/权限问题），**本次没有覆盖原有待执行请求** —— 否则下回合可能压掉历史却拿不出摘要。'
            + '请重试一次；仍然失败就改用 note 把最关键的一两句写进备忘。'
          : '压缩登记写入失败（磁盘/权限问题），本次未登记压缩，请重试。',
      };
    }
    clearUnpromotedSummary(r.dataRoot, r.sessionKey, sid);
    if (noteText) appendContextMemo(r.dataRoot, r.sessionKey, noteText);
    return { ok: true, msg: '已登记压缩：下一个回合开始时执行'
      + (noteText ? '（要点已存进你的备忘）' : '（本次没写要点；若压缩后有需要记住的，请带上 note）')
      + (summary ? '；详细摘要 ' + summary.length + ' 字，压缩完成时立刻注入一次' : '') };
  },
});

var contextDropTool = defineTool({
  name: 'context_drop',
  description:
    '丢弃本会话的历史上下文（只留下你自己写的备忘）。话题彻底结束、不再需要原文时用它。'
    + '本工具只**登记**，会在下一个回合开始时执行（回合内无法直接压）。'
    + '调用前请用 note 参数写下要点——它存进你的备忘，丢弃碰不到。',
  parameters: {
    note: { type: 'string', description: '要点：丢弃后仍需要记住的信息（会存进备忘）' },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
    },
    render: (_a: unknown, v: { msg?: string }) => [{ type: 'text' as const, text: String(v?.msg ?? '') }],
  },
  async execute(args, exec) {
    const r = await resolveCtxMemoEnv(exec as never);
    if (!r) return { ok: false, msg: '未找到当前会话' };
    const a = (args ?? {}) as { note?: string };
    const sid = execSessionId(exec) || undefined;
    // ★ M5 / CodeRabbit r4838290101：先原子写入 drop 登记（含 summary: null）；
    //   只有写入成功后才清理旧版独立未提升摘要，失败时保留此前待执行请求及其摘要。
    const okPend = writeContextPending(r.dataRoot, r.sessionKey, { mode: 'drop', keep: 0, at: Date.now(), sessionId: sid, summary: null });
    if (!okPend) {
      return { ok: false, msg: '丢弃登记写入失败（磁盘/权限问题），原有待执行请求保持不变，请重试。' };
    }
    clearUnpromotedSummary(r.dataRoot, r.sessionKey, sid);
    if (a.note) appendContextMemo(r.dataRoot, r.sessionKey, String(a.note));
    return { ok: true, msg: '已登记丢弃：下一个回合开始时执行'
      + (a.note ? '（要点已存进你的备忘）' : '（本次没写要点；丢弃后这些历史就找不回来了，建议带 note）') };
  },
});

/**
 * QQ 群管理工具 —— 用主人自己的 QQ 号管理「我创建 / 我管理」的群。
 * 纯 HTTP（qun.qq.com 的 qun_mgr 接口），**不需要浏览器**，新用户装完插件自己扫码就能用。
 * 不受「无上下文」开关影响，永远挂在会话上。
 *
 * ★ 2026-11-17 主人要求：**这个工具要保留，并强调它的特殊性**。
 *   它是**唯一能看到 QQ 号（uin）** 的群管理入口 —— 官方 API 只给 openid，
 *   而"某个人到底是哪个 QQ"这种需求只有这条老网页版通道能满足。
 *   所以 `group_kick`（官方 API）和它**并存**，各管一边，不要互相替代。
 */
// ══════════════════════════════════════════════════════════════════════════
// 工具可见性（2026-11-26，issue #94）
// ══════════════════════════════════════════════════════════════════════════
//
// 语义与扩展工具的 `enabled(env)` 完全一致（见 extension-store.ts:211-221）：
//   **注册前判定，false ⇒ 不注册**，AI 完全看不见，其 schema 也不再占 context。
//   不配置 = 永远可见 ⇒ 存量用户行为逐字不变。
//
// 两层结构：类开关给默认值，单项 overrides 给它做例外。

/**
 * 已注册内置工具的 disposer，用于「改配置后真的能撤销」（原来 register 的返回值被直接丢弃）。
 *
 * ⚠️ 2026-11-26（审核 P0-4）：必须**按 agentCtx 分桶**。
 *   `ctx.tools.register()` 是 per-agent 各注册一份，若只用工具名做 key（模块级 Map），
 *   会话 B 的 apply 会把会话 A 的句柄覆盖掉 ⇒ A 的那份永远撤不掉，还会出现
 *   「撤掉的是别的会话的工具」。
 *   用 WeakMap 查（不阻止 ctx 回收）+ Map 登记桶（需要枚举时用）。
 */
/** 上一次的隐藏集合签名（用于抑制重复 info 日志，见 P1-3） */
let lastVisibilitySig = '';

/**
 * 内置工具挂载缓存（Batch 3.4）—— 消除"每条消息 3× 全量 register"。
 *
 * 存哪：**必须 globalThis**（不止是模块变量）。
 *   `hotReloadChannelTools` 用 `?hot=<mtime>` 动态 import 本模块 ⇒ 热刷后存在**两份模块实例**；
 *   模块级变量各记各的 gen，`reloadAllChannelTools()` 改的那份静态 import 读不到 ⇒ 缓存失效失灵。
 *   这与铁律 8 同款（disposer 也必须是 globalThis + WeakMap）。
 *
 * 失效条件（任一变化必须重挂）：
 *   · `gen` 变了（`tools_reload` / 示例覆盖 / 显式刷新）
 *   · 可见性配置变了（`config.visibility.tools` 的 JSON）
 *   · 当前可见工具名集合变了
 *
 * ⚠️ 绝不"只拆不装"或"装完就忘"：只有「签名一致 **且** 桶里确实还有 disposer」才跳过 ——
 *   后者是铁律 8 的防呆（曾出现"缓存记着注册过、实际早被宿主清空 ⇒ 该会话永久挂不上"）。
 */
interface BuiltinMountState {
  sig: string;
}

const MOUNT_SIG_SYMBOL = Symbol.for('qqbot.builtinMount.sig');

function builtinMountStateOf(): WeakMap<object, BuiltinMountState> {
  const g = globalThis as unknown as Record<symbol, WeakMap<object, BuiltinMountState> | undefined>;
  let w = g[MOUNT_SIG_SYMBOL];
  if (!w) {
    w = new WeakMap<object, BuiltinMountState>();
    g[MOUNT_SIG_SYMBOL] = w;
  }
  return w;
}

/**
 * 每个 agentCtx 的内置工具 disposer 桶。
 *
 * ★★ 评审 Major：必须挂 **globalThis**（不是模块级 WeakMap）——
 *   `hotReloadChannelTools` 用 `?hot=<mtime>` 会加载出**第二份模块实例**，
 *   模块级 WeakMap 在新实例里是空的 ⇒ ① `myDisposers.size > 0` 永远为假，
 *   热刷后每条消息都重跑全量 register；② 旧实例里的 disposer 新实例拿不到，
 *   后续隐藏工具时关不掉。用 `Symbol.for` 跨实例共享同一份。
 */
const DISPOSER_SYMBOL = Symbol.for('qqbot.builtinMount.disposers');

function disposerBucketOf(ctx: unknown): Map<string, () => void> {
  const g = globalThis as unknown as Record<symbol, WeakMap<object, Map<string, () => void>> | undefined>;
  let store = g[DISPOSER_SYMBOL];
  if (!store) {
    store = new WeakMap<object, Map<string, () => void>>();
    g[DISPOSER_SYMBOL] = store;
  }
  const key = ctx as object;
  let m = store.get(key);
  if (!m) {
    m = new Map();
    store.set(key, m);
  }
  return m;
}

/**
 * 这个工具在**当前配置**下是否可见。
 *
 * 判定顺序：单项覆盖 → 类开关 → 默认可见。
 * `overrides` 优先是刻意的：用户先按类关掉 10 个群工具，再单独把 group_kick 勾回来，是可预期的。
 */
export function toolVisible(name: string, scope: ToolScope, config: ImQQBotConfig | undefined): boolean {
  // 官方 IM 专属按需媒体下载工具：自研 QQ 通道严格不可见，零 token 占用
  if (name === 'download_im_media' && (config as { transport?: string } | undefined)?.transport !== 'official-im') {
    return false;
  }
  const vis = config?.visibility?.tools;
  const ov = vis?.overrides;
  if (ov && typeof ov[name] === 'boolean') return ov[name];
  // ★ 2026-12-05（外部审查 P2）：`text_break` 已改名 `text_wait` —— 老用户在面板里
  //   单独关过 `text_break` 的（落盘 `overrides.text_break=false`），升级后会因为
  //   查不到 `text_wait` 而回落到 classes 默认 true ⇒ **工具静默复活**。
  //   这里按旧名回落一次；前端 `visOf()` 必须同步（双源）。
  if (name === 'text_wait' && ov && typeof ov.text_break === 'boolean') return ov.text_break;
  const cls = vis?.classes;
  if (cls && typeof cls[scope] === 'boolean') return cls[scope];
  return true;   // 未配置 ⇒ 可见（与旧版行为一致）
}

/**
 * dock 标签的可见性。语义基准：**client 的 dockOn() 必须与此逐行一致**
 * （overrides → classes → true，且都用 `typeof === 'boolean'` 严格判）。
 * client 是手写 bundle（不 import dist），两者是**双源同步**关系 ——
 * 改这里记得同步改 `client/qqbot-settings.js` 的 visOf()。
 */
export function dockTabVisible(key: string, cap: DockTabCap, config: ImQQBotConfig | undefined): boolean {
  const vis = config?.visibility?.dock;
  const ov = vis?.overrides;
  if (ov && typeof ov[key] === 'boolean') return ov[key];
  const cls = vis?.classes;
  if (cls && typeof cls[cap] === 'boolean') return cls[cap];
  return true;
}

var qunAdminTool = defineTool({
  name: 'qq_group_admin',
  description:
    '【老网页版通道 · 唯一能看 QQ 号】用主人自己的 QQ 号管理群（我创建/我管理的群）：登录、看群列表、查群成员、踢人。'
    + '\n\n'
    + '⚠️ **和 `group_kick`（官方 API）的区别，选之前先想清楚**：\n'
    + '· 本工具走 qun.qq.com 的老 cgi 接口 → **能看到成员的 QQ 号（uin）、群名片、加群时间**；'
    + '但要**用主人自己的 QQ 身份**操作（扫码一次，之后长期免扫）。\n'
    + '· `group_kick` 走官方 bot 接口 → **不需要扫码**、用机器人自己的凭据；'
    + '但**只认 openid**，而官方「拉群成员列表」还在内邀中 ⇒ 它拿不到名单，也看不到 QQ 号。\n'
    + '· 所以：**主人要"踢掉 QQ 号 123456"这种话，只能走本工具**；'
    + '手里已经有 openid、想免扫码批量踢，走 `group_kick`。\n\n'
    + '登录用 action=login —— 会自动开一个隐藏的浏览器去「点头像授权」，有 QQ 登录态时**免扫码直接登**；'
    + '若这台机器上还没有 QQ 登录态，它会出一张二维码，你立刻用 send_media 发给主人扫，再调 action=status 等结果（一次最多等 20 秒，没等到再调）。'
    + '⚠️ 踢人前必须先跟主人确认「哪个群、哪个人」，确认无误后才带 confirmed=true 调用；绝不自己决定踢谁。',
  parameters: {
    action: {
      type: 'string',
      required: true,
      enum: ['status', 'login', 'groups', 'members', 'kick'],
      description: 'status=登录状态/继续等扫码 / login=出二维码 / groups=群列表 / members=查成员 / kick=踢人',
    },
    group: { type: 'string', description: '群号或群名（members/kick 必填；群名支持模糊匹配）' },
    keyword: { type: 'string', description: 'members 用：uin（精确查）或昵称片段' },
    uins: { type: 'string', description: 'kick 用：要踢的 uin，多个用逗号分隔' },
    confirmed: { type: 'boolean', description: 'kick 用：主人已明确同意踢这些人时才传 true' },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean', required: true },
        msg: { type: 'string', required: true },
      },
    },
    render: (_a: unknown, v: { msg?: string }) => [{ type: 'text' as const, text: String(v?.msg ?? '') }],
  },
  async execute(args, exec) {
    // 群管理只认数据目录（不要 sessionKey —— pre-step 里它经常是空的）
    const dataRoot = await resolveCtxDataRoot(exec as never);
    if (!dataRoot) return { ok: false, msg: '没找到会话的数据目录，无法读写 QQ 登录凭据' };
    const a = (args ?? {}) as { action?: string; group?: string; keyword?: string; uins?: string; confirmed?: boolean };
    const action = String(a.action || 'status');
    try {
      // ── 登录状态 / 继续等扫码 ──
      if (action === 'status') {
        // ① 浏览器会话还在等（免扫码那条路）→ 先问它
        if (qunLoginSessionAlive(dataRoot)) {
          const w = await qunBrowserLoginWait(dataRoot, 20000);
          if (w.cookie) {
            saveQunCookie(dataRoot, { ...w.cookie, at: Date.now() });
            return { ok: true, msg: `登录成功（浏览器头像授权），uin=${w.cookie.uin}。可以直接 groups / members / kick 了。` };
          }
          return { ok: w.ok, msg: w.msg };
        }
        const c = loadQunCookie(dataRoot);
        if (c && !qunLoginPending(dataRoot)) {
          return { ok: true, msg: `已登录：uin=${c.uin}（凭据可用）。可以直接 groups / members / kick。` };
        }
        if (qunLoginPending(dataRoot)) {
          const p = await qunLoginPoll(dataRoot, 20000);
          if (p.done) return { ok: true, msg: p.msg };
          return { ok: p.ok, msg: p.msg + '（还没确认就再调一次 status；二维码 3 分钟有效）' };
        }
        return { ok: false, msg: '还没登录。请调 action=login。' };
      }

      // ── 登录：① 先静默无头试（有登录态/有头像就零打扰完成）；② 要扫码就把二维码送上 dsh 网页 ──
      if (action === 'login') {
        const b = await qunBrowserLoginStart(dataRoot, { headless: true });
        if (b.cookie) {
          saveQunCookie(dataRoot, { ...b.cookie, at: Date.now() });
          return {
            ok: true,
            msg: `免扫码登录成功（静默点头像授权，全程没弹窗口），uin=${b.cookie.uin}。可以直接用 groups / members / kick 了。`,
          };
        }
        // ⚠️ 需要人扫码时**不要试图弹浏览器窗口**：实测宿主 spawn 的浏览器窗口根本到不了用户桌面
        //   （headless=False 也一样，进程查不到任何可见窗口）。也别发图 —— 用户在手机上收到图
        //   扫不了自己的屏幕。最稳的做法：**直接给出二维码的本地文件路径**，用户在自己电脑上打开它扫。
        if (b.qrPath) {
          return {
            ok: true,
            msg: '需要扫一次码。二维码已经生成到本地文件：\n'
              + '  ' + b.qrPath + '\n'
              + '请在**电脑上打开这张图片**（双击它、或用看图软件），然后用手机 QQ 的「扫一扫」，'
              + '**摄像头对着电脑屏幕**扫 —— 腾讯只认摄像头，用相册或长按识别会被拒绝。'
              + '扫完调 action=status 等结果。',
          };
        }
        // ③ 浏览器这条路不通（没装/起不来）→ 退回纯网络二维码（也是同一个本地文件路径）
        const s = await qunLoginStart(dataRoot);
        if (!s.ok || !s.qrPath) return { ok: false, msg: '登录失败：' + b.msg + ' ／ ' + s.msg };
        return {
          ok: true,
          msg: '（浏览器方式不可用，已改用纯网络二维码）二维码已生成到本地文件：\n'
            + '  ' + s.qrPath + '\n'
            + '在电脑上打开这张图，用手机 QQ 摄像头对着屏幕扫，然后调 action=status 等结果。',
        };
      }

      // 以下都要已登录
      if (!loadQunCookie(dataRoot)) {
        return { ok: false, msg: '还没登录 QQ。先调 action=login 出二维码（再用 send_media 发给主人扫）。' };
      }

      // ── 群列表 ──
      if (action === 'groups') {
        const gs = await qunGroups(dataRoot);
        if (!gs.length) return { ok: true, msg: '我名下没有「我创建/我管理」的群。' };
        return {
          ok: true,
          msg: `共 ${gs.length} 个群（群号\t群名\t身份）：\n` + gs.map((g) => `${g.gc}\t${g.gn}\t[${g.role}]`).join('\n'),
        };
      }

      // ── 查成员 ──
      if (action === 'members') {
        const res = await qunResolveGc(dataRoot, String(a.group || ''));
        if (!res.ok) return { ok: false, msg: res.msg };
        const kw = String(a.keyword || '').trim();
        const m = await qunMembers(dataRoot, res.gc, kw || undefined);
        const head = `群 ${res.gc}${res.gn ? '(' + res.gn + ')' : ''} 共 ${m.count ?? '?'} 人`
          + (kw ? `，命中 ${m.members.length} 人` : `，本次取回 ${m.members.length} 人`) + (m.note || '') + '：';
        const show = m.members.slice(0, 80);
        const body = show.map((x) => `${x.uin}\t${x.nick}`).join('\n');
        const tail = m.members.length > show.length ? `\n…（还有 ${m.members.length - show.length} 人，建议加 keyword 精确查）` : '';
        return { ok: true, msg: m.members.length ? head + '\n' + body + tail : head + '\n(无匹配)' };
      }

      // ── 踢人 ──
      if (action === 'kick') {
        const list = String(a.uins || '').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
        if (!list.length) return { ok: false, msg: '请给要踢的 uin（uins 参数，多个用逗号分隔）' };
        if (a.confirmed !== true) {
          return { ok: false, msg: `还没确认：准备踢 ${list.join('、')}。请先跟主人核对「群 + 人」，主人明确同意后再带 confirmed=true 调用。` };
        }
        const res = await qunResolveGc(dataRoot, String(a.group || ''));
        if (!res.ok) return { ok: false, msg: res.msg };
        const rs = await qunKick(dataRoot, res.gc, list);
        const okCnt = rs.filter((x) => x.ec === 0).length;
        return {
          ok: okCnt > 0,
          msg: `群 ${res.gc}${res.gn ? '(' + res.gn + ')' : ''} 踢人结果（成功 ${okCnt}/${rs.length}）：\n`
            + rs.map((x) => `${x.uin}\t${x.ec === 0 ? '✅' : '❌'} ${x.msg}`).join('\n'),
        };
      }

      return { ok: false, msg: '未知 action：' + action };
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      if (msg.includes('NOT_LOGGED_IN')) return { ok: false, msg: '登录已失效，请重新调 action=login 出二维码。' };
      return { ok: false, msg: '出错：' + msg.slice(0, 200) };
    }
  },
});

// 模块级直接拿（不依赖 apply —— apply 只在会话首建时跑，agent 重建后不会重跑）
//   注意：三个工具定义在同文件下方（var 声明，有提升），故这里用取值函数避免 TDZ。
/**
 * 智能提示的运行时文本（照小传的 pending 模式）：
 *   session-manager 在 pre-step 里拼好 → 塞进来；index.ts 注册的 systemPrompt.context 只负责读。
 *   ⚠️ 注册必须发生在**主插件的 ctx** 上（见 index.ts 小传那段）—— 注册在 agentCtx 上会随 agent 重建丢失。
 */
let CTX_TOOLS_REF: unknown[] = [];
/** 惰性取三件套（首次调用时求值，那时定义已就绪） */
function ctxToolsRef(): unknown[] {
  if (CTX_TOOLS_REF.length === 0) {
    try { CTX_TOOLS_REF = [contextMemoTool, contextCompactTool, contextDropTool]; } catch { /* ignore */ }
  }
  return CTX_TOOLS_REF;
}

let QUN_TOOLS_REF: unknown[] = [];
/** 惰性取 QQ 群管理工具（不分开关，永远挂） */
function qunAdminRef(): unknown[] {
  if (QUN_TOOLS_REF.length === 0) {
    try { QUN_TOOLS_REF = [qunAdminTool]; } catch { /* ignore */ }
  }
  return QUN_TOOLS_REF;
}

/** 每个 agentCtx 对应的会话坐标（注册工具时记下 —— pre-step 里这两个值已验证正确） */
interface CtxEnv { dataRoot: string; sessionKey: string }
const ctxEnvMap = new WeakMap<object, CtxEnv>();

/** 工具执行时取会话坐标：优先用注册时记下的（最准），取不到再回退反查 */
function ctxEnvOf(exec: unknown): CtxEnv | undefined {
  try {
    const c = (exec as { agent?: { ctx?: unknown } } | undefined)?.agent?.ctx;
    if (c && typeof c === 'object') {
      const hit = ctxEnvMap.get(c as object);
      if (hit && hit.dataRoot && hit.sessionKey) return hit;
    }
  } catch { /* fallthrough */ }
  return undefined;
}

/** 工具挂载诊断：直接追加到 ~/.dsh/contextless-trace.log（与 session-manager 的 trace 同一文件）
 *  为什么要它：插件工具层（注册/挂载）以前完全没法验证，只能靠猜。有了这行，重启后一眼就能看出
 *  「群管理工具有没有真的挂上去、dataRoot 传的是什么」。 */
function traceToolReg(line: string): void {
  try {
    const home = process.env['HOME'] || process.env['USERPROFILE'] || '';
    if (!home) return;
    diagWrite('contextless-trace', line);   // ★ 收口：与 contextless-store 共用同一个底座，不再各写各的
  } catch { /* ignore */ }
}

/**
 * 按会话开关**动态**注册/注销三个上下文工具（context_memo / context_compact / context_drop）。
 * 由 session-manager 在每个回合的 pre-step 里调用（拿 rec.agentCtx）。
 * 这样面板一改开关，**下一回合就生效**，不需要重启，也没有"apply 时读全局变量"的时序竞态。
 */
/**
 * ★ 2026-11-06（主人实测：web 回合里 outbound_mode 报「出站模式切换器未注册(ns=(未指定))」）：
 *   内置工具本身注册上了，但**执行时拿不到会话坐标** —— `ctxEnvMap` 只在
 *   `syncContextTools`（pre-step）/`syncChannelScopedTools`（claimed）里写，
 *   而我在 `agent/created` 里只调了 `mountChannelTools`，没写坐标
 *   ⇒ 工具跑起来 `findSessionRec` 查不到 ns/dataRoot。
 *   这里开一个小口子，让早期注册点也能把坐标种进去。
 */
export function setCtxEnv(agentCtx: unknown, env: { dataRoot?: string; sessionKey?: string }): void {
  if (!agentCtx || typeof agentCtx !== 'object') return;
  if (!env?.dataRoot) return;
  try {
    ctxEnvMap.set(agentCtx as object, { dataRoot: String(env.dataRoot), sessionKey: String(env.sessionKey ?? '') });
  } catch { /* ignore */ }
}

/**
 * 把 `expose: 'all'` 的扩展工具注册到**插件根作用域**（2026-10-10 主人要的"暴露给全部会话"）。
 *
 * 为什么必须挂在这一层：扩展工具平时由 session-manager 在**每个 QQ 会话**上用 `agentCtx` 注册，
 * 而 web / 终端等**非 QQ 会话不走那条链** ⇒ 压根看不到它们。想让它们跨通道，
 * 只能挂到插件根 —— 宿主会让所有会话继承插件作用域的工具（`context_*` 三工具当年也是为此才改成全局）。
 *
 * 命名：`<name>@<人设 id>`，并且**每个账号实例各注册一份**（实例各有自己的 preset / appId / 账号数据）；
 * 执行时由注册名里的 tag 反查账号包（见 buildWorkspaceQqPack）—— **名字即归属**。
 *
 * 幂等：句柄存 globalThis（跨热刷可见），已注册过的 `name@tag` 不重复注册。
 * fail-soft：拿不到 tools 服务 / 没有实例 / 目录读不到，一律静默跳过，绝不影响主流程。
 */
// ══════════════════════════════════════════════════════════════════════════
// 2026-10-28（主人定）：`expose:'all'` 扩展工具改为「按需取用」（对应 issue #26 泄漏点 2）
// ══════════════════════════════════════════════════════════════════════════
// 背景：expose:'all' 的用途是让**非 QQ 会话**（web 工作区里的 AI）主动往 QQ 发消息/查会话，
//   所以不能像 issue 建议的那样"默认不暴露"——那是把能力关掉。
//   全量全局注册的真正代价是 **token**：每个会话都要背全部 schema，而多数会话一个都用不到。
//
// 方案：全局只挂一个很轻的**元工具** `gain_qq_tools`（设置页可热关）：
//   · list / search —— 看各实例 expose 出来的工具有哪些（只回名字 + 一句话，不回 schema）
//   · enable        —— 把指定工具**注册到当前会话的 agent 作用域**（本回合后续步骤立即可用）
//   · disable       —— 卸下
// 关掉元工具（extMetaTool=false）= 回到"非 QQ 会话零扩展工具"的旧行为。
interface ExtToolEntry {
  full: string;
  tag: string;
  baseName: string;
  description: string;
  def: { name: string; description?: string; inputSchema?: unknown; run: (a: Record<string, unknown>, env: Record<string, unknown>) => unknown };
  inst: { tag: string; dataRoot: string; cwd: string };
}

/** 本轮扫描到的「可领取」扩展工具（full 名 → 条目） */
const extToolIndex = new Map<string, ExtToolEntry>();
/** 是否已至少完成过一次全量扩展工具扫描（用于区分冷启动未扫完与扫完后为空/热关闭） */
let extGlobalScanCompleted = false;

/**
 * 按需授予集合（per agentCtx）：
 * - 内存态保存当前 agent 作用域通过 `gain_qq_tools.enable` 领取（或重启后从 ext-grant-store 恢复）的扩展工具名；
 * - 跨重启持久化由 `src/features/ext-grant-store.ts` 按 `sessionId` 维护。
 */
const extGrantSet = new WeakMap<object, Set<string>>();
const extRestrictState2 = new WeakMap<
  object,
  { sig: string; dispose?: () => void; disposers?: Map<string, () => void>; registered?: Set<string> }
>();
/** 已从磁盘成功恢复过持久化授权的 agentCtx（读盘失败时不标记，允许后续钩子重试） */
const extHydratedCtx = new WeakSet<object>();
/**
 * 见过的会话作用域 → selfTag / sessionId（扫描完成后按新索引重放注册）。
 * 使用 WeakMap + Set<WeakRef> + FinalizationRegistry 避免强引用阻止已回收会话 GC。
 */
const extSeenTag = new WeakMap<object, string>();
const extSeenSessionId = new WeakMap<object, string>();
const extSeenRefs = new Set<WeakRef<object>>();
const extSeenTracked = new WeakSet<object>();
const extSeenRegistry = new FinalizationRegistry<WeakRef<object>>((ref) => {
  extSeenRefs.delete(ref);
});

/** 登记/更新某 ctx 的 selfTag 与 sessionId（非空 tag 绝不被空串覆盖，守住多实例隔离） */
function extSeenRemember(ctx: object, tag: string, sessionId?: string): void {
  const cleanTag = String(tag ?? '').trim();
  const cleanSid = String(sessionId ?? '').trim();
  if (cleanTag) extSeenTag.set(ctx, cleanTag);
  if (cleanSid) extSeenSessionId.set(ctx, cleanSid);
  if (!extSeenTracked.has(ctx)) {
    extSeenTracked.add(ctx);
    try {
      const ref = new WeakRef(ctx);
      extSeenRefs.add(ref);
      extSeenRegistry.register(ctx, ref);
    } catch { /* 老运行时无 WeakRef/FinalizationRegistry 时退化为不参与异步重放 */ }
  }
}

/** 遍历所有还活着的 ctx（死引用顺手摘掉） */
function extSeenForEach(fn: (ctx: object, tag: string, sessionId: string) => void): void {
  for (const ref of [...extSeenRefs]) {
    const c = ref.deref();
    if (c === undefined) { extSeenRefs.delete(ref); continue; }
    const tg = extSeenTag.get(c) ?? '';
    const sid = extSeenSessionId.get(c) ?? '';
    const st = extRestrictState2.get(c);
    if (
      tg
      || sid
      || (extGrantSet.get(c)?.size ?? 0) > 0
      || (extUserOff.get(c)?.size ?? 0) > 0
      || (st?.disposers?.size ?? 0) > 0
      || (st?.registered?.size ?? 0) > 0
    ) {
      fn(c, tg, sid);
    }
  }
}

/**
 * 「用户主动关掉」的工具（per agent）：`gain_qq_tools.disable` 加进来，`enable` 移出去。
 * applyExtToolVisibility 计算该注册哪些时排除它们。
 */
const extUserOff = new WeakMap<object, Set<string>>();
/** 本作用域执行过无参 `disable`（关闭全部）：防止冷启动空索引+读盘临时失败恢复后把旧授权重新拉回当前会话 */
const extUserOffAll = new WeakSet<object>();

/** 将磁盘持久化的会话授权恢复进当前 agentCtx（仅在读盘成功/确认无记录时标记完成；读盘临时出错时保留重试机会） */
function hydrateExtGrantsForCtx(ctx: object, sessionId?: string): void {
  const sid = String(sessionId ?? '').trim();
  if (!sid || extHydratedCtx.has(ctx)) return;
  const res = readSessionExtGrants(sid);
  if (res.kind === 'error') {
    traceToolReg('[ext-vis] 持久化授权读盘失败，暂不标记 hydrated（后续钩子将重试）sid=' + sid.slice(0, 12));
    return;
  }
  extHydratedCtx.add(ctx);
  if (res.kind !== 'ok') return;
  const saved = res.record;
  const memOff = extUserOff.get(ctx);
  const memGranted = extGrantSet.get(ctx);
  if (saved.granted.size > 0 && !extUserOffAll.has(ctx)) {
    let gset = memGranted;
    if (!gset) { gset = new Set<string>(); extGrantSet.set(ctx, gset); }
    for (const full of saved.granted) {
      if (!memOff?.has(full)) gset.add(full);
    }
  }
  if (saved.off.size > 0) {
    let oset = memOff;
    if (!oset) { oset = new Set<string>(); extUserOff.set(ctx, oset); }
    for (const full of saved.off) {
      if (!memGranted?.has(full)) oset.add(full);
    }
  }
}

/** 展平参数表并标记是否来自标准 JSON Schema properties（用于决定后续是否过滤元数据键） */
function extractFlatParams(inputSchema: unknown): { params: Record<string, unknown>; fromJsonSchema: boolean } {
  if (!inputSchema || typeof inputSchema !== 'object' || Array.isArray(inputSchema)) {
    return { params: {}, fromJsonSchema: false };
  }
  const obj = inputSchema as Record<string, unknown>;
  if (obj.type === 'object' && obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)) {
    const reqSet = new Set(
      Array.isArray(obj.required)
        ? obj.required.map((r) => String(r ?? '').trim()).filter(Boolean)
        : [],
    );
    const flat: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj.properties as Record<string, unknown>)) {
      if (!k) continue;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const spec = v as Record<string, unknown>;
        flat[k] = reqSet.has(k) && spec.required !== true
          ? Object.defineProperties(Object.create(Object.getPrototypeOf(spec)), {
              ...Object.getOwnPropertyDescriptors(spec),
              required: { value: true, writable: true, enumerable: true, configurable: true },
            })
          : spec;
      } else {
        flat[k] = v;
      }
    }
    return { params: flat, fromJsonSchema: true };
  }
  return { params: obj, fromJsonSchema: false };
}

/** 将标准 JSON Schema（{ type: 'object', properties, required }）兼容展平为 defineTool 接受的扁平参数表 */
function normalizeFlatParams(inputSchema: unknown): Record<string, unknown> {
  return extractFlatParams(inputSchema).params;
}

/** 从扩展工具的 inputSchema 提取极简参数概要（供 enable 回执提示，兼容扁平参数表与标准 JSON Schema） */
function formatToolParamsBrief(inputSchema: unknown): string {
  const { params: propMap, fromJsonSchema } = extractFlatParams(inputSchema);
  const metaKeys = new Set(['type', 'properties', 'required', 'additionalProperties', '$schema', 'description', 'title']);
  const parts: string[] = [];
  for (const [key, rawSpec] of Object.entries(propMap)) {
    if (!key || (!fromJsonSchema && metaKeys.has(key))) continue;
    const spec = rawSpec && typeof rawSpec === 'object' && !Array.isArray(rawSpec)
      ? (rawSpec as Record<string, unknown>)
      : undefined;
    const isReq = spec?.required === true;
    const typ = typeof spec?.type === 'string' && spec.type.trim() ? spec.type.trim() : '';
    parts.push(`${key}${isReq ? '*' : ''}${typ ? `(${typ})` : ''}`);
  }
  if (!parts.length) return '';
  const joined = parts.join(', ');
  return joined.length > 180 ? (joined.slice(0, 177) + '...') : joined;
}

/** 同步同一 sessionId 下其余仍存活的 agentCtx（确保撤权/授权跨同会话多作用域即时生效） */
function syncSiblingSessionCtxs(
  originCtx: object,
  sid: string,
  op:
    | { kind: 'enable'; names: readonly string[] }
    | { kind: 'disable'; names: readonly string[]; all?: boolean },
): void {
  if (!sid) return;
  extSeenForEach((otherCtx, otherTag, otherSid) => {
    if (otherCtx === originCtx || otherSid !== sid) return;
    if (op.kind === 'enable') {
      if (!op.names.length) return;
      extUserOffAll.delete(otherCtx);
      let gset = extGrantSet.get(otherCtx);
      if (!gset) { gset = new Set<string>(); extGrantSet.set(otherCtx, gset); }
      for (const n of op.names) {
        gset.add(n);
        try { extUserOff.get(otherCtx)?.delete(n); } catch { /* ignore */ }
      }
      applyExtToolVisibility(otherCtx, otherTag || undefined, { sessionId: sid });
      return;
    }
    const stOther = extRestrictState2.get(otherCtx);
    const dm = stOther?.disposers;
    const regSet = stOther?.registered;
    let offSet = extUserOff.get(otherCtx);
    if (!offSet) { offSet = new Set<string>(); extUserOff.set(otherCtx, offSet); }
    if (op.all) {
      extUserOffAll.add(otherCtx);
      for (const full of extToolIndex.keys()) offSet.add(full);
      if (dm) {
        for (const [k, d] of [...dm]) {
          offSet.add(k);
          try { d(); } catch { /* ignore */ }
          dm.delete(k);
        }
      }
      regSet?.clear();
      extGrantSet.get(otherCtx)?.clear();
      extRestrictState2.set(otherCtx, { sig: '', dispose: undefined, disposers: dm ?? new Map(), registered: regSet ?? new Set() });
      return;
    }
    for (const full of op.names) {
      offSet.add(full);
      extGrantSet.get(otherCtx)?.delete(full);
      const d = dm?.get(full);
      if (d) {
        try { d(); } catch { /* ignore */ }
        dm!.delete(full);
      }
      regSet?.delete(full);
    }
    extRestrictState2.set(otherCtx, { sig: '', dispose: undefined, disposers: dm ?? new Map(), registered: regSet ?? new Set() });
    applyExtToolVisibility(otherCtx, otherTag || undefined, { sessionId: sid });
  });
}

/** 按当前会话的「本实例自有 + 已领取」同步 per-agent 注册（幂等；支持非 QQ 会话跨重启恢复显式授权） */
export function applyExtToolVisibility(
  agentCtx: unknown,
  selfTag?: string,
  opts?: { sessionId?: string },
): void {
  try {
    const ctx = agentCtx as object | null | undefined;
    if (!ctx || typeof ctx !== 'object') return;
    const sid = String(opts?.sessionId ?? '').trim() || (extSeenSessionId.get(ctx) ?? '');
    if (sid) {
      hydrateExtGrantsForCtx(ctx, sid);
      // 提前弱引用登记同 sessionId 作用域：即使当前零授权早退，后续同 sid 另一 ctx 执行 enable 也能即时同步到本 ctx
      extSeenRemember(ctx, '', sid);
    }

    const prevTag = extSeenTag.get(ctx) ?? '';
    const incomingTag = selfTag !== undefined ? String(selfTag).trim() : '';
    // ★ 复审 Y31：非空 prevTag 绝不被空串覆盖，防止多实例交叉回调踩掉本实例 tag
    const tag = incomingTag || prevTag;

    const metaOnNow = (globalThis as unknown as { __qqbotExtMetaOn?: boolean }).__qqbotExtMetaOn !== false;
    const granted = metaOnNow ? (extGrantSet.get(ctx) ?? new Set<string>()) : new Set<string>();
    const offSet = extUserOff.get(ctx) ?? new Set<string>();
    const stPrev = extRestrictState2.get(ctx);
    const existingDisposers = stPrev?.disposers;
    const existingRegistered = stPrev?.registered;
    const hasWork = Boolean(tag)
      || granted.size > 0
      || offSet.size > 0
      || ((existingDisposers?.size ?? 0) > 0)
      || ((existingRegistered?.size ?? 0) > 0);
    if (!hasWork) {
      traceToolReg('[ext-vis] 跳过（无 selfTag 且无已领取/已挂工具）');
      return;
    }

    // 必须在检查 extToolIndex.size === 0 之前记住 ctx，确保冷启动扫盘结束后能重放恢复
    extSeenRemember(ctx, tag, sid);

    const all = [...extToolIndex.values()];
    if (!all.length && metaOnNow && !extGlobalScanCompleted) {
      traceToolReg('[ext-vis] 首次扫描尚未完成，暂不撤回已有工具');
      return;
    }

    const ownSuffix = tag ? ('__' + tag) : '';
    const want = new Map<string, (typeof all)[number]>();
    for (const ent of all) {
      if (extUserOffAll.has(ctx) || offSet.has(ent.full)) continue;
      if ((ownSuffix && ent.full.endsWith(ownSuffix)) || granted.has(ent.full)) {
        want.set(ent.full, ent);
      }
    }
    const sig = (metaOnNow ? '1' : '0') + '|' + [...want.keys()].sort().join(',');
    if (stPrev && stPrev.sig === sig && stPrev.sig !== '') return;   // 状态一致且上次无失败 → 不动（防抖）

    const toolsObj = toolsOfScope(ctx) as { register?: (t: unknown) => unknown } | undefined;
    const reg = toolsObj?.register;
    if (!toolsObj || typeof reg !== 'function') {
      traceToolReg('[ext-vis] per-agent 注册失败: 拿不到 tools.register');
      return;
    }
    const disposers = existingDisposers ?? new Map<string, () => void>();
    const registered = existingRegistered ?? new Set<string>();
    // 先撤掉不再需要的
    for (const [name, d] of [...disposers]) {
      if (want.has(name)) continue;
      try { d(); } catch { /* ignore */ }
      disposers.delete(name);
      registered.delete(name);
    }
    for (const name of [...registered]) {
      if (!want.has(name) && !disposers.has(name)) registered.delete(name);
    }
    // 再补缺的；任何一项注册失败时不得保存完成签名，确保后续 enable / pre-step 可重试
    let hadRegFailure = false;
    for (const [full, ent] of want) {
      if (disposers.has(full) || registered.has(full)) continue;
      try {
        const tool = buildExtTool(ent, pluginApplyCtx ?? ctx, ((ctx as { logger?: { info?: (m: string) => void } }).logger) ?? (console as never));
        const d = reg.call(toolsObj, tool as never) as unknown;
        if (typeof d === 'function') disposers.set(full, d as () => void);
        registered.add(full);
        traceToolReg('[ext-vis] per-agent 注册 ' + full);
      } catch (e) {
        hadRegFailure = true;
        traceToolReg('[ext-vis] 注册失败 ' + full + ': ' + String((e as Error)?.message ?? e).slice(0, 100));
      }
    }
    extRestrictState2.set(ctx, { sig: hadRegFailure ? '' : sig, dispose: undefined, disposers, registered });
    traceToolReg('[ext-vis] per-agent 应注册=' + want.size + ' 已注册=' + registered.size + (hadRegFailure ? '（存在失败项，留待重试）' : '') + '（own=' + (ownSuffix || '<none>') + ' granted=' + granted.size + '）');
  } catch (e) {
    traceToolReg('[ext-vis] 异常: ' + String((e as Error)?.message ?? e).slice(0, 140));
  }
}
const GAIN_TOOL_NAME = 'gain_qq_tools';

/** 取当前调用方的 agent ctx（enable 的目标作用域） */
function agentCtxOf(exec: unknown): object | undefined {
  try {
    const c = (exec as { agent?: { ctx?: unknown } } | undefined)?.agent?.ctx;
    return c && typeof c === 'object' ? (c as object) : undefined;
  } catch { return undefined; }
}

/** 把一个扩展工具定义包成 dsh 工具（与全局注册同款；抽出来给 enable 复用） */
function buildExtTool(ent: ExtToolEntry, globalCtx: unknown, logger?: { info?: (m: string) => void }): unknown {
  return defineTool({
    name: ent.full,
    description: String(ent.def.description ?? '') + ' (用户扩展工具 · ' + ent.tag + ')',
    parameters: normalizeFlatParams(ent.def.inputSchema) as never,
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a: unknown, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.ok ? v.msg : ('失败: ' + v.msg) }],
    },
    async execute(args: Record<string, unknown>, exec: unknown) {
      let pack: Record<string, unknown> | undefined;
      try { pack = buildWorkspaceQqPack(ent.tag, ent.inst.dataRoot); } catch { pack = undefined; }
      const env: Record<string, unknown> = {
        cwd: ent.inst.cwd || ent.inst.dataRoot,
        exec,
        ctx: globalCtx,
        logger,
        qq: pack,
      };
      try {
        const sess = findSessionRec(channelOf(exec as never), exec as never);
        if (sess) {
          env.manager = sess.ch.manager;
          env.sender = sess.ch.sender;
          env.replyTarget = sess.rec.replyTarget;
        } else if (pack) {
          env.sender = (pack as { sender?: unknown }).sender;
        }
      } catch { /* ignore */ }
      try {
        const r = await ent.def.run(args, env) as { ok?: boolean; msg?: string } | string | undefined | null;
        if (r && typeof r === 'object') return { ok: r.ok === true, msg: String(r.msg ?? 'done') };
        return { ok: true, msg: r === undefined || r === null ? 'done' : String(r) };
      } catch (err) {
        return { ok: false, msg: err instanceof Error ? err.message : String(err) };
      }
    },
  });
}

/** 元工具本体（全局注册一次） */
function makeGainTool(_globalCtx: unknown, _logger?: { info?: (m: string) => void }): unknown {
  return defineTool({
    name: GAIN_TOOL_NAME,
    description:
      '按需取用「QQ 实例的扩展工具」：先 list / search 看有哪些（只回名字+一句话），'
      + '再 enable 把某个装进当前会话，之后就能调用它（非 QQ 会话想往 QQ 发消息、读会话时用）。'
      + 'disable 可卸下。',
    // ⚠️ 2026-10-28（引擎控制台实录）：defineTool 的 parameters 要的是**扁平字段表**，
    //   ；写成 JSON Schema（type/properties/required）
    //   会被判 "unsupported JSON schema: parameters.type must be a value schema object" ⇒ 注册直接失败。
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'search', 'enable', 'disable'], description: 'list=列出全部 / search=按关键词搜 / enable=装到当前会话 / disable=卸下' },
      query: { type: 'string', description: 'search 用：关键词（匹配工具名与描述）' },
      tool: { type: 'string', description: 'enable/disable 用：工具名，可用逗号或空格**批量**（如 qq_send__whale-girl,bing_search__standard；先 list 查）' },
      tag: { type: 'string', description: '可选：只看某个实例（tag）' },
      limit: { type: 'integer', description: 'list/search 返回条数 1~50（默认 20）' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
      },
      render: (_a: unknown, v: { ok: boolean; msg: string }) => [{ type: 'text' as const, text: v.ok ? v.msg : ('失败: ' + v.msg) }],
    },
    async execute(args: Record<string, unknown>, exec: unknown) {
      const action = String((args as { action?: unknown })?.action ?? 'list');
      const q = String((args as { query?: unknown })?.query ?? '').trim().toLowerCase();
      const wantTools = String((args as { tool?: unknown })?.tool ?? '').trim()
        .split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
      const wantTag = String((args as { tag?: unknown })?.tag ?? '').trim();
      const limRaw = Number((args as { limit?: unknown })?.limit);
      const lim = Math.max(1, Math.min(50, Number.isFinite(limRaw) && limRaw > 0 ? Math.trunc(limRaw) : 20));
      // ★★ 2026-10-31（主人定）：**不该看到自己的工具** —— 本实例那批 expose:'all' 的工具
      //   已经在 agent ctx 自动注册、随时可用，列进"可领取"里纯属噪音（还容易重复 enable）。
      //   非 QQ 会话拿不到 selfTag ⇒ 不过滤（能领所有已勾选实例的）。
      let selfTagOfCaller = '';
      try {
        const sess0 = findSessionRec(channelOf(exec as never), exec as never);
        const mgr0 = sess0?.ch?.manager;
        if (mgr0) selfTagOfCaller = instanceTagOfManager(mgr0);
      } catch { /* ignore */ }
      const actx = agentCtxOf(exec);
      const sid = execSessionId(exec);
      if (actx && sid) hydrateExtGrantsForCtx(actx, sid);
      // 冷启动阶段若首次扫描仍在途，list/search/enable 先短暂等待扫描完成，避免首调误报空列表
      if ((action === 'list' || action === 'search' || action === 'enable') && extToolIndex.size === 0) {
        await waitExtToolsScanIfPending(1500);
      }
      const rows = [...extToolIndex.values()]
        .filter((e) => !selfTagOfCaller || e.tag !== selfTagOfCaller)
        .filter((e) => (!wantTag || e.tag === wantTag));
      try {
        if (action === 'list' || action === 'search') {
          const offNow = actx ? extUserOff.get(actx) : undefined;
          const regNow = actx ? extRestrictState2.get(actx)?.registered : undefined;
          const activeRegistered = new Set<string>();
          const pendingGranted = new Set<string>();
          if (actx) {
            const gset = extGrantSet.get(actx);
            if (gset) {
              for (const full of gset) {
                if (offNow?.has(full) || !extToolIndex.has(full)) continue;
                if (regNow?.has(full)) activeRegistered.add(full);
                else pendingGranted.add(full);
              }
            }
          }
          const hit = action === 'search'
            ? rows.filter((e) => !q || e.full.toLowerCase().includes(q) || String(e.description).toLowerCase().includes(q))
            : rows;
          if (!hit.length) return { ok: true, msg: rows.length ? '没有匹配的工具（换关键词试试）' : '当前没有可领取的扩展工具' };
          const shown = hit.slice(0, lim);
          const lines = shown
            .map((e) => {
              const badge = activeRegistered.has(e.full)
                ? '[已启用] '
                : (pendingGranted.has(e.full) ? '[待生效] ' : '');
              return badge + e.full + '  —  ' + String(e.description || '').slice(0, 90);
            })
            .join('\n');
          const more = hit.length > shown.length
            ? ('\n……（共 ' + hit.length + ' 个，已显示前 ' + shown.length + ' 个；加 limit 或 search 缩小）')
            : '';
          const enabledList = [...activeRegistered].sort();
          const pendingList = [...pendingGranted].sort();
          const summaryParts: string[] = [];
          if (enabledList.length) summaryParts.push('当前会话已启用 ' + enabledList.length + ' 个：' + enabledList.join(', '));
          if (pendingList.length) summaryParts.push('待生效 ' + pendingList.length + ' 个：' + pendingList.join(', '));
          const enabledSummary = summaryParts.length ? ('；' + summaryParts.join('；')) : '';
          return {
            ok: true,
            msg: '可领取的扩展工具 ' + hit.length + ' 个（enable 时 tool 写全名，可逗号批量' + enabledSummary + '）:\n' + lines + more,
          };
        }
        if (action === 'enable') {
          if (!wantTools.length) return { ok: false, msg: 'tool 必填（先 action=list 查名字）' };
          if (!actx) return { ok: false, msg: '拿不到当前会话作用域（本工具只能在会话内使用）' };
          let gset = extGrantSet.get(actx);
          if (!gset) { gset = new Set(); extGrantSet.set(actx, gset); }
          const okEntries: ExtToolEntry[] = [];
          const seenOk = new Set<string>();
          const badList: string[] = [];
          for (const name of wantTools) {
            const ent = extToolIndex.get(name) || rows.find((e) => e.baseName === name) || undefined;
            if (!ent) { badList.push(name); continue; }
            gset.add(ent.full);
            // enable 时把它从"用户主动关掉"的集合里移出来（否则 apply 仍会排除它）
            extUserOffAll.delete(actx);
            try { extUserOff.get(actx)?.delete(ent.full); } catch { /* ignore */ }
            if (!seenOk.has(ent.full)) {
              seenOk.add(ent.full);
              okEntries.push(ent);
            }
          }
          // 统一由 applyExtToolVisibility 完成 per-agent 注册与 disposer 托管（消除重复注册）
          applyExtToolVisibility(actx, selfTagOfCaller || undefined, sid ? { sessionId: sid } : undefined);
          const regNow = extRestrictState2.get(actx)?.registered;
          const registeredEntries = okEntries.filter((e) => regNow?.has(e.full));
          const regFailedList = okEntries.filter((e) => !regNow?.has(e.full)).map((e) => e.full);
          const registeredNames = registeredEntries.map((e) => e.full);
          if (registeredNames.length > 0 && sid) {
            syncSiblingSessionCtxs(actx, sid, { kind: 'enable', names: registeredNames });
          }
          let persistNote = '';
          if (registeredNames.length > 0) {
            if (!sid) {
              persistNote = '（本会话可见；换会话要重新 enable）';
            } else {
              const persistable = registeredNames.filter((n) => isPersistableExtToolName(n));
              const unsavable = registeredNames.filter((n) => !isPersistableExtToolName(n));
              const notes: string[] = [];
              if (persistable.length > 0) {
                const saved = recordSessionExtEnable(sid, persistable);
                if (saved.status === 'error') {
                  diagWrite('qqbot-ext-grants', `enable-persist-failed sid=${sid.slice(0, 12)} tools=${persistable.join(',')}`);
                  notes.push('仅当前进程生效，持久化写入失败，重启后可能丢失，请重试');
                } else if (saved.truncated?.length) {
                  notes.push(`本会话可见；以下工具超出单会话持久化上限，仅当前进程有效：${saved.truncated.join(', ')}`);
                } else {
                  notes.push('本会话可见，重启后自动保留；换会话需重新 enable');
                }
              }
              if (unsavable.length > 0) {
                notes.push(`以下超长工具名仅当前进程有效，不会跨重启保留：${unsavable.join(', ')}`);
              }
              persistNote = notes.length ? ('（' + notes.join('；') + '）') : '';
            }
          }
          const head = registeredNames.length
            ? ('已放开 ' + registeredNames.length + ' 个：' + registeredNames.join(', '))
            : '没有放开任何工具';
          const tailParts: string[] = [];
          if (regFailedList.length) tailParts.push('注册失败（可重试 enable）：' + regFailedList.join(', '));
          if (badList.length) tailParts.push('找不到：' + badList.join(', '));
          const tail = tailParts.length ? ('；' + tailParts.join('；')) : '';
          const paramHints = registeredEntries
            .map((ent) => {
              const brief = formatToolParamsBrief(ent.def.inputSchema);
              return brief ? (`- ${ent.full} 参数: ${brief}`) : '';
            })
            .filter(Boolean);
          const hintBlock = paramHints.length ? ('\n' + paramHints.join('\n')) : '';
          return {
            ok: badList.length === 0 && regFailedList.length === 0 && registeredNames.length > 0,
            msg: head + tail + persistNote + hintBlock,
          };
        }
        if (action === 'disable') {
          if (!actx) return { ok: false, msg: '拿不到当前会话作用域（本工具只能在会话内使用）' };
          // 两个都要做：① 加进"用户主动关掉"集合（apply 计算 want 时排除）
          //            ② 立即调 disposer 注销（否则本会话的 schema 还在，照样能调）
          const offNow = (() => {
            let s = extUserOff.get(actx);
            if (!s) { s = new Set<string>(); extUserOff.set(actx, s); }
            return s;
          })();
          const effectiveTag = selfTagOfCaller || (extSeenTag.get(actx) ?? '');
          const ownSuffix = effectiveTag ? ('__' + effectiveTag) : '';
          const stCur = extRestrictState2.get(actx);
          const dm = stCur?.disposers;
          const regSet = stCur?.registered;
          const killNow = (full: string): void => {
            try {
              const d = dm?.get(full);
              if (d) { d(); dm!.delete(full); }
              regSet?.delete(full);
            } catch { /* ignore */ }
          };
          const formatDisablePersistTail = (saved: { status: 'ok' | 'noop' | 'error'; truncated?: string[] }): string => {
            if (saved.status === 'error') {
              diagWrite('qqbot-ext-grants', `disable-persist-failed sid=${sid.slice(0, 12)}`);
              return '；⚠️ 持久化更新失败，重启后旧授权可能恢复，请重试';
            }
            if (saved.truncated?.length) {
              return `；⚠️ 以下关闭项超出持久化上限，重启后可能恢复默认可用：${saved.truncated.join(', ')}`;
            }
            return '';
          };
          if (!wantTools.length) {
            extUserOffAll.add(actx);
            const all2 = [...extToolIndex.keys()];
            const ownOff: string[] = [];
            for (const full of all2) {
              offNow.add(full);
              killNow(full);
              if (ownSuffix && full.endsWith(ownSuffix)) ownOff.push(full);
            }
            if (dm) {
              for (const [k, d] of [...dm]) {
                try { d(); } catch { /* ignore */ }
                dm.delete(k);
              }
            }
            regSet?.clear();
            extGrantSet.get(actx)?.clear();
            extRestrictState2.set(actx, { sig: '', dispose: undefined, disposers: dm ?? new Map(), registered: regSet ?? new Set() });
            if (sid) syncSiblingSessionCtxs(actx, sid, { kind: 'disable', names: [], all: true });
            const persistTail = sid
              ? formatDisablePersistTail(recordSessionExtDisable(sid, { clearAllGranted: true, addOff: ownOff }))
              : '';
            return { ok: true, msg: '已在本会话关闭全部扩展工具（已注销）' + persistTail };
          }
          const done: string[] = [];
          const ownOff: string[] = [];
          for (const name of wantTools) {
            const ent = extToolIndex.get(name) || rows.find((e) => e.baseName === name) || undefined;
            const full = ent ? ent.full : name;
            offNow.add(full);
            killNow(full);
            extGrantSet.get(actx)?.delete(full);
            done.push(full);
            if (ownSuffix && full.endsWith(ownSuffix)) ownOff.push(full);
          }
          // 同步刷新状态机签名
          extRestrictState2.set(actx, { sig: '', dispose: undefined, disposers: dm ?? new Map(), registered: regSet ?? new Set() });
          const persistTail = sid
            ? formatDisablePersistTail(recordSessionExtDisable(sid, { removeGranted: done, addOff: ownOff }))
            : '';
          applyExtToolVisibility(actx, effectiveTag || undefined, sid ? { sessionId: sid } : undefined);
          if (sid && done.length > 0) syncSiblingSessionCtxs(actx, sid, { kind: 'disable', names: done });
          return {
            ok: true,
            msg: '已在本会话关闭 ' + done.length + ' 个：' + done.join(', ') + '（已注销，再调用会报 unknown tool）' + persistTail,
          };
        }
        return { ok: false, msg: '未知 action: ' + action };
      } catch (e) {
        return { ok: false, msg: (e instanceof Error ? e.message : String(e)) };
      }
    },
  });
}

/** 全局注册/注销元工具（幂等；on=false 时**真注销**，对应设置页的热关闭） */
function ensureGainToolGlobal(globalCtx: unknown, logger?: { info?: (m: string) => void }, on = true): void {
  try {
    const g = globalThis as unknown as { __qqbotGainToolReg?: () => void; __qqbotGainToolOn?: boolean };
    // ★ 2026-10-28（主人 + issue 反馈）：**热关闭** —— 开关关掉时元工具必须真的消失，
    //   否则「非 QQ 会话零 QQ 工具」这条做不到（还会白占几十 token）。
    if (!on) {
      if (typeof g.__qqbotGainToolReg === 'function') {
        try { g.__qqbotGainToolReg(); } catch { /* ignore */ }
        g.__qqbotGainToolReg = undefined;
        logger?.info?.('[channel-tools] 已注销元工具 ' + GAIN_TOOL_NAME);
      }
      return;
    }
    if (g.__qqbotGainToolReg) return;
    const rootCtx = rootOf(globalCtx) as object;   // issue #64: cordis ≥ rc.12 移除了 ctx.root，可选链也拦不住抛错
    const gctx = rootCtx as { get?: (n: string) => unknown; logger?: { info?: (m: string) => void } };
    let toolsObj: { register?: (t: unknown) => unknown } | undefined;
    try { toolsObj = gctx.get?.('tools') as typeof toolsObj; } catch { /* ignore */ }
    if (!toolsObj || typeof toolsObj.register !== 'function') return;
    const d = toolsObj.register.call(toolsObj, makeGainTool(globalCtx, logger) as never) as unknown;
    if (typeof d === 'function') g.__qqbotGainToolReg = d as () => void;
    gctx.logger?.info?.('[channel-tools] 已注册元工具 ' + GAIN_TOOL_NAME);
  } catch (e) {
    // ⚠️ 2026-10-28：这里原来静默 catch ⇒ "开了开关却连元工具都没有"，完全查不出原因。
    const msg = e instanceof Error ? e.message : String(e);
    try { console.error('[channel-tools] 元工具注册失败: ' + msg); } catch { /* ignore */ }
  }
}

const EXT_LOAD_SINGLE_TIMEOUT_MS = 10_000;
const EXT_SCAN_MAX_TTL_MS = 25_000;
let extGlobalScanInflight: Promise<void> | null = null;
let extGlobalScanStartedAt = 0;
let extGlobalScanGen = 0;

type BoundedLoadResult =
  | { timedOut: true }
  | { timedOut: false; defs: Awaited<ReturnType<typeof loadExtensionTools>> };

/** 带超时保护的单实例扩展扫描，区分超时与确认空列表（超时时调用方保留该实例上一份索引，不误撤正常工具） */
async function loadExtensionToolsBounded(
  dataRoot: string,
  logger: Parameters<typeof loadExtensionTools>[1],
  timeoutMs = EXT_LOAD_SINGLE_TIMEOUT_MS,
  loader: typeof loadExtensionTools = loadExtensionTools,
): Promise<BoundedLoadResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race<BoundedLoadResult>([
      loader(dataRoot, logger).then((defs) => ({ timedOut: false as const, defs })),
      new Promise<BoundedLoadResult>((resolve) => {
        timer = setTimeout(() => {
          extGlobDiag(`loadExtensionTools-timeout dataRoot=${dataRoot} timeoutMs=${timeoutMs}`);
          resolve({ timedOut: true });
        }, Math.max(100, timeoutMs));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 扫描单实例超时时，将该实例在上一份 extToolIndex 中的有效条目复制到 nextIndex，避免单次慢加载误撤同实例全部工具 */
function preservePrevInstanceIndex(tag: string, nextIndex: Map<string, ExtToolEntry>): number {
  let kept = 0;
  for (const [full, ent] of extToolIndex.entries()) {
    if (ent.tag === tag) {
      nextIndex.set(full, ent);
      kept += 1;
    }
  }
  return kept;
}

/** 若首次扩展工具扫描仍在进行中，按本次扫描共享预算短暂等待（多实例串行 pre-step 不会叠加超时） */
export async function waitExtToolsScanIfPending(timeoutMs = 1500): Promise<void> {
  const inflight = extGlobalScanInflight;
  if (!inflight) return;
  const elapsed = extGlobalScanStartedAt > 0 ? Math.max(0, Date.now() - extGlobalScanStartedAt) : 0;
  const remaining = Math.max(0, timeoutMs - elapsed);
  if (remaining <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      inflight,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, remaining);
        timer.unref?.();
      }),
    ]);
  } catch { /* ignore */ } finally {
    if (timer) clearTimeout(timer);
  }
}

export function ensureExtToolsGlobal(globalCtx: unknown): void {
  // 节流：本函数挂在 agent/pre-step（每个 step 都触发）—— 正常 15 秒内不重复扫盘；
  // 首次冷启动索引仍空时放宽至 1 秒，避免启动早期的空扫描把后续 15 秒卡死。
  extGlobDiag('enter ctxType=' + (globalCtx === null ? 'null' : typeof globalCtx));
  const nowMs = Date.now();
  if (extGlobalScanInflight) {
    // 失效保护：若单次扫描因异常阻塞超过总期限，允许新扫描顶替，且用代次阻止旧扫描晚到覆盖
    if (extGlobalScanStartedAt > 0 && nowMs - extGlobalScanStartedAt < EXT_SCAN_MAX_TTL_MS) return;
    extGlobDiag('stale-inflight-evicted ageMs=' + (extGlobalScanStartedAt > 0 ? (nowMs - extGlobalScanStartedAt) : -1));
    extGlobalScanInflight = null;
    extGlobalScanStartedAt = 0;
  }
  const minGap = !extGlobalScanCompleted ? 1000 : 15000;
  if (nowMs - lastExtGlobAt < minGap) return;
  lastExtGlobAt = nowMs;
  extGlobDiag('pass-throttle');
  extGlobalScanStartedAt = nowMs;
  const myGen = ++extGlobalScanGen;
  let task: Promise<void> | undefined;
  task = (async () => {
    // 关键：首个 await 前绝不进入 return/finally，确保 extGlobalScanInflight = task 先完成发布，
    // 防止同步提前返回（无实例 / 全未启用 extMetaTool 等）把已完成 Promise 永久挂死在 inflight 上。
    await Promise.resolve();
    try {
      if (myGen !== extGlobalScanGen) return;
      if (!globalCtx || typeof globalCtx !== 'object') return;
      // ★★ 2026-10-31（主人第三次纠正，要求"详查到底怎么注册的"）：
      //   普通扩展工具注册在 **`apply(ctx)` 的参数 ctx** 上（见本文件 apply 里的 `ctx.tools.register`），
      //   而 expose:'all' 这条一直用的是 **session-manager 传来的 this.ctx** —— 两者**不是同一个作用域对象**！
      //   （中途还试过 `ctx.root`（根层）、`ctx.get('tools')`（向上查找到的根层服务），都会落到全局层。）
      //   ⇒ 统一用 `pluginApplyCtx`（apply 时记下的那个），与普通工具**完全同一个对象**。
      const rootCtx = (pluginApplyCtx ?? globalCtx) as object;
      extGlobDiag('scope=apply-ctx（同普通扩展工具）' + (pluginApplyCtx ? '' : '（未记录，退回传入 ctx）'));
  const gctx = rootCtx as {
        get?: (n: string) => unknown;
        logger?: { info?: (m: string) => void; warn?: (m: string) => void };
      };
      let toolsObj: { register?: (t: unknown) => unknown } | undefined;
      // ⚠️ 必须**优先 `ctx.tools`（属性访问 → 绑定本作用域）**；
      //    `ctx.get('tools')` 是服务查找，会向上拿到**根层**的实例 ⇒ 注册等于挂全局。
      try { toolsObj = (gctx as { tools?: typeof toolsObj }).tools; } catch { /* 未 inject 会抛 */ }
      if (!toolsObj || typeof toolsObj.register !== 'function') {
        try { toolsObj = gctx.get?.('tools') as typeof toolsObj; } catch { /* ignore */ }
      }
      if (!toolsObj || typeof toolsObj.register !== 'function') { extGlobDiag('FAIL 拿不到 tools 服务'); extDiag('[extglob] 拿不到 tools 服务, 跳过'); return; }
      // 2026-10-28：元工具**先注册**，且不依赖"有没有实例"——
      //   上一版放在扫描末尾，若中途 early-return 就永远注册不上（实测：开了按需取用却连元工具都没有）。
      // ★★★ 2026-10-31（主人实测：关掉三号的勾选，非 QQ 会话的 gain 也被移除了）——
      //   **只要有一个启动中的实例还勾着，gain_qq_tools 就必须在**。
      //   以前第 ① 步读的是 `managersOf()[0]`（通常是三号 standard），它一关就 return false，
      //   把 gain 整个摘掉 ⇒ 二号明明还开着，非 QQ 会话却没入口了。
      //   现在：遍历**所有实例**，任一勾选即 true（文件优先，config 兜底）。
      const optInByRoot = new Map<string, boolean>();
      const metaOn = (() => {
        let anyOn = false;
        try {
          for (const m of managersOf()) {
            const mm = m as unknown as { dataRoot?: string; cwd?: string; config?: { extMetaTool?: boolean; dataRoot?: string; cwd?: string } };
            let dr = String(mm.dataRoot ?? '').trim();
            if (!dr) { try { dr = dataRootOf(mm.config as never); } catch { dr = ''; } }
            let instOn: boolean | undefined;
            if (dr) {
              try {
                const o = JSON.parse(readFileSync(join(dr, '.qqbot', 'ext-meta-tool.json'), 'utf8')) as { on?: unknown };
                if (typeof o?.on === 'boolean') instOn = o.on;
              } catch { /* 没文件，看 config */ }
            }
            if (instOn === undefined) instOn = mm.config?.extMetaTool === true;
            if (dr && (!optInByRoot.has(dr) || instOn)) optInByRoot.set(dr, instOn);
            if (instOn) anyOn = true;
          }
        } catch { /* ignore */ }
        // 进程级热标记：只在"刚保存为开"时补一票（绝不能因为它是 false 就否定别的实例）
        try {
          if ((globalThis as unknown as { __qqbotExtMetaTool?: unknown }).__qqbotExtMetaTool === true) anyOn = true;
        } catch { /* ignore */ }
        return anyOn;
      })();
      // ★ 2026-10-28（主人急）：**无条件注册元工具** —— 它是个极轻的入口，本来就不该被任何开关挡住。
      //   "开了按需取用却连 gain_qq_tools 都看不到" 这种状态毫无意义：要么两个都有，要么两个都没有。
      ensureGainToolGlobal(globalCtx, gctx.logger, metaOn);
      // 实例清单：每个账号实例注册一份（tag = 人设 id）
      const insts: Array<{ tag: string; dataRoot: string; cwd: string }> = [];
      try {
        for (const m of managersOf()) {
          const mm = m as unknown as { config?: { preset?: string }; dataRoot?: string; cwd?: string };
          const tag = instanceTagOfManager(mm);
          if (tag && mm.dataRoot) insts.push({ tag, dataRoot: String(mm.dataRoot), cwd: String(mm.cwd ?? '') });
        }
      } catch { /* ignore */ }
      extGlobDiag('instances=' + insts.length + ' :: ' + insts.map((x) => x.tag).join(','));
      if (!insts.length) { extGlobDiag('FAIL 暂无实例'); extDiag('[extglob] 暂无实例, 跳过'); return; }
      const g = globalThis as unknown as { __qqbotExtToolsGlobal?: Map<string, () => void> };
      if (!g.__qqbotExtToolsGlobal) g.__qqbotExtToolsGlobal = new Map();
      const reg = g.__qqbotExtToolsGlobal;
      void reg;   // 2026-10-31：全局注册表已弃用（改 per-agent 注册），保留键名只为兼容。
      // 开关（默认开 = 按需取用）：关掉后回到"扩展工具全部全局注册"的旧行为
      // 2026-10-28（主人实测纠正）：默认**保持旧行为**（全部 expose:'all' 全局注册）。
      //   原因：第一版把默认值设成"按需取用"，结果元工具没注册上 => 所有会话一个扩展工具都没有
      //   （主人截图："怎么你改一下代码把自己的扩展工具都给不注册了"）。
      //   ⇒ 现在只有显式打开 extMetaTool 才进按需取用，默认一切照旧。
      const metaMode = metaOn;   // 与上面同一个口径（含 live 标记）
      (globalThis as unknown as { __qqbotExtMetaOn?: boolean }).__qqbotExtMetaOn = metaMode;
      extGlobDiag('metaMode=' + String(metaMode));
      // ── 阶段 1：先写入局部 nextIndex，所有异步扫盘完成后再原子替换 extToolIndex（消除半空窗口）──
      const nextIndex = new Map<string, ExtToolEntry>();
      for (const inst of insts) {
        let optIn = optInByRoot.get(inst.dataRoot);
        if (optIn === undefined) {
          try {
            const mp = join(inst.dataRoot, '.qqbot', 'ext-meta-tool.json');
            const o = existsSync(mp) ? (JSON.parse(readFileSync(mp, 'utf8')) as { on?: unknown }) : undefined;
            if (typeof o?.on === 'boolean') optIn = o.on;
          } catch { /* ignore */ }
          if (optIn === undefined) {
            try {
              for (const m of managersOf()) {
                const mm = m as unknown as { dataRoot?: string; config?: { extMetaTool?: boolean } };
                if (String(mm.dataRoot ?? '').trim() === inst.dataRoot) {
                  optIn = mm.config?.extMetaTool === true;
                  break;
                }
              }
            } catch { /* ignore */ }
          }
          optIn = optIn === true;
          optInByRoot.set(inst.dataRoot, optIn);
        }
        if (!optIn) { extGlobDiag('SKIP not-opted-in: ' + inst.tag); continue; }
        let loadRes: BoundedLoadResult;
        try {
          loadRes = await loadExtensionToolsBounded(inst.dataRoot, (gctx.logger ?? console) as Parameters<typeof loadExtensionTools>[1]);
        } catch {
          loadRes = { timedOut: false, defs: [] };
        }
        if (myGen !== extGlobalScanGen) {
          extGlobDiag('stale-scan-aborted gen=' + myGen + ' live=' + extGlobalScanGen);
          return;
        }
        if (loadRes.timedOut) {
          const kept = preservePrevInstanceIndex(inst.tag, nextIndex);
          extGlobDiag(`inst=${inst.tag} scan-timeout preservedPrev=${kept}`);
          continue;
        }
        const defs = loadRes.defs;
        const exposed = defs.filter((d) => d.expose === 'all');
        extGlobDiag('inst=' + inst.tag + ' defs=' + defs.length + ' exposeAll=' + exposed.length);
        for (const def of exposed) {
          // ⚠️ 工具名只允许 [a-zA-Z0-9_-]（LLM API 硬约束，2026-10-10 事故）
          const full = def.name + '__' + inst.tag;
          if (!/^[a-zA-Z0-9_-]+$/.test(full)) { extGlobDiag('SKIP illegal global name: ' + full); continue; }
          nextIndex.set(full, {
            full, tag: inst.tag, baseName: def.name,
            description: String(def.description ?? ''),
            def: def as never, inst,
          });
        }
      }
      if (myGen !== extGlobalScanGen) return;
      extToolIndex.clear();
      for (const [k, v] of nextIndex) extToolIndex.set(k, v);
      extGlobalScanCompleted = true;
      // ★★ 2026-10-31（主人要求）：**每个实例各自落一份清单**到自己的 dataRoot：
      //   `{dataRoot}/.qqbot/ext-tools-index.json`，只列**自己 tag** 的 expose:'all' 工具。
      //   用途：① 非 QQ 会话的 gain_qq_tools 读它来"看见能领什么"并现场注册；
      //         ② 重启后即使扫描还没跑，也能从文件读出名单。
      //   注意：注册行为与它无关（注册早已改成 per-agent，见 applyExtToolVisibility）。
      const lastToolsSigMap = ((globalThis as unknown as { __qqbotExtToolsSig?: Map<string, string> }).__qqbotExtToolsSig ??= new Map());
      for (const inst of insts) {
        if (!inst || !inst.dataRoot) continue;
        try {
          const f = join(inst.dataRoot, '.qqbot', 'ext-tools-index.json');
          const mine = [...extToolIndex.values()].filter((e) => e.tag === inst.tag);
          const toolsArr = mine.map((e) => ({
            full: e.full,
            tag: e.tag,
            baseName: e.baseName,
            description: String(e.description || '').slice(0, 200),
            dataRoot: (e.inst as { dataRoot?: string } | undefined)?.dataRoot,
            cwd: (e.inst as { cwd?: string } | undefined)?.cwd,
          }));
          const contentSig = JSON.stringify({ instance: inst.tag, dataRoot: inst.dataRoot, tools: toolsArr });
          if (lastToolsSigMap.get(f) === contentSig && existsSync(f)) {
            continue;
          }
          const payload = {
            updatedAt: new Date().toISOString(),
            instance: inst.tag,
            dataRoot: inst.dataRoot,
            note: "expose:'all' 扩展工具清单（本实例；供 gain_qq_tools 查询与现场注册）",
            tools: toolsArr,
          };
          mkdirSync(dirname(f), { recursive: true });
          writeFileSync(f, JSON.stringify(payload, null, 2), 'utf8');
          lastToolsSigMap.set(f, contentSig);
          extGlobDiag('清单已落盘: ' + f + ' (' + payload.tools.length + ' 件, ' + inst.tag + ')');
        } catch (e) {
          extGlobDiag('清单落盘失败(' + inst.tag + '): ' + ((e instanceof Error ? e.message : String(e)) || '').slice(0, 120));
        }
      }
      // ── 阶段 2：**先剪枝**（此时索引已完整）──────────────────────────
      //   ★ 2026-10-28（主人抓到抖动："新增 7 个 → 下个 step 又移除 7 个"）：
      //   以前是「循环里边扫描边注册」⇒ 注册发生时 deny 名单还不完整 ⇒ 模型先看到一步、下一步才被剪掉。
      //   现在顺序固定为 **扫描 → 剪枝 → 注册**：注册落地时 deny 已经就位，模型永远看不到那一步。
      extSeenForEach((c, tg, sid) => applyExtToolVisibility(c, tg, sid ? { sessionId: sid } : undefined));
      // ── 阶段 3：**不再全局注册**（2026-10-31 实测定论）──────────────
      //   实测对照：注册到 apply(ctx) 后 QQ 会话调不到（unknown tool），
      //   而 gain_qq_tools.enable 用 agent.ctx 注册**立刻可用**。
      //   ⇒ 注册一律走 per-agent（见 applyExtToolVisibility），这里只保留索引。
      void rootCtx; void toolsObj;
      extGlobDiag('index=' + extToolIndex.size + ' 可领取');
    } catch (e) {
      extGlobDiag('EXCEPTION ' + ((e instanceof Error ? e.message : String(e)) || '').slice(0, 200));
      extDiag('[extglob] 异常: ' + ((e instanceof Error ? e.message : String(e)) || '').slice(0, 160));
    } finally {
      if (extGlobalScanInflight === task && myGen === extGlobalScanGen) {
        extGlobalScanInflight = null;
        extGlobalScanStartedAt = 0;
      }
    }
  })();
  extGlobalScanInflight = task;
}

/** 单测专用内部辅助入口：向 extToolIndex 注入测试扩展并构造 gain_qq_tools 工具实例 */
export const _gainToolsTestHooks = {
  setIndex(entries: Array<{
    full: string;
    tag: string;
    baseName: string;
    description: string;
    inputSchema?: unknown;
    run?: (a: Record<string, unknown>, env: Record<string, unknown>) => unknown;
  }>): void {
    extToolIndex.clear();
    extGlobalScanCompleted = true;
    (globalThis as unknown as { __qqbotExtMetaOn?: boolean }).__qqbotExtMetaOn = true;
    for (const item of entries) {
      extToolIndex.set(item.full, {
        full: item.full,
        tag: item.tag,
        baseName: item.baseName,
        description: item.description,
        def: {
          name: item.baseName,
          description: item.description,
          inputSchema: item.inputSchema,
          run: item.run ?? (async () => ({ ok: true, msg: 'ok' })),
        },
        inst: { tag: item.tag, dataRoot: '', cwd: '' },
      });
    }
  },
  clearIndex(scanCompleted = false): void {
    extToolIndex.clear();
    extGlobalScanCompleted = scanCompleted;
  },
  resetScanThrottle(): void {
    lastExtGlobAt = 0;
  },
  isScanInflight(): boolean {
    return extGlobalScanInflight !== null;
  },
  simulateStaleScan(ageMs: number): void {
    extGlobalScanInflight = new Promise<void>(() => {});
    extGlobalScanStartedAt = Date.now() - ageMs;
    extGlobalScanGen += 1;
  },
  replaySeen(): void {
    extSeenForEach((c, tg, sid) => applyExtToolVisibility(c, tg, sid ? { sessionId: sid } : undefined));
  },
  makeGainTool(globalCtx: unknown): unknown {
    return makeGainTool(globalCtx);
  },
  formatToolParamsBrief,
  normalizeFlatParams,
  loadExtensionToolsBounded,
  preservePrevInstanceIndex,
};

/**
 * 从 agent 现算「当前模型服务商」—— 给扩展工具的 `env.provider` 用。
 *
 * 2026-11-14 加：`enabled(env)` 的 env 里本来就有 provider，但 `run(args, env)` 的 env
 *   一直缺（只有 cwd/manager/sender/...）⇒ 同一个扩展在"可见性判定"和"执行"两处
 *   拿到相反答案（有 Key 却判没 Key）。现在两处同源同口径。
 *
 * 顺序：`agent.session.requestContext()`（运行时真实路由）→ `agent.model.current()` → `''`。
 * 拿不到就返回空串，由扩展自己决定要不要保守处理。
 */
function providerFromAgent(agent: unknown): string {
  if (!agent || typeof agent !== 'object') return '';
  try {
    const rc = (agent as { session?: { requestContext?: () => { provider?: string } } })
      .session?.requestContext?.();
    if (rc?.provider) return String(rc.provider);
  } catch { /* ignore */ }
  try {
    const sel = (agent as { model?: { current?: () => { provider?: string } } }).model?.current?.();
    if (sel?.provider) return String(sel.provider);
  } catch { /* ignore */ }
  return '';
}

/** 取某作用域的 tools 服务：`ctx.tools` 在未声明 inject 时会抛，退化到 cordis 运行时 `ctx.get('tools')`。 */
function toolsOfScope(agentCtx: unknown): {
  restrict?: (f: unknown) => unknown;
  register?: (t: unknown) => unknown;
} | undefined {
  const c = agentCtx as { tools?: unknown; get?: (n: string) => unknown } | null;
  try {
    const t = c?.tools;
    if (t && typeof t === 'object') return t as { restrict?: (f: unknown) => unknown; register?: (t: unknown) => unknown };
  } catch { /* 未 inject 时读 ctx.tools 会抛 */ }
  try {
    const t = c?.get?.('tools');
    if (t && typeof t === 'object') return t as { restrict?: (f: unknown) => unknown; register?: (t: unknown) => unknown };
  } catch { /* ignore */ }
  return undefined;
}

/**
 * 按会话**实时剪枝**三个上下文工具的可见性（2026-10-09 起；2026-10-21 按 `dsh-computer-use` 的实测修）。
 *
 * 语义：**开了「无上下文模式 + 智能判断」**的会话 → 看得见那三个工具；
 * 否则该会话**连工具名都看不到**（模型清单里没有 = 零 token），而**注册表纹丝不动**。
 * 面板一改开关 → 下一次 pre-step（下一回合 / 下一 step）即生效。
 *
 * 2026-10-21 修两处（对齐 `dsh-plugins/dsh-computer-use/internal/schema-visibility.mjs`）：
 *   ① `ctx.tools` 在未 inject 时会抛 ⇒ 必须退化到 `ctx.get('tools')`，否则"剪枝"整段被 catch 吞掉；
 *   ② `restrict()` 的返回值是**函数**，释放必须走 {@link liftRestriction}。
 * 幂等：同一作用域状态没变化就直接 return，不重复设/撤 restriction（避免无谓变更通知与抖动）。
 */
/**
 * 扩展工具启停：用 per-scope restrict 剪枝（2026-10-24）
 *
 * 为什么不能只靠"扫描时跳过"：
 *   hotReloadChannelTools 的实现是 **重新 apply**（只注册新工具），
 *   而工具注册表按名字覆盖 —— **停用的工具因为这次没注册，就留在原地不动**。
 *   所以"关掉开关"对 AI 侧无效，必须显式让它不可见。
 *
 * DSH 自己的做法就是这个（见 session-manager 里 ensureContextToolsGlobal 那段注释）：
 *   工具全局注册一次、永不注销，再用 ctx.tools.restrict({ deny }) 按会话剪枝。
 *   我们照抄：停用的扩展工具名进 deny 列表。
 *
 * 幂等：restrict 返回 dispose；每次 apply 先撤销上一次的，再按当前 disabled 重挂。
 */
// ══════════════════════════════════════════════════════════════════════════
// 2026-10-28（主人定，对应 issue #26）：上下文/群管理工具改为**按 QQ 会话注册**
// ══════════════════════════════════════════════════════════════════════════
// 旧做法（2026-10-09 起）：「插件根作用域全局注册一次 + pre-step 逐会话 restrict deny」。
//   · 当初改成全局，是为了避开"每步先注销再重注册 → 工具表反复变动 → 宿主每步发
//     「工具已更新·移除/新增」"的抖动（那批通知还进上下文，纯烧 token）。
//   · 代价是：① 第一次 pre-step 之前，无关工作区的会话也能看到这四个名字；
//             ② `restrict` 只过滤**继承来的**工具，全局层本身就是泄漏源，剪枝只是事后补救。
//
// 现在照 `mountChannelTools` 的路子（**per-agent register**），配一个幂等状态机：
//   · 状态没变 → 一根手指都不动（不产生任何变更通知，同样不抖）；
//   · 状态变了 → 先撤旧的、再按新状态注册（面板一改开关，下一 step 生效）。
// 非 QQ 会话根本不经过这里 ⇒ 天生看不到，零窗口期、零 token。
const ctxScopeState = new WeakMap<object, { sig: string; disposers: Array<() => void> }>();

/**
 * 按会话同步「上下文压缩三件套 + QQ 群管理」的**注册状态**（幂等）。
 *
 * @param agentCtx 该 QQ 会话的 agent 作用域（`record.agentCtx` 或 `agent.ctx`）
 * @param opts.ctxTools   要不要 context_memo / context_compact / context_drop（跟「无上下文·智能判断」开关）
 * @param opts.groupAdmin 要不要 qq_group_admin（跟 groupAdmin.enabled）
 * @param opts.dataRoot   会话坐标（工具执行时反查数据根用）
 * @param opts.sessionKey 会话坐标（备忘类工具要求非空）
 *
 * 失败策略：拿不到 `tools.register` 或注册抛错时**不记状态**（写 `__retry`），下一次 pre-step 重试；
 * 绝不影响会话主流程。
 */
export function syncChannelScopedTools(
  agentCtx: unknown,
  opts: {
    ctxTools: boolean;
    groupAdmin: boolean;
    dataRoot?: string;
    sessionKey?: string;
    /** 当前配置（2026-11-26，issue #94）：用来判 qq_group_admin 的可见性 */
    config?: ImQQBotConfig;
  },
): void {
  try {
    if (!agentCtx || typeof agentCtx !== 'object') return;
    const key = agentCtx as object;
    // 会话坐标每次都刷新（工具执行时靠它定位数据根/会话）
    if (opts.dataRoot) {
      ctxEnvMap.set(key, { dataRoot: String(opts.dataRoot), sessionKey: String(opts.sessionKey ?? '') });
    }
    // ★ 2026-11-26（审核 R2 同类坑）：sig 只有两位时，新增的判定维度改了它也不会变
    //   ⇒ `if (st.sig === sig) return` 直接跳过 ⇒ 静默不生效。把可见性也并进来。
    // ★ 复审 A 的防御：**不影响 want 的维度不要进 sig**。
    //   groupAdmin 关着时 want 本来就不含 qq_group_admin，此时若 qunVisible 仍随配置变化，
    //   任何一处漏传 config 的调用点都会算出不同 sig → 每 step 抖动。
    const qunVisible = opts.groupAdmin && !toolVisible('qq_group_admin', 'group', opts.config) ? '0' : '1';
    const sig = `${opts.ctxTools ? '1' : '0'}${opts.groupAdmin ? '1' : '0'}${qunVisible}`;
    const st = ctxScopeState.get(key);
    if (st && st.sig === sig) return;   // 状态一致 → 不动（这是"不抖"的关键）

    const toolsObj = toolsOfScope(agentCtx);
    const reg = toolsObj?.register;
    if (!toolsObj || typeof reg !== 'function') {
      traceToolReg('[scoped-tool] 拿不到 tools.register，跳过（下次再试）');
      return;
    }

    // 先撤旧的（换开关后不能叠加）
    if (st) for (const d of st.disposers) { try { d(); } catch { /* ignore */ } }

    // ★ 2026-11-26（issue #94 / 审核 P1-2）：qq_group_admin 是**最像群治理**的工具
    //   （描述很长，每轮都占 context），以前只受 groupAdmin.enabled 管，
    //   用户把 visibility.tools.classes.group 关掉它还在。现在两者都要过。
    const want = [
      ...(opts.ctxTools ? ctxToolsRef() : []),
      ...(opts.groupAdmin && qunVisible === '1' ? qunAdminRef() : []),
    ];
    const disposers: Array<() => void> = [];
    for (const t of want) {
      try {
        const d = reg.call(toolsObj, t);
        if (typeof d === 'function') disposers.push(d as () => void);
      } catch { /* 单个工具失败不影响其它 */ }
    }
    // 全成功才认这个 sig；否则标 __retry，下一 step 重来
    const okAll = disposers.length === want.length;
    ctxScopeState.set(key, { sig: okAll ? sig : `__retry-${sig}`, disposers });
    traceToolReg(
      `[scoped-tool] 按会话注册 ctx=${opts.ctxTools ? 1 : 0} groupAdmin=${opts.groupAdmin ? 1 : 0} qunVisible=${qunVisible}`
      + ` want=${want.length} ok=${disposers.length}`
      + ` dataRoot=${String(opts.dataRoot ?? '')} sk=${String(opts.sessionKey ?? '')}`,
    );
  } catch (e) {
    traceToolReg('[scoped-tool] 异常: ' + String((e as Error)?.message ?? e).slice(0, 160));
  }
}
