/**
 * 需求 A 正式版：单会话「工具精简」选择（dock 单会话设置）—— 按 appId 分文件（多实例隔离）。
 *
 * 文件：`{dataRoot}/.qqbot/slim-choices/<appId>.json`
 *   { "<sessionKey>": { "enabled": true, "tone": "cute", "toneScope": "guidance", "injectBaseTone": true } }
 *
 * 没有记录 = 跟随全局（QQ 机器人设置页的 config.toolSlim）。
 * 与群守则一致：dock 里可以给单个 QQ 会话单独设（覆盖全局），也可以「跟随全局」。
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const TONES = ['minimal', 'cute', 'tsundere', 'butler', 'lazy', 'queen'];
/** `{dataRoot}/.qqbot/slim-choices/<safeId>.json` —— 口径同 sessionPromptFileOf：id = appId || ns；都空 ⇒ 空串（fail-closed）。★ 复审修 Major 2：两端必须传同一份 { appId, ns } */
export function slimChoiceFile(dataRoot, inst) {
    const id = String(inst?.appId || '').trim() || String(inst?.ns || '').trim();
    if (!id)
        return '';
    const safe = id.replace(/[^A-Za-z0-9_-]/g, '_');
    return join(dataRoot, '.qqbot', 'slim-choices', `${safe}.json`);
}
function normChoice(v) {
    if (!v || typeof v !== 'object')
        return undefined;
    const o = v;
    const tone = typeof o.tone === 'string' && TONES.includes(o.tone) ? o.tone : 'minimal';
    const toneScope = o.toneScope === 'full' ? 'full' : 'guidance';
    return {
        enabled: o.enabled !== false,
        tone,
        toneScope,
        injectBaseTone: o.injectBaseTone !== false,
    };
}
export function readSlimChoiceFile(file) {
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
            return { status: 'error' };
        const out = Object.create(null);
        for (const [k, v] of Object.entries(parsed)) {
            const c = normChoice(v);
            if (k && c)
                out[k] = c;
        }
        return { status: 'ok', data: out };
    }
    catch (err) {
        if (err?.code === 'ENOENT')
            return { status: 'missing' };
        return { status: 'error' };
    }
}
export function getSlimChoice(file, sessionKey) {
    if (!file || !sessionKey)
        return undefined;
    const r = readSlimChoiceFile(file);
    if (r.status !== 'ok')
        return undefined;
    return Object.prototype.hasOwnProperty.call(r.data, sessionKey) ? r.data[sessionKey] : undefined;
}
export function listSlimChoices(file) {
    const r = readSlimChoiceFile(file);
    return r.status === 'ok' ? r.data : {};
}
/** 写一笔（三态：读失败/损坏拒写；tmp+rename 原子写） */
export function setSlimChoice(file, sessionKey, choice) {
    if (!file || !sessionKey)
        return false;
    const r = readSlimChoiceFile(file);
    if (r.status === 'error')
        return false;
    const table = Object.assign(Object.create(null), r.status === 'ok' ? r.data : {});
    table[sessionKey] = normChoice(choice) ?? { enabled: true, tone: 'minimal', toneScope: 'guidance', injectBaseTone: true };
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(tmp, JSON.stringify(table, null, 2), 'utf8');
        renameSync(tmp, file);
        return true;
    }
    catch {
        try {
            rmSync(tmp, { force: true });
        }
        catch { /* ignore */ }
        return false;
    }
}
export function clearSlimChoice(file, sessionKey) {
    if (!file || !sessionKey)
        return false;
    const r = readSlimChoiceFile(file);
    if (r.status === 'error')
        return false;
    if (r.status === 'missing')
        return true; // 本来就没有 → 幂等成功
    if (!Object.prototype.hasOwnProperty.call(r.data, sessionKey))
        return true;
    const table = Object.assign(Object.create(null), r.data);
    delete table[sessionKey];
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(tmp, JSON.stringify(table, null, 2), 'utf8');
        renameSync(tmp, file);
        return true;
    }
    catch {
        try {
            rmSync(tmp, { force: true });
        }
        catch { /* ignore */ }
        return false;
    }
}
//# sourceMappingURL=choice-store.js.map