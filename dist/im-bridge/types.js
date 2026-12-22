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
/** 按平台名解析可扩展平台档案；未知新平台自动返回通用兜底档案，无需改业务分支 */
export function getOfficialPlatformProfile(platform) {
    const key = String(platform ?? '').trim().toLowerCase() || 'unknown';
    return PLATFORM_PROFILES[key] ?? {
        key,
        displayName: key,
        quoteErrorPatterns: [],
    };
}
//# sourceMappingURL=types.js.map