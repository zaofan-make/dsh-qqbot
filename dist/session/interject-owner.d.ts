export interface InterjectOptions {
    /**
     * 是否以主人身份插话（默认 `false`）：
     * - `true`：绑定白名单主人 openid 到本回合 `turnSenderId`（`env.user.isOwner === true`），
     *   **不**授予 `panelTurnAuthorized`（面板管理仍走独立单回合授权）。
     * - `false` / 省略：不赋予主人身份（空闲起新回合清 `turnSenderId`，忙回合不改写现有归属）。
     */
    asOwner?: boolean;
    /** 可选指定白名单内的某位主人 openid（仅在 `asOwner: true` 时生效；省略时默认取 `owners[0]`） */
    ownerOpenid?: string;
}
export type ResolvedInterjectOwner = {
    ok: true;
    ownerId: string | undefined;
} | {
    ok: false;
    reason: string;
};
export declare function normalizeOwnerList(owners: readonly unknown[] | undefined): string[];
export declare function resolveInterjectOwner(owners: readonly unknown[] | undefined, opts?: InterjectOptions): ResolvedInterjectOwner;
export interface InterjectAgentLike {
    steer?: (m: unknown) => void;
    inject?: (m: unknown) => void;
    followup?: (m: unknown) => void;
}
export interface InterjectRecordLike {
    sessionId?: string;
    turnActive?: boolean;
    turnActiveAt?: number;
    turnDispatched?: boolean;
    turnSenderId?: string;
    panelTurnAuthorized?: boolean;
    turnOrigin?: 'qq' | 'external';
    interjectLifted?: boolean;
    turnStartAt?: number;
    lastInboundAt?: number;
    lastActivity?: number;
}
export type InterjectExecResult = {
    ok: true;
    mode: 'steer' | 'inject' | 'followup' | 'pre-dispatch-inject';
    hostBusy: boolean;
} | {
    ok: false;
    reason: string;
};
/**
 * 统一的即时插话执行器（带预占位窗口保护、异常快照回滚、可选解除 webTurnSilent 与 asOwner 降级保真）。
 */
export declare function executeInterjectOnRecord(params: {
    agent: InterjectAgentLike;
    record?: InterjectRecordLike;
    message: unknown;
    ownerId?: string;
    clearWebDirectTurn?: (sid: string | undefined) => void;
    /** true = QQ 侧合成消息插入运行中的 Web 回合时同步置 `interjectLifted=true`（纯出站反馈应传 false） */
    liftWebTurnSilent?: boolean;
}): InterjectExecResult;
//# sourceMappingURL=interject-owner.d.ts.map