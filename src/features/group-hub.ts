/**
 * group-hub.ts — 群组管理器(Group Hub, M2, 2026-09-09)
 *
 * 需求(主人拍板): dock 把某"会话"设为群组管理器 → 该机器人各群的群事件
 * (入群申请 / 新成员加入 / 机器人被拉群)汇总注入那一个会话, 主人一处看全部。
 *
 * 注入姿势(主人指正 + 底层考证, 见用户级记忆"agent 消息 API 语义"):
 *   - **LLM 回合进行中严禁 session.append** —— 会把 tool_calls↔tool 结果拆散/污染组包,
 *     聊天记录坏(历史事故 INVALID_REQUEST insufficient tool messages)。
 *   - 安全序列 = agent.whenIdle() 等回合空闲(空闲立即返回) → session.append('user/message',
 *     createUserMessage source.kind='user', {surfaceOp:'append'})(web 流可见、不唤醒、
 *     等效"用户发消息后点停止")。宿主 agent 无 whenIdle → 降级 agent.inject(回合安全, 不唤醒);
 *     两者都无/等超时 → 放弃并返回原因(不硬塞)。
 *
 * 事件源(gateway/bootstrap rawEvent 分发, 见 group-join-request.ts 的 GROUP_JOIN_REQUEST):
 *   - GROUP_JOIN_REQUEST(intent 1<<24, 需 watchJoinRequests 订阅) → group-join-request.ts 处理,
 *     本模块负责 hub 转发;
 *   - GROUP_MEMBER_ADD(同 intent 1<<24): 新成员入群 → 记成员台账 + hub;
 *   - GROUP_ADD_ROBOT(intent 1<<25, 基础订阅): 机器人被拉进群 → 记群台账 + hub。
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { markTurnDispatched, healStuckTurn } from '../session/turn-activity.js';
import { dataRootOf, stickerDirOf } from '../gateway/data-root.js';
import type { ImQQBotConfig } from '../config.js';
import type { Logger } from '../types.js';
import type { SessionManager } from '../session/index.js';
import { skipSilentAppend } from '../session/surface-guard.js';
import { appendGroupMember, appendLedger, lookupGroupMemberName, removeGroupMemberAsync } from './chat-ledger.js';
import { loadBotSelf, saveBotSelf } from './bot-avatar.js';
import { cleanInboundText } from '../shared/mention-clean.js';

/**
 * 群成员在途操作生命周期令牌表：
 * 为每个仍在等待 getUserInfo 或等待异步删盘的成员操作保留不会被容量淘汰的令牌；
 * 同成员发生新的入群/退群事件时，立刻作废其旧令牌；操作结束或取消后释放，内存严格与在途数成正比。
 */
interface MemberLifecycleToken {
  valid: boolean;
}
const activeMemberTokens = new Map<string, Set<MemberLifecycleToken>>();

function acquireMemberLifecycleToken(
  dataDir: string,
  gid: string,
  mid: string,
): { isValid: () => boolean; release: () => void } {
  const key = `${dataDir}\u0000${gid}\u0000${mid}`;
  const prevSet = activeMemberTokens.get(key);
  if (prevSet) {
    for (const old of prevSet) old.valid = false;
    prevSet.clear();
  }
  const tok: MemberLifecycleToken = { valid: true };
  const set = prevSet ?? new Set<MemberLifecycleToken>();
  set.add(tok);
  activeMemberTokens.set(key, set);
  let released = false;
  return {
    isValid: () => tok.valid,
    release: () => {
      if (released) return;
      released = true;
      set.delete(tok);
      if (set.size === 0 && activeMemberTokens.get(key) === set) {
        activeMemberTokens.delete(key);
      }
    },
  };
}

/** 等待回合空闲的最长时间(宿主 whenIdle 正常秒回; 超时按 busy 放弃, 防止事件处理挂起) */
const IDLE_WAIT_MS = 8_000;

export interface HubNotice {
  /** 事件类型(文案前缀/分类用) */
  kind:
    | 'join_request'
    | 'member_add'
    | 'add_robot'
    | 'del_robot'
    | 'member_remove'
    | 'msg_reject'
    | 'msg_receive'
    | 'member_role_change'
    | 'bot_permission_change'
    | 'bot_recv_scope_change';
  /** 群 openid */
  gid: string;
  /** 群内成员/操作者 openid(有则给) */
  memberOpenid?: string;
  /** 昵称(join_request 有 username; member_add 事件不带) */
  name?: string;
  /** 额外说明(申请来源/验证/风险等) */
  extra?: string;
  /** member_remove 专用：本地名单删除尚未立即落盘、已进入延迟重试队列时为 true */
  removalPending?: boolean;
}

function tail(id: string | undefined, n = 6): string {
  return id && id.length > n ? '…' + id.slice(-n) : (id ?? '');
}

/**
 * 回合安全地把一条"模拟用户消息"append 进目标会话(web 流可见、不唤醒、不坏记录)。
 * 优先级: ①agent.whenIdle() 空闲后 session.append; ②无 whenIdle 时 agent.inject(宿主回合安全)。
 * @returns 'ok' | 'no-agent' | 'no-append' | 'busy' | 'fail'
 */
export async function safeAppendUserMessage(
  agent: unknown,
  text: string,
  logger: Logger,
): Promise<'ok' | 'no-agent' | 'no-append' | 'busy' | 'fail'> {
  if (!agent) return 'no-agent';
  const a = agent as {
    whenIdle?: () => Promise<void>;
    inject?: (m: unknown) => void;
    session?: { append?: (type: string, data: unknown, opts?: { surfaceOp?: string }) => unknown };
  };
  let msg: unknown;
  try {
    msg = createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    });
  } catch {
    return 'fail';
  }
  // ① 等回合空闲再 append(主人硬约束: 回合中 append 坏记录)
  // ★ 2026-10-06: 人设未落盘的会话【不能】静默 append（会报废整份会话日志，见
  //   session/surface-guard.ts）。跳过时自然落到下面 ② 的宿主 inject 排队路径 ——
  //   那是回合内安全的，而且不唤醒。
  if (a.session && typeof a.session.append === 'function' && !skipSilentAppend(a, logger, 'group-hub')) {
    if (typeof a.whenIdle === 'function') {
      let idle = false;
      try {
        await Promise.race([
          a.whenIdle().then(() => { idle = true; }),
          new Promise((resolve) => setTimeout(resolve, IDLE_WAIT_MS)),
        ]);
      } catch { /* whenIdle 异常按未空闲处理 */ }
      if (!idle) {
        // 回合未在等待窗口内空闲: 降级宿主 inject 排队(回合安全, 不唤醒), 而不是放弃丢消息。
        // inject = send(msg,'next-step',wakeup:false) → 排队到下一次 pre-step 组包, 不拆 tool_calls。
        logger.warn?.('[group-hub] 回合未空闲, 降级 inject 排队(避免坏记录且不丢消息)');
        if (typeof a.inject === 'function') {
          try {
            a.inject(msg);
            return 'ok';
          } catch (err) {
            logger.warn?.(`[group-hub] inject 兜底失败: ${err instanceof Error ? err.message : String(err)}`);
            return 'fail';
          }
        }
        return 'busy';
      }
    }
    try {
      a.session.append('user/message', msg, { surfaceOp: 'append' });
      return 'ok';
    } catch (err) {
      logger.warn?.(`[group-hub] session.append 失败: ${err instanceof Error ? err.message : String(err)}`);
      return 'fail';
    }
  }
  // ② 宿主回合安全注入(无 session.append 能力时)
  if (typeof a.inject === 'function') {
    try {
      a.inject(msg);
      return 'ok';
    } catch { return 'fail'; }
  }
  return 'no-append';
}

/**
 * 群事件 → 群组管理器会话(hub)注入。hubSessionId 空/hubNotify=false → 'no-hub'。
 * 会话寻址: manager.findBySessionId(hubSessionId)(宿主 QQ 会话 record, fork 后仍为当前 id)。
 * @returns 'ok' | 'no-hub' | 'no-session' | 其它见 safeAppendUserMessage
 */
export async function notifyGroupHub(
  manager: SessionManager,
  config: ImQQBotConfig,
  logger: Logger,
  ev: HubNotice,
): Promise<string> {
  const ga = config.groupAdmin;
  if (!ga?.hubNotify || !ga.hubSessionId) return 'no-hub';
  try {
    const kindLabel: Record<HubNotice['kind'], string> = {
      join_request: '入群申请',
      member_add: '新成员入群',
      add_robot: '机器人被拉入群',
      del_robot: '机器人被移出群',
      member_remove: '群成员退群',
      msg_reject: '群关闭主动消息',
      msg_receive: '群开启主动消息',
      member_role_change: '群成员身份变更',
      bot_permission_change: '机器人管理权限变更',
      bot_recv_scope_change: '机器人收消息范围变更',
    };
    const lines = [`【群管·${kindLabel[ev.kind]}】群 ${ev.gid}`];
    if (ev.kind === 'join_request') {
      lines.push(`申请人: ${ev.name ?? '(未知昵称)'}(${tail(ev.memberOpenid)})`);
      if (ev.extra) lines.push(ev.extra);
      lines.push('可回复我处理(如: 查看入群申请 / 通过 / 拒绝)');
    } else if (ev.kind === 'member_add') {
      lines.push(`新成员 openid: ${ev.memberOpenid ?? '(未知)'}${ev.extra ? ' · ' + ev.extra : ''}`);
    } else if (ev.kind === 'add_robot') {
      lines.push(`操作者: ${tail(ev.memberOpenid)}${ev.extra ? ' · ' + ev.extra : ''}`);
      lines.push('群台账已自动登记, 之后该群消息会持续累积。');
    } else if (ev.kind === 'del_robot') {
      lines.push(`操作者: ${tail(ev.memberOpenid)}${ev.extra ? ' · ' + ev.extra : ''}`);
      lines.push('已标记该群为已退群状态，该群定时任务将自动跳过。');
    } else if (ev.kind === 'member_remove') {
      lines.push(`退群成员 openid: ${ev.memberOpenid ?? '(未知)'}${ev.extra ? ' · ' + ev.extra : ''}`);
      lines.push(ev.removalPending ? '本地群成员名单清理已入队，待写流刷盘后完成。' : '已从本地群成员名单移除。');
    } else if (ev.kind === 'msg_reject') {
      lines.push(`操作者: ${tail(ev.memberOpenid)}${ev.extra ? ' · ' + ev.extra : ''}`);
      lines.push('已标记该群关闭主动消息，该群定时任务将自动跳过。');
    } else if (ev.kind === 'msg_receive') {
      lines.push(`操作者: ${tail(ev.memberOpenid)}${ev.extra ? ' · ' + ev.extra : ''}`);
      lines.push('已恢复该群主动消息状态。');
    } else {
      if (ev.extra) lines.push(ev.extra);
      else lines.push(`相关成员: ${ev.name ? `${ev.name}(${tail(ev.memberOpenid)})` : tail(ev.memberOpenid)}`);
    }
    const text = lines.join('\n');
    // ① 本插件 QQ 会话表(宿主 QQ 会话 record)
    const rec = manager.findBySessionId(ga.hubSessionId);
    if (rec) {
      const r = await safeAppendUserMessage(rec.agent, text, logger);
      logger.info(`[group-hub] ${ev.kind} → hub(${ga.hubSessionId.slice(0, 8)}…) ${r}`);
      return r;
    }
    // ② 宿主全局 registry(web/hub 非 QQ 会话) —— 2026-09-11 修复:
    //    之前只走 findBySessionId, hub 会话若在 QQ 会话表"未创建"则注入失败,
    //    事件驱动(GROUP_JOIN_REQUEST)就会 fallback 到"申请所在群群内提醒",
    //    导致「普通群」的 web 会话也收到【入群申请】(主人实测不一致)。
    //    与 wakeSessionAgent 同款三级 fallback: hub 注入成功即不再打扰普通群。
    const host = manager.findHostAgent(ga.hubSessionId);
    if (host) {
      const r = await safeAppendUserMessage(host.agent, text, logger);
      logger.info(`[group-hub] ${ev.kind} → hub-host(${ga.hubSessionId.slice(0, 8)}…) ${r}`);
      return r;
    }
    const resumed = await manager.resumeHostAgent(ga.hubSessionId);
    if (resumed) {
      const r = await safeAppendUserMessage(resumed.agent, text, logger);
      logger.info(`[group-hub] ${ev.kind} → hub-resumed(${ga.hubSessionId.slice(0, 8)}…) ${r}`);
      return r;
    }
    logger.warn?.(`[group-hub] hub 会话未找到且无法恢复: ${ga.hubSessionId.slice(0, 8)}…(该会话可能已重建/换绑, 请在 dock 重新设置)`);
    return 'no-session';
  } catch (err) {
    logger.warn?.(`[group-hub] 转发异常: ${err instanceof Error ? err.message : String(err)}`);
    return 'fail';
  }
}

/**
 * 判断某 scope/peer 是否就是群组管理器(hub)会话绑定的目标(2026-09-11):
 * 事件/poll 通知申请所在群前调用——申请群即 hub 群时, hub 注记已覆盖,
 * 再对同一会话 notifyGroup/wakeGroup 就是重复。返回 true=应跳过。
 */
export async function isHubPeerOf(
  manager: SessionManager,
  config: ImQQBotConfig,
  scope: 'group' | 'c2c',
  peerId: string,
): Promise<boolean> {
  const hubId = config.groupAdmin?.hubSessionId?.trim();
  if (!hubId || scope !== 'group') return false;
  try {
    // ① QQ 会话表: hub record 的 peer 就是申请群
    const hubRec = manager.findBySessionId(hubId);
    if (hubRec && hubRec.scope === 'group' && hubRec.peerId === peerId) return true;
    // ② 确定性派生: 申请群的 sessionId 就是 hub 会话 id(如 8DBA 群 ↔ hub 65279bec 同源)
    if (manager.sessionIdFor('group', peerId) === hubId) return true;
  } catch { /* 判定失败默认 false(保守: 宁可有提示不静默丢) */ }
  return false;
}

type WakeableAgent = {
  steer?: (m: unknown) => unknown;
  followup?: (m: unknown) => unknown;
};

/**
 * 优先走宿主原生 `agent.steer(msg)`（`target='next-step', wakeup=true`）：
 * - 目标空闲时立刻开回合唤醒；
 * - 目标正在跑长回合大步骤时，直接在下一个 step 边界插话消费，不再卡在下一回合排队区。
 * 旧宿主无 `steer` 或 `steer` 异常时平滑回退 `followup`。
 */
async function deliverWakeMessage(
  a: WakeableAgent,
  msg: unknown,
  logger?: Logger,
): Promise<'steer' | 'followup' | null> {
  if (typeof a.steer === 'function') {
    try {
      await Promise.resolve(a.steer(msg));
      return 'steer';
    } catch (err) {
      logger?.warn?.(`[group-hub] agent.steer 失败，回落 followup: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (typeof a.followup === 'function') {
    await Promise.resolve(a.followup(msg));
    return 'followup';
  }
  return null;
}

/**
 * 唤醒指定会话的 LLM: 把 text 作为"用户消息"经 `steer`（忙时插话、空闲唤醒；旧宿主回退 `followup`）投递给该会话的 agent,
 * AI 即可在下一个 step 边界（或立刻开回合）主动处理。可用于 hub 轮询唤醒, 也可跨会话发送+唤醒(工具用)。
 * @returns 'ok' | 'no-session' | 'no-followup' | 'fail'
 */
export async function wakeSessionAgent(
  manager: SessionManager,
  sessionId: string,
  logger: Logger,
  text: string,
): Promise<string> {
  if (!sessionId) return 'no-session';
  try {
    let msg: unknown;
    try {
      msg = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      });
    } catch {
      return 'no-followup';
    }
    // ① 本插件会话表(QQ 会话): 走完整语义(lastInboundAt/turnActive + steer/followup)
    const rec = manager.findBySessionId(sessionId);
    if (rec) {
      const a = rec.agent as WakeableAgent;
      if (typeof a.steer !== 'function' && typeof a.followup !== 'function') return 'no-followup';
      // 与 QQ 入站唤醒同语义(inbound.ts L203-206): 置回合活跃 + steer 插话/唤醒
      rec.lastInboundAt = Date.now();
      // ★ 2026-12-06（CodeRabbit 第六轮 Minor）：先做卡死自愈；若本就处于忙碌回合，
      //   传 `{ refresh: false }` 不刷新 turnActiveAt，避免后台反复唤醒把卡死会话的自愈无限推迟。
      if (healStuckTurn(rec as never)) {
        logger.warn(`[group-hub] 卡死回合标记已自愈(${sessionId.slice(0, 8)}…)`);
      }
      // ★ 2026-12-06（CodeRabbit 第九轮 Major）：按宿主真实发车标记 `turnDispatched` 判忙，
      //   而非预置的 `turnActive` —— 防止在 inbound.ts 的 `await callWakeHooks` 窗口抢跑时误继承主人身份。
      const hostBusy = rec.turnDispatched === true;
      if (!hostBusy) rec.turnSenderId = undefined; // 后台轮询/系统唤醒不赋予主人身份
      const via = await deliverWakeMessage(a, msg, logger);
      if (!via) return 'no-followup';
      markTurnDispatched(rec as never, Date.now(), { refresh: !hostBusy });
      logger.info(`[group-hub] 唤醒 agent(${sessionId.slice(0, 8)}…, via=${via}) ok`);
      return 'ok';
    }
    // ② 宿主全局 registry(web/hub 等非 QQ 会话): 进程内活 agent → 优先 steer 插话/唤醒
    const host = manager.findHostAgent(sessionId);
    if (host) {
      const a = host.agent as WakeableAgent;
      const via = await deliverWakeMessage(a, msg, logger);
      if (!via) return 'no-followup';
      logger.info(`[group-hub] 唤醒宿主 agent(${sessionId.slice(0, 8)}…, via=${via}) ok`);
      return 'ok';
    }
    // ③ 宿主持久化恢复(重启后唤起): 会话持久化在宿主, resume 拉回内存再 steer/followup
    //    —— 与入站 getOrCreate 的 resume 路径同源: 重启后第一条消息就是这么唤起对话的
    const resumed = await manager.resumeHostAgent(sessionId);
    if (resumed) {
      const a = resumed.agent as WakeableAgent;
      const via = await deliverWakeMessage(a, msg, logger);
      if (!via) return 'no-followup';
      logger.info(`[group-hub] resume+唤醒 agent(${sessionId.slice(0, 8)}…, via=${via}) ok`);
      return 'ok';
    }
    logger.warn?.(`[group-hub] 会话未找到且无法恢复(唤醒): ${sessionId.slice(0, 8)}…`);
    return 'no-session';
  } catch (err) {
    logger.warn?.(`[group-hub] 唤醒异常: ${err instanceof Error ? err.message : String(err)}`);
    return 'fail';
  }
}

/**
 * 唤醒群组管理器会话的 LLM(轮询用): 把待审批摘要 followup 给 hub 会话的 agent,
 * AI 开回合即可主动处理(查列表/按主人指令批拒)。不依赖普通群会话。
 * @returns 'ok' | 'no-hub' | 'no-session' | 'no-followup'
 */
export async function wakeHubAgent(
  manager: SessionManager,
  config: ImQQBotConfig,
  logger: Logger,
  text: string,
): Promise<string> {
  const ga = config.groupAdmin;
  if (!ga?.hubSessionId) return 'no-hub';
  return wakeSessionAgent(manager, ga.hubSessionId, logger, text);
}

/** GROUP_MEMBER_ADD: 新成员入群 → 记成员台账(事件无 username, 只落 openid)+ hub 通知 */
export async function handleGroupMemberAddEvent(
  data: unknown,
  opts: { config: ImQQBotConfig; logger: Logger; manager: SessionManager },
): Promise<boolean> {
  const { config, logger, manager } = opts;
  const ev = (data ?? {}) as { group_openid?: string; member_openid?: string; user_openid?: string; timestamp?: number };
  const gid = ev.group_openid;
  const mid = ev.member_openid;
  if (!gid || !mid) {
    logger.warn?.(`[group-hub] member_add 事件缺字段: ${JSON.stringify(ev).slice(0, 200)}`);
    return false;
  }
  const dataDir = joinDataDir(config);
  const memberToken = acquireMemberLifecycleToken(dataDir, gid, mid);
  // 本地成员兜底名单与群消息同源: 记一条(名字留空, 之后群内发言会补上)
  try {
    appendGroupMember(dataDir, { ts: Date.now(), gid, mid, name: undefined });
  } catch { /* 台账失败不阻断 */ }
  // ★ 2026-11-17：用官方 `GET /v2/users/{openid}/info` 补一次名字。
  //   官方成员列表（listMembers）还在内邀中，所以以前一个人必须**在群里发过言**
  //   才会有名字；这个新接口只要 openid 就能查 username，于是入群即可补全。
  //   之后他若改名，**发一次言台账就会更新**（读端后者覆盖前者），不用再管。
  try {
    const ga = manager.groupAdmin ?? manager.mediaApi;
    if (ga) {
      // ★ 2026-11-17 CodeRabbit：加**有界等待**。
      //   `GroupAdminClient.call` 里的 fetch 没设 signal/超时，官方接口要是迟迟不回，
      //   这里会把入群通知一起拖住（补名字只是附加信息，不该阻塞主链）。
      //   3 秒拿不到就当没有，通知照常发。
      const r = await Promise.race([
        ga.getUserInfo(mid),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 3000)),
      ]);
      if (r === undefined) {
        logger.debug?.(`[group-hub] member_add 查名字超时(3s)，跳过: ${mid}`);
      }
      // 若等待 getUserInfo 期间同一成员已触发退群或新一轮入群，跳过旧查询回写，防复活已退群成员
      if (!memberToken.isValid()) {
        logger.debug?.(`[group-hub] member_add 补资料取消（成员代次已变更，可能已退群）: ${mid}`);
      } else {
        const userData = r && r.ok === true ? (r.data as { username?: string; avatar?: string } | undefined) : undefined;
        const nm = cleanInboundText(userData?.username).trim();
        const avatar = typeof userData?.avatar === 'string' && userData.avatar.trim() ? userData.avatar.trim() : undefined;
        if (nm || avatar) {
          appendGroupMember(dataDir, {
            ts: Date.now(),
            gid,
            mid,
            ...(nm ? { name: nm } : {}),
            ...(avatar ? { avatar } : {}),
          });
          logger.debug?.(`[group-hub] member_add 补资料: ${mid} → ${nm || '(无昵称)'}${avatar ? ' +avatar' : ''}`);
        } else if (r !== undefined) {
          logger.debug?.(`[group-hub] member_add 查名字无结果: ${mid} :: ${JSON.stringify((r as { err?: unknown })?.err ?? '').slice(0, 160)}`);
        }
      }
    }
  } catch (e) {
    // 查名字失败不影响入群流程（台账里仍有 openid）
    logger.debug?.(`[group-hub] member_add 查名字异常: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    memberToken.release();
  }
  await notifyGroupHub(manager, config, logger, {
    kind: 'member_add',
    gid,
    memberOpenid: mid,
    extra: ev.user_openid ? `user_openid ${ev.user_openid}` : undefined,
  });
  return true;
}

/** GROUP_ADD_ROBOT: 机器人被拉进新群 → 记群台账(known-chats group 首见 + 清除旧 leftAt)+ hub 通知 */
export async function handleGroupAddRobotEvent(
  data: unknown,
  opts: { config: ImQQBotConfig; logger: Logger; manager: SessionManager },
): Promise<boolean> {
  const { config, logger, manager } = opts;
  const ev = (data ?? {}) as {
    group_openid?: string;
    op_member_openid?: string;
    union_group_openid?: string;
    timestamp?: number;
  };
  const gid = ev.group_openid;
  if (!gid) {
    logger.warn?.(`[group-hub] add_robot 事件缺 group_openid: ${JSON.stringify(ev).slice(0, 200)}`);
    return false;
  }
  const unionGroupId = typeof ev.union_group_openid === 'string' && ev.union_group_openid.trim()
    ? ev.union_group_openid.trim()
    : undefined;
  try {
    const dataDir = joinDataDir(config);
    appendLedger(dataDir, {
      ts: Date.now(),
      scope: 'group',
      id: gid,
      leftCleared: true,
      ...(unionGroupId ? { unionGroupId } : {}),
    });
  } catch { /* 台账失败不阻断 */ }
  await notifyGroupHub(manager, config, logger, {
    kind: 'add_robot',
    gid,
    memberOpenid: ev.op_member_openid,
  });
  return true;
}

/** GROUP_DEL_ROBOT: 机器人被移出群 → 标记台账 leftAt（后续定时/主动推送自动跳过）+ hub 通知 */
export async function handleGroupDelRobotEvent(
  data: unknown,
  opts: { config: ImQQBotConfig; logger: Logger; manager: SessionManager },
): Promise<boolean> {
  const { config, logger, manager } = opts;
  const ev = (data ?? {}) as {
    group_openid?: string;
    op_member_openid?: string;
    union_group_openid?: string;
    timestamp?: number;
  };
  const gid = ev.group_openid;
  if (!gid) {
    logger.warn?.(`[group-hub] del_robot 事件缺 group_openid: ${JSON.stringify(ev).slice(0, 200)}`);
    return false;
  }
  const unionGroupId = typeof ev.union_group_openid === 'string' && ev.union_group_openid.trim()
    ? ev.union_group_openid.trim()
    : undefined;
  const now = Date.now();
  try {
    appendLedger(joinDataDir(config), {
      ts: now,
      scope: 'group',
      id: gid,
      leftAt: now,
      ...(unionGroupId ? { unionGroupId } : {}),
    });
  } catch { /* 台账失败不阻断 */ }
  logger.info(`[group-hub] 机器人被移出群 ${gid} (op=${ev.op_member_openid ?? '?'})，已标记 leftAt`);
  await notifyGroupHub(manager, config, logger, {
    kind: 'del_robot',
    gid,
    memberOpenid: ev.op_member_openid,
  });
  return true;
}

/** GROUP_MEMBER_REMOVE: 群成员退群/被移出 → 清理本地成员台账 + hub 通知 */
export async function handleGroupMemberRemoveEvent(
  data: unknown,
  opts: { config: ImQQBotConfig; logger: Logger; manager: SessionManager },
): Promise<boolean> {
  const { config, logger, manager } = opts;
  const ev = (data ?? {}) as { group_openid?: string; member_openid?: string; user_openid?: string; timestamp?: number };
  const gid = ev.group_openid;
  const mid = ev.member_openid;
  if (!gid || !mid) {
    logger.warn?.(`[group-hub] member_remove 事件缺字段: ${JSON.stringify(ev).slice(0, 200)}`);
    return false;
  }
  const dataDir = joinDataDir(config);
  // 立即签发在途令牌并作废旧令牌：既阻止并发在途的 member_add 回调复活成员，也防止队列中因容量淘汰而丢失删除资格
  const removeToken = acquireMemberLifecycleToken(dataDir, gid, mid);
  let removedConfirmed = false;
  try {
    removedConfirmed = await removeGroupMemberAsync(dataDir, gid, mid, {
      isStillValid: () => removeToken.isValid(),
      onSettled: () => removeToken.release(),
    });
  } catch {
    removeToken.release();
  }
  await notifyGroupHub(manager, config, logger, {
    kind: 'member_remove',
    gid,
    memberOpenid: mid,
    extra: ev.user_openid ? `user_openid ${ev.user_openid}` : undefined,
    removalPending: !removedConfirmed,
  });
  return true;
}

/** FRIEND_ADD: 用户添加/重新添加机器人为好友 → 清除私聊台账 leftAt，恢复可投递状态 */
export async function handleFriendAddEvent(
  data: unknown,
  opts: { config: ImQQBotConfig; logger: Logger },
): Promise<boolean> {
  const { config, logger } = opts;
  const ev = (data ?? {}) as { openid?: string; timestamp?: number };
  const uid = ev.openid;
  if (!uid) {
    logger.warn?.(`[group-hub] friend_add 事件缺 openid: ${JSON.stringify(ev).slice(0, 200)}`);
    return false;
  }
  try {
    appendLedger(joinDataDir(config), {
      ts: Date.now(),
      scope: 'c2c',
      id: uid,
      leftCleared: true,
    });
  } catch { /* 台账失败不阻断 */ }
  logger.info(`[group-hub] 好友已添加/恢复机器人 ${uid}，已清除 leftAt`);
  return true;
}

/** FRIEND_DEL: 用户删除机器人好友 → 标记私聊台账 leftAt */
export async function handleFriendDelEvent(
  data: unknown,
  opts: { config: ImQQBotConfig; logger: Logger },
): Promise<boolean> {
  const { config, logger } = opts;
  const ev = (data ?? {}) as { openid?: string; timestamp?: number };
  const uid = ev.openid;
  if (!uid) {
    logger.warn?.(`[group-hub] friend_del 事件缺 openid: ${JSON.stringify(ev).slice(0, 200)}`);
    return false;
  }
  const now = Date.now();
  try {
    appendLedger(joinDataDir(config), {
      ts: now,
      scope: 'c2c',
      id: uid,
      leftAt: now,
    });
  } catch { /* 台账失败不阻断 */ }
  logger.info(`[group-hub] 好友已删除机器人 ${uid}，已标记 leftAt`);
  return true;
}

/** GROUP_MSG_REJECT / C2C_MSG_REJECT: 群或用户关闭机器人主动消息 → 标记台账 rejectAt */
export async function handleMsgRejectEvent(
  data: unknown,
  scope: 'group' | 'c2c',
  opts: { config: ImQQBotConfig; logger: Logger; manager: SessionManager },
): Promise<boolean> {
  const { config, logger, manager } = opts;
  const ev = (data ?? {}) as { group_openid?: string; openid?: string; op_member_openid?: string; timestamp?: number };
  const id = scope === 'group' ? ev.group_openid : ev.openid;
  if (!id) {
    logger.warn?.(`[group-hub] ${scope}_msg_reject 事件缺 id: ${JSON.stringify(ev).slice(0, 200)}`);
    return false;
  }
  const now = Date.now();
  try {
    appendLedger(joinDataDir(config), {
      ts: now,
      scope,
      id,
      rejectAt: now,
      rejectReason: scope === 'group' ? 'GROUP_MSG_REJECT' : 'C2C_MSG_REJECT',
    });
  } catch { /* 台账失败不阻断 */ }
  logger.info(`[group-hub] ${scope} ${id} 关闭主动消息，已标记 rejectAt`);
  if (scope === 'group') {
    await notifyGroupHub(manager, config, logger, {
      kind: 'msg_reject',
      gid: id,
      memberOpenid: ev.op_member_openid,
    });
  }
  return true;
}

/** GROUP_MSG_RECEIVE / C2C_MSG_RECEIVE: 群或用户重新开启机器人主动消息 → 清除台账 rejectAt */
export async function handleMsgReceiveEvent(
  data: unknown,
  scope: 'group' | 'c2c',
  opts: { config: ImQQBotConfig; logger: Logger; manager: SessionManager },
): Promise<boolean> {
  const { config, logger, manager } = opts;
  const ev = (data ?? {}) as { group_openid?: string; openid?: string; op_member_openid?: string; timestamp?: number };
  const id = scope === 'group' ? ev.group_openid : ev.openid;
  if (!id) {
    logger.warn?.(`[group-hub] ${scope}_msg_receive 事件缺 id: ${JSON.stringify(ev).slice(0, 200)}`);
    return false;
  }
  try {
    appendLedger(joinDataDir(config), {
      ts: Date.now(),
      scope,
      id,
      rejectCleared: true,
    });
  } catch { /* 台账失败不阻断 */ }
  logger.info(`[group-hub] ${scope} ${id} 开启主动消息，已清除 rejectAt`);
  if (scope === 'group') {
    await notifyGroupHub(manager, config, logger, {
      kind: 'msg_receive',
      gid: id,
      memberOpenid: ev.op_member_openid,
    });
  }
  return true;
}

/**
 * GROUP_BOT_PROACTIVE_MSG_CHANGE（2026-12-11 官方新增事件，intent 1<<25）：
 * 群主或管理员开启/关闭机器人主动消息开关 → 同步写入 rejectAt / rejectCleared。
 */
export async function handleGroupBotProactiveMsgChangeEvent(
  data: unknown,
  opts: { config: ImQQBotConfig; logger: Logger; manager: SessionManager },
): Promise<boolean> {
  const { config, logger, manager } = opts;
  const ev = (data ?? {}) as {
    group_openid?: string;
    op_member_openid?: string;
    allow_proactive_msg?: boolean;
    timestamp?: number;
  };
  const gid = ev.group_openid;
  if (!gid || typeof ev.allow_proactive_msg !== 'boolean') {
    logger.warn?.(`[group-hub] group_bot_proactive_msg_change 事件缺字段: ${JSON.stringify(ev).slice(0, 200)}`);
    return false;
  }
  const now = Date.now();
  invalidateGroupApiCaches(manager, gid, { devQuota: false });
  try {
    if (ev.allow_proactive_msg) {
      appendLedger(joinDataDir(config), { ts: now, scope: 'group', id: gid, rejectCleared: true });
    } else {
      appendLedger(joinDataDir(config), {
        ts: now,
        scope: 'group',
        id: gid,
        rejectAt: now,
        rejectReason: 'GROUP_BOT_PROACTIVE_MSG_CHANGE',
      });
    }
  } catch { /* 台账失败不阻断 */ }
  logger.info(`[group-hub] group ${gid} 主动消息开关变更为 ${ev.allow_proactive_msg ? '开启' : '关闭'}`);
  await notifyGroupHub(manager, config, logger, {
    kind: ev.allow_proactive_msg ? 'msg_receive' : 'msg_reject',
    gid,
    memberOpenid: ev.op_member_openid,
  });
  return true;
}

const ROLE_LABELS: Record<string, string> = {
  owner: '群主',
  admin: '管理员',
  member: '普通成员',
};

const PERMISSION_LABELS: Record<string, string> = {
  remove_member: '移除群成员',
  recall_others_message: '撤回他人消息',
  at_all_members: '@全体成员',
};

const RECV_SCOPE_LABELS: Record<string, string> = {
  all: '全部消息',
  only_mention: '仅 @ 机器人',
  mention_and_context: '@ 及上下文',
};

function labelOf(table: Record<string, string>, raw: unknown): string {
  const k = String(raw ?? '').trim();
  return Object.prototype.hasOwnProperty.call(table, k) ? table[k]! : (k || '未知');
}

function invalidateGroupApiCaches(manager: SessionManager, gid: string, opts?: { devQuota?: boolean }): void {
  const clearDevQuota = opts?.devQuota !== false;
  for (const api of [manager.groupAdmin, manager.mediaApi]) {
    if (!api) continue;
    try { api.invalidateBotState?.(gid); } catch { /* ignore */ }
    if (clearDevQuota) {
      try { api.invalidateDeveloperHighQuota?.(gid); } catch { /* ignore */ }
    }
  }
}

function formatMemberLabel(dataDir: string, gid: string, openid: string | undefined): string {
  const id = String(openid ?? '').trim();
  if (!id) return '(未知)';
  const nm = cleanInboundText(lookupGroupMemberName(dataDir, gid, id)).trim();
  return nm ? `${nm}(${id})` : id;
}

/**
 * 向指定群的活跃 QQ 会话静默注入一条系统提示（回合安全、不唤醒 LLM、不额外烧 token）。
 * 若该群暂无活跃会话，返回 'no-session'（不强建空会话）。
 */
async function silentInjectGroupPeer(
  manager: SessionManager,
  gid: string,
  text: string,
  logger: Logger,
): Promise<string> {
  const rec = manager.findByPeer('group', gid);
  if (!rec) return 'no-session';
  return safeAppendUserMessage(rec.agent, text, logger);
}

/** 从 botState 缓存或 {dataRoot}/.qqbot/bot-self.json 同步读取机器人自身 openid（多实例按 appId 校验防串台）。 */
function peekKnownBotOpenid(manager: SessionManager, config: ImQQBotConfig, gid: string): string {
  const fromState = String(
    (manager.groupAdmin ?? manager.mediaApi)?.peekBotState?.(gid)?.member_openid ?? '',
  ).trim();
  if (fromState) return fromState;
  try {
    const root = dataRootOf(config);
    if (!root) return '';
    const self = loadBotSelf(root);
    const myAppId = String(config.appId ?? '').trim();
    if (self.appId && myAppId && self.appId !== myAppId) return '';
    return String(self.openid ?? '').trim();
  } catch {
    return '';
  }
}

/** 记住机器人自身 openid 到 {dataRoot}/.qqbot/bot-self.json（与私聊头像共用缓存，带上 appId 防多实例串台）。 */
function rememberBotSelfOpenid(config: ImQQBotConfig, openid: string | undefined): void {
  const id = String(openid ?? '').trim();
  if (!id) return;
  try {
    const root = dataRootOf(config);
    if (!root) return;
    const myAppId = String(config.appId ?? '').trim();
    const cur = loadBotSelf(root);
    if (cur.openid === id && (!myAppId || cur.appId === myAppId)) return;
    saveBotSelf(root, { openid: id, ...(myAppId ? { appId: myAppId } : {}) });
  } catch { /* 持久化失败不阻断 */ }
}

/**
 * GROUP_MEMBER_ROLE_CHANGE（2026-12-11 官方新增事件，intent 1<<25）：
 * 群成员角色变更（当前 QQ 官方仅推送机器人自身，同时兼容未来可能扩展到其他群友）→
 *   1) 通过 botState / bot-self.json / 一次按需 getBotState 精准判定是否为本机器人自身；
 *   2) 立即失效该群 bot_state 与开发者高配额缓存；
 *   3) 静默注入该群活跃会话上下文：机器人自身写「【你的身份变化】」，其他群友写「【群成员身份变更】群友名字」；
 *   4) 同步转发至群管 Hub（若该群本身即 Hub 群且静默注入成功则不重复注入）。
 */
export async function handleGroupMemberRoleChangeEvent(
  data: unknown,
  opts: { config: ImQQBotConfig; logger: Logger; manager: SessionManager },
): Promise<boolean> {
  const { config, logger, manager } = opts;
  const ev = (data ?? {}) as {
    group_openid?: string;
    member_openid?: string;
    op_member_openid?: string;
    member_role?: string;
    previous_member_role?: string;
    admin_permissions?: Array<{ permission?: string; group_authorized?: boolean }>;
    timestamp?: number;
  };
  const gid = String(ev.group_openid ?? '').trim();
  const mid = String(ev.member_openid ?? '').trim();
  if (!gid || !mid) {
    logger.warn?.(`[group-hub] member_role_change 事件缺字段: ${JSON.stringify(ev).slice(0, 200)}`);
    return false;
  }
  let knownBotOpenid = peekKnownBotOpenid(manager, config, gid);
  invalidateGroupApiCaches(manager, gid, { devQuota: true });
  const hasBotPermsSnapshot = Array.isArray(ev.admin_permissions) && ev.admin_permissions.length > 0;
  // 若内存与 bot-self.json 均未记录过本机器人 openid，顺手拉一次 getBotState 拿到权威 member_openid 并落盘
  if (!knownBotOpenid) {
    try {
      const api = manager.groupAdmin ?? manager.mediaApi;
      if (api && typeof api.getBotState === 'function') {
        const st = await api.getBotState(gid);
        const fetchedId = st.ok ? String(st.data?.member_openid ?? '').trim() : '';
        if (fetchedId) {
          knownBotOpenid = fetchedId;
          rememberBotSelfOpenid(config, fetchedId);
        }
      }
    } catch { /* 查不到则走下方兜底 */ }
  }
  if (!knownBotOpenid && hasBotPermsSnapshot) {
    // 只有机器人自身被设管理员才会携带 admin_permissions 快照，顺手记住自身 openid
    knownBotOpenid = mid;
    rememberBotSelfOpenid(config, mid);
  } else if (knownBotOpenid) {
    rememberBotSelfOpenid(config, knownBotOpenid);
  }
  const dataDir = joinDataDir(config);
  const ledgerName = cleanInboundText(lookupGroupMemberName(dataDir, gid, mid)).trim();
  // 有明确机器人 openid 时严格按 mid === knownBotOpenid 区分「自己 vs 其他群友」；
  // 拿不到（如 getBotState 11253 且首次无缓存）时，按权限快照或台账兜底。
  const isBotSelf = knownBotOpenid
    ? mid === knownBotOpenid
    : (hasBotPermsSnapshot || !ledgerName);
  const opDesc = ev.op_member_openid ? formatMemberLabel(dataDir, gid, ev.op_member_openid) : '(未知)';
  const prevRole = labelOf(ROLE_LABELS, ev.previous_member_role);
  const nextRole = labelOf(ROLE_LABELS, ev.member_role);
  const headLine = isBotSelf
    ? `【你的身份变化】你在本群的身份由 ${prevRole} 变为 ${nextRole}（操作者: ${opDesc}）`
    : `【群成员身份变更】${ledgerName ? `${ledgerName}(${mid})` : mid} 由 ${prevRole} 变为 ${nextRole}（操作者: ${opDesc}）`;
  const parts = [headLine];
  if (hasBotPermsSnapshot) {
    const perms = ev.admin_permissions!
      .map((p) => `${labelOf(PERMISSION_LABELS, p?.permission)}=${p?.group_authorized ? '开' : '关'}`)
      .join(' / ');
    parts.push(`当前管理员权限快照：${perms}`);
  }
  const text = parts.join('\n');
  const peerRes = await silentInjectGroupPeer(manager, gid, text, logger);
  logger.info(`[group-hub] member_role_change group=${gid} member=${tail(mid)} self=${isBotSelf} ${String(ev.previous_member_role ?? '?')}→${String(ev.member_role ?? '?')} silent=${peerRes}`);
  // 仅当本群静默注入确实成功且本群即 Hub 群时才抑制重复投递；若活跃会话已回收（no-session），放行 notifyGroupHub 走恢复路径
  if (!(peerRes === 'ok' && (await isHubPeerOf(manager, config, 'group', gid)))) {
    await notifyGroupHub(manager, config, logger, {
      kind: 'member_role_change',
      gid,
      memberOpenid: mid,
      extra: text,
    });
  }
  return true;
}

/**
 * GROUP_BOT_PERMISSION_CHANGE（2026-12-11 官方新增事件，intent 1<<25）：
 * 机器人管理员权限项变更 → 失效 bot_state 缓存 + 静默注入本群上下文 + 转发 Hub。
 */
export async function handleGroupBotPermissionChangeEvent(
  data: unknown,
  opts: { config: ImQQBotConfig; logger: Logger; manager: SessionManager },
): Promise<boolean> {
  const { config, logger, manager } = opts;
  const ev = (data ?? {}) as {
    group_openid?: string;
    bot_openid?: string;
    op_member_openid?: string;
    changes?: Array<{ permission?: string; enabled?: boolean }>;
    timestamp?: number;
  };
  const gid = String(ev.group_openid ?? '').trim();
  if (!gid) {
    logger.warn?.(`[group-hub] bot_permission_change 事件缺 group_openid: ${JSON.stringify(ev).slice(0, 200)}`);
    return false;
  }
  if (ev.bot_openid) rememberBotSelfOpenid(config, ev.bot_openid);
  invalidateGroupApiCaches(manager, gid, { devQuota: false });
  const dataDir = joinDataDir(config);
  const opDesc = ev.op_member_openid ? formatMemberLabel(dataDir, gid, ev.op_member_openid) : '(未知)';
  const changeDesc = Array.isArray(ev.changes) && ev.changes.length > 0
    ? ev.changes.map((c) => `${labelOf(PERMISSION_LABELS, c?.permission)}=${c?.enabled ? '开启' : '关闭'}`).join(' / ')
    : '(无明细)';
  const text = `【机器人管理权限变更】你在本群的管理员权限已变更：${changeDesc}（操作者: ${opDesc}）`;
  const peerRes = await silentInjectGroupPeer(manager, gid, text, logger);
  logger.info(`[group-hub] bot_permission_change group=${gid} ${changeDesc} silent=${peerRes}`);
  if (!(peerRes === 'ok' && (await isHubPeerOf(manager, config, 'group', gid)))) {
    await notifyGroupHub(manager, config, logger, {
      kind: 'bot_permission_change',
      gid,
      memberOpenid: ev.op_member_openid,
      extra: text,
    });
  }
  return true;
}

/**
 * GROUP_BOT_RECV_SCOPE_CHANGE（2026-12-11 官方新增事件，intent 1<<25）：
 * 机器人群内接收消息范围变更 → 失效 bot_state 缓存 + 静默注入本群上下文 + 转发 Hub。
 */
export async function handleGroupBotRecvScopeChangeEvent(
  data: unknown,
  opts: { config: ImQQBotConfig; logger: Logger; manager: SessionManager },
): Promise<boolean> {
  const { config, logger, manager } = opts;
  const ev = (data ?? {}) as {
    group_openid?: string;
    bot_openid?: string;
    op_member_openid?: string;
    recv_msg_setting?: string;
    previous_recv_msg_setting?: string;
    timestamp?: number;
  };
  const gid = String(ev.group_openid ?? '').trim();
  if (!gid) {
    logger.warn?.(`[group-hub] bot_recv_scope_change 事件缺 group_openid: ${JSON.stringify(ev).slice(0, 200)}`);
    return false;
  }
  if (ev.bot_openid) rememberBotSelfOpenid(config, ev.bot_openid);
  invalidateGroupApiCaches(manager, gid, { devQuota: false });
  const dataDir = joinDataDir(config);
  const opDesc = ev.op_member_openid ? formatMemberLabel(dataDir, gid, ev.op_member_openid) : '(未知)';
  const prev = labelOf(RECV_SCOPE_LABELS, ev.previous_recv_msg_setting);
  const next = labelOf(RECV_SCOPE_LABELS, ev.recv_msg_setting);
  const text = `【机器人收消息范围变更】你在本群的接收消息范围由 ${prev} 变为 ${next}（操作者: ${opDesc}）`;
  const peerRes = await silentInjectGroupPeer(manager, gid, text, logger);
  logger.info(`[group-hub] bot_recv_scope_change group=${gid} ${String(ev.previous_recv_msg_setting ?? '?')}→${String(ev.recv_msg_setting ?? '?')} silent=${peerRes}`);
  if (!(peerRes === 'ok' && (await isHubPeerOf(manager, config, 'group', gid)))) {
    await notifyGroupHub(manager, config, logger, {
      kind: 'bot_recv_scope_change',
      gid,
      memberOpenid: ev.op_member_openid,
      extra: text,
    });
  }
  return true;
}

/** 与 chat-ledger / middleware-setup / scheduler 统一的台账目录（始终走 stickerDirOf(config)，支持自定义 sticker.dataDir） */
export function joinDataDir(config: ImQQBotConfig): string {
  return stickerDirOf(config);
}
