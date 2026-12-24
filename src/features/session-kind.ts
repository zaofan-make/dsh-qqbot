/**
 * session-kind.ts —— 「当前是什么渠道 + 对方/群叫什么」（issue #79，2026-11-21）
 *
 * 问题：私聊消息注入格式（`[昵称 #ref]: "正文"`）与群聊几乎同构，插件全程没有
 * 任何"这是私聊/群聊"的显式标注 ⇒ 模型只能靠猜，实测把私聊判成群聊（按群规矩回复）。
 *
 * 名字来源（主人 2026-11-21 定：**直接走官方 API，不读台账**）：
 *   · 群聊：`GET /v2/groups/{group_openid}/info` → `group_name`
 *     （`api/group-admin.ts` 已有 `getGroupInfo`；30 QPM、需白名单权限，11253 = 无权限）
 *   · 私聊：`GET /v2/users/{user_openid}/info` → `username`
 *     （2026-11-17 官方新增的 `getUserInfo`，唯一一条还开着的"拿名字"的路）
 * 两者都**缓存 + 后台预取**：注入是同步回调，绝不能在回合里等网络；
 * 拿不到就只写"群聊/私聊"，不编名字。
 *
 * 注入方式：由 `session-manager` 以**独立 user/message 事件**注入
 * （`source.kind = 'qqbot:session-kind'`；带 `qqbot:` 前缀是维护手册 §11.21 的硬要求，
 * 否则 dock 聊天视图会把注入内容当成对方说的话）。不拼进真实用户消息的 content。
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BotGroupState } from '../api/group-admin.js';
import { cleanInboundText } from '../shared/mention-clean.js';
import { historyPeerDirName } from './msg-history.js';

/** 清洗外部展示名（群名/昵称）：去 BiDi/换行、全角化尖括号防 `</system-reminder>` 注入、限长 64 码点 */
function cleanHintName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = cleanInboundText(raw)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/</g, '＜')
    .replace(/>/g, '＞')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) return '';
  return Array.from(cleaned).slice(0, 64).join('').trim();
}


/** `getGroupInfo` / `getUserInfo` 的最小形状（只用到这两个） */
export interface SessionKindClient {
  getGroupInfo?: (gid: string) => Promise<{ ok?: boolean; data?: { group_name?: string } } | undefined>;
  getUserInfo?: (openid: string) => Promise<{ ok?: boolean; data?: { username?: string } } | undefined>;
}

interface CacheEntry { name: string; at: number }

/** 群名缓存：gid → name */
const groupNameCache = new Map<string, CacheEntry>();
/** 缓存 key 必须带 **bot 身份(appId)** —— 同一进程里可能跑多个实例(im-qqbot-2/3)，
 * 只按 gid 存会串：A 拉到的名字被 B 读到，B 拉失败的空值又能污染 A。 */
const botKey = (botId: string): string => (String(botId || '').trim() || '_') + '|';
/** 使用者昵称缓存：openid → name（来自入站 senderName 或 getUserInfo） */
const userNameCache = new Map<string, CacheEntry>();
/** 在途请求（避免同一目标并发打点） */
const inflight = new Set<string>();

/** 成功缓存 30 分钟（群名/用户名很少变）；失败只缓存 60 秒，别把一次失败钉死 */
const TTL_OK_MS = 30 * 60 * 1000;
const TTL_FAIL_MS = 60 * 1000;

function fresh(hit: CacheEntry | undefined): CacheEntry | undefined {
  if (!hit) return undefined;
  return Date.now() - hit.at > (hit.name ? TTL_OK_MS : TTL_FAIL_MS) ? undefined : hit;
}

/** 同步读群名缓存（注入时用）：未命中返回空串 */
export function cachedGroupName(botId: string, gid: string): string {
  return fresh(groupNameCache.get(botKey(botId) + String(gid || '')))?.name || '';
}

/** 同步读使用者昵称缓存（注入时用） */
export function cachedUserName(botId: string, openid: string): string {
  return fresh(userNameCache.get(botKey(botId) + String(openid || '')))?.name || '';
}

/** 记下入站消息自带或刚解析的昵称（私聊 `senderName`、群名片），比 API 快且免费；名字变更时立即刷新 */
export function rememberUserName(botId: string, openid: string, name: string): void {
  const id = String(openid || '').trim();
  const nm = cleanHintName(name);
  if (!id || !nm || nm === id) return;
  const key = botKey(botId) + id;
  const old = fresh(userNameCache.get(key));
  if (old && old.name === nm) return;
  userNameCache.set(key, { name: nm, at: Date.now() });
}

/** 手动写入群名（别处已经拿到时用，例如群名接口的调用方） */
export function rememberGroupName(botId: string, gid: string, name: string): void {
  const id = String(gid || '').trim();
  const nm = cleanHintName(name);
  if (!id || !nm || nm === id) return;
  groupNameCache.set(botKey(botId) + id, { name: nm, at: Date.now() });
}

/**
 * 后台拉群名并缓存（**不阻塞**当前回合）。没有缓存时，这一轮注入只能写"群名未取到"，
 * 下一轮就有了。失败也写空串（短 TTL），免得对着没权限的群每轮打接口。
 */
export function prefetchGroupName(client: SessionKindClient | undefined, botId: string, gid: string): void {
  const id = String(gid || '').trim();
  // ★ CodeRabbit #80：判"有没有**未过期**的缓存条目"，而不是判名字非空 ——
  //   失败缓存的是空串，用 cachedGroupName() 判会永远当"没缓存"，无权限的群会一直重打接口（30 QPM）。
  const key = botKey(botId) + id;
  if (!id || fresh(groupNameCache.get(key)) || inflight.has('g:' + key)) return;
  if (!client || typeof client.getGroupInfo !== 'function') return;
  inflight.add('g:' + key);
  const startedAt = Date.now();
  void (async () => {
    let name = '';
    try {
      const r = await client.getGroupInfo!(id);
      if (r && r.ok !== false) name = String(r.data?.group_name ?? '').trim();
    } catch { name = ''; } finally {
      // ★ CodeRabbit #80：请求期间若别处写入了更新的名字，别用（可能是空的）结果覆盖它
      const prev = groupNameCache.get(key);
      if (!(prev && prev.at > startedAt && prev.name)) {
        groupNameCache.set(key, { name, at: Date.now() });
      }
      inflight.delete('g:' + key);
    }
  })();
}

/** 后台拉用户名并缓存；已有未过期缓存时跳过（省一次接口调用） */
export function prefetchUserName(client: SessionKindClient | undefined, botId: string, openid: string): void {
  const id = String(openid || '').trim();
  const key = botKey(botId) + id;
  if (!id || fresh(userNameCache.get(key)) || inflight.has('u:' + key)) return;
  if (!client || typeof client.getUserInfo !== 'function') return;
  inflight.add('u:' + key);
  const startedAt = Date.now();
  void (async () => {
    let name = '';
    try {
      const r = await client.getUserInfo!(id);
      if (r && r.ok !== false) name = String(r.data?.username ?? '').trim();
    } catch { name = ''; } finally {
      // ★ CodeRabbit #80：入站消息可能在请求期间写入了 senderName，旧请求失败不能拿空串盖掉它
      const prev = userNameCache.get(key);
      if (!(prev && prev.at > startedAt && prev.name)) {
        userNameCache.set(key, { name, at: Date.now() });
      }
      inflight.delete('u:' + key);
    }
  })();
}

export interface SessionKindInfo {
  /** `group` = 群聊；`c2c` = 私聊 */
  kind: 'group' | 'c2c';
  /** 群名 / 对方昵称；取不到为空串 */
  name: string;
  /** QQ 为群/用户 openid；官方 IM（飞书/TG/Discord 等）为平台 chat_id */
  peerId: string;
  /** 渠道平台标识（缺省或 `'qq'` 表示自研 QQ 通道；`'lark'`/`'telegram'`/`'discord'` 等为官方 IM 通道） */
  platform?: string;
  /** 官方 IM 私聊对端真实用户 ID（当 `peerId` 为 `chat_id` 如飞书 `oc_xxx` 时，此处为对方 `ou_xxx`） */
  senderId?: string;
  /** 官方 IM 话题线程标记（Thread-as-Chat，仅 isolated 模式） */
  isThread?: boolean;
  /** 话题所属父群 ID（如飞书 `oc_xxx`） */
  parentPeerId?: string;
  /** 话题所属父群名称（取不到为空串） */
  parentName?: string;
  /** 仅 QQ 群聊：缓存的机器人群内状态（角色 / 管理员权限授权 / 收消息模式 / 主动推送开关） */
  botState?: BotGroupState;
}

const historyNameCache = new Map<string, { name: string; senderId: string; at: number }>();
const HISTORY_NAME_TTL_MS = 5 * 60 * 1000;
/** 空结果用**短 TTL**：新群首条消息刚落盘名称标记后，不该被"没名字"的缓存锁 5 分钟 */
const HISTORY_NAME_MISS_TTL_MS = 30 * 1000;

/**
 * **兜底**：从插件自己的历史目录里取名字（同步、零网络、必然有）。
 *
 * ★ 2026-11-21 主人指路：`msg-history/<scope>_<openid>/` 里
 *   · 群聊：有个 `<群名>.txt` 文件（文件名就是群名，见 msg-history.ts 的 writeNameMarker）
 *   · 私聊：`<日期>.jsonl` 每条记录带 `s`（发送者 ID）与 `n`（发送者昵称）
 * 所以 API 拿不到时读这里，不要再引入"台账/注册表"那套。
 */
function peerFromHistory(dataRoot: string, scope: 'group' | 'c2c', peerId: string): { name: string; senderId: string } {
  const root = String(dataRoot || '');
  if (!root || !peerId) return { name: '', senderId: '' };
  const cacheKey = `${root}\u0000${scope}\u0000${peerId}`;
  const hit = historyNameCache.get(cacheKey);
  if (hit) {
    const ttl = hit.name ? HISTORY_NAME_TTL_MS : HISTORY_NAME_MISS_TTL_MS;
    if (Date.now() - hit.at < ttl) return { name: hit.name, senderId: hit.senderId };
  }
  const found = scanHistoryPeer(root, scope, peerId);
  historyNameCache.set(cacheKey, { name: found.name, senderId: found.senderId, at: Date.now() });
  // 别让无界群列表把 Map 撑大：超过 500 条清最旧的一半
  if (historyNameCache.size > 500) {
    const keys = [...historyNameCache.keys()].slice(0, 250);
    for (const k of keys) historyNameCache.delete(k);
  }
  return found;
}

/** 真正的读盘实现（带缓存的那层在外面；复用 msg-history 写入端目录规范化规则） */
function scanHistoryPeer(root: string, scope: 'group' | 'c2c', peerId: string): { name: string; senderId: string } {
  const dirName = historyPeerDirName(scope, peerId);
  if (dirName === `${scope}_`) return { name: '', senderId: '' };
  const dir = join(root, '.qqbot', 'msg-history', dirName);
  try {
    if (!existsSync(dir)) return { name: '', senderId: '' };
    const files = readdirSync(dir);
    if (scope === 'group') {
      // 群名文件形如 `今天一起包饺子.txt`（不含日期/下划线的才算）
      const txt = files.find((f) => f.endsWith('.txt') && f !== '_索引.txt' && !/^\d{4}-\d{2}-\d{2}/.test(f));
      return { name: txt ? cleanHintName(txt.slice(0, -4)) : '', senderId: '' };
    }
    // 私聊：最后两个 jsonl 里最近一条"不是机器人自己"的 s 与 n
    const jsonls = files.filter((f) => f.endsWith('.jsonl')).sort().reverse().slice(0, 2);
    let fallbackSenderId = '';
    for (const f of jsonls) {
      const lines = readFileSync(join(dir, f), 'utf8').trim().split('\n');
      for (let i = lines.length - 1; i >= 0 && i >= lines.length - 40; i -= 1) {
        try {
          const j = JSON.parse(String(lines[i] ?? '{}')) as { s?: string; n?: string; me?: boolean };
          if (j && j.me !== true && j.s && j.s !== 'self') {
            const sid = String(j.s).trim();
            const nm = cleanHintName(j.n);
            if (!fallbackSenderId) fallbackSenderId = sid;
            if (nm && nm !== sid && nm !== peerId) return { name: nm, senderId: sid };
          }
        } catch { /* 单行坏掉就继续 */ }
      }
    }
    return { name: '', senderId: fallbackSenderId };
  } catch { /* 读不到就算了 */ }
  return { name: '', senderId: '' };
}

/**
 * 描述当前会话的渠道与名字（**同步**：内存缓存命中时零磁盘 I/O，仅缺失时懒读历史兜底）。
 *
 * @param dataRoot 数据根（读 `{dataRoot}/.qqbot/msg-history/…` 兜底用）
 * @param scope    `group` / `c2c`
 * @param peerId   QQ 为群/用户 openid；官方 IM 为平台 chat_id
 * @param peerName 入站消息自带的昵称（私聊 senderName / 群名片），优先级最高
 * @param opts     可选多平台元信息（`platform` / `senderId`）
 */
export function describeSessionKind(
  dataRoot: string,
  botId: string,
  scope: string,
  peerId: string,
  peerName?: string,
  opts?: { platform?: string; senderId?: string },
): SessionKindInfo {
  const kind: 'group' | 'c2c' = String(scope) === 'c2c' ? 'c2c' : 'group';
  const pid = String(peerId || '');
  const platform = String(opts?.platform ?? '').trim().toLowerCase() || 'qq';
  const isOfficial = platform !== 'qq';
  if (kind === 'group') {
    const inline = cleanHintName(peerName);
    const validInline = inline && inline !== pid ? inline : '';
    const cached = cleanHintName(cachedGroupName(botId, pid));
    const name = validInline || cached || peerFromHistory(String(dataRoot || ''), 'group', pid).name;
    return {
      kind,
      name,
      peerId: pid,
      ...(isOfficial ? { platform } : {}),
    };
  }
  const optSenderId = String(opts?.senderId || '').trim();
  const inline = cleanHintName(peerName);
  const isRealName = (s: string, sid: string): boolean => Boolean(s && s !== pid && (!sid || s !== sid));
  const memName = [
    inline,
    cleanHintName(cachedUserName(botId, pid)),
    optSenderId && optSenderId !== pid ? cleanHintName(cachedUserName(botId, optSenderId)) : '',
  ].find((s) => isRealName(s, optSenderId)) ?? '';
  // 懒加载历史：仅在缺有效昵称，或官方私聊缺对端 senderId 时才读磁盘
  const needHist = !memName || (isOfficial && !optSenderId);
  const hist = needHist ? peerFromHistory(String(dataRoot || ''), 'c2c', pid) : { name: '', senderId: '' };
  const resolvedSenderId = optSenderId || hist.senderId || '';
  // 恢复出最终 resolvedSenderId 后重新校验 memName，剔除裸用户 ID 占位名
  const validMemName = isRealName(memName, resolvedSenderId) ? memName : '';
  const name = validMemName
    || (resolvedSenderId && resolvedSenderId !== pid && resolvedSenderId !== optSenderId
      ? (() => {
          const hit = cleanHintName(cachedUserName(botId, resolvedSenderId));
          return isRealName(hit, resolvedSenderId) ? hit : '';
        })()
      : '')
    || (isRealName(hist.name, resolvedSenderId) ? hist.name : '');
  return {
    kind,
    name,
    peerId: pid,
    ...(isOfficial ? { platform } : {}),
    // 仅当对端 ID 与 chat_id 不同时才附带 senderId（如飞书 oc_ vs ou_；TG 两者相同不重复输出）
    ...(isOfficial && resolvedSenderId && resolvedSenderId !== pid ? { senderId: resolvedSenderId } : {}),
  };
}

/** 注入正文里 openid 只给尾号：够核对，省 token */
function tail(id: string): string {
  const s = String(id || '');
  return s.length > 8 ? s.slice(-8) : s;
}

const ROLE_CN: Record<string, string> = {
  owner: '群主',
  admin: '管理员',
  member: '普通成员',
};

const RECV_SCOPE_CN: Record<string, string> = {
  all: '全量消息',
  only_mention: '仅@机器人',
  mention_and_context: '@及上下文',
};

const ADMIN_PERM_CN: Record<string, string> = {
  remove_member: '移除成员',
  recall_others_message: '撤回他人',
  at_all_members: '@全体',
};

/** 把缓存的 bot_state 压成一行简洁事实，便于 AI 直观知晓本群权限边界 */
export function formatBotGroupStateLine(state: BotGroupState | undefined): string {
  if (!state || typeof state !== 'object') return '';
  const parts: string[] = [];
  if (state.member_role) {
    const roleLabel = ROLE_CN[state.member_role] ?? String(state.member_role);
    const perms = Array.isArray(state.admin_permissions)
      ? state.admin_permissions
        .filter((p) => p && typeof p.permission === 'string')
        .map((p) => `${ADMIN_PERM_CN[p.permission!] ?? p.permission}=${p.group_authorized ? '开' : '关'}`)
      : [];
    parts.push(perms.length > 0 ? `本机角色=${roleLabel}（${perms.join(' / ')}）` : `本机角色=${roleLabel}`);
  }
  if (state.recv_msg_setting) {
    parts.push(`收消息=${RECV_SCOPE_CN[state.recv_msg_setting] ?? String(state.recv_msg_setting)}`);
  }
  if (typeof state.allow_proactive_msg === 'boolean') {
    parts.push(`主动推送=${state.allow_proactive_msg ? '开' : '关'}`);
  }
  return parts.length > 0 ? `[群内状态] ${parts.join(' · ')}` : '';
}

const PLATFORM_DISPLAY_NAME: Readonly<Record<string, string>> = {
  qq: 'QQ',
  lark: '飞书',
  feishu: '飞书',
  telegram: 'Telegram',
  discord: 'Discord',
  slack: 'Slack',
  dingtalk: '钉钉',
  wecom: '企业微信',
};

function platformDisplayName(platform: string | undefined): string {
  const key = String(platform ?? '').trim().toLowerCase();
  if (!key || key === 'qq') return 'QQ';
  return Object.prototype.hasOwnProperty.call(PLATFORM_DISPLAY_NAME, key)
    ? PLATFORM_DISPLAY_NAME[key]!
    : String(platform).trim();
}

/**
 * 拼注入正文（调用方包进 `<system-reminder>`，放进**独立**的 user/message 事件）。
 *
 * 只陈述事实 + 一句用途提醒，不写"请按群规矩回复"这种指令 ——
 * 宿主实测：框架文本容易被模型当成模板复述出来。
 *
 * - QQ 通道：保持既有尾号格式，零变更；
 * - 官方 IM 通道（飞书/Telegram/Discord/Slack 等）：提供完整 `chat_id` 与对端用户 ID，
 *   既让 AI 一眼认清当前在和谁/在哪个群对话，也方便兜底调用平台工具（如 `lark-cli`）时直接使用精确坐标。
 */
export function buildSessionKindHint(info: SessionKindInfo): string {
  const NL = String.fromCharCode(10);
  const platKey = String(info.platform ?? '').trim().toLowerCase();
  const isOfficial = Boolean(platKey && platKey !== 'qq');

  const safeName = cleanHintName(info.name);
  if (isOfficial) {
    const platName = platformDisplayName(info.platform);
    if (info.kind === 'group' && info.isThread) {
      const safeParentName = cleanHintName(info.parentName);
      const parentDesc = safeParentName
        ? `父群「${safeParentName}」${info.parentPeerId ? `/${info.parentPeerId}` : ''}`
        : (info.parentPeerId ? `父群=${info.parentPeerId}` : '父群未知');
      const topicPart = safeName ? ` · 话题「${safeName}」` : '';
      return `[当前会话] 渠道=${platName} 话题（${parentDesc}）${topicPart} · thread_id=${info.peerId}`
        + NL
        + '这是群内话题线程：上下文独立于主群，但发言同样会被群里成员看到。';
    }
    if (info.kind === 'group') {
      const namePart = safeName ? `群名「${safeName}」` : '群名未取到';
      return `[当前会话] 渠道=${platName} 群聊 · ${namePart} · chat_id=${info.peerId}`
        + NL
        + '这是群聊：发言会被群里所有人看到，别按私聊口吻假设。';
    }
    const namePart = safeName ? `对方「${safeName}」` : '对方昵称未取到';
    const senderPart = info.senderId && info.senderId !== info.peerId ? ` · 对方 ID=${info.senderId}` : '';
    return `[当前会话] 渠道=${platName} 私聊 · ${namePart} · chat_id=${info.peerId}${senderPart}`
      + NL
      + '这是私聊：只有对方看得到，不等于群里有人围观。';
  }

  if (info.kind === 'group') {
    const namePart = safeName ? `群名「${safeName}」` : '群名未取到';
    const stateLine = formatBotGroupStateLine(info.botState);
    const lines = [
      `[当前会话] 渠道=QQ 群聊 · ${namePart} · 群 openid 尾号 ${tail(info.peerId)}`,
      ...(stateLine ? [stateLine] : []),
      '这是群聊：发言会被群里所有人看到，别按私聊口吻假设。',
    ];
    return lines.join(NL);
  }
  const namePart = safeName ? `对方「${safeName}」` : '对方昵称未取到';
  return `[当前会话] 渠道=QQ 私聊 · ${namePart} · 用户 openid 尾号 ${tail(info.peerId)}`
    + NL
    + '这是私聊：只有对方看得到，不等于群里有人围观。';
}
