/**
 * QQ 机器人官方「戳一戳（Nudge）」解析与判定工具（QQ API v2 `message_type: 104`）。
 *
 * 官方事件覆盖：
 *  - `C2C_MESSAGE_CREATE`（单聊戳一戳，`nudge.from` / `nudge.to` 为 `C2CNudgeUser`）
 *  - `GROUP_AT_MESSAGE_CREATE`（群聊戳机器人，`nudge.from` / `nudge.to` 为 `GroupNudgeUser`）
 *  - `GROUP_MESSAGE_CREATE`（群全量模式：可能戳机器人 `to.is_you === true`，也可能群友互戳/自戳）
 *
 * 注意：`@tencent-connect/qqbot-nodejs` SDK 当前未将 `ev.nudge` 顶层拷贝到 `QQBotInboundMessage`，
 * 但原样保留了 `msg.msgType = ev.message_type` 与 `msg.raw = ev`。
 * 本模块统一兼容顶层 `msg.nudge` 与 `msg.raw.nudge`，零 SDK 改造即可完整解析。
 */

export interface QqNudgeUser {
  id: string;
  username?: string;
  memberNickname?: string;
  /** 优先展示名：`memberNickname || username` */
  displayName?: string;
  unionOpenid?: string;
  bot?: boolean;
  isYou?: boolean;
}

export interface QqNudgeInfo {
  scope: 'c2c' | 'group';
  from: QqNudgeUser;
  to: QqNudgeUser;
  /** 动作文案（官方默认 "戳一戳"） */
  action: string;
  /** 展示文案（官方 `content`，如 "小华戳了戳你"；缺失时自动合成兜底） */
  content: string;
  /** 戳一戳目标是否为当前机器人自己 */
  targetsBot: boolean;
  /** 是否为发起者自戳（from.id === to.id） */
  isSelfPoke: boolean;
}

interface RawNudgeUserLike {
  id?: unknown;
  username?: unknown;
  user_openid?: unknown;
  member_openid?: unknown;
  member_nickname?: unknown;
  union_openid?: unknown;
  bot?: unknown;
  is_you?: unknown;
}

interface RawNudgeLike {
  from?: RawNudgeUserLike;
  to?: RawNudgeUserLike;
  action?: unknown;
}

function nonEmptyStr(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s || undefined;
}

function parseNudgeUser(raw: unknown): QqNudgeUser {
  const u = (raw && typeof raw === 'object' ? raw : {}) as RawNudgeUserLike;
  const id = nonEmptyStr(u.id) ?? nonEmptyStr(u.member_openid) ?? nonEmptyStr(u.user_openid) ?? '';
  const username = nonEmptyStr(u.username);
  const memberNickname = nonEmptyStr(u.member_nickname);
  const displayName = memberNickname ?? username;
  const unionOpenid = nonEmptyStr(u.union_openid);
  return {
    id,
    ...(username ? { username } : {}),
    ...(memberNickname ? { memberNickname } : {}),
    ...(displayName ? { displayName } : {}),
    ...(unionOpenid ? { unionOpenid } : {}),
    ...(typeof u.bot === 'boolean' ? { bot: u.bot } : {}),
    ...(typeof u.is_you === 'boolean' ? { isYou: u.is_you } : {}),
  };
}

/**
 * 从入站消息中提取规范化的 QQ 戳一戳信息；非戳一戳消息返回 `undefined`。
 */
export function extractQqNudge(msg: unknown): QqNudgeInfo | undefined {
  if (!msg || typeof msg !== 'object') return undefined;
  const m = msg as {
    kind?: unknown;
    groupOpenid?: unknown;
    rawEventType?: unknown;
    senderId?: unknown;
    senderName?: unknown;
    content?: unknown;
    msgType?: unknown;
    messageType?: unknown;
    nudge?: unknown;
    raw?: unknown;
  };
  const raw = m.raw && typeof m.raw === 'object'
    ? (m.raw as {
        message_type?: unknown;
        nudge?: unknown;
        content?: unknown;
        author?: RawNudgeUserLike;
      })
    : undefined;

  // 若上游中间件已放过规范化的 QqNudgeInfo，直接复用
  const direct = m.nudge;
  if (
    direct
    && typeof direct === 'object'
    && 'targetsBot' in direct
    && 'isSelfPoke' in direct
    && 'from' in direct
    && 'to' in direct
  ) {
    return direct as QqNudgeInfo;
  }

  const msgType = typeof m.msgType === 'number'
    ? m.msgType
    : (typeof m.messageType === 'number'
      ? m.messageType
      : (typeof raw?.message_type === 'number' ? raw.message_type : undefined));

  // 显式非 104 的消息类型直接判定为非戳一戳（防止普通 0/103 消息携带空 raw.nudge: {} 误判）
  if (msgType !== undefined && msgType !== 104) return undefined;

  const rawNudge = (direct && typeof direct === 'object' ? direct : undefined)
    ?? (raw?.nudge && typeof raw.nudge === 'object' ? raw.nudge : undefined);

  if (msgType !== 104) {
    if (!rawNudge) return undefined;
    const rn = rawNudge as RawNudgeLike;
    const hasValidField = Boolean(
      (rn.from && typeof rn.from === 'object' && Object.keys(rn.from).length > 0)
      || (rn.to && typeof rn.to === 'object' && Object.keys(rn.to).length > 0)
      || nonEmptyStr(rn.action),
    );
    if (!hasValidField) return undefined;
  }

  const n = (rawNudge ?? {}) as RawNudgeLike;
  const scope: 'c2c' | 'group' = (m.kind === 'group' || Boolean(nonEmptyStr(m.groupOpenid))) ? 'group' : 'c2c';
  const rawEventType = String(m.rawEventType ?? '').trim();

  let from = parseNudgeUser(n.from);
  if (!from.id) {
    const fallbackId = nonEmptyStr(m.senderId)
      ?? nonEmptyStr(raw?.author?.member_openid)
      ?? nonEmptyStr(raw?.author?.user_openid)
      ?? nonEmptyStr(raw?.author?.id)
      ?? '';
    const fallbackName = from.displayName
      ?? nonEmptyStr(raw?.author?.member_nickname)
      ?? nonEmptyStr(raw?.author?.username)
      ?? nonEmptyStr(m.senderName);
    from = {
      ...from,
      id: fallbackId,
      ...(fallbackName && !from.displayName ? { displayName: fallbackName } : {}),
    };
  }
  const to = parseNudgeUser(n.to);
  const action = nonEmptyStr(n.action) ?? '戳一戳';
  const isSelfPoke = Boolean(from.id && to.id && from.id === to.id);

  let targetsBot: boolean;
  if (scope === 'group') {
    targetsBot = to.isYou === true || (rawEventType === 'GROUP_AT_MESSAGE_CREATE' && to.isYou !== false);
  } else {
    // 单聊 C2CNudgeUser 文档不含 is_you：对方戳过来且非自戳即指向机器人
    targetsBot = to.isYou === true || (to.isYou !== false && !isSelfPoke);
  }

  const rawContent = nonEmptyStr(m.content) ?? nonEmptyStr(raw?.content);
  let content = rawContent ?? '';
  if (!content) {
    const fromLabel = from.displayName || '对方';
    if (targetsBot) content = `${fromLabel}戳了戳你`;
    else if (isSelfPoke) content = `${fromLabel}戳了戳自己`;
    else content = `${fromLabel}戳了戳${to.displayName || '群友'}`;
  }

  const frozenFrom = Object.freeze({ ...from });
  const frozenTo = Object.freeze({ ...to });
  return Object.freeze({
    scope,
    from: frozenFrom,
    to: frozenTo,
    action,
    content,
    targetsBot,
    isSelfPoke,
  });
}

/** 快速判断入站消息是否为「戳机器人自己」的 QQ 戳一戳事件 */
export function isNudgeTargetingBot(msg: unknown): boolean {
  const n = extractQqNudge(msg);
  return n?.targetsBot === true;
}

/** 格式化为群历史缓冲里的可读短行（明确标记戳一戳动作） */
export function formatNudgeHistoryPrefix(text: string, msg: unknown): string {
  const n = extractQqNudge(msg);
  if (!n) return text;
  const body = String(text ?? '').trim();
  if (!body) return '[戳一戳]';
  if (body.startsWith('[戳一戳]')) return body;
  return `[戳一戳] ${body}`;
}
