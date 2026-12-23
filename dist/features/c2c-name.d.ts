/** 从指定表情包目录的 group-members.jsonl 反查 openid → 昵称（支持自定义 stickerDir）。查不到返回空串。 */
export declare function c2cNameFromStickerDir(stickerDir: string, openid: string): string;
/** openid → 昵称（台账里同名多条时取后出现的那个）。查不到返回空串。 */
export declare function c2cNameOf(dataRoot: string, openid: string): string;
//# sourceMappingURL=c2c-name.d.ts.map