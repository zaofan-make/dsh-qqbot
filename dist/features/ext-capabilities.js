/**
 * ext-capabilities.ts — 给「用户扩展」用的统一能力包（2026-10-06）
 *
 * ── 为什么有这个东西 ───────────────────────────────────────────────
 * 插件有三套用户扩展：`commands/`（自定义斜杠命令）、`tools/`（自定义 QQ 工具）、
 * `botplay/`（卡片事件模块）。三套的能力面原本**严重不均**：
 *
 *   · botplay 卡片：`card()` / `emit` / `markdown` / `image` / `at` / `store` /
 *     `api()` / **`appId`+`appSecret`** / `appendWake` —— 精装版
 *   · 扩展工具  ：只有裸 `{cwd, manager, sender, replyTarget, exec, ctx, logger}`
 *                 —— 想发张卡得自己 `sender.sendMarkdown(target, text)`，
 *                    以至于主人不得不专门写一个 `send_md.mjs` 来干这一件事
 *   · 自定义命令：**最窄**，只有一个消息 ctx
 *
 * 本模块把「大家都该有」的那部分做成**一套**，三处注入同一个面：
 * 让**第三方作者**写扩展时不用再自己接生。
 *
 * ── 拿到什么（写扩展时直接 `env.xxx` / `caps.xxx`）───────────────────
 *   发送： text(s) / markdown(s) / markdownCard(s) / image(src) / voice(src) /
 *          video(src) / file(src) / media(kind, src) / at(openid)
 *   官方 API： appId / appSecret / api(path, {method, body})
 *              —— ★ 自带 token 与 2 小时缓存，**不依赖 groupAdmin 开关**
 *   持久化： store.load() / store.save(obj)   （落数据根，插件升级不丢）
 *   上下文： appendSilent(text) / appendWake(text)   ← 见下面「安全」
 *   身份：  user.{openid,name,isOwner} / owners / peer.{scope,peerId}
 *   杂项：  log(...)
 *
 * ── ★ 安全：appendSilent 必须过表面守卫 ─────────────────────────────
 * dsh 的 v4 会话格式要求 `system/message`（人设）是 surface 的**第一个节点**
 * （见 `session/surface-guard.ts` 的事故记录）。全新会话里人设还没落，
 * 此时静默 append 会**把整份会话日志写废**。
 * ⇒ 本模块的 `appendSilent` **一律先过 `canSilentlyAppend()`**，不安全就**拒绝执行**
 *   并返回 false（内容不丢：调用方可以改走 `appendWake`）。
 *   `appendWake` 走的是正常回合（dsh 会先补人设），所以**天然安全**。
 *
 * ── 设计取舍 ───────────────────────────────────────────────────
 * 不直接复用 `botplay-ext.ts` 的 `makeExtContext()`：那个 ctx 带 `card()` /
 * `clickCount` / `reloadSelf` 等**卡片专属**成员，给工具/命令用只会让作者困惑。
 * 这里只做「三套共有」的那一层，实现上仍是同一批底层原语（sender / session / token）。
 */
import { getPrevSegment, peekPendingSegment } from './segment-ledger.js';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { registerExtToolCard } from './ext-tool-cards.js';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { canSilentlyAppend } from '../session/surface-guard.js';
import { selfRestart } from '../commands/exit.js';
import { markTurnDispatched, healStuckTurn } from '../session/turn-activity.js';
import { resolveInterjectOwner } from '../session/interject-owner.js';
import { SettingsReader } from '../model/settings-reader.js';
import { nsPathsOf, DEFAULT_NS } from './ns-guard.js';
import { dshHomePath, resolveProfileName } from '../shared/utils.js';
import { getSessionPrompt, setSessionPrompt, listSessionPrompts } from './session-prompt-store.js';
import { buildGatewayEventScope, getActiveGatewayOwner, isGatewayOwnerActive, registerGatewayEventListener, } from './ext-gateway-events.js';
// ── 自带 token 管理（不依赖 groupAdmin 开关，第三方用户也能用）──────────────
//   key = appId；value = { token, expireAt }。token 官方有效期 ~7200s，这里按 60s 余量提前过期。
const tokenCache = new Map();
async function fetchAccessToken(appId, appSecret) {
    if (!appId || !appSecret)
        return '';
    const hit = tokenCache.get(appId);
    if (hit && Date.now() < hit.expireAt)
        return hit.token;
    const res = await fetch('https://bots.qq.com/app/getAppAccessToken', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appId, clientSecret: appSecret }),
    });
    const data = (await res.json());
    const token = String(data?.access_token ?? '');
    if (!token)
        throw new Error('拿 access_token 失败(检查 appId/appSecret)');
    const ttl = Number(data?.expires_in ?? 7200);
    tokenCache.set(appId, { token, expireAt: Date.now() + Math.max(60, ttl - 60) * 1000 });
    return token;
}
/** 「url 或本地路径」→ 媒体源对象（第三方作者常直接传字符串） */
function toMediaSource(src) {
    if (typeof src === 'string') {
        return /^https?:\/\//i.test(src) ? { url: src } : { localPath: src };
    }
    return src ?? {};
}
/**
 * 造一份扩展能力包。**永远不会抛**：拿不到的依赖 → 对应能力返回 false / 空值。
 *
 * @param deps - 见 {@link ExtCapsDeps}
 * @returns 能力包（见 {@link ExtCapabilities}）
 */
export function makeExtCaps(deps) {
    const logger = deps.logger;
    // ★★ 2026-11-14 修（审查发现）：selfName 必须**惰性求值**。
    //   能力包在"扩展进入之前"就构造好了，那时 deps.selfName 还是上一条消息的值/空值
    //   ⇒ 固化下来会让**所有扩展共用同一个 store 文件**（实测：两个入站扩展互相覆盖数据）。
    const selfNow = () => String(deps.selfName ?? 'ext');
    const kind = String(deps.kind ?? 'ext');
    const owners = Array.isArray(deps.owners) ? deps.owners.map(String) : [];
    const appId = String(deps.appId ?? '').trim();
    const appSecret = String(deps.appSecret ?? '');
    const actorOpenid = String(deps.actorOpenid ?? '');
    // 签发本能力包时捕获当前实例网关代次：热重建/卸载后自动撤销旧能力包的延迟 onGatewayEvent / silentTo 权限
    const issuedGwScope = buildGatewayEventScope({
        settingsNs: deps.settingsNs ?? deps.config?.settingsNs,
        appId,
        dataRoot: deps.dataRoot,
    });
    const issuedGatewayOwner = getActiveGatewayOwner(issuedGwScope);
    /**
     * 主人判定：**优先采用调用方按「当前发言人」算好的结果**（2026-12-06 CodeRabbit Major）。
     *
     * 为什么：`actorOpenid` 是 `record.senderId` —— 那是**建会话时**记的人，群会话复用时不更新。
     * 群友 B 触发扩展时，这里若自己拿 actorOpenid 比白名单，会得到"B 是主人"（因为 actorOpenid
     * 是主人 A 的）⇒ `user.isOwner` 和 `restart()` 都放行。
     * 调用方（channel-tools）已经按 `record.turnSenderId`（发起当前回合的用户）算好了权威结果，这里直接用；
     * 只有调用方**没传**时才回退到老的比对方式（单实例/无会话上下文的场景）。
     */
    const ownerFlag = () => {
        if (typeof deps.user?.isOwner === 'boolean')
            return deps.user.isOwner;
        if (typeof deps.isOwner === 'boolean')
            return deps.isOwner;
        return actorOpenid !== '' && owners.includes(actorOpenid);
    };
    const storeDir = deps.dataRoot ? join(deps.dataRoot, '.qqbot-extensions', kind, 'data') : '';
    /** store 文件路径 —— **惰性**：每次读写都按当前的 selfName 算（agent 可能还没进扩展） */
    const storePath = () => {
        const s = selfNow().replace(/\.(mjs?|cjs|js)$/i, '');
        return storeDir ? join(storeDir, `${s}.json`) : '';
    };
    const warn = (what, err) => {
        try {
            logger?.warn?.(`[ext-caps] ${selfNow()} ${what} 失败: ${err instanceof Error ? err.message : String(err)}`);
        }
        catch { /* 日志失败忽略 */ }
    };
    /**
     * 发送失败时把**真实原因**留一份给扩展自己看（2026-11-07 主人要求）。
     *
     * 背景：`send()` 失败只返回 false，真实错误只进 logger.warn ——
     *   宿主 diag 开关默认关的时候，扩展日志里就只剩一个 `false`，
     *   排查"文件为什么没发出去"完全没有线索（实测踩到）。
     * 这里额外往 `{dataRoot}/.qqbot/ext-deliver.log` 追加一行（**不改返回类型**，
     *   扩展仍按 boolean 判断；老扩展零影响）。
     * 文件按 2MB 轮转一份 .1，避免无限增长。
     */
    const noteDeliver = (what, ok, err) => {
        try {
            const root = String(deps.dataRoot ?? '');
            if (!root)
                return;
            const dir = join(root, '.qqbot');
            mkdirSync(dir, { recursive: true });
            const file = join(dir, 'ext-deliver.log');
            try {
                if (statSync(file).size > 2 * 1024 * 1024)
                    renameSync(file, `${file}.1`);
            }
            catch { /* 文件不存在/读不到都无所谓 */ }
            const msg = err === undefined ? '' : ` err=${err instanceof Error ? err.message : String(err)}`.slice(0, 400);
            appendFileSync(file, `[${new Date().toISOString()}] ${selfNow()} ${what} ok=${ok}${msg}
`, 'utf8');
        }
        catch { /* 观测失败绝不影响发送 */ }
    };
    /**
     * 找到**签发本能力包的实例**的 SessionManager（多实例下绝不借用别的实例）：
     *   · 显式有 settingsNs：**只认该命名空间**，未命中（实例已停用/卸载）直接返回 undefined，绝不回退；
     *   · 没有 settingsNs：再按 appId、再按 dataRoot（`resolve()` 归一化）匹配，且必须**唯一命中**，多于 1 个判歧义返回 undefined。
     */
    const resolveOwnManager = async () => {
        const reg = await import('./session-registry.js').catch(() => undefined);
        if (!reg)
            return undefined;
        const ns = String(deps.settingsNs ?? deps.config?.settingsNs ?? '').trim();
        if (ns) {
            return typeof reg.getManagerByNs === 'function' ? reg.getManagerByNs(ns) : undefined;
        }
        const normRoot = (r) => {
            const abs = resolvePath(r).replace(/[\\/]+$/, '');
            return process.platform === 'win32' ? abs.replace(/\\/g, '/').toLowerCase() : abs;
        };
        const all = typeof reg.managersOf === 'function' ? reg.managersOf() : [];
        if (appId) {
            const byApp = all.filter((m) => String(m.config?.appId ?? '') === appId);
            // 显式有 appId 时同样 fail-closed：未命中（该 appId 实例已停用）或多于 1 个（歧义）一律不回退到 dataRoot
            return byApp.length === 1 ? byApp[0] : undefined;
        }
        const wantRoot = deps.dataRoot ? normRoot(String(deps.dataRoot)) : '';
        if (wantRoot) {
            const byRoot = all.filter((m) => {
                const dr = m.dataRoot;
                return !!dr && normRoot(String(dr)) === wantRoot;
            });
            if (byRoot.length === 1)
                return byRoot[0];
        }
        return undefined;
    };
    const send = async (what, fn) => {
        // ★ 2026-11-14 修（审查发现）：成功路径**不要**落盘。
        //   noteDeliver 每次成功都 mkdirSync+statSync+appendFileSync，而发送是热路径 ——
        //   一个扩展连发 10 张图就是 10 次同步写盘，全在 await 之前串行。
        //   留痕的意义只在失败：成功时静默即可。
        try {
            await fn();
            return true;
        }
        catch (err) {
            warn(what, err);
            noteDeliver(what, false, err);
            return false;
        }
    };
    return {
        // 分段台账（2026-11-17）：上一段消息的快照，items 与 msg-history.HistoryRec 完全同款
        prevSegment: () => {
            try {
                const sc = String(deps.scope ?? '');
                const pid = String(deps.peerId ?? '');
                // ⑥ 留痕（CodeRabbit）：环境缺失和"还没快照"是两回事，别让扩展作者分不清
                if (!sc || !pid) {
                    noteDeliver('prevSegment', false, new Error(`缺少会话坐标 scope=${sc || '(空)'} peerId=${pid || '(空)'}`));
                    return undefined;
                }
                const snap = getPrevSegment(`${sc}:${pid}`);
                // 正常查不到快照（本会话还没唤醒过）属于预期情况，保持静默
                return snap;
            }
            catch (err) {
                noteDeliver('prevSegment', false, err);
                return undefined;
            }
        },
        // ★ 2026-11-30：**正在累积、还没唤醒**的那段。
        //   和 prevSegment 的差别只有一个但很关键：prevSegment 是"上一次唤醒定格的"，滞后一拍；
        //   这个才是"马上要唤醒的这段"—— 入站扩展判"这一回合给多大权限/该不该接话"要靠它。
        pendingSegment: () => {
            try {
                const sc = String(deps.scope ?? '');
                const pid = String(deps.peerId ?? '');
                if (!sc || !pid) {
                    noteDeliver('pendingSegment', false, new Error(`缺少会话坐标 scope=${sc || '(空)'} peerId=${pid || '(空)'}`));
                    return undefined;
                }
                // 还没消息 = 预期情况（本会话这一段刚被唤醒清空过），保持静默
                return peekPendingSegment(`${sc}:${pid}`);
            }
            catch (err) {
                noteDeliver('pendingSegment', false, err);
                return undefined;
            }
        },
        // 2026-10-25：把当前执行者 openid 也暴露出来（此前只在内部用于算 user.isOwner，
        // 扩展侧读 caps.actorOpenid 一直是 undefined，与 actorOpenid 这个已文档化的 deps 字段不对称）。
        actorOpenid: actorOpenid || undefined,
        appId,
        appSecret,
        // ★ 2026-10-16：把**数据根**也暴露出来。
        //   原因：`store` 是"每个扩展自己一份"（storeFile 按 selfName 分），
        //   而扩展之间要**共享一小份状态**时（例：`sticker_auto` 工具写开关、
        //   `outbound/sticker-semantic.mjs` 读同一个开关）需要一个**两边都算得出来的固定路径**。
        //   无 dataRoot 时是空串 —— 扩展自己判空降级，不要拿它拼相对路径写盘。
        dataRoot: String(deps.dataRoot ?? ''),
        // ── 群守则（2026-12-14）──────────────────────────────────────────
        //   实例级：settings.yaml 优先 → 内存 config（自有存储）兜底
        //   会话级：按 appId 分文件存储（多实例隔离）
        groupPrompt: (() => {
            const ns = String(deps.settingsNs ?? deps.config?.settingsNs ?? '').trim() || DEFAULT_NS;
            /** 自有存储路径：新布局 `qqbot-settings/<profile>/<ns>.json` + 老布局 `qqbot-settings/<ns>.json` */
            const ownPaths = () => nsPathsOf(dshHomePath(), ns, resolveProfileName());
            /**
             * 读一个自有设置 JSON，**三态**返回。
             *
             * ★ 2026-12-14 复审修（兔子 Major）：必须区分「不存在」与「读/解析失败」——
             *   前者可以空建，后者必须拒写（否则会把 appId/appSecret/owners 全抹掉）。
             */
            const readOwnObj = (p) => {
                try {
                    const parsed = JSON.parse(readFileSync(p, 'utf8'));
                    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                        return { status: 'error', err: new Error('自有设置文件根结构不是对象') };
                    }
                    return { status: 'ok', data: parsed };
                }
                catch (err) {
                    if (err?.code === 'ENOENT')
                        return { status: 'missing' };
                    return { status: 'error', err };
                }
            };
            return {
                // ★ 三层读取：settings.yaml 优先 → 自有存储（新布局 → 老布局）→ 内存 config
                read: () => {
                    try {
                        const gp = new SettingsReader().readGroupPrompt(ns, true);
                        if (gp)
                            return gp;
                    }
                    catch (err) {
                        noteDeliver('groupPrompt.read(settings.yaml)', false, err);
                    }
                    try {
                        const { file, legacyFile } = ownPaths();
                        let r = readOwnObj(file);
                        // ★ 同源补漏（Gemini 抓出）：新布局没有时也要回退老布局，否则老用户 read() 恒空
                        if (r.status === 'missing' && legacyFile && legacyFile !== file)
                            r = readOwnObj(legacyFile);
                        if (r.status === 'error')
                            noteDeliver('groupPrompt.read(own)', false, r.err);
                        else if (r.status === 'ok') {
                            const gp = String(r.data.groupPrompt ?? '').trim();
                            if (gp)
                                return gp;
                        }
                    }
                    catch (err) {
                        noteDeliver('groupPrompt.read(own)', false, err);
                    }
                    return String(deps.config?.groupPrompt ?? '').trim();
                },
                write: (text) => {
                    // ⚠️ 只写**插件自有存储**（绝不写 cordis.patch.yml —— 会触发热更新自反馈闭环）
                    let file = '';
                    let cur = {};
                    try {
                        const paths = ownPaths();
                        file = paths.file;
                        const { legacyFile } = paths;
                        // ★ 2026-12-14 复审修（兔子 Major）：**新布局不存在时要先读老布局**。
                        //   否则「只改群守则」会用仅含 groupPrompt 的新文件遮蔽老文件里的
                        //   appId / appSecret / owners 等全部设置（新文件优先，老文件就失效了）。
                        const primary = readOwnObj(file);
                        if (primary.status === 'ok') {
                            cur = primary.data;
                        }
                        else if (primary.status === 'error') {
                            noteDeliver('groupPrompt.write(read)', false, primary.err);
                            return false;
                        }
                        else if (legacyFile && legacyFile !== file) {
                            const lg = readOwnObj(legacyFile);
                            if (lg.status === 'ok')
                                cur = lg.data;
                            else if (lg.status === 'error') {
                                noteDeliver('groupPrompt.write(read-legacy)', false, lg.err);
                                return false;
                            }
                        }
                    }
                    catch (err) {
                        noteDeliver('groupPrompt.write(resolve)', false, err);
                        return false;
                    }
                    cur.groupPrompt = String(text ?? '');
                    let tmp = '';
                    let renamed = false;
                    try {
                        mkdirSync(dirname(file), { recursive: true });
                        tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
                        // 自有存储含 appSecret ⇒ 显式 0600（POSIX 生效，Windows 自动忽略，无副作用）
                        writeFileSync(tmp, JSON.stringify(cur, null, 2), { encoding: 'utf8', mode: 0o600 });
                        renameSync(tmp, file);
                        renamed = true;
                        // 尽力触发热更新（kernel 就是插件的 cordis Context；拿不到就算了，下次重启生效）
                        try {
                            const k = deps.kernel;
                            if (k && typeof k.emit === 'function')
                                k.emit('qqbot/settings-changed', ns);
                        }
                        catch { /* ignore */ }
                        return true;
                    }
                    catch (err) {
                        noteDeliver('groupPrompt.write', false, err);
                        return false;
                    }
                    finally {
                        if (tmp && !renamed) {
                            try {
                                unlinkSync(tmp);
                            }
                            catch { /* ignore */ }
                        }
                    }
                },
            };
        })(),
        sessionPrompt: (() => {
            const dataRoot = String(deps.dataRoot ?? '').trim();
            const appId = String(deps.appId ?? '').trim();
            // 拿不到 dataRoot 或 appId ⇒ 能力不可用（存储按 appId 分文件，缺一个都拼不出路径）
            if (!dataRoot || !appId)
                return undefined;
            const ns = String(deps.settingsNs ?? deps.config?.settingsNs ?? '').trim() || DEFAULT_NS;
            const inst = { appId, ns };
            // ★ 参数校验（兔子 Minor）：只认 group/c2c，且 peerId 非空 —— 防脏键落盘
            const keyOf = (scope, peerId) => {
                const sc = String(scope ?? '').trim();
                const pid = String(peerId ?? '').trim();
                if ((sc !== 'group' && sc !== 'c2c') || !pid)
                    return '';
                return `qqbot:${appId}:${sc}:${pid}`;
            };
            return {
                read: (scope, peerId) => {
                    const k = keyOf(scope, peerId);
                    if (!k)
                        return undefined;
                    return getSessionPrompt(dataRoot, inst, k);
                },
                write: (scope, peerId, opts) => {
                    const k = keyOf(scope, peerId);
                    if (!k) {
                        noteDeliver('sessionPrompt.write', false, new Error(`参数非法 scope=${scope} peerId=${peerId}`));
                        return false;
                    }
                    const ok = setSessionPrompt(dataRoot, inst, k, {
                        mode: opts?.mode === 'override' ? 'override' : 'append',
                        text: String(opts?.text ?? ''),
                        enabled: opts?.enabled !== false,
                    });
                    if (!ok)
                        noteDeliver('sessionPrompt.write', false, new Error('落盘失败（详见 session-prompt-store 日志）'));
                    return ok;
                },
                clear: (scope, peerId) => {
                    const k = keyOf(scope, peerId);
                    if (!k) {
                        noteDeliver('sessionPrompt.clear', false, new Error(`参数非法 scope=${scope} peerId=${peerId}`));
                        return false;
                    }
                    // ★ 复审修（Gemini Minor，修正本鲸先前写反的注释）：
                    //   `clearSessionPrompt` 在「原本就不存在」时返回 **false**（next.delete 为 false）——
                    //   所以改用 `setSessionPrompt(..., undefined)` 走「清空」语义：
                    //   它「本来就没有」时返回 true（无需落盘）、读/写失败才返回 false。
                    const ok = setSessionPrompt(dataRoot, inst, k, undefined);
                    if (!ok)
                        noteDeliver('sessionPrompt.clear', false, new Error('落盘失败'));
                    return ok;
                },
                list: () => listSessionPrompts(dataRoot, inst),
            };
        })(),
        // ── @人 ────────────────────────────────────────────────────────
        at: (id) => `<@${String(id ?? '')}>`,
        // ── 发送 ───────────────────────────────────────────────────────
        text: (s) => {
            const t = String(s ?? '');
            // ⚠️ 用 trim 判"空"，但发出去的仍是原文（不裁剪内容语义）
            if (!t.trim() || !deps.sender?.sendText)
                return Promise.resolve(false);
            return send('text', () => deps.sender.sendText(deps.replyTarget, t));
        },
        markdown: (s) => {
            const t = String(s ?? '');
            if (!t.trim() || !deps.sender?.sendMarkdown)
                return Promise.resolve(false);
            return send('markdown', () => deps.sender.sendMarkdown(deps.replyTarget, t));
        },
        markdownCard: (s, keyboard) => {
            const t = String(s ?? '');
            if (!t.trim())
                return Promise.resolve(false);
            if (deps.sender?.sendMarkdownWithKeyboard) {
                return send('markdownCard', () => deps.sender.sendMarkdownWithKeyboard(deps.replyTarget, t, keyboard));
            }
            if (deps.sender?.sendMarkdown)
                return send('markdownCard→markdown', () => deps.sender.sendMarkdown(deps.replyTarget, t));
            return Promise.resolve(false);
        },
        card: async (payload) => {
            const p = (payload && typeof payload === 'object' ? payload : {});
            const title = String(p.title ?? '').trim().slice(0, 50);
            const url = String(p.url ?? '').trim();
            if (!title || !url)
                return false;
            const description = (String(p.description ?? '').trim() || title).slice(0, 200);
            const pic_url = String(p.pic_url ?? '').trim();
            const body = { type: 'tuwen', content: { title, description, url, pic_url } };
            if (deps.sender?.sendTuwenCard) {
                const ok = await send('card', () => deps.sender.sendTuwenCard(deps.replyTarget, body));
                if (ok)
                    return true;
            }
            // 降级：markdown + 封面
            if (deps.sender?.sendMarkdown) {
                const md = `**${title}**\n\n${description}\n\n${pic_url ? `![](${pic_url})\n\n` : ''}${url}`;
                return send('card→markdown', () => deps.sender.sendMarkdown(deps.replyTarget, md));
            }
            return false;
        },
        media: (k, source) => {
            if (!deps.sender?.sendMedia) {
                // ★ 2026-11-14（CodeRabbit 指出的排查盲区）：这条**原来直接返回 false、而且不留任何记录**。
                //   实测：扩展报"发送失败"，而 ext-deliver.log 里一条都没有 —— 根本无从下手。
                //   现在把"没有通道"这个原因也记进去（`sender` 是空壳通常意味着 findSessionRec 没命中会话）。
                noteDeliver('media', false, new Error('没有发送通道：deps.sender.sendMedia 不可用（会话记录没找到？）'));
                return Promise.resolve(false);
            }
            return send(`media(${k})`, () => deps.sender.sendMedia(deps.replyTarget, k, toMediaSource(source)));
        },
        image: (source) => {
            if (!deps.sender?.sendMedia) {
                // ★ 2026-11-14（CodeRabbit 指出的排查盲区）：这条**原来直接返回 false、而且不留任何记录**。
                //   实测：扩展报"发送失败"，而 ext-deliver.log 里一条都没有 —— 根本无从下手。
                //   现在把"没有通道"这个原因也记进去（`sender` 是空壳通常意味着 findSessionRec 没命中会话）。
                noteDeliver('image', false, new Error('没有发送通道：deps.sender.sendMedia 不可用（会话记录没找到？）'));
                return Promise.resolve(false);
            }
            return send('image', () => deps.sender.sendMedia(deps.replyTarget, 'image', toMediaSource(source)));
        },
        voice: (source) => {
            if (!deps.sender?.sendMedia) {
                // ★ 2026-11-14（CodeRabbit 指出的排查盲区）：这条**原来直接返回 false、而且不留任何记录**。
                //   实测：扩展报"发送失败"，而 ext-deliver.log 里一条都没有 —— 根本无从下手。
                //   现在把"没有通道"这个原因也记进去（`sender` 是空壳通常意味着 findSessionRec 没命中会话）。
                noteDeliver('voice', false, new Error('没有发送通道：deps.sender.sendMedia 不可用（会话记录没找到？）'));
                return Promise.resolve(false);
            }
            return send('voice', () => deps.sender.sendMedia(deps.replyTarget, 'voice', toMediaSource(source)));
        },
        video: (source) => {
            if (!deps.sender?.sendMedia) {
                // ★ 2026-11-14（CodeRabbit 指出的排查盲区）：这条**原来直接返回 false、而且不留任何记录**。
                //   实测：扩展报"发送失败"，而 ext-deliver.log 里一条都没有 —— 根本无从下手。
                //   现在把"没有通道"这个原因也记进去（`sender` 是空壳通常意味着 findSessionRec 没命中会话）。
                noteDeliver('video', false, new Error('没有发送通道：deps.sender.sendMedia 不可用（会话记录没找到？）'));
                return Promise.resolve(false);
            }
            return send('video', () => deps.sender.sendMedia(deps.replyTarget, 'video', toMediaSource(source)));
        },
        file: (source) => {
            if (!deps.sender?.sendMedia) {
                // ★ 2026-11-14（CodeRabbit 指出的排查盲区）：这条**原来直接返回 false、而且不留任何记录**。
                //   实测：扩展报"发送失败"，而 ext-deliver.log 里一条都没有 —— 根本无从下手。
                //   现在把"没有通道"这个原因也记进去（`sender` 是空壳通常意味着 findSessionRec 没命中会话）。
                noteDeliver('file', false, new Error('没有发送通道：deps.sender.sendMedia 不可用（会话记录没找到？）'));
                return Promise.resolve(false);
            }
            return send('file', () => deps.sender.sendMedia(deps.replyTarget, 'file', toMediaSource(source)));
        },
        // ── 官方 API（自带 token；注入了 apiCall 就优先用注入的）──────────
        api: async (path, opts) => {
            const method = (opts?.method ?? 'GET');
            const p = String(path ?? '');
            if (!p)
                return { ok: false, err: { code: 'BAD_PATH', human: 'path 不能为空' } };
            if (typeof deps.apiCall === 'function') {
                try {
                    return await deps.apiCall(method, p, opts?.body);
                }
                catch (err) {
                    warn('api(injected)', err);
                }
            }
            try {
                const token = await fetchAccessToken(appId, appSecret);
                if (!token)
                    return { ok: false, err: { code: 'NO_CREDENTIALS', human: '未配置 appId/appSecret' } };
                const res = await fetch(`https://api.bot.qq.com${p.startsWith('/') ? p : `/${p}`}`, {
                    method,
                    headers: { authorization: `QQBot ${token}`, 'content-type': 'application/json' },
                    ...(opts?.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
                });
                const text = await res.text();
                let data = text;
                try {
                    data = JSON.parse(text);
                }
                catch { /* 非 JSON 原样返回 */ }
                if (!res.ok)
                    return { ok: false, err: { code: String(res.status), human: `HTTP ${res.status}: ${text.slice(0, 200)}` } };
                return { ok: true, data };
            }
            catch (err) {
                return { ok: false, err: { code: 'THROW', human: err instanceof Error ? err.message : String(err) } };
            }
        },
        /**
         * 踢人（2026-11-17）：官方「批量移除群成员」已正式开放，扩展直接调。
         *
         * 只认 openid；不用扫码；错误码翻成人话。
         * 内部复用 `deps.groupAdmin.removeMembers`（有就用），没有再自己打 API。
         */
        kick: async (opts) => {
            const ids = (Array.isArray(opts?.openids) ? opts.openids : [])
                .map((x) => String(x ?? '').trim())
                .filter(Boolean);
            if (!ids.length)
                return { ok: false, msg: 'openids 为空' };
            if (ids.length > 20)
                return { ok: false, msg: `一次最多 20 个 openid，你给了 ${ids.length} 个` };
            // ★ 2026-11-17 CodeRabbit：只有**群会话**才拿 peerId 当默认 gid。
            //   私聊里 deps.peerId 是那个**用户**的 openid，当群 ID 用会往 `users/{openid}` 发群请求，
            //   非空检查拦不住 ⇒ 必须显式传 gid。
            const scopeOfCaps = String(deps.scope ?? '').trim();
            const gid = String(opts?.gid ?? '').trim()
                || (scopeOfCaps === 'group' ? String(deps.peerId ?? '').trim() : '');
            if (!gid) {
                return {
                    ok: false,
                    msg: scopeOfCaps === 'group'
                        ? '拿不到群 openid（当前群会话没带 peerId？）'
                        : 'kick 只能在群里用，或者显式传 gid（当前不在群会话里）',
                };
            }
            // 优先用插件已经建好的 GroupAdminClient（它有 token 缓存 + 错误码表）
            const ga = deps.groupAdmin;
            if (ga && typeof ga.removeMembers === 'function') {
                try {
                    const r = (await ga.removeMembers(gid, ids, opts?.blacklist === true));
                    if (r?.ok === true)
                        return { ok: true, msg: `已提交移出 ${ids.length} 人` };
                    const code = String(r?.err?.code ?? '');
                    const human = String(r?.err?.human ?? '') || code || '平台无返回';
                    return { ok: false, msg: `${human}${code ? ` [code=${code}]` : ''}` };
                }
                catch (err) {
                    warn('kick(groupAdmin)', err);
                }
            }
            // 兜底：自己的 token 直接打
            try {
                const token = await fetchAccessToken(appId, appSecret);
                if (!token) {
                    noteDeliver('kick', false, new Error('未配置 appId/appSecret'));
                    return { ok: false, msg: '未配置 appId/appSecret' };
                }
                const res = await fetch(`https://api.bot.qq.com/v2/groups/${encodeURIComponent(gid)}/batch_remove_members`, {
                    method: 'POST',
                    headers: { authorization: `QQBot ${token}`, 'content-type': 'application/json' },
                    body: JSON.stringify({
                        member_openids: ids,
                        ...(opts?.blacklist === true ? { add_to_member_blacklist: true } : {}),
                    }),
                });
                const text = await res.text();
                if (!res.ok) {
                    let human = `HTTP ${res.status}: ${text.slice(0, 200)}`;
                    try {
                        const j = JSON.parse(text);
                        const hint = j.code === 40103011
                            ? '机器人关闭了「移除群成员」权限 → 去 QQ 开放平台 WEB 管理端打开'
                            : j.code === 40103012
                                ? '群主关闭了操作权限 → 让群主在群设置里给机器人打开「移除群成员」'
                                : '';
                        human = [hint, j.message].filter(Boolean).join(' / ') || human;
                    }
                    catch { /* 非 JSON */ }
                    return { ok: false, msg: human };
                }
                return { ok: true, msg: `已提交移出 ${ids.length} 人` };
            }
            catch (err) {
                return { ok: false, msg: err instanceof Error ? err.message : String(err) };
            }
        },
        // ── 持久化（落数据根，插件升级/重装不丢）─────────────────────────
        store: {
            // ★ 2026-11-14（CodeRabbit）：load/save 是动态求值，path 却被构造时固化 —— 改成 getter
            get path() { return storePath(); },
            load() {
                if (!storePath())
                    return undefined;
                try {
                    if (!existsSync(storePath()))
                        return undefined;
                    return JSON.parse(readFileSync(storePath(), 'utf8'));
                }
                catch (err) {
                    warn('store.load', err);
                    return undefined;
                }
            },
            save(value) {
                if (!storePath())
                    return false;
                try {
                    mkdirSync(dirname(storePath()), { recursive: true });
                    writeFileSync(storePath(), JSON.stringify(value ?? null, null, 2), 'utf8');
                    return true;
                }
                catch (err) {
                    warn('store.save', err);
                    return false;
                }
            },
        },
        // ── 回调按钮卡片登记（2026-10-08 新增）──────────────────────────
        //   工具发卡时调一下，把 cardId / buttonIds 登记进
        //   `{dataRoot}/.qqbot/ext-tool-cards.json` —— 点击事件到达时插件靠它认领
        //   （分发链见 features/ext-tool-interaction.ts）。
        //   ⚠️ 纯旁路：登记失败**不影响发卡**（卡照发，只是按钮点了落回原兜底、最终只 ack）。
        registerInteractionCard: (input) => {
            try {
                if (!deps.dataRoot)
                    return false;
                const cardId = String(input?.cardId ?? '').trim();
                const buttonIds = (Array.isArray(input?.buttonIds) ? input.buttonIds : [])
                    .map((x) => String(x ?? '').trim())
                    .filter(Boolean);
                if (!cardId || buttonIds.length === 0)
                    return false;
                const expireAt = Number(input?.expireAt);
                const ttlMs = Number.isFinite(expireAt) && expireAt > Date.now() ? expireAt - Date.now() : undefined;
                return registerExtToolCard(deps.dataRoot, {
                    toolName: selfNow(),
                    cardId,
                    buttonIds,
                    scope: String(deps.scope ?? ''),
                    targetId: String(deps.peerId ?? ''),
                    ...(ttlMs === undefined ? {} : { ttlMs }),
                });
            }
            catch (err) {
                warn('registerInteractionCard', err);
                return false;
            }
        },
        // ── 上下文（★ appendSilent 必须过表面守卫）───────────────────────
        appendSilent: async (text) => {
            const t = String(text ?? '').trim();
            if (!t)
                return false;
            const session = deps.agent?.session;
            if (!session || typeof session.append !== 'function')
                return false;
            if (!canSilentlyAppend(session)) {
                try {
                    logger?.debug?.('[ext-caps] appendSilent 被拒：该会话人设尚未落盘(surface 首节点不是 system/message)，硬写会报废会话日志');
                }
                catch { /* ignore */ }
                return false;
            }
            try {
                session.append('user/message', createUserMessage({ content: [{ type: 'text', text: t }], source: { kind: 'user' } }), { surfaceOp: 'append' });
                return true;
            }
            catch (err) {
                warn('appendSilent', err);
                return false;
            }
        },
        appendWake: async (text) => {
            const t = String(text ?? '').trim();
            if (!t)
                return false;
            const agent = deps.agent;
            // 走正常回合：dsh 会先补人设 → 天然安全，不需要表面守卫
            if (agent && typeof agent.followup === 'function') {
                try {
                    let rec;
                    const sc = String(deps.scope ?? '').trim();
                    const pid = String(deps.peerId ?? '').trim();
                    if (sc && pid) {
                        try {
                            const reg = await import('./session-registry.js');
                            // ★ 2026-12-06（CodeRabbit PR #127 Major）：多实例下禁止用 findManagerByPeer（会命中别的实例）——
                            //   仅从属于本能力包实例的 manager（优先按 appId / dataRoot 精确归属，其次按 agent 引用相等）里取记录。
                            const normRoot = (r) => {
                                const trimmed = r.replace(/[\\/]+$/, '');
                                return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
                            };
                            const wantRoot = deps.dataRoot ? normRoot(String(deps.dataRoot)) : '';
                            const allMgrs = typeof reg.managersOf === 'function' ? reg.managersOf() : [];
                            let ownMgr;
                            for (const m of allMgrs) {
                                const mAny = m;
                                if (appId && String(mAny.config?.appId ?? '') === appId) {
                                    ownMgr = mAny;
                                    break;
                                }
                                if (!appId && wantRoot && mAny.dataRoot && normRoot(String(mAny.dataRoot)) === wantRoot) {
                                    ownMgr = mAny;
                                    break;
                                }
                            }
                            if (ownMgr?.findByPeer) {
                                rec = ownMgr.findByPeer(sc, pid);
                            }
                            else {
                                // 无法按 appId/dataRoot 锁定实例时，仅认领 agent 引用完全相同的记录，绝不借用别的实例
                                for (const m of allMgrs) {
                                    const cand = m.findByPeer(sc, pid);
                                    if (cand && cand.agent === agent) {
                                        rec = cand;
                                        break;
                                    }
                                }
                            }
                        }
                        catch (regErr) {
                            // 区分「会话表查询异常」与「最终投递失败」：下面仍会降级尝试投递，别误报最终投递失败
                            noteDeliver('appendWake:lookup', false, regErr);
                        }
                    }
                    // ★ 2026-12-06（CodeRabbit 第九轮 Minor）：确保唤醒目标与状态写入指向同一个活 agent ——
                    //   若 await 动态导入期间发生了 fork 换代，优先投递给当前最新的 rec.agent；
                    //   若新 rec.agent 不可用则拒绝并留痕，绝不对旧 agent 投递却把新 rec 标成忙碌。
                    const recAgent = rec?.agent;
                    let targetAgent = agent;
                    if (rec && recAgent && recAgent !== agent) {
                        if (typeof recAgent.followup !== 'function') {
                            noteDeliver('appendWake', false, new Error('会话已换代且新 agent 无 followup，已跳过投递'));
                            return false;
                        }
                        targetAgent = recAgent;
                    }
                    const matchedRec = rec && (!rec.agent || rec.agent === targetAgent) ? rec : undefined;
                    const hostBusy = matchedRec?.turnDispatched === true;
                    if (matchedRec && !hostBusy)
                        matchedRec.turnSenderId = undefined;
                    targetAgent.followup(createUserMessage({ content: [{ type: 'text', text: t }], source: { kind: 'user' } }));
                    if (matchedRec)
                        markTurnDispatched(matchedRec, Date.now(), { refresh: !hostBusy });
                    return true;
                }
                catch (err) {
                    warn('appendWake', err);
                    noteDeliver('appendWake', false, err);
                    return false;
                }
            }
            // 没有 followup 能力 ⇒ 退回静默 append（仍受守卫保护）
            return false;
        },
        /**
         * ★ 2026-12-18：当前会话即时插话（steer → 忙时 inject → followup），支持可选 `{ asOwner, ownerOpenid }`。
         */
        appendInterject: async (text, opts) => {
            const t = String(text ?? '').trim();
            if (!t) {
                noteDeliver('appendInterject', false, new Error('text 为空'));
                return false;
            }
            if (issuedGatewayOwner !== undefined && !isGatewayOwnerActive(issuedGwScope, issuedGatewayOwner)) {
                noteDeliver('appendInterject', false, new Error('网关已热重建或卸载，旧能力包已失效'));
                return false;
            }
            const baseAgent = deps.agent;
            if (!baseAgent) {
                noteDeliver('appendInterject', false, new Error('当前无会话 agent'));
                return false;
            }
            try {
                let rec;
                let ownMgr;
                const sc = String(deps.scope ?? '').trim();
                const pid = String(deps.peerId ?? '').trim();
                if ((sc === 'group' || sc === 'c2c') && pid) {
                    ownMgr = (await resolveOwnManager());
                    if (issuedGatewayOwner !== undefined && !isGatewayOwnerActive(issuedGwScope, issuedGatewayOwner)) {
                        noteDeliver('appendInterject', false, new Error('网关已热重建或卸载，旧能力包已失效'));
                        return false;
                    }
                    if (ownMgr?.findByPeer) {
                        rec = ownMgr.findByPeer(sc, pid);
                    }
                }
                const liveOwners = typeof ownMgr?.getOwners === 'function' ? ownMgr.getOwners() : deps.owners;
                const ownerRes = resolveInterjectOwner(liveOwners, opts);
                if (!ownerRes.ok) {
                    noteDeliver('appendInterject', false, new Error(ownerRes.reason));
                    return false;
                }
                const ownerId = ownerRes.ownerId;
                let targetAgent = baseAgent;
                if (rec?.agent && rec.agent !== baseAgent) {
                    targetAgent = rec.agent;
                }
                const matchedRec = rec && (!rec.agent || rec.agent === targetAgent) ? rec : undefined;
                if (matchedRec)
                    healStuckTurn(matchedRec);
                const hostBusy = matchedRec?.turnDispatched === true || matchedRec?.turnActive === true;
                const msg = createUserMessage({ content: [{ type: 'text', text: t }], source: { kind: 'user' } });
                if (typeof targetAgent.steer === 'function') {
                    if (matchedRec && !hostBusy) {
                        matchedRec.turnSenderId = ownerId;
                        matchedRec.panelTurnAuthorized = false;
                        try {
                            ownMgr?.clearWebDirectTurn?.(matchedRec.sessionId);
                        }
                        catch { /* ignore */ }
                        matchedRec.turnOrigin = 'qq';
                        matchedRec.interjectLifted = false;
                        matchedRec.turnStartAt = Date.now();
                    }
                    else if (matchedRec && ownerId) {
                        matchedRec.turnSenderId = ownerId;
                    }
                    targetAgent.steer(msg);
                    if (matchedRec)
                        markTurnDispatched(matchedRec, Date.now(), { refresh: !hostBusy });
                    return true;
                }
                if (hostBusy && typeof targetAgent.inject === 'function') {
                    if (matchedRec && ownerId)
                        matchedRec.turnSenderId = ownerId;
                    targetAgent.inject(msg);
                    return true;
                }
                if (typeof targetAgent.followup === 'function') {
                    if (matchedRec && !hostBusy) {
                        matchedRec.turnSenderId = ownerId;
                        matchedRec.panelTurnAuthorized = false;
                        try {
                            ownMgr?.clearWebDirectTurn?.(matchedRec.sessionId);
                        }
                        catch { /* ignore */ }
                        matchedRec.turnOrigin = 'qq';
                        matchedRec.interjectLifted = false;
                        matchedRec.turnStartAt = Date.now();
                    }
                    targetAgent.followup(msg);
                    if (matchedRec)
                        markTurnDispatched(matchedRec, Date.now(), { refresh: !hostBusy });
                    return true;
                }
                noteDeliver('appendInterject', false, new Error('agent 不支持 steer / inject / followup'));
                return false;
            }
            catch (err) {
                warn('appendInterject', err);
                noteDeliver('appendInterject', false, err);
                return false;
            }
        },
        /**
         * ★ 2026-11-05（主人定）：把**当前回合**标记为 QQ 回合。
         *
         * 为什么需要：扩展作者可能不用 `caps.wakeTo()`，而是**直接调宿主底层 API**注入消息
         * （`agent.send` / `agent.inject` / `session.append`）—— 那条路径插件感知不到，
         * 于是这一回合被判成「web 回合」，`webTurnSilent` 一开就把回复也静默了。
         * 在注入**之前**调一次本方法，这一回合的正文就照常出站（`turn/end` 自动清）。
         */
        markQqTurn: async (opts) => {
            try {
                const sc = String(deps.scope ?? '').trim();
                const pid = String(deps.peerId ?? '').trim();
                if (!sc || !pid) {
                    warn('markQqTurn', new Error('缺少 scope/peerId'));
                    return false;
                }
                const reg = await import('./session-registry.js').catch(() => undefined);
                if (!reg)
                    return false;
                const m = reg.findManagerByPeer(sc, pid);
                const rec = m?.findByPeer(sc, pid);
                if (!rec) {
                    warn('markQqTurn', new Error('该会话没有活跃记录'));
                    return false;
                }
                rec.turnOrigin = 'qq';
                rec.interjectLifted = false;
                try {
                    logger?.debug?.('[ext-caps] markQqTurn: 本回合标记为 QQ 来源' + (opts?.reason ? ' (' + opts.reason + ')' : ''));
                }
                catch { /* ignore */ }
                return true;
            }
            catch (err) {
                warn('markQqTurn', err);
                return false;
            }
        },
        setBusySendMode: async (mode, opts) => {
            try {
                if (mode !== null && mode !== 'queue' && mode !== 'interject') {
                    noteDeliver('setBusySendMode', false, new Error(`mode 非法: ${String(mode)}（只认 'queue' / 'interject' / null）`));
                    return false;
                }
                const sc = String(opts?.scope ?? deps.scope ?? '').trim();
                const pid = String(opts?.peerId ?? deps.peerId ?? '').trim();
                if ((sc !== 'group' && sc !== 'c2c') || !pid) {
                    noteDeliver('setBusySendMode', false, new Error(`缺少或非法会话坐标 scope=${sc || '(空)'} peerId=${pid || '(空)'}`));
                    return false;
                }
                const m = await resolveOwnManager();
                if (!m || typeof m.setBusySendModeOverride !== 'function') {
                    noteDeliver('setBusySendMode', false, new Error('找不到本实例的会话管理器'));
                    return false;
                }
                const ok = m.setBusySendModeOverride(sc, pid, mode, { ttlMs: opts?.ttlMs, untilTurnEnd: opts?.untilTurnEnd, by: selfNow() });
                if (!ok)
                    noteDeliver('setBusySendMode', false, new Error('参数被拒绝'));
                else {
                    try {
                        logger?.info?.(`[ext-caps] ${selfNow()} setBusySendMode ${sc}:${pid} → ${mode ?? '(清除覆盖)'}`);
                    }
                    catch { /* ignore */ }
                }
                return ok;
            }
            catch (err) {
                warn('setBusySendMode', err);
                noteDeliver('setBusySendMode', false, err);
                return false;
            }
        },
        getBusySendMode: async (opts) => {
            try {
                const sc = String(opts?.scope ?? deps.scope ?? '').trim();
                const pid = String(opts?.peerId ?? deps.peerId ?? '').trim();
                if ((sc !== 'group' && sc !== 'c2c') || !pid) {
                    noteDeliver('getBusySendMode', false, new Error(`缺少或非法会话坐标 scope=${sc || '(空)'} peerId=${pid || '(空)'}`));
                    return undefined;
                }
                const m = await resolveOwnManager();
                if (!m || typeof m.effectiveBusySendMode !== 'function') {
                    noteDeliver('getBusySendMode', false, new Error('找不到本实例的会话管理器（可能已停用/卸载）'));
                    return undefined;
                }
                const r = m.effectiveBusySendMode(sc, pid);
                return {
                    mode: r.mode,
                    source: r.source,
                    expiresAt: r.override?.expiresAt,
                    untilTurnEnd: r.override?.untilTurnEnd,
                    by: r.override?.by,
                };
            }
            catch (err) {
                warn('getBusySendMode', err);
                noteDeliver('getBusySendMode', false, err);
                return undefined;
            }
        },
        /**
         * ★ 按会话标识唤醒：钩子没有"当前消息"，必须显式点名目标。
         *   真正把 `peerId → agent` 解析出来的是宿主注入的 `deps.wakeTo`（见 gateway/bootstrap.ts）；
         *   这里只做参数清洗 + 兜底，永远不抛错。
         */
        wakeTo: async (scope, peerId, text) => {
            const t = String(text ?? '').trim();
            const sc = String(scope ?? '').trim();
            const pid = String(peerId ?? '').trim();
            if (!t || !sc || !pid)
                return false;
            // ① 宿主显式注入的优先（目前只有 hooks / commands 两处注入）
            const fn = deps.wakeTo;
            if (typeof fn === 'function') {
                try {
                    if ((await fn(sc, pid, t)) === true)
                        return true;
                }
                catch (err) {
                    warn('wakeTo(deps)', err);
                }
            }
            // ② 兜底：自己按 peer 找 manager 再注入 —— 与 session_wake 工具同一条路。
            //    ⚠️ 2026-10-25 事故：caps 有六个构造方（tools/commands/hooks/botplay/inbound/outbound），
            //    逐个注入 deps.wakeTo 必然漏（实测 tools 与 commands 都漏了），于是扩展拿到一个
            //    "是函数、但恒返回 false"的 wakeTo，回执还误导成"没找到会话"。
            //    session-registry 是进程内 SessionManager 的唯一真源（settings-host 也用它），
            //    问它最可靠：findManagerByPeer(scope, peerId) → manager.injectToPeer(...)（内部 agent.followup）。
            try {
                const reg = await import('./session-registry.js');
                let m = reg.findManagerByPeer(sc, pid);
                if (!m) {
                    // ★ 2026-10-25（主人实测）：不只是宿主重启，**空闲一段时间没动静后会话也会被回收**，
                    //   活跃表里就没有这条了 → 召回永远失败。所以这里要能自己按 peer 重建会话再注入。
                    //   用 getOrCreateByPeerWeb：它内部 manager.getOrCreate(..., {scope,targetId})，
                    //   语义是"不开回合、只保证 session log 存在"，正是这种场景要的。
                    //   ⚠️ 只在**唯一实例**时自动重建：openid 按 bot 应用隔离，多实例下乱建会落到错号上，
                    //      那种情况宁可返回 false 让调用方（伴随扩展）走兜底文案。
                    const nss = (reg.listManagerNs?.() ?? []);
                    if (nss.length !== 1)
                        return false;
                    const onlyNs = nss[0];
                    if (!onlyNs)
                        return false;
                    try {
                        await reg.getOrCreateByPeerWeb(onlyNs, sc, pid, pid);
                    }
                    catch (err) {
                        warn('wakeTo(create)', err);
                    }
                    m = reg.findManagerByPeer(sc, pid);
                }
                if (!m)
                    return false;
                return (await m.injectToPeer(sc, pid, t, 'user')) === true;
            }
            catch (err) {
                warn('wakeTo(registry)', err);
                return false;
            }
        },
        /**
         * ★ 2026-12-18：点名向指定会话即时插话（严格绑定本实例，绝不跨实例；支持可选 `{ asOwner, ownerOpenid }`）。
         */
        interjectTo: async (scope, peerId, text, opts) => {
            try {
                const t = String(text ?? '').trim();
                const sc = scope === 'group' || scope === 'c2c' ? scope : '';
                const pid = String(peerId ?? '').trim();
                if (!t || !sc || !pid) {
                    noteDeliver('interjectTo', false, new Error(`参数非法 scope=${String(scope)} peerId=${pid || '(空)'} textLen=${t.length}`));
                    return false;
                }
                if (issuedGatewayOwner !== undefined && !isGatewayOwnerActive(issuedGwScope, issuedGatewayOwner)) {
                    noteDeliver('interjectTo', false, new Error('网关已热重建或卸载，旧能力包已失效'));
                    return false;
                }
                const m = (await resolveOwnManager());
                if (issuedGatewayOwner !== undefined && !isGatewayOwnerActive(issuedGwScope, issuedGatewayOwner)) {
                    noteDeliver('interjectTo', false, new Error('网关已热重建或卸载，旧能力包已失效'));
                    return false;
                }
                if (!m) {
                    noteDeliver('interjectTo', false, new Error('找不到本实例的会话管理器（可能已停用/卸载）'));
                    return false;
                }
                const liveOwners = typeof m.getOwners === 'function' ? m.getOwners() : deps.owners;
                const ownerRes = resolveInterjectOwner(liveOwners, opts);
                if (!ownerRes.ok) {
                    noteDeliver('interjectTo', false, new Error(ownerRes.reason));
                    return false;
                }
                if (opts?.asOwner === true && typeof m.interjectToPeer !== 'function') {
                    noteDeliver('interjectTo', false, new Error('会话管理器不支持 interjectToPeer，无法以主人身份插话'));
                    return false;
                }
                if (typeof m.findByPeer === 'function' && !m.findByPeer(sc, pid) && typeof m.getOrCreate === 'function') {
                    try {
                        await m.getOrCreate(sc, pid, pid, { scope: sc, targetId: pid });
                    }
                    catch (err) {
                        warn('interjectTo(create)', err);
                        noteDeliver('interjectTo', false, err);
                        return false;
                    }
                }
                const ok = typeof m.interjectToPeer === 'function'
                    ? (await m.interjectToPeer(sc, pid, t, 'user', opts)) === true
                    : typeof m.injectToPeer === 'function'
                        ? (await m.injectToPeer(sc, pid, t, 'user')) === true
                        : false;
                if (!ok)
                    noteDeliver('interjectTo', false, new Error(`投递失败 ${sc}:${pid}`));
                return ok;
            }
            catch (err) {
                warn('interjectTo', err);
                noteDeliver('interjectTo', false, err);
                return false;
            }
        },
        silentTo: async (scope, peerId, text) => {
            let t = '';
            let sc = '';
            let pid = '';
            try {
                t = String(text ?? '').trim();
                sc = scope === 'group' || scope === 'c2c' ? scope : '';
                pid = String(peerId ?? '').trim();
            }
            catch (err) {
                warn('silentTo(args)', err);
                noteDeliver('silentTo', false, err);
                return false;
            }
            if (!t || !sc || !pid) {
                let scopeDesc = '';
                try {
                    scopeDesc = String(scope ?? '');
                }
                catch {
                    scopeDesc = '(不可序列化)';
                }
                noteDeliver('silentTo', false, new Error(`参数非法 scope=${scopeDesc} peerId=${pid || '(空)'}`));
                return false;
            }
            // ① 宿主显式注入的优先（天然绑定当前实例 manager，绝不跨实例串台）
            const fn = deps.silentTo;
            if (typeof fn === 'function') {
                try {
                    const ok = (await fn(sc, pid, t)) === true;
                    if (!ok)
                        noteDeliver('silentTo', false, new Error(`目标会话不存在或静默注入未成功 (${sc}:${pid})`));
                    return ok;
                }
                catch (err) {
                    warn('silentTo(deps)', err);
                    noteDeliver('silentTo', false, err);
                    return false;
                }
            }
            // ② 兜底：经 session-registry 反查已活跃的会话记录，走 safeAppendUserMessage（回合安全、不唤醒）
            //    多实例隔离（§26.3/§26.4）：指定了 explicitNs 时严格只匹配该 settingsNs（不跨 ns 按 appId 借用其它实例）；
            //    无 explicitNs 时按 appId 匹配；仅剩 dataRoot 且命中多个实例时 fail-closed。
            //    跨代防护：签发本能力包的网关代次若已卸载/热重建，拒绝向后继实例写入。
            if (issuedGatewayOwner !== undefined && !isGatewayOwnerActive(issuedGwScope, issuedGatewayOwner)) {
                noteDeliver('silentTo', false, new Error('签发本能力包的网关代次已卸载，拒绝跨代静默写入'));
                return false;
            }
            try {
                // 先完成动态导入再查会话记录：确保「查到会话 → 调用 safeAppendUserMessage」之间零 await，防止 /new 换代误写旧会话
                const [reg, hub] = await Promise.all([
                    import('./session-registry.js'),
                    import('./group-hub.js'),
                ]);
                if (issuedGatewayOwner !== undefined && !isGatewayOwnerActive(issuedGwScope, issuedGatewayOwner)) {
                    noteDeliver('silentTo', false, new Error('签发本能力包的网关代次已卸载，拒绝跨代静默写入'));
                    return false;
                }
                let rec;
                const explicitNs = String(deps.settingsNs ?? deps.config?.settingsNs ?? '').trim();
                const rawRoot = String(deps.dataRoot ?? '').trim();
                const wantRoot = rawRoot
                    ? (process.platform === 'win32'
                        ? rawRoot.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
                        : rawRoot.replace(/\/+$/, ''))
                    : '';
                const hasIdentity = Boolean(explicitNs || appId || wantRoot);
                if (hasIdentity) {
                    if (explicitNs && typeof reg.findRecordByPeerWeb === 'function') {
                        rec = reg.findRecordByPeerWeb(explicitNs, sc, pid);
                    }
                    if (!rec) {
                        const allMgrs = typeof reg.managersOf === 'function' ? reg.managersOf() : [];
                        let ownMgr;
                        if (explicitNs) {
                            ownMgr = allMgrs.find((m) => String(m.settingsNs ?? '') === explicitNs);
                        }
                        else if (appId) {
                            ownMgr = allMgrs.find((m) => String(m.config?.appId ?? '') === appId);
                        }
                        else if (wantRoot) {
                            const byRoot = allMgrs.filter((m) => {
                                const mAny = m;
                                if (!mAny.dataRoot)
                                    return false;
                                const mr = String(mAny.dataRoot).trim();
                                const normMr = process.platform === 'win32'
                                    ? mr.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
                                    : mr.replace(/\/+$/, '');
                                return normMr === wantRoot;
                            });
                            if (byRoot.length === 1)
                                ownMgr = byRoot[0];
                        }
                        rec = ownMgr?.findByPeer(sc, pid);
                    }
                }
                else {
                    rec = reg.findManagerByPeer(sc, pid)?.findByPeer(sc, pid);
                }
                if (!rec?.agent) {
                    noteDeliver('silentTo', false, new Error(`未找到活跃会话 (${sc}:${pid})`));
                    return false;
                }
                const res = await hub.safeAppendUserMessage(rec.agent, t, logger ?? { info() { }, warn() { }, error() { }, debug() { } });
                const ok = res === 'ok';
                if (!ok)
                    noteDeliver('silentTo', false, new Error(`safeAppendUserMessage=${res} (${sc}:${pid})`));
                return ok;
            }
            catch (err) {
                warn('silentTo(registry)', err);
                noteDeliver('silentTo', false, err);
                return false;
            }
        },
        onGatewayEvent: (types, handler) => {
            if (typeof handler !== 'function') {
                noteDeliver('onGatewayEvent', false, new Error('handler 必须是函数'));
                return () => { };
            }
            const list = Array.isArray(types) ? types : [types];
            if (!list.some((x) => typeof x === 'string' && x.trim().length > 0)) {
                noteDeliver('onGatewayEvent', false, new Error('types 不能为空'));
                return () => { };
            }
            // 两个注册出口共用包装器：回调同步抛错或异步 reject 均写入 ext-deliver.log，同时保留总线异常隔离
            const wrappedHandler = (eventType, data) => {
                try {
                    const ret = handler(eventType, data);
                    if (ret && typeof ret.then === 'function') {
                        return Promise.resolve(ret).catch((err) => {
                            noteDeliver(`onGatewayEvent:${eventType}`, false, err);
                            throw err;
                        });
                    }
                    return ret;
                }
                catch (err) {
                    noteDeliver(`onGatewayEvent:${eventType}`, false, err);
                    throw err;
                }
            };
            if (typeof deps.onGatewayEvent === 'function') {
                try {
                    return deps.onGatewayEvent(types, wrappedHandler);
                }
                catch (err) {
                    warn('onGatewayEvent(deps)', err);
                    noteDeliver('onGatewayEvent', false, err);
                    return () => { };
                }
            }
            if (!issuedGwScope.settingsNs && !issuedGwScope.appId && !issuedGwScope.dataRoot) {
                noteDeliver('onGatewayEvent', false, new Error('缺少实例标识（settingsNs/appId/dataRoot），无法订阅网关事件'));
                return () => { };
            }
            if (issuedGatewayOwner !== undefined && !isGatewayOwnerActive(issuedGwScope, issuedGatewayOwner)) {
                noteDeliver('onGatewayEvent', false, new Error('签发本能力包的网关代次已卸载，拒绝延迟订阅'));
                return () => { };
            }
            try {
                return registerGatewayEventListener(issuedGwScope, types, wrappedHandler, {
                    logger,
                    label: selfNow() || kind || 'ext',
                    ...(issuedGatewayOwner !== undefined ? { ownerToken: issuedGatewayOwner } : {}),
                    onReject: (reason) => {
                        noteDeliver('onGatewayEvent', false, new Error(reason));
                    },
                });
            }
            catch (err) {
                warn('onGatewayEvent', err);
                noteDeliver('onGatewayEvent', false, err);
                return () => { };
            }
        },
        canAppendSilent: () => canSilentlyAppend(deps.agent?.session),
        // ── 身份 ───────────────────────────────────────────────────────
        user: {
            openid: actorOpenid,
            name: String(deps.actorName ?? ''),
            isOwner: ownerFlag(),
        },
        owners,
        peer: { scope: String(deps.scope ?? ''), peerId: String(deps.peerId ?? '') },
        /** ★ 回灌钩子要的「父会话 id」（= `session/event` 的 `session.id`，不是 agent.id） */
        peerSessionId: String(deps.peerSessionId ?? ''),
        log: (...args) => {
            try {
                logger?.info?.(`[ext:${selfNow()}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`);
            }
            catch { /* ignore */ }
        },
        // ── 内核句柄（遥控器）────────────────────────────────────────────
        kernel: deps.kernel,
        /**
         * 注册自己的 HTTP 路由（2026-10-26）
         *
         * 为什么需要：扩展想用自己的存储（SQLite / 自有 json / 任意目录），
         * 就得有办法把数据交给自己的 UI 卡片。卡片跑在浏览器里，只能走 HTTP。
         *
         * 用法（hooks / tools 里）：
         *   env.registerRoute('GET', '/rows', async ({ query }) => myDb.all(...));
         *   env.registerRoute('POST', '/add', async ({ body }) => { ...; return { ok: true }; });
         *
         * 卡片里：
         *   qqbotExt.api('/rows').then(r => r.data);
         *
         * 实现说明：
         *   · 实际请求走 /api/ext/dispatch?id=<extId>&p=<path>，由 settings-host 派发；
         *   · 返回 { ok:false, ... } 原样透传，其它值包成 { ok:true, data }；
         *   · method 传 '*' 表示任意方法都收；
         *   · 注册表放 globalThis.__qqbotExtRoutes —— settings-host 与扩展是两张模块图，
         *     只有全局变量能跨过去。
         */
        registerRoute: (method, path, handler, idHint) => {
            try {
                const g = globalThis;
                if (!g.__qqbotExtRoutes)
                    g.__qqbotExtRoutes = new Map();
                // ★★ 2026-11-14 修（审查发现：这个接口**从来没成功注册过**）：
                //   原来只从 deps.extId / idHint 取，而全仓库没有任何构造方传 deps.extId，
                //   文档示例也不传 idHint ⇒ extId 恒为空 ⇒ 静默 return false，前端 404 且无日志。
                //   现在回落到扩展自己的 selfName（扩展在 run 里调用时它已经有值），
                //   并把非法字符洗成下划线（settings-host 的 SAFE_ID 只认 [A-Za-z0-9_-]）。
                const rawId = String(deps.extId || idHint || selfNow() || '').trim();
                // ★★ 2026-11-14（CodeRabbit）：必须与宿主派发端的 extCfgSafeId **逐字一致**——
                //   那边是「只删非法字符、保留首尾下划线」，我原来「替换成 _ 且去首尾下划线」⇒
                //   注册键与派发键对不上 ⇒ 注册返回 true、派发却查不到处理器。
                const extId = rawId.replace(/[^A-Za-z0-9_-]/g, '');
                if (!extId) {
                    // ★ 2026-11-14（CodeRabbit）：logger 调用本身要隔离 —— 它一抛，下面的 noteDeliver 就永远执行不到
                    try {
                        logger?.warn?.('[ext-caps] registerRoute 没有可用的扩展 id（selfName/extId/idHint 全空或被清洗成空），路由未注册');
                    }
                    catch { /* ignore */ }
                    noteDeliver('registerRoute', false, new Error('没有可用的扩展 id，路由未注册：' + JSON.stringify(rawId)));
                    return false;
                }
                const m = String(method || 'GET').toUpperCase();
                const p = String(path || '/').trim() || '/';
                g.__qqbotExtRoutes.set(extId + '|' + m + '|' + p, handler);
                return true;
            }
            catch (err) {
                // ★ 2026-11-14（CodeRabbit）：注册异常也要留痕，别只回一个 false
                noteDeliver('registerRoute', false, err);
                return false;
            }
        },
        // ── 入站操控（只有"手上有消息"的那一套会给值）────────────────────
        //    2026-10-12 主人定：这一组也要进能力包 —— 契约是「一套包、五套扩展」，
        //    不能只写公共部分、把入站那一块留在包外面。
        ...(deps.inbound ? { inbound: deps.inbound } : {}),
        // ── 宿主自重启（复用内置 /bot-restart 的实现，别自己 spawn）──────
        restart: (opts) => {
            const requireOwner = opts?.requireOwner !== false; // 默认：仅主人
            const isOwner = ownerFlag();
            if (requireOwner && !isOwner) {
                try {
                    logger?.warn?.(`[ext-caps] ${selfNow()} restart 被拒：仅主人可触发（想放开就传 { requireOwner: false }）`);
                }
                catch { /* ignore */ }
                noteDeliver('restart', false, new Error(`仅主人可触发（actor=${actorOpenid || '(未知)'}）`));
                return false;
            }
            try {
                logger?.warn?.(`[ext-caps] ${selfNow()} 触发了宿主自重启（owner=${isOwner} actor=${actorOpenid || '(未知)'}）`);
            }
            catch { /* ignore */ }
            return (deps.restartImpl ?? selfRestart)(opts?.delayMs);
        },
    };
}
//# sourceMappingURL=ext-capabilities.js.map