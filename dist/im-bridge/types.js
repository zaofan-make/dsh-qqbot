/**
 * 统一构造 `<markdown>` Satori 元素（单一事实源，供流式出站与按钮卡片共用）：
 * 同时填充 `attrs.content` 与文本子节点，兼容 `satori-element` `normalizeMarkdown` 两种读取路径且不双渲染。
 */
export function buildOfficialMarkdownElement(text) {
    return {
        type: 'markdown',
        attrs: { content: text },
        children: [{ type: 'text', attrs: { content: text }, children: [] }],
    };
}
const PLATFORM_PROFILES = {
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
        quoteErrorPatterns: [/message to (?:be )?repl(?:y|ied) not found/i, /reply message not found/i],
    },
    tg: {
        key: 'tg',
        displayName: 'Telegram',
        voiceNativeExts: ['.ogg', '.opus', '.mp3', '.m4a'],
        quoteErrorPatterns: [/message to (?:be )?repl(?:y|ied) not found/i, /reply message not found/i],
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
export function getOfficialPlatformProfile(platform) {
    const key = String(platform ?? '').trim().toLowerCase() || 'unknown';
    if (Object.prototype.hasOwnProperty.call(PLATFORM_PROFILES, key)) {
        return PLATFORM_PROFILES[key];
    }
    return {
        key,
        displayName: key,
        quoteErrorPatterns: [],
    };
}
/** 官方 IM 默认数据根隔离相对子目录名（`<platform>-<selfId>`），确保运行时与 settings-host 单一事实口径 */
export function formatOfficialDataSubdir(platform, selfId) {
    const safePlat = String(platform ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'im';
    const safeSelf = String(selfId ?? '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'bot';
    return `${safePlat}-${safeSelf}`;
}
//# sourceMappingURL=types.js.map