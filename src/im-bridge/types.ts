/**
 * 官方 DSH IM 栈（@deepseek-ai/dsh-im / dsh-im-connector / cordis-plugin-im-core）
 * 的运行时结构化鸭子类型与通道抽象定义。
 *
 * 设计约束：
 * - 零硬依赖：绝不静态 import `@deepseek-ai/dsh-im*` 或 `@deepseek-ai/cordis-plugin-im-core`，
 *   保证在未安装实验性 IM 包的 DSH 0.2.x / 0.3.x 宿主上 100% 正常启动。
 * - Satori 元素构造直接使用普通对象 `{ type, attrs, children }`：
 *   实核 `@deepseek-ai/satori-element` 的 `isElement()` 原生识别普通对象。
 */
import type { ChatScope } from '../types.js';

/** 平台无关 Satori 元素（与 @deepseek-ai/satori-element `isElement` 鸭子类型完全兼容） */
export interface SatoriElementLike {
  type: string;
  attrs: Record<string, unknown>;
  children: SatoriElementLike[];
}

/**
 * 统一构造 `<markdown>` Satori 元素（单一事实源，供流式出站与按钮卡片共用）：
 * 同时填充 `attrs.content` 与文本子节点，兼容 `satori-element` `normalizeMarkdown` 两种读取路径且不双渲染。
 */
export function buildOfficialMarkdownElement(text: string): SatoriElementLike {
  return {
    type: 'markdown',
    attrs: { content: text },
    children: [{ type: 'text', attrs: { content: text }, children: [] }],
  };
}

export type SatoriFragmentLike = string | SatoriElementLike | readonly (string | SatoriElementLike)[];

export interface ImChatRefLike {
  id: string;
  type?: 'direct' | 'group' | 'channel' | 'thread' | string;
  name?: string;
  /** 话题线程所属父群/父频道引用（DSH 0.4 Thread-as-Chat） */
  parent?: ImChatRefLike;
  /** 话题线程锚定的根消息平台 ID */
  rootMessageId?: string;
}

export interface ImChatLike {
  readonly key: string;
  readonly bot: string;
  readonly ref: ImChatRefLike;
  readonly parent?: string;
  readonly rootMessage?: string;
  readonly source?: string;
}

export interface ImUserRefLike {
  id: string;
  name?: string;
  self?: boolean;
  isBot?: boolean;
  bot?: boolean;
}

export interface ImCommandLike {
  name: string;
  rawInput: string;
}

export interface ImQuoteLike {
  key?: string;
  id?: string;
  sender?: ImUserRefLike;
  text?: string;
}

export interface ImMentionsLike {
  self?: boolean;
  all?: boolean;
  users?: readonly ImUserRefLike[];
}

export interface ImMessageLike {
  key: string;
  aliases?: readonly string[];
  seq: number;
  chat: ImChatLike;
  sender: ImUserRefLike;
  content: SatoriElementLike;
  text: string;
  quote?: ImQuoteLike;
  mentions?: ImMentionsLike;
  addressed: boolean;
  command?: ImCommandLike;
  time: number;
  via?: 'platform' | 'self';
  referrer?: unknown;
}

export interface ImSourceConfigLike {
  id: string;
  bot: string;
  chats?: readonly string[];
  users?: readonly string[];
  writable?: boolean;
  store?: string;
  dispatch?: unknown;
}

export interface ImSourceInputLike {
  id: string;
  bot: string;
  chats?: readonly string[];
  users?: readonly string[];
  writable?: boolean;
  store?: 'all' | 'admitted' | string;
}

export interface ImSendOptionsLike {
  operationId?: string;
  quote?: string;
  referrer?: unknown;
  session?: string;
  fitLimit?: boolean;
  /** `ctx.im.stream` 原生首帧建好回调（DSH 0.4.0）：流式卡片一创建即吐出 handle */
  onOpen?: (handle: ImMessageHandleLike) => void;
  /** `ctx.im.stream` 跨重启原地续写句柄（DSH 0.4.0，仅 `edit` 策略流式模式有效；不兼容模式抛 invalid 时自动降级新流） */
  resumeHandle?: ImMessageHandleLike;
}

export interface ImMessageHandleLike {
  /** cordis-plugin-im-core@5 / dsh-im 真实结构 */
  bot?: string;
  target?: unknown;
  mode?: string;
  parts?: readonly { id?: string; kind?: string; time?: number; [k: string]: unknown }[];
  createdAt?: number;
  edits?: number;
  content?: unknown;
  state?: unknown;
  /** 兼容旧版或测试桩 */
  ids?: readonly string[];
  id?: string;
}

export interface ImSendResultLike {
  status: 'confirmed' | 'failed' | 'uncertain' | 'partial';
  handle?: ImMessageHandleLike;
  error?: string;
  message?: ImMessageLike;
  dropped?: true;
}

export interface ImMessageStreamLike {
  update(content: SatoriFragmentLike, frame?: Record<string, unknown>): void;
  close(final?: SatoriFragmentLike, frame?: Record<string, unknown>): Promise<{ handle?: ImMessageHandleLike } | unknown>;
  abort?(reason?: unknown): Promise<void>;
}

export interface ImOutcomeLike {
  kind: 'handled' | 'ignored';
  by?: string;
  sessions?: string[];
  reason?: string;
}

export interface ImMembersPageLike {
  data: readonly ImUserRefLike[];
  next?: string;
}

/** 适配器的单一渲染模式鸭子类型（供运行时自动探测渠道能力，零硬依赖） */
export interface ImCoreModeLike {
  readonly id?: string;
  readonly elements?: {
    has?: (key: string) => boolean;
    keys?: () => Iterable<string>;
    tags?: () => Iterable<string>;
  };
  readonly limits?: Partial<Record<string, number>>;
}

export interface ImCoreBotLike {
  id?: string;
  platform?: string;
  selfId?: string;
  /** 适配器声明的全部渲染模式及其能力/限额（im-core@5 Adapter.modes） */
  modes?: Record<string, ImCoreModeLike>;
  modeOrder?: readonly string[];
  /** 是否支持原地编辑消息或撤回分片（用于运行时能力探测） */
  editPayload?: (...args: unknown[]) => Promise<unknown>;
  deletePart?: (...args: unknown[]) => Promise<unknown>;
  /** 话题线程打开能力（存在即表明该适配器支持 Thread-as-Chat） */
  threadChat?: (parent: ImChatRefLike, rootMessageId: string) => ImChatRefLike | undefined;
  /** 消息表情回应能力（存在即表明该适配器支持 reactions） */
  addReaction?: (...args: unknown[]) => Promise<unknown>;
  removeReaction?: (...args: unknown[]) => Promise<unknown>;
  /** cordis-plugin-im-core@5 真实发送签名 */
  send?: (
    target: { chat: ImChatRefLike; referrer?: unknown },
    content: SatoriFragmentLike,
    options?: Record<string, unknown>,
  ) => Promise<unknown>;
  /** cordis-plugin-im-core@5 跨平台消息/卡片原地编辑签名（`strategy: 'in-place' | 'replace' | 'auto'`） */
  edit?: (
    handle: ImMessageHandleLike,
    content: SatoriFragmentLike,
    options?: Record<string, unknown>,
  ) => Promise<unknown>;
  /** 兼容旧版 Satori v3 适配器 */
  sendMessage?: (channelId: string, content: SatoriFragmentLike, ...rest: unknown[]) => Promise<unknown>;
  /** 通用 im-core@5 聊天成员列表能力（飞书 / Telegram / Discord / Slack 等适配器统一出口） */
  members?: (chat: ImChatRefLike, cursor?: string, limit?: number) => Promise<ImMembersPageLike>;
  /** 可选 Satori / 适配器标准用户与聊天查询探针（为未来多平台适配器预留） */
  getUser?: (userId: string) => Promise<{ name?: string; nick?: string; username?: string } | undefined>;
  getGuildMember?: (guildId: string, userId: string) => Promise<{ nick?: string; name?: string; user?: { name?: string; nick?: string } } | undefined>;
  getChat?: (chatId: string) => Promise<{ name?: string; title?: string } | undefined>;
  getChannel?: (channelId: string) => Promise<{ name?: string; title?: string } | undefined>;
  getGuild?: (guildId: string) => Promise<{ name?: string; title?: string } | undefined>;
  /** 适配器底层 REST 客户端（如 LarkBot.api）与 OpenAPI 逃生舱（如 LarkBot.internal） */
  api?: Record<string, unknown>;
  internal?: Record<string, unknown>;
}

/** 飞书 / im-core 交互按钮响应载荷（供原生 Toast 回执） */
export interface ImButtonRespondPayloadLike {
  toast?: {
    type: 'info' | 'success' | 'warning' | 'error';
    content: string;
  };
}

/** `cordis-plugin-im-core@5` 原生按钮点击交互事件对象（挂在 `session.button` 与 `im/button.raw` 上） */
export interface ImCoreButtonInteractionLike {
  id: string;
  data?: unknown;
  values?: Record<string, unknown>;
  chat?: ImChatRefLike;
  user?: ImUserRefLike;
  bot?: ImCoreBotLike;
  message?: { id?: string; chat?: ImChatRefLike };
  time?: number;
  referrer?: unknown;
  /** 同步或异步回执平台卡片回调（如飞书 1.5s 窗口内返回原生 Toast） */
  respond?: (reply: ImButtonRespondPayloadLike) => Promise<void> | void;
  defer?: () => void;
}

/** `cordis-plugin-im-core@5` 原生下拉/多选选择器交互事件（`interaction/select`） */
export interface ImCoreSelectInteractionLike {
  id: string;
  values: readonly string[];
  data?: unknown;
  chat?: ImChatRefLike;
  user?: ImUserRefLike;
  bot?: ImCoreBotLike;
  message?: { id?: string; chat?: ImChatRefLike };
  time?: number;
  referrer?: unknown;
  respond?: (reply: ImButtonRespondPayloadLike) => Promise<void> | void;
  defer?: () => void;
}

/** `cordis-plugin-im-core@5` 原生复选框勾选交互事件（`interaction/check`） */
export interface ImCoreCheckInteractionLike {
  id: string;
  checked: boolean;
  data?: unknown;
  chat?: ImChatRefLike;
  user?: ImUserRefLike;
  bot?: ImCoreBotLike;
  message?: { id?: string; chat?: ImChatRefLike };
  time?: number;
  referrer?: unknown;
  respond?: (reply: ImButtonRespondPayloadLike) => Promise<void> | void;
  defer?: () => void;
}

/** `dsh-im` 派发的 `im/button` 标准化按钮点击事件 */
export interface ImButtonEventLike {
  readonly id: string;
  readonly data?: unknown;
  readonly values?: Record<string, unknown>;
  readonly chat: ImChatLike;
  readonly user: ImUserRefLike;
  readonly bot?: ImCoreBotLike;
  readonly message?: ImMessageLike;
  readonly session?: string;
  readonly time?: number;
  readonly raw?: ImCoreButtonInteractionLike;
}

/** `dsh-im` 派发的 `im/select` 标准化下拉选择事件（DSH 0.4.0+） */
export interface ImSelectEventLike {
  readonly id: string;
  readonly values: readonly string[];
  readonly data?: unknown;
  readonly chat: ImChatLike;
  readonly user: ImUserRefLike;
  readonly bot?: ImCoreBotLike;
  readonly message?: ImMessageLike;
  readonly session?: string;
  readonly time?: number;
  readonly raw?: ImCoreSelectInteractionLike;
}

/** `dsh-im` 派发的 `im/check` 标准化复选框勾选事件（DSH 0.4.0+） */
export interface ImCheckEventLike {
  readonly id: string;
  readonly checked: boolean;
  readonly data?: unknown;
  readonly chat: ImChatLike;
  readonly user: ImUserRefLike;
  readonly bot?: ImCoreBotLike;
  readonly message?: ImMessageLike;
  readonly session?: string;
  readonly time?: number;
  readonly raw?: ImCoreCheckInteractionLike;
}

/** `dsh-im` `im/publish` 瀑布流观测上下文（只读诊断用） */
export interface ImPublishContextLike {
  readonly chat: string;
  readonly chatInfo?: ImChatLike;
  readonly options?: ImSendOptionsLike;
  readonly content?: unknown;
  readonly directives?: Record<string, unknown>;
  readonly final?: boolean;
}

/** `dsh-im` 派发的 `im/reaction` 标准化表情回应事件（DSH 0.4.0+） */
export interface ImReactionEventLike {
  readonly id?: string;
  readonly action: 'added' | 'removed';
  readonly emoji: string;
  readonly chat: ImChatLike;
  readonly user: ImUserRefLike;
  readonly bot?: ImCoreBotLike;
  readonly message: ImMessageLike;
  readonly session?: string;
  readonly time?: number;
}

export interface ImMessageEventLike {
  readonly message: ImMessageLike;
  readonly source?: ImSourceConfigLike;
  readonly bot?: ImCoreBotLike;
  reply(content: SatoriFragmentLike, options?: ImSendOptionsLike): Promise<ImSendResultLike>;
  send(content: SatoriFragmentLike, options?: ImSendOptionsLike): Promise<ImSendResultLike>;
  deliver?(target: string, options: Record<string, unknown>): Promise<void>;
}

export interface ImSourcesLike {
  provide(source: ImSourceInputLike): () => void;
  get?(id: string): ImSourceConfigLike | undefined;
  list?(): ImSourceConfigLike[];
}

export interface ImFormatOptionsLike {
  style?: 'xml' | 'line';
  media?: boolean;
  header?: string;
  signal?: AbortSignal;
}

export interface ImMediaFileItemLike {
  ref?: { kind?: string; src?: string; name?: string; mime?: string };
  mime?: string;
  bytes?: number;
  skipped?: string;
  data?: Uint8Array;
}

export interface ImMediaStoreLike {
  readFile?(chat: string, id: string, signal?: AbortSignal): Promise<ImMediaFileItemLike>;
}

export interface ImServiceLike {
  readonly sources?: ImSourcesLike;
  readonly media?: ImMediaStoreLike;
  readonly markdown?: {
    expand?: (content: SatoriFragmentLike, options?: Record<string, unknown>) => { content?: SatoriFragmentLike } | SatoriFragmentLike;
  };
  send(chat: string, content: SatoriFragmentLike, options?: ImSendOptionsLike): Promise<ImSendResultLike>;
  sendMarkdown(chat: string, text: string, options?: ImSendOptionsLike): Promise<ImSendResultLike>;
  stream?(chat: string, options?: ImSendOptionsLike): Promise<ImMessageStreamLike>;
  format?(messages: readonly ImMessageLike[], options?: ImFormatOptionsLike): Promise<unknown>;
  chat?(key: string): ImChatLike | undefined;
  bot?(chat: string): ImCoreBotLike | undefined;
  members?(chat: string, cursor?: string, limit?: number, signal?: AbortSignal): Promise<ImMembersPageLike>;
  /** DSH 0.4：基于父聊天与根消息打开/获取子话题聊天（不支持话题的平台返回 undefined） */
  threadChat?(parent: string, rootMessage: string): Promise<ImChatLike | undefined>;
  status?(): { bots?: Array<{ id: string; platform: string; sid: string; status: number }> };
}

export interface ImConnectorDispatchLike {
  agentPreset?: string;
  provider?: string;
  model?: string;
  cwd?: string;
}

export interface ImConnectorAccessLike {
  chats?: readonly string[];
  users?: readonly string[];
  writable?: boolean;
  dispatch?: ImConnectorDispatchLike;
}

export interface ImConnectorBotLike {
  id: string;
  platform: string;
  label?: string;
  appId?: string;
  satoriId: string;
  owner?: string;
  enabled?: boolean;
  access?: ImConnectorAccessLike;
}

/** 对齐 `@deepseek-ai/dsh-im-connector` 真实判别联合 `ImBotState`（键为 `kind`） */
export type ImConnectorStateLike =
  | { kind: 'stopped' }
  | { kind: 'unavailable' }
  | { kind: 'conflict' }
  | { kind: 'starting' }
  | { kind: 'running'; status?: number | string; avatar?: string }
  | { kind: 'failed'; error?: string }
  | { kind?: string; status?: number | string; error?: string };

export interface ImConnectorLike {
  list(): ImConnectorBotLike[];
  state?(id: string): ImConnectorStateLike | string | undefined;
  observe?(cb: () => void): () => void;
}

/** `cordis-plugin-im-core@5` `InboundMessage` 结构 */
export interface ImCoreInboundMessageLike {
  id?: string;
  chat?: ImChatRefLike;
  sender?: ImUserRefLike;
  content?: SatoriElementLike;
  text?: string;
  mentions?: ImMentionsLike;
  quote?: { id?: string; sender?: ImUserRefLike; text?: string };
  time?: number;
  referrer?: unknown;
}

/** 兼容 `cordis-plugin-im-core@5`（`session.message` / `session.button`）与旧版 Satori v3 的 Session 结构 */
export interface SatoriSessionLike {
  /** v5 主字段 */
  bot?: ImCoreBotLike;
  message?: ImCoreInboundMessageLike;
  button?: ImCoreButtonInteractionLike;
  select?: ImCoreSelectInteractionLike;
  check?: ImCoreCheckInteractionLike;
  event?: {
    id?: string;
    type?: string;
    timestamp?: number;
    button?: ImCoreButtonInteractionLike;
    select?: ImCoreSelectInteractionLike;
    check?: ImCoreCheckInteractionLike;
  };
  referrer?: unknown;
  timestamp?: number;
  /** v3 兼容字段 */
  platform?: string;
  selfId?: string;
  channelId?: string;
  guildId?: string;
  isDirect?: boolean;
  userId?: string;
  author?: { id?: string; name?: string; nick?: string };
  username?: string;
  messageId?: string;
  content?: string;
  elements?: SatoriElementLike[];
  quote?: { id?: string; content?: string; user?: { id?: string; name?: string } };
  send?: (content: SatoriFragmentLike) => Promise<unknown>;
}

/** 通道能力声明：区分 QQ 自研通道与官方 IM 通道（飞书等） */
export interface ChannelCapabilities {
  platform: string;
  streaming: boolean;
  inlineKeyboard: boolean;
  suggestPrompt: boolean;
  fileUrlMedia: boolean;
  groupAdmin: boolean;
  recall: boolean;
  quoteTextNative: boolean;
  /** 是否支持消息表情回应（im/reaction） */
  reactions?: boolean;
  /** 是否支持话题线程（Thread-as-Chat） */
  threads?: boolean;
}

export interface InboundMediaItem {
  kind: 'image' | 'file' | 'audio' | 'video';
  src: string;
  name?: string;
  mime?: string;
}

export interface InboundQuote {
  key?: string;
  senderId?: string;
  senderName?: string;
  text?: string;
}

export interface OfficialPlatformRef {
  chatKey: string;
  messageKey: string;
  chatType?: string;
  chatName?: string;
  seq?: number;
  referrer?: unknown;
  /** true = 话题线程聊天（DSH 0.4 Thread-as-Chat，仅 isolated 模式） */
  isThread?: boolean;
  parentChatKey?: string;
  /** 话题所属父群/父频道的裸平台 ID（用于权限/群规/名称/冷却继承） */
  parentPeerId?: string;
  /** 话题所属父聊天的 ChatScope（`c2c` 私聊或 `group` 群聊，用于首次开话题时精准查找父会话并 fork 上下文） */
  parentScope?: ChatScope;
  /** 话题所属父群已解析名称（用于 `[当前会话]` 标注） */
  parentChatName?: string;
  rootMessageKey?: string;
  via: 'dsh-im' | 'im-core';
  /** 由交互按钮回调触发时携带的按钮 ID、动作类型与表单提交值 */
  buttonId?: string;
  buttonActionType?: number;
  formValues?: Record<string, string | boolean | string[]>;
}

/** 平台无关入站信封（P0 供官方 IM 桥接消费，P1 供双端共享业务管线） */
export interface InboundEnvelope {
  platform: string;
  satoriId: string;
  selfId: string;
  scope: ChatScope;
  peerId: string;
  /** true = 话题线程子会话（仅 isolated 独立会话模式，下游按 parentPeerId 继承父群策略） */
  isThread?: boolean;
  /** 话题所属父群完整 chatKey（如 `lark:cli_xxx|oc_xxx`） */
  parentChatKey?: string;
  /** 话题所属父群裸 ID（如 `oc_xxx`） */
  parentPeerId?: string;
  /** 话题所属父聊天的 ChatScope（`c2c` 私聊或 `group` 群聊） */
  parentScope?: ChatScope;
  /** 话题锚定根消息 key（如 `lark:cli_xxx|om_xxx`） */
  rootMessageKey?: string;
  messageId: string;
  senderId: string;
  senderName?: string;
  /** 清洗后的正文（已剥前导自 @） */
  text: string;
  /** 原始文本 */
  rawText: string;
  media: InboundMediaItem[];
  quote?: InboundQuote;
  wasMentioned: boolean;
  /** true = 明确 @ 了本机器人（不含仅 @all）；用于区分 `@其他机器人 /cmd` 与 `@自己 /cmd` */
  mentionsSelf?: boolean;
  /** 本机器人的候选称呼/ID/用户名（供斜杠命令 `/cmd@bot` 归属核验） */
  botHints?: readonly string[];
  addressed: boolean;
  mentionsAll: boolean;
  /** true = 机器人自身发出的回声事件（via==='self' 或 sender.self===true），入站必须直接忽略防自回循环 */
  isSelfMessage?: boolean;
  /** true = 发送者是同群其他机器人（非本机），供历史台账与群聊标签区分 */
  senderIsBot?: boolean;
  command?: ImCommandLike;
  timestamp: number;
  platformRef: OfficialPlatformRef;
  raw: unknown;
}

/**
 * 官方 IM 平台能力与元信息描述（表驱动，方便未来零侵入接入 Telegram / Discord / Slack / 钉钉 / 企业微信等）
 */
export interface OfficialPlatformProfile {
  /** 规范化平台键（小写，如 lark / telegram / discord / qq） */
  readonly key: string;
  /** 用户可读中文/通用显示名 */
  readonly displayName: string;
  /** 原生语音消息支持的扩展名白名单；undefined = 不做限制；空数组 = 音频一律降级为 file 发送 */
  readonly voiceNativeExts?: readonly string[];
  /** 平台特定的“被引用原消息已撤回/删除”错误匹配（仅匹配明确的投递前引用失效，绝不误伤权限错误） */
  readonly quoteErrorPatterns: readonly RegExp[];
}

const PLATFORM_PROFILES: Readonly<Record<string, OfficialPlatformProfile>> = {
  lark: {
    key: 'lark',
    displayName: '飞书',
    voiceNativeExts: ['.opus'],
    quoteErrorPatterns: [/\b230011\b/, /\b230110\b/, /message is recalled/i, /message has been deleted/i],
  },
  feishu: {
    key: 'feishu',
    displayName: '飞书',
    voiceNativeExts: ['.opus'],
    quoteErrorPatterns: [/\b230011\b/, /\b230110\b/, /message is recalled/i, /message has been deleted/i],
  },
  telegram: {
    key: 'telegram',
    displayName: 'Telegram',
    voiceNativeExts: ['.ogg', '.opus', '.mp3', '.m4a'],
    quoteErrorPatterns: [
      /message to (?:be )?repl(?:y|ied) not found/i,
      /reply message not found/i,
      /\bMESSAGE_ID_INVALID\b/i,
      /\bREPLY_MESSAGE_ID_INVALID\b/i,
    ],
  },
  tg: {
    key: 'tg',
    displayName: 'Telegram',
    voiceNativeExts: ['.ogg', '.opus', '.mp3', '.m4a'],
    quoteErrorPatterns: [
      /message to (?:be )?repl(?:y|ied) not found/i,
      /reply message not found/i,
      /\bMESSAGE_ID_INVALID\b/i,
      /\bREPLY_MESSAGE_ID_INVALID\b/i,
    ],
  },
  discord: {
    key: 'discord',
    displayName: 'Discord',
    voiceNativeExts: [],
    quoteErrorPatterns: [/\b10008\b/, /unknown message/i, /referenced message.*not found/i],
  },
  slack: {
    key: 'slack',
    displayName: 'Slack',
    voiceNativeExts: [],
    quoteErrorPatterns: [/thread_not_found/i, /message_not_found/i],
  },
  dingtalk: {
    key: 'dingtalk',
    displayName: '钉钉',
    quoteErrorPatterns: [],
  },
  wecom: {
    key: 'wecom',
    displayName: '企业微信',
    quoteErrorPatterns: [],
  },
  qq: {
    key: 'qq',
    displayName: 'QQ',
    quoteErrorPatterns: [],
  },
};

/** 按平台名解析可扩展平台档案；仅匹配自有属性防原型链污染（如 __proto__/constructor），未知新平台自动返回通用兜底档案 */
export function getOfficialPlatformProfile(platform: string): OfficialPlatformProfile {
  const key = String(platform ?? '').trim().toLowerCase() || 'unknown';
  if (Object.prototype.hasOwnProperty.call(PLATFORM_PROFILES, key)) {
    return PLATFORM_PROFILES[key]!;
  }
  return {
    key,
    displayName: key,
    quoteErrorPatterns: [],
  };
}

/** 官方 IM 默认数据根隔离相对子目录名（`<platform>-<selfId>`），确保运行时与 settings-host 单一事实口径 */
export function formatOfficialDataSubdir(platform: string, selfId: string): string {
  const safePlat = String(platform ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'im';
  const safeSelf = String(selfId ?? '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'bot';
  return `${safePlat}-${safeSelf}`;
}

export interface DiscoveredOfficialBot {
  source: 'imConnector' | 'satoriBots';
  id: string;
  satoriId: string;
  platform: string;
  selfId: string;
  label?: string;
  owner?: string;
  enabled: boolean;
  state: string;
  /** 'all' = 所有人可发；'restricted' = 限制了 users 或 chats；'unknown' = 未从 imConnector 读到 */
  accessMode: 'all' | 'restricted' | 'unknown';
  restrictedUsers?: readonly string[];
  restrictedChats?: readonly string[];
  writable?: boolean;
  dispatch?: ImConnectorDispatchLike;
}
