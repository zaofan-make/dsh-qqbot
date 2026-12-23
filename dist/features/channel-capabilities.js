/** 将只读快照组装为不可变的 `ChannelInfo` */
export function buildChannelInfo(params) {
    const caps = Object.freeze({ ...params.capabilities });
    const limits = Object.freeze({ ...(params.limits ?? {}) });
    const platform = String(params.platform || 'unknown').trim().toLowerCase() || 'unknown';
    const info = {
        platform,
        transport: params.transport,
        isOfficialIm: params.transport === 'official-im',
        ...(params.satoriId ? { satoriId: params.satoriId } : {}),
        capabilities: caps,
        limits,
        has(cap) {
            return Boolean(caps[cap]);
        },
    };
    return Object.freeze(info);
}
/** 构造自研 QQ SDK 通道的渠道能力对象 */
export function createQqChannelInfo(opts) {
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
        },
        limits: {
            buttonsPerRow: 5,
            buttonRows: 5,
            maxTextChars: 4000,
            deleteWindowMs: 120_000,
        },
    });
}
/** 从动态提供器或快照安全解析当前 `ChannelInfo`（缺失时回退保守 QQ 兼容快照） */
export function resolveChannelInfo(source, fallback) {
    if (typeof source === 'function') {
        try {
            const v = source();
            if (v && typeof v === 'object' && typeof v.has === 'function')
                return v;
        }
        catch { /* 探测异常时走回退 */ }
    }
    else if (source && typeof source === 'object' && typeof source.has === 'function') {
        return source;
    }
    if (fallback) {
        try {
            return fallback();
        }
        catch { /* ignore */ }
    }
    return createQqChannelInfo();
}
/** 检查某个 `ElementRegistry` 鸭子对象是否原生声明了给定能力键（如 `element.button.action`） */
function registryHas(elements, key) {
    if (!elements || typeof elements !== 'object')
        return false;
    try {
        if (typeof elements.has === 'function') {
            if (elements.has(key) === true)
                return true;
        }
    }
    catch { /* ignore */ }
    try {
        if (typeof elements.keys === 'function') {
            const keys = elements.keys();
            if (Array.isArray(keys) && keys.includes(key))
                return true;
        }
    }
    catch { /* ignore */ }
    return false;
}
/** 安全提取正数上限，多个模式共存时取最大值 */
function maxPositive(cur, candidate) {
    const n = typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0 ? candidate : undefined;
    if (n === undefined)
        return cur;
    return cur === undefined ? n : Math.max(cur, n);
}
/**
 * 实时探测官方 IM 通道的运行时能力：
 * 1. 优先从 `im.bot(chatKey)` 或 `getFallbackBot()` 拿到已挂载的 `im-core` 适配器实例；
 * 2. 遍历 `bot.modes` 下所有声明模式的 `elements` 注册表与 `limits` 静态上限，自动汇总真实能力；
 * 3. 若适配器尚未上线或未暴露 `modes`（例如早期 Satori 桩），回退到轻量保守基线，确保永不报错。
 */
export function probeOfficialChannelInfo(opts) {
    const plat = String(opts.platform || 'unknown').trim().toLowerCase() || 'unknown';
    const im = (() => {
        try {
            return opts.getIm?.();
        }
        catch {
            return undefined;
        }
    })();
    const bot = (() => {
        try {
            if (opts.chatKey && im && typeof im.bot === 'function') {
                const b = im.bot(opts.chatKey);
                if (b)
                    return b;
            }
        }
        catch { /* ignore */ }
        try {
            return opts.getFallbackBot?.();
        }
        catch {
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
    let buttonsPerRow;
    let buttonRows;
    let maxTextChars;
    let maxEdits;
    let deleteWindowMs;
    for (const mode of rawModes) {
        if (!mode || typeof mode !== 'object')
            continue;
        const el = mode.elements;
        if (el) {
            if (registryHas(el, 'element.b')
                || registryHas(el, 'element.code')
                || registryHas(el, 'element.a')
                || registryHas(el, 'element.h1')
                || registryHas(el, 'element.markdown')) {
                markdown = true;
            }
            if (registryHas(el, 'element.button.action'))
                buttonAction = true;
            if (registryHas(el, 'element.button.submit'))
                buttonSubmit = true;
            if (registryHas(el, 'element.button.input'))
                buttonInput = true;
            if (registryHas(el, 'element.button.link'))
                buttonLink = true;
            if (registryHas(el, 'element.button.confirm'))
                buttonConfirm = true;
            if (registryHas(el, 'element.button.toast'))
                buttonToast = true;
            if (registryHas(el, 'element.form')
                || registryHas(el, 'element.select')
                || registryHas(el, 'element.input')) {
                cardForm = true;
            }
            if (registryHas(el, 'element.img')
                || registryHas(el, 'element.file')
                || registryHas(el, 'element.audio')
                || registryHas(el, 'element.video')) {
                mediaSend = true;
            }
        }
        const lim = mode.limits;
        if (lim && typeof lim === 'object') {
            buttonsPerRow = maxPositive(buttonsPerRow, lim['limit.buttons.row']);
            buttonRows = maxPositive(buttonRows, lim['limit.buttons.rows']);
            maxTextChars = maxPositive(maxTextChars, lim['limit.text.chars']);
            maxEdits = maxPositive(maxEdits, lim['limit.update.count']);
            deleteWindowMs = maxPositive(deleteWindowMs, lim['limit.delete.window']);
        }
    }
    // 飞书 / Lark 卡片 2.0 在回调开启（element.button.action 存在）时原生支持 confirm 二次确认弹窗与 respond({ toast })；
    // Telegram / Discord 等平台在回调开启时也支持轻提示或交互回执，这里仅作细粒度交互特性补齐，不替代实时 modes 探测。
    const isLarkFamily = plat === 'lark' || plat === 'feishu';
    const buttonCallback = buttonAction || buttonSubmit;
    if (buttonCallback) {
        if (isLarkFamily) {
            buttonConfirm = true;
            buttonToast = true;
        }
        else if (plat === 'telegram') {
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
            buttonsPerRow = 5;
            buttonRows = 5;
        }
        else if (plat === 'qq') {
            buttonInput = true;
            buttonLink = true;
            buttonsPerRow = 5;
            buttonRows = 5;
        }
    }
    const effCallback = buttonAction || buttonSubmit;
    const inlineKeyboard = effCallback || buttonInput || buttonLink;
    const buttonMode = effCallback
        ? 'callback'
        : buttonInput
            ? 'input-fill'
            : buttonLink
                ? 'link-only'
                : 'none';
    const cardUpdate = Boolean(maxEdits && maxEdits > 0 && (!bot || typeof bot.editPayload === 'function'));
    const recall = Boolean(deleteWindowMs && deleteWindowMs > 0 && (!bot || typeof bot.deletePart === 'function'));
    const memberList = Boolean((im && typeof im.members === 'function')
        || (bot && typeof bot.members === 'function'));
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
//# sourceMappingURL=channel-capabilities.js.map