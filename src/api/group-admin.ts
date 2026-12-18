/**
 * group-admin.ts — QQ 普通群管理 API 客户端(2026-09-05, 设计见 参考文档/群管理实现设计.md)
 *
 * 背景: QQ 官方 api-v2 已发布"群聊管理"接口, 但开放度分档(2026-09-05 官方社区核实):
 *   🔴 未开放(内邀中): 成员列表 / 批量移除(踢人) —— 调用会得到 11253(仅白名单/未开放);
 *   🟡 门槛=机器人是群管理员(文档未标内邀): 入群申请列表/审批、群禁言查询/设置 —— 先行实现。
 * SDK(@tencent-connect/qqbot-nodejs) 未封装这些接口 → 本文件自建 REST 层;
 * token 走官方 https://bots.qq.com/app/getAppAccessToken, 内置 per-appId 缓存+并发单飞(不依赖 SDK)。
 *
 * 统一返回: { ok:true, data } | { ok:false, err:{ code, human } }
 *   code = 官方错误码或 FEATURE_NOT_OPEN; human = 面向用户的一句话(人话), UI/工具直接展示。
 *
 * ⚠️ 本地手改功能: 同步纪律同 middleware-setup(改完保持 src 与部署 dist 一致)。
 */
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

/** 官方 access_token 端点(与 SDK token.ts 同源) */
const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const API_BASE = 'https://api.bot.qq.com';
/** 成员不存在 / 资源不存在类 4xx 业务码：代表该用户不在本群，可作确凿负结果缓存 10 分钟，避免每 60s 重复打 /members */
const MEMBER_NOT_FOUND_CODES = new Set(['404', '11254', '11255', '40011028']);
/** Map 有界裁剪（FIFO 淘汰最老条目），防止长期运行多群场景下代次表无界增长 */
function pruneMapHead<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** 已知官方未开放(内邀中)的能力门控元数据 —— UI 据此渲染红条/灰态; 开放后删除对应项即可点亮 */
export const FEATURE_GATES: Record<string, { open: boolean; human: string }> = {
  listMembers: { open: false, human: '获取群成员列表: 官方尚未开放(内邀中), 等待公测后自动可用' },
  // 2026-10-20 主人实测: QQ 开放平台后台「权限」页已可勾选「移除群成员」，群管理员里也能给机器人开这项。
  //   → 不再硬关；调用失败会带回平台错误码，按错误信息判断即可。
  removeMembers: { open: true, human: '踢人: 需要平台勾选「移除群成员」+ 机器人是群管理员' },
  listJoinRequests: { open: true, human: '入群申请列表: 机器人需为群管理员' },
  approveJoinRequest: { open: true, human: '入群申请审批: 机器人需为群管理员' },
  getMemberInfo: { open: false, human: '获取群成员信息(含昵称): 官方标注「内邀接入中」, 申请到白名单后自动可用' },
  getMuteState: { open: true, human: '群禁言状态查询: 机器人需为群管理员' },
  setMute: { open: true, human: '设置禁言: 机器人需为群管理员' },
};

export interface MemberInfo {
  member_openid: string;
  username?: string;
  member_role?: string;
}

export interface JoinRequest {
  join_request_id: string;
  risk_tips?: string;
  union_openid?: string;
  member_openid: string;
  username?: string;
  apply_at?: string;
  apply_source?: 'self_apply' | 'invited';
  invited_by?: string;
  bot?: boolean;
  verify_info?: { method?: string; verify_message?: string; review_qa_list?: Array<{ question: string; answer: string }> };
}

/** 官方 verify_info.method 枚举 → 中文(用户可见)。未知枚举回落原文 */
const VERIFY_METHOD_HUMAN: Record<string, string> = {
  admin_review_qa: '问题验证(需管理员审核)',
  admin_review: '管理员审核',
  free_join: '自由进群',
  qa: '问题验证',
};

/**
 * 入群申请的"验证信息"人话化:
 *   - review_qa_list 有内容 → 逐条「问题:xxx / 答案:yyy」;
 *   - 否则 verify_message 有值 → 直接显示用户填的答案(如「我是小号」);
 *   - 否则 method 有值 → 翻译成中文(admin_review_qa 这类英文枚举不该露给用户);
 *   - 都没有 → ''(无验证, 调用方显示 '-' 或不显示)。
 */
export function verifyHuman(vi?: { method?: string; verify_message?: string; review_qa_list?: Array<{ question?: string; answer?: string }> }): string {
  const qa = vi?.review_qa_list?.filter((x) => x && (x.question || x.answer));
  if (qa && qa.length) {
    return qa.map((x) => `${x.question ?? '问题'}「${x.answer ?? '(未填)'}」`).join('；');
  }
  if (vi?.verify_message) return vi.verify_message;
  if (vi?.method) return VERIFY_METHOD_HUMAN[vi.method] ?? `验证方式:${vi.method}`;
  return '';
}

export interface MuteState {
  global_rule?: { mode?: 'none' | 'always' | 'schedule'; schedule_rules?: unknown[]; recurring_rules?: unknown[] };
  members?: Array<{ member_openid: string; mute_expire_at?: string; username?: string; union_openid?: string }>;
}

export type ApiResult<T> = { ok: true; data: T } | { ok: false; err: { code: string; human: string } };

/**
 * 官方错误码 → 人话(可扩充; code 映射不到时回落通用文案)。
 * 2026-09-12 增强(主人要求"错误人话化"): 不只说"哪里错了", 还要给**可执行的下一步** ——
 * 之前只覆盖群管理类码, 发消息类的报错会把裸码抛给用户/AI(如"被动回复时间或次数超过限制"),
 * 以致 AI 得自己猜怎么绕。
 */
export function mapErrHuman(code: string | number, gateHuman?: string): string {
  const c = String(code);
  const table: Record<string, string> = {
    // ── 群管理/权限类 ──
    '11253': gateHuman || '该能力官方尚未开放/未授权(内邀中或需白名单), 请联系平台运营',
    '11703': gateHuman || '机器人无该接口权限: 需为该群管理员, 或该能力尚未对应用开放(探针实测 2026-09-05)',
    '40103004': '不能操作该成员: 群主/管理员/机器人不可被禁言(只能禁普通成员)',
    // ★ 2026-11-17（批量移除正式开放时补的）：两条都是"开关没开"，不是代码问题 —— 说清楚去哪开
    '40103011': '机器人关闭了「移除群成员」权限 → 去 QQ 开放平台 WEB 管理端把这个开关打开',
    '40103012': '群主关闭了操作权限 → 让群主在群设置里给机器人打开「移除群成员」',
    '11202': '接口调用异常, 请稍后重试',
    '11201': '机器人不在该群或参数错误',
    '40101': '频控: 请求太快, 稍等再试',
    '403': '机器人缺少群管理员身份或未授权',
    '401': '访问凭证无效, 请刷新后重试',
    '11001': '接口或参数不正确(实测: 调用的 API 路径/字段写错时会返回它) —— 检查 URL 与参数, 不是网络问题',
    // ── 消息发送类(2026-09-12 补; 2026-12-16 对齐官方 60 分钟被动窗) ──
    '304103': '被动回复的 msg_id 已过期(官方窗口 60 分钟): 去掉 msg_id 改**主动消息**, 或等群里有人先说一句',
    '40034005': '回复的 msg_id 已过期(被动回复 60 分钟内有效): 改**主动消息**发送, 或让群里先有人说话',
    '304036': '机器人没有 Markdown 模板权限: 改用 `type=text` 纯文本(或去 QQ 开放平台申请 Markdown 模板)',
    '40034008': 'markdown 参数里有空值: 每个模板参数都要有值',
    '40034009': 'markdown 参数里有换行符: 去掉参数中的换行',
    '40034010': '模板参数里不能含 markdown 语法: 参数用纯文本',
    '40034006': '内容违规: 改一下措辞(去掉敏感词/可疑链接)',
    '40034029': '键盘按钮超限(最多 5 行 × 每行 10 个): 减少按钮数量',
    '304004': '无权限使用该 ARK 模板',
    '305007': 'keyboard 结构不对: 检查 rows/buttons 层级',
    '340069': 'msg_type 无效: 只能 0=文本 / 2=markdown / 7=富媒体',
    '22006': '消息类型与内容不匹配: msg_type 要和实际内容字段对应',
    '40034004': '富媒体转存失败(平台没能下载你的 URL): 换可直连的直链, 或改用本地文件上传后重试',
    '304080': 'file_info 无效/已过期: 重新上传文件再发(带 ttl)',
    '304064': '订阅消息未授权: 需用户先授权订阅',
    '40030001': '指令面板/菜单参数错误: 检查字段格式、类型和长度限制',
    '40030006': '指令面板不存在: 检查 panel_id 是否已被删除',
    '40030008': 'URL 格式错误: 链接必须以 https:// 开头',
    '40030009': '指令面板操作进行中(并发冲突): 稍等 1~2 秒重试',
    '40030011': '生效场景不合法: scope 仅支持 c2c / group / channel / dm',
    '40030012': '生效范围不合法: target_type 仅支持 all / specific(频道仅支持 all)',
    '40030013': '超出数量限制: 每机器人最多 20 个面板、每面板最多 20 项、单次最多绑定 20 个目标、自定义菜单最多 10 项',
    '40030014': '菜单类型不合法: 仅支持 switch / send_message / link / menu',
    '40030015': '面板元素类型不合法: 仅支持 command / link',
    '40030016': '必填字段缺失: 检查面板/菜单必填项',
    '40030017': '操作类型不合法: op 仅支持 add / del',
    '40030018': '当前场景不支持此操作: 检查 scope 与目标字段是否匹配',
    '40030020': '内容存在安全风险: 请修改面板/菜单文案后重试',
    '40030021': '全局面板(target_type=all)不支持绑定指定群/用户: 请改用 specific 面板',
  };
  const hit = table[c] ?? table[String(Number(c))];
  if (hit) return hit;
  // 有些错误不是数字码而是官方 message 文本(如"被动回复时间或次数超过限制") → 关键词兜底, 同样给下一步
  if (!/^\d+$/u.test(c)) {
    if (/被动|回复.*(超|限)/u.test(c)) {
      return `被动回复超限(普通群 5 条 / 私聊 4 条 / 管理员群 50 条, 60 分钟窗口): 去掉 msg_id 改主动消息, 或隔 5 秒重试 · 原文: ${c}`;
    }
    if (/频|限流|太快|too\s*many/iu.test(c)) return `触发频控, 等 5～10 秒再试 · 原文: ${c}`;
    if (/过期|expire/iu.test(c)) return `引用的消息已过期(被动回复 60 分钟窗口): 改用主动消息 · 原文: ${c}`;
    if (/markdown|模板/iu.test(c)) return `Markdown 模板问题: 改用 type=text 纯文本最稳 · 原文: ${c}`;
  }
  return `调用失败(错误码 ${c}), 请稍后重试`;
}

/** 可重试的瞬时 HTTP 状态码（429 限流 / 502-504 网关抖动） */
const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 4_000;
const RETRY_AFTER_CAP_MS = 30_000;
const MAX_HTTP_RETRIES = 3;

/**
 * 解析 HTTP `Retry-After` 响应头（支持秒数与 HTTP-date），返回应等待毫秒数；非法/缺失返回 undefined。
 */
export function parseRetryAfterMs(headerVal: string | null | undefined, nowMs = Date.now()): number | undefined {
  const s = String(headerVal ?? '').trim();
  if (!s) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const sec = Number(s);
    if (!Number.isFinite(sec) || sec < 0) return undefined;
    return Math.min(RETRY_AFTER_CAP_MS, Math.round(sec * 1000));
  }
  const dateMs = Date.parse(s);
  if (Number.isFinite(dateMs)) {
    const diff = dateMs - nowMs;
    return Math.min(RETRY_AFTER_CAP_MS, Math.max(0, diff));
  }
  return undefined;
}

/** 计算第 retryIdx 次（0 起）退避毫秒：Retry-After 优先，否则 1s / 2s / 4s 指数退避 */
export function computeRetryBackoffMs(retryIdx: number, retryAfterMs?: number): number {
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return Math.min(RETRY_AFTER_CAP_MS, Math.round(retryAfterMs));
  }
  const exp = RETRY_BASE_MS * Math.pow(2, Math.max(0, retryIdx));
  return Math.min(RETRY_MAX_MS, exp);
}

function sleepMs(ms: number): Promise<void> {
  return ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));
}

/** 官方 PUT /interactions/{id} 支持的状态码：0=成功 1=操作失败 2=操作频繁 3=重复操作 4=没有权限 5=仅管理员操作 */
export type InteractionAckCode = 0 | 1 | 2 | 3 | 4 | 5;

/** 官方 GET /v2/groups/{group_openid}/bot_state 响应结构 */
export interface BotGroupState {
  member_openid?: string;
  joined_at?: string;
  allow_proactive_msg?: boolean;
  recv_msg_setting?: 'all' | 'only_mention' | 'mention_and_context' | string;
  member_role?: 'member' | 'admin' | 'owner' | string;
  /** 2026-12-11 官方新增：管理员权限项及群主授权状态 */
  admin_permissions?: Array<{ permission?: string; group_authorized?: boolean }>;
}

/** 官方指令面板（/v2/panels）类型定义 */
export type PanelScope = 'c2c' | 'group' | 'channel' | 'dm';
export type PanelTargetType = 'all' | 'specific';

export interface PanelItem {
  type: 'command' | 'link';
  /** 最多 14 字符（约 7 汉字）；type=command 时点击后填入聊天输入框 */
  name: string;
  /** 最多 30 字符（约 15 汉字） */
  desc?: string;
  /** true 时仅群/频道管理员可点击 */
  only_admin?: boolean;
  /** 仅 type=link 有效，必须 https:// 开头 */
  link?: string;
}

export interface PanelConfig {
  items: PanelItem[];
  /** 开发者备注，最多 255 字符，不对用户展示 */
  remark?: string;
  version?: number;
}

export interface PanelRecord {
  panel_id: string;
  scope: PanelScope;
  target_type: PanelTargetType;
  panel: PanelConfig;
  created_at?: string;
  updated_at?: string;
  version?: number;
  user_openids?: string[];
  group_openids?: string[];
}

export interface PanelListResult {
  records: PanelRecord[];
  next_cursor?: string;
  is_end?: boolean;
}

/** 官方全局自定义菜单（/v2/menu，仅 C2C 全局生效）类型定义 */
export interface MenuSubItem {
  name: string;
  type: 'send_message' | 'link';
  send_message?: string;
  link?: string;
}

export interface MenuSwitch {
  switch_id: string;
  default?: boolean;
}

export interface MenuItem {
  name: string;
  type: 'switch' | 'send_message' | 'link' | 'menu';
  send_message?: string;
  link?: string;
  switch?: MenuSwitch;
  sub_menu_items?: MenuSubItem[];
}

export interface MenuConfig {
  items: MenuItem[];
}

export interface MenuResponse {
  version?: number;
  menu?: MenuConfig;
}

/** 官方 GET /v2/groups/{group_openid}/announces（2026-12-11 新增） */
export interface GroupAnnouncement {
  content?: string;
  publish_time?: string;
  pinned?: boolean;
  publisher_openid?: string;
  publisher_name?: string;
  read_count?: number;
  images?: string[];
  type?: 'announcement' | 'instruction' | string;
}

export interface GroupAnnouncesResult {
  announces: GroupAnnouncement[];
  next_cursor?: string;
}

const BOT_STATE_CACHE_TTL_MS = 5 * 60_000;
const BOT_STATE_FAIL_TTL_MS = 60_000;
const BOT_STATE_DENIED_TTL_MS = 30 * 60_000;
const BOT_STATE_DENIED_CODES = new Set(['11253', '11703']);
const DEV_QUOTA_CACHE_TTL_MS = 10 * 60_000;
const DEV_QUOTA_CACHE_MAX = 1000;

/** per-appId token 缓存(带过期提前刷新与并发单飞 + 429/5xx 退避重试) */
class TokenCache {
  private cache = new Map<string, { token: string; expireAt: number }>();
  private inflight = new Map<string, Promise<string>>();

  async get(appId: string, appSecret: string, deadlineAt?: number): Promise<string> {
    const hit = this.cache.get(appId);
    if (hit && Date.now() < hit.expireAt - 30_000) return hit.token;
    const makeTimeoutErr = () => {
      const e = new Error('getAppAccessToken deadline exceeded');
      e.name = 'TimeoutError';
      return e;
    };
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
      throw makeTimeoutErr();
    }
    let p = this.inflight.get(appId);
    if (!p) {
      p = (async () => {
        for (let retry = 0; ; retry += 1) {
          const res = await fetch(TOKEN_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ appId, clientSecret: appSecret }),
            // ★ 4.3：**必须有超时** —— 原来裸 fetch，网络卡住时这个 Promise 会一直挂着，
            //   而它还是 inflight 单飞的：后续所有调用都排队等它，整个群管理接口全部卡死。
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) {
            const ra = parseRetryAfterMs(res.headers?.get?.('retry-after'));
            // 释放连接（不消费正文的话这条响应会占着 socket）
            try { await res.body?.cancel(); } catch { /* ignore */ }
            if (RETRYABLE_HTTP_STATUSES.has(res.status) && retry < 2) {
              await sleepMs(computeRetryBackoffMs(retry, ra));
              continue;
            }
            throw new Error(`getAppAccessToken HTTP ${res.status}`);
          }
          // ★ 4.3（第三版修正）：**不要用 `json().catch(() => ({}))`** ——
          //   它会把正文读取的超时/中断也吞成 `{}`，于是 `call()` 的分类器看到的是
          //   "getAppAccessToken 失败: 200"（NETWORK_ERROR），而不是真实的 TIMEOUT。
          //   改成先 `text()`（传输异常原样上抛），只把 **JSON 解析失败**兜成 `{}`。
          const rawText = await res.text();
          let j: { access_token?: string; expires_in?: number; code?: number; message?: string } = {};
          if (rawText.trim() !== '') {
            try { j = JSON.parse(rawText) as typeof j; } catch { j = {}; }
          }
          if (!j.access_token) {
            throw new Error(`getAppAccessToken 失败: ${j.code ?? res.status} ${j.message ?? ''}`);
          }
          // ★ 4.3：expires_in 做有限正数校验（防平台返回字符串/负数把缓存算成"已过期"）
          const expSec = Number(j.expires_in);
          const ttl = Number.isFinite(expSec) && expSec > 0 ? expSec : 7200;
          this.cache.set(appId, { token: j.access_token, expireAt: Date.now() + ttl * 1000 });
          return j.access_token;
        }
      })().finally(() => this.inflight.delete(appId));
      // 防止带 deadline 的调用提前放弃后，共享 inflight 失败触发 unhandledRejection
      p.catch(() => undefined);
      this.inflight.set(appId, p);
    }
    if (deadlineAt === undefined) return p;
    const remain = deadlineAt - Date.now();
    if (remain <= 0) throw makeTimeoutErr();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(makeTimeoutErr()), remain);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * ★★ 4.3：作废缓存（401 重试用）。
   *
   * @param expected 只作废**这一个** token —— 并发两个 401 时，后到的那个不能把
   *   刚换好的新 token 也清掉（否则会陷入"清缓存 → 再取 → 再 401"的抖动）。
   */
  invalidate(appId: string, expected?: string): void {
    const hit = this.cache.get(appId);
    if (!hit) return;
    if (expected !== undefined && hit.token !== expected) return;
    this.cache.delete(appId);
  }
}

/** 本实例诊断日志(与 channel-tools 同款: 设 QQBOT_DIAG_FILE 才写) */
const DIAG = process.env.QQBOT_DIAG_FILE || '';
function diag(line: string): void {
  if (!DIAG) return;
  try { appendFileSync(DIAG, `${new Date().toISOString()} ${line}\n`); } catch { /* ignore */ }
}

export interface GroupAdminOptions {
  appId: string;
  appSecret: string;
  /** 非官方能力门控覆盖(测试/开放后置 true), 默认读 FEATURE_GATES */
  featureOverrides?: Record<string, boolean>;
  logDir?: string;
}

export class GroupAdminClient {
  private readonly tokens = new TokenCache();
  private readonly gates: Record<string, boolean>;
  /** per-instance 机器人群内状态缓存（成功 5 分钟 / 临时失败 60 秒 / 11253 无权限 30 分钟冷却） */
  private readonly botStateCache = new Map<
    string,
    { ok: true; state: BotGroupState; expireAt: number } | { ok: false; err: { code: string; human: string }; expireAt: number }
  >();
  private readonly botStateInflight = new Map<string, Promise<ApiResult<BotGroupState>>>();
  /** 每个群最新的 bot_state 请求代次，防止较早完成的旧请求覆盖较新 force 刷新结果 */
  private readonly botStateReqGen = new Map<string, number>();
  /** per-instance 开发者（owner[0]）群高配额探测缓存（成功 10 分钟 / 无权限冷却 30 分钟 / 临时失败 60 秒） */
  private readonly devQuotaCache = new Map<string, { highQuota: boolean; expireAt: number }>();
  private readonly devQuotaInflight = new Map<string, Promise<boolean>>();
  private readonly devQuotaReqGen = new Map<string, number>();
  private readonly devQuotaGroupGen = new Map<string, number>();
  /** 实例内全局单调递增代次序号：即使 Map 裁剪旧条目，新代次也绝不会与在途旧请求发生碰撞复用 */
  private nextGenSeq = 0;
  /** 无接口权限（11253/11703）端点级冷却（30 分钟），避免未进白名单的机器人逐群反复试探 */
  private groupInfoDeniedUntil = 0;
  private memberInfoDeniedUntil = 0;
  /** 429 限流端点级短冷却（60 秒），与 11253 权限拒绝严格分开，不把临时限流误判为 30 分钟无权限 */
  private groupInfoRateLimitedUntil = 0;
  private memberInfoRateLimitedUntil = 0;

  constructor(private readonly opts: GroupAdminOptions) {
    this.gates = Object.fromEntries(
      Object.entries(FEATURE_GATES).map(([k, v]) => [k, opts.featureOverrides?.[k] ?? v.open]),
    );
  }

  private gate(name: string): { ok: false; err: { code: string; human: string } } | null {
    if (this.gates[name] !== false) return null;
    const g = FEATURE_GATES[name];
    return { ok: false, err: { code: 'FEATURE_NOT_OPEN', human: g?.human ?? '该能力官方尚未开放, 等待公测' } };
  }

  private async call<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    callOpts?: { maxRetries?: number; timeoutMs?: number },
  ): Promise<ApiResult<T>> {
    // ★★ 4.3：**401 自动重试一次** + 鲁棒性 P1：**429/502/503/504 退避重试**。
    //   · 401/11244：用 `invalidate(expected)` 只作废本次用的 token 后立刻重发一次；
    //   · 429/502/503/504：仅对幂等/带 msg_seq 的请求（GET/DELETE/PUT 或含 msg_seq 的 POST）重试最多 3 次，
    //     优先遵从 Retry-After，否则 1s / 2s / 4s 退避（思路参考社区维护版 RrOrange/dsh-qqbot）。
    const maxRetries = typeof callOpts?.maxRetries === 'number' ? Math.max(0, callOpts.maxRetries) : MAX_HTTP_RETRIES;
    const deadlineAt = typeof callOpts?.timeoutMs === 'number' && Number.isFinite(callOpts.timeoutMs)
      ? Date.now() + Math.max(100, Math.round(callOpts.timeoutMs))
      : undefined;
    const canRetryTransient = maxRetries > 0 && (
      method === 'GET' || method === 'DELETE' || method === 'PUT'
      || (method === 'POST' && body !== null && typeof body === 'object' && 'msg_seq' in (body as Record<string, unknown>))
    );
    let authRetried = false;
    let httpRetries = 0;
    for (;;) {
      try {
        const token = await this.tokens.get(this.opts.appId, this.opts.appSecret, deadlineAt);
        const remainMs = deadlineAt !== undefined ? deadlineAt - Date.now() : 15_000;
        if (remainMs <= 0) {
          return { ok: false, err: { code: 'TIMEOUT', human: mapErrHuman('TIMEOUT') } };
        }
        const res = await fetch(`${API_BASE}${path}`, {
          method,
          headers: {
            authorization: `QQBot ${token}`,
            'content-type': 'application/json',
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          // ★ 4.3：所有官方 API 调用都带超时（原来裸 fetch，网络卡住会把调用方一起挂住）
          signal: AbortSignal.timeout(Math.min(15_000, Math.max(50, remainMs))),
        });
        if (!res.ok && RETRYABLE_HTTP_STATUSES.has(res.status) && canRetryTransient && httpRetries < maxRetries) {
          const ra = parseRetryAfterMs(res.headers?.get?.('retry-after'));
          try { await res.body?.cancel(); } catch { /* ignore */ }
          const waitMs = computeRetryBackoffMs(httpRetries, ra);
          if (deadlineAt !== undefined && Date.now() + waitMs >= deadlineAt) {
            return { ok: false, err: { code: 'TIMEOUT', human: mapErrHuman('TIMEOUT') } };
          }
          httpRetries += 1;
          diag(`[group-admin] ${method} ${path} → HTTP ${res.status}, retry #${httpRetries} after ${waitMs}ms`);
          await sleepMs(waitMs);
          continue;
        }
        // ★★ 4.3（第二版修正）：**读正文用 text() 而不是 json().catch(() => ({}))** ——
        //   15s 超时也会中止正文读取；原来 catch 成 `{}` 后 `res.ok` 为真 ⇒ 返回 ok:true，
        //   而正文里的错误码根本没读到（broadcast 会把它当成功、不再重试该目标）。
        // ★ 2026-12-17：成功响应（res.ok）的非 JSON / 原始值 JSON 以及 GET 空正文必须显式报错（ok:false），
        //   不再静默转成 `{}`，这样 QQ Go 后端对「从未配过菜单的新机器人」返回的合法空 JSON `{}` 才能放心识别为“当前尚无菜单”。
        // ★ 2026-12-18（PR #154 复审 Major）：**只对 res.ok 做正文格式拒绝**。
        //   HTTP 401 / 429 / 5xx 的正文常是网关 HTML 或纯文本，解析失败时必须沿用 `j = {}` 落到下方
        //   按 `res.status` 的处理链（401 作废 token 重试一次、保留真实状态码），绝不能被 INVALID_JSON 吞掉。
        //   顶层 JSON 数组（个别频道接口，如 /users/@me/guilds）按 `{ data: [...] }` 承接，不一刀切拒绝；
        //   “顶层必须是对象”的业务约束下沉到具体调用方（如设置页私聊菜单校验）。
        const rawText = await res.text();
        const trimmed = rawText.trim();
        let j: { code?: number | string; message?: string; data?: unknown } & Record<string, unknown> = {};
        if (trimmed !== '') {
          let parsed: unknown;
          let parseOk = true;
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            parseOk = false;
          }
          if (parseOk && parsed !== null && typeof parsed === 'object') {
            j = (Array.isArray(parsed) ? { data: parsed } : parsed) as typeof j;
          } else if (res.ok) {
            diag(`[group-admin] ${method} ${path} → ${res.status} ${parseOk ? 'INVALID_JSON_TYPE' : 'INVALID_JSON'}`);
            return {
              ok: false,
              err: { code: 'INVALID_JSON', human: parseOk ? 'QQ 接口返回非对象 JSON 响应' : 'QQ 接口返回非 JSON 响应' },
            };
          }
          // !res.ok 且正文不可解析：保持 j = {}，交给下方按 HTTP 状态码处理（含 401 刷新）
        } else if (method === 'GET' && res.ok) {
          diag(`[group-admin] ${method} ${path} → ${res.status} EMPTY_BODY`);
          return { ok: false, err: { code: 'EMPTY_BODY', human: 'QQ 接口返回空正文' } };
        }
        diag(`[group-admin] ${method} ${path} → ${res.status} code=${j.code ?? '-'} ${res.ok ? 'ok' : j.message ?? ''}${authRetried || httpRetries > 0 ? ' (retry)' : ''}`);
        if (res.ok && (j.code === undefined || j.code === 0)) {
          return { ok: true, data: (j.data ?? j) as T };
        }
        const code = String(j.code ?? res.status);
        // 401 / 11244（token 无效）→ 作废本次 token 再试一次
        const isAuthErr = res.status === 401 || code === '401' || code === '11244';
        if (isAuthErr && !authRetried) {
          authRetried = true;
          try { this.tokens.invalidate(this.opts.appId, token); } catch { /* ignore */ }
          continue;
        }
        return { ok: false, err: { code, human: mapErrHuman(code) } };
      } catch (err) {
        // ★★ 4.3（第二版修正）：**超时/断网必须收敛成 ApiResult，不能往外抛** ——
        //   本方法的契约是 `@returns { ok:false, err }`，而所有调用方都只判 `if (!r.ok)`。
        //   原来加了 `AbortSignal.timeout` 但没包 try/catch ⇒ 超时会直接 reject，把调用方炸掉。
        const e = err as { name?: string; code?: string; message?: string };
        // 名字/码之外再看 message —— 不同运行时（undici / node fetch / 代理）的 AbortError
        // 命名不一致，只认 name 会漏判成 NETWORK_ERROR。
        const isTimeout = e?.name === 'TimeoutError' || e?.name === 'AbortError'
          || e?.code === 'ABORT_ERR' || e?.code === 'UND_ERR_CONNECT_TIMEOUT'
          || /abort|timeout|timed out/i.test(String(e?.message ?? ''));
        const code = isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR';
        diag(`[group-admin] ${method} ${path} → ${code} ${e?.message ?? String(err)}`);
        // 超时不重试（写接口重试有副作用风险）；网络错误也不重试，交给调用方决定
        return {
          ok: false,
          err: {
            code,
            human: isTimeout ? '官方接口超时（15 秒无响应），请稍后重试' : '网络异常，请检查连接后重试',
          },
        };
      }
    }
    // 理论不可达（循环内必有 return）；保底给个明确错误
    return { ok: false, err: { code: 'RETRY_EXHAUSTED', human: '鉴权失败，已重试一次' } };
  }

  /**
   * 获取【单个】群成员信息 —— 重点是它返回 `username`（昵称）。
   *
   * ⚠️ 2026-10-05：官方文档对该接口标注「该能力正在内邀接入中，敬请期待」，
   *   错误码 11253 = 应用无接口访问权限（仅白名单机器人可用）。
   *   所以它只适合当**兜底**：调用方拿到 FEATURE_NOT_OPEN / 11253 就静默回落，别报错。
   *   一旦申请到权限，把 FEATURE_GATES.getMemberInfo.open 改 true 即自动生效。
   */
  /**
   * 【给自定义事件模块用】带 token 的**通用**官方 API 调用。
   *
   * 价值：框架负责 access_token 的获取与缓存（per-appId + 并发单飞）—— 这是模块自己做不到的
   *   （它拿不到 appSecret）。模块只管给 path，就能调任意官方接口：查成员、发消息、撤回、
   *   上传媒体、禁言、入群审批……
   *
   * @param method GET/POST/PATCH/DELETE
   * @param path   不含 host 的路径，形如 /v2/groups/{group_openid}/members/{member_openid}
   * @param body   可选 JSON body
   * @returns { ok:true, data } | { ok:false, err:{ code, human } }（human 已是人话）
   *
   * ⚠️ 2026-10-05：**不做**能力门控（FEATURE_GATES 是给"已知未开放"的主流程用的）；
   *   未开放的接口会走官方错误码（如 11253），调用方自己看 err.code 判定。
   *   path 也不做白名单（模块是主人自己写的代码，沙箱边界不在这一层）。
   */
  async apiCall(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<ApiResult<unknown>> {
    const p = String(path || '').trim();
    if (!p.startsWith('/')) {
      return { ok: false, err: { code: 'BAD_PATH', human: 'path 必须以 / 开头（不含 host），例如 /v2/groups/{gid}/members/{mid}' } };
    }
    return this.call<unknown>(method, p, body);
  }

  /**
   * 获取用户基本信息（2026-11-17 官方新增）
   *
   * `GET /v2/users/{user_openid}/info` → `{ username, allow_proactive_msg, avatar }`
   *
   * 和 `getMemberInfo` 的区别：**这个不需要在同一个群里**，只要 openid 就能查；
   * 而且它是**唯一一条还开着的**"拿名字"的路 —— `listMembers`/`getMemberInfo`
   * 都还在内邀中（`open: false`）。
   *
   * 实测用途：新成员入群时用它的 openid 查一次，把 username 填进群成员台账，
   * 从此不依赖"他在群里发过言"。
   */
  async getUserInfo(userOpenid: string): Promise<ApiResult<{ username?: string; allow_proactive_msg?: boolean; avatar?: string }>> {
    return this.call('GET', `/v2/users/${encodeURIComponent(userOpenid)}/info`);
  }

  async getMemberInfo(gid: string, memberOpenid: string): Promise<ApiResult<MemberInfo>> {
    const blocked = this.gate('getMemberInfo')
    if (blocked) return blocked
    return this.call('GET', `/v2/groups/${encodeURIComponent(gid)}/members/${encodeURIComponent(memberOpenid)}`)
  }

  /** 获取群成员列表(🔴 未开放, 完整实现保留, 开放即用) */
  async listMembers(gid: string, cursor = ''): Promise<ApiResult<{ members: MemberInfo[]; next_cursor: string }>> {
    const blocked = this.gate('listMembers');
    if (blocked) return blocked;
    const q = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
    return this.call('GET', `/v2/groups/${encodeURIComponent(gid)}/members${q}`);
  }

  /**
   * 批量移除成员（踢人）
   *
   * ★ 2026-11-17：官方把这个能力从「内邀中，敬请期待」改成**正式开放**
   *   （旧文档那句"该能力正在内邀接入中"已删）。实测 `/kick2` 直接踢成功。
   *
   * ⚠️ 同日文档把 **`add_to_member_blacklist` 参数删掉了**，请求体只剩 `member_openids`。
   *   但实测响应里**仍然回 `add_to_member_blacklist_fail_openids`** ⇒ 服务端还认这个字段。
   *   处理：默认**不传**（跟文档一致），要拉黑就显式传——**当 deprecated 用**，
   *   别把它写进新逻辑里，官方随时可能真删。
   *
   * 新增错误码（这次文档补的）：
   *   40103011 机器人关闭了「移除群成员」→ 去 WEB 管理端打开
   *   40103012 群主关闭了操作权限     → 让群主在群设置里给机器人打开
   */
  async removeMembers(
    gid: string,
    memberOpenids: string[],
    addToBlacklist = false,
  ): Promise<ApiResult<{ remove_members_result: string; add_to_member_blacklist_fail_openids: string[] }>> {
    const blocked = this.gate('removeMembers');
    if (blocked) return blocked;
    return this.call('POST', `/v2/groups/${encodeURIComponent(gid)}/batch_remove_members`, {
      member_openids: memberOpenids,
      // deprecated（2026-11-16 官方文档已移除该字段）：只在明确要求拉黑时才带
      ...(addToBlacklist ? { add_to_member_blacklist: true } : {}),
    });
  }

  /** 入群申请列表(🟡 群管理员) */
  async listJoinRequests(gid: string, cursor = '', limit = 20): Promise<ApiResult<{ list: JoinRequest[]; next_cursor: string }>> {
    const q = new URLSearchParams();
    if (cursor) q.set('cursor', cursor);
    if (limit && limit !== 20) q.set('limit', String(limit));
    const qs = q.toString() ? `?${q}` : '';
    return this.call('GET', `/v2/groups/${encodeURIComponent(gid)}/join_request_list${qs}`);
  }

  /** 审批入群申请(🟡 群管理员; op: approve | decline) */
  async approveJoinRequest(
    gid: string,
    memberOpenid: string,
    op: 'approve' | 'decline',
    opts?: { join_request_id?: string; reject_reason?: string; add_to_blacklist?: boolean },
  ): Promise<ApiResult<Record<string, never>>> {
    return this.call('POST', `/v2/groups/${encodeURIComponent(gid)}/approval_join_request/${encodeURIComponent(memberOpenid)}`, {
      op,
      ...(opts?.join_request_id ? { join_request_id: opts.join_request_id } : {}),
      ...(op === 'decline' && opts?.reject_reason ? { reject_reason: opts.reject_reason } : {}),
      ...(opts?.add_to_blacklist ? { add_to_member_blacklist: true } : {}),
    });
  }

  /** 查询群禁言状态(🟡 群管理员) */
  async getMuteState(gid: string): Promise<ApiResult<MuteState>> {
    return this.call('GET', `/v2/groups/${encodeURIComponent(gid)}/restrict_chat_setting`);
  }

  /** 获取群基本信息(群名/人数/群主 openid 等; 2026-12-11 起 30 QPS; 11255=群不存在或已注销) */
  async getGroupInfo(gid: string): Promise<ApiResult<{
    group_openid?: string; group_name?: string; group_finger_memo?: string;
    group_class_text?: string; group_tags?: string[]; group_member_num?: number;
    union_group_openid?: string; owner_openid?: string; owner_union_openid?: string;
  }>> {
    return this.call('GET', `/v2/groups/${encodeURIComponent(gid)}/info`);
  }

  /**
   * 设置群成员禁言(🟡 群管理员; 单次≤20 人; 只能操作普通成员, 不能禁群主/管理员/机器人; 最长 30 天)
   * @param memberOpenid 目标成员
   * @param muteExpireAt RFC3339 到期时间(如 '2026-08-05T11:23:05+08:00'); 传 null = 立即解除禁言(del)
   */
  async setMemberMute(
    gid: string,
    memberOpenid: string | string[],
    muteExpireAt: string | null,
  ): Promise<ApiResult<Record<string, never>>> {
    // 2026-09-12: 支持**批量**(官方单次 ≤20 人) —— 一次 request 带多条 members, 避免 N 次调用
    const ids = (Array.isArray(memberOpenid) ? memberOpenid : [memberOpenid])
      .map((v) => String(v).trim()).filter(Boolean).slice(0, 20);
    const members = ids.map((id) => (muteExpireAt
      ? { op: 'add', member_openid: id, mute_expire_at: muteExpireAt }
      : { op: 'del', member_openid: id, mute_expire_at: '' }));
    const url = `/v2/groups/${encodeURIComponent(gid)}/restrict_chat_setting`;
    // ⚠️ 2026-09-12 实测: **禁言(add)** 一次放多个成员会报 50015013(只传 1 个正常), 而**解除(del) 支持批量** ——
    // 官方文档写的是数组, 线上只吃单个 → add **逐条发**(≤20 次, 远低于 100 QPS), del 一次发完(见下)。
    if (ids.length === 0) return this.call('POST', url, { members: [] });
    if (!muteExpireAt) return this.call('POST', url, { members }); // del(解除): 支持一次多个, 直接发
    let last: ApiResult<Record<string, never>> = { ok: true, data: {} };
    for (let k = 0; k < ids.length; k++) {
      last = await this.call('POST', url, { members: members.slice(k, k + 1) });
      if (!last.ok) return last;
    }
    return last;
  }

  /**
   * 以机器人身份向群发送消息(面板"代发消息"用; 官方被动消息接口, 建议群内先有交互)。
   * 自动选通道: 内容含 QQ 交互标签 → markdown 通道(msg_type:2, QQ 端才会渲染成可点标签;
   *   实测 2026-09-06: 高亮 @ 格式 = `<@openid>`(无斜杠) 或 `<qqbot-at-user id="openid" />`;
   *   纯文本 msg_type:0 会原样显示标签); 否则纯文本(msg_type:0)。
   */
  async sendGroupText(gid: string, content: string): Promise<ApiResult<{ id?: string }>> {
    // ★★ 2026-11-14 修（审查发现）：原来只取'秒数 % 1e6' —— **同一秒内两次发送会拿到同一个 msg_seq**，
    //   官方按重复消息拒收/去重 ⇒ 丢消息（注释里自己写了'防同秒重复可加余数'却没实现）。
    //   现在用进程内单调递增计数器：同秒内 +1，跨秒以时间戳为基数，保证严格递增且不重复。
    const msgSeq = nextMsgSeq();
    const hasTag = /<@[A-Za-z0-9]+>|<qqbot-at-user|<qqbot-at-everyone|<qqbot-cmd-|<emoji:|<#/.test(content);
    const body: Record<string, unknown> = hasTag
      ? { markdown: { content }, msg_type: 2, msg_seq: msgSeq }
      : { content, msg_type: 0, msg_seq: msgSeq };
    return this.call('POST', `/v2/groups/${encodeURIComponent(gid)}/messages`, body);
  }

  /**
   * 向群发送自定义 markdown 卡片(带可选 keyboard 按钮)(2026-09-10 主人实测验证:
   * markdown 嵌网络图+按钮可渲染, 按钮 type:2 点击后 data 以指令消息回到群里)。
   * keyboard 结构: { content: { rows: [{ buttons: [{ id, render_data:{label,style}, action:{type,permission,data,enter} }] }] } }
   * 实测限制: 最多 5 行 × 每行 10 按钮 = 50 个（10 列时宽度很窄，每键建议仅填 1 字）; 超限报 40034029。
   * @returns 消息 id
   */
  async sendGroupCard(
    gid: string,
    markdown: string,
    keyboard?: Record<string, unknown>,
  ): Promise<ApiResult<{ id?: string }>> {
    const msgSeq = nextMsgSeq();   // ★ 与 sendGroupText 共用同一个生成器，避免两条路径撞号
    const body: Record<string, unknown> = { msg_type: 2, markdown: { content: markdown }, msg_seq: msgSeq };
    if (keyboard && keyboard.content) body.keyboard = keyboard;
    return this.call('POST', `/v2/groups/${encodeURIComponent(gid)}/messages`, body);
  }

  /** 以机器人身份向用户发私聊文本(c2c 主动消息; 同 sendGroupText 的通道选择逻辑) */
  async sendC2cText(userOpenid: string, content: string): Promise<ApiResult<{ id?: string }>> {
    const msgSeq = nextMsgSeq();   // ★ 与 sendGroupText 共用同一个生成器，避免两条路径撞号
    const hasTag = /<@[A-Za-z0-9]+>|<qqbot-at-user|<qqbot-at-everyone|<qqbot-cmd-|<emoji:|<#/.test(content);
    const body: Record<string, unknown> = hasTag
      ? { markdown: { content }, msg_type: 2, msg_seq: msgSeq }
      : { content, msg_type: 0, msg_seq: msgSeq };
    return this.call('POST', `/v2/users/${encodeURIComponent(userOpenid)}/messages`, body);
  }

  /**
   * 向私聊(c2c)发送 markdown 卡片 + 可选 keyboard(2026-09-10 主人要求卡片支持私聊)。
   * 官方 c2c 与群共用同一套 markdown/keyboard 结构, 仅 base path 不同。
   */
  async sendC2cCard(
    userOpenid: string,
    markdown: string,
    keyboard?: Record<string, unknown>,
  ): Promise<ApiResult<{ id?: string }>> {
    const msgSeq = nextMsgSeq();   // ★ 与 sendGroupText 共用同一个生成器，避免两条路径撞号
    const body: Record<string, unknown> = { msg_type: 2, markdown: { content: markdown }, msg_seq: msgSeq };
    if (keyboard && keyboard.content) body.keyboard = keyboard;
    return this.call('POST', `/v2/users/${encodeURIComponent(userOpenid)}/messages`, body);
  }

  /**
   * 撤回机器人自己发的消息(官方撤回窗口 2 分钟, 仅能撤自己发的)。
   * ⚠️ 2026-09-12 修(主人实测报 **11001**): 原实现打的是 `/v2/messages/{id}` —— **官方没有这个路径**,
   * 正确路径按场景分(官方文档已核对):
   *   群聊 DELETE `/v2/groups/{group_openid}/messages/{message_id}`
   *   单聊 DELETE `/v2/users/{user_openid}/messages/{message_id}`
   * @param peerId 群 openid(scope=group) 或 用户 openid(scope=c2c)
   * @param msgId  发送成功时返回的 message_id
   */
  async recallMessage(peerId: string, msgId: string, scope: 'group' | 'c2c' = 'group'): Promise<ApiResult<Record<string, unknown>>> {
    const base = scope === 'c2c' ? '/v2/users' : '/v2/groups';
    return this.call('DELETE', `${base}/${encodeURIComponent(peerId)}/messages/${encodeURIComponent(msgId)}`);
  }

  /**
   * 查询机器人在指定群内的状态（GET /v2/groups/{group_openid}/bot_state，30 QPM）。
   * 返回 member_role（member/admin/owner）、recv_msg_setting、allow_proactive_msg；
   * 内置 5 分钟实例级缓存与并发单飞。
   */
  async getBotState(gid: string, opts?: { force?: boolean }): Promise<ApiResult<BotGroupState>> {
    const id = String(gid ?? '').trim();
    if (!id) return { ok: false, err: { code: 'INVALID_GID', human: '缺少 group_openid' } };
    if (!opts?.force) {
      const hit = this.botStateCache.get(id);
      if (hit && Date.now() < hit.expireAt) {
        return hit.ok ? { ok: true, data: hit.state } : { ok: false, err: hit.err };
      }
    }
    let p = opts?.force ? undefined : this.botStateInflight.get(id);
    if (!p) {
      const reqGen = ++this.nextGenSeq;
      this.botStateReqGen.set(id, reqGen);
      pruneMapHead(this.botStateReqGen, DEV_QUOTA_CACHE_MAX);
      const req = this.call<BotGroupState>('GET', `/v2/groups/${encodeURIComponent(id)}/bot_state`).then((r) => {
        // 仅允许当前最新代次的请求写入缓存，避免先发后到的旧请求覆盖 force 刷新结果
        if (this.botStateReqGen.get(id) === reqGen) {
          if (r.ok) {
            this.botStateCache.set(id, { ok: true, state: r.data, expireAt: Date.now() + BOT_STATE_CACHE_TTL_MS });
          } else {
            // 负缓存冷却：无白名单权限（11253/11703）冷却 30 分钟，其他瞬时错误冷却 60 秒；force 可显式绕过
            const ttl = BOT_STATE_DENIED_CODES.has(r.err.code) ? BOT_STATE_DENIED_TTL_MS : BOT_STATE_FAIL_TTL_MS;
            this.botStateCache.set(id, { ok: false, err: r.err, expireAt: Date.now() + ttl });
          }
        }
        return r;
      }).finally(() => {
        if (this.botStateInflight.get(id) === req) this.botStateInflight.delete(id);
      });
      this.botStateInflight.set(id, req);
      p = req;
    }
    return p;
  }

  /** 同步读取缓存中的群内机器人状态（出站热路径不阻塞）；未命中或负缓存期返回 undefined */
  peekBotState(gid: string): BotGroupState | undefined {
    const hit = this.botStateCache.get(String(gid ?? '').trim());
    return hit && hit.ok && Date.now() < hit.expireAt ? hit.state : undefined;
  }

  /** 收到群状态/角色/权限变更事件时失效该群 bot_state 缓存并推进代次，同时移除在途单飞防止复用到变更前请求 */
  invalidateBotState(gid: string): void {
    const id = String(gid ?? '').trim();
    if (!id) return;
    this.botStateReqGen.set(id, ++this.nextGenSeq);
    pruneMapHead(this.botStateReqGen, DEV_QUOTA_CACHE_MAX);
    this.botStateCache.delete(id);
    this.botStateInflight.delete(id);
  }

  /** 同步读取缓存中的开发者群高配额资格（出站热路径不阻塞）；未命中或已过期返回 undefined */
  peekDeveloperHighQuota(gid: string, ownerOpenid: string): boolean | undefined {
    const g = String(gid ?? '').trim();
    const o = String(ownerOpenid ?? '').trim();
    if (!g || !o) return undefined;
    const hit = this.devQuotaCache.get(`${g}\u0000${o}`);
    return hit && Date.now() < hit.expireAt ? hit.highQuota : undefined;
  }

  /**
   * 探测机器人开发者（白名单第一位 ownerOpenid）在指定群是否为群主/管理员（享受官方 50 条被动配额）：
   * 1) 优先查 GET /v2/groups/{gid}/info（30 QPS）比对 owner_openid；
   * 2) 非群主时再查 GET /v2/groups/{gid}/members/{ownerOpenid}（30 QPM）看 member_role；
   * 均带端点级 11253 冷却（30 分钟）与每群缓存（10 分钟）及单飞防重。
   */
  async probeDeveloperHighQuota(gid: string, ownerOpenid: string, opts?: { force?: boolean }): Promise<boolean> {
    const g = String(gid ?? '').trim();
    const o = String(ownerOpenid ?? '').trim();
    if (!g || !o) return false;
    const key = `${g}\u0000${o}`;
    if (!opts?.force) {
      const hit = this.devQuotaCache.get(key);
      if (hit && Date.now() < hit.expireAt) return hit.highQuota;
    }
    let p = opts?.force ? undefined : this.devQuotaInflight.get(key);
    if (!p) {
      const reqGen = ++this.nextGenSeq;
      this.devQuotaReqGen.set(key, reqGen);
      pruneMapHead(this.devQuotaReqGen, DEV_QUOTA_CACHE_MAX);
      const groupGen = this.devQuotaGroupGen.get(g) ?? 0;
      const req = (async (): Promise<boolean> => {
        let highQuota = false;
        let definitive = false;
        let infoDenied = false;
        let memberDenied = false;
        let infoKnownOtherOwner = false;
        let sawRateLimit = false;
        // ① GET /v2/groups/{gid}/info（30 QPS）：2026-12-11 起含 owner_openid
        const now1 = Date.now();
        if (!opts?.force && now1 < this.groupInfoDeniedUntil) {
          infoDenied = true;
        } else if (!opts?.force && now1 < this.groupInfoRateLimitedUntil) {
          sawRateLimit = true;
        } else {
          const infoDeniedAtStart = this.groupInfoDeniedUntil;
          const infoRlAtStart = this.groupInfoRateLimitedUntil;
          const infoRes = await this.getGroupInfo(g);
          if (infoRes.ok) {
            // 仅清除本次请求开始前已存在的旧冷却，绝不抹掉并发期间其它探测新增的冷却
            if (this.groupInfoDeniedUntil === infoDeniedAtStart) this.groupInfoDeniedUntil = 0;
            if (this.groupInfoRateLimitedUntil === infoRlAtStart) this.groupInfoRateLimitedUntil = 0;
            const groupOwner = String(infoRes.data?.owner_openid ?? '').trim();
            if (groupOwner && groupOwner === o) {
              highQuota = true;
              definitive = true;
            } else if (groupOwner) {
              infoKnownOtherOwner = true;
            }
          } else if (BOT_STATE_DENIED_CODES.has(infoRes.err.code)) {
            infoDenied = true;
            this.groupInfoDeniedUntil = Math.max(this.groupInfoDeniedUntil, Date.now() + BOT_STATE_DENIED_TTL_MS);
          } else if (infoRes.err.code === '429') {
            sawRateLimit = true;
            this.groupInfoRateLimitedUntil = Math.max(this.groupInfoRateLimitedUntil, Date.now() + BOT_STATE_FAIL_TTL_MS);
          }
        }
        // ② 未确认群主 → 试探 GET /v2/groups/{gid}/members/{ownerOpenid} 判 admin/owner
        if (!highQuota) {
          const now2 = Date.now();
          if (!opts?.force && now2 < this.memberInfoDeniedUntil) {
            memberDenied = true;
          } else if (!opts?.force && now2 < this.memberInfoRateLimitedUntil) {
            sawRateLimit = true;
          } else {
            const memDeniedAtStart = this.memberInfoDeniedUntil;
            const memRlAtStart = this.memberInfoRateLimitedUntil;
            const memRes = await this.call<MemberInfo>(
              'GET',
              `/v2/groups/${encodeURIComponent(g)}/members/${encodeURIComponent(o)}`,
            );
            if (memRes.ok) {
              if (this.memberInfoDeniedUntil === memDeniedAtStart) this.memberInfoDeniedUntil = 0;
              if (this.memberInfoRateLimitedUntil === memRlAtStart) this.memberInfoRateLimitedUntil = 0;
              definitive = true;
              const role = String(memRes.data?.member_role ?? '').trim().toLowerCase();
              if (role === 'owner' || role === 'admin') highQuota = true;
            } else if (BOT_STATE_DENIED_CODES.has(memRes.err.code)) {
              memberDenied = true;
              this.memberInfoDeniedUntil = Math.max(this.memberInfoDeniedUntil, Date.now() + BOT_STATE_DENIED_TTL_MS);
            } else if (memRes.err.code === '429') {
              sawRateLimit = true;
              this.memberInfoRateLimitedUntil = Math.max(this.memberInfoRateLimitedUntil, Date.now() + BOT_STATE_FAIL_TTL_MS);
            } else if (MEMBER_NOT_FOUND_CODES.has(memRes.err.code)) {
              // 明确不在该群 / 资源不存在 → 确凿负结果缓存 10 分钟，避免活跃群每 60s 反复打 30 QPM 的 /members
              definitive = true;
            }
          }
        }
        // 仅允许最新代次且未在期间被 GROUP_MEMBER_ROLE_CHANGE 失效的探测写缓存
        if (this.devQuotaReqGen.get(key) === reqGen && (this.devQuotaGroupGen.get(g) ?? 0) === groupGen) {
          // 1) 确凿结论 或 /info 确认他人为群主且 /members 无白名单权限（非 429）→ 缓存 10 分钟，避免每 60s 空刷 /info
          // 2) 两端点均无白名单权限（11253/11703，且非 429 临时冷却）→ 缓存 30 分钟
          // 3) 429 或其它瞬时错误 → 仅缓存 60 秒以便端点恢复后尽快重探
          const ttl = definitive || (infoKnownOtherOwner && memberDenied && !sawRateLimit)
            ? DEV_QUOTA_CACHE_TTL_MS
            : (infoDenied && memberDenied && !sawRateLimit)
              ? BOT_STATE_DENIED_TTL_MS
              : BOT_STATE_FAIL_TTL_MS;
          this.devQuotaCache.delete(key);
          this.devQuotaCache.set(key, { highQuota, expireAt: Date.now() + ttl });
          pruneMapHead(this.devQuotaCache, DEV_QUOTA_CACHE_MAX);
        }
        return highQuota;
      })().finally(() => {
        if (this.devQuotaInflight.get(key) === req) this.devQuotaInflight.delete(key);
      });
      this.devQuotaInflight.set(key, req);
      p = req;
    }
    return p;
  }

  /** 收到 GROUP_MEMBER_ROLE_CHANGE 等事件时失效指定群的开发者高配额探测缓存与在途单飞 */
  invalidateDeveloperHighQuota(gid: string): void {
    const g = String(gid ?? '').trim();
    if (!g) return;
    this.devQuotaGroupGen.set(g, ++this.nextGenSeq);
    pruneMapHead(this.devQuotaGroupGen, DEV_QUOTA_CACHE_MAX);
    const prefix = `${g}\u0000`;
    for (const k of this.devQuotaCache.keys()) {
      if (k.startsWith(prefix)) this.devQuotaCache.delete(k);
    }
    for (const k of this.devQuotaInflight.keys()) {
      if (k.startsWith(prefix)) this.devQuotaInflight.delete(k);
    }
  }

  /**
   * 兜底防错：当基于 owners[0] 自动放宽至 48 条后，平台实际以被动回复次数超限拒绝该群时，
   * 立即将该群高配额探测结果降级为 false 并冷却 30 分钟（回落 5 条上限），防止 owners[0] 非开发者导致持续撞限。
   */
  markDeveloperHighQuotaRejected(gid: string, ownerOpenid: string): void {
    const g = String(gid ?? '').trim();
    const o = String(ownerOpenid ?? '').trim();
    if (!g || !o) return;
    const key = `${g}\u0000${o}`;
    this.devQuotaReqGen.set(key, ++this.nextGenSeq);
    pruneMapHead(this.devQuotaReqGen, DEV_QUOTA_CACHE_MAX);
    this.devQuotaInflight.delete(key);
    this.devQuotaCache.delete(key);
    this.devQuotaCache.set(key, { highQuota: false, expireAt: Date.now() + BOT_STATE_DENIED_TTL_MS });
    pruneMapHead(this.devQuotaCache, DEV_QUOTA_CACHE_MAX);
  }

  /**
   * 私聊「对方正在输入…」状态（POST /v2/users/{user_openid}/messages，msg_type=6 + input_notify）。
   * input_second 最长 60s；尽力通知型接口，不走 429/5xx 长时间退避重试。
   */
  async sendC2cInputNotify(userOpenid: string, inputSecond = 30, msgId?: string): Promise<ApiResult<Record<string, unknown>>> {
    const uid = String(userOpenid ?? '').trim();
    if (!uid) return { ok: false, err: { code: 'INVALID_UID', human: '缺少 user_openid' } };
    const sec = Math.max(1, Math.min(60, Math.round(inputSecond)));
    const body: Record<string, unknown> = {
      msg_type: 6,
      input_notify: { input_type: 1, input_second: sec },
      msg_seq: nextMsgSeq(),
    };
    if (msgId) body.msg_id = msgId;
    return this.call('POST', `/v2/users/${encodeURIComponent(uid)}/messages`, body, { maxRetries: 0 });
  }

  /**
   * 互动事件响应（PUT /interactions/{interaction_id}），支持透传官方 code=0..5：
   *   0=成功, 1=操作失败, 2=操作频繁, 3=重复操作, 4=没有权限, 5=仅管理员操作。
   * 交互确认时效极短（约 3 秒）：禁用重试并设置 2.5s 总预算（覆盖令牌单飞等待、令牌重试与 PUT），
   * 超时迅速返回 TIMEOUT 以便上层在有效期内启动 SDK 兜底。
   */
  async ackInteraction(interactionId: string, code: InteractionAckCode = 0): Promise<ApiResult<Record<string, unknown>>> {
    const rawId = String(interactionId ?? '').trim();
    if (!rawId) return { ok: false, err: { code: 'INVALID_ID', human: '缺少 interaction_id' } };
    // 官方文档提示：URL 中的 interaction_id 不带 "INTERACTION_CREATE:" 前缀
    const id = rawId.startsWith('INTERACTION_CREATE:') ? rawId.slice('INTERACTION_CREATE:'.length) : rawId;
    return this.call('PUT', `/interactions/${encodeURIComponent(id)}`, { code }, { maxRetries: 0, timeoutMs: 2500 });
  }

  /**
   * 查询群公告列表（GET /v2/groups/{group_openid}/announces，2026-12-11 新增，30 QPS）。
   * 返回公告与入群须知合并列表，支持 cursor 分页（limit 默认 10，最大 50）。
   */
  async getGroupAnnounces(
    gid: string,
    opts?: { cursor?: string; limit?: number },
  ): Promise<ApiResult<GroupAnnouncesResult>> {
    const id = String(gid ?? '').trim();
    if (!id) return { ok: false, err: { code: 'INVALID_GID', human: '缺少 group_openid' } };
    const qs = new URLSearchParams();
    if (opts?.cursor) qs.set('cursor', String(opts.cursor));
    if (opts?.limit !== undefined && Number.isFinite(opts.limit)) {
      qs.set('limit', String(Math.max(1, Math.min(50, Math.round(opts.limit)))));
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.call<GroupAnnouncesResult>('GET', `/v2/groups/${encodeURIComponent(id)}/announces${suffix}`);
  }

  // ── 指令面板（/v2/panels）与全局自定义菜单（/v2/menu）────────────────────

  /** 分页查询指定场景下的指令面板列表（GET /v2/panels，30 QPM） */
  async listPanels(
    scope: PanelScope,
    opts?: { cursor?: string; limit?: number },
  ): Promise<ApiResult<PanelListResult>> {
    const sc = String(scope ?? '').trim();
    if (!sc) return { ok: false, err: { code: 'INVALID_SCOPE', human: '缺少 scope（c2c/group/channel/dm）' } };
    const qs = new URLSearchParams({ scope: sc });
    if (opts?.cursor) qs.set('cursor', String(opts.cursor));
    if (opts?.limit !== undefined && Number.isFinite(opts.limit)) {
      qs.set('limit', String(Math.max(1, Math.min(50, Math.round(opts.limit)))));
    }
    return this.call<PanelListResult>('GET', `/v2/panels?${qs.toString()}`);
  }

  /** 查询指令面板完整详情（含关联的 user_openids / group_openids，GET /v2/panels/{panel_id}，30 QPM） */
  async getPanel(panelId: string): Promise<ApiResult<PanelRecord>> {
    const id = String(panelId ?? '').trim();
    if (!id) return { ok: false, err: { code: 'INVALID_PANEL_ID', human: '缺少 panel_id' } };
    return this.call<PanelRecord>('GET', `/v2/panels/${encodeURIComponent(id)}`);
  }

  /** 创建指令面板（POST /v2/panels，10 QPM；每 Bot 最多 20 个面板，每面板最多 20 项） */
  async createPanel(body: {
    scope: PanelScope;
    target_type?: PanelTargetType;
    user_openids?: string[];
    group_openids?: string[];
    panel: PanelConfig;
  }): Promise<ApiResult<{ panel_id: string }>> {
    return this.call<{ panel_id: string }>('POST', '/v2/panels', body);
  }

  /** 修改指令面板内容与备注（PUT /v2/panels/{panel_id}，10 QPM；不影响已关联的群/用户列表） */
  async updatePanel(panelId: string, panel: PanelConfig): Promise<ApiResult<{ version?: number }>> {
    const id = String(panelId ?? '').trim();
    if (!id) return { ok: false, err: { code: 'INVALID_PANEL_ID', human: '缺少 panel_id' } };
    return this.call<{ version?: number }>('PUT', `/v2/panels/${encodeURIComponent(id)}`, { panel });
  }

  /** 删除指令面板（DELETE /v2/panels/{panel_id}，10 QPM） */
  async deletePanel(panelId: string): Promise<ApiResult<Record<string, unknown>>> {
    const id = String(panelId ?? '').trim();
    if (!id) return { ok: false, err: { code: 'INVALID_PANEL_ID', human: '缺少 panel_id' } };
    return this.call<Record<string, unknown>>('DELETE', `/v2/panels/${encodeURIComponent(id)}`);
  }

  /** 增删 specific 指令面板关联的群/用户（PUT /v2/panels/{panel_id}/target，60 QPM；单次最多 20 个） */
  async updatePanelTargets(
    panelId: string,
    body: { op: 'add' | 'del'; user_openids?: string[]; group_openids?: string[] },
  ): Promise<ApiResult<Record<string, unknown>>> {
    const id = String(panelId ?? '').trim();
    if (!id) return { ok: false, err: { code: 'INVALID_PANEL_ID', human: '缺少 panel_id' } };
    return this.call<Record<string, unknown>>('PUT', `/v2/panels/${encodeURIComponent(id)}/target`, body);
  }

  /** 查询全局自定义菜单（GET /v2/menu，30 QPM，仅 C2C 全局生效） */
  async getMenu(): Promise<ApiResult<MenuResponse>> {
    return this.call<MenuResponse>('GET', '/v2/menu');
  }

  /** 修改全局自定义菜单（PUT /v2/menu，5 QPM，仅 C2C 全局生效，最多 10 项） */
  async updateMenu(menu: MenuConfig): Promise<ApiResult<{ version?: number }>> {
    return this.call<{ version?: number }>('PUT', '/v2/menu', { menu });
  }

}

/** 工厂: 每实例一个 client(配置来自各 bot config.appId/appSecret) */
export function createGroupAdmin(opts: GroupAdminOptions): GroupAdminClient {
  return new GroupAdminClient(opts);
}

/** 取本 bot 的群注册表路径(事件累积+绑群, UI 选群用) */
export function groupRegistryPath(cwd: string | undefined): string {
  return join(cwd || process.cwd(), '.qqbot', 'groups.json');
}

/**
 * msg_seq 生成器：进程内单调递增，避免同秒撞车。
 *
 * ★★ 2026-11-14（CodeRabbit 复审）：**不要取模** ——
 *   取模会让序号在 999999 之后回落，既可能被时间基超越、也可能和后续值重复，
 *   而"严格递增"正是官方对同一 msg_id 被动回复的要求。
 *   这里用 9 位时间基（约 11.5 天回绕一次），回绕瞬间靠 `+1` 追平后继续递增。
 */
let __msgSeq = 0;
function nextMsgSeq(): number {
  const base = Date.now() % 1_000_000_000;
  __msgSeq = base > __msgSeq ? base : __msgSeq + 1;
  return __msgSeq;
}
