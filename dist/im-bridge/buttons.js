/**
 * 官方 IM 跨平台交互按钮卡片翻译器与有界回调注册表。
 *
 * 设计目标：
 * 1. 无缝兼容现有 QQ 扩展通过 `ctx.setKeyboard(...)` 传入的按钮结构（例如 `whale-emotion-buttons`），
 *    自动翻译为标准 Satori `<message><markdown .../><button-group><button .../></button-group></message>`，
 *    交由 `im-core` 渲染为各平台原生交互卡片（飞书 Card JSON 2.0 / Telegram InlineKeyboard / Discord Components 等）；
 * 2. 同时支持扩展可选传入的跨平台增强字段：`confirm`（二次确认弹窗）、`toast`（点击轻提示）、`theme` / `size` / `disabled`；
 * 3. 通过进程内有界 `OfficialButtonRegistry` 签发短 ID（`qqbot:btn:<token>`）并绑定 `chatKey`、`actionData`、`permission`：
 *    - 杜绝客户端篡改回调载荷或跨会话重放；
 *    - 支持发送失败自动回滚未发出的按钮条目；
 *    - 内置 `eventId` 与短窗口点击去重，防止双路监听或连点重复触发。
 */
import { randomBytes } from 'node:crypto';
import { buildOfficialMarkdownElement } from './types.js';
/** 本插件签发的官方 IM 交互按钮统一前缀（非此前缀的按钮由宿主/其他插件自行处理，本桥接器绝不拦截） */
export const OFFICIAL_BUTTON_ID_PREFIX = 'qqbot:btn:';
/** 禁用态按钮的不可触发占位前缀（绝不写入注册表，杜绝伪造回调绕过 disabled: true） */
const DISABLED_BUTTON_ID_PREFIX = 'qqbot:btn-disabled:';
/** 按钮注册表默认最大容量与存活时长（24 小时） */
const DEFAULT_MAX_BUTTONS = 2000;
/** 投递结果不确定（uncertain）的按钮独立容量上限，绝不淘汰已确认送达的正式按钮 */
const MAX_UNCERTAIN_BUTTONS = 200;
const DEFAULT_BUTTON_TTL_MS = 24 * 60 * 60 * 1000;
/** 双击/连点防抖窗口（毫秒） */
const CLICK_DEDUPE_WINDOW_MS = 1500;
/** 事件级去重表上限（防止重复派发） */
const MAX_SEEN_CLICK_KEYS = 1000;
/**
 * 单个官方 IM 机器人的有界按钮注册表：
 * - 两阶段提交：`stage()` 先写入在途暂存区 `pending`（在发送结算前绝不过期提前删除，也绝不淘汰既有已投递卡片），
 *   投递确认时调 `commit()` 转入正式区 `records`；投递结果不确定时调 `commitUncertain()` 转入独立有界区
 *   `uncertainRecords`（绝不淘汰已确认卡片）；明确失败时调 `abort()` 无损撤销；
 * - 防抖去重记录携带单调递增 `clickToken`，`unmarkClick()` 仅撤销仍归本次点击所有的记录，避免误清后续新点击的防抖窗。
 */
export class OfficialButtonRegistry {
    records = new Map();
    /** 正在发往平台、尚未结算的按钮暂存区（仅由 commit / commitUncertain / abort 结算，不按时间提前清理） */
    pending = new Map();
    /** 投递结果不确定（uncertain）的按钮独立有界存储，避免一次不确定发送淘汰其他已确认卡片的按钮 */
    uncertainRecords = new Map();
    seenEventIds = new Map();
    recentClicks = new Map();
    nextClickToken = 1;
    maxEntries;
    ttlMs;
    constructor(opts) {
        this.maxEntries = Math.max(10, opts?.maxEntries ?? DEFAULT_MAX_BUTTONS);
        this.ttlMs = Math.max(1000, opts?.ttlMs ?? DEFAULT_BUTTON_TTL_MS);
    }
    /** 判断按钮 ID 是否由本插件签发 */
    static isOurs(buttonId) {
        return typeof buttonId === 'string' && buttonId.startsWith(OFFICIAL_BUTTON_ID_PREFIX);
    }
    /**
     * 阶段 1（暂存）：为即将发送的卡片签发按钮 ID 并写入 `pending` 在途暂存区。
     * 不会淘汰 `records` 中任何已投递卡片的按钮，且一直存活至发送结算（commit / commitUncertain / abort）。
     */
    stage(spec, now = Date.now()) {
        const token = randomBytes(9).toString('base64url');
        const id = `${OFFICIAL_BUTTON_ID_PREFIX}${token}`;
        const rec = {
            ...spec,
            id,
            createdAt: now,
        };
        this.pending.set(id, rec);
        return rec;
    }
    /**
     * 阶段 2a（确认提交）：卡片已确认送达时，将暂存区按钮转入正式区 `records` 并执行有界 FIFO 淘汰。
     */
    commit(ids, now = Date.now()) {
        this.prune(now);
        for (const id of ids) {
            const rec = this.pending.get(id);
            if (!rec)
                continue;
            this.pending.delete(id);
            this.records.set(id, rec);
        }
        while (this.records.size > this.maxEntries) {
            const oldest = this.records.keys().next().value;
            if (oldest === undefined)
                break;
            this.records.delete(oldest);
        }
    }
    /**
     * 阶段 2b（不确定提交）：卡片投递结果不确定时转入独立 `uncertainRecords`（单独有界淘汰），
     * 既保留潜在已送达卡片的交互能力，又绝不淘汰其他会话已确认送达的按钮。
     */
    commitUncertain(ids, now = Date.now()) {
        this.pruneUncertain(now);
        for (const id of ids) {
            const rec = this.pending.get(id);
            if (!rec)
                continue;
            this.pending.delete(id);
            this.uncertainRecords.set(id, rec);
        }
        while (this.uncertainRecords.size > MAX_UNCERTAIN_BUTTONS) {
            const oldest = this.uncertainRecords.keys().next().value;
            if (oldest === undefined)
                break;
            this.uncertainRecords.delete(oldest);
        }
    }
    /** 阶段 2c（撤销）：卡片明确发送失败时仅删除暂存区条目，绝不影响既有已投递卡片 */
    abort(ids) {
        for (const id of ids) {
            this.pending.delete(id);
        }
    }
    /** 一步直接登记并提交（供单测或无需两阶段回滚的场景调用） */
    register(spec, now = Date.now()) {
        const rec = this.stage(spec, now);
        this.commit([rec.id], now);
        return rec;
    }
    /** 兼容别名：撤销暂存、不确定或已登记条目 */
    rollback(ids) {
        for (const id of ids) {
            this.pending.delete(id);
            this.uncertainRecords.delete(id);
            this.records.delete(id);
        }
    }
    /** 查询未过期的按钮元数据（依次检索正式区、在途暂存区与不确定区，不提前删除仍在途的暂存项） */
    get(buttonId, now = Date.now()) {
        const rec = this.records.get(buttonId);
        if (rec) {
            if (now - rec.createdAt > this.ttlMs) {
                this.records.delete(buttonId);
                return undefined;
            }
            return rec;
        }
        const staged = this.pending.get(buttonId);
        if (staged)
            return staged;
        const unc = this.uncertainRecords.get(buttonId);
        if (unc) {
            if (now - unc.createdAt > this.ttlMs) {
                this.uncertainRecords.delete(buttonId);
                return undefined;
            }
            return unc;
        }
        return undefined;
    }
    /** 校验当前操作者是否满足按钮权限（供入队前与出队前实时复核共用） */
    static checkPermission(permission, userId, owners) {
        const uid = String(userId || '').trim();
        const isOwner = Boolean(uid && owners.has(uid));
        if (permission.type === 1) {
            if (!isOwner)
                return { ok: false, toast: '仅主人可操作此按钮' };
        }
        else if (permission.type === 0) {
            const allowed = permission.specifyUserIds ?? [];
            if (!uid || !allowed.includes(uid)) {
                return { ok: false, toast: '你不在该按钮的允许操作名单中' };
            }
        }
        else if (permission.type === 3) {
            if (!isOwner)
                return { ok: false, toast: '当前渠道不支持身份组按钮校验，仅限主人操作' };
        }
        return { ok: true };
    }
    /**
     * 当异步入站管线在明确未提交前失败或运行时已释放时，撤销本次点击写入的去重记录：
     * 仅当 `recentClicks` 中仍归本次 `clickToken` 所有时才删除防抖键，绝不误删后续新点击写入的防抖保护。
     */
    unmarkClick(eventId, clickKey, clickToken) {
        if (eventId)
            this.seenEventIds.delete(eventId);
        if (clickKey) {
            if (clickToken === undefined) {
                this.recentClicks.delete(clickKey);
            }
            else {
                const cur = this.recentClicks.get(clickKey);
                if (cur && cur.token === clickToken) {
                    this.recentClicks.delete(clickKey);
                }
            }
        }
    }
    /**
     * 同步校验一次按钮点击事件（归属 / 过期 / 跨会话 / 双路去重 / 连点去重 / 权限）：
     * 必须在回调进入第一个 `await` 前完成，便于在飞书 1.5s 窗口内立刻返回原生 Toast。
     */
    verifyClick(params) {
        const now = params.now ?? Date.now();
        if (!OfficialButtonRegistry.isOurs(params.buttonId)) {
            return { ok: false, code: 'not-ours' };
        }
        // 1. 事件级精确去重（防同一平台事件被重复投递；此场景无需再次调用 respond）
        if (params.eventId) {
            this.pruneSeenEvents(now);
            if (this.seenEventIds.has(params.eventId)) {
                return { ok: false, code: 'duplicate-event' };
            }
        }
        // 2. 查按钮登记记录
        const rec = this.get(params.buttonId, now);
        if (!rec) {
            if (params.eventId)
                this.markSeenEvent(params.eventId, now);
            return {
                ok: false,
                code: 'expired',
                toast: '该按钮已过期（机器人可能刚重启），请重新触发',
            };
        }
        // 3. 严格校验会话归属（杜绝跨群/跨私聊重放）
        if (rec.chatKey !== params.chatKey) {
            if (params.eventId)
                this.markSeenEvent(params.eventId, now);
            return {
                ok: false,
                code: 'wrong-chat',
                toast: '该按钮不属于当前会话',
            };
        }
        // 4. 短窗口双击防抖（1.5s 内全新点击事件带独立回调句柄：必须返回轻量 Toast 结束平台 3s 回调窗口）
        const clickKey = `${params.chatKey}|${params.messageId || ''}|${params.buttonId}|${params.userId}`;
        this.pruneRecentClicks(now);
        const prev = this.recentClicks.get(clickKey);
        if (prev !== undefined && now - prev.at < CLICK_DEDUPE_WINDOW_MS) {
            if (params.eventId)
                this.markSeenEvent(params.eventId, now);
            return { ok: false, code: 'rate-limited', toast: '操作太快啦，请稍候' };
        }
        // 5. 校验按钮权限（按 QQ action.permission 契约执行）
        const permCheck = OfficialButtonRegistry.checkPermission(rec.permission, params.userId, params.owners);
        if (!permCheck.ok) {
            if (params.eventId)
                this.markSeenEvent(params.eventId, now);
            return { ok: false, code: 'forbidden', toast: permCheck.toast };
        }
        // 校验通过：记录去重水位并返回元数据与带代次的撤销句柄
        if (params.eventId)
            this.markSeenEvent(params.eventId, now);
        const clickToken = this.nextClickToken++;
        this.recentClicks.set(clickKey, { at: now, token: clickToken });
        return {
            ok: true,
            record: rec,
            clickKey,
            clickToken,
            ...(params.eventId ? { eventId: params.eventId } : {}),
        };
    }
    clear() {
        this.records.clear();
        this.pending.clear();
        this.uncertainRecords.clear();
        this.seenEventIds.clear();
        this.recentClicks.clear();
    }
    get size() {
        return this.records.size;
    }
    get pendingSize() {
        return this.pending.size;
    }
    get uncertainSize() {
        return this.uncertainRecords.size;
    }
    prune(now) {
        for (const [k, v] of this.records.entries()) {
            if (now - v.createdAt > this.ttlMs)
                this.records.delete(k);
        }
    }
    pruneUncertain(now) {
        for (const [k, v] of this.uncertainRecords.entries()) {
            if (now - v.createdAt > this.ttlMs)
                this.uncertainRecords.delete(k);
        }
    }
    markSeenEvent(eventId, now) {
        this.seenEventIds.set(eventId, now);
        while (this.seenEventIds.size > MAX_SEEN_CLICK_KEYS) {
            const oldest = this.seenEventIds.keys().next().value;
            if (oldest === undefined)
                break;
            this.seenEventIds.delete(oldest);
        }
    }
    pruneSeenEvents(now) {
        const expire = 60_000;
        for (const [k, ts] of this.seenEventIds.entries()) {
            if (now - ts > expire)
                this.seenEventIds.delete(k);
        }
    }
    pruneRecentClicks(now) {
        for (const [k, entry] of this.recentClicks.entries()) {
            if (now - entry.at >= CLICK_DEDUPE_WINDOW_MS)
                this.recentClicks.delete(k);
        }
    }
}
/** 从宽松输入中提取所有按钮行 */
function extractRawRows(keyboard) {
    if (!keyboard || typeof keyboard !== 'object')
        return [];
    const obj = keyboard;
    const content = obj.content && typeof obj.content === 'object' ? obj.content : obj;
    const rowsRaw = Array.isArray(content.rows)
        ? content.rows
        : (Array.isArray(content.buttons) ? [{ buttons: content.buttons }] : []);
    const out = [];
    for (const row of rowsRaw) {
        if (!row || typeof row !== 'object')
            continue;
        const btns = Array.isArray(row.buttons)
            ? (row.buttons.filter((b) => Boolean(b && typeof b === 'object')))
            : [];
        if (btns.length > 0)
            out.push(btns);
    }
    return out;
}
/** 将 QQ `render_data.style`（0/1/2）或跨平台 `theme`/`variant` 归一化为 Satori 按钮主题 */
function resolveButtonTheme(raw) {
    const explicit = String(raw.theme ?? raw.variant ?? '').trim().toLowerCase();
    if (explicit === 'primary' || explicit === 'danger' || explicit === 'default')
        return explicit;
    const style = Number(raw.render_data?.style);
    if (style === 1)
        return 'primary';
    if (style === 2)
        return 'danger';
    return 'default';
}
/** 校验并提取安全的外链地址（仅允许 http / https，防止危险协议注入） */
function sanitizeHttpHref(raw) {
    const s = String(raw ?? '').trim();
    if (!s)
        return undefined;
    try {
        const u = new URL(s);
        if (u.protocol === 'http:' || u.protocol === 'https:')
            return u.toString();
    }
    catch { /* 非法 URL */ }
    return undefined;
}
/** 严格解析有限数字（防护 null / 空串被 Number() 隐式转为 0） */
function parseOptionalInt(raw) {
    if (raw === undefined || raw === null)
        return undefined;
    if (typeof raw === 'string' && !raw.trim())
        return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
}
/** 解析按钮权限字段，缺省（含 undefined / null / 空串）为 `type: 2`（所有人可点） */
function parseButtonPermission(raw) {
    const perm = raw.action?.permission;
    const t = parseOptionalInt(perm?.type);
    if (t === 0) {
        const ids = Array.isArray(perm?.specify_user_ids)
            ? perm.specify_user_ids.map((x) => String(x ?? '').trim()).filter(Boolean)
            : [];
        return { type: 0, specifyUserIds: ids };
    }
    if (t === 1)
        return { type: 1 };
    if (t === 3)
        return { type: 3 };
    return { type: 2 };
}
/** 解析可选的原生二次确认弹窗配置（支持布尔 `true` 或 `{ title, text }`） */
function parseButtonConfirm(raw, label) {
    const src = raw.confirm !== undefined ? raw.confirm : raw.action?.confirm;
    if (!src)
        return undefined;
    if (src === true) {
        return { title: '确认操作', text: `确定要执行「${label}」吗？` };
    }
    if (typeof src === 'object') {
        const o = src;
        const title = String(o.title ?? '').trim().slice(0, 60);
        const text = String(o.text ?? o.content ?? '').trim().slice(0, 200);
        if (!title && !text)
            return undefined;
        return {
            title: title || '确认操作',
            text: text || `确定要执行「${label}」吗？`,
        };
    }
    return undefined;
}
/**
 * 将 Markdown 正文 + QQ/跨平台 `keyboard` 对象翻译为标准 Satori 按钮卡片元素树。
 *
 * - 若渠道不支持任何按钮，或 `keyboard` 中没有可渲染的有效按钮，返回 `null`（调用方应退回普通 `sendMarkdown`）；
 * - 自动按运行时探测到的 `channel.limits.buttonsPerRow` / `buttonRows` 折行与限额裁剪，防止触发平台硬限制报错。
 */
export function buildOfficialButtonCardElement(params) {
    const { channel, registry } = params;
    if (!channel.has('inlineKeyboard'))
        return null;
    const rawRows = extractRawRows(params.keyboard);
    if (rawRows.length === 0)
        return null;
    const canCallback = channel.has('buttonCallback');
    const canInputFill = channel.has('buttonInputFill');
    const canLink = channel.has('buttonLink');
    const canConfirm = channel.has('buttonConfirm');
    const maxPerRow = Math.max(1, Math.min(8, Math.floor(channel.limits.buttonsPerRow ?? 5)));
    const maxRows = Math.max(1, Math.min(10, Math.floor(channel.limits.buttonRows ?? 5)));
    const finalRows = [];
    for (const rawRow of rawRows) {
        if (finalRows.length >= maxRows)
            break;
        const convertedRow = [];
        for (const rawBtn of rawRow) {
            const label = String(rawBtn.render_data?.label ?? rawBtn.label ?? '').trim().slice(0, 64);
            if (!label)
                continue;
            const theme = resolveButtonTheme(rawBtn);
            const disabled = rawBtn.disabled === true ? true : undefined;
            const rawSize = String(rawBtn.size ?? '').trim().toLowerCase();
            const size = (rawSize === 'small' || rawSize === 'medium' || rawSize === 'large') ? rawSize : undefined;
            const parsedType = parseOptionalInt(rawBtn.action?.type);
            const rawType = parsedType !== undefined ? parsedType : (rawBtn.action?.href || rawBtn.action?.url ? 0 : 2);
            const permission = parseButtonPermission(rawBtn);
            if (rawType === 0) {
                if (!canLink)
                    continue;
                // 外链按钮交由客户端直接打开，无法经过服务端回调校验权限：
                // 若扩展声明了人员访问限制（非所有人 type=2），必须 fail-closed 拒绝，防止把受限链接泄露给整群
                if (permission.type !== 2)
                    continue;
                const href = sanitizeHttpHref(rawBtn.action?.data ?? rawBtn.action?.href ?? rawBtn.action?.url);
                if (!href)
                    continue;
                convertedRow.push({ kind: 'link', label, href, theme, disabled, size });
            }
            else if (rawType === 2 && canInputFill) {
                // 实核官方 QQ 适配器：`<button type="input">` 会将 permission 固定写成 `{ type: 2 }`（所有人可点）。
                // 因此携带人员权限限制（非 type=2）的按钮不得降级为开放 input 按钮：
                // 若渠道不提供可鉴权的 callback 则 fail-closed 跳过，防授权绕过（CWE-862）
                if (permission.type !== 2)
                    continue;
                // 渠道原生支持填入输入框（如官方 QQ 适配器）：保留原版 input-fill 语义与尾随空格（如 `/cmd `）
                const rawData = rawBtn.action?.data !== undefined ? String(rawBtn.action.data) : label;
                if (!rawData.trim())
                    continue;
                convertedRow.push({
                    kind: 'input',
                    label,
                    text: rawData,
                    send: rawBtn.action?.enter === true,
                    theme,
                    disabled,
                    size,
                });
            }
            else if (rawType === 1 || rawType === 2) {
                if (!canCallback)
                    continue;
                const actionData = String(rawBtn.action?.data ?? label).trim();
                if (!actionData)
                    continue;
                const explicitEnter = rawBtn.action?.enter === true;
                let confirm = canConfirm ? parseButtonConfirm(rawBtn, label) : undefined;
                // 保留 QQ type=2 未传 enter:true 时的「先确认再发」防误触语义：
                // 不支持输入框填充的回调渠道上，若渠道支持原生二次确认弹窗则自动补齐 confirm；
                // 若连原生弹窗也不支持且未显式声明 enter:true，则跳过，绝不擅自把「仅填入」升级成「无确认直发」
                if (rawType === 2 && !explicitEnter) {
                    if (!confirm) {
                        if (!canConfirm)
                            continue;
                        confirm = {
                            title: '确认发送',
                            text: `将向机器人发送「${actionData.slice(0, 100)}」，确认发送吗？`,
                        };
                    }
                }
                const rawToast = rawBtn.toast !== undefined ? rawBtn.toast : rawBtn.action?.toast;
                const toast = typeof rawToast === 'string' && rawToast.trim() ? rawToast.trim().slice(0, 120) : undefined;
                convertedRow.push({
                    kind: 'action',
                    label,
                    actionType: rawType === 1 ? 1 : 2,
                    actionData,
                    theme,
                    permission,
                    confirm,
                    toast,
                    disabled,
                    size,
                });
            }
        }
        // 超出单行按钮数上限时自动拆行
        for (let i = 0; i < convertedRow.length && finalRows.length < maxRows; i += maxPerRow) {
            finalRows.push(convertedRow.slice(i, i + maxPerRow));
        }
    }
    if (finalRows.length === 0)
        return null;
    const registeredIds = [];
    const buttonGroupElements = [];
    let buttonCount = 0;
    for (const row of finalRows) {
        const btnEls = [];
        for (const item of row) {
            if (item.kind === 'link') {
                btnEls.push({
                    type: 'button',
                    attrs: {
                        type: 'link',
                        href: item.href,
                        theme: item.theme,
                        ...(item.disabled ? { disabled: true } : {}),
                        ...(item.size ? { size: item.size } : {}),
                    },
                    children: [{ type: 'text', attrs: { content: item.label }, children: [] }],
                });
                buttonCount += 1;
            }
            else if (item.kind === 'input') {
                btnEls.push({
                    type: 'button',
                    attrs: {
                        type: 'input',
                        text: item.text,
                        ...(item.send ? { send: true } : {}),
                        theme: item.theme,
                        ...(item.disabled ? { disabled: true } : {}),
                        ...(item.size ? { size: item.size } : {}),
                    },
                    children: [{ type: 'text', attrs: { content: item.label }, children: [] }],
                });
                buttonCount += 1;
            }
            else {
                // 禁用态按钮绝不写入回调注册表：仅赋不可触发占位前缀 ID，杜绝伪造回调绕过 disabled: true
                let btnId;
                if (item.disabled) {
                    btnId = `${DISABLED_BUTTON_ID_PREFIX}${randomBytes(6).toString('base64url')}`;
                }
                else {
                    // 先写入两阶段暂存区（pending），待平台确认发送后再 commit，防止失败淘汰既有卡片按钮
                    const rec = registry.stage({
                        chatKey: params.chatKey,
                        scope: params.scope,
                        peerId: params.peerId,
                        actionType: item.actionType,
                        label: item.label,
                        actionData: item.actionData,
                        ...(item.toast ? { toast: item.toast } : {}),
                        permission: item.permission,
                    });
                    registeredIds.push(rec.id);
                    btnId = rec.id;
                }
                btnEls.push({
                    type: 'button',
                    attrs: {
                        type: 'action',
                        id: btnId,
                        theme: item.theme,
                        ...(item.confirm ? { confirm: item.confirm } : {}),
                        ...(item.disabled ? { disabled: true } : {}),
                        ...(item.size ? { size: item.size } : {}),
                    },
                    children: [{ type: 'text', attrs: { content: item.label }, children: [] }],
                });
                buttonCount += 1;
            }
        }
        if (btnEls.length > 0) {
            buttonGroupElements.push({
                type: 'button-group',
                attrs: {},
                children: btnEls,
            });
        }
    }
    if (buttonCount === 0) {
        registry.abort(registeredIds);
        return null;
    }
    const children = [];
    const md = String(params.markdownText ?? '');
    if (md.trim()) {
        children.push(buildOfficialMarkdownElement(md));
    }
    children.push(...buttonGroupElements);
    return {
        element: {
            type: 'message',
            attrs: {},
            children,
        },
        registeredIds,
        buttonCount,
    };
}
//# sourceMappingURL=buttons.js.map