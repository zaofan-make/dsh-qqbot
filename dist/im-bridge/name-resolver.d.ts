import type { Logger } from '../types.js';
import { type ImCoreBotLike, type ImServiceLike, type InboundEnvelope } from './types.js';
export interface NameProviderCallContext {
    platform: string;
    satoriId: string;
    chatKey: string;
    chatId: string;
    scope: 'group' | 'c2c';
    im: ImServiceLike | undefined;
    bot: ImCoreBotLike | undefined;
    signal: AbortSignal;
    logger: Logger;
}
/** 平台级名称解析转换口契约：新增官方 IM 平台只需实现需要的钩子即可 */
export interface OfficialNameProvider {
    /** 从入站事件零成本提取附带的用户名（如平台专属字段） */
    harvestFromEnvelope?(env: InboundEnvelope): Array<{
        userId: string;
        name: string;
    }>;
    /** 查询单个用户显示名（在通用成员表与本地缓存均未命中时调用） */
    fetchUserName?(ctx: NameProviderCallContext, userId: string): Promise<string | undefined>;
    /** 查询聊天/群显示名（供聊天台账、Dock 顶栏与侧栏展示） */
    fetchChatName?(ctx: NameProviderCallContext, chatId: string, scope: 'group' | 'c2c'): Promise<string | undefined>;
    /** 权限不足时的友好一次性提示（可选） */
    permissionHint?: {
        members?: string;
        user?: string;
        chat?: string;
    };
}
export interface OfficialNameResolverOptions {
    platform: string;
    satoriId: string;
    dataRoot: string;
    stickerDir: string;
    getIm: () => ImServiceLike | undefined;
    getFallbackBot?: () => ImCoreBotLike | undefined;
    logger: Logger;
    /** 单条入站等待解析的最长阻塞时间（ms，默认 1500ms；超时后后台继续落缓存不阻塞消息） */
    resolveTimeoutMs?: number;
    /** 内部单次远端调用超时（ms，默认 5000ms；主要供测试覆写） */
    fetchTimeoutMs?: number;
}
export interface OfficialNameResolver {
    /** 充实入站信封的 senderName、platformRef.chatName 与 quote.senderName，并免费收割 @mentions 名单 */
    enrichEnvelope(env: InboundEnvelope): Promise<InboundEnvelope>;
    /** 同步查本地缓存的用户名（不发起网络请求） */
    lookupUserName(userId: string): string | undefined;
    /** 同步查本地缓存的聊天/群名（不发起网络请求） */
    lookupChatName(chatId: string): string | undefined;
    /** 手动写入/更新用户显示名（供外部命令或测试使用） */
    rememberUserName(userId: string, name: string): void;
    /** 手动写入/更新聊天显示名 */
    rememberChatName(chatId: string, name: string): void;
    /** 释放定时器、中止在途请求并立即落盘缓存 */
    dispose(): void;
}
/** 统一清洗外部来源的用户名/群名：剥 BiDi 不可见字符与换行、限长 64 码点、排除与裸 ID 相同的占位名 */
export declare function sanitizeResolvedName(raw: unknown, excludeId?: string): string | undefined;
/** 注册或覆盖某官方 IM 平台的名称解析转换口（供未来新平台适配器热插拔接入） */
export declare function registerOfficialNameProvider(platform: string, provider: OfficialNameProvider): void;
/** 注销自定义平台名称解析转换口（若是内置平台则恢复默认实现；供扩展卸载与测试清理用） */
export declare function unregisterOfficialNameProvider(platform: string): void;
/** 查询平台对应的名称解析转换口（使用 hasOwnProperty 免疫原型污染） */
export declare function getOfficialNameProvider(platform: string): OfficialNameProvider;
export declare function createOfficialNameResolver(opts: OfficialNameResolverOptions): OfficialNameResolver;
//# sourceMappingURL=name-resolver.d.ts.map