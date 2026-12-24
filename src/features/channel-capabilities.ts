/**
 * 跨平台渠道信息与运行时能力探测模块。
 *
 * 设计目标：
 * 1. 同时向所有扩展点提供「按平台分类」(`platform` / `transport`) 与「按能力分类」(`capabilities` / `has()` / `limits`)；
 * 2. 官方 IM 通道不靠手写死板的功能清单，而是优先在运行时直接读取已挂载 `im-core` 适配器的
 *    `modes[id].elements`（`ElementRegistry`）与 `modes[id].limits`，自动发现任意平台（飞书 / Telegram /
 *    Discord / Slack / 钉钉 / 企业微信及未来新接入适配器）的真实能力；
 * 3. 零硬依赖：纯鸭子类型探测，未安装实验性 IM 包或适配器尚未连上时自动降级到保守基线，绝不抛错。
 */
import type { ImCoreBotLike, ImCoreModeLike, ImServiceLike } from '../im-bridge/types.js';

/** 底层传输通道类型 */
export type ChannelTransport = 'qq-sdk' | 'official-im';

/**
 * 按钮交互模式分类：
 * - `'input-fill'`：点击后由客户端填入输入框或直接代发（如自研 QQ 官机 `action.type=2`）
 * - `'callback'`：点击后回调给机器人服务端，由插件接管并触发 Toast / 上下文注入（如飞书 Card 2.0 / Telegram / Discord）
 * - `'link-only'`：仅支持外链跳转按钮，不支持交互回调
 * - `'none'`：不支持内联按钮
 */
export type ChannelButtonMode = 'input-fill' | 'callback' | 'link-only' | 'none';

/** 可通过 `channel.has(cap)` 查询的统一能力键 */
export type ChannelCapabilityKey =
  | 'markdown'
  | 'inlineKeyboard'
  | 'buttonInputFill'
  | 'buttonCallback'
  | 'buttonConfirm'
  | 'buttonToast'
  | 'buttonLink'
  | 'cardUpdate'
  | 'cardForm'
  | 'recall'
  | 'quoteReply'
  | 'mediaSend'
  | 'memberList'
  | 'groupAdmin'
  | 'suggestPrompt'
  | 'reactions'
  | 'threads';

/** 渠道能力布尔快照 */
export interface ChannelCapabilitiesSnapshot {
  /** 按钮交互模式 */
  buttonMode: ChannelButtonMode;
  /** 是否支持 Markdown 富文本消息 */
  markdown: boolean;
  /** 是否支持消息底部内联按钮（含外链或交互按钮） */
  inlineKeyboard: boolean;
  /** 按钮是否支持直接填入用户输入框（如 QQ 官机指令按钮） */
  buttonInputFill: boolean;
  /** 按钮是否支持点击回调到机器人服务端 */
  buttonCallback: boolean;
  /** 按钮是否支持原生二次确认弹窗（如飞书 Card 2.0 confirm） */
  buttonConfirm: boolean;
  /** 按钮回调是否支持原生轻提示 Toast 回执 */
  buttonToast: boolean;
  /** 按钮是否支持外链跳转 */
  buttonLink: boolean;
  /** 是否支持原地编辑/更新已发送卡片或消息 */
  cardUpdate: boolean;
  /** 是否支持卡片表单/选择器/输入框 */
  cardForm: boolean;
  /** 是否支持撤回消息 */
  recall: boolean;
  /** 是否支持引用回复 */
  quoteReply: boolean;
  /** 是否支持发送图片/文件等富媒体 */
  mediaSend: boolean;
  /** 是否支持拉取群或会话成员列表 */
  memberList: boolean;
  /** 是否支持群管理操作（禁言/踢人等） */
  groupAdmin: boolean;
  /** 是否支持私聊自动建议气泡（QQ 专属） */
  suggestPrompt: boolean;
  /** 是否支持消息表情回应（im/reaction） */
  reactions: boolean;
  /** 是否支持话题线程（Thread-as-Chat） */
  threads: boolean;
}

/** 渠道静态限额快照（来自适配器 `mode.limits` 运行时探测或平台已知规格） */
export interface ChannelLimits {
  /** 单行最多按钮数 */
  buttonsPerRow?: number;
  /** 单条消息最多按钮行数 */
  buttonRows?: number;
  /** 单条文本字符上限 */
  maxTextChars?: number;
  /** 单条消息最大原地编辑次数 */
  maxEdits?: number;
  /** 撤回时间窗（毫秒） */
  deleteWindowMs?: number;
}

/** 暴露给所有扩展点（入站 / 出站 / 命令 / 工具 / 唤醒钩子）的只读渠道信息对象 */
export interface ChannelInfo {
  /** 平台标识（如 `'qq'` / `'lark'` / `'telegram'` / `'discord'` / `'slack'` 等） */
  readonly platform: string;
  /** 传输实现来源（`'qq-sdk'` 为自研 QQ SDK，`'official-im'` 为官方 IM 接管） */
  readonly transport: ChannelTransport;
  /** 是否为官方 IM 接管通道 */
  readonly isOfficialIm: boolean;
  /** 官方 IM 场景下的完整 Satori 机器人 ID（如 `'lark:cli_xxx'`） */
  readonly satoriId?: string;
  /** 能力布尔快照 */
  readonly capabilities: Readonly<ChannelCapabilitiesSnapshot>;
  /** 平台限额快照 */
  readonly limits: Readonly<ChannelLimits>;
  /** 便捷能力判断：`channel.has('buttonCallback')` */
  has(cap: ChannelCapabilityKey): boolean;
}

/** 渠道信息提供器：允许传静态快照或动态读取函数（适配器上线后自动升级为实时探测结果） */
export type ChannelInfoOrProvider = ChannelInfo | (() => ChannelInfo);

/** 将只读快照组装为不可变的 `ChannelInfo` */
export function buildChannelInfo(params: {
  platform: string;
  transport: ChannelTransport;
  satoriId?: string;
  capabilities: ChannelCapabilitiesSnapshot;
  limits?: ChannelLimits;
}): ChannelInfo {
  const caps = Object.freeze({ ...params.capabilities });
  const limits = Object.freeze({ ...(params.limits ?? {}) });
  const platform = String(params.platform || 'unknown').trim().toLowerCase() || 'unknown';
  const info: ChannelInfo = {
    platform,
    transport: params.transport,
    isOfficialIm: params.transport === 'official-im',
    ...(params.satoriId ? { satoriId: params.satoriId } : {}),
    capabilities: caps,
    limits,
    has(cap: ChannelCapabilityKey): boolean {
      return Boolean(caps[cap]);
    },
  };
  return Object.freeze(info);
}

/** 构造自研 QQ SDK 通道的渠道能力对象 */
export function createQqChannelInfo(opts?: { groupAdminEnabled?: boolean }): ChannelInfo {
  return buildChannelInfo({
    platform: 'qq',
    transport: 'qq-sdk',
    capabilities: {
      buttonMode: 'input-fill',
      markdown: true,
      inlineKeyboard: true,
      buttonInputFill: true,
      buttonCallback: false,
      buttonConfirm: false,
      buttonToast: false,
      buttonLink: true,
      cardUpdate: false,
      cardForm: false,
      recall: true,
      quoteReply: true,
      mediaSend: true,
      memberList: false,
      groupAdmin: opts?.groupAdminEnabled === true,
      suggestPrompt: true,
      reactions: false,
      threads: false,
    },
    limits: {
      buttonsPerRow: 5,
      buttonRows: 5,
      maxTextChars: 4000,
      deleteWindowMs: 120_000,
    },
  });
}

/**
 * 从动态提供器或快照安全解析当前 `ChannelInfo`（缺失时回退保守 QQ 兼容快照）。
 * 若调用方显式提供了 `source`，但其执行抛错或返回无效对象，则通过 `onError` 上报留痕，再安全回退。
 */
export function resolveChannelInfo(
  source?: ChannelInfoOrProvider,
  fallback?: () => ChannelInfo,
  onError?: (err: unknown) => void,
): ChannelInfo {
  if (typeof source === 'function') {
    try {
      const v = source();
      if (v && typeof v === 'object' && typeof v.has === 'function') return v;
      onError?.(new Error('channel provider 返回了无效的 ChannelInfo 对象'));
    } catch (err) {
      onError?.(err);
    }
  } else if (source !== undefined) {
    if (source && typeof source === 'object' && typeof source.has === 'function') return source;
    onError?.(new Error('channel 参数不是有效的 ChannelInfo 对象'));
  }
  if (fallback) {
    try {
      return fallback();
    } catch { /* ignore */ }
  }
  return createQqChannelInfo();
}

/** 检查某个 `ElementRegistry` 鸭子对象是否原生声明了给定能力键（如 `element.button.action`） */
function registryHas(elements: ImCoreModeLike['elements'], key: string): boolean {
  if (!elements || typeof elements !== 'object') return false;
  try {
    if (typeof elements.has === 'function') {
      if (elements.has(key) === true) return true;
    }
  } catch { /* ignore */ }
  try {
    if (typeof elements.keys === 'function') {
      const keys = elements.keys() as Iterable<string> | undefined;
      if (keys && typeof keys[Symbol.iterator] === 'function') {
        for (const k of keys) {
          if (k === key) return true;
        }
      }
    }
  } catch { /* ignore */ }
  return false;
}

/** 安全提取正数上限，多个模式共存时取最大值 */
function maxPositive(cur: number | undefined, candidate: unknown): number | undefined {
  const n = typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0 ? candidate : undefined;
  if (n === undefined) return cur;
  return cur === undefined ? n : Math.max(cur, n);
}

/**
 * 实时探测官方 IM 通道的运行时能力：
 * 1. 优先从 `im.bot(chatKey)` 或 `getFallbackBot()` 拿到已挂载的 `im-core` 适配器实例；
 * 2. 遍历 `bot.modes` 下所有声明模式的 `elements` 注册表与 `limits` 静态上限，自动汇总真实能力；
 * 3. 若适配器尚未上线或未暴露 `modes`（例如早期 Satori 桩），回退到轻量保守基线，确保永不报错。
 */
export function probeOfficialChannelInfo(opts: {
  platform: string;
  satoriId?: string;
  getIm?: () => ImServiceLike | undefined;
  getFallbackBot?: () => ImCoreBotLike | undefined;
  chatKey?: string;
}): ChannelInfo {
  const plat = String(opts.platform || 'unknown').trim().toLowerCase() || 'unknown';
  const im = (() => {
    try { return opts.getIm?.(); } catch { return undefined; }
  })();
  const bot = (() => {
    try {
      if (opts.chatKey && im && typeof im.bot === 'function') {
        const b = im.bot(opts.chatKey);
        if (b) return b;
      }
    } catch { /* ignore */ }
    try {
      return opts.getFallbackBot?.();
    } catch {
      return undefined;
    }
  })();

  const rawModes = bot?.modes && typeof bot.modes === 'object' ? Object.values(bot.modes) : [];
  const hasProbedModes = rawModes.length > 0;

  let markdown = false;
  let buttonAction = false;
  let buttonSubmit = false;
  let buttonInput = false;
  let buttonLink = false;
  let buttonConfirm = false;
  let buttonToast = false;
  let cardForm = false;
  let mediaSend = false;
  // 按按钮能力类别分别统计行列限额，避免 link 模式限额覆盖更严格的 callback/input 卡片模式限额
  let cbButtonsPerRow: number | undefined;
  let cbButtonRows: number | undefined;
  let inputButtonsPerRow: number | undefined;
  let inputButtonRows: number | undefined;
  let linkButtonsPerRow: number | undefined;
  let linkButtonRows: number | undefined;
  let maxTextChars: number | undefined;
  let maxEdits: number | undefined;
  let deleteWindowMs: number | undefined;

  for (const mode of rawModes) {
    if (!mode || typeof mode !== 'object') continue;
    const el = mode.elements;
    let modeHasCallback = false;
    let modeHasInput = false;
    let modeHasLink = false;
    if (el) {
      if (
        registryHas(el, 'element.b')
        || registryHas(el, 'element.code')
        || registryHas(el, 'element.a')
        || registryHas(el, 'element.h1')
        || registryHas(el, 'element.markdown')
      ) {
        markdown = true;
      }
      if (registryHas(el, 'element.button.action')) { buttonAction = true; modeHasCallback = true; }
      if (registryHas(el, 'element.button.submit')) { buttonSubmit = true; modeHasCallback = true; }
      if (registryHas(el, 'element.button.input')) { buttonInput = true; modeHasInput = true; }
      if (registryHas(el, 'element.button.link')) { buttonLink = true; modeHasLink = true; }
      if (registryHas(el, 'element.button.confirm')) buttonConfirm = true;
      if (registryHas(el, 'element.button.toast')) buttonToast = true;
      if (
        registryHas(el, 'element.form')
        || registryHas(el, 'element.select')
        || registryHas(el, 'element.input')
      ) {
        cardForm = true;
      }
      if (
        registryHas(el, 'element.img')
        || registryHas(el, 'element.file')
        || registryHas(el, 'element.audio')
        || registryHas(el, 'element.video')
      ) {
        mediaSend = true;
      }
    }

    const lim = mode.limits;
    if (lim && typeof lim === 'object') {
      if (modeHasCallback) {
        cbButtonsPerRow = maxPositive(cbButtonsPerRow, lim['limit.buttons.row']);
        cbButtonRows = maxPositive(cbButtonRows, lim['limit.buttons.rows']);
      }
      if (modeHasInput) {
        inputButtonsPerRow = maxPositive(inputButtonsPerRow, lim['limit.buttons.row']);
        inputButtonRows = maxPositive(inputButtonRows, lim['limit.buttons.rows']);
      }
      if (modeHasLink) {
        linkButtonsPerRow = maxPositive(linkButtonsPerRow, lim['limit.buttons.row']);
        linkButtonRows = maxPositive(linkButtonRows, lim['limit.buttons.rows']);
      }
      maxTextChars = maxPositive(maxTextChars, lim['limit.text.chars']);
      maxEdits = maxPositive(maxEdits, lim['limit.update.count']);
      deleteWindowMs = maxPositive(deleteWindowMs, lim['limit.delete.window']);
    }
  }

  // 飞书 / Lark 卡片 2.0 在回调开启（element.button.action 存在）时原生支持 confirm 二次确认弹窗与 respond({ toast })；
  // Telegram 等平台在回调开启时支持轻提示回执；这里仅补齐元素表未显式建模的交互特性，不替代实时 modes 探测。
  const isLarkFamily = plat === 'lark' || plat === 'feishu';
  const buttonCallback = buttonAction || buttonSubmit;
  if (buttonCallback) {
    if (isLarkFamily) {
      buttonConfirm = true;
      buttonToast = true;
    } else if (plat === 'telegram') {
      buttonToast = true;
    }
  }

  // 若尚未挂载任何 mode（例如刚启动还没连上），提供保守基线，待 bot 上线后自动升级为实时探测值
  if (!hasProbedModes) {
    markdown = true;
    mediaSend = true;
    if (isLarkFamily) {
      buttonAction = true;
      buttonLink = true;
      buttonConfirm = true;
      buttonToast = true;
      cbButtonsPerRow = 5;
      cbButtonRows = 5;
    } else if (plat === 'qq') {
      buttonInput = true;
      buttonLink = true;
      inputButtonsPerRow = 5;
      inputButtonRows = 5;
    }
  }

  const effCallback = buttonAction || buttonSubmit;
  const inlineKeyboard = effCallback || buttonInput || buttonLink;
  const buttonMode: ChannelButtonMode = effCallback
    ? 'callback'
    : buttonInput
      ? 'input-fill'
      : buttonLink
        ? 'link-only'
        : 'none';

  // 按最终生效的按钮交互模式选择对应限额，避免跨模式取最大值导致卡片超限
  const buttonsPerRow = buttonMode === 'callback'
    ? cbButtonsPerRow
    : buttonMode === 'input-fill'
      ? inputButtonsPerRow
      : buttonMode === 'link-only'
        ? linkButtonsPerRow
        : undefined;
  const buttonRows = buttonMode === 'callback'
    ? cbButtonRows
    : buttonMode === 'input-fill'
      ? inputButtonRows
      : buttonMode === 'link-only'
        ? linkButtonRows
        : undefined;

  const cardUpdate = Boolean(maxEdits && maxEdits > 0 && (!bot || typeof bot.editPayload === 'function'));
  // 官方发送器目前尚未实现 recallLast/recallByIndex 的适配器撤回调用，实现前保持 false 确保能力声明与真实行为一致
  const recall = false;
  const memberList = Boolean(
    (im && typeof im.members === 'function')
    || (bot && typeof bot.members === 'function'),
  );
  const threads = Boolean(
    (bot && typeof bot.threadChat === 'function')
    || (!bot && (isLarkFamily || plat === 'telegram' || plat === 'discord')),
  );
  const reactions = Boolean(
    (bot && (typeof bot.addReaction === 'function' || typeof bot.removeReaction === 'function'))
    || isLarkFamily
    || plat === 'telegram'
    || plat === 'discord'
    || plat === 'slack',
  );

  return buildChannelInfo({
    platform: plat,
    transport: 'official-im',
    satoriId: opts.satoriId,
    capabilities: {
      buttonMode,
      markdown,
      inlineKeyboard,
      buttonInputFill: buttonInput,
      buttonCallback: effCallback,
      buttonConfirm,
      buttonToast,
      buttonLink,
      cardUpdate,
      cardForm,
      recall,
      quoteReply: true,
      mediaSend,
      memberList,
      groupAdmin: false,
      suggestPrompt: false,
      reactions,
      threads,
    },
    limits: {
      ...(buttonsPerRow !== undefined ? { buttonsPerRow } : {}),
      ...(buttonRows !== undefined ? { buttonRows } : {}),
      ...(maxTextChars !== undefined ? { maxTextChars } : {}),
      ...(maxEdits !== undefined ? { maxEdits } : {}),
      ...(deleteWindowMs !== undefined ? { deleteWindowMs } : {}),
    },
  });
}
