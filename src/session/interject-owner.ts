/**
 * interject-owner.ts — 合成消息即时插话的「可选主人身份」校验与公共回合状态机（2026-12-18）
 *
 * 统一服务 `SessionManager.interjectToPeer`、`ext-capabilities.appendInterject` 与 `outboundExtCaps.appendInterject`，
 * 避免三处复制同一套回合状态切换逻辑导致漂移：
 *   1. 主人身份（fail-closed）：默认 `asOwner !== true` 不赋予主人身份；`asOwner === true` 仅接受本实例主人白名单
 *      （缺省取 `owners[0]`，显式 `ownerOpenid` 必须在白名单内），空白名单或非法 ID 拒绝返回 `false`，且绝不修改 `panelTurnAuthorized`。
 *   2. 判忙红线：严格只认 `turnDispatched === true`（宿主已真正发车）；对 `turnActive === true && !turnDispatched`
 *      的「入站预占位 await 窗口」严禁调用 `steer`（否则会在空闲宿主上抢跑幽灵回合、导致入站跳过身份/面板授权绑定）：
 *      · 无 `ownerId` 且支持 `inject` → 走 `agent.inject`（等待入站回合首步领取，不置 `turnDispatched`）；
 *      · 请求 `asOwner` 或无 `inject` → fail-closed 拒绝，避免抢跑或丢失主人身份。
 *   3. 异常回滚：若宿主 `steer` / `inject` / `followup` 同步抛错，立即恢复修改前的回合状态，绝不残留错误的主人归属。
 *   4. 降级保真：若宿主忙碌且既无 `steer` 也无 `inject`、只能退回 `followup`（排下一回合），请求 `asOwner` 时明确拒绝，
 *      防止当前回合结束后清空 `turnSenderId` 导致主人身份静默丢失。
 */
import { normalizeOwners } from './web-direct.js';
import { healStuckTurn, markTurnDispatched } from './turn-activity.js';

export interface InterjectOptions {
  /**
   * 是否以主人身份插话（默认 `false`）：
   * - `true`：绑定白名单主人 openid 到本回合 `turnSenderId`（`env.user.isOwner === true`），
   *   **不**授予 `panelTurnAuthorized`（面板管理仍走独立单回合授权）。
   * - `false` / 省略：不赋予主人身份（空闲起新回合清 `turnSenderId`，忙回合不改写现有归属）。
   */
  asOwner?: boolean;
  /** 可选指定白名单内的某位主人 openid（仅在 `asOwner: true` 时生效；省略时默认取 `owners[0]`） */
  ownerOpenid?: string;
}

export type ResolvedInterjectOwner =
  | { ok: true; ownerId: string | undefined }
  | { ok: false; reason: string };

export function normalizeOwnerList(owners: readonly unknown[] | undefined): string[] {
  const cleaned = normalizeOwners(owners);
  const out: string[] = [];
  for (const s of cleaned) {
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

export function resolveInterjectOwner(
  owners: readonly unknown[] | undefined,
  opts?: InterjectOptions,
): ResolvedInterjectOwner {
  if (opts?.asOwner !== true) return { ok: true, ownerId: undefined };
  const list = normalizeOwnerList(owners);
  if (opts.ownerOpenid !== undefined) {
    const want = String(opts.ownerOpenid ?? '').trim();
    if (!want || !list.includes(want)) {
      return { ok: false, reason: `指定的 ownerOpenid(${want || '空'}) 不在主人白名单中` };
    }
    return { ok: true, ownerId: want };
  }
  if (list.length === 0) {
    return { ok: false, reason: '未配置主人白名单（groupAdmin.owners 为空），无法以主人身份插话' };
  }
  return { ok: true, ownerId: list[0] };
}

export interface InterjectAgentLike {
  steer?: (m: unknown) => void;
  inject?: (m: unknown) => void;
  followup?: (m: unknown) => void;
}

export interface InterjectRecordLike {
  sessionId?: string;
  turnActive?: boolean;
  turnActiveAt?: number;
  turnDispatched?: boolean;
  turnSenderId?: string;
  panelTurnAuthorized?: boolean;
  turnOrigin?: 'qq' | 'external';
  interjectLifted?: boolean;
  turnStartAt?: number;
  lastInboundAt?: number;
  lastActivity?: number;
}

export type InterjectExecResult =
  | { ok: true; mode: 'steer' | 'inject' | 'followup' | 'pre-dispatch-inject'; hostBusy: boolean }
  | { ok: false; reason: string };

/**
 * 统一的即时插话执行器（带预占位窗口保护、异常快照回滚、可选解除 webTurnSilent 与 asOwner 降级保真）。
 */
export function executeInterjectOnRecord(params: {
  agent: InterjectAgentLike;
  record?: InterjectRecordLike;
  message: unknown;
  ownerId?: string;
  clearWebDirectTurn?: (sid: string | undefined) => void;
  /** true = QQ 侧合成消息插入运行中的 Web 回合时同步置 `interjectLifted=true`（纯出站反馈应传 false） */
  liftWebTurnSilent?: boolean;
}): InterjectExecResult {
  const { agent, record, message, ownerId, clearWebDirectTurn, liftWebTurnSilent } = params;
  if (record) healStuckTurn(record as never);

  const hostBusy = record?.turnDispatched === true;
  const inPreDispatchWindow = !hostBusy && record?.turnActive === true;

  // ① 入站预占位 await 窗口（turnActive=true && turnDispatched=false）：
  //    宿主 driver 此时仍空闲，inbound 即将完成装配并绑定发起人身份与面板授权。
  //    严禁调 steer 抢跑开幽灵回合；无 ownerId 时走 inject 交给即将启动的回合首步领取，有 ownerId 时 fail-closed 拒绝。
  if (inPreDispatchWindow) {
    if (ownerId) {
      return { ok: false, reason: '入站回合正在装配中，暂不抢跑以主人身份插话' };
    }
    if (typeof agent.inject === 'function') {
      try {
        agent.inject(message);
        if (record) record.lastActivity = Date.now();
        return { ok: true, mode: 'pre-dispatch-inject', hostBusy: false };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    }
    return { ok: false, reason: '入站回合正在装配中且 agent 无 inject 能力' };
  }

  // 快照：确保宿主同步抛错时完整回滚，绝不残留被修改的 turnSenderId / turnOrigin 等状态
  const snap = record
    ? {
        turnSenderId: record.turnSenderId,
        panelTurnAuthorized: record.panelTurnAuthorized,
        turnOrigin: record.turnOrigin,
        interjectLifted: record.interjectLifted,
        turnStartAt: record.turnStartAt,
        lastInboundAt: record.lastInboundAt,
      }
    : undefined;
  const rollback = (): void => {
    if (!record || !snap) return;
    record.turnSenderId = snap.turnSenderId;
    record.panelTurnAuthorized = snap.panelTurnAuthorized;
    record.turnOrigin = snap.turnOrigin;
    record.interjectLifted = snap.interjectLifted;
    record.turnStartAt = snap.turnStartAt;
    record.lastInboundAt = snap.lastInboundAt;
  };
  const bindIdleNewTurn = (now: number): void => {
    if (!record) return;
    record.turnSenderId = ownerId;
    record.panelTurnAuthorized = false;
    record.turnOrigin = 'qq';
    record.interjectLifted = false;
    record.turnStartAt = now;
  };
  const applyBusyMeta = (): void => {
    if (!record) return;
    if (ownerId) record.turnSenderId = ownerId;
    if (liftWebTurnSilent && record.turnOrigin !== 'qq') {
      // 仅置 interjectLifted=true 解除 webTurnSilent，不刷新 lastInboundAt（该字段严格仅记录真实 QQ 入站时间）
      record.interjectLifted = true;
    }
  };

  // ② 优先 agent.steer（忙时插进下一步，闲时立刻开新回合）
  if (typeof agent.steer === 'function') {
    const now = Date.now();
    try {
      if (!hostBusy) bindIdleNewTurn(now);
      else applyBusyMeta();
      agent.steer(message);
      if (record) {
        if (!hostBusy) {
          try { clearWebDirectTurn?.(record.sessionId); } catch { /* ignore */ }
        }
        markTurnDispatched(record as never, now, { refresh: !hostBusy });
        record.lastActivity = now;
      }
      return { ok: true, mode: 'steer', hostBusy };
    } catch (err) {
      rollback();
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  // ③ 无 steer 且宿主确实忙碌 → agent.inject（插进当前回合下一步）
  if (hostBusy && typeof agent.inject === 'function') {
    const now = Date.now();
    try {
      applyBusyMeta();
      agent.inject(message);
      if (record) record.lastActivity = now;
      return { ok: true, mode: 'inject', hostBusy: true };
    } catch (err) {
      rollback();
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  // ④ 退回 agent.followup
  if (typeof agent.followup === 'function') {
    // 若宿主忙碌只能排下一回合，当前回合结束后会清 turnSenderId，无法兑现 asOwner → 明确拒绝
    if (hostBusy && ownerId) {
      return { ok: false, reason: '当前回合忙碌且宿主仅支持 followup，无法为排队消息绑定主人身份' };
    }
    const now = Date.now();
    try {
      if (!hostBusy) bindIdleNewTurn(now);
      agent.followup(message);
      if (record) {
        if (!hostBusy) {
          try { clearWebDirectTurn?.(record.sessionId); } catch { /* ignore */ }
        }
        markTurnDispatched(record as never, now, { refresh: !hostBusy });
        record.lastActivity = now;
      }
      return { ok: true, mode: 'followup', hostBusy };
    } catch (err) {
      rollback();
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  return { ok: false, reason: 'agent 不支持 steer / inject / followup' };
}
