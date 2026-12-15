import type { SlimTone, SlimToneScope } from './types.js';
export interface SessionSlimChoice {
    enabled: boolean;
    tone: SlimTone;
    toneScope: SlimToneScope;
    injectBaseTone: boolean;
}
export type SlimChoiceTable = Record<string, SessionSlimChoice>;
/** `{dataRoot}/.qqbot/slim-choices/<safeId>.json` —— 口径同 sessionPromptFileOf：id = appId || ns；都空 ⇒ 空串（fail-closed）。★ 复审修 Major 2：两端必须传同一份 { appId, ns } */
export declare function slimChoiceFile(dataRoot: string, inst?: {
    appId?: string;
    ns?: string;
}): string;
export type SlimChoiceRead = {
    status: 'ok';
    data: SlimChoiceTable;
} | {
    status: 'missing';
} | {
    status: 'error';
};
export declare function readSlimChoiceFile(file: string): SlimChoiceRead;
export declare function getSlimChoice(file: string, sessionKey: string): SessionSlimChoice | undefined;
export declare function listSlimChoices(file: string): SlimChoiceTable;
/** 写一笔（三态：读失败/损坏拒写；tmp+rename 原子写） */
export declare function setSlimChoice(file: string, sessionKey: string, choice: SessionSlimChoice): boolean;
export declare function clearSlimChoice(file: string, sessionKey: string): boolean;
//# sourceMappingURL=choice-store.d.ts.map