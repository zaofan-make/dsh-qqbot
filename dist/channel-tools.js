/**
 * channel-tools.ts — QQ 通道工具插件(send_media / recall_message)
 *
 * 标准 dsh-tool 插件：由 dsh-qqbot 在 QQ 会话的 setup 事务内(agentCtx)装载，
 * 因此只对 QQ 会话可见；任意 preset 走 QQ 都会带上；web 会话不经过 setup → 没有。
 *
 * 铁律：@deepseek-ai/dsh-tools 只经 peerDependencies 由宿主解析，本文件不得被
 * 复制进共享 node_modules，也不得在 dependencies 里自带 dsh-tools(避免双包)。
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { beginAgentRegistryMount, canUseAgentRegistry, ensureAgentToolRegistry, getAgentToolRegistry, isLatestAgentRegistryMount, loadAgentToolRegistryCtor, peekAgentToolRegistryCtor, probeToolVisibility, visibleToolNamesSyncFirst, } from './features/tool-visibility.js';
import { rootOf } from './shared/root-ctx.js';
import { uploadMarkdownImage, listMarkdownImages, deleteMarkdownImage } from './features/md-media.js';
import { setMaterialTargetFactory } from './features/md-media-rewrite.js';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, dirname, resolve } from 'node:path';
import { dshHomePath, resolveProfileName } from './shared/utils.js';
import { writeTextAtomic } from './shared/debounced-json.js';
import { nsPathsOf } from './features/ns-guard.js';
import { isContradictoryReplyFalse } from './shared/reply-gate-reason.js';
import { dataRootOf } from './gateway/data-root.js';
import { WEB_DIRECT_ACTOR, normalizeOwners, sessionIdOf } from './session/web-direct.js';
import { getStickerStore } from './features/sticker-store.js';
import { autoTagImage } from './features/sticker-tagger.js';
import { isStickerGateDenied } from './features/sticker-gate.js';
import { getScheduleStore } from './features/schedule-store.js';
import { clampTextWaitMs } from './features/text-wait.js';
import { switchOutboundMode } from './features/outbound-mode-switch.js';
import { loadExtensionTools } from './features/extension-store.js';
import { diagWrite } from './shared/diag.js';
import { builtinMountGen, bumpBuiltinMountGen } from './shared/mount-gen.js';
// 对外仍从本模块导出（session-manager 等历史 import 路径不变）
export { builtinMountGen, bumpBuiltinMountGen };
import { makeExtCaps } from './features/ext-capabilities.js';
import { createQqChannelInfo, probeOfficialChannelInfo } from './features/channel-capabilities.js';
import { readDisabledKeys } from './features/ext-packs.js';
import { verifyHuman, groupRegistryPath } from './api/group-admin.js';
import { buildPanelGuidePrompt, getCommandCatalog, isValidPanelListResult } from './features/panel-manager.js';
import { readGroupMembers } from './features/chat-ledger.js';
import { readMsgHistory, latestMsgHistory, historyDebug, latestGroupId } from './features/msg-history.js';
import * as broadcastQueue from './features/broadcast.js';
import { wakeSessionAgent, safeAppendUserMessage } from './features/group-hub.js';
import { managersOf, findManagerByPeer, findManagerBySessionId } from './features/session-registry.js';
// botplay 自定义事件(2026-10-05): 面板出口转发(status/reload) —— host 半边只能经本文件拿到 controller
import { botplayExtStatus as botplayExtStatusOf, reloadBotplayExt as reloadBotplayExtOf } from './features/botplay.js';
import { handleInbound } from './transport/inbound.js';
import { getQuote } from './features/quote-cache.js';
import { appendMemoLine, deleteMemo, listMemos, readMemo } from './features/people-memo.js';
import { loadQunCookie, saveQunCookie, qunLoginStart, qunLoginPoll, qunLoginPending, qunGroups, qunResolveGc, qunMembers, qunKick, } from './features/qun-admin.js';
import { qunBrowserLoginStart, qunBrowserLoginWait, qunLoginSessionAlive, } from './features/qun-login.js';
import { appendMemo as appendContextMemo, clearMemo as clearContextMemo, deleteMemo as deleteContextMemo, editMemo as editContextMemo, listMemo as listContextMemo, } from './features/context-memo.js';
import { downloadOfficialImMedia } from './im-bridge/media.js';
/** 诊断日志路径: 默认关闭; 需要排查时设环境变量 QQBOT_DIAG_FILE 指向日志文件 */
const DIAG_FILE = process.env.QQBOT_DIAG_FILE || '';
/** 大文件异步发送阈值: 本地文件 >= 5MB 时走后台任务(SDK 分片上传耗时, 避免阻塞 LLM 回合) */
const FILE_ASYNC_MIN = 5 * 1024 * 1024;
/** 等回合空闲的最长时间(ms); 与 QQ 入站 debounce 排队/group-hub safeAppend 同款语义 */
const TURN_WAIT_MS = 60_000;
let bgSeq = 0;
function fmtMB(n) { return (n / 1048576).toFixed(1) + 'MB'; }
/** 从 exec 取 logger(ctx.logger), 拿不到用 console 兜底(类型兼容 Logger) */
function loggerLike(exec) {
    try {
        const a = exec.agent;
        if (a?.ctx?.logger)
            return a.ctx.logger;
    }
    catch { /* 忽略 */ }
    const c = console;
    return {
        info: (m, ...args) => c.info(m, ...args),
        warn: (m, ...args) => c.warn(m, ...args),
        error: (m, ...args) => c.error(m, ...args),
        debug: (m, ...args) => c.debug(m, ...args),
    };
}
/**
 * 把后台任务结果作为 user/message 写回会话(不唤醒, 与入群申请通知同款; 失败静默)。
 * 🔒 回合安全(主人硬约束 2026-09-09): LLM 回合进行中严禁 session.append(拆散 tool_calls 坏记录),
 *    先 agent.whenIdle() 等回合结束再写(与 QQ 入站 debounce 排队同款); 无 whenIdle/超时放弃。
 */
async function notifySession(agent, text) {
    try {
        const a = agent;
        const session = a?.session;
        if (!session || typeof session.append !== 'function')
            return;
        if (typeof a.whenIdle === 'function') {
            try {
                await Promise.race([a.whenIdle(), new Promise((r) => setTimeout(r, TURN_WAIT_MS))]);
            }
            catch { /* whenIdle 超时/异常 → 放弃写回(不坏记录) */ }
        }
        session.append('user/message', {
            id: 'bg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
            role: 'user',
            content: [{ type: 'text', text: text }],
            source: { kind: 'user' },
        }, { surfaceOp: 'append' });
    }
    catch { /* 通知失败不影响发送结果 */ }
}
function diag(line) {
    if (!DIAG_FILE)
        return;
    try {
        appendFileSync(DIAG_FILE, `${new Date().toISOString()} ${line}\n`);
    }
    catch { /* ignore */ }
}
/**
 * 扩展工具注册诊断（排查"扩展没进工具列表"用）。
 *
 * ⚠️ 2026-10-04 修补：原来是**无脑 append、无上限无轮转** —— 实测在用户 C 盘长到了 **28.4 MB** ✗
 *   现在超过 2 MB 就先截断、只留尾部 512 KB 再追加：诊断还在，垃圾没了。
 */
function extDiag(line) {
    // ★ 2026-10-06 收口：改走统一诊断底座（默认关 / 2MB 上限 / 自动轮转）。
    diagWrite('qqbot-ext-diag', line);
}
export const name = 'qqbot-channel-tools';
// ⚠️ 2026-10-02 事故：曾在此加 "systemPrompt" —— 但**宿主未提供该服务**，cordis 会一直等它，
//   插件报 "never started" ⇒ 所有钩子永不注册 ⇒ 群守则/小传/智能提示/工具刷新全部失效。
//   那条 systemPrompt 通道已废弃（提示现并入群守则 body 走 pre-step），故只声明 tools。
export const inject = ['tools'];
/**
 * 运行时按当前执行 agent 解析 qqChannel service。
 * 解析顺序: ①exec.agent.ctx.get('qqChannel')(agent ctx, setup 时 provide);
 * ②全局桥 channelBridge(bootstrap 直接注入 manager+sender)——不依赖 setup/provide,
 *   防止 setup 未执行/竞态导致"不是 QQ 会话"误判(线上踩坑: 重启后 setup 未跑到)。
 */
let channelBridges = [];
/** 全局懒扫节流（2026-10-10）：ensureExtToolsGlobal 挂在"每 step 都触发"的钩子上，别每次都扫盘 */
let lastExtGlobAt = 0;
/**
 * **插件 apply 时的 ctx** —— 普通扩展工具（apply 里的 `ctx.tools.register`）就注册在它上面，
 * 所以只有 QQ 会话（插件的子 agent）继承得到，非 QQ 会话看不见。
 *
 * ★★ 2026-10-31（主人第三次纠正，要求"详查到底怎么注册的"）：
 *   `expose:'all'` 以前注册到的是 **session-manager 传进来的 this.ctx**（中途还试过 `ctx.root`
 *   和 `ctx.get('tools')`），跟"普通工具那个 ctx"根本不是同一个作用域对象 ⇒ 怎么改都还是全局可见。
 *   现在统一用这个记下来的 apply ctx，与普通工具**同一个对象**。
 */
let pluginApplyCtx = undefined;
/**
 * expose:'all' 全局注册的**专用诊断**（2026-10-10 排查用）。
 * ⚠️ 无条件写：不走 diagWrite/diagLog 那套（那套默认关，害我以为"没跑"，其实是"没记"）。
 * 行程：~/.dsh/qqbot-extglob.log —— 定位完可整段删。
 */
function extGlobDiag(line) {
    // ★ 2026-10-10 主人提醒（人家的疏忽）：**不该再有"无条件写自有文件"的日志** ——
    //   别的用户不需要它，而且没有轮转会一直吃盘（1.7.3 就为这个还过债）。
    //   现在改走统一诊断底座：受设置页 ⑤「诊断日志落盘」开关控制（**默认关**）、2MB 自动轮转、只留 1 份旧档。
    //   ⇒ 需要排查时把那个开关打开即可，平时一个字节都不写。
    diagWrite('qqbot-extglob', line);
}
/** 工作区标识兜底：cwd 末级目录名（清洗后）。仅在实例没配 preset 时使用 */
function workspaceTagOf(cwd) {
    const base = String(cwd ?? '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
    const asciiOnly = base.replace(/[^A-Za-z0-9_-]+/g, '');
    if (asciiOnly.length >= 2)
        return asciiOnly.toLowerCase().slice(0, 24);
    let hsh = 0;
    const srcT = String(cwd ?? base);
    for (let i = 0; i < srcT.length; i++)
        hsh = (hsh * 31 + srcT.charCodeAt(i)) | 0;
    return 'ws' + Math.abs(hsh).toString(36).slice(0, 6);
}
/** 某实例的标识：优先**人设 id**（config.preset），没配才回落工作区目录名 */
export function instanceTagOfManager(m) {
    const cfg = m?.config;
    const p = String(cfg?.preset ?? '').trim();
    return p || workspaceTagOf(m?.cwd);
}
/** 按标识找人设实例的通道桥（先查全局桥，再退会话注册表） */
function findChannelByTag(tag) {
    if (!tag)
        return undefined;
    for (const b of channelBridges) {
        if (b?.manager && instanceTagOfManager(b.manager) === tag)
            return { manager: b.manager, sender: b.sender };
    }
    try {
        for (const m of managersOf()) {
            if (instanceTagOfManager(m) === tag) {
                const b = channelBridges.find((x) => x.manager === m);
                return { manager: m, sender: b?.sender };
            }
        }
    }
    catch { /* ignore */ }
    return undefined;
}
/**
 * 构造"人设 / 工作区的 QQ 账号包"（expose:'all' 专用；非 QQ 会话的唯一入口）。
 * @param tag       人设 id（如 whale）
 * @param dataRoot  插件数据根（群台账在这里）
 */
// 2026-10-21: 出站自动传图需要 groupAdmin 句柄；取**任一**桥（不依赖当前会话）
setMaterialTargetFactory(() => {
    try {
        // 2026-10-21 修：channelBridges 实测是空的（同文件 204 行注释也写了），要用 managersOf()
        for (const m of managersOf()) {
            const cc = m.groupAdmin;
            if (cc)
                return { apiCall: cc.apiCall.bind(cc) };
        }
    }
    catch { /* ignore */ }
    return undefined;
});
/**
 * 主人白名单的**唯一真源**（2026-12-06 · 审计 1.7④）。
 *
 * `config.groupAdmin.owners` 才是真源（schema 见 config.ts，40+ 处都读它；
 * `middleware-setup.ts` 里也早写着「主人白名单在 config.groupAdmin.owners，不是 config.owners」）。
 * 顶层 `config.owners` **在插件 schema 里根本不存在** ⇒ 运行时恒 `undefined`，所以之前读它的
 * 三处其实一直是假的：
 *   · `env.qq.owners` 恒空数组；
 *   · `env.isOwner` 恒 `false`；
 *   · `env.user.isOwner` 恒 `false`。
 * 抽成一个函数，避免同一语义在同一文件里被实现四遍（那种只要改一处就等于没改）。
 *
 * ⚠️⚠️ 扩展工具的身份与权限统一绑定 `record.turnSenderId`（当前回合归属者），**绝不能**传
 *   `record.senderId`（建会话者，复用时永不更新）—— 否则不仅 `isOwner` 会错，连
 *   `env.owners.includes(env.user.openid)` 这种按契约推荐的写法也会误判成主人。
 *   拿不到 `turnSenderId` 时一律按 undefined / false 处理（fail-closed）。
 */
function ownerWhitelistOf(mgr) {
    const raw = mgr
        ?.config?.groupAdmin?.owners;
    // 与 session-manager 同一归一化口径（去空白、去空项），否则 owners: ['', 'OWNER_1'] 会取到空首项
    return normalizeOwners(raw);
}
function buildWorkspaceQqPack(tag, dataRoot) {
    const hit = findChannelByTag(tag);
    if (!hit)
        return undefined;
    const mgr = hit.manager;
    // ⚠️ 2026-10-10：**别从桥里拿 sender** —— channelBridges 未必被填充（实测是空的），
    //   真正的 sender 在 manager 上：installChannelSender() → this.channelSender。
    const mgrSender = mgr?.channelSender;
    extGlobDiag('pack tag=' + tag + ' bridgeSender=' + (hit.sender ? 'Y' : 'N') + ' mgrSender=' + (mgrSender ? 'Y' : 'N'));
    const sender = (hit.sender ?? mgrSender);
    const root = String(mgr?.dataRoot ?? dataRoot ?? '');
    // ⚠️ 只造 `{scope, targetId}` —— **故意不带** `msgId` / `eventId`。
    //   这两个是"被动回复锚点"，谁带谁被动（SDK 规则：msgId 优先于 eventId，都没有才走主动）。
    //   `send()` 里那套"先被动、失败转主动"是**分两步构造**的：
    //     ① 被动尝试：`{ ...toTarget(...), msgId: 会话最近的 msgId }`
    //     ② 失败转主动：`toTarget(...)` 原样 ⇒ 没有任何锚点 ⇒ 一定是主动消息
    //   所以**不要**图省事把 `rec.replyTarget` 直接透传 —— 它可能带着 eventId，
    //   那样你想"转主动"时 SDK 仍按 eventId 走被动，重试永远失败。
    const toTarget = (scope, id) => ({
        scope: scope === 'c2c' ? 'c2c' : 'group', targetId: id,
    });
    // 已知聊天目标 = 群注册表(groups.json) ＋ 各实例活跃会话；同一目标按"最新者胜"
    const known = new Map();
    const add = (scope, id, name, lastAt = 0) => {
        if (!id)
            return;
        const key = scope + ':' + id;
        const cur = known.get(key);
        if (!cur) {
            known.set(key, { scope, id, name, lastAt });
            return;
        }
        if (lastAt > cur.lastAt) {
            cur.lastAt = lastAt;
            if (name)
                cur.name = name;
            return;
        }
        if (!cur.name && name)
            cur.name = name;
    };
    try {
        const reg = JSON.parse(readFileSync(groupRegistryPath(root), 'utf8'));
        for (const [gid, v] of Object.entries(reg ?? {}))
            add('group', gid, String(v?.name ?? ''), Number(v?.lastAt ?? 0));
    }
    catch { /* 没有注册表就跳过 */ }
    try {
        for (const m of managersOf()) {
            try {
                for (const s of (m.listSessions?.() ?? [])) {
                    // ⚠️ listSessions() 只给 scope/peerId（没有 name）→ 群名靠 groups.json 注册表补
                    add(s.scope === 'c2c' ? 'c2c' : 'group', String(s.peerId ?? ''), '');
                }
            }
            catch { /* 单个实例失败无妨 */ }
        }
    }
    catch { /* ignore */ }
    const all = [...known.values()].sort((a, b) => b.lastAt - a.lastAt);
    return {
        preset: String(mgr?.config?.preset ?? tag),
        tag,
        cwd: String(mgr?.cwd ?? ''),
        dataRoot: root,
        appId: mgr?.config?.appId,
        appSecret: mgr?.config?.appSecret,
        owners: ownerWhitelistOf(mgr),
        groups: all.filter((x) => x.scope === 'group').slice(0, 200).map((x) => ({ gid: x.id, name: x.name, lastAt: x.lastAt })),
        c2c: all.filter((x) => x.scope === 'c2c').slice(0, 200).map((x) => ({ openid: x.id, name: x.name, lastAt: x.lastAt })),
        sender,
        /**
         * 发文本到指定目标：sendText('group', openid, '文本') / sendText('c2c', openid, '文本')
         * ★ 2026-10-10 主人定：先走被动通道（带会话的最近 msgId），失败自动转主动。
         *   ① 查目标会话最近一条入站消息的 msgId
         *      （manager.getSessionRecord(scope, peerId).replyTarget.msgId，每次入站都会刷新）
         *      ⇒ 带上它发 = 被动回复（不消耗主动消息配额、QQ 也不吞）；
         *   ② 没有窗口 / msg_id 已过期 / 被动配额用尽 ⇒ 去掉 msgId 重发 = 主动（QQ 允许的兜底）。
         *   返回据实；两条路径都有诊断留痕（~/.dsh/qqbot-extglob.log）。
         */
        sendText: async (scope, id, text) => {
            if (!id)
                return false;
            const snd = sender;
            if (!snd)
                return false;
            const target = toTarget(scope, id);
            let passiveMsgId = '';
            try {
                const rec = mgr?.getSessionRecord?.(target.scope, id);
                passiveMsgId = String(rec?.replyTarget?.msgId ?? '');
                // 诊断（2026-10-10）：被动窗口到底有没有 —— 排查"为何走了主动通道"用
                try {
                    extGlobDiag('send window=' + (passiveMsgId ? ('Y/' + passiveMsgId.slice(0, 10)) : 'N') + ' rec=' + (rec ? 'Y' : 'N') + ' key=' + String(rec && rec.sessionKey || '') + ' -> ' + target.scope + ':' + id.slice(0, 12));
                }
                catch { /* ignore */ }
            }
            catch { /* ignore */ }
            if (passiveMsgId && typeof snd.sendMarkdown === 'function') {
                try {
                    await snd.sendMarkdown({ ...target, msgId: passiveMsgId }, String(text));
                    extGlobDiag('send PASSIVE ok -> ' + target.scope + ':' + id);
                    return true;
                }
                catch (e) {
                    extGlobDiag('send PASSIVE fail, 转主动 -> ' + target.scope + ':' + id + ' :: ' + ((e instanceof Error ? e.message : String(e)) || '').slice(0, 140));
                }
            }
            try {
                if (typeof snd.sendText === 'function') {
                    await snd.sendText(target, String(text));
                    extGlobDiag('send ACTIVE ok -> ' + target.scope + ':' + id);
                    return true;
                }
                if (typeof snd.sendMarkdown === 'function') {
                    await snd.sendMarkdown(target, String(text));
                    extGlobDiag('send ACTIVE ok(md) -> ' + target.scope + ':' + id);
                    return true;
                }
            }
            catch (e) {
                extGlobDiag('send ACTIVE fail -> ' + target.scope + ':' + id + ' :: ' + ((e instanceof Error ? e.message : String(e)) || '').slice(0, 140));
                return false;
            }
            return false;
        },
        sendMarkdown: (scope, id, md) => (typeof sender?.sendMarkdown === 'function' && id ? Promise.resolve(sender.sendMarkdown(toTarget(scope, id), String(md))).then(() => true).catch(() => false) : Promise.resolve(false)),
        sendImage: (scope, id, src) => (typeof sender?.sendMedia === 'function' && id ? Promise.resolve(sender.sendMedia(toTarget(scope, id), 'image', src)).then(() => true).catch(() => false) : Promise.resolve(false)),
        // 2026-10-22（主人定）：素材上传等本来**不需要群管理权限** —— 这里直接用机器人自己的
        //   access_token 通道（与 api/group-admin.ts 同源），不再借 groupAdmin，也不依赖本实例是否启用群管理。
        apiCall: (() => {
            const cred = globalThis.__qqbotAppCred;
            const appId = String(mgr?.config?.appId || cred?.appId || '');
            const appSecret = String(mgr?.config?.appSecret || cred?.appSecret || '');
            if (!appId || !appSecret)
                return undefined;
            const g = globalThis;
            if (!g.__qqbotBotToken)
                g.__qqbotBotToken = new Map();
            const cache = g.__qqbotBotToken;
            const token = async () => {
                const hit = cache.get(appId);
                if (hit && Date.now() < hit.at)
                    return hit.t;
                try {
                    const res = await fetch('https://bots.qq.com/app/getAppAccessToken', {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({ appId, clientSecret: appSecret }),
                    });
                    const j = (await res.json());
                    if (!j.access_token)
                        return undefined;
                    cache.set(appId, { t: j.access_token, at: Date.now() + ((j.expires_in ?? 7200) - 60) * 1000 });
                    return j.access_token;
                }
                catch {
                    return undefined;
                }
            };
            return async (method, path, body) => {
                const tk = await token();
                if (!tk)
                    return { ok: false, err: { code: 'no-token', human: '取不到 access_token（appId/appSecret 缺失或网络失败）' } };
                try {
                    const res = await fetch('https://api.sgroup.qq.com' + path, {
                        method,
                        headers: { Authorization: 'QQBot ' + tk, 'content-type': 'application/json' },
                        body: body === undefined ? undefined : JSON.stringify(body),
                    });
                    const text = await res.text();
                    let data = {};
                    try {
                        data = text ? JSON.parse(text) : {};
                    }
                    catch {
                        data = { raw: text };
                    }
                    return { ok: res.ok, data, err: res.ok ? undefined : { code: res.status, human: text.slice(0, 200) } };
                }
                catch (e) {
                    return { ok: false, err: { code: 'net', human: e?.message ?? String(e) } };
                }
            };
        })(),
    };
}
/** 全局「智能判断」开关（由 session-manager 初始化时注入；照 setChannelBridge 同款做法） */
// 2026-12-05（外部审查）：原来这里有 `ctxSmartGlobal` / `setContextlessSmartGlobal()` /
// `getContextlessSmartGlobal()` 三件套 —— 全仓**零调用**（工具可见性早就不看这个进程级开关了，
// 走的是 `contextlessSmartOf(sessionKey, config.contextlessSmart)`）。已整体删除。
// 别再为了"消 TS6133"把 getter 加回来：需要开关值就直接读 config。
/** 无上下文·智能判断：取当前会话的 dataRoot + sessionKey */
/**
 * 从工具执行上下文里取**当前会话 id**（取不到返回空串）。
 *
 * 用途：`context_compact` / `context_drop` 只「登记」请求，真正执行在下一回合的 pre-step。
 * 登记时把目标会话 id 一起写进 pending 文件 —— 否则**历史会话**（`/bot-new` 之后，
 * 它的 id 仍能经派生反查映射回同一个 sessionKey）会把这条请求当成自己的，裁掉自己的历史。
 */
function execSessionId(exec) {
    try {
        const a = exec?.agent;
        return String(a?.session?.id ?? '').trim();
    }
    catch {
        return '';
    }
}
async function resolveCtxMemoEnv(exec) {
    //   ⚠️ 必须要求 sessionKey 非空：备忘/压缩都按会话分文件存，空 key 会让所有会话串到同一份。
    const cached = ctxEnvOf(exec);
    if (cached && cached.sessionKey)
        return cached;
    try {
        const got = findSessionRec(channelOf(exec), exec);
        const dataRoot = got?.ch?.manager?.config?.dataRoot;
        const sessionKey = got?.rec?.sessionKey;
        if (!dataRoot || !sessionKey)
            return undefined;
        return { dataRoot: String(dataRoot), sessionKey: String(sessionKey) };
    }
    catch {
        return undefined;
    }
}
/**
 * 只要 dataRoot 的场景（QQ 群管理工具）。
 * pre-step 里 sessionKey 经常是**空**的（实测 [ctxtool-env] sk= 为空），
 * 所以这里不能像备忘那样要求 sessionKey —— 群管理只跟数据目录有关，与会话无关。
 */
async function resolveCtxDataRoot(exec) {
    const cached = ctxEnvOf(exec);
    if (cached && cached.dataRoot)
        return cached.dataRoot;
    try {
        const got = findSessionRec(channelOf(exec), exec);
        const dataRoot = got?.ch?.manager?.config?.dataRoot;
        if (dataRoot)
            return String(dataRoot);
    }
    catch { /* ignore */ }
    return undefined;
}
/** 登记文件路径（工具只登记，真正压缩在下一回合 pre-step） */
function ctxPendingPath(dataRoot, sessionKey) {
    // ⚠️ 同上：不能保留冒号（Windows 文件名禁用 `:`，会导致 pending 写不进/读不到）
    const safe = String(sessionKey).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 60);
    return join(dataRoot, '.qqbot', 'pending-compact', safe + '.json');
}
/** 写登记（工具侧用；原子写入并返回成功与否，失败必须留痕，不能静默返回 ok:true） */
export function writeContextPending(dataRoot, sessionKey, o) {
    const dst = ctxPendingPath(dataRoot, sessionKey);
    const tmp = `${dst}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
        mkdirSync(dirname(dst), { recursive: true });
        writeFileSync(tmp, JSON.stringify(o), 'utf8');
        renameSync(tmp, dst);
        return true;
    }
    catch (e) {
        try {
            rmSync(tmp, { force: true });
        }
        catch { /* ignore */ }
        sumDiag('write-pending', sessionKey, e);
        return false;
    }
}
/** 读登记（session-manager 的 pre-step 用） */
export function readContextPending(dataRoot, sessionKey, expectSessionId) {
    try {
        const o = JSON.parse(readFileSync(ctxPendingPath(dataRoot, sessionKey), 'utf8'));
        if (!o)
            return undefined;
        // ★★ 2026-11-28（CodeRabbit：按会话键登记的历史派生会话会误消费）
        //   pending 文件是按 **sessionKey** 命名的，而 `/bot-new` 之后**历史会话**的 id 仍能经
        //   派生反查映射回同一个 key（`derive(key)` 是确定性的）。于是"打开历史会话"会让它
        //   读走**当前会话**登记的压缩请求，把历史会话自己的历史裁掉，而当前会话的请求被吞掉。
        //   这条裁剪不可逆，只有 note 里的要点留得下。
        //   兜法：登记时记下目标会话 id，读取时对不上就当作没有（**不删**，留给真正的主人）。
        //   旧格式（没有 sessionId）不拦，保持向后兼容。
        const want = String(expectSessionId ?? '').trim();
        const got = String(o.sessionId ?? '').trim();
        if (want && got && got !== want)
            return undefined;
        return o;
    }
    catch {
        return undefined;
    }
}
export function clearContextPending(dataRoot, sessionKey, expectSessionId) {
    try {
        if (expectSessionId) {
            const existing = readContextPending(dataRoot, sessionKey, expectSessionId);
            if (!existing)
                return;
        }
        rmSync(ctxPendingPath(dataRoot, sessionKey), { force: true });
    }
    catch { /* ignore */ }
}
/**
 * ★★ 2026-12-08（极简两文件 + 独立 ID + 会话绑定）：
 *   · `<key>.summary.txt`        压缩前的总结 JSON `{ id, sessionId, text, at }`（context_compact 写）
 *   · `<key>.summary.ready.txt`  压缩成功后的待交付摘要（由 `.txt` 提升而来；若同会话已有未交付
 *                                ready 则合并两份正文再原子替换，避免同回合二次压缩把 S1 覆盖丢）
 *
 *   时序：
 *     ① 压缩执行成功（done === true）→ 立刻清 pending、校验 sessionId 后提升为 `.ready.txt` 并
 *        在**本回合**注入 `dec.messages`（避免压缩后出现一回合失忆盲区）；
 *     ② 下一回合开头（在全部裁剪之前）：检查 `surface` 中是否已有 `[ctxsum:<id>]`：
 *        - 已落库 → 删 `.ready.txt`；
 *        - 未落库（上一回合被取消）→ 原地再注一次。
 */
function ctxSummaryDir(dataRoot) {
    return join(dataRoot, '.qqbot', 'pending-compact');
}
function safeKeyOf(sessionKey) {
    return String(sessionKey).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 60);
}
/**
 * ★ 2026-12-08（CodeRabbit Outside diff 修）：摘要文件**按会话隔离**。
 *
 *   原来只按 sessionKey 命名，而 `/new`、`forkCurrentSession` 之后**同一个 sessionKey 会对应
 *   不同的会话 id**：会话 A 的 `.ready` 还没交付时，会话 B 提升摘要会把它当成"自己的旧文件"
 *   合并/覆盖掉，A 的摘要就没了（而且在 A 的 surface 里再也确认不到）。
 *   现在文件名带上会话 id 的尾段 ⇒ 两份摘要天然并存，谁也不碰谁。
 *   （不带 id 的旧文件保留兼容：读取时按"无 tag"再试一次。）
 */
function sidTag(sessionId) {
    const s = String(sessionId ?? '').trim();
    return s ? '.' + s.replace(/[^A-Za-z0-9]/g, '').slice(-10) : '';
}
function summaryTextPath(dataRoot, sessionKey, sessionId) {
    return join(ctxSummaryDir(dataRoot), safeKeyOf(sessionKey) + sidTag(sessionId) + '.summary.txt');
}
function summaryReadyPath(dataRoot, sessionKey, sessionId) {
    return join(ctxSummaryDir(dataRoot), safeKeyOf(sessionKey) + sidTag(sessionId) + '.summary.ready.txt');
}
/** 兜底指纹（仅兼容旧格式无 id 字段的摘要文件） */
export function summaryFingerprint(text) {
    let h = 5381;
    for (let i = 0; i < text.length; i++)
        h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
    return h.toString(36);
}
/** 诊断：摘要相关失败**不许静默**（只记操作/会话键/错误码，绝不记摘要正文） */
function sumDiag(op, sessionKey, err) {
    try {
        const msg = err instanceof Error ? err.message : String(err ?? '');
        diagWrite('qqbot-context-summary', `[${new Date().toISOString()}] ${op} key=${String(sessionKey).slice(0, 40)} err=${msg.slice(0, 160)}`);
    }
    catch { /* 诊断本身失败不能影响主链 */ }
}
/** 退回"文件不存在"= 正常（没有摘要），不算故障 */
function isNoent(e) {
    return !!e && typeof e === 'object' && e.code === 'ENOENT';
}
/** 原子写入文件（唯一临时名 + renameSync 原子替换；失败时清理 .tmp 且保留原文件，不回退覆盖复制） */
function atomicWriteFile(dst, body) {
    const tmp = `${dst}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
        mkdirSync(dirname(dst), { recursive: true });
        writeFileSync(tmp, body, 'utf8');
        renameSync(tmp, dst);
    }
    catch (e) {
        try {
            rmSync(tmp, { force: true });
        }
        catch { /* ignore */ }
        throw e;
    }
}
/**
 * 归一化 `keep`。
 * ★ 2026-12-08（M1 修）：原来只判 `Number.isFinite(Number(raw))` —— 而 `Number(null)` /
 *   `Number('')` / `Number(false)` **都是 0**，于是模型传 `keep: null`（它只是想表达"用默认"）
 *   会被当成 **0 = 把历史全清**。这里显式判：只有真的数字（或非空数字字符串）才采信。
 */
export function normalizeKeep(raw, dflt = 3) {
    if (raw === undefined || raw === null || typeof raw === 'boolean')
        return dflt;
    if (typeof raw === 'string' && raw.trim() === '')
        return dflt;
    const n = Number(raw);
    if (!Number.isFinite(n))
        return dflt;
    return Math.max(0, Math.trunc(n));
}
/**
 * 写入摘要（每次生成独立随机 id，存 JSON 并绑 `sessionId`）。
 * @returns 写成功与否；调用方必须看返回值：写失败就别登记压缩。
 */
export function writeContextSummary(dataRoot, sessionKey, text, sessionId) {
    try {
        const clean = String(text ?? '');
        const body = JSON.stringify({
            id: randomUUID().slice(0, 8),
            sessionId: String(sessionId ?? '').trim(),
            text: clean,
            at: Date.now(),
        });
        atomicWriteFile(summaryTextPath(dataRoot, sessionKey, sessionId), body);
        return true;
    }
    catch (e) {
        sumDiag('write', sessionKey, e);
        return false;
    }
}
function validateSummaryRecord(o, expectSessionId) {
    const text = String(o?.text ?? '');
    if (!text.trim())
        return { kind: 'corrupt' };
    const want = String(expectSessionId ?? '').trim();
    const got = String(o?.sessionId ?? '').trim();
    // ★ C4：会话 id 对不上 → 当"不属于我"（调用方**不许**因此删文件）
    if (want && got && got !== want)
        return { kind: 'mismatch' };
    const id = String(o?.id ?? '').trim() || summaryFingerprint(text);
    return { kind: 'ok', record: { id, sessionId: got, text, at: Number(o?.at) || 0 } };
}
/** 读一条摘要 JSON（内部用）：显式区分 missing / error / corrupt / mismatch / ok */
function readSummaryFile(p, sessionKey, expectSessionId) {
    let raw;
    try {
        raw = readFileSync(p, 'utf8');
    }
    catch (e) {
        if (isNoent(e))
            return { kind: 'missing' };
        sumDiag('read', sessionKey, e);
        return { kind: 'error' };
    }
    try {
        const o = JSON.parse(raw);
        return validateSummaryRecord(o, expectSessionId);
    }
    catch (e) {
        sumDiag('read-json', sessionKey, e);
        return { kind: 'corrupt' };
    }
}
/**
 * 压缩**成功**后调用：校验 sessionId 后把随 pending 登记（或旧版 `.summary.txt`）的摘要提升为 `.summary.ready.txt`。
 * ★ M3：若同会话已有一份尚未确认落库的 `.ready.txt`，将两份正文合并后以新 id 原子替换，
 *   防止 Turn N+2 刚注入 S1 又提升 S2 时若本回合取消导致 S1 永久丢失。
 * ★ CodeRabbit r4838290082 / r4838290101：保留纯原子替换（不回退 copyFileSync）；
 *   inlineSummary === null 表示本次压缩明确不带摘要，不兜底提升任何残留 `.summary.txt`。
 * @returns true = 提升成功；false = 无本会话摘要或提升失败
 */
export function promoteContextSummary(dataRoot, sessionKey, expectSessionId, inlineSummary) {
    const src = summaryTextPath(dataRoot, sessionKey, expectSessionId);
    const dst = summaryReadyPath(dataRoot, sessionKey, expectSessionId);
    try {
        let incoming;
        const fromInline = inlineSummary !== undefined;
        if (inlineSummary === null)
            return false;
        if (inlineSummary) {
            const checked = validateSummaryRecord(inlineSummary, expectSessionId);
            if (checked.kind !== 'ok')
                return false;
            incoming = checked.record;
        }
        else {
            const readIn = readSummaryFile(src, sessionKey, expectSessionId);
            if (readIn.kind !== 'ok')
                return false;
            incoming = readIn.record;
        }
        const existing = readSummaryFile(dst, sessionKey, expectSessionId);
        if (existing.kind === 'error')
            return false;
        if (existing.kind === 'ok') {
            // ★ 2026-12-08（CodeRabbit Outside diff 修）：**不做截断**。
            //   两份合法的 8000 字摘要 + 分隔符会超过 16000，原来这里 `.slice(-16000)` 会把
            //   旧摘要的**开头**切掉 —— 而这回合要是又被取消，下一次重注只能用被截断的文件，
            //   信息永久缺失。宁可文件大一点（最多 16K 字符 ≈ 磁盘上 30KB），也不能丢内容。
            const mergedText = existing.record.text + '\n\n---\n\n' + incoming.text;
            const body = JSON.stringify({
                id: randomUUID().slice(0, 8),
                sessionId: incoming.sessionId || existing.record.sessionId || String(expectSessionId ?? '').trim(),
                text: mergedText,
                at: Date.now(),
            });
            atomicWriteFile(dst, body);
            if (!fromInline) {
                try {
                    rmSync(src, { force: true });
                }
                catch (e) {
                    sumDiag('promote-rm', sessionKey, e);
                }
            }
            return true;
        }
        if (fromInline) {
            atomicWriteFile(dst, JSON.stringify({
                id: incoming.id,
                sessionId: incoming.sessionId || String(expectSessionId ?? '').trim(),
                text: incoming.text,
                at: incoming.at || Date.now(),
            }));
        }
        else {
            renameSync(src, dst);
        }
        return true;
    }
    catch (e) {
        sumDiag('promote', sessionKey, e);
        return false;
    }
}
/** 读待注入摘要（只读，**绝不删**）。没有 / 属于别的会话 / 读失败 → undefined；调用方据返回值决定要不要动。 */
export function readReadySummary(dataRoot, sessionKey, expectSessionId) {
    const tagged = summaryReadyPath(dataRoot, sessionKey, expectSessionId);
    const got = readSummaryFile(tagged, sessionKey, expectSessionId);
    if (got.kind === 'ok')
        return { id: got.record.id, text: got.record.text, at: got.record.at };
    // ★ 2026-12-08（CodeRabbit Major）：兼容**升级前遗留的「无 tag」文件**。
    //   带 sessionId 的新路径没读到，就回退试一次旧路径；`readSummaryFile` 会做会话校验，
    //   身份不符返回 mismatch ⇒ 这里什么都不做（既不删也不迁，别人的还是别人的）。
    //   校验通过就顺手 rename 到新路径 —— 下次直接命中，不用每次多探一个文件。
    // ★ 2026-12-08（CodeRabbit Major）：**只有带 tag 的文件确实不存在（missing）才迁移**。
    //   升级后可能同时留了旧路径 A 和新路径 B；如果 B 只是临时 EACCES 读不出来、而目录仍可写，
    //   拿 A 去 rename 会把 B 直接覆盖掉 —— B 的待交付正文就没了。
    //   遇到 error / mismatch / corrupt 一律不动目标文件（只把 A 留在原地）。
    if (got.kind === 'missing' && expectSessionId) {
        const legacy = summaryReadyPath(dataRoot, sessionKey);
        if (legacy !== tagged) {
            const old = readSummaryFile(legacy, sessionKey, expectSessionId);
            if (old.kind === 'ok') {
                try {
                    renameSync(legacy, tagged);
                }
                catch { /* 迁移失败不影响本次返回 */ }
                return { id: old.record.id, text: old.record.text, at: old.record.at };
            }
        }
    }
    return undefined;
}
/** 这条路（压缩前）的摘要是否存在 */
export function hasUnpromotedSummary(dataRoot, sessionKey, sessionId) {
    try {
        return existsSync(summaryTextPath(dataRoot, sessionKey, sessionId));
    }
    catch {
        return false;
    }
}
/** 交付完成（surface 里确认到了、且属于本会话）→ 删掉；指定 expectSessionId 时仅在确认匹配后才删 */
export function dropReadySummary(dataRoot, sessionKey, expectSessionId) {
    try {
        const p = summaryReadyPath(dataRoot, sessionKey, expectSessionId);
        if (expectSessionId) {
            const got = readSummaryFile(p, sessionKey, expectSessionId);
            if (got.kind !== 'ok')
                return; // missing 无需删；mismatch / error / corrupt 绝不误删
        }
        rmSync(p, { force: true });
    }
    catch (e) {
        sumDiag('drop', sessionKey, e);
    }
}
/**
 * ready 槽位是否被占 —— **只看文件在不在**，不做内容解析。
 * ★ 2026-12-08：临时 `EACCES`/`EIO` 时 `readReadySummary` 会返回 undefined，
 *   调用方若拿它判断"槽位空闲"，紧接着的 promote（`renameSync`）就会把那份
 *   只是临时读不出来的**未交付摘要**直接覆盖掉。存在性判断没有这个洞。
 */
export function hasReadySummaryFile(dataRoot, sessionKey, sessionId) {
    try {
        return existsSync(summaryReadyPath(dataRoot, sessionKey, sessionId));
    }
    catch (e) {
        sumDiag('has-ready-err', sessionKey, e);
        return false;
    }
}
/**
 * ready 槽位状态（★ 2026-12-08 · CodeRabbit Major）：
 *   `free`    = 确实没有（可以补提升）
 *   `blocked` = 有内容 / 读不出来（EACCES、EIO、归属不符）/ 隔离失败 —— 一律不许覆盖
 *
 * 与 `hasReadySummaryFile` 的区别：**确认损坏（corrupt）的文件可以挪走**，
 * 否则一份坏 JSON 会把恢复队列里的 A 永久挡死（它读不出来，也永远等不到槽位空）。
 * 挪走是保留原始字节的（改名到 `.corrupt.<ts>`），不是删除。
 */
export function checkReadySummarySlot(dataRoot, sessionKey, expectSessionId) {
    const p = summaryReadyPath(dataRoot, sessionKey, expectSessionId);
    const got = readSummaryFile(p, sessionKey, expectSessionId);
    if (got.kind === 'missing') {
        // ★ 2026-12-08（CodeRabbit Minor）：带 tag 的确实没有，但**旧版无 tag 的 ready 可能还在**
        //   （之前 readReadySummary 读到了它、rename 迁移却失败）。这时如果返回 free，
        //   新摘要会以带 tag 的名字写进去，把旧文件永久遮蔽。所以 legacy 也探一眼。
        // ★★ 2026-12-08：**只有"确认属于本会话"或"暂时读不出归属"才挡**。
        //   legacy 是**无 tag** 的老路径，别的会话（/new 之前）也能躺一个文件在那里：
        //   · `mismatch` = 明确属于别的会话 ⇒ 与当前会话无关，不该挡；
        //   · `corrupt`  = 坏文件，也挡不住当前会话（新文件名字不同）；
        //   只有 `ok`（真是本会话的）和 `error`（EACCES/EIO，归属未知）必须保护。
        if (expectSessionId) {
            const legacy = summaryReadyPath(dataRoot, sessionKey);
            if (legacy !== p) {
                const old = readSummaryFile(legacy, sessionKey, expectSessionId);
                if (old.kind === 'ok' || old.kind === 'error')
                    return 'blocked';
            }
        }
        return 'free';
    }
    if (got.kind === 'corrupt') {
        const quarantine = `${p}.corrupt.${Date.now()}`;
        try {
            renameSync(p, quarantine);
            sumDiag('ready-quarantine', sessionKey, 'moved');
            return 'free';
        }
        catch (e) {
            sumDiag('ready-quarantine-err', sessionKey, e);
            return 'blocked';
        }
    }
    // ok / error（EACCES/EIO）/ mismatch：一律保护原文件
    return 'blocked';
}
/** 清掉"写了但压缩没成功"的摘要；指定 expectSessionId 时仅在确认匹配后才删 */
export function clearUnpromotedSummary(dataRoot, sessionKey, expectSessionId) {
    try {
        const p = summaryTextPath(dataRoot, sessionKey, expectSessionId);
        if (expectSessionId) {
            const got = readSummaryFile(p, sessionKey, expectSessionId);
            if (got.kind !== 'ok')
                return;
        }
        rmSync(p, { force: true });
    }
    catch (e) {
        sumDiag('clear-unpromoted', sessionKey, e);
    }
}
/**
 * ★ 2026-12-08：**「裁剪已完成、摘要待提升」拆成「一条一个文件」**。
 *
 *   原来所有待恢复摘要挤在一个共享文件里，带来两个结构性毛病：
 *     · 旧文件读不出来（EACCES/EIO）时，不敢写新摘要 B —— 写了就等于把 A 冲掉；
 *       不写则 B 的正文彻底没地方存（pending 马上就要删）。
 *     · 清理只能整文件删，B 提升成功会把还在等提升的 A 一起带走。
 *   ⇒ 现在：
 *     · `<key><sid>.need-promote.file.json`    —— 磁盘上的 `.summary.txt` 待提升（无 id）
 *     · `<key><sid>.need-promote.<id>.json`    —— 内联摘要待提升（一条一个文件）
 *   写 B 不再依赖读 A；清 B 也不会碰到 A。旧的单文件 `<key><sid>.need-promote` 读取时兼容。
 */
function needPromotePrefix(sessionKey, sessionId) {
    return safeKeyOf(sessionKey) + sidTag(sessionId) + '.need-promote';
}
function needPromoteItemPath(dataRoot, sessionKey, sessionId, id) {
    return join(ctxSummaryDir(dataRoot), needPromotePrefix(sessionKey, sessionId) + '.' + id + '.json');
}
function needPromoteFilePath(dataRoot, sessionKey, sessionId) {
    return join(ctxSummaryDir(dataRoot), needPromotePrefix(sessionKey, sessionId) + '.file.json');
}
/** 旧版单文件（没有扩展名），只读兼容用 */
function needPromoteLegacyPath(dataRoot, sessionKey, sessionId) {
    return join(ctxSummaryDir(dataRoot), needPromotePrefix(sessionKey, sessionId));
}
export function hasSummaryNeedPromote(dataRoot, sessionKey, sessionId) {
    try {
        const dir = ctxSummaryDir(dataRoot);
        const prefix = needPromotePrefix(sessionKey, sessionId) + '.';
        if (readdirSync(dir).some((n) => n.startsWith(prefix)))
            return true;
        return existsSync(needPromoteLegacyPath(dataRoot, sessionKey, sessionId));
    }
    catch (e) {
        // ★ 2026-12-08（CodeRabbit Minor）：探测失败必须留痕，别和"没有恢复记录"混为一谈。
        //   ⚠️ 但 ENOENT（冷启动目录还没建）是正常状态，不该刷日志。
        if (!isNoent(e))
            sumDiag('has-need-promote-err', sessionKey, e);
        return false;
    }
}
export function readSummaryNeedPromote(dataRoot, sessionKey, sessionId) {
    const dir = ctxSummaryDir(dataRoot);
    const prefix = needPromotePrefix(sessionKey, sessionId) + '.';
    let names;
    try {
        names = readdirSync(dir).filter((n) => n.startsWith(prefix) && n.endsWith('.json'));
    }
    catch (e) {
        if (isNoent(e))
            return { kind: 'missing' };
        sumDiag('need-promote-read-dir', sessionKey, e);
        return { kind: 'error' };
    }
    const state = { at: 0, items: [], needFile: false };
    let sawAny = false;
    let sawErr = false;
    const takeFile = (raw) => {
        const o = JSON.parse(raw);
        if (!o || typeof o !== 'object' || Array.isArray(o)) {
            sawErr = true;
            return;
        }
        state.needFile = true;
        state.at = Math.max(state.at || 0, Number(o.at) || 0);
        // ★ 2026-12-08（CodeRabbit Major）：文件型标记也带 Write-Ahead 字段
        if (typeof o.stage === 'string' && o.stage)
            state.fileStage = o.stage;
        if (typeof o.droppedAnchorId === 'number' && Number.isFinite(o.droppedAnchorId))
            state.fileAnchor = o.droppedAnchorId;
    };
    const takeItem = (raw) => {
        const o = JSON.parse(raw);
        if (!o || typeof o !== 'object' || Array.isArray(o)) {
            sawErr = true;
            return;
        }
        const v = validateSummaryRecord(o, sessionId);
        if (v.kind !== 'ok') {
            sawErr = true;
            return;
        }
        // ★ 2026-12-08：把 Write-Ahead 附带的 stage / droppedAnchorId 一起带出来
        state.items.push({
            ...v.record,
            ...(typeof o.droppedAnchorId === 'number' && Number.isFinite(o.droppedAnchorId)
                ? { droppedAnchorId: o.droppedAnchorId } : {}),
            ...(typeof o.stage === 'string' && o.stage ? { stage: o.stage } : {}),
        });
        state.at = Math.max(state.at || 0, Number(v.record.at) || 0);
    };
    for (const n of names) {
        sawAny = true;
        try {
            const raw = readFileSync(join(dir, n), 'utf8');
            if (n.endsWith('.file.json'))
                takeFile(raw);
            else
                takeItem(raw);
        }
        catch (e) {
            sawErr = true;
            sumDiag('need-promote-read-item:' + n, sessionKey, e);
        }
    }
    // 旧版单文件：`{ at }` = 磁盘 .summary.txt 待提升；`{ at, inline }` = 一条内联摘要
    const legacy = needPromoteLegacyPath(dataRoot, sessionKey, sessionId);
    if (existsSync(legacy)) {
        sawAny = true;
        try {
            const raw = readFileSync(legacy, 'utf8');
            const o = JSON.parse(raw);
            if (!o || typeof o !== 'object' || Array.isArray(o)) {
                sawErr = true;
            }
            else if (o.inline)
                takeItem(JSON.stringify(o.inline));
            else
                takeFile(raw); // 旧版只有 {at} ⇒ 一律当"文件待提升"，别让调用方当空壳删掉
        }
        catch (e) {
            sawErr = true;
            sumDiag('need-promote-read-legacy', sessionKey, e);
        }
    }
    if (!sawAny)
        return { kind: 'missing' };
    if (sawErr && state.items.length === 0 && !state.needFile)
        return { kind: 'error' };
    state.items.sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
    return { kind: 'ok', state };
}
/**
 * 登记"待提升"：**写自己的文件，不读旧文件** —— 所以旧文件读不出来也不影响新摘要落盘。
 * @returns 是否写成功（调用方必须看：失败时**不能**删 pending，否则正文就没了）
 */
export function markSummaryNeedPromote(dataRoot, sessionKey, sessionId, inlineSummary, extra) {
    try {
        mkdirSync(ctxSummaryDir(dataRoot), { recursive: true });
        if (inlineSummary) {
            const v = validateSummaryRecord(inlineSummary, sessionId);
            const text = String(inlineSummary.text ?? '');
            // id 缺失就用内容指纹兜底（与 validateSummaryRecord 同口径），保证一条一个文件
            const id = v.kind === 'ok' ? v.record.id : summaryFingerprint(text);
            const rec = v.kind === 'ok'
                ? v.record
                : { ...inlineSummary, id, text };
            atomicWriteFile(needPromoteItemPath(dataRoot, sessionKey, sessionId, id), JSON.stringify({ ...rec, at: Date.now(), ...(extra ?? {}) }));
        }
        else {
            atomicWriteFile(needPromoteFilePath(dataRoot, sessionKey, sessionId), JSON.stringify({ at: Date.now(), ...(extra ?? {}) }));
        }
        return true;
    }
    catch (e) {
        sumDiag('need-promote-write', sessionKey, e);
        return false;
    }
}
/**
 * 清理待提升记录。
 * @param doneKey 不传 = **整删**（`/new` 换代）；`'file'` = 只清磁盘文件待提升标记；id = 只摘那一项。
 */
export function clearSummaryNeedPromote(dataRoot, sessionKey, sessionId, doneKey) {
    const dir = ctxSummaryDir(dataRoot);
    const prefix = needPromotePrefix(sessionKey, sessionId) + '.';
    try {
        if (!doneKey) {
            for (const n of readdirSync(dir)) {
                if (n.startsWith(prefix))
                    rmSync(join(dir, n), { force: true });
            }
            rmSync(needPromoteLegacyPath(dataRoot, sessionKey, sessionId), { force: true });
            return;
        }
        if (doneKey === 'file') {
            rmSync(needPromoteFilePath(dataRoot, sessionKey, sessionId), { force: true });
            return;
        }
        rmSync(needPromoteItemPath(dataRoot, sessionKey, sessionId, doneKey), { force: true });
    }
    catch (e) {
        sumDiag('need-promote-clear', sessionKey, e);
    }
}
export function clearSessionCompactArtifacts(dataRoot, sessionKey, expectSessionId) {
    clearContextPending(dataRoot, sessionKey, expectSessionId);
    clearUnpromotedSummary(dataRoot, sessionKey, expectSessionId);
    dropReadySummary(dataRoot, sessionKey, expectSessionId);
    clearSummaryNeedPromote(dataRoot, sessionKey, expectSessionId);
}
export function setChannelBridge(b) {
    if (!b)
        return;
    const i = channelBridges.findIndex((x) => x.manager === b.manager);
    if (i >= 0)
        channelBridges[i] = b;
    else
        channelBridges.push(b);
}
export function removeChannelBridge(manager) {
    if (!manager)
        return;
    channelBridges = channelBridges.filter((x) => x.manager !== manager);
}
function channelOf(exec) {
    try {
        const agent = exec.agent;
        const ctx = agent?.ctx;
        if (ctx) {
            const ch = ctx.get('qqChannel');
            if (ch)
                return ch;
            diag('channelOf: agent.ctx 无 qqChannel, 尝试全局桥');
        }
        else {
            diag(`channelOf: 无 agent.ctx (agent=${typeof agent}${agent ? ` keys=${Object.keys(agent).slice(0, 8).join(',')}` : ''})`);
        }
    }
    catch (e) {
        diag(`channelOf: ctx.get 异常 ${e instanceof Error ? e.message : String(e)}, 尝试全局桥`);
    }
    // ⚠️ C类修复(2026-09-11): 多实例下不能直接回退 channelBridges[0](可能是别的实例的桥)。
    //    先按 exec.agent 精确匹配所属实例的桥(不会张冠李戴), 匹配不到才回退第一个。
    if (exec.agent) {
        for (const b of channelBridges) {
            try {
                if (b.manager?.findByAgent(exec.agent))
                    return b;
            }
            catch { /* ignore */ }
        }
    }
    if (channelBridges.length) {
        diag('channelOf: 走全局桥成功');
        return channelBridges[0];
    }
    return undefined;
}
/**
 * 解析"当前执行 agent → 会话 + 通道"(多账号/热更新后 agent 引用可能跨实例或换新对象):
 * ① ctx 通道的 manager 按引用/id 找(findByAgent 已含 id 兜底); ② 找不到→遍历所有实例桥再找。
 */
/**
 * 按 **dataRoot** 找到实例对应的 SessionManager（2026-11-17，CodeRabbit 指出）。
 *
 * 为什么需要它：`sess`（按 agent/sessionId 反查）失败时，原来两条路各自回落到
 * "第一个桥" —— 结果**能力包（caps）选了 A 实例、可见性判断（enabled）选了 B 实例**，
 * 同一个扩展在两处看到不同的 `manager.config`，条件判定给出相反答案。
 *
 * 归一化只在 win32 折叠大小写：POSIX 上 `/srv/Bot` 与 `/srv/bot` 是两个实例。
 */
function normRootPath(s) {
    let p = String(s ?? '');
    const isWin = process.platform === 'win32';
    // ★ 反斜杠归一化**只在 Windows 做**（CodeRabbit）：POSIX 上 `\` 是合法的目录名字符，
    //   `/srv/a\b` 与 `/srv/a/b` 是两个不同目录；无脑替换会让它们撞成同一个实例。
    if (isWin)
        p = p.replace(/[\\/]+/g, '/');
    p = p.replace(/\/+$/, '');
    // ★ 先 resolve 成绝对路径再比（CodeRabbit Major）：`opts.dataRoot` 可能是 `./bot-a`，
    //   而 `manager.dataRoot` 经 `dataRootOf()` 已是绝对路径 —— 不 resolve 永远比不中。
    try {
        if (p)
            p = resolve(p);
    }
    catch { /* 解析失败就用原串 */ }
    // resolve 在 Windows 上可能又吐出反斜杠，这里再折一次；POSIX 不动
    if (isWin)
        p = p.replace(/[\\/]+/g, '/').toLowerCase();
    return p;
}
/** 在已注册实例里找 `dataRoot` 与给定值相同的那个 */
function findManagerByRoot(extRoot) {
    try {
        const want = normRootPath(extRoot);
        if (!want)
            return undefined;
        for (const m of managersOf()) {
            if (normRootPath(m.dataRoot) === want)
                return m;
        }
    }
    catch { /* ignore */ }
    return undefined;
}
function findSessionRec(ch, exec) {
    // ★★ 2026-11-06（主人实测：web 回合里 send_media 一直报「通道未就绪」）：
    //   **根因在这里** —— 原来只按 `findByAgent(exec.agent)` 匹配。
    //   而 `record.agent` 是 **QQ 入站时**创建的那个 agent 实例；web/桌面发起的回合用
    //   宿主自己恢复/新建的 agent（**同一个 sessionId、不同 agent 对象**）⇒ 引用永远对不上
    //   ⇒ 工具拿不到 record ⇒ 什么发不出去。
    //   补一条按 **session.id** 反查：sessionId 是稳定的（`4a2c0243` 那种），跨 agent 实例不变。
    const tryOne = (c) => {
        if (!c?.manager || !exec.agent)
            return undefined;
        const sid0 = String(exec.agent?.session?.id ?? '');
        const byAgent = c.manager.findByAgent(exec.agent);
        if (byAgent)
            return { ch: c, rec: byAgent };
        if (sid0) {
            const bySid = c.manager.findBySessionId(sid0);
            if (bySid) {
                diag(`findSessionRec: 按 sessionId 命中 ${sid0.slice(0, 8)}（agent 引用不同，web 回合常见）`);
                return { ch: c, rec: bySid };
            }
        }
        return undefined;
    };
    if (ch) {
        const r = tryOne(ch);
        if (r)
            return r;
    }
    for (const b of channelBridges) {
        if (b === ch)
            continue;
        const r = tryOne(b);
        if (r)
            return r;
    }
    return undefined;
}
/**
 * 按当前执行 agent 会话归属的账号实例取图库/定时 store(多账号: 各实例 cwd 各库)。
 * 解析优先级: ① findSessionRec(undefined, exec) —— 遍历全部实例桥、按 exec.agent 精确匹配 record
 *             (不会张冠李戴; 旧代码 findSessionRec(channelOf(exec),…) 在 agent 未命中时会错落 primary);
 *            ② channelOf(exec) —— agent.ctx 的 qqChannel(本实例通道), 退而求其次;
 *            ③ 回退 primary 单例库。
 */
function stickerStoreOf(exec) {
    try {
        const s = findSessionRec(undefined, exec);
        if (s) {
            diag(`stickerStoreOf: 按 agent 命中实例 dir=${s.ch.manager.stickerDataDir}`);
            return getStickerStore(s.ch.manager.stickerDataDir);
        }
        const ch = channelOf(exec);
        if (ch) {
            diag(`stickerStoreOf: 走 agent.ctx 通道 dir=${ch.manager.stickerDataDir}`);
            return getStickerStore(ch.manager.stickerDataDir);
        }
    }
    catch (e) {
        diag(`stickerStoreOf: 解析异常 ${e instanceof Error ? e.message : String(e)}`);
    }
    // 回退 primary(2026-09-11 B类: 尽力按 exec 所属实例 ns 取, 避免串到别的实例的库)
    let ns;
    try {
        const s2 = findSessionRec(undefined, exec);
        ns = s2?.ch.manager.settingsNs;
    }
    catch { /* ignore */ }
    diag(`stickerStoreOf: 回退 primary${ns ? ` ns=${ns}` : ''}`);
    return getStickerStore(undefined, undefined, ns);
}
/** 装载本插件时把 qqChannel 一并注入(由 dsh-qqbot setup 提供) */
/**
 * @param opts.dataRoot 本实例的数据根（**显式传**，不要让函数自己去猜）。
 *   ★ 2026-11-06 事故：多实例下 `extRoot` 原来按
 *   `qqCh?.dataRoot || 全局桥[最后一个]?.dataRoot || ctx.cwd || process.cwd()` 解析，
 *   而 `channelBridges` 末尾可能是**另一个实例**的桥 ⇒ 加载了隔壁的数据根
 *   ⇒ 本实例 `.qqbot-extensions/tools` 里那 30 个工具一个都没注册（只剩有 expose 的 5 个）。
 *   调用方（session-manager）知道自己是谁，必须把根传进来。
 * @param opts.cwd 本实例的工作目录（扩展 runner 的 env.cwd）
 */
/**
 * @param opts.config 当前插件配置（2026-11-26，issue #94 加）。
 *   装载方 SessionManager 手里有 `this.config`，沿参数链传进来即可 ——
 *   这样工具可见性判定能读到用户配置，不必去猜或读全局。
 */
export async function apply(ctx, opts) {
    // ★★★ 2026-10-31：记住本插件的 apply ctx —— expose:'all' 的工具必须注册到**这个** ctx 上，
    //   才能和普通扩展工具（下面的 `ctx.tools.register`）处在同一个作用域。
    pluginApplyCtx = ctx;
    const toolsAny = ctx.tools;
    diag(`apply 调用: tools=${typeof toolsAny} register=${typeof toolsAny?.register} ctxKeys=${Object.keys(ctx).slice(0, 12).join(',')}`);
    const sendMediaTool = defineTool({
        name: 'send_media',
        description: '在当前 IM 会话（QQ / 飞书等已接入通道）给对方发送富媒体(图片/语音/视频/文件)。kind=image|voice|video|file；source=本地文件绝对路径 或 http(s) 网址。',
        parameters: {
            kind: { type: 'string', required: true, enum: ['image', 'voice', 'video', 'file'], description: '媒体类型' },
            source: { type: 'string', required: true, description: '本地绝对路径或 http(s) 网址' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [
                { type: 'text', text: v.ok ? '已发送' : `发送失败: ${v.msg}` },
            ],
        },
        async execute(args, exec) {
            const _sess = findSessionRec(channelOf(exec), exec);
            if (!_sess)
                return { ok: false, msg: '未找到当前 IM 会话：可能刚重启或会话已空闲回收 —— 请回到**原来那个**聊天窗口发一条消息激活（群里如需 @ 请先 @ 我；在别的会话发只会新建记录，救不了这条）' };
            const ch = _sess.ch;
            const rec = _sess.rec;
            try {
                const srcOpt = /^https?:\/\//i.test(args.source)
                    ? { url: args.source }
                    : { localPath: args.source };
                // 本地大文件(>=5MB): 走后台任务——SDK 自动分片上传(prepare->parts->complete)耗时较长,
                // 工具立即返回不阻塞回合; 完成后/失败把系统消息写回会话, LLM 下轮自然知晓。
                if (srcOpt.localPath && typeof srcOpt.localPath === 'string') {
                    let big = false;
                    try {
                        big = statSync(srcOpt.localPath).size >= FILE_ASYNC_MIN;
                    }
                    catch {
                        big = false;
                    }
                    if (big && typeof srcOpt.localPath === 'string') {
                        const lp = srcOpt.localPath;
                        const st = statSync(lp);
                        const fname = (lp.split(String.fromCharCode(92)).pop() || '').split('/').pop() || 'file';
                        const seq = ++bgSeq;
                        const agent = rec.agent;
                        void ch.sender.sendMedia(rec.replyTarget, args.kind, { localPath: lp })
                            .then(async (r) => {
                            await notifySession(agent, '[系统] 后台任务 #' + seq + ' 完成：已发送 ' + fname + '(' + fmtMB(st.size) + ')。');
                            if (r && r.id) {
                                try {
                                    const store = getStickerStore(ch.manager.stickerDataDir);
                                    const sid = lookupId(store, lp);
                                    if (sid)
                                        store.markUsed(sid);
                                }
                                catch { /* 统计失败不影响发送 */ }
                            }
                            diag('bgSend #' + seq + ' ok ' + fname);
                        })
                            .catch(async (e) => {
                            const msg = e instanceof Error ? e.message : String(e);
                            await notifySession(agent, '[系统] 后台任务 #' + seq + ' 失败：' + msg + '（未发送完成, 可重试或改用小文件）');
                            diag('bgSend #' + seq + ' fail ' + fname + ': ' + msg);
                        });
                        return { ok: true, msg: '📤 大文件 ' + fname + '(' + fmtMB(st.size) + ') 已提交后台任务 #' + seq + '——分片上传耗时较长, 完成/失败后会有系统消息通知' };
                    }
                }
                const r = await ch.sender.sendMedia(rec.replyTarget, args.kind, srcOpt);
                // 发送成功且是图库里的本地图 → 标记"用过"(升正式区, 不入滚动清理)
                if (r?.id && srcOpt.localPath) {
                    try {
                        const store = getStickerStore(ch.manager.stickerDataDir);
                        const sid = lookupId(store, srcOpt.localPath);
                        if (sid)
                            store.markUsed(sid);
                    }
                    catch { /* 统计失败不影响发送 */ }
                }
                return { ok: true, msg: r?.id ? String(r.id) : '' };
            }
            catch (e) {
                // 表情包闸门拒绝: 明确告知"不要重试", 避免 LLM 换图/反复尝试刷闸
                if (isStickerGateDenied(e)) {
                    return { ok: false, msg: `表情包闸门拦截, 本轮不再尝试发图: ${e.message.replace(/^\[sticker-gate\]\s*/, '')}` };
                }
                return { ok: false, msg: e instanceof Error ? e.message : String(e) };
            }
        },
    });
    const downloadImMediaTool = defineTool({
        name: 'download_im_media',
        description: '按需下载当前官方 IM 会话（飞书 / Telegram / Discord 等）中的文件、视频、语音或未落盘图片到本地。当消息或聊天记录中出现 `im-media:#seq.index` 引用且需要查看/处理该附件时调用，仅限当前会话、自动缓存复用。',
        parameters: {
            ref: { type: 'string', required: true, description: '媒体引用，例如 im-media:#63.1 或 #63.1' },
            filename: { type: 'string', description: '可选：建议保存的文件名（便于保留后缀）' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    ok: { type: 'boolean', required: true },
                    ref: { type: 'string', required: true },
                    localPath: { type: 'string' },
                    filename: { type: 'string' },
                    mime: { type: 'string' },
                    bytes: { type: 'number' },
                    cached: { type: 'boolean' },
                    error: { type: 'string' },
                },
            },
            render: (_a, v) => {
                if (!v.ok)
                    return [{ type: 'text', text: `下载失败 (${v.ref}): ${v.error ?? '未知错误'}` }];
                const sizeStr = typeof v.bytes === 'number'
                    ? (v.bytes >= 1048576 ? `${(v.bytes / 1048576).toFixed(2)}MB` : v.bytes >= 1024 ? `${(v.bytes / 1024).toFixed(1)}KB` : `${v.bytes}B`)
                    : '';
                const meta = [v.mime, sizeStr, v.cached ? '命中本地缓存' : '已下载'].filter(Boolean).join(' · ');
                return [{ type: 'text', text: `本地路径: ${v.localPath}${meta ? `\n(${meta})` : ''}` }];
            },
        },
        async execute(args, exec) {
            const _sess = findSessionRec(channelOf(exec), exec);
            if (!_sess) {
                return { ok: false, ref: String(args.ref ?? ''), error: '未找到当前 IM 会话，请先回到原聊天窗口发一条消息激活' };
            }
            const { ch, rec } = _sess;
            const mgrAny = ch.manager;
            const cfg = mgrAny.config;
            if (!cfg || cfg.transport !== 'official-im') {
                return { ok: false, ref: String(args.ref ?? ''), error: 'download_im_media 仅用于官方 IM 接管会话' };
            }
            const senderAny = ch.sender;
            const platRef = rec.replyTarget?.platformRef;
            const chatKey = String(platRef?.chatKey
                || senderAny.getPeerContext?.(rec.peerId)?.chatKey
                || (cfg.officialSatoriId && rec.peerId ? `${cfg.officialSatoriId}|${rec.peerId}` : '')).trim();
            const imSvc = senderAny.getImService?.()
                ?? rootOf(mgrAny.ctx)?.get?.('im');
            const res = await downloadOfficialImMedia({
                im: imSvc,
                chatKey,
                ref: args.ref,
                dataRoot: dataRootOf(cfg),
                filename: args.filename,
                logger: loggerLike(exec),
                signal: exec.signal,
            });
            if (!res.ok)
                return { ok: false, ref: res.ref, error: res.error };
            return {
                ok: true,
                ref: res.ref,
                localPath: res.localPath,
                filename: res.filename,
                mime: res.mime,
                bytes: res.bytes,
                cached: res.cached,
            };
        },
    });
    const recallTool = defineTool({
        name: 'recall_message',
        description: '撤回本机器人最近发给当前 QQ 会话的消息。index 缺省 1(=最近一条)，2=倒数第 2 条，以此类推。',
        parameters: {
            index: { type: 'integer', description: '要撤的倒数第几条(默认1)' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [
                { type: 'text', text: v.ok ? '已撤回' : `撤回失败: ${v.msg}` },
            ],
        },
        async execute(args, exec) {
            const _sess = findSessionRec(channelOf(exec), exec);
            if (!_sess)
                return { ok: false, msg: '未找到当前 QQ 会话：可能刚重启或会话已空闲回收 —— 请回到**原来那个** QQ 会话发一条消息激活（群里要 @ 我；在别的会话发只会新建记录，救不了这条）' };
            const ch = _sess.ch;
            const rec = _sess.rec;
            const rawIdx = args.index;
            const idx = rawIdx == null || !Number.isFinite(rawIdx) ? 1 : rawIdx;
            try {
                const ok = await ch.sender.recallByIndex(rec.replyTarget, idx);
                return ok ? { ok: true, msg: '' } : { ok: false, msg: `第${idx}条无可撤回消息或已超时` };
            }
            catch (e) {
                return { ok: false, msg: e instanceof Error ? e.message : String(e) };
            }
        },
    });
    const listStickersTool = defineTool({
        name: 'list_stickers',
        // 2026-11-13：只读工具标记为并发安全 —— 宿主 (tools/batch) 会把同一 step 内的多个 safe 调用并行跑
        isConcurrencySafe: () => true,
        description: '(聊天加分项,气氛对就大胆用!)按情绪关键词搜本地表情包库, 挑最贴切的一张用 send_media(kind=image, source=路径) 发出去(一次最多一张); 实在查不到贴切的才回纯文字。',
        parameters: {
            query: { type: 'string', description: '语义关键词(可空=最近收藏; 匹配标签与描述)' },
            tag: { type: 'string', description: '标签过滤(可空)' },
            limit: { type: 'integer', description: '返回条数 1~20(默认 3)' },
            // 2026-11-11：默认输出**精简版**（desc 截 60 字 + 带 id），省 token；
            // 需要完整描述时显式传 verbose=true（外部作者反馈"模型挑图得吃完整 desc，又慢又费 token"）
            verbose: { type: 'boolean', description: '返回完整描述(默认精简,只给前 60 字)' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: {
                    ok: { type: 'boolean', required: true },
                    msg: { type: 'string', required: true },
                    items: {
                        type: 'array', required: true,
                        items: {
                            type: 'object', additionalProperties: false,
                            properties: {
                                id: { type: 'string', required: true },
                                path: { type: 'string', required: true },
                                tags: { type: 'array', required: true, items: { type: 'string' } },
                                desc: { type: 'string', required: true },
                                used: { type: 'integer', required: true },
                                formal: { type: 'boolean', required: true },
                                src: { type: 'string', required: true },
                            },
                        },
                    },
                },
            },
            render: (_a, v) => {
                if (!v.ok)
                    return [{ type: 'text', text: `查询失败: ${v.msg}` }];
                if (v.items.length === 0) {
                    return [{ type: 'text', text: '表情包库中无匹配,不建议发图,只回文字即可' }];
                }
                return v.items.map((it, i) => ({
                    type: 'text',
                    text: `${i + 1}. [${it.tags.length > 0 ? it.tags.join('/') : '未打标'}] 用过${it.used}次${it.desc ? `\n   描述: ${it.desc.slice(0, 120)}` : ''}\n   → ${it.path}`,
                }));
            },
        },
        async execute(args, exec) {
            try {
                const store = stickerStoreOf(exec);
                const limitRaw = args.limit;
                // 默认 3 条(2026-09-12 token 瘦身: 每条含描述+路径, 5 条≈白烧几十 token, 3 条足够挑图)
                const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(20, Math.floor(limitRaw ?? 3))) : 3;
                const hits = store.search({
                    q: args.query ?? '',
                    tag: args.tag ?? '',
                    limit,
                });
                return {
                    ok: true,
                    msg: '',
                    items: hits.map(h => ({
                        id: h.id,
                        path: h.path,
                        tags: h.tags,
                        desc: String(h.desc ?? '').slice(0, args.verbose ? 400 : 60),
                        used: h.useCount,
                        formal: h.layer === 'library',
                        src: h.sourceGroup ?? '',
                    })),
                };
            }
            catch (e) {
                return { ok: false, msg: e instanceof Error ? e.message : String(e), items: [] };
            }
        },
    });
    /** 按 path / id 前缀 / 来源URL 定位条目(list_stickers 的 path、或群消息里那张图的 URL 都行) */
    const lookupId = (store, ref) => {
        const r = (ref ?? '').trim();
        if (!r)
            return undefined;
        const direct = store.get(r);
        if (direct)
            return direct.id;
        if (/^https?:\/\//i.test(r)) {
            const byUrl = store.findBySourceUrl(r);
            if (byUrl)
                return byUrl.id;
        }
        if (r.includes('\\') || r.includes('/')) {
            const hit = store.search({ q: '', limit: 200, includeTrash: true }).find((h) => h.path === r);
            if (hit)
                return hit.id;
        }
        for (const it of store.search({ q: '', limit: 200, includeTrash: true })) {
            if (it.id.startsWith(r))
                return it.id;
        }
        return undefined;
    };
    const tagStickerTool = defineTool({
        name: 'sticker_tag',
        description: '(主动维护)看到值得留的图就收藏+打标(群友发的有梗/好图, 不管这轮发不发): tags=逗号分隔中文短标签(如 爆笑,元气), desc=一句"画面+情绪+适用场合"; 缺标签的图(见 sticker_untagged)也用它补。想省视觉额度可传 vision=false(只对已在库的图打标)。',
        parameters: {
            sticker: { type: 'string', required: true, description: '图片URL 或 本地绝对路径(也可传 list_stickers 返回的路径)' },
            tags: { type: 'string', description: '逗号分隔中文标签,如 开心,元气,打招呼' },
            desc: { type: 'string', description: '一句中文详细描述(画面+情绪+适合场合)' },
            vision: { type: 'boolean', description: '图不在库时是否先识图生成草稿,默认true' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `失败: ${v.msg}` }],
        },
        async execute(args, exec) {
            try {
                const a = args;
                const store = stickerStoreOf(exec);
                const sticker = (a.sticker ?? '').trim();
                if (!sticker)
                    return { ok: false, msg: 'sticker 不能为空' };
                const userTags = (a.tags ?? '').split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
                const userDesc = (a.desc ?? '').trim() || undefined;
                if (!userTags.length && !userDesc && a.vision === false) {
                    return { ok: false, msg: 'tags/desc 至少给一个(或允许 vision 识图生成草稿)' };
                }
                let id = lookupId(store, sticker);
                let created = false;
                if (!id) {
                    if (/^https?:\/\//i.test(sticker)) {
                        const r = await store.capture(sticker, { sourceUrl: sticker }, undefined);
                        if (r.status === 'error')
                            return { ok: false, msg: `下载收藏失败: ${r.error}` };
                        id = r.id;
                        created = r.status === 'new';
                    }
                    else if (existsSync(sticker)) {
                        const r = await store.importLocalFile(sticker); // 2026-09-13 起 async(内部要算感知哈希 dHash)
                        if (r.status === 'error')
                            return { ok: false, msg: `导入失败: ${r.error}` };
                        id = r.id;
                        created = r.status === 'new';
                    }
                    else {
                        return { ok: false, msg: '找不到这张图(图不在库里,且给的不是有效URL/路径)' };
                    }
                }
                const userHas = userTags.length > 0 || !!userDesc;
                if (!created) {
                    // 已在库: 给了内容→部分更新; 没给内容→不覆盖现有, 仅当该图本来空(待整理)才识图补
                    const meta = store.get(id);
                    if (userHas) {
                        store.setDescTags(id, userTags.length ? userTags : undefined, userDesc);
                        store.promote(id); // 主动打标=认可这张图 → 升正式区, 不入自动滚动清理
                        return { ok: true, msg: '已更新标签/描述 ✓(并标记为收藏保留)' };
                    }
                    if (meta?.needsDescribe && a.vision !== false) {
                        try {
                            const p = store.pathOf(id);
                            if (p) {
                                const draft = await autoTagImage(p, '');
                                if (draft) {
                                    store.setDescTags(id, draft.tags, draft.desc);
                                    return { ok: true, msg: `该图原无标签/描述,已识图补标: [${draft.tags.join('/')}]` };
                                }
                            }
                        }
                        catch { /* 草稿失败则提示用户手填 */ }
                        return { ok: true, msg: '该图原无标签/描述,识图失败,请传 tags/desc 手动补' };
                    }
                    const cur = store.get(id);
                    return {
                        ok: true,
                        msg: `该图已在库里(标签: ${(cur?.tags ?? []).join('/') || '无'}${cur?.desc ? `; 描述: ${cur.desc.slice(0, 60)}` : ''})。想改请传 tags/desc`,
                    };
                }
                // 新收藏: 识图草稿(默认) + 用户内容覆盖
                let t = userTags.length ? userTags : undefined;
                let d = userDesc;
                const needDraft = !t && !d;
                if (needDraft && a.vision !== false) {
                    try {
                        const p = store.pathOf(id);
                        if (p) {
                            const draft = await autoTagImage(p, '');
                            if (draft) {
                                t = draft.tags;
                                d = draft.desc;
                            }
                        }
                    }
                    catch { /* 草稿失败则留待整理 */ }
                }
                if (t || d)
                    store.setDescTags(id, t, d);
                store.promote(id); // 主动收藏 → 正式区(不参与自动滚动清理)
                const tagsShown = (t ?? []).join('/') || '无';
                return { ok: true, msg: `已收藏并打标 [${tagsShown}]` };
            }
            catch (e) {
                return { ok: false, msg: e instanceof Error ? e.message : String(e) };
            }
        },
    });
    const deleteStickerTool = defineTool({
        name: 'sticker_delete',
        description: '把表情包库里的某张图送进回收站(30天后自动清,期间可用 sticker_restore 找回)。当这张图不合适/不想要/发出去被嫌弃时用。sticker=那张图的本地路径(来自 list_stickers)或群图URL。',
        parameters: {
            sticker: { type: 'string', required: true, description: '要操作的图: list_stickers 查到的本地路径 / 或当时群消息里那张图的图片URL' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? '已送回收站(30天内可找回)' : `失败: ${v.msg}` }],
        },
        async execute(args, exec) {
            try {
                const store = stickerStoreOf(exec);
                const id = lookupId(store, args.sticker ?? '');
                if (!id)
                    return { ok: false, msg: '找不到这张图(请先用 list_stickers 拿到准确 path)' };
                store.markTrash(id);
                return { ok: true, msg: '' };
            }
            catch (e) {
                return { ok: false, msg: e instanceof Error ? e.message : String(e) };
            }
        },
    });
    const restoreStickerTool = defineTool({
        name: 'sticker_restore',
        description: '从回收站找回一张图(取消删除)。sticker=回收站里那张图的路径或URL。',
        parameters: {
            sticker: { type: 'string', required: true, description: '回收站中那张图的路径或URL' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? '已找回 ✓' : `失败: ${v.msg}` }],
        },
        async execute(args, exec) {
            try {
                const store = stickerStoreOf(exec);
                const id = lookupId(store, args.sticker ?? '');
                if (!id)
                    return { ok: false, msg: '找不到(请确认在回收站且路径准确)' };
                store.restore(id);
                return { ok: true, msg: '' };
            }
            catch (e) {
                return { ok: false, msg: e instanceof Error ? e.message : String(e) };
            }
        },
    });
    const statsStickerTool = defineTool({
        name: 'sticker_stats',
        // 2026-11-13：只读工具标记为并发安全 —— 宿主 (tools/batch) 会把同一 step 内的多个 safe 调用并行跑
        isConcurrencySafe: () => true,
        description: '查看表情包库概况(总数/各分区/未打标数/占用)。想了解库存或准备整理时用: 若"未打标"数大于0, 接着用 sticker_untagged 翻出未整理图并 sticker_tag 补标, 保持弹药库好用。',
        parameters: {},
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.msg }],
        },
        async execute(_args, exec) {
            try {
                const s = stickerStoreOf(exec).stats();
                const mb = (s.totalBytes / 1024 / 1024).toFixed(1);
                return {
                    ok: true,
                    msg: `表情包库: 共${s.total}张(候选${s.candidate}/正式${s.library}/回收站${s.trash}/负${s.negative}), 未打标${s.untagged}张, 占用${mb}MB`,
                };
            }
            catch (e) {
                return { ok: false, msg: e instanceof Error ? e.message : String(e) };
            }
        },
    });
    const untaggedStickerTool = defineTool({
        name: 'sticker_untagged',
        // 2026-11-13：只读工具标记为并发安全 —— 宿主 (tools/batch) 会把同一 step 内的多个 safe 调用并行跑
        isConcurrencySafe: () => true,
        description: '(日常整理巡检,AI应主动做)列出表情包库里还没整理完的图(缺标签或缺介绍)。群里没活/或想维护图库时先调它(也可先 sticker_stats 看有没有未打标), 发现有图就逐张用 sticker_tag 补标签和一句描述; 库越干净, list_stickers 搜图越准。参数 a: 1=全部(候选+收藏) 2=只看收藏(正式文件夹)。可选 limit(每批条数, 默认20, 上限100)、offset(跳过前N条, 翻页用)。',
        parameters: {
            a: { type: 'integer', enum: [1, 2], required: true, description: '1=查全部 2=只查收藏文件夹(正式)' },
            limit: { type: 'integer', description: '每批返回条数(1-100, 默认20)' },
            offset: { type: 'integer', description: '跳过前 N 条(翻页用, 默认0)' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.msg }],
        },
        async execute(args, exec) {
            try {
                const store = stickerStoreOf(exec);
                const onlyLibrary = args.a === 2;
                const limit = Math.min(100, Math.max(1, Math.floor(args.limit ?? 20)));
                const offset = Math.max(0, Math.floor(args.offset ?? 0));
                // untagged 查询语义=标签与介绍都空; 这里要"缺任一即算未整理", 故全量取回后过滤
                const all = store.queryAll({ layer: onlyLibrary ? 'library' : undefined, q: undefined, untagged: false, includeTrash: false });
                const miss = all.filter((it) => it.layer !== 'negative' && ((!it.tags || it.tags.length === 0) || !it.desc));
                const total = miss.length;
                const end = Math.min(total, offset + limit);
                const page = miss.slice(offset, end);
                const lines = page.map((it, i) => {
                    const lackTag = !it.tags || it.tags.length === 0;
                    const lackDesc = !it.desc;
                    const lack = lackTag && lackDesc ? '缺标签+介绍' : lackTag ? '缺标签' : '缺介绍';
                    return `${offset + i + 1}. [${it.layer === 'library' ? '收藏' : '候选'}] ${lack} ${it.path || ''}`;
                });
                const scopeTxt = onlyLibrary ? '收藏文件夹' : '全部(候选+收藏)';
                const more = total > end ? `\n(还有 ${total - end} 张, 想看更多请传 offset=${end} 继续翻页)` : '';
                return {
                    ok: true,
                    msg: total === 0
                        ? `🎉 ${scopeTxt}里的图都整理好了(都带标签和介绍)`
                        : `未整理完的图(${scopeTxt}): 共 ${total} 张, 显示第 ${offset + 1}-${end} 张:\n${lines.join('\n')}${more}\n想补的用 sticker_tag 打标/写介绍(图路径就是上面返回的)。`,
                };
            }
            catch (e) {
                return { ok: false, msg: e instanceof Error ? e.message : String(e) };
            }
        },
    });
    const scheduleTimerTool = defineTool({
        name: 'schedule_timer',
        description: '给自己(当前 QQ 会话)安排定时任务: 到点后系统会把 prompt 作为新消息注入本会话, 你会带着上下文处理并回复到 QQ。kind=once(一次性, 默认)或 daily(每天固定时刻)。once 用 seconds(N 秒后, ≥30) 或 atTime(今天 HH:MM, 已过则明天); daily 必填 atTime(HH:MM)。seconds 与 atTime 至少给一个。同一会话同一时刻的每日任务不要重复建。',
        parameters: {
            kind: { type: 'string', enum: ['once', 'daily'], description: 'once=一次性(默认); daily=每天固定时刻' },
            seconds: { type: 'integer', description: '多少秒后触发(仅 once; ≥30)' },
            atTime: { type: 'string', description: '几点几分 24h 制 HH:MM(如 08:30; once 且无 seconds 时=今天该点已过则明天; daily 必填)' },
            prompt: { type: 'string', required: true, description: '到点后注入本会话的提示内容(≤800字), 写清要你做什么' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `定时失败: ${v.msg}` }],
        },
        async execute(args, exec) {
            const _sess = findSessionRec(channelOf(exec), exec);
            if (!_sess)
                return { ok: false, msg: '未找到当前 QQ 会话：可能刚重启或会话已空闲回收 —— 请回到**原来那个** QQ 会话发一条消息激活（群里要 @ 我；在别的会话发只会新建记录，救不了这条）' };
            const ch = _sess.ch;
            const rec = _sess.rec;
            try {
                const store = getScheduleStore(ch.manager.scheduleDataDir);
                const r = store.add({
                    kind: args.kind ?? undefined,
                    scope: rec.scope,
                    peerId: rec.peerId,
                    seconds: args.seconds,
                    atTime: args.atTime,
                    prompt: args.prompt,
                });
                if (!r.ok || !r.id)
                    return { ok: false, msg: r.error ?? '创建失败' };
                const job = store.get(r.id);
                let whenDesc = '';
                if (job) {
                    if (job.kind === 'daily') {
                        whenDesc = `每天 ${job.atTime}`;
                    }
                    else {
                        const nf = store.nextFireAt(job);
                        whenDesc = nf ? new Date(nf).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '稍后';
                    }
                }
                return { ok: true, msg: `✅ 已创建${job?.kind === 'daily' ? '每日' : '一次性'}定时任务(id=${r.id}, ${whenDesc}触发)。到点我会自动收到提示并处理。可用 schedule_cancel 查看/取消。` };
            }
            catch (e) {
                return { ok: false, msg: e instanceof Error ? e.message : String(e) };
            }
        },
    });
    const scheduleCancelTool = defineTool({
        name: 'schedule_cancel',
        description: '取消/删除当前会话的定时任务。不带 id 调用会列出本会话全部定时任务(id+时间+内容)供挑选; 带 id 则删除该任务。',
        parameters: {
            id: { type: 'string', description: '要删除的任务 id(不填=列出本会话所有定时任务)' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.msg }],
        },
        async execute(args, exec) {
            const _sess = findSessionRec(channelOf(exec), exec);
            if (!_sess)
                return { ok: false, msg: '未找到当前 QQ 会话：可能刚重启或会话已空闲回收 —— 请回到**原来那个** QQ 会话发一条消息激活（群里要 @ 我；在别的会话发只会新建记录，救不了这条）' };
            const ch = _sess.ch;
            const rec = _sess.rec;
            const store = getScheduleStore(ch.manager.scheduleDataDir);
            if (!args.id) {
                const mine = store.list().filter(j => j.scope === rec.scope && j.peerId === rec.peerId);
                if (mine.length === 0)
                    return { ok: true, msg: '本会话暂无定时任务。' };
                const lines = mine.map(j => {
                    const when = j.kind === 'daily'
                        ? `每天 ${j.atTime}`
                        : j.dueAt
                            ? new Date(j.dueAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
                            : '';
                    return `- id=${j.id} ${j.kind === 'daily' ? '每日' : '一次性'} ${when}${j.enabled ? '' : ' [已停用]'} | ${(j.prompt ?? '').slice(0, 60)}`;
                });
                return { ok: true, msg: `本会话定时任务共 ${mine.length} 条:\n${lines.join('\n')}\n要删除哪条, 请带对应 id 再调用 schedule_cancel。` };
            }
            const job = store.get(args.id);
            if (!job || job.scope !== rec.scope || job.peerId !== rec.peerId) {
                return { ok: false, msg: `任务 ${args.id} 不存在或不属于本会话` };
            }
            store.remove(args.id);
            return { ok: true, msg: `🗑️ 已删除定时任务 ${args.id}` };
        },
    });
    // text_wait: 分条连发的「停顿」工具（2026-12-05 主人定，原 text_break 退役）——
    //   机制没变：每次工具调用都会结束当前 assistant message ⇒ 正文被切成独立的一条条消息。
    //   变的是语义和参数：从「随便填个占位、纯打断」改成「等 N 毫秒再返回」，于是
    //     ① 模型不用再"先打点、后开口"（issue #122 里 47/47 次空正文前置的诱因之一）；
    //     ② QQ 上真的会有间隔，像真人说一段、停一下、再说下一段；
    //     ③ 参数只有一个数字，没有"随便填"的歧义。
    //   ⚠️ 它仍然是工具调用（工具块照样会收尾），所以 #122 建议的「出站清洗协议残尾」仍要做。
    //   ⚠️ 数量不限制: 连发条数由「出站方式」控制(适配主动默认=同一条入站消息前5条被动回复、
    //     第6条起自动转主动), 工具本身无 5 条限制; 5 条上限是旧「被动回复同一 msg」的 QQ 限制。
    const textWaitTool = defineTool({
        name: 'text_wait',
        description: '分条连发的「停顿」：先写一段正文，再调用本工具（ms=停顿毫秒数），等它返回后继续写下一段 —— 对方会先收到上一段，隔一会儿再收到下一段。⚠️ 正文还没写时不要调用它（那等于"还没开口先停一下"，会把这一轮该说的话挤丢）；一次回复最多用 2~3 次，常用 600~1500ms。',
        parameters: {
            // ⚠️ 2026-12-05（子代理审查）：原来写 `required: true`，但宿主在 execute 之前就会校验参数 ——
            //   缺必填直接判 INVALID_ARGS，`clampTextWaitMs` 的"默认 800"分支在生产路径上**永远到不了**。
            //   改成可选（定义类型里 required 只允许字面量 true，所以**省略字段**即"可选"）：
            //   模型偶尔漏参数时按 800ms 走，而不是整条工具调用失败。
            ms: { type: 'number', description: '停顿毫秒数：常用 600~1500；允许 200~5000，超出会被夹到边界；不填默认 800' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true } },
            },
            // ⚠️ 2026-09-30 修: render 空文本 → 空 tool_result → DeepSeek 400 INVALID_REQUEST
            render: () => [{ type: 'text', text: '·' }],
        },
        async execute(args, exec) {
            const ms = clampTextWaitMs(args.ms);
            await new Promise((resolve) => {
                const signal = exec?.signal;
                let timer;
                // ★ 2026-12-05（外部审查 P2）：正常到点时**必须摘掉 abort 监听** ——
                //   宿主在 caller === wrapper 时直接把回合级 signal 透传进来（不复制、dispose 是空函数），
                //   不摘的话每次 text_wait 都会在同一条 signal 上叠一个闭包。
                const finish = () => {
                    if (timer !== undefined)
                        clearTimeout(timer);
                    timer = undefined;
                    try {
                        signal?.removeEventListener('abort', onAbort);
                    }
                    catch { /* ignore */ }
                    resolve();
                };
                // 回合被 abort（用户发新消息 / reply_gate）时就立刻收手，别把回合拖在那儿。
                const onAbort = () => { finish(); };
                timer = setTimeout(finish, ms);
                if (!signal)
                    return;
                if (signal.aborted) {
                    finish();
                    return;
                }
                signal.addEventListener('abort', onAbort, { once: true });
            });
            return { ok: true };
        },
    });
    // reply_gate: 回复闸门(实验, 2026-09-05, 主人设想: 让 AI"自主判定要不要回", 判定不吃瓜时由宿主硬终止回合,
    // 实现"真·静默吃瓜"。机制参考 dsh-task-control: agent.cancel({kind:'user'},{keepInbox:true}) 立即切断当前回合输出)。
    // ⚠️ 描述只讲"什么时候该用它"和两个分支的效果, 不给具体场景规则(写死规则会导致静默率过高)。
    const replyGateTool = defineTool({
        name: 'reply_gate',
        // ★ 2026-10-29（主人定，纠正旧语义）：这是**"闭嘴"开关，不是"开口"开关**。
        //   旧描述写「开始回复前先调用它」，但实测模型根本不会每轮都调（该回的轮次它直接回了）——
        //   说明"每轮都要调用"既做不到、也不必要；真正必须的是**每轮都要判断**。
        //   ⇒ 描述改成「判断要回就直接回、不用调；判断不该说话才调用」，顺带消掉 issue #28 的结构问题：
        //     回复路径上不再多一条工具回执，上下文末尾仍是群友那句话。
        description: '回复闸门（**只在你不回复时**才调用）: 每轮先自己判断"这一轮该不该说话"——判断要回，就**直接回复**，不要调用本工具; 判断这一轮不该说话(没@你、话题与你无关、没必要插嘴)，就调用它传 reply:false，本回合立即静默终止，你不会再输出任何内容(这条消息就像没发生过)。默认行为是"正常回复"，所以不调用它 = 照常说话。' +
            '\n✅ **收到 reply:false 后，你会看到一条 `tool call aborted` 之类的"报错" —— 那正是「静默成功」本身**（本工具就是靠中断输出实现的，设计如此），不是工具坏了、也不是调用失败。看到它请直接收手，什么都不用做、也不用重试。' +
            '\n⛔ **不要为了"想安静"去动别的开关**（例如把出站模式切成 silent/静默）：那会影响**后续所有回合**，而你要的只是"这一轮别说话"。要静默，只走本工具。' +
            '\n⚠️ 传 reply:false 后**不要再调用任何工具**(包括记笔记、记喜好、发表情包): 本回合已经关闭, 那些调用会被直接中止 —— 想记录的话, 留到下一次开口的回合里做。' +
            '\n🚫 **私聊(c2c)里、或被 @ 时，永远不要调用本工具**：私聊是主人一对一找你说话，静默等于不回话；被 @ 是明确在叫你。这两种情况直接回，闸门只用于群里「旁观」的回合。' +
            '\n⚠️ **reply 语义只看布尔值**：reply:false = 这一轮静默；reply:true = 继续回复。reason 必须与 reply 一致 —— 如果 reason 里明确写着"该回/必须回/需要回"，就不要传 reply:false；而「不需要回复」「已经有群友回答了」这类是**否定/已答语境**，传 reply:false 是**对的**，不会被拦。',
        parameters: {
            reply: { type: 'boolean', required: true, description: 'false=静默终止本回合(不再输出任何内容); true=正常继续(一般用不到 —— 想说话就直接说, 不必调本工具)' },
            reason: { type: 'string', required: true, description: '为什么这一轮不说话, 如"未@且话题无关" / "只是别人在聊天" / "已经问过她了"' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: {
                    ok: { type: 'boolean', required: true },
                    stopped: { type: 'boolean', required: true },
                    note: { type: 'string', description: '被私聊拦下时的回执说明（此时 stopped=false，本回合照常开口）' },
                },
            },
            render: (_a, v) => [
                { type: 'text', text: v.note ? String(v.note) : v.stopped
                        ? '(已静默: 本回合终止, 不再回复)'
                        // ★ 2026-10-29（issue #28）：原来是「(继续回复)」—— 括号舞台提示体，天然被读成"接着演"，
                        //   而闸门把回合劈成两段后，待回的那条消息已被挤到上下文中间，末尾只剩这句提示 ⇒
                        //   模型最省力的行为就是**续写聊天记录 / 代写群友台词**。这里把输出契约直接写进回执。
                        : '(闸门已开：只写你自己这一条要发的话 —— 不要替群友写台词、不要输出 [昵称] 形式的对话行、不要续写后面的对话)' },
            ],
        },
        async execute(args, exec) {
            if (args.reply === false) {
                let sessionKey = '';
                try {
                    sessionKey = (await resolveCtxMemoEnv(exec))?.sessionKey ?? '';
                }
                catch { /* ignore */ }
                // ★ 2026-11-27（实测事故）：私聊里闸门恒开 —— 私聊是主人一对一找它说话，静默等于不回话。
                //   本地 27B 在无思考档位下会把本工具当成"开口开关"，连传 reply:false（reason 里却写着"要回复"），
                //   cancel 掉整个回合 ⇒ 用户只看到 tool call aborted、一个字都没收到（11-27 夜里连续复现）。
                //   所以在真正取消之前先判会话类型：c2c 一律放行（stopped:false + 回执说清楚），不 cancel。
                // ⚠️ c2c 判定要**与出站侧同源**（那边用 `record.scope`）：只嗅 sessionKey 字符串不够稳 ——
                //   `resolveCtxMemoEnv` 拿不到时会回空串，而 `''.includes(':c2c:') === false`
                //   ⇒ 私聊被当成群聊 ⇒ 照旧 cancel（本 bug 原样复活）。所以优先取记录里的 scope。
                let scopeOfSession = '';
                try {
                    const gotOf = findSessionRec(channelOf(exec), exec);
                    scopeOfSession = String(gotOf?.rec?.scope ?? '');
                }
                catch { /* ignore */ }
                const isC2c = scopeOfSession === 'c2c' || (!!sessionKey && sessionKey.includes(':c2c:'));
                if (isC2c) {
                    return { ok: true, stopped: false, note: '(私聊必须开口：闸门在私聊恒开 —— 直接写你要说的那句话，不要静默)' };
                }
                // ★ 2026-11-28（实测事故）：小傻龙群里 @ 提问，模型传 reply:false 且 reason="用户直接@我提问，需要回复"，
                //   闸门照单 cancel ⇒ turn/end aborted(hook reply_gate: 本轮静默)，用户只看到 tool call aborted。
                //   这是 27B 无思考档位下的布尔语义反转：reason 说要回，reply 却传了 false。
                //   命中矛盾时不 cancel，返回明确回执让模型直接开口；正常静默仍走原 cancel 路径。
                //   ⚠️ 判定**不能**按"整串里有没有某几个词"—— 否定是**分句局部**的：
                //      「未@我，不需要回复」「已经有群友回答了」都是正常静默，
                //      而「群友已经@我了，必须回复」是矛盾 —— 三者都含"已经/回答"类词，
                //      只有**逐处就近判否定**才分得开（见 shared/reply-gate-reason.ts）。
                const reason = typeof args.reason === 'string' ? args.reason : '';
                // ⚠️ 判定收在 `shared/reply-gate-reason.ts` —— 与 outbound 的出站静默**共用一份**，
                //   别在这里再写一条正则（两处不同步就是"工具放行了、出站还在静默"这类怪象）。
                //   否定 / 已答语境优先：「未@我，不需要回复」「已经有群友回答了」都**不算**矛盾。
                if (isContradictoryReplyFalse(reason)) {
                    return { ok: true, stopped: false, note: '(自相矛盾：reason 说要回复却传 reply=false —— 直接写你要说的那句话，不要再调本工具，也不要静默)' };
                }
                try {
                    const agent = exec.agent;
                    if (agent && typeof agent.cancel === 'function') {
                        // ★ 2026-11-23（主人实测）：原来用 `{kind:'user'}` —— 宿主会把它当成**用户主动取消**，
                        //   界面显示"已停止"，并且此后该会话的入站容易被标成"(插话)"（与别的会话在思考的时间重合，
                        //   看起来像串会话）。语义上我们只是"插件判定本轮不开口"，用 hook 取消才准确。
                        agent.cancel({ kind: 'hook', reason: 'reply_gate: 本轮静默' }, { keepInbox: true });
                    }
                }
                catch {
                    /* cancel 抛错也按静默处理 */
                }
                return { ok: true, stopped: true };
            }
            return { ok: true, stopped: false };
        },
    });
    // outbound_mode: 出站模式开关(2026-09-07, 主人定) —— 让 AI 自己决定三档(不含 nothink!)
    // ⚠️ 安全边界: nothink(完全不思考)禁止 AI 自切(防锁死, 主人只能在设置页配; 唤醒走 /outmode 斜杠)。
    // 切换走 outbound-mode-switch 注册表 → live 热生效 + settings 持久化 → dock/设置一致。
    const outboundModeTool = defineTool({
        name: 'outbound_mode',
        description: '出站模式开关(自己决定, 热更新不用重启): adaptive=适配主动(默认: 真人消息前5条带引用、连发自动转独立消息不被QQ吞); detail=详细主动(聊天同 adaptive, 额外把工具调用/工具结果也推到QQ —— 主人要看进度时用, 消息会变多, 用完切回); passive=被动(始终回最后一条, 连发约4~5条后被QQ吞); silent=完全不出站(照常思考但不发, 潜水观察)。nothink 那档只能主人在设置页配。' +
            '\n怎么选: 正常聊天/被@→adaptive · 主人要看工具进度→detail · 想保持引用感→passive · 判断不该在群里说话→silent',
        parameters: {
            mode: { type: 'string', required: true, enum: ['adaptive', 'detail', 'passive', 'silent'], description: '目标模式: adaptive(默认推荐) / detail(详细主动: 连工具调用一起推) / passive / silent' },
            reason: { type: 'string', required: true, description: '为什么切到这档(简短理由)' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true }, mode: { type: 'string', required: true } },
            },
            render: (_a, v) => [
                { type: 'text', text: v.ok ? `(出站模式 → ${v.mode})` : `切换失败: ${v.msg}` },
            ],
        },
        async execute(args, exec) {
            if (args.mode !== 'adaptive' && args.mode !== 'detail' && args.mode !== 'passive' && args.mode !== 'silent') {
                return { ok: false, msg: '只允许 adaptive/detail/passive/silent(nothink 需主人在设置页配置)', mode: String(args.mode ?? '') };
            }
            // 多实例修复(2026-09-11): 按当前会话所属实例(ns)切换 —— 原全局单例 writer 会被多实例覆盖,
            // 导致切到别的实例的 config(dock 显示与实际不符)。
            let ns;
            try {
                const _sess0 = findSessionRec(channelOf(exec), exec);
                ns = _sess0?.ch.manager.settingsNs;
            }
            catch { /* 解析失败则交给 switchOutboundMode 单实例兜底 */ }
            const r = await switchOutboundMode(args.mode, ns);
            if (!r.ok)
                return { ok: false, msg: r.msg, mode: r.mode };
            // 切换成功后用 bot 直发确认消息(绕过出站路由): 即使切到 silent(不出站)/被动,
            // 主人也一定能收到"模式已切换"的通知(与 send_media 同款工具直发通道, 不受 outboundMode 拦截)。
            const MODE_LABEL = {
                adaptive: '适配主动(推荐默认): 真人消息前5条带引用回你, 连发自动转独立消息',
                detail: '详细主动: 聊天同适配主动, 额外把工具调用/工具结果也推给你(看进度用)',
                passive: '被动: 始终回复你那条(连发约4~5条后被QQ吞)',
                silent: '完全不出站: 照常思考但这条回复不发出(潜水观察用; web上仍可对话)',
            };
            try {
                const _sess = findSessionRec(channelOf(exec), exec);
                if (_sess) {
                    const confirm = `⇄ 出站模式已切换: **${r.mode}**\n${MODE_LABEL[r.mode] ?? ''}\n(由 outbound_mode 工具切换, bot 直发确认)`;
                    await _sess.ch.sender.sendMarkdown(_sess.rec.replyTarget, confirm);
                }
            }
            catch (err) {
                diag(`outbound_mode 确认消息直发失败: ${err instanceof Error ? err.message : String(err)}`);
            }
            return { ok: true, msg: r.msg, mode: r.mode };
        },
    });
    // ── QQ 群管理工具组(2026-09-05, P2; 依赖 config.groupAdmin.enabled + 机器人=群管理员) ──
    // 危险写操作(审批/禁言)仅按主人指示执行(工具描述写死约束); owners 白名单接入留待后续,
    // 官方未开放能力(踢人/成员列表)由 client FEATURE_GATES 返回人话, 不在本层重复。
    // 目标群解析(2026-09-05 主人定): QQ 群会话 → 当前群; web/非群会话 → config.groupAdmin.manageGroup
    // ("对话里管一个群"不依赖会话形态; 多群管理走设置 UI⑥ P3)。
    // ⚠️ 升级 0.1.2-rc.1 后补强(2026-09-05): web 直连 agent 可能不在 SessionManager 会话表里,
    //    findSessionRec 失败 → 旧逻辑直接 return undefined, manageGroup 兜底形同虚设。
    //    改为: 找不到会话也回退到全局桥 manager(groupAdmin.enabled 且 manageGroup 非空即可用)。
    function groupAdminOf(exec) {
        try {
            const s = findSessionRec(channelOf(exec), exec);
            if (s) {
                const client = s.ch.manager.groupAdmin;
                if (!client)
                    return undefined;
                // 2026-10-20 修(主人定)：群工具**不该让人传 gid** —— 默认就该是"当前会话所在的群"。
                //   优先用会话自己的 peerId（= 入站 group openid，最可靠）；
                //   replyTarget 只是"最近一次出站目标"，发过一次别的群就会被带歪（实测踩过）。
                const peer = String(s.rec.peerId ?? '').trim();
                const t = s.rec.replyTarget;
                const gid = peer
                    || (t && t.scope === 'group' ? t.targetId : undefined)
                    || s.ch.manager.manageGroup
                    || undefined;
                return { client, gid };
            }
            // 会话表无此 agent(web 直连等): 遍历全局桥, 找第一个"群管理开启 + 配了 manageGroup"的实例
            for (const b of channelBridges) {
                try {
                    const client = b.manager.groupAdmin;
                    if (!client)
                        continue;
                    const mg = b.manager.manageGroup;
                    if (mg)
                        return { client, gid: mg };
                }
                catch { /* 跳过坏桥 */ }
            }
            return undefined;
        }
        catch {
            return undefined;
        }
    }
    const listJoinRequestsTool = defineTool({
        name: 'group_join_requests',
        // 2026-11-13：只读工具标记为并发安全 —— 宿主 (tools/batch) 会把同一 step 内的多个 safe 调用并行跑
        isConcurrencySafe: () => true,
        description: '群管理(读): 看待审批入群申请(**默认只给本页 5 条**, 用 page 翻页; 同一人重复申请只留最新)。传 gid 可查指定群, 不填=当前群/manageGroup。仅主人要求时调用; 需开启"QQ群管理"且机器人为群管理员。跨群审批请显式带 gid。' +
            '\n示例: {gid:"<群openid>"} · {gid:"<群openid>", page:2} · {limit:20 看全}',
        parameters: {
            gid: { type: 'string', description: '目标群 openid(可选)。不填=当前会话群或 manageGroup' },
            page: { type: 'integer', description: '第几页(默认 1)' },
            limit: { type: 'integer', description: '本页条数 1~20(默认 5; 要一次看全可传 20)' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `失败: ${v.msg}` }],
        },
        async execute(args, exec) {
            const ga = groupAdminOf(exec);
            if (!ga)
                return { ok: false, msg: '群管理未开启(设置→QQ群管理)或非群会话' };
            const gid = args.gid || ga.gid;
            if (!gid)
                return { ok: false, msg: '当前不是群会话且未指定 gid, 无法确定目标群' };
            const r = await ga.client.listJoinRequests(gid);
            if (!r.ok)
                return { ok: false, msg: r.err.human };
            // 补群名(官方 info 接口, 失败不阻断)
            let gname = '';
            try {
                const gi = await ga.client.getGroupInfo(gid);
                if (gi.ok && gi.data?.group_name)
                    gname = gi.data.group_name;
            }
            catch { /* 群名失败不影响 */ }
            const raw = r.data.list;
            if (raw.length === 0)
                return { ok: true, msg: `当前没有待审批的入群申请 ✓(群 ${gname ? `「${gname}」` : ''}${gid})` };
            // 去重(2026-09-12 主人要求): 同一人反复申请只留**最新**一条 —— 官方列表按时间倒序, 故首次出现即最新
            const seen = new Set();
            const list = raw.filter((j) => {
                const key = String(j.member_openid ?? '');
                if (key === '' || seen.has(key))
                    return false;
                seen.add(key);
                return true;
            });
            // 分页(2026-09-12 token 瘦身): 默认只回 5 条, 其余用 page 翻
            const lim = Math.max(1, Math.min(20, Math.round(Number(args.limit)) || 5));
            const totalPages = Math.max(1, Math.ceil(list.length / lim));
            const page = Math.min(Math.max(1, Math.round(Number(args.page)) || 1), totalPages);
            const start = (page - 1) * lim;
            const slice = list.slice(start, start + lim);
            const head = `入群申请 共 ${raw.length} 条(去重后 ${list.length} 条 · 第 ${page}/${totalPages} 页 · 每页 ${lim} 条) 群 ${gname ? `「${gname}」` : ''}${gid}:`;
            const lines = slice.map((j, i) => `${start + i + 1}. ${j.username ?? '?'} (${j.member_openid}) 来源:${j.apply_source ?? '?'} 验证:${verifyHuman(j.verify_info) || '-'}${j.risk_tips ? ` ⚠️${j.risk_tips}` : ''}`);
            const more = list.length > start + slice.length ? `\n（还有 ${list.length - start - slice.length} 条 → 再调本工具传 page=${page + 1}）` : '';
            return { ok: true, msg: `${head}\n${lines.join('\n')}${more}` };
        },
    });
    const approveJoinTool = defineTool({
        name: 'group_approve_join',
        description: '群管理(写,危险): 审批入群申请(approve 放行 / decline 拒绝可带理由), 支持批量 member_openids。仅主人明确要求时调用; 调用前先用 group_join_requests 核对申请人。⚠️跨群审批务必显式传 gid(不传=当前会话所在群, 会批错群)。' +
            '\n示例: {gid:"<群openid>", member_openids:["<id1>","<id2>"], op:"approve", reason:"-"} · 拒绝: op:"decline", reason:"答非所问"',
        parameters: {
            gid: { type: 'string', description: '目标群 openid(可选)。不填=当前会话群或 manageGroup; 填了则审批指定群的申请' },
            member_openids: { type: 'array', description: '批量审批: 申请人 member_openid 数组(来自 group_join_requests), 一次批多人' },
            member_openid: { type: 'string', description: '单个申请人 member_openid(批量时可不填)' },
            op: { type: 'string', required: true, enum: ['approve', 'decline'], description: 'approve 放行 / decline 拒绝' },
            reason: { type: 'string', required: true, description: '拒绝理由(decline 时填; approve 或不需要可填 "-")' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `失败: ${v.msg}` }],
        },
        async execute(args, exec) {
            const ga = groupAdminOf(exec);
            if (!ga)
                return { ok: false, msg: '群管理未开启或非群会话' };
            const gid = args.gid || ga.gid;
            if (!gid)
                return { ok: false, msg: '当前不是群会话且未指定 gid' };
            const targets = Array.isArray(args.member_openids) && args.member_openids.length
                ? args.member_openids
                : (args.member_openid ? [args.member_openid] : []);
            if (targets.length === 0)
                return { ok: false, msg: '请提供要审批的 member_openid(可多个)' };
            // join_request_id 官方审批必填(缺省报 40103007): 先拉列表按 member_openid 匹配自动补上
            const listR = await ga.client.listJoinRequests(gid);
            if (!listR.ok)
                return { ok: false, msg: listR.err.human };
            const list = listR.data.list ?? [];
            const results = [];
            let failed = 0;
            for (const midRaw of targets) {
                const mid = String(midRaw);
                const found = list.find((j) => j.member_openid === mid);
                const r = await ga.client.approveJoinRequest(gid, mid, args.op, {
                    ...(found ? { join_request_id: String(found.join_request_id ?? '') } : {}),
                    ...(args.op === 'decline' && String(args.reason ?? '') && String(args.reason) !== '-'
                        ? { reject_reason: String(args.reason) }
                        : {}),
                });
                if (r.ok) {
                    results.push(`${String(mid).slice(0, 10)}… ${args.op === 'approve' ? '✅放行' : '已拒绝'}${found ? `(${String(found.username ?? '')})` : ''}`);
                }
                else {
                    failed++;
                    results.push(`${String(mid).slice(0, 10)}… ❌ ${r.err.human}`);
                }
            }
            if (failed === 0) {
                return { ok: true, msg: `${args.op === 'approve' ? '✅ 已全部放行' : '已全部拒绝'} ${targets.length} 人:\n${results.join('\n')}` };
            }
            return { ok: failed === targets.length ? false : true, msg: `${targets.length - failed}/${targets.length} 成功:\n${results.join('\n')}` };
        },
    });
    /**
     * 入群申请「自动审批」(2026-09-12 主人要求): 给一组关键词 —— **验证消息命中的程序直接放行, 不命中的直接拒绝**。
     * ⚠️ 基于**官方待审列表**(`join_request_list`), **不是**本地 pending 流水 —— 后者含已处理/重复事件, 照着批会报错。
     * ⚠️ 拒绝不可逆: 默认直接执行(主人风格), 想先看结果传 `dry_run=true`。
     * 拒绝理由一律中性(默认"答非所问"), **绝不写暗号/答案/内部判据**。
     */
    const autoApproveJoinTool = defineTool({
        name: 'group_join_auto',
        description: '群管理(写,危险,**仅主人明确要求时调用**): 按关键词批量审批入群申请 —— 验证消息**命中任一关键词的放行**, 其余直接拒绝。基于官方待审列表(不含本地历史流水)。拒绝不可逆; 想先看结果传 dry_run=true。' +
            '\n示例: {gid:"<群openid>", keywords:["早饭"], rejectReason:"答非所问"} · 只放行不拒: {..., rejectUnmatched:false} · 预览: {..., dry_run:true}',
        parameters: {
            gid: { type: 'string', description: '目标群 openid(**可选**：不填=当前会话所在的群；跨群操作才传)' },
            keywords: { type: 'array', items: { type: 'string' }, required: true, description: '放行关键词(任一命中即放行; 不区分大小写)' },
            rejectUnmatched: { type: 'boolean', description: 'true(默认)=未命中的一律拒绝; false=只放行命中的, 其余不动' },
            rejectReason: { type: 'string', description: '拒绝理由(默认"答非所问"; 不要写暗号/答案)' },
            dry_run: { type: 'boolean', description: 'true=只返回"将放行/拒绝哪些人", 不执行' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `失败: ${v.msg}` }],
        },
        async execute(args, exec) {
            const ga = groupAdminOf(exec);
            if (!ga)
                return { ok: false, msg: '群管理未开启(设置→QQ群管理)或非群会话' };
            const gid = String(args.gid || ga.gid || '');
            if (!gid)
                return { ok: false, msg: '当前不是群会话且未指定 gid, 无法确定目标群' };
            const kws = (Array.isArray(args.keywords) ? args.keywords : [])
                .map((k) => String(k).trim().toLowerCase())
                .filter(Boolean);
            if (kws.length === 0)
                return { ok: false, msg: 'keywords 至少给一个(放行关键词)' };
            const r = await ga.client.listJoinRequests(gid);
            if (!r.ok)
                return { ok: false, msg: r.err.human };
            const raw = r.data.list;
            if (raw.length === 0)
                return { ok: true, msg: '当前没有待审批的入群申请 ✓(无需自动审批)' };
            // 同一人重复申请只留最新(官方列表按时间倒序 → 首次出现即最新)
            const seen = new Set();
            const list = raw.filter((j) => {
                const k = String(j.member_openid ?? '');
                if (k === '' || seen.has(k))
                    return false;
                seen.add(k);
                return true;
            });
            const hitList = [];
            const missList = [];
            for (const j of list) {
                const text = verifyHuman(j.verify_info).toLowerCase();
                (kws.some((k) => text.includes(k)) ? hitList : missList).push(j);
            }
            const rejectUnmatched = args.rejectUnmatched !== false;
            const nameOf = (j) => `${j.username ?? '?'}(…${String(j.member_openid).slice(-4)})`;
            if (args.dry_run === true) {
                return {
                    ok: true,
                    msg: `【dry-run, 未执行】待审 ${list.length} 条(去重后):\n` +
                        `将放行 ${hitList.length} 人: ${hitList.slice(0, 5).map(nameOf).join('、') || '(无)'}\n` +
                        `将拒绝 ${rejectUnmatched ? missList.length : 0} 人: ${rejectUnmatched ? (missList.slice(0, 5).map(nameOf).join('、') || '(无)') : '(已关闭)'}`,
                };
            }
            let okA = 0;
            let failA = 0;
            let okD = 0;
            let failD = 0;
            const errs = [];
            for (const j of hitList) {
                const rr = await ga.client.approveJoinRequest(gid, String(j.member_openid), 'approve', {
                    join_request_id: String(j.join_request_id ?? ''),
                });
                if (rr.ok)
                    okA++;
                else {
                    failA++;
                    errs.push(`${nameOf(j)} 放行失败: ${rr.err.human}`);
                }
            }
            if (rejectUnmatched) {
                const reason = String(args.rejectReason ?? '').trim() || '答非所问';
                for (const j of missList) {
                    const rr = await ga.client.approveJoinRequest(gid, String(j.member_openid), 'decline', {
                        join_request_id: String(j.join_request_id ?? ''),
                        reject_reason: reason,
                    });
                    if (rr.ok)
                        okD++;
                    else {
                        failD++;
                        errs.push(`${nameOf(j)} 拒绝失败: ${rr.err.human}`);
                    }
                }
            }
            return {
                ok: true,
                msg: [
                    `✅ 自动审批完成: 放行 ${okA}/${hitList.length}${rejectUnmatched ? ` · 拒绝 ${okD}/${missList.length}` : ''}(待审共 ${list.length} 条)`,
                    hitList.length ? `放行: ${hitList.slice(0, 5).map(nameOf).join('、')}${hitList.length > 5 ? ` …等 ${hitList.length} 人` : ''}` : '',
                    rejectUnmatched && missList.length ? `拒绝: ${missList.slice(0, 5).map(nameOf).join('、')}${missList.length > 5 ? ` …等 ${missList.length} 人` : ''}` : '',
                    errs.length ? `⚠️ 失败 ${failA + failD} 条: ${errs.slice(0, 3).join('; ')}` : '',
                ].filter(Boolean).join('\n'),
            };
        },
    });
    const sessionListTool = defineTool({
        name: 'session_list',
        // 2026-11-13：只读工具标记为并发安全 —— 宿主 (tools/batch) 会把同一 step 内的多个 safe 调用并行跑
        isConcurrencySafe: () => true,
        description: '会话(读): 列出全部活跃会话(范围/peer/群名/活跃时间), 用于跨会话寻址。**默认 peer/sender 只给尾号**(省 token); 需要完整 openid 时传 full=true。',
        parameters: {
            full: { type: 'boolean', description: 'true=给完整 openid; 默认 false(只给尾号, 寻址用群名/备注即可)' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `失败: ${v.msg}` }],
        },
        async execute(args, exec) {
            const full = args?.full === true;
            const lines = [];
            // 遍历全部已注册实例(module 级注册表, 重启后仍可枚举; 不依赖 channelBridges)
            const managers = managersOf();
            if (managers.length === 0) {
                const ch = channelOf(exec);
                const manager = ch?.manager;
                if (manager)
                    managers.push(manager);
            }
            if (managers.length === 0)
                return { ok: false, msg: '找不到会话管理器实例(无已注册实例)' };
            let n = 0;
            for (const manager of managers) {
                const list = manager.listSessions();
                const ns = manager.settingsNs;
                // 群名映射(注册表 {cwd}/.qqbot/groups.json: gid → {name}) —— 让 AI 能用"群名"寻址, 不必抄 openid
                // 群名取自**数据根**注册表({dataRoot}/.qqbot/groups.json, 本机=cwd\dshqqbot\.qqbot) —— 2026-09-12 修正:
                // 以前用 manager.cwd(=**工作目录** <工作目录>) 读, 拿到的是旧位置那份, 群名过时
                // (「群C」显示成「AI（旧备注）」)、新群(群B)整个缺席。
                let reg = {};
                try {
                    reg = JSON.parse(readFileSync(groupRegistryPath(manager.dataRoot), 'utf8'));
                }
                catch {
                    reg = {};
                }
                for (const s of list) {
                    n++;
                    const label = s.scope === 'group' && reg[s.peerId]?.name ? ` "${reg[s.peerId].name}"` : '';
                    // 2026-09-12 token 瘦身(主人定): **默认只给 peer/sender 尾号** —— 完整 32 位 openid 每行 20+ token,
                    // 而寻址用"群名/备注"就够(broadcast_send / target_group 都支持按名解析); 要完整 id 传 full=true。
                    const peerShown = full ? s.peerId : '…' + String(s.peerId).slice(-4);
                    const senderShown = full ? s.senderId : '…' + String(s.senderId).slice(-4);
                    lines.push(`${n}. [${s.scope}]${ns !== 'im-qqbot' ? `(${ns})` : ''} peer=${peerShown}${label} sender=${senderShown} id=${s.sessionId}${s.agentPreset ? ` (${s.agentPreset})` : ''} 活跃=${new Date(s.lastActivity).toLocaleTimeString()}`);
                }
                // 潜在会话: 群注册表里的群可能还没 getOrCreate(无活跃记录), 但 sessionId 可确定性算出
                try {
                    const ids = new Set(list.map((s) => s.sessionId));
                    for (const gid of Object.keys(reg ?? {})) {
                        const sid = manager.sessionIdFor('group', gid);
                        if (!ids.has(sid))
                            lines.push(`[潜在群] ${reg[gid]?.name ?? ''} peer=${gid} id=${sid} 活跃=未创建`);
                    }
                }
                catch { /* 注册表异常则跳过 */ }
            }
            if (lines.length === 0)
                return { ok: true, msg: '当前无活跃会话, 也无已注册群' };
            return { ok: true, msg: `会话 ${lines.length} 个:\n${lines.join('\n')}` };
        },
    });
    /**
     * 群发目标解析(2026-09-12): 完整 openid 直接用; 否则按**群名/备注**模糊匹配
     * (注册表 {cwd}/.qqbot/groups.json + 各实例活跃会话)。命中 0 个或多个 → 只回候选清单,
     * **绝不猜着发**(这是"默认不 dry-run"还能安全的原因)。
     */
    function resolveBroadcastTargets(rawTargets, root) {
        const isOpenid = (s) => /^[A-Za-z0-9_-]{20,40}$/.test(s);
        // 合并多份 groups.json：同一目标**按 lastAt 最新者胜**。
        // ⚠️ 2026-09-12 实测踩到：旧位置的注册表(`{cwd}/.qqbot/groups.json`)还在、名字是过时的 ——
        // 同一个群在旧文件里叫「AI（旧备注）」，在 dataRoot 那份里才叫「群C」；
        // 而「群B」只存在于 dataRoot 那份里，只读旧文件就完全查不到。
        const known = new Map();
        const add = (scope, peerId, name, lastAt = 0) => {
            const k = `${scope}:${peerId}`;
            const cur = known.get(k);
            if (!cur) {
                known.set(k, { scope, peerId, name, lastAt });
                return;
            }
            if (lastAt > cur.lastAt) {
                cur.lastAt = lastAt;
                if (name)
                    cur.name = name;
                return;
            }
            if (!cur.name && name)
                cur.name = name;
        };
        const readReg = (dir) => {
            try {
                const reg = JSON.parse(readFileSync(groupRegistryPath(dir), 'utf8'));
                for (const [gid, v] of Object.entries(reg ?? {}))
                    add('group', gid, String(v?.name ?? ''), Number(v?.lastAt ?? 0));
            }
            catch { /* 该目录没有注册表则跳过 */ }
        };
        const managers = managersOf();
        const dirs = new Set();
        // 只认**数据根**：manager.dataRoot = dataRootOf(config) = config.dataRoot(=cwd\dshqqbot) ——
        // 数据目录早就定好了, 不该再去 cwd 捞旧注册表(2026-09-12 主人指正: 就是 cwd\dshqqbot, 别绕)。
        for (const m of managers)
            dirs.add(m.dataRoot);
        dirs.add(root);
        for (const d of dirs)
            readReg(d);
        // 🗂 自定义分组(dock「📇 群组管理 → 🗂 分组」; 2026-09-12 起由浏览器搬到 host) → **与主人共用同一份**:
        // 主人在面板上点几下分的组, AI 直接写分组名就能群发。结构: [{ id, name, members:['group:xxx'|'c2c:yyy'] }]
        const targetGroups = new Map();
        for (const d of dirs) {
            try {
                const o = JSON.parse(readFileSync(join(d, '.qqbot', 'target-groups.json'), 'utf8'));
                for (const g of (Array.isArray(o?.groups) ? o.groups : [])) {
                    if (g?.name && Array.isArray(g.members) && g.members.length > 0)
                        targetGroups.set(String(g.name), g.members.map(String));
                }
            }
            catch { /* 该数据根没有分组文件则跳过 */ }
        }
        for (const m of managers) {
            try {
                for (const s of m.listSessions())
                    add(s.scope, s.peerId, '');
            }
            catch { /* ignore */ }
        }
        const all = [...known.values()];
        const targets = [];
        for (const raw of rawTargets) {
            // ① 分组名(优先于群名): "群友" 或 "分组:群友" → 展开成组内全部目标(与 dock 同一份分组数据)
            const gname = raw.replace(/^分组[:：]\s*/u, '');
            const members = targetGroups.get(raw) ?? targetGroups.get(gname);
            if (members) {
                for (const m of members) {
                    const mm = /^(group|c2c):(.+)$/i.exec(m);
                    if (!mm)
                        continue;
                    const scope = mm[1].toLowerCase() === 'c2c' ? 'c2c' : 'group';
                    const peerId = mm[2].trim();
                    const hit = all.find((x) => x.scope === scope && x.peerId === peerId);
                    targets.push({ scope, peerId, ...(hit?.name ? { name: hit.name } : {}) });
                }
                continue;
            }
            const prefixed = /^(group|c2c):(.+)$/i.exec(raw);
            if (prefixed) {
                const scope = prefixed[1].toLowerCase() === 'c2c' ? 'c2c' : 'group';
                const peerId = prefixed[2].trim();
                const hit = all.find((x) => x.scope === scope && x.peerId === peerId);
                targets.push({ scope, peerId, ...(hit?.name ? { name: hit.name } : {}) });
                continue;
            }
            if (isOpenid(raw)) {
                const hit = all.find((x) => x.peerId === raw);
                targets.push({ scope: hit?.scope ?? 'group', peerId: raw, ...(hit?.name ? { name: hit.name } : {}) });
                continue;
            }
            const kw = raw.toLowerCase();
            const hits = [...new Map(all.filter((x) => x.name && x.name.toLowerCase().includes(kw)).map((h) => [h.peerId, h])).values()];
            if (hits.length === 1) {
                const h = hits[0];
                targets.push({ scope: h.scope, peerId: h.peerId, ...(h.name ? { name: h.name } : {}) });
            }
            else if (hits.length === 0) {
                const list = all.filter((x) => x.name).map((x) => `· ${x.name} — ${x.peerId}`).join('\n');
                return { targets: [], error: `没找到叫「${raw}」的群/私聊。已知目标:\n${list || '(暂无带备注的目标, 请用完整 openid)'}\n\n请用上面的名字或完整 openid 再调一次。` };
            }
            else {
                const list = hits.map((x) => `· ${x.name} — ${x.peerId}`).join('\n');
                return { targets: [], error: `「${raw}」匹配到多个目标, 请指定一个:\n${list}` };
            }
        }
        return { targets: [...new Map(targets.map((t) => [`${t.scope}:${t.peerId}`, t])).values()] };
    }
    /** 群发任务 → 人话摘要(逐目标状态 + message_id + 失败原因 + 撤回提示) */
    function fmtBroadcastTask(t, fallbackId) {
        if (!t)
            return `任务不存在(可能已被清理); task_id=${fallbackId ?? '(未给)'}`;
        // 2026-09-12 token 瘦身: 逐目标明细最多列 5 个(超出只报数量), 免得一次群发 20 个目标把结果灌爆上下文
        const shownTargets = t.targets.slice(0, 5);
        const rows = shownTargets.map((tg) => {
            const r = t.results[tg.peerId];
            const who = tg.name ? `${tg.name}(${tg.peerId})` : tg.peerId;
            if (!r)
                return `· ${who} ⏳ 待发`;
            if (r.ok)
                return `· ${who} ✅ message_id=${r.message_id ?? '(无)'}`;
            return `· ${who} ❌ ${r.err ?? '失败'}(已重试 ${t.retries[tg.peerId] ?? 0} 次)`;
        });
        if (t.targets.length > shownTargets.length)
            rows.push(`…还有 ${t.targets.length - shownTargets.length} 个目标(省略)`);
        const okN = t.targets.filter((tg) => t.results[tg.peerId]?.ok).length;
        const done = t.state === 'done' || t.state === 'partial_failed' || t.state === 'cancelled';
        const head = done
            ? `群发${t.state === 'done' ? '完成' : t.state === 'cancelled' ? '已取消' : '部分失败'}: ${okN}/${t.targets.length} 成功 task_id=${t.task_id}`
            : `群发进行中(${t.state}): ${okN}/${t.targets.length} 已成功 task_id=${t.task_id} —— 后台队列会继续推进, 稍后用 action="status" 查`;
        return [
            head,
            ...rows,
            okN > 0 ? `（2 分钟内可撤回：action="recall", task_id="${t.task_id}", targets=[要撤的目标]）` : '',
        ].filter(Boolean).join('\n');
    }
    /**
     * 群发工具(2026-09-12 主人要求): 把插件现成的**广播队列**(features/broadcast.ts)接给 agent。
     * 设计(主人定): **默认直接发**, 不做 dry-run 预览 —— 主人当场指挥、自己就是发起人, 多一轮确认纯属烧 token;
     *   只有"按群名解析"命中 0 个/多个候选时才回一轮(那是必要信息, 不猜着发);
     *   护栏 = 工具描述写死"仅主人明确要求时调用" + **2 分钟撤回窗口**(返回 task_id 与 message_id)。
     * 白拿的队列能力: 串行逐目标、失败指数退避重试 3 次、任务落盘 {dataRoot}/.qqbot/broadcast-tasks.json、与 dock 面板同一份任务。
     * ⚠️ 不支持文件/图片群发(QQ 上传接口按群隔离 + 占主动消息配额), 资源请在正文放链接。
     */
    const broadcastSendTool = defineTool({
        name: 'broadcast_send',
        description: '群发(写,高影响,**仅主人明确要求时调用**): 同一段内容一次发到多个 QQ 群/私聊, 走插件广播队列(串行+失败重试, 与 dock「📤 群发 · 广播」同一份任务, 2 分钟内可逐目标撤回)。targets 写**分组名/群名或备注**或完整 openid; 名字有歧义时只列候选让你确认, 不猜着发。默认直接发送(dry_run=true 才预览)。不支持发文件/图片 —— 资源把链接写进正文。' +
            '\n最小示例(照抄改值):\n' +
            '· 发分组 {targets:["群友"], text:"早上好呀各位～"}\n' +
            '· 发指定群 {targets:["群A","群B"], text:"公告:…"}\n' +
            '· 撤回/查进度 {action:"recall", task_id:"bc-xxx", targets:["群友"]} / {action:"status", task_id:"bc-xxx"}',
        parameters: {
            targets: { type: 'array', items: { type: 'string' }, required: true, description: '目标: 分组名(如"群友") / 群名或群备注(模糊匹配) / 完整 openid(32位) / "group:xxx" / "c2c:xxx"' },
            text: { type: 'string', description: '群发内容(text ≤2000 字 / markdown ≤8000 字); 链接直接写在里面' },
            type: { type: 'string', enum: ['text', 'markdown'], description: '默认 text(纯文本最稳); markdown 需模板权限(已开通)' },
            dry_run: { type: 'boolean', description: 'true=只预览"发给谁+内容"; 默认 false 直接发' },
            action: { type: 'string', enum: ['send', 'recall', 'status'], description: '默认 send; recall=撤回(需 task_id+targets, 2 分钟内); status=查进度' },
            task_id: { type: 'string', description: 'recall/status 用的任务 id(从发送结果里拿)' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `失败: ${v.msg}` }],
        },
        async execute(args, exec) {
            const a = args;
            const ga = groupAdminOf(exec);
            const ch = channelOf(exec);
            // ⚠️ 数据根 ≠ 工作目录: manager.dataRoot = dataRootOf(config)(本机=<cwd>\AI\dshqqbot),
            // 而 manager.cwd = config.cwd(本机=<cwd>\AI)。2026-09-12 主人实测发现我一开始写成了 cwd,
            // 结果广播任务落到 AI\.qqbot\(旧位置), dock 在 dshqqbot\.qqbot\ 里根本看不到。
            const root = ch?.manager?.dataRoot ?? managersOf()[0]?.dataRoot ?? managersOf()[0]?.cwd;
            if (!root)
                return { ok: false, msg: '找不到数据根(无已注册实例)' };
            if (!ga)
                return { ok: false, msg: '群管理未开启(设置页→QQ群管理): 群发要走官方接口, 需要机器人凭据' };
            const action = String(a.action ?? 'send');
            const rawTargets = Array.isArray(a.targets) ? a.targets.map((t) => String(t).trim()).filter(Boolean) : [];
            if (rawTargets.length === 0)
                return { ok: false, msg: 'targets 至少给一个(群名或 openid)' };
            if (action === 'status') {
                const t = a.task_id ? broadcastQueue.getTask(root, String(a.task_id)) : undefined;
                if (!t)
                    return { ok: false, msg: '没找到该任务(或没传 task_id)' };
                return { ok: true, msg: fmtBroadcastTask(t) };
            }
            const resolved = resolveBroadcastTargets(rawTargets, root);
            if (resolved.error)
                return { ok: false, msg: resolved.error };
            if (action === 'recall') {
                const taskId = String(a.task_id ?? '');
                if (!taskId)
                    return { ok: false, msg: 'recall 需要 task_id(从发送结果里拿)' };
                const out = [];
                for (const tg of resolved.targets) {
                    const r = await broadcastQueue.recallTaskMessage(root, taskId, tg.peerId, ga.client);
                    out.push(`${r.ok ? '✅ 已撤回' : '❌ 撤回失败'} ${tg.name ?? ''}(${tg.peerId})${r.err ? ' — ' + r.err : ''}`);
                }
                return { ok: true, msg: out.join('\n') };
            }
            // ── send ──
            const text = String(a.text ?? '');
            const type = a.type === 'markdown' ? 'markdown' : 'text';
            const limit = type === 'markdown' ? 8000 : 2000;
            if (!text.trim())
                return { ok: false, msg: 'text 必填(要群发的内容)' };
            if (text.length > limit)
                return { ok: false, msg: `内容过长: ${text.length} 字(${type} 上限 ${limit} 字)` };
            if (resolved.targets.length > 20)
                return { ok: false, msg: `目标太多(${resolved.targets.length} 个), 单次最多 20 个` };
            if (a.dry_run === true) {
                return {
                    ok: true,
                    msg: `【dry-run, 未发送】将发到 ${resolved.targets.length} 个目标:\n` +
                        resolved.targets.slice(0, 5).map((t) => `· ${t.name ?? '(无备注)'}`).join('\n') +
                        (resolved.targets.length > 5 ? `\n…还有 ${resolved.targets.length - 5} 个(省略)` : '') +
                        `\n\n内容(${type}, ${text.length} 字):\n${text.slice(0, 200)}${text.length > 200 ? '…' : ''}`,
                };
            }
            const task = broadcastQueue.createTask(root, { type, content: text, targets: resolved.targets, created_by: 'agent' });
            broadcastQueue.confirmTask(root, task.task_id);
            // 同步推进: 每次一个目标, 最多等 ~20 秒; 目标多/网络慢时交给 host 的定时器继续, 用 action=status 查。
            // 目标之间隔 1.5s —— 群发是**主动消息**, 官方频控 Bot 维度 60/qpm(认证)/30/qpm(未认证),
            // 留余量给被动回复与别的推送(原来无间隔, 目标一多会瞬时打满额度)。
            const STEP_MS = 1500;
            const deadline = Date.now() + 20_000;
            let cur = broadcastQueue.getTask(root, task.task_id);
            while (cur && (cur.state === 'queued' || cur.state === 'sending') && Date.now() < deadline) {
                cur = await broadcastQueue.advanceTask(root, task.task_id, ga.client);
                if (cur && (cur.state === 'queued' || cur.state === 'sending') && Date.now() < deadline) {
                    await new Promise((resolve) => setTimeout(resolve, STEP_MS));
                }
            }
            return { ok: true, msg: fmtBroadcastTask(cur, task.task_id) };
        },
    });
    /**
     * 目标分组管理(2026-09-12 主人要求"AI 也要能编辑分组"):
     * 读写的就是 dock「📇 群组管理 → 🗂 分组」那份 host 数据({dataRoot}/.qqbot/target-groups.json),
     * 所以 AI 建/改的分组主人刷新面板就能看到; 反过来主人分的组, AI 直接拿来群发(targets 写分组名)。
     */
    const targetGroupTool = defineTool({
        name: 'target_group',
        // 2026-11-13：只读工具标记为并发安全 —— 宿主 (tools/batch) 会把同一 step 内的多个 safe 调用并行跑
        isConcurrencySafe: () => true,
        description: '目标分组管理(与 dock「📇 群组管理 → 🗂 分组」共用同一份数据, 改完主人刷新面板就能看到): 查看/新建/改名/删除分组, 或把目标加进/移出分组。建好后 broadcast_send 的 targets 直接写**分组名**即可群发。改动类动作仅主人明确要求时调用; 重名/找不到会明确报错。' +
            '\n最小示例: {action:"list"} · {action:"create", name:"开发群"} · {action:"add", name:"群友", targets:["群A"]} · {action:"remove", name:"群友", targets:["群B"]}',
        parameters: {
            action: { type: 'string', enum: ['list', 'create', 'rename', 'delete', 'add', 'remove'], required: true, description: 'list=查看全部分组 / create=新建 / rename=改名 / delete=删除 / add=把 targets 加进分组 / remove=把 targets 移出分组' },
            name: { type: 'string', description: '分组名(除 list 外必填)' },
            new_name: { type: 'string', description: 'rename 时的新分组名' },
            targets: { type: 'array', items: { type: 'string' }, description: 'add/remove 的目标(群名/群备注/完整 openid/分组名 均可, 写法同 broadcast_send)' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `失败: ${v.msg}` }],
        },
        async execute(args, exec) {
            const a = args;
            const ch = channelOf(exec);
            const root = ch?.manager?.dataRoot ?? managersOf()[0]?.dataRoot ?? managersOf()[0]?.cwd;
            if (!root)
                return { ok: false, msg: '找不到数据根(无已注册实例)' };
            const file = join(root, '.qqbot', 'target-groups.json');
            const read = () => {
                try {
                    const o = JSON.parse(readFileSync(file, 'utf8'));
                    return Array.isArray(o?.groups) ? o.groups : [];
                }
                catch {
                    return [];
                }
            };
            const save = (groups) => {
                try {
                    mkdirSync(join(root, '.qqbot'), { recursive: true });
                    writeFileSync(file, JSON.stringify({ groups }, null, 1), 'utf8');
                }
                catch { /* 落盘失败: 内存结果照常返回, 主人可重试 */ }
            };
            const fmt = (g) => {
                const ms = g.members ?? [];
                const tail = ms.slice(0, 6).map((m) => '…' + String(m).replace(/^[a-z]+:/i, '').slice(-4)).join(', ');
                return `· ${g.name}(${ms.length})${ms.length ? ' — ' + tail + (ms.length > 6 ? ' …' : '') : ''}`;
            };
            const action = String(a.action ?? 'list');
            const name = String(a.name ?? '').trim();
            let groups = read();
            if (action === 'list') {
                if (groups.length === 0)
                    return { ok: true, msg: '当前没有任何分组(dock「📇 群组管理 → 🗂 分组」可新建, 也可以让我建)' };
                return { ok: true, msg: `分组 ${groups.length} 个:\n${groups.map(fmt).join('\n')}` };
            }
            if (name === '')
                return { ok: false, msg: `${action} 需要 name(分组名)` };
            const idx = groups.findIndex((g) => String(g.name ?? '') === name);
            if (action === 'create') {
                if (idx >= 0)
                    return { ok: false, msg: `分组「${name}」已经存在了` };
                groups.push({ id: 'tg-' + Date.now().toString(36), name, members: [] });
                save(groups);
                return { ok: true, msg: `✅ 已新建分组「${name}」(空组) —— 可以用 action=add 加目标, 或让主人在面板勾选加入` };
            }
            if (idx < 0)
                return { ok: false, msg: `找不到分组「${name}」。现有: ${groups.map((g) => g.name).join('、') || '(无)'}` };
            if (action === 'rename') {
                const nn = String(a.new_name ?? '').trim();
                if (nn === '')
                    return { ok: false, msg: 'rename 需要 new_name' };
                if (groups.some((g) => String(g.name ?? '') === nn))
                    return { ok: false, msg: `已经有个分组叫「${nn}」了` };
                groups[idx].name = nn;
                save(groups);
                return { ok: true, msg: `✅ 分组「${name}」已改名为「${nn}」` };
            }
            if (action === 'delete') {
                const n = (groups[idx].members ?? []).length;
                groups = groups.filter((_, i) => i !== idx);
                save(groups);
                return { ok: true, msg: `✅ 已删除分组「${name}」(${n} 个成员; 只是取消分组, 不影响这些群/人本身)` };
            }
            if (action === 'add' || action === 'remove') {
                const rawTargets = Array.isArray(a.targets) ? a.targets.map((t) => String(t).trim()).filter(Boolean) : [];
                if (rawTargets.length === 0)
                    return { ok: false, msg: `${action} 需要 targets(至少一个)` };
                const resolved = resolveBroadcastTargets(rawTargets, root);
                if (resolved.error)
                    return { ok: false, msg: resolved.error };
                const cur = new Set(groups[idx].members ?? []);
                const before = cur.size;
                for (const t of resolved.targets) {
                    const k = `${t.scope}:${t.peerId}`;
                    if (action === 'add')
                        cur.add(k);
                    else
                        cur.delete(k);
                }
                groups[idx].members = [...cur];
                save(groups);
                const delta = action === 'add' ? cur.size - before : before - cur.size;
                return {
                    ok: true,
                    msg: `✅ 分组「${name}」${action === 'add' ? '加入' : '移出'} ${delta} 个目标, 现共 ${cur.size} 个${delta < resolved.targets.length ? '(重复的已跳过)' : ''}\n${resolved.targets.slice(0, 5).map((t) => '· ' + (t.name || t.peerId)).join('\n')}${resolved.targets.length > 5 ? `\n…还有 ${resolved.targets.length - 5} 个(省略)` : ''}`,
                };
            }
            return { ok: false, msg: `未知 action: ${action}` };
        },
    });
    /** 发到目标 QQ 群/私聊: 若给了 media 先发图(用目标 manager 归属的 sender), 再发带来源文本; 无 sender 则 groupAdmin 文本兜底 */
    async function sendQQWithMedia(manager, scope, peer, body, media, exec) {
        const ch = channelBridges.find((b) => b.manager === manager);
        const sent = [];
        if (media) {
            if (ch?.sender) {
                try {
                    const src = /^https?:\/\//i.test(media) ? { url: media } : { localPath: media };
                    await ch.sender.sendMedia({ scope, targetId: peer }, 'image', src);
                    sent.push('🖼️图');
                }
                catch {
                    sent.push('⚠️发图失败');
                }
            }
            else {
                sent.push('⚠️无发送通道');
            }
        }
        const ga = groupAdminOf(exec);
        if (ga) {
            if (scope === 'c2c') {
                // c2c 主动推送必须走官方 is_wakeup 召回通道(30天窗), 自建 REST sendC2cText 无 is_wakeup
                // → 被动回复窗口外不投递(web LLM 已唤醒但 QQ 收不到, 2026-09-10 主人实测 bug)。
                // 优先 ch.sender.sendC2cWakeup(SDK sendWakeup); 无 sender 才退自建 REST。
                if (ch?.sender && typeof ch.sender.sendC2cWakeup === 'function') {
                    try {
                        await ch.sender.sendC2cWakeup({ scope, targetId: peer }, body);
                        sent.push('📨已发到QQ 私聊');
                    }
                    catch (err) {
                        sent.push(`⚠️QQ私聊发送失败: ${err instanceof Error ? err.message : String(err)}`);
                    }
                }
                else {
                    const sr = await ga.client.sendC2cText(peer, body);
                    sent.push(sr.ok ? '📨已发到QQ 私聊(降级)' : `⚠️QQ发送失败: ${sr.err.human}`);
                }
            }
            else {
                const sr = await ga.client.sendGroupText(peer, body);
                sent.push(sr.ok ? '📨已发到QQ 群' : `⚠️QQ发送失败: ${sr.err.human}`);
            }
        }
        else {
            sent.push('⚠️群管理未开启');
        }
        return `；${sent.join(' ')}`;
    }
    const sessionWakeTool = defineTool({
        name: 'session_wake',
        description: '跨会话(写,谨慎,**仅主人明确要求时调用**): 向指定会话发一条消息。mode=wake(默认)唤醒对方 LLM; mode=append 只写上下文不唤醒(省 token 的喇叭模式)。同时经 QQ 通道把消息发到该会话绑定的群/私聊。目标用 session_id(见 session_list) 或 peer_id+scope。' +
            '\n最小示例(照抄改值):\n' +
            '· 唤醒单发 {session_id:"<uuid>", text:"帮我看下这个"}\n' +
            '· 跨群喇叭不唤醒 {peer_id:"<群openid>", scope:"group", text:"公告:…", mode:"append"}\n' +
            '· 批量(每项自带 text) {batch:[{peer_id:"<g1>",scope:"group",text:"A"},{peer_id:"<g2>",scope:"group",text:"B",media:"D:/pic.png"}]} ← 用 batch 时**不要再传顶层 text**',
        parameters: {
            session_id: { type: 'string', description: '目标会话 id(完整 sessionId, 来自 session_list)' },
            peer_id: { type: 'string', description: '或按 peer 寻址: 群 openid/私聊 openid(需带 scope)' },
            scope: { type: 'string', enum: ['group', 'c2c'], description: 'peer_id 寻址时的范围(group=群 / c2c=私聊)' },
            text: { type: 'string', description: '要发送的消息内容(单发必填; 用 batch 时**不要**传这个, 每项自带 text)' },
            mode: { type: 'string', enum: ['wake', 'append'], description: 'wake=唤醒 LLM 开回合(默认); append=只追加上下文不唤醒(省 token, 喇叭模式)' },
            send_qq: { type: 'boolean', description: '是否同时发到绑定的 QQ 群/私聊(给人看, 默认 true)。false=只处理 LLM 侧不走 QQ 通道' },
            media: { type: 'string', description: '跨群发图: 图片本地路径或 http(s) URL, 随消息发到目标群(需 send_qq=true)' },
            batch: { type: 'array', description: '批量模式(2026-09-10): 一次向多个会话各发不同文本。每项: {session_id 或 peer_id+scope, text, mode?, send_qq?, media?}。单发参数与 batch 二选一, batch 优先。', items: {
                    type: 'object', additionalProperties: false, properties: {
                        session_id: { type: 'string', description: '目标会话 id' },
                        peer_id: { type: 'string', description: '或 peer 寻址: 群/私聊 openid' },
                        scope: { type: 'string', enum: ['group', 'c2c'], description: 'peer 寻址范围' },
                        text: { type: 'string', required: true, description: '该会话要发的消息内容' },
                        mode: { type: 'string', enum: ['wake', 'append'], description: '默认 wake' },
                        send_qq: { type: 'boolean', description: '默认 true' },
                        media: { type: 'string', description: '该会话随消息发的图片' },
                    },
                } },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `失败: ${v.msg}` }],
        },
        async execute(args, exec) {
            // 来源标注(便于对方直接会话): 优先当前执行 agent 的 id(=会话 id); 再取当前会话记录;
            // 再回退 groupAdmin 的 hub 会话; 最后 'web'
            const from = (() => {
                try {
                    const aid = exec.agent?.id;
                    if (typeof aid === 'string' && aid.length >= 8)
                        return aid.slice(0, 8) + '…';
                    const ch0 = channelOf(exec);
                    const src = findSessionRec(ch0, exec);
                    if (src?.rec?.sessionId)
                        return src.rec.sessionId.slice(0, 8) + '…';
                }
                catch { /* 忽略 */ }
                return 'web';
            })();
            const map = {
                ok: '✅ 已发送并唤醒',
                'no-session': `❌ 会话不存在: 目标会话不在任何已注册实例中(或已重建/换绑)`,
                'no-followup': '❌ 该会话 agent 不支持 followup 唤醒',
                'no-append': '❌ 该会话 agent 不支持上下文追加',
                'no-agent': '❌ 找不到目标会话 agent',
                busy: '⏳ 目标会话正忙(回合进行中且无安全注入通道)',
                fail: '❌ 处理异常',
            };
            /** 单条发送(单发与 batch 共用): one={session_id?|peer_id?+scope?, text, mode?, send_qq?, media?} */
            const sendOne = async (one) => {
                const text = String(one.text || '');
                if (!text)
                    return '❌ 缺少 text —— 单发请传顶层 text; 用 batch 时**每项自带 text**(顶层 text 不必传, 传了也不算错)。最小示例见本工具描述';
                const body = `【来自会话 ${from}】\n${text}${one.media ? `\n[附带图片: ${one.media}]` : ''}`;
                const sid = String(one.session_id || '');
                if (sid) {
                    // ① session_id 寻址: module 级注册表跨全部实例精确命中(重启后仍可查)
                    const manager = findManagerBySessionId(sid);
                    if (!manager)
                        return `❌ 会话不存在: ${sid.slice(0, 8)}…(不在任何已注册实例)`;
                    const mode = String(one.mode || 'wake');
                    let r;
                    if (mode === 'append') {
                        const rec0 = manager.findBySessionId(sid);
                        const targetAgent = rec0?.agent
                            ?? manager.findHostAgent(sid)?.agent
                            ?? (await manager.resumeHostAgent(sid).catch(() => undefined))?.agent;
                        if (!targetAgent)
                            r = 'no-session';
                        else
                            r = await safeAppendUserMessage(targetAgent, body, loggerLike(exec));
                    }
                    else {
                        r = await wakeSessionAgent(manager, sid, loggerLike(exec), body);
                    }
                    let extra = '';
                    if (one.send_qq !== false) {
                        // 目标 peer: ⚠️ 不能只问 findManagerBySessionId 返回的 manager——它可能经 findHostAgent 命中
                        // 错误实例(宿主 registry 全局), 导致 rec=undefined → 静默不发(2026-09-10 04:35 实测)。
                        let qScope;
                        let qPeer = '';
                        let ownerManager;
                        for (const m of managersOf()) {
                            try {
                                const r2 = m.findBySessionId(sid);
                                if (r2) {
                                    ownerManager = m;
                                    qScope = r2.scope;
                                    qPeer = r2.peerId;
                                    break;
                                }
                            }
                            catch { /* 单实例异常跳过 */ }
                        }
                        if (!ownerManager) {
                            for (const m of managersOf()) {
                                try {
                                    const raw = readFileSync(groupRegistryPath(m.cwd), 'utf8');
                                    const reg = JSON.parse(raw);
                                    for (const gid of Object.keys(reg ?? {})) {
                                        if (m.sessionIdFor('group', gid) === sid) {
                                            ownerManager = m;
                                            qScope = 'group';
                                            qPeer = gid;
                                            break;
                                        }
                                    }
                                    if (ownerManager)
                                        break;
                                }
                                catch { /* 无注册表则跳过 */ }
                            }
                        }
                        if (ownerManager && qScope && qPeer) {
                            extra = await sendQQWithMedia(ownerManager, qScope, qPeer, body, String(one.media || ''), exec);
                        }
                        else {
                            const diag = `未找到目标会话的 QQ peer(findBySessionId 与群注册表均 miss, sid=${sid.slice(0, 8)}…)`;
                            try {
                                loggerLike(exec).warn(`[session_wake] ${diag}`);
                            }
                            catch { /* */ }
                            extra = `；⚠️${diag}`;
                        }
                    }
                    return `${map[r] ?? r} (${sid.slice(0, 8)}…)${extra}`;
                }
                // ② peer 寻址
                const peer = String(one.peer_id || '');
                const sc = String(one.scope || '');
                if (!peer || !sc)
                    return '请给 session_id, 或 scope+peer_id';
                let manager = findManagerByPeer(sc, peer);
                if (!manager) {
                    const curCh = channelOf(exec);
                    if (curCh?.manager && curCh.manager.findByPeer(sc, peer))
                        manager = curCh.manager;
                    else if (curCh?.manager)
                        manager = curCh.manager;
                }
                if (!manager)
                    return '找不到会话管理器实例(无已注册实例)';
                let rec = manager.findByPeer(sc, peer);
                if (!rec) {
                    if (sc === 'c2c') {
                        return `❌ 未找到该私聊对象的真实会话(${peer.slice(0, 8)}…): 请先让对方主动私聊本 bot 一次(dock「💬聊天」里能直接发), 或用 session_id 寻址。原因: openid 按 bot 应用隔离, 乱建会话会发到错误实例`;
                    }
                    rec = await manager.getOrCreate(sc, peer, 'master', { scope: sc, targetId: peer });
                    if (!rec)
                        return `会话创建失败: ${sc} ${peer.slice(0, 8)}…`;
                }
                const sid2 = rec.sessionId;
                const mode2 = String(one.mode || 'wake');
                let r;
                if (mode2 === 'append') {
                    r = rec.agent
                        ? await safeAppendUserMessage(rec.agent, body, loggerLike(exec))
                        : 'no-session';
                }
                else {
                    r = await wakeSessionAgent(manager, sid2, loggerLike(exec), body);
                }
                let extra = '';
                if (one.send_qq !== false) {
                    extra = await sendQQWithMedia(manager, sc, peer, body, String(one.media || ''), exec);
                }
                return `${map[r] ?? r} (${sid2.slice(0, 8)}…)${extra}`;
            };
            // batch 优先(2026-09-10 主人: 多参数=一次多个会话各发不同文本)
            if (Array.isArray(args.batch) && args.batch.length > 0) {
                const results = [];
                for (const item of args.batch) {
                    if (!item || typeof item !== 'object') {
                        results.push('❌ batch 项无效');
                        continue;
                    }
                    try {
                        results.push(await sendOne(item));
                    }
                    catch (e) {
                        results.push(`❌ 发送异常: ${String(e?.message || e)}`);
                    }
                }
                return { ok: results.every((x) => x.startsWith('✅')), msg: `批量 ${results.length} 条:\n` + results.map((x, i) => `${i + 1}. ${x}`).join('\n') };
            }
            const oneR = await sendOne(args);
            return { ok: oneR.startsWith('✅'), msg: oneR };
        },
    });
    const muteStateTool = defineTool({
        name: 'group_mute_state',
        description: '群管理(读): 查看当前群禁言状态(全员模式 + 正在禁言中的成员及到期时间)。仅主人要求时调用。',
        parameters: {
            gid: { type: 'string', description: '目标群 openid(**可选**：不填=当前会话所在的群；跨群操作才传)' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `失败: ${v.msg}` }],
        },
        async execute(args, exec) {
            const ga = groupAdminOf(exec);
            if (!ga)
                return { ok: false, msg: '群管理未开启或非群会话' };
            const ctxRoot = await resolveCtxDataRoot(exec);
            const gid = String(args.gid ?? '').trim() || ga.gid || latestGroupId(ctxRoot);
            if (!gid)
                return { ok: false, msg: '当前不是群会话且未指定 gid, 无法确定目标群' };
            const r = await ga.client.getMuteState(gid);
            if (!r.ok)
                return { ok: false, msg: r.err.human };
            const mode = r.data.global_rule?.mode ?? 'none';
            const members = r.data.members ?? [];
            const lines = members.map((m) => `${m.username ?? String(m.member_openid).slice(0, 10)}… 禁言至 ${m.mute_expire_at ?? '?'}`);
            return { ok: true, msg: `全员禁言: ${mode === 'always' ? '开启' : mode === 'schedule' ? '定时' : '关闭'}\n禁言中 ${members.length} 人:\n${lines.length ? lines.join('\n') : '(无)'}` };
        },
    });
    /**
     * 撤回群消息（2026-10-20 主人需求）: 官方允许**群管理员撤回普通成员的消息**（窗口 2 分钟）。
     * msgId 来源 = 入站时记进 msg-recent 的内存缓冲（bootstrap），这里按「成员 / 最近一条」取。
     * 不新增落盘台账；缓冲只保留最近 2 分钟（容量上限 50 条），重启即清空。
     */
    const groupRecallTool = defineTool({
        name: 'group_recall',
        description: '群管理(写,危险): 撤回群消息(机器人是群管理员时可撤**普通成员**的消息; 官方窗口 2 分钟)。'
            + '\nmember=按成员 openid 撤其最近一条; 不传 member=撤群里最近一条; 也可直接给 msg_id。'
            + '\nmsgId 来自入站内存缓冲(只记最近 2 分钟/50 条, 重启清空)。仅主人明确要求时调用。'
            + '\n示例: {member:"<openid>"} / {msg_id:"ROBOT1.0_xxx"}',
        parameters: {
            gid: { type: 'string', description: '目标群 openid(**可选**：不填=当前会话所在的群；只有要操作别的群(机器人也是那个群的管理员)时才传)' },
            member: { type: 'string', description: '成员 openid(可选): 撤该成员最近一条' },
            msg_id: { type: 'string', description: '直接指定 message_id(可选, 优先于 member)' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `失败: ${v.msg}` }],
        },
        async execute(args, exec) {
            const ga = groupAdminOf(exec);
            if (!ga)
                return { ok: false, msg: '群管理未开启或非群会话' };
            const ctxRoot = await resolveCtxDataRoot(exec);
            const gid = String(args.gid ?? '').trim() || ga.gid || latestGroupId(ctxRoot);
            if (!gid)
                return { ok: false, msg: '当前不是群会话且未指定 gid, 无法确定目标群' };
            let msgId = String(args.msg_id ?? '').trim();
            let who = '';
            if (msgId === '') {
                const member = String(args.member ?? '').trim();
                const rec = latestMsgHistory('group', gid, { senderId: member || undefined, withinMs: 120_000 }, ctxRoot);
                if (!rec) {
                    return {
                        ok: false,
                        msg: member
                            ? '没找到该成员 2 分钟内的消息（msgId 只存在内存缓冲里，重启会清空；也可能超时了）'
                            : '群里 2 分钟内没有记录到可撤回的消息',
                    };
                }
                msgId = rec.id;
                who = rec.n || rec.s;
            }
            const r = await ga.client.recallMessage(gid, msgId, 'group');
            if (!r.ok)
                return { ok: false, msg: r.err.human };
            return { ok: true, msg: `✅ 已撤回${who ? ` ${who} 的` : ''}消息（msg_id=${msgId.slice(0, 18)}…）` };
        },
    });
    /**
     * 消息搜索（2026-10-20 主人需求）: 在「最近 2 分钟消息缓冲」里搜消息（**包含机器人自己发的**）。
     * 返回的 msg_id 可直接喂给 group_recall_batch。
     */
    const msgSearchTool = defineTool({
        name: 'group_msg_search',
        description: '群管理(读): 在最近 2 分钟的消息缓冲里按关键词/类型搜消息（**含机器人自己发的**），返回 msg_id 供 group_recall_batch 批量撤回。'
            + '\n缓冲不落盘、重启清空，只覆盖最近 2 分钟（官方撤回窗口）。',
        parameters: {
            gid: { type: 'string', description: '目标群 openid(**可选**：不填=当前会话所在的群；只有要操作别的群(机器人也是那个群的管理员)时才传)' },
            keyword: { type: 'string', description: '关键词(子串匹配正文; 不填=不筛)' },
            kind: { type: 'string', enum: ['text', 'image', 'voice', 'video', 'file'], description: '消息类型筛选(可选)' },
            from_self: { type: 'boolean', description: 'true=只搜机器人自己发的; false=只搜别人发的; 不填=都搜' },
            limit: { type: 'integer', description: '最多返回条数(默认 20, 上限 50)' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `失败: ${v.msg}` }],
        },
        async execute(args, exec) {
            const ga = groupAdminOf(exec);
            if (!ga)
                return { ok: false, msg: '群管理未开启或非群会话' };
            const ctxRoot = await resolveCtxDataRoot(exec);
            const gid = String(args.gid ?? '').trim() || ga.gid || latestGroupId(ctxRoot);
            if (!gid)
                return { ok: false, msg: '当前不是群会话且未指定 gid' };
            const list = readMsgHistory('group', gid, {
                keyword: args.keyword ? String(args.keyword) : undefined,
                kind: (args.kind ? String(args.kind) : undefined),
                fromSelf: typeof args.from_self === 'boolean' ? args.from_self : undefined,
                limit: Number(args.limit) || 20,
            }, ctxRoot);
            if (list.length === 0)
                return { ok: true, msg: '台账里没有命中的消息（默认只查最近 2 小时）。' + historyDebug('group', gid, ctxRoot) };
            const lines = list.map((m, i) => `${i + 1}. ${m.me ? '🤖' : '👤'}${m.n || m.s} [${m.k ?? 'text'}] ${m.x || '(无正文)'}｜id=${String(m.id).slice(0, 16)}…｜${new Date(m.t).toLocaleTimeString('zh-CN')}`);
            return {
                ok: true,
                msg: `命中 ${list.length} 条（默认最近 2 小时）:\n${lines.join('\n')}\n→ 用 group_recall_batch 传 msg_ids 批量撤回（也可以直接给它 keyword/kind 让它自己挑）`,
            };
        },
    });
    /**
     * 批量撤回 + 可选批量禁言（2026-10-20 主人需求）
     */
    /**
     * 自动撤回关键词管理（2026-10-20 主人要求：让 AI 自己维护"命中即撤/禁言"的关键词）。
     * 直接读写当前 profile 的 settings json，改完 live 生效（中间件读的是盘上兜底）。
     */
    const recallKeywordsTool = defineTool({
        name: 'recall_keywords',
        description: '自动撤回关键词管理(写): 查看/添加/删除「命中即撤回(可顺带禁言)」的关键词。全局规则(不分群)。' +
            '\naction: list(默认) / add(追加) / remove(删除) / set(整体替换) / clear(清空)' +
            '\nwords: 关键词, 多个用逗号/顿号/换行分隔' +
            '\nmuteSeconds/enable: 可选, 一起改「命中后禁言秒数」和「是否启用」；不传就不动' +
            '\n改完立刻生效(live)，不需要重启。',
        parameters: {
            action: { type: 'string', description: 'list / add / remove / set / clear', enum: ['list', 'add', 'remove', 'set', 'clear'] },
            words: { type: 'string', description: '关键词(多个用逗号/顿号/换行分隔)' },
            muteSeconds: { type: 'integer', description: '可选: 命中后顺带禁言秒数(0=不禁言); 不传则不改' },
            enable: { type: 'boolean', description: '可选: 同时开启/关闭自动撤回; 不传则不改' },
        },
        output: {
            schema: {
                type: 'object',
                properties: { ok: { type: 'boolean' }, msg: { type: 'string' }, keywords: { type: 'array', items: { type: 'string' } } },
                additionalProperties: false,
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? String(v.msg || '') : `失败: ${String(v.msg || '')}` }],
        },
        execute: async (args) => {
            try {
                // ★★ 4.3：**按当前实例定位设置文件** —— 原来硬编码 `DSH_PROFILE || 'web'` +
                //   `im-qqbot-2.json`，多账号时会把"本实例的撤回关键词"读写到**别人**的文件里
                //   （面板改 A 账号，实际改了 B；主实例还会因为找不到 im-qqbot-2.json 而落到"最近修改的那个"）。
                //   现在与 `src/index.ts` 的写入方完全同口径：resolveProfileName() + nsPathsOf。
                const prof = resolveProfileName();
                const cfgAny = opts?.config;
                const nsOfInstance = String(cfgAny?.settingsNs || cfgAny?.ns || 'im-qqbot').trim();
                const paths = nsPathsOf(dshHomePath(), nsOfInstance, prof);
                // ★★ 4.3（第二版修正）：**读写路径必须分离**。
                //   读：新路径优先 → 老路径兜底（老数据不丢）；
                //   写：**一律写新路径**（ns-guard 的契约：写入新路径后下次读取自然命中，等于自动搬家）。
                //   原来写回 legacyFile 会让**另一个同 ns 的 profile** 通过 auto-recall 读到本 profile 的改动。
                const readFile = existsSync(paths.file) ? paths.file
                    : (existsSync(paths.legacyFile) ? paths.legacyFile : '');
                const writeFile = paths.file;
                if (!readFile) {
                    return { ok: false, msg: '找不到设置文件: ' + writeFile, keywords: [] };
                }
                const raw = JSON.parse(readFileSync(readFile, 'utf8'));
                const ga = (raw.groupAdmin = (raw.groupAdmin || {}));
                const ar = (ga.autoRecall = Object.assign({ enabled: false, mode: 'keep', keywords: [], kinds: [], muteSeconds: 0, dryRun: false }, (ga.autoRecall || {})));
                let list = Array.isArray(ar.keywords) ? ar.keywords.map(String) : [];
                const action = String(args.action || 'list');
                const words = String(args.words || '').split(/[,，、\r\n]+/u).map((x) => x.trim()).filter(Boolean);
                if (action === 'add') {
                    if (words.length === 0)
                        return { ok: false, msg: 'add 需要 words', keywords: list };
                    const set = new Set(list);
                    for (const w of words)
                        set.add(w);
                    list = Array.from(set);
                }
                else if (action === 'remove') {
                    if (words.length === 0)
                        return { ok: false, msg: 'remove 需要 words', keywords: list };
                    const rm = new Set(words);
                    list = list.filter((w) => !rm.has(w));
                }
                else if (action === 'set') {
                    list = words;
                }
                else if (action === 'clear') {
                    list = [];
                }
                // ★★ 4.3：**`list` 是纯只读**，绝不写盘 ——
                //   原来无条件 `writeFileSync`，连"只想看看有哪些词"都会把补了默认值的 raw 写回磁盘
                //   （用户手工整理过的格式被冲掉；多实例并发时还会互相覆盖）。
                //   只有真正改了东西（add/remove/set/clear，或显式传了 muteSeconds/enable）才写。
                const touched = action !== 'list'
                    || typeof args.muteSeconds === 'number'
                    || typeof args.enable === 'boolean';
                if (touched) {
                    ar.keywords = list;
                    if (typeof args.muteSeconds === 'number')
                        ar.muteSeconds = Math.max(0, Math.round(args.muteSeconds));
                    if (typeof args.enable === 'boolean')
                        ar.enabled = args.enable;
                    // ★ 4.3：**原子写 + 建目录**（这份文件存着整套实例凭据，裸 writeFileSync 写坏就全废）
                    mkdirSync(dirname(writeFile), { recursive: true });
                    // ★ 4.3：**必须 0600** —— 这份文件存着整套实例凭据（appSecret）
                    writeTextAtomic(writeFile, JSON.stringify(raw, null, 2), { mode: 0o600 });
                    // ★ 4.3：写后立刻失效 auto-recall 的 1s TTL 缓存（工具描述写着"改完 live 生效"）
                    try {
                        void import('./features/auto-recall.js').then((m) => m.invalidateAutoRecallCache(paths.file, paths.legacyFile)).catch(() => { });
                    }
                    catch { /* ignore */ }
                }
                const head = action === 'list' ? '当前关键词' : '已更新';
                return {
                    ok: true,
                    msg: head + '(' + list.length + ' 个, 启用=' + String(ar.enabled === true) + ', 禁言=' + String(ar.muteSeconds || 0) + 's): ' + (list.join(' / ') || '(空)'),
                    keywords: list,
                };
            }
            catch (e) {
                return { ok: false, msg: '操作失败: ' + (e instanceof Error ? e.message : String(e)), keywords: [] };
            }
        },
    });
    /** 踢人（2026-10-20 加；2026-11-17 官方把「批量移除」从内邀改成正式开放，实测可用） */
    const kickMemberTool = defineTool({
        name: 'group_kick',
        description: '群管理(写,危险): 把成员移出群(踢人)，可批量 ≤20。需机器人是群管理员、且平台后台勾选了「移除群成员」。**仅主人明确要求时调用**。不填 gid = 当前会话所在的群。'
            + '\n\n'
            + '⚠️ **和 `qq_group_admin`（老网页版）的分工**：\n'
            + '· 本工具走**官方 bot 接口**：不用扫码、用机器人凭据、**只认 openid**（官方成员列表还在内邀中，所以拿不到名单）。\n'
            + '· `qq_group_admin` 走 qun.qq.com 老 cgi：要主人 QQ 扫码，但**能看到 QQ 号（uin）**。\n'
            + '· **主人说"踢掉 QQ 号 123"→ 那种只能走 qq_group_admin**；手里有 openid 想免扫码批量踢 → 用本工具。',
        parameters: {
            gid: { type: 'string', description: '目标群 openid(可选; 不填=当前会话所在的群)' },
            member_openids: { type: 'array', items: { type: 'string' }, description: '要移出的成员 openid(≤20 个)' },
            // ★ 2026-11-17：官方文档已删掉这个字段（请求体只剩 member_openids），
            //   但实测服务端仍认、响应里也还回 add_to_member_blacklist_fail_openids。
            //   当 deprecated 用：默认不传，只有明确要拉黑才带上。
            add_to_blacklist: { type: 'boolean', description: '（已弃用，官方 2026-11-16 从文档移除）同时加入成员黑名单(默认 false，可能随时失效)' },
        },
        output: {
            schema: {
                type: 'object',
                properties: { ok: { type: 'boolean' }, msg: { type: 'string' } },
                additionalProperties: false,
            },
            render: (_a, v) => [
                { type: 'text', text: v.ok ? String(v.msg || '') : '失败: ' + String(v.msg || '') },
            ],
        },
        execute: async (args, exec) => {
            try {
                const ga = groupAdminOf(exec);
                if (!ga)
                    return { ok: false, msg: '群管理未开启或非群会话' };
                const ctxRoot = await resolveCtxDataRoot(exec);
                const gid = String(args.gid ?? '').trim() || ga.gid || latestGroupId(ctxRoot);
                if (!gid)
                    return { ok: false, msg: '当前不是群会话且未指定 gid' };
                const ids = (Array.isArray(args.member_openids) ? args.member_openids : [])
                    .map((x) => String(x).trim())
                    .filter(Boolean)
                    .slice(0, 20);
                if (ids.length === 0)
                    return { ok: false, msg: 'member_openids 为空' };
                // ApiResult 失败结构是 { ok:false, err:{ code, human } }
                const r = (await ga.client.removeMembers(gid, ids, args.add_to_blacklist === true));
                if (r?.ok !== true) {
                    const code = String(r?.err?.code || '');
                    const human = String(r?.err?.human || '');
                    // 2026-11-17：mapErrHuman 已覆盖 40103011/40103012（两条都是"开关没开"），
                    //   所以 human 里已经带了**下一步该去哪开**，这里不再叠一堆猜的原因。
                    const tail = human && /→/.test(human) ? '' : '（常见原因: 平台未勾选该权限 / 机器人非管理员 / 对方是群主或管理员）';
                    return {
                        ok: false,
                        msg: '踢人失败: ' + (human || code || '(平台无返回)') + (code ? ' [code=' + code + ']' : '') + tail,
                    };
                }
                const failN = Array.isArray(r.data?.add_to_member_blacklist_fail_openids)
                    ? r.data.add_to_member_blacklist_fail_openids.length
                    : 0;
                return {
                    ok: true,
                    msg: '✅ 已提交移出 ' + ids.length + ' 人' + (failN > 0 ? '；加黑名单失败 ' + failN + ' 人' : ''),
                };
            }
            catch (e) {
                return { ok: false, msg: '踢人异常: ' + (e instanceof Error ? e.message : String(e)) };
            }
        },
    });
    /** 素材管理（2026-10-21 新接口 /v2/media-images/*：本地图 → qqbot-media:// 引用串） */
    function anyAdminOf(exec) {
        try {
            const s = findSessionRec(channelOf(exec), exec);
            const client = s?.ch?.manager?.groupAdmin;
            const root = String(s?.ch?.manager?.config?.dataRoot ?? '');
            if (client)
                return { client, dataRoot: root };
            for (const b of channelBridges) {
                try {
                    const c = b.manager.groupAdmin;
                    if (c)
                        return { client: c, dataRoot: String(b.manager.config?.dataRoot ?? '') };
                }
                catch { /* 跳过坏桥 */ }
            }
            return undefined;
        }
        catch {
            return undefined;
        }
    }
    const materialTool = defineTool({
        name: 'qq_material',
        description: 'QQ 素材管理(Markdown 图片): 把**本地图片**传到 QQ 平台换 qqbot-media:// 引用串，可直接写进 markdown 消息（不再需要公网图床）。限制: 单张 ≤10MB、png/jpeg/gif/webp、单机器人最多 100 张、图片滑动过期 90 天(每次被引用顺延)。action=upload 传图 / list 看已传列表 / delete 删除释放配额。',
        parameters: {
            action: { type: 'string', enum: ['upload', 'list', 'delete'], description: '默认 upload' },
            image: { type: 'string', description: 'upload: 本地图片绝对路径' },
            image_id: { type: 'string', description: 'delete: 图片 ID（list 里能看到）' },
            cursor: { type: 'string', description: 'list: 翻页游标（首页不传）' },
        },
        output: {
            schema: {
                type: 'object',
                properties: { ok: { type: 'boolean' }, msg: { type: 'string' }, url: { type: 'string' }, markdown: { type: 'string' } },
                additionalProperties: false,
            },
            render: (_a, v) => [{ type: 'text', text: String(v.msg || (v.ok ? 'ok' : '失败')) }],
        },
        execute: async (args, exec) => {
            const mat = anyAdminOf(exec);
            if (!mat)
                return { ok: false, msg: '拿不到机器人实例（没有已连接的本）' };
            const target = { apiCall: mat.client.apiCall.bind(mat.client) };
            const action = String(args.action ?? 'upload').trim() || 'upload';
            if (action === 'upload') {
                const r = await uploadMarkdownImage(target, String(args.image ?? '').trim());
                if (!r.ok)
                    return { ok: false, msg: '上传失败: ' + String(r.msg || '') };
                const name = String(args.image ?? '').split(/[\\/]/).pop() || 'image';
                const dim = r.width && r.height ? ' #' + r.width + 'px #' + r.height + 'px' : '';
                const markdown = '![' + name + dim + '](' + String(r.url) + ')';
                const head = (r.cached ? '✅ 命中本地缓存，未重复上传' : '✅ 已上传')
                    + '（' + Math.round((r.bytes ?? 0) / 1024) + 'KB'
                    + (r.width ? '，' + r.width + '×' + r.height : '') + '）';
                return { ok: true, url: String(r.url), markdown, msg: head + '\n' + markdown };
            }
            if (action === 'list') {
                const r = await listMarkdownImages(target, String(args.cursor ?? ''));
                if (!r.ok)
                    return { ok: false, msg: '查询失败: ' + String(r.msg || '') };
                const d = (r.data ?? {});
                const list = Array.isArray(d.images) ? d.images : [];
                const lines = list.slice(0, 20).map((x, i) => {
                    const exp = x.expires_at ? ' | 到期 ' + new Date(Number(x.expires_at) * 1000).toISOString().slice(0, 10) : '';
                    return i + 1 + '. ' + String(x.file_name || '?') + ' | ' + String(x.image_id || '') + exp;
                });
                const more = d.next_cursor ? '（还有下一页，cursor=' + d.next_cursor + '）' : '';
                return {
                    ok: true,
                    msg: '共 ' + String(d.total ?? list.length) + ' 张' + more + (lines.length ? '\n' + lines.join('\n') : '\n（列表为空）'),
                };
            }
            if (action === 'delete') {
                const id = String(args.image_id ?? '').trim();
                if (!id)
                    return { ok: false, msg: 'delete 需要 image_id' };
                const r = await deleteMarkdownImage(target, id);
                return r.ok
                    ? { ok: true, msg: '✅ 已删除 ' + id + '（配额已释放；已发出的消息不受影响）' }
                    : { ok: false, msg: '删除失败: ' + String(r.msg || '') };
            }
            return { ok: false, msg: '未知 action: ' + action + '（可选 upload / list / delete）' };
        },
    });
    const recallBatchTool = defineTool({
        name: 'group_recall_batch',
        description: '群管理(写,危险): 批量撤回消息 + 可选批量禁言发送者。'
            + '\n① msg_ids 直接给要撤的 id 列表; 或 ② 留空并给 keyword/kind，让它从 2 分钟缓冲里自己挑(最多 20 条)。'
            + '\nmute_seconds>0 → 对涉及的**普通成员**批量禁言(机器人自己发的会跳过)。'
            + '\ndry_run=true 只回显要撤哪些、不执行。仅主人明确要求时调用。',
        parameters: {
            gid: { type: 'string', description: '目标群 openid(**可选**：不填=当前会话所在的群；只有要操作别的群(机器人也是那个群的管理员)时才传)' },
            msg_ids: { type: 'array', items: { type: 'string' }, description: '要撤的 message_id 列表(可空: 空则按 keyword/kind 从缓冲挑)' },
            keyword: { type: 'string', description: '按关键词挑(与 msg_ids 二选一)' },
            kind: { type: 'string', enum: ['text', 'image', 'voice', 'video', 'file'], description: '按类型挑(可选)' },
            mute_seconds: { type: 'integer', description: '同时禁言发送者的秒数(0/不填=不禁言)' },
            dry_run: { type: 'boolean', description: 'true=只列出、不执行' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `失败: ${v.msg}` }],
        },
        async execute(args, exec) {
            const ga = groupAdminOf(exec);
            if (!ga)
                return { ok: false, msg: '群管理未开启或非群会话' };
            const ctxRoot = await resolveCtxDataRoot(exec);
            const gid = String(args.gid ?? '').trim() || ga.gid || latestGroupId(ctxRoot);
            if (!gid)
                return { ok: false, msg: '当前不是群会话且未指定 gid' };
            const brief = (m) => `${m.me ? '🤖' : '👤'}${m.n || m.s} [${m.k ?? 'text'}] ${(m.x ?? '').slice(0, 24)}`;
            let ids = (Array.isArray(args.msg_ids) ? args.msg_ids : []).map((v) => String(v).trim()).filter(Boolean);
            let picked = [];
            if (ids.length === 0) {
                picked = readMsgHistory('group', gid, {
                    keyword: args.keyword ? String(args.keyword) : undefined,
                    kind: (args.kind ? String(args.kind) : undefined),
                    limit: 20,
                }, ctxRoot).map((r) => ({ me: r.me, s: r.s, n: r.n, k: r.k, x: r.x, msgId: r.id }));
                ids = picked.map((p) => p.msgId);
            }
            else {
                const all = readMsgHistory('group', gid, { withinMs: 120_000, limit: 200 }, ctxRoot).map((r) => ({ me: r.me, s: r.s, n: r.n, k: r.k, x: r.x, msgId: r.id }));
                picked = all.filter((p) => ids.includes(p.msgId));
            }
            ids = ids.slice(0, 20);
            if (ids.length === 0)
                return { ok: false, msg: '没有要撤的消息（台账只查最近 2 分钟窗口，或关键词没命中）' };
            if (args.dry_run === true) {
                return {
                    ok: true,
                    msg: `[dry-run] 将撤回 ${ids.length} 条:\n${picked.slice(0, 20).map((p, i) => `${i + 1}. ${brief(p)}`).join('\n') || ids.join('\n')}`
                        + (Number(args.mute_seconds) > 0 ? `\n并禁言涉及成员 ${Number(args.mute_seconds)} 秒` : ''),
                };
            }
            let ok = 0;
            const errs = [];
            for (const id of ids) {
                const r = await ga.client.recallMessage(gid, id, 'group');
                if (r.ok)
                    ok++;
                else
                    errs.push(`…${id.slice(-6)}: ${r.err.human}`);
                await new Promise((res) => setTimeout(res, 80));
            }
            let muteNote = '';
            const secs = Math.max(0, Math.round(Number(args.mute_seconds) || 0));
            if (secs > 0 && picked.length > 0) {
                const senders = [...new Set(picked.filter((p) => !p.me && /^[0-9A-Za-z]{32}$/u.test(p.s)).map((p) => p.s))].slice(0, 20);
                if (senders.length > 0) {
                    const pad = (n) => String(n).padStart(2, '0');
                    const ex = new Date(Date.now() + secs * 1000);
                    const rfc = `${ex.getFullYear()}-${pad(ex.getMonth() + 1)}-${pad(ex.getDate())}T${pad(ex.getHours())}:${pad(ex.getMinutes())}:${pad(ex.getSeconds())}+08:00`;
                    let mOk = 0;
                    for (const sid of senders) {
                        const mr = await ga.client.setMemberMute(gid, sid, rfc);
                        if (mr.ok)
                            mOk++;
                        await new Promise((res) => setTimeout(res, 120));
                    }
                    muteNote = `\n禁言: ${mOk}/${senders.length} 人成功(${secs} 秒)`;
                }
            }
            const head = `✅ 撤回 ${ok}/${ids.length} 条`;
            const failNote = errs.length ? `\n失败:\n${errs.slice(0, 5).join('\n')}` : '';
            return { ok: ok > 0, msg: `${head}${muteNote}${failNote}` };
        },
    });
    const muteMemberTool = defineTool({
        name: 'group_mute_member',
        description: '群管理(写,危险): 禁言/解除群成员(**可批量, 单次最多 20 人**)。action=mute 禁言(seconds 秒, 默认600); unmute=解除。只能禁普通成员(群主/管理员禁不了)。' +
            '\n想按昵称禁言先用 id_lookup 拿 openid; 仅主人明确要求时调用。' +
            '\n示例: {member_openids:["<openid>"], action:"mute", seconds:600}',
        parameters: {
            gid: { type: 'string', description: '目标群 openid(**可选**：不填=当前会话所在的群；跨群操作才传)' },
            member_openids: { type: 'array', items: { type: 'string' }, required: true, description: '目标成员 openid 数组(只禁 1 个也传数组; ≤20 个; 可先用 id_lookup 按昵称查)' },
            action: { type: 'string', required: true, enum: ['mute', 'unmute'], description: 'mute 禁言 / unmute 解除' },
            seconds: { type: 'number', required: true, description: '禁言秒数(mute 时; 不需要可填 600)' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `失败: ${v.msg}` }],
        },
        async execute(args, exec) {
            const ga = groupAdminOf(exec);
            if (!ga)
                return { ok: false, msg: '群管理未开启或非群会话' };
            const ctxRoot = await resolveCtxDataRoot(exec);
            const gid = String(args.gid ?? '').trim() || ga.gid || latestGroupId(ctxRoot);
            if (!gid)
                return { ok: false, msg: '当前不是群会话且未指定 gid, 无法确定目标群' };
            const secs = Math.max(1, Math.min(30 * 86400, Math.round(Number(args.seconds ?? 600))));
            const pad = (n) => String(n).padStart(2, '0');
            const expire = args.action === 'mute' ? new Date(Date.now() + secs * 1000) : null;
            const rfc = expire
                ? `${expire.getFullYear()}-${pad(expire.getMonth() + 1)}-${pad(expire.getDate())}T${pad(expire.getHours())}:${pad(expire.getMinutes())}:${pad(expire.getSeconds())}+08:00`
                : null;
            const all = (Array.isArray(args.member_openids) ? args.member_openids : [])
                .map((v) => String(v).trim()).filter(Boolean)
                .map((v) => (v.startsWith('<@') && v.endsWith('>') ? v.slice(2, -1) : v)) // 容错: 直接贴 <@openid> 也认
                .filter((v, i, arr) => arr.indexOf(v) === i);
            if (all.length === 0)
                return { ok: false, msg: 'member_openids 至少给一个 openid' };
            const ids = all.slice(0, 20); // 官方单次 ≤20 人
            let okCount = 0;
            const errs = [];
            for (const id of ids) {
                const rr = await ga.client.setMemberMute(gid, id, rfc);
                if (rr.ok)
                    okCount++;
                else
                    errs.push(`…${id.slice(-4)}: ${rr.err.human}`);
                if (ids.length > 1)
                    await new Promise((res) => setTimeout(res, 120)); // 略停, 别撞频控
            }
            if (okCount === 0)
                return { ok: false, msg: errs[0] ?? '禁言失败' };
            const over = all.length > 20 ? ` (超出 20 人的 ${all.length - 20} 个已忽略, 请分两次)` : '';
            const failNote = errs.length ? ` · 失败 ${errs.length} 人(${errs.slice(0, 3).join('; ')})` : '';
            return {
                ok: true,
                msg: args.action === 'mute'
                    ? `✅ 已禁言 ${okCount}/${ids.length} 人, ${Math.round(secs / 60)} 分钟后自动解除${failNote}${over}`
                    : `✅ 已解除禁言 ${okCount}/${ids.length} 人${failNote}${over}`,
            };
        },
    });
    /**
     * 昵称/群名 → openid(2026-09-12 主人要求) —— AI 想**主动 @ 一个没 @ 过她的人**、或按名字禁言时,
     * 必须先拿到 openid 才能写出 `<@openid>`。官方「群成员列表」未开放(调用得 11253),
     * 所以数据源是: ①本地群成员台账 `{dataRoot}/表情包/group-members.jsonl`(在群里发过言的人 + 入群申请写入的人)
     * ②群注册表 groups.json(群名 → 群 openid)。
     * ⚠️ 从没发过言、没申请过入群的人查不到 —— 官方不给名单导致的硬限制, 不是 bug。
     */
    const idLookupTool = defineTool({
        name: 'id_lookup',
        description: '按**昵称/群名**查 openid(主动 @ 人、禁言、跨群发消息前用它拿 id)。**支持一次查多个名字**。' +
            '\n数据源: 群注册表(群名) + 本地群成员台账(在群里发过言/申请过入群的人)。' +
            '\n⚠️ 从没发过言、没申请过入群的人查不到(官方群成员列表接口未开放)。' +
            '\n示例: {names:["小云","阿水"]} · {names:["小云"], gid:"<群openid>"} · {names:["测试群"], kind:"group"}',
        parameters: {
            names: { type: 'array', items: { type: 'string' }, required: true, description: '一个或多个昵称/群名片段(最多 10 个; 单个也传数组; 空格分隔=多词全命中)' },
            gid: { type: 'string', description: '限定某个群的成员(可选; 不填=查全部已知群)' },
            kind: { type: 'string', enum: ['member', 'group', 'all'], description: 'member=只查人(默认) / group=只查群 / all=都查' },
            limit: { type: 'number', description: '**每个**名字最多返回几条(1~10, 默认 3)' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `失败: ${v.msg}` }],
        },
        async execute(args) {
            const raw = Array.isArray(args.names) ? args.names : (args.names ?? args.name);
            const kws = (Array.isArray(raw) ? raw : [raw])
                .map((v) => String(v ?? '').trim().toLowerCase()).filter(Boolean).slice(0, 10);
            if (kws.length === 0)
                return { ok: false, msg: 'names 至少给一个昵称' };
            const wantGid = String(args.gid ?? '').trim();
            const kind = String(args.kind ?? 'member');
            const limit = Math.max(1, Math.min(10, Math.round(Number(args.limit ?? 3))));
            const roots = new Set();
            for (const m of managersOf())
                roots.add(m.dataRoot);
            // 群注册表(gid → 群名/最近活跃): 多个 dataRoot 聚合, lastAt 新者胜
            const groups = new Map();
            for (const root of roots) {
                try {
                    const reg = JSON.parse(readFileSync(groupRegistryPath(root), 'utf8'));
                    for (const [gid, v] of Object.entries(reg ?? {})) {
                        const name = String(v?.name ?? '');
                        const lastAt = Number(v?.lastAt ?? 0);
                        const cur = groups.get(gid);
                        if (!cur || lastAt > cur.lastAt)
                            groups.set(gid, { name: name || cur?.name || '', lastAt });
                    }
                }
                catch { /* 该 root 没有注册表 */ }
            }
            // 台账只读一次(按词重复读纯浪费), 按 openid 合并群列表
            const people = new Map();
            if (kind !== 'group') {
                for (const root of roots) {
                    try {
                        for (const m of readGroupMembers(join(root, '表情包'), wantGid || undefined)) {
                            const cur = people.get(m.mid);
                            if (!cur) {
                                people.set(m.mid, { name: m.name ?? '', gids: new Set([m.gid]), lastSeen: m.lastSeen, count: m.count });
                                continue;
                            }
                            cur.gids.add(m.gid);
                            if (m.lastSeen > cur.lastSeen) {
                                cur.lastSeen = m.lastSeen;
                                if (m.name)
                                    cur.name = m.name;
                            }
                            cur.count += m.count;
                        }
                    }
                    catch { /* 无台账则跳过 */ }
                }
            }
            const gName = (gid) => groups.get(gid)?.name || `群…${gid.slice(-4)}`;
            const out = [];
            for (const kw of kws) {
                let hit = 0;
                if (kind !== 'group') {
                    const matched = [...people.entries()]
                        .filter(([, v]) => v.name.toLowerCase().includes(kw))
                        .sort((a, b) => b[1].lastSeen - a[1].lastSeen)
                        .slice(0, limit);
                    for (const [mid, v] of matched) {
                        out.push(`${v.name} ${mid}  在: ${[...v.gids].map(gName).join(', ')}`);
                        hit++;
                    }
                }
                if (kind !== 'member') {
                    for (const [gid, v] of groups) {
                        if (hit >= limit)
                            break;
                        if (!v.name.toLowerCase().includes(kw))
                            continue;
                        out.push(`群 ${v.name} ${gid}`);
                        hit++;
                    }
                }
                if (hit === 0)
                    out.push(`${kw} → 没查到(台账只记发过言 / 申请过入群的人)`);
            }
            return { ok: true, msg: out.join('\n') };
        },
    });
    // tools_reload: 热刷新 QQ 通道工具(2026-09-08, 主人建议)——AI 自己写完扩展工具后,
    // 调本工具即可让新扩展注册进当前会话(等价于 /tools-reload 斜杠), 不再依赖主人手发。
    const toolsReloadTool = defineTool({
        name: 'tools_reload',
        description: '热刷新 QQ 通道工具与扩展命令: 重新扫描扩展目录(.qqbot-extensions 的 tools 与 commands)并重载内置工具。写完/更新扩展工具或扩展命令后调用一次, 下条消息即可用新工具(等价于 /tools-reload)。开发/装配用, 平时不需要调。',
        parameters: {},
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `失败: ${v.msg}` }],
        },
        async execute(_args, exec) {
            const sess = findSessionRec(channelOf(exec), exec);
            if (!sess)
                return { ok: false, msg: '未找到当前 QQ 会话：可能刚重启或会话已空闲回收 —— 请回到**原来那个** QQ 会话发一条消息激活（群里要 @ 我；在别的会话发只会新建记录，救不了这条）' };
            try {
                const summary = await sess.ch.manager.reloadAllChannelTools();
                return { ok: true, msg: summary };
            }
            catch (e) {
                return { ok: false, msg: e instanceof Error ? e.message : String(e) };
            }
        },
    });
    // quote_view: 查看引用内容(2026-09-13 主人定, 省 token) ——
    //   引用原文超过 60 字时, 入站上下文只给**前 60 字**, 全文落在
    //   `{dataRoot}/.qqbot/quote-cache.json`(**每会话最多 10 条**), 需要时用本工具取完整原文。
    //   ⚠️ 工具描述**刻意写四个字**(主人要求): 描述进 system prompt, 越短越省。
    const quoteViewTool = defineTool({
        name: 'quote_view',
        description: '查看引用内容',
        parameters: {
            idx: { type: 'integer', description: '引用编号(默认最新一条)' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: {
                    ok: { type: 'boolean', required: true },
                    msg: { type: 'string', required: true },
                    text: { type: 'string' },
                },
            },
            render: (_a, v) => [
                { type: 'text', text: v.ok ? (v.text || '') : `查询失败: ${v.msg}` },
            ],
        },
        async execute(args, exec) {
            try {
                const s = findSessionRec(channelOf(exec), exec);
                const mgr = s?.ch?.manager;
                const rec = s?.rec;
                const dataRoot = String(mgr?.dataRoot || '');
                if (!dataRoot || !rec?.scope || !rec?.peerId)
                    return { ok: false, msg: '未找到当前 QQ 会话：可能刚重启或会话已空闲回收 —— 请回到**原来那个** QQ 会话发一条消息激活（群里要 @ 我；在别的会话发只会新建记录，救不了这条）' };
                const rawIdx = args.idx;
                const idx = typeof rawIdx === 'number' && Number.isFinite(rawIdx) ? rawIdx : undefined;
                const e = getQuote(dataRoot, `${rec.scope}:${rec.peerId}`, idx);
                if (!e)
                    return { ok: false, msg: '没有缓存的引用(短引用不缓存; 或这条引用是更早的、已被 10 条上限挤掉)' };
                return { ok: true, msg: `引用#${e.id}`, text: `引用#${e.id}${e.sender ? `（${e.sender}）` : ''}: ${e.text}` };
            }
            catch (err) {
                return { ok: false, msg: err instanceof Error ? err.message : String(err) };
            }
        },
    });
    // people_memo: 群友小传（2026-09-13 主人定）—— 文字版好感度的本体。
    //   记一行(同一人一天最多一条) / 查看 / 删除（群里一句"别记人家"就删）。描述刻意写短。
    const peopleMemoTool = defineTool({
        name: 'people_memo',
        description: '群友小传: 记一行/查看/删除。当群友说出自己的喜好/经历/身份等"旁人能复述的事实"时, 顺手记一条(同一人一天最多 3 条); 想归到八栏就带前缀, 如"喜好：最近在玩XX"(不带前缀则进记事区); 只写事实, 不写评价与猜测',
        parameters: {
            who: { type: 'string', required: true, description: '群友昵称或 openid' },
            line: { type: 'string', description: '要记的一行; 不传=只看' },
            del: { type: 'boolean', description: 'true=删掉这个人的小传' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.msg }],
        },
        async execute(args, exec) {
            try {
                const a = args;
                const s = findSessionRec(channelOf(exec), exec);
                const mgr = s?.ch?.manager;
                const rec = s?.rec;
                const dataRoot = String(mgr?.dataRoot || '');
                if (!dataRoot)
                    return { ok: false, msg: '未找到当前会话的数据根' };
                // who → 平台用户 ID（兼容 QQ 32位 hex、飞书 ou_/oc_/on_、Telegram/Discord 数字 ID、Slack U/C 前缀）: 非 ID 才按昵称查群成员表
                let key = String(a.who || '').trim();
                const looksLikeUserId = /^(?:[0-9A-Fa-f]{16,}|(?:ou|on|oc|u|c|tg|dc)_[0-9A-Za-z_-]{4,}|\d{5,24})$/i.test(key);
                if (!looksLikeUserId && rec?.scope === 'group' && rec.peerId) {
                    try {
                        const dataDir = join(dataRoot, '表情包');
                        const mems = readGroupMembers(dataDir, rec.peerId) || [];
                        const hit = mems.find((m) => m && m.name === key) || mems.find((m) => m && typeof m.name === 'string' && m.name.includes(key));
                        if (hit && hit.mid)
                            key = hit.mid;
                    }
                    catch { /* 用昵称兜底当 key */ }
                }
                if (a.del) {
                    const r = deleteMemo(dataRoot, key);
                    return { ok: r.ok, msg: r.ok ? '好, 已经把 ' + a.who + ' 那份小传删掉了, 以后也不记他' : r.msg };
                }
                if (a.line) {
                    const r = appendMemoLine(dataRoot, key, a.line, { name: a.who, force: false });
                    return { ok: r.ok, msg: r.ok ? '记下了: ' + a.line.slice(0, 60) : r.msg };
                }
                const cur = readMemo(dataRoot, key);
                if (cur)
                    return { ok: true, msg: cur.slice(0, 1200) };
                const all = listMemos(dataRoot);
                return { ok: true, msg: '还没有 ' + a.who + ' 的小传。现有 ' + all.length + ' 份: ' + all.slice(0, 8).map((x) => x.key).join(', ') };
            }
            catch (e) {
                return { ok: false, msg: e instanceof Error ? e.message : String(e) };
            }
        },
    });
    // 逐个注册并记录结果(便于线上定位是哪个工具失败)
    // 供 syncContextTools 动态挂载用（apply 早于 pre-step，填好即可）
    // ⚠️ 2026-10-07 修（主人实测："明明没开无上下文模式，也冒出 context_compact / context_drop /
    //   context_memo 三个工具"）：
    //   这里原来写死 `syncContextTools(ctx, true)` ⇒ 把三个上下文工具**无条件**注册进了**插件作用域**；
    //   而真正按会话开关裁决的是 pre-step 那次（作用在 **agent 作用域**）—— **两次是不同对象**，
    //   所以"开则保持、关则注销"压根够不到 apply 这一份 ⇒ **没开的会话也能调用**（与设计
    //   "只在「无上下文模式+智能判断」开启时出现"冲突）。
    //   现在传 false：插件作用域不再预注册这三个工具（②段的 QQ 群管理工具照旧挂，语义不变），
    //   三者完全交给 pre-step 按会话裁决 —— 开了的会话照挂，没开的会话真的没有。
    //   ⛔ 别再改回 true：那等于给所有会话开后门。
    //   代价：插件作用域不再"提前"备一份，开启的会话若在极早期回合看不到工具，等下一个 step
    //   （pre-step 每个 step 都跑）即出现 —— 比"人人都有"划算得多。
    // ⚠️ 2026-10-09 **第二次修正**（实测抓到；主人定的"注册不动 + 实时剪枝"要落地必须这样）：
    //   ⛔ **不要在这里注册那三个上下文工具** —— 本函数是"每会话"被调用的
    //      （session-manager 传进来的是 **agentCtx**），在这儿 register 等于注册进**该 agent 作用域**；
    //      而 `restrict({deny})` 按宿主文档**只过滤"继承来的"（全局层 + 祖先层）工具，
    //      管不到本作用域自己注册的** ⇒ 剪枝永远打空
    //      （trace 原话：`restrict 失败: names unknown global tools "context_memo","context_compact","context_drop"`）。
    //   ✅ 全局注册统一交给 session-manager 的 pre-step 用**插件根 ctx** 做：
    //      `ensureContextToolsGlobal(this.ctx)` —— 它内部用 `ctx.get('tools')` 取服务，绕开 inject 限制。
    //   这里只保留下面 ②段"QQ 群管理工具"的按会话注册（那本来就是会话级工具）。
    /**
     * 工具定义（2026-11-26，issue #94）。
     *
     * ★ `scope` 是**必填**的：它决定这个工具在「只要私聊」这类配置下会不会被注册。
     *   必填的意义 —— 新增工具时忘了标记，TypeScript 直接报错，而不是运行时静默漏掉，
     *   让用户再提一次「XX 工具关不掉」（这正是 issue #94 的成因）。
     *     · group  纯群治理（没有群就是空壳）
     *     · cross  跨会话投递（私聊用户也可能要）
     *     · memo   人物记忆
     *     · base   其余：媒体 / 表情 / 会话控制 / 定时
     */
    const toolDefs = [
        { name: 'send_media', tool: sendMediaTool, scope: 'base' },
        { name: 'download_im_media', tool: downloadImMediaTool, scope: 'base' },
        { name: 'recall_message', tool: recallTool, scope: 'base' },
        { name: 'text_wait', tool: textWaitTool, scope: 'base' },
        { name: 'quote_view', tool: quoteViewTool, scope: 'base' },
        { name: 'people_memo', tool: peopleMemoTool, scope: 'memo' },
        // ⚠️ 2026-12-05（外部审查）：这里原来有个永远为空的三元 spread（两个分支都是 `[]`），
        //   注释却写着「全局开关开启时才出现」，纯误导。那三个工具
        //   （context_memo / context_compact / context_drop）早就按会话动态注册了，
        //   见 `syncChannelScopedTools`。连带的进程级开关三件套也已删除。
        { name: 'tools_reload', tool: toolsReloadTool, scope: 'base' },
        { name: 'reply_gate', tool: replyGateTool, scope: 'base' },
        { name: 'outbound_mode', tool: outboundModeTool, scope: 'base' },
        { name: 'group_join_requests', tool: listJoinRequestsTool, scope: 'group' },
        { name: 'group_approve_join', tool: approveJoinTool, scope: 'group' },
        { name: 'group_join_auto', tool: autoApproveJoinTool, scope: 'group' },
        { name: 'group_mute_state', tool: muteStateTool, scope: 'group' },
        { name: 'group_mute_member', tool: muteMemberTool, scope: 'group' },
        { name: 'group_recall', tool: groupRecallTool, scope: 'group' },
        { name: 'group_msg_search', tool: msgSearchTool, scope: 'group' },
        { name: 'group_recall_batch', tool: recallBatchTool, scope: 'group' },
        { name: 'recall_keywords', tool: recallKeywordsTool, scope: 'group' },
        { name: 'group_kick', tool: kickMemberTool, scope: 'group' },
        { name: 'qq_material', tool: materialTool, scope: 'base' },
        { name: 'id_lookup', tool: idLookupTool, scope: 'cross' },
        { name: 'session_list', tool: sessionListTool, scope: 'cross' },
        { name: 'session_wake', tool: sessionWakeTool, scope: 'cross' },
        { name: 'broadcast_send', tool: broadcastSendTool, scope: 'cross' },
        { name: 'target_group', tool: targetGroupTool, scope: 'cross' },
        { name: 'list_stickers', tool: listStickersTool, scope: 'base' },
        { name: 'sticker_tag', tool: tagStickerTool, scope: 'base' },
        { name: 'sticker_delete', tool: deleteStickerTool, scope: 'base' },
        { name: 'sticker_restore', tool: restoreStickerTool, scope: 'base' },
        { name: 'sticker_stats', tool: statsStickerTool, scope: 'base' },
        { name: 'sticker_untagged', tool: untaggedStickerTool, scope: 'base' },
        { name: 'schedule_timer', tool: scheduleTimerTool, scope: 'base' },
        { name: 'schedule_cancel', tool: scheduleCancelTool, scope: 'base' },
    ];
    // ★ 2026-11-26（issue #94）：内置工具终于也有「条件可见」了 ——
    //   照抄扩展工具那套 `enabled(env)` 的语义（见 extension-store.ts 的同名注释）：
    //   **注册前判定，返回 false 就 continue ⇒ AI 完全看不见**，
    //   而不是"看得见但报错"。这样它的 describe 也不再每轮占 context。
    //   判定为假时顺手回收旧句柄（若之前注册过），实现「关了就是真关」。
    const skipped = [];
    const myDisposers = disposerBucketOf(ctx); // ★ P0-4：按本 agent 分桶
    let okCount = 0; // ★ P1-4：真实注册成功数（原口径把失败也算进去了）
    // ★★ Batch 3.4：签名缓存 —— 同一 agentCtx 上「代次 + 可见性配置 + 可见工具集合」都没变，
    //   直接跳过整轮 register。`ensureChannelTools` 是**每条入站消息**调 2~3 次，
    //   原先每次都全量重跑几十个 `ctx.tools.register`、靠 "already registered" 异常兜底，
    //   等于每步白烧几十次注册尝试 + 每步都在拍工具表。
    //   失效条件任一命中即重挂（gen 由 reloadAllChannelTools / 示例覆盖递增）。
    //   ⚠️ 必须同时要求 `myDisposers.size > 0`：桶空了说明上次注册的早就没了（铁律 8 教训），
    //   这时"缓存说挂过了"就是假的，必须重来。
    const visibleDefs = toolDefs.filter((t) => toolVisible(t.name, t.scope, opts?.config));
    const mountSig = `${builtinMountGen()}|${JSON.stringify(opts?.config?.visibility?.tools ?? null)}|${visibleDefs.map((t) => t.name).join(',')}`;
    const prevMount = builtinMountStateOf().get(ctx);
    // ★ 评审 Major：`visibleDefs.length === 0`（用户把内置工具全隐藏了）时桶本来就是空的，
    //   不能因为 `size === 0` 就每回合空转重挂一次。
    const mountUnchanged = prevMount?.sig === mountSig
        && (myDisposers.size > 0 || visibleDefs.length === 0);
    if (mountUnchanged) {
        diag(`内置工具签名未变(${visibleDefs.length} 个)，跳过重复挂载`);
    }
    else {
        // ★ 评审 Major：只要有一个工具**真的注册失败**（不是 already registered），
        //   就不能缓存签名 —— 否则下条消息看到「签名相同 + 桶非空」直接跳过，
        //   失败的那个工具永远不会自动重试（显式 /tools-reload 才能救）。
        let hasRegError = false;
        for (const t of toolDefs) {
            if (!toolVisible(t.name, t.scope, opts?.config)) {
                const stale = myDisposers.get(t.name);
                if (stale) {
                    try {
                        stale();
                    }
                    catch { /* 旧句柄已失效 */ }
                    myDisposers.delete(t.name);
                }
                skipped.push(t.name);
                diag(`条件隐藏(配置关闭): ${t.name}`);
                continue;
            }
            try {
                // ★ 收下 disposer（original 是直接丢弃的，于是「热关闭」不可能 —— issue #94 的另一半）
                const dispose = ctx.tools.register(t.tool);
                if (typeof dispose === 'function')
                    myDisposers.set(t.name, dispose);
                okCount += 1;
                ctx.logger?.info?.(`[channel-tools] 已注册: ${t.name}`);
                diag(`注册成功: ${t.name}`);
            }
            catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                // 重复注册(already registered)= 幂等全量重跑的正常现象, 静默跳过不刷日志
                if (/already registered/i.test(msg)) {
                    diag(`注册幂等跳过(已存在): ${t.name}`);
                    continue;
                }
                hasRegError = true;
                ctx.logger?.warn?.(`[channel-tools] 注册失败 ${t.name}: ${msg}`);
                diag(`注册失败: ${t.name} → ${msg}`);
            }
        }
        if (hasRegError) {
            // 不写签名（并删掉旧的）⇒ 下条消息会重新走一遍，失败的工具有机会自愈
            builtinMountStateOf().delete(ctx);
        }
        else {
            builtinMountStateOf().set(ctx, { sig: mountSig });
        }
    }
    // 一行可验证的收尾日志（issue #94 的验收标准：从「能关」变成「能验证关了」）
    // ★ P1-3：ensureChannelTools 是**每条入站消息**调一次，全量打 info 会把日志淹掉。
    //   只在「本次有隐藏」或「隐藏集合变了」时打 info，其余降到 diag。
    //   ★ Batch 3.4：跳过挂载的那几次不打日志（否则每条消息都刷一行）。
    const sig = skipped.join(',') || '(none)';
    if (mountUnchanged) {
        /* 没动工具表，不刷日志 */
    }
    else if (sig !== lastVisibilitySig) {
        lastVisibilitySig = sig;
        if (skipped.length > 0) {
            ctx.logger?.info?.(`[channel-tools] 按配置隐藏 ${skipped.length} 个工具（${okCount}/${toolDefs.length} 已注册）: ${skipped.join(', ')}`);
        }
        else {
            ctx.logger?.info?.(`[channel-tools] 全部 ${toolDefs.length} 个工具已注册（未配置隐藏）`);
        }
    }
    else {
        diag(`可见性未变: ${okCount}/${toolDefs.length} 已注册, 隐藏 ${skipped.length}`);
    }
    // ══════════════════════════════════════════════════════════════════════════
    // expose:'all' 支撑（2026-10-10 主人定）—— 扩展工具的"跨通道"能力
    // ══════════════════════════════════════════════════════════════════════════
    // 背景：扩展工具的执行体一直靠 `findSessionRec(当前 agent)` 拿 manager/sender，
    //   而这条链**只在 QQ 会话里成立** —— 在 web / 终端会话里调用，manager 是空的，
    //   工具就变成空壳（拿不到 appId，也发不出消息）。
    // 做法：工具文件里声明 `expose: 'all'` 之后 ——
    //   ① 注册名带上**人设 id**（`<name>@<preset>`，如 `send_texts@whale`）标明归属；
    //   ② 执行时注入 `env.qq` = 该人设实例的"QQ 账号包"：
    //      { preset, appId, appSecret, owners, groups[], c2c[], sender,
    //        sendText / sendMarkdown / sendImage, apiCall }
    //      ⇒ 非 QQ 会话也能把消息发进**指定的群 / 私聊**。
    // 不声明 expose 的工具**行为完全不变**（向后兼容）。
    // ⚠️ 安全性：这些参数只交给本机 `.qqbot-extensions/tools/*.mjs`（主人自己写的代码），
    //    与内置工具同权限；别把它当成"对外暴露的口子"。
    // ── P4.2 用户扩展工具: 扫描 {cwd}/.qqbot-extensions/tools/ 并注册 ──
    // 扩展文件 run(args, env) 可拿: { cwd, manager, sender, replyTarget, logger }
    // (调用方 session-manager 已 await mountChannelTools, 此处 await 加载不影响时序)。
    try {
        const qqCh = (() => {
            try {
                return ctx.get?.('qqChannel');
            }
            catch {
                return undefined;
            }
        })();
        // 扫描根解析: 扩展目录挂在插件数据根(dataRoot=config.dataRoot||cwd), 与工作区其他文件分离。
        //  ①agent ctx qqChannel; ②全局桥(热刷/自愈路径 ctx 可能无 qqChannel); ③ctx.cwd; ④进程 cwd
        const bridgeCh = channelBridges.length ? channelBridges[channelBridges.length - 1] : undefined;
        // ★★ 2026-11-06：**显式参数最优先**（多实例下其余几条都不可靠，见函数头注释）
        const extRoot = (opts?.dataRoot && String(opts.dataRoot).trim())
            || qqCh?.manager?.dataRoot
            || bridgeCh?.manager?.dataRoot
            || qqCh?.manager?.cwd
            || bridgeCh?.manager?.cwd
            || ctx.cwd
            || process.cwd();
        const workCwd = (opts?.cwd && String(opts.cwd).trim())
            || qqCh?.manager?.cwd
            || bridgeCh?.manager?.cwd
            || ctx.cwd
            || process.cwd();
        const defs = await loadExtensionTools(extRoot, (ctx.logger ?? console));
        extDiag(`apply extRoot=${extRoot} defs=${defs.length} qqCh=${!!qqCh} bridge=${!!bridgeCh}`);
        // ── 同名扩展工具「热替换」(2026-09-15 主人踩坑后加) ──────────────────────
        //  症状: 改**已有**扩展工具的逻辑 → tools_reload 报"完成"，但跑的还是旧实现
        //        （dsh 的 registry 对重名直接抛 'already registered'，这里只能 catch 跳过）。
        //  根因: 上一版只"新增"，没有回收入口。而 `ctx.tools.register()` 其实**返回 disposer**
        //        （dsh-tools 的 `register(definition): () => void`）→ 先 dispose 旧的再注册新的即可。
        //  ⚠️ disposer 不能存在模块变量里: 热刷是用 `?hot=<ts>` 重新 import 本模块的，
        //     新模块的模块级 Map 是空的、认不出上次注册的东西 → 必须存在 **globalThis 上的
        //     WeakMap(ctx)** 才跨模块实例可见（也顺带不污染 ctx 对象）。
        //  安全边界: 只 dispose"我们自己注册过、且名字对得上"的工具；别人注册的同名工具照旧走
        //     原来的 catch 跳过分支（行为不变）。
        const disposeStore = (() => {
            const g = globalThis;
            const KEY = Symbol.for('im-qqbot.extToolDisposers');
            let store = g[KEY];
            if (!store) {
                store = new WeakMap();
                g[KEY] = store;
            }
            return store;
        })();
        const myDisposers = (() => {
            const k = ctx;
            let m = disposeStore.get(k);
            if (!m) {
                m = new Map();
                disposeStore.set(k, m);
            }
            return m;
        })();
        // ★★ 2026-11-06（主人："v1.11.42 为什么没这问题？它只在 QQ 入站后注册"）：
        //   **根因就是"反复拆装"**。v1.11.42 只有 inbound 一条路径，且重名时静默跳过
        //   ⇒ 工具只被"加"过一次，之后一直用着。
        //   现在多了 agent/created / claimed / getOrCreate×2 / 预热 五条路径，
        //   每回合都跑一遍这段，而下面的热替换是**先 dispose 旧的、再 register 新的** ——
        //   只要 register 有一次失败（schema 不合、依赖加载异常…），
        //   旧的就没了、新的也没上 ⇒ **工具永久消失**。
        //   resource_lookup 最惨：它最早注册、disposer 在 globalThis 留得最久，
        //   "先拆"的次数最多，而它偏偏有外部依赖（opencc-js），最容易注册失败。
        //
        //   **修法**：签名缓存 —— 这份 defs 和上次注册的**一模一样**时，
        //   一根手指都不动（不拆、不建、零风险）。只有你真的改了 .mjs，才走热替换。
        const extSigStore = (() => {
            const g = globalThis;
            const KEY = Symbol.for('im-qqbot.extToolSig');
            let st = g[KEY];
            if (!st) {
                st = new WeakMap();
                g[KEY] = st;
            }
            return st;
        })();
        const extSigOf = (list) => {
            try {
                // ★★ 2026-11-14（主人实测：修了扩展的 ReferenceError，tools_reload 之后照旧报旧错）：
                //   签名以前只比 name/description/schema/expose —— **改实现不改 schema 时签名一模一样**，
                //   于是走"未变化，跳过重复注册" ⇒ 新模块永远进不来，热刷形同虚设。
                //   现在把每个工具的源文件 mtime 一起算进来（extension-store 加载时已带上 `def.mtime`）。
                return list
                    .map((d) => `${d.name}|${String(d.expose ?? '')}|${String(d.mtime ?? '')}`
                    + `|${String(d.description ?? '').slice(0, 40)}|${JSON.stringify(d.inputSchema ?? {})}`)
                    .join('\n');
            }
            catch {
                return '';
            }
        };
        const curSig = extSigOf(defs);
        const prevSig = extSigStore.get(ctx);
        // ★★ 2026-12-15（反重力破案 · DSH 0.3 的 ToolStep.declares 引用恒等）：
        //   0.3 每一步开头 AgentLoop 把 ctx.tools.getAll(agent) 捕获为 ToolStep，
        //   之后模型调用时必须 `entries.get(name) === definition`（严格同一个对象引用）。
        //   而 `hasConditional` 在 0.3 上恒 true（whenSupported=false + 有 enabled 工具）
        //   ⇒ 每轮 mountChannelTools 都全量热替换（prev() 注销旧对象 → defineTool 新对象）
        //   ⇒ 快照里的旧对象和注册表里的新对象对不上 ⇒ unknown tool。
        //   ⇒ 逐工具签名：没变的工具**不碰**（引用恒定），只有该 .mjs 真改了才重建。
        const extItemSigStore = (() => {
            const g = globalThis;
            const KEY = Symbol.for('im-qqbot.extToolItemSig');
            let st = g[KEY];
            if (!st) {
                st = new WeakMap();
                g[KEY] = st;
            }
            return st;
        })();
        // ★ 复审修（反重力 Major #1）：**计数器也必须挂 globalThis** ——
        //   原来 `let extRegIdNext = 1` 是函数局部变量，每次进 mountChannelTools 都重置 ⇒
        //   registry 重建后的新对象又拿到 id=1 ⇒ ar:<id> 与 setSig 的「重建检测」全废。
        const extRegState = (() => {
            const g = globalThis;
            const KEY = Symbol.for('im-qqbot.extToolRegIds');
            let st = g[KEY];
            if (!st) {
                st = { ids: new WeakMap(), next: 1 };
                g[KEY] = st;
            }
            return st;
        })();
        const extRegIdOf = (r) => {
            if (!r || typeof r !== 'object')
                return 0;
            let id = extRegState.ids.get(r);
            if (!id) {
                id = extRegState.next++;
                extRegState.ids.set(r, id);
            }
            return id;
        };
        // ★ 复审修（兔子 Major + Gemini/反重力）：**注册通道 tag 必须进签名** ——
        //   raw ↔ agent-registry 切换（或 registry 重建）要重新 register，否则缓存会跳过迁移
        //   ⇒ reg.set() 报 unregistered tool ⇒ 整批条件工具被清空。
        //   同时：description 取全文（不再截 40 字）、JSON.stringify 包 try/catch（防 schema 序列化异常炸掉循环）。
        const extItemSigOf = (d, channelTag) => {
            try {
                return `${d.name}|${String(d.expose ?? '')}|${String(d.mtime ?? '')}|${String(d.description ?? '')}|${JSON.stringify(d.inputSchema ?? {})}|${channelTag}`;
            }
            catch {
                return `${d.name}|${String(d.mtime ?? '')}|${channelTag}`;
            }
        };
        /** AgentToolRegistry.set() 幂等：按 agent 记上次 names 签名（不变就跳过 set，避免每轮空刷） */
        const extArSetSigStore = (() => {
            const g = globalThis;
            const KEY = Symbol.for('im-qqbot.extToolArSetSig');
            let st = g[KEY];
            if (!st) {
                st = new WeakMap();
                g[KEY] = st;
            }
            return st;
        })();
        let extItemSigs = extItemSigStore.get(ctx);
        if (!extItemSigs) {
            extItemSigs = new Map();
            extItemSigStore.set(ctx, extItemSigs);
        }
        // ★ 2026-11-14（主人实测：改完 lib / 重启后工具还是隐藏）：
        //   签名缓存只比 name/desc/schema —— `enabled` 是**运行时**判据（Key/provider 变了它就该变），
        //   不能参与"没变化就跳过"的短路，否则配置改了也不会重新求值。
        //   ⇒ 只要有一个工具声明了 enabled，就每次注册都重新走一遍（判定很轻，纯内存）。
        // ★★ 2026-11-14（宿主 0.2.2+ 的 `register(def, { when })` —— 官方条件可见性）：
        //   以前只能"注册/不注册"二选一，而且判据在**注册时刻**求值，拿不到"这一步用哪个模型服务商"；
        //   现在宿主给了步骤级条件：每步算一次，入参 `{ agent, modelSelection, signal }`，
        //   `modelSelection.provider/model` 就是这一步真实要用的路由（与工具表快照同一份），
        //   返回 false 会**同时**从「描述」「PTC 绑定」「执行集合」里移除（比"压根没注册"更准）。
        //   能力探测：`ctx.tools.resolve` 是 when 的配套标记（0.2.2-alpha.2 起才有，之前没有）。
        //   ⚠️ 不能硬要求新宿主：peer 下限仍是 dsh-tools >= 0.1.1-rc.2，旧宿主继续走"注册时判一次"的老路。
        // ★★ 2026-12-13（DSH 0.3.0-alpha.1）：**只探测 `resolve` 会误判**。
        //   0.3 把 `resolve()` 与 `register(def, { when })` 的第二参数一起删了，
        //   于是旧探测恒 false ⇒ 静默退化成 mount-time，而且日志里看不出原因。
        //   现在改成三路探测（见 features/tool-visibility.ts）：
        //     · 'when'           = 0.2.2 线，继续保持步骤级（最强，行为一字不改）
        //     · 'agent-registry' = 0.3 线，用 ctx.tools.include + AgentToolRegistry 按 Agent set
        //     · 'mount-time'     = 更老的宿主，挂载时判一次（既有兜底）
        // ★ 2026-12-13（三轮审查）：**不能无条件 await 探测**。
        //   0.2.2 上 `await` 哪怕命中缓存也会让出一个微任务，而 agent/inbox/claimed 是
        //   `void mountChannelTools(...)` 同步派发、紧跟宿主就拍工具表快照 ——
        //   多这一个 await 会让扩展工具落到快照之后，违背「0.2.2 行为一字不变」。
        //   所以先同步判断：只有「没有 resolve 但有 include」（= 0.3 线）才去探测。
        const rawToolsForProbe = ctx.tools;
        const needAgentRegistryProbe = typeof rawToolsForProbe?.resolve !== 'function' && typeof rawToolsForProbe?.include === 'function';
        let agentRegistryCtor;
        if (needAgentRegistryProbe) {
            const peeked = peekAgentToolRegistryCtor();
            agentRegistryCtor = peeked === undefined ? await loadAgentToolRegistryCtor() : (peeked ?? undefined);
        }
        const visProbe = probeToolVisibility(ctx.tools, agentRegistryCtor !== undefined);
        const whenSupported = visProbe.hasWhen;
        // ⚠️ 0.3 线的前提：**本次挂载必须拿得到 agent**。
        //    AgentToolRegistry.getAll(scope) 对「没 set 过的 Agent」返回空数组 ⇒
        //    拿不到 agent 还用它就等于把工具整个抹掉（比退化更糟），那种情况一律回落 mount-time。
        /**
         * 本实例的 manager —— **唯一来源**，三处共用（enabled 入参 / 反查 agent / 解析路由）。
         * ⚠️ 必须在 lookupAgentByCtx **之前**初始化：
         *   函数体内读取尚未初始化的 const 不会报编译错，运行时会抛 ReferenceError；
         *   而 lookupAgentByCtx 内部 catch 会把它静默吞掉 ⇒ 反查恒 undefined ⇒ 0.3 分支死代码。
         */
        const mgrForMount = (findManagerByRoot(extRoot) ?? qqCh?.manager ?? bridgeCh?.manager);
        /**
         * 解析某个 agent 的运行时路由（provider + model）。
         * `enabled(env)` 与 `run(args, env)` **共用**它，避免"看得见"和"跑起来"两处判据不一致。
         * 顺序与老路径一致：requestContext → modelResolver.getEffectiveRoute。
         * 回退扫描时补 `rec.agent === agentObj`：挂载 ctx 可能是回合子作用域（ctx !== rec.agentCtx）。
         */
        const resolveRouteForAgent = (agentObj) => {
            let provider = '';
            let model = '';
            try {
                const rc = agentObj
                    ?.session?.requestContext?.();
                if (rc?.provider)
                    provider = String(rc.provider);
                if (rc?.model)
                    model = String(rc.model);
            }
            catch { /* 读不到运行时路由 → 回退持久映射 */ }
            // ★ 2026-12-13（Gemini 边界）：按**字段**分别兜底 —— 只回退了 provider 时
            //   model 也要补；只回退了 model 时不能把运行时拿到的 model 覆盖掉。
            //   匹配顺序：先按 agent 对象精确匹配（多会话共享作用域时最准），再回落按 ctx。
            if (!provider || !model) {
                try {
                    const sessions = [...(mgrForMount?.sessions?.values() ?? [])];
                    const byAgent = agentObj != null ? sessions.find((rec) => rec?.agent === agentObj) : undefined;
                    const rec = byAgent ?? sessions.find((r) => r?.agentCtx === ctx || r?.agent?.ctx === ctx);
                    if (rec) {
                        const route = mgrForMount?.modelResolver?.getEffectiveRoute?.(String(rec.sessionKey ?? ''), rec.sessionId);
                        if (!provider && route?.provider)
                            provider = String(route.provider);
                        if (!model && route?.model)
                            model = String(route.model);
                    }
                }
                catch { /* ignore */ }
            }
            return { provider, model };
        };
        /**
         * 同源渠道信息解析器：供 `buildEnabledEnv`、`whenFn` 与执行期 `makeExtCaps` 三处共用。
         * 仅做只读解析（绝不触发注册或发送），优先读当前实例 sender 的动态 `channelInfo()`，
         * 缺失时按实例配置回落为自研 QQ 静态能力快照。
         */
        const resolveChannelForMgr = (mgrCandidate, senderOverride) => {
            const s = (senderOverride ?? mgrCandidate?.sender);
            if (s && typeof s.channelInfo === 'function') {
                try {
                    const info = s.channelInfo();
                    if (info && typeof info === 'object' && typeof info.has === 'function')
                        return info;
                    extDiag('动态 channelInfo() 返回了无效的 ChannelInfo 对象，已回落基线快照');
                }
                catch (err) {
                    extDiag('动态 channelInfo() 抛错，已回落基线快照 :: ' + (err instanceof Error ? err.message : String(err)));
                }
            }
            const cfg = mgrCandidate?.config;
            if (cfg?.transport === 'official-im') {
                const plat = String(cfg.platform || 'unknown').trim() || 'unknown';
                const sid = String(cfg.officialSatoriId || (cfg.appId ? `${plat}:${cfg.appId}` : '')).trim() || undefined;
                return probeOfficialChannelInfo({ platform: plat, satoriId: sid });
            }
            return createQqChannelInfo({ groupAdminEnabled: cfg?.groupAdmin?.enabled === true });
        };
        /**
         * `enabled(env)` 入参的**唯一**构造点。
         * mount-time 与 agent-registry 两条路共用，避免 provider 缺失 / manager 串台。
         */
        const buildEnabledEnv = (agentObj) => {
            const { provider, model } = resolveRouteForAgent(agentObj);
            return {
                ctx,
                agent: agentObj,
                provider,
                model,
                manager: mgrForMount,
                dataRoot: extRoot,
                logger: ctx.logger,
                channel: resolveChannelForMgr(mgrForMount),
            };
        };
        // ★ 2026-12-13（复审修正）：调用点里 `mountChannelTools(ctx, { dataRoot, cwd, config })`
        //   普遍**没带 agent**，只看 opts.agent 会让 0.3 分支永远回落 mount-time。
        //   ⚠️ 但我们**不去改调用点**：`opts.agent` 也参与 mount-time 的 enabled 判据，
        //      补参数等于改变 0.2.2 的行为（与「旧版一字不变」冲突）。
        //   ⇒ 改为在这里按 ctx 反查（与 mount-time 的 agentOf 同一套扫描）：
        //      agent/ctx 对得上就认，认不出就老实回落。
        const lookupAgentByCtx = () => {
            try {
                const mgr = mgrForMount;
                for (const rec of mgr?.sessions?.values() ?? []) {
                    if (rec?.agentCtx === ctx)
                        return rec.agent;
                    if (rec?.agent && rec.agent.ctx === ctx)
                        return rec.agent;
                }
            }
            catch { /* ignore */ }
            return undefined;
        };
        const mountAgent = opts?.agent ?? lookupAgentByCtx();
        const useAgentRegistry = canUseAgentRegistry(visProbe, mountAgent);
        /** 0.3 线：先注册进 AgentToolRegistry、循环结束后统一 set() 可见名 */
        const pendingConditional = [];
        // 有 when 时条件每步重算 ⇒ 不必为 enabled 放弃签名缓存（省掉每回合的"先拆后建"）
        const hasConditional = !whenSupported && defs.some((d) => typeof d.enabled === 'function');
        if (!hasConditional && curSig && prevSig === curSig && myDisposers.size > 0) {
            // 完全没变化 ⇒ 直接返回，避免"先拆后建"带来的永久丢失风险
            extDiag(`扩展工具未变化(${defs.length} 个)，跳过重复注册`);
            return;
        }
        // 记录新签名（注册过程中的个别失败不影响后续判定；只要 defs 不变就不再重试）
        if (curSig)
            extSigStore.set(ctx, curSig);
        // ★ 复审修（反重力 Major #2）：0.3 的 AgentToolRegistry 若等到第 1 个条件工具注册时才创建，
        //   那之前算的 channelTag 是 `ar:0`（getAgentToolRegistry 还没值）→ 第 2 轮变 `ar:1`。
        //   ⇒ 第 1 个条件工具必然被误判「通道变了」而重建一次（又撞 ToolStep 引用恒等）。
        //   ⇒ 循环前先把 registry 建出来（只有 0.3 且确有条件工具时才建）。
        if (useAgentRegistry && defs.some((d) => typeof d.enabled === 'function')) {
            try {
                ensureAgentToolRegistry(ctx, agentRegistryCtor, (r) => ctx.tools.include(r));
            }
            catch { /* ignore：后面注册时还会再试 */ }
        }
        for (const def of defs) {
            // ★ 2026-11-14（主人要求「没配 API 就不让 AI 看见这些工具」）：**条件可见**
            //   def.enabled(env) 返回 false ⇒ **不注册**（AI 完全看不见，不是"看得见但报错"）。
            //   注册是按会话走的，新会话 / `/tools-reload` 都会重新求值 ⇒ 改配置后下一轮就生效。
            //   同时回收它上次注册的那份（配置从"有"变"没有"时，旧工具必须消失）。
            // ★ 2026-11-14（主人要求「没配 API 就不让 AI 看见这些工具」）：**条件可见**
            //   两条路，按宿主能力分支：
            //   · 新宿主（有 `ctx.tools.resolve`）→ **交给 `{ when }`**（见下面注册处），
            //     这里**不求值、不跳过** —— 否则工具永远注册不上，when 也就没机会跑。
            //   · 老宿主 → 老办法：判 false 就不注册（配置从"有"变"没有"时把旧的那份也回收）。
            if (typeof def.enabled === 'function' && !whenSupported && !useAgentRegistry) {
                let vis = true;
                // ★ 2026-11-14（主人："可以给钩子传 agent 啊"）：把 **agent 对象**一并交给钩子 ——
                //   `agent.session.requestContext()` 能拿到本会话真实的 {provider, model}，
                //   扩展据此判断"当前模型是不是 DeepSeek 官方"，比读插件配置精确。
                //   agent 优先取**调用方显式传的**（session-manager 的 rec.agent 最准）；
                //   没有再按 agentCtx 反查（热刷时 ctx 可能是新对象，只比 agentCtx 会 miss）。
                const agentFromOpts = opts?.agent;
                const agentOf = (() => {
                    if (agentFromOpts)
                        return agentFromOpts;
                    try {
                        const mgr = (qqCh?.manager ?? bridgeCh?.manager);
                        const sessions = mgr?.sessions;
                        if (sessions) {
                            for (const rec of sessions.values()) {
                                if (rec?.agentCtx === ctx)
                                    return rec.agent;
                                if (rec?.agent && rec.agent.ctx === ctx)
                                    return rec.agent;
                            }
                        }
                    }
                    catch { /* ignore */ }
                    return undefined;
                })();
                // ★ 2026-11-14（主人："我们插件里早就写过查当前的服务商"）：
                //   除了 agent 的运行时路由，再补一条**我们自己的真相源** ——
                //   `manager.modelResolver.getEffectiveRoute(sessionKey, sessionId)`（持久化在 model-prefs.json）。
                //   两条都拿不到才交给扩展自己的兜底逻辑。
                try {
                    // ★ 与 agent-registry 路径**共用**同一份入参（provider/model/manager 同源）
                    vis = (await def.enabled(buildEnabledEnv(agentOf))) !== false;
                }
                catch (err) {
                    vis = false;
                    extDiag(`enabled() 抛错 ⇒ 按不可见处理: ${def.name} :: ${err instanceof Error ? err.message : String(err)}`);
                }
                if (!vis) {
                    const stale = myDisposers.get(def.name);
                    if (stale) {
                        try {
                            stale();
                        }
                        catch { /* 旧句柄已失效 */ }
                        myDisposers.delete(def.name);
                        extItemSigs.delete(def.name);
                    }
                    extDiag('条件隐藏(未启用): ' + def.name);
                    continue;
                }
            }
            // ★ expose:'all' 的工具**不在这里注册** —— 交给 ensureExtToolsGlobal 挂到插件根
            //   （只有挂到那一层，web / 终端等非 QQ 会话才继承得到；在这儿重复注册的话，
            //    QQ 会话会同时看到「带后缀」和「不带后缀」两套工具）
            // ★ 2026-10-10 修（主人实测抓到）：工具可能被改成 expose:'all'（或改回）⇒
            //   注册名会在「原名 ↔ 原名__人设ID」之间切换。旧名字那份**必须回收**，
            //   否则会同时存在两份同样的工具（同一份 schema 进上下文两次 ⇒ 白占 token）。
            if (def.expose === 'all') {
                const stale = myDisposers.get(def.name);
                if (stale) {
                    try {
                        stale();
                    }
                    catch { /* 旧句柄已失效 */ }
                    myDisposers.delete(def.name);
                    extItemSigs.delete(def.name);
                    extDiag('回收旧注册(该工具已改为 expose:all): ' + def.name);
                }
                continue;
            }
            try {
                // 注：expose:'all' 的工具已在循环开头 continue（它们由 ensureExtToolsGlobal 全局注册）。
                //     走到这里的都是"只服务 QQ 会话"的工具 ⇒ 名字保持原名，不带 @人设id
                const scopedName = def.name;
                // ⚠️ 兜底闸门（同上）：扩展工具作者若写了中文名，这里直接不注册 —— 别把整条链路带崩
                if (!/^[a-zA-Z0-9_-]+$/.test(scopedName)) {
                    extDiag('跳过非法工具名(中文等): ' + scopedName);
                    continue;
                }
                // 同一个 ctx 再来一遍（热刷）= 更新已有工具：先摘掉我们自己上次注册的那份
                // ★★ 2026-12-15（0.3 引用恒等）：逐工具签名没变 + 已注册 ⇒ **不碰**（不 prev、不 defineTool）
                const isCond = typeof def.enabled === 'function';
                const curRegForTag = (useAgentRegistry && isCond) ? getAgentToolRegistry(ctx) : undefined;
                const channelTag = whenSupported
                    ? (isCond ? 'when' : 'raw')
                    : (useAgentRegistry && isCond ? `ar:${extRegIdOf(curRegForTag)}` : 'raw');
                const itemSig = extItemSigOf(def, channelTag);
                if (extItemSigs.get(scopedName) === itemSig && myDisposers.has(scopedName)) {
                    // 条件工具在 0.3 分支仍需登记 pendingConditional（可见性每轮重算；set() 只换名字集合，不换对象）
                    if (useAgentRegistry && isCond) {
                        pendingConditional.push({ name: scopedName, def });
                    }
                    continue;
                }
                const prev = myDisposers.get(scopedName);
                if (prev) {
                    try {
                        prev();
                    }
                    catch { /* 旧句柄已失效，忽略 */ }
                    myDisposers.delete(scopedName);
                    extItemSigs.delete(scopedName); // ★ 复审修：摘旧时顺带清签名
                    extDiag(`热替换: 先注销旧 ${def.name}`);
                }
                const tool = defineTool({
                    name: scopedName,
                    description: def.description + ' (用户扩展工具)',
                    parameters: def.inputSchema,
                    output: {
                        schema: {
                            type: 'object', additionalProperties: false,
                            properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
                        },
                        render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : `失败: ${v.msg}` }],
                    },
                    async execute(args, exec) {
                        const sess = findSessionRec(channelOf(exec), exec);
                        // ★ 2026-11-14：`enabled` 与 `run` 必须看到同一份信息。
                        //   以前执行 env 只有 {cwd, manager, sender, replyTarget, exec, ctx, logger} ——
                        //   没有 dataRoot / provider / agent ⇒ 扩展在"可见性判定"里能认出 deepseek、
                        //   跑起来又不认，同一个判据两处给出相反答案（dskit 就栽在这）。
                        const sessAgent = sess?.rec?.agent
                            ?? exec?.agent;
                        const env = {
                            cwd: workCwd, // 注入给扩展工具的工作目录保持 agent cwd(扫描根已用数据根)
                            dataRoot: extRoot,
                            agent: sessAgent,
                            provider: providerFromAgent(sessAgent),
                            // ★ 2026-12-13（兔子 Minor）：执行环境缺 model ⇒ 工具在 enabled 里按 env.model
                            //   选了分支、run 里却拿到 undefined。补上与 buildEnabledEnv 同源的解析结果。
                            model: resolveRouteForAgent(sessAgent).model,
                            manager: sess?.ch.manager,
                            sender: sess?.ch.sender,
                            replyTarget: sess?.rec.replyTarget,
                            exec,
                            // ⚠️ 2026-10-01 加：把宿主 ctx 与方法暴露给扩展工具。
                            //   起因（主人需求）：想让扩展工具**自助**调用宿主的上下文压缩
                            //   （`ctx.compaction.compactNow(agent, signal, cmdId)`，用法见 dsh-command-compact），
                            //   并在压缩后把"想说的话"拼回上下文。原来 env 只有
                            //   {cwd, manager, sender, replyTarget, exec}，扩展工具拿不到任何宿主服务，
                            //   只能做"纯本地/纯发消息"的事。
                            //   安全性：与内置工具同等权限（同源于插件自身的 ctx），
                            //   且只对本机文件系统里的 .qqbot-extensions/tools/*.mjs 生效 —— 即"主人自己写的代码"。
                            ctx,
                            logger: ctx.logger,
                        };
                        // ★ 2026-10-06 统一能力包（见 features/ext-capabilities.ts）：
                        //   把「发消息 / 官方 API / 持久化 / 上下文 / 身份」这套**成品能力**也交给扩展工具，
                        //   免得作者为了发一张 markdown 还得专门写一个工具（历史上的 send_md.mjs 就是这个）。
                        //   ⚠️ 只补不覆盖：cwd/manager/sender/replyTarget/exec/ctx/logger 保持原样。
                        try {
                            // ★ 2026-11-17 修（实测 11255「资源不存在」的根因）：
                            //   `sess` 找不到时（agent 反查失败：web 回合 / 刚重启 / 多实例），原来直接回落
                            //   `qqCh?.manager` —— 而 qqCh 自己也是"第一个桥"的回落 ⇒ **appId 串到别的实例**，
                            //   发出去报 11255。这里补一层：**按 dataRoot 匹配实例**（extRoot 是本调用方算好的，
                            //   一定属于当前实例），匹配不上才走老回落。
                            //   ⚠️ 归一化**只在 win32 折叠大小写**（CodeRabbit）：POSIX 上 /srv/Bot 与 /srv/bot
                            //      是两个不同实例，统一 toLowerCase 会把它们判成同一个 → 又串台。
                            // 与 enabled(env) 同源：统一走 findManagerByRoot（CodeRabbit）
                            const mgrByRoot = findManagerByRoot(extRoot);
                            const mgr = (sess?.ch.manager ?? mgrByRoot ?? qqCh?.manager ?? bridgeCh?.manager);
                            const recAny = sess?.rec;
                            const ga = mgr?.groupAdmin;
                            // ★ 2026-12-06（审计 1.7④ + DSH P1 + 主人定）：
                            //   身份（user.openid / senderOpenid / openid / actorOpenid）与权限（isOwner / user.isOwner）
                            //   统一绑定 `record.turnSenderId`（当前回合归属者：新开回合的发起人，或回合中主人亲自 inject 授意），
                            //   以及主人在 DSH 宿主界面直发（`source.kind==='user' && typeof source.rpcId==='string'`，`isWebDirectTurn`）。
                            //   缺失时 fail-closed（openid=undefined, isOwner=false）并留痕。
                            const execSid = sessionIdOf(exec.agent?.session) || String(recAny?.sessionId ?? '');
                            const ownersForTool = ownerWhitelistOf(mgr);
                            // ★ 2026-12-18：Web 直发 = 主人在自己机器上打字，**不依赖主人白名单**即判 isOwner；
                            //   身份与权限同源 —— 命中时 openid 取 owners[0]（没配则为空），不再沿用可能残留的普通群友 turnSenderId。
                            const isWebDirect = !!execSid
                                && typeof mgr?.isWebDirectTurn === 'function'
                                && mgr.isWebDirectTurn(execSid);
                            const rawTurnSender = recAny?.turnSenderId ? String(recAny.turnSenderId) : '';
                            const turnActorOpenid = isWebDirect
                                ? (ownersForTool[0] || undefined)
                                : (rawTurnSender && rawTurnSender !== WEB_DIRECT_ACTOR ? rawTurnSender : undefined);
                            const turnIsOwner = (() => {
                                if (isWebDirect)
                                    return true;
                                if (!turnActorOpenid) {
                                    try {
                                        diagWrite('qqbot-extglob', '[isOwner] record.turnSenderId 缺失，按 false 处理（非 QQ 回合或无发言人）');
                                    }
                                    catch { /* ignore */ }
                                    return false;
                                }
                                return ownersForTool.includes(turnActorOpenid);
                            })();
                            const caps = makeExtCaps({
                                dataRoot: extRoot,
                                logger: ctx.logger,
                                appId: mgr?.config?.appId,
                                appSecret: mgr?.config?.appSecret,
                                settingsNs: mgr?.settingsNs, // ★ 本实例的 ns（非默认实例别串到 im-qqbot）
                                // 动态解析当前会话通道能力（与 enabled(env) / whenFn 共用同源解析）
                                channel: () => resolveChannelForMgr(mgr, sess?.ch.sender),
                                owners: ownerWhitelistOf(mgr),
                                // 2026-10-25：按 docs/extension-contract.md §2 补齐 user / peer 命名空间（见下方），
                                //   并额外给一个**顶层 isOwner 布尔值** —— 这是最省事的判据，
                                //   扩展直接 `if (!env.isOwner) return` 即可，不必自己比对 owners 数组。
                                // 2026-10-25：扩展可能从 env.config.appId/appSecret 自取凭证换 token
                                config: { appId: mgr?.config?.appId, appSecret: mgr?.config?.appSecret },
                                isOwner: turnIsOwner,
                                senderOpenid: turnActorOpenid,
                                userOpenid: turnActorOpenid,
                                openid: turnActorOpenid,
                                // sender 合并而非覆盖：保留原字段（别的扩展可能读 name/card 等）
                                // 额外带上 openid —— 部分扩展按 `ctx.sender.openid` 找发送者
                                // ⚠️ 2026-11-14 更正：**曾经以为**这里的 `{...sess.ch.sender}` 会丢原型方法（因为
                                //   QQBotSender 在类型上是个 interface），据此误判过一次故障根因。核对 `gateway/bootstrap.ts`
                                //   后确认：`sender` 是**对象字面量**，方法都是自有属性，展开不会丢。
                                //   现在改成「同原型的新对象」纯属**防御**：将来 sender 若换成 class 实例，这里不会突然全废。
                                //   （那次真实故障是 `findSessionRec()` 间歇性拿不到会话 ⇒ sender 是空壳，
                                //     而能力包对"没有通道"是静默 false、不写日志 —— 已单独修掉留痕。）
                                sender: (() => {
                                    const raw = sess?.ch.sender;
                                    if (!raw)
                                        return { openid: turnActorOpenid };
                                    let proto = null;
                                    try {
                                        proto = Object.getPrototypeOf(raw);
                                    }
                                    catch {
                                        proto = null;
                                    }
                                    return Object.assign(Object.create(proto), raw, { openid: turnActorOpenid });
                                })(),
                                // ★ 2026-10-25：补齐 docs/extension-contract.md §2 承诺的命名空间
                                //   文档写的是 `env.user.openid/name/isOwner` 与 `env.peer.scope/peerId`，
                                //   但实现一直没给 —— 文档声明「本文写的就是当前真实实现」，
                                //   于是照文档写的扩展拿到 undefined（proactive-companion 就栽在这）。
                                user: {
                                    openid: turnActorOpenid,
                                    name: ((sess?.ch.sender && typeof sess.ch.sender === 'object')
                                        ? sess.ch.sender.name
                                        : undefined),
                                    isOwner: turnIsOwner,
                                },
                                peer: {
                                    scope: recAny?.scope,
                                    peerId: recAny?.peerId,
                                },
                                replyTarget: (recAny?.replyTarget ?? sess?.rec.replyTarget),
                                agent: recAny?.agent,
                                scope: recAny?.scope,
                                peerId: recAny?.peerId,
                                actorOpenid: turnActorOpenid,
                                apiCall: typeof ga?.apiCall === 'function'
                                    ? ((mm, p, b) => ga.apiCall(mm, p, b))
                                    : undefined,
                                selfName: def.name,
                                kind: 'tools',
                                // ★ 内核句柄：把插件的 cordis ctx 原样交给扩展（"遥控器"）
                                kernel: ctx,
                            });
                            for (const [k, v] of Object.entries(caps))
                                if (!(k in env))
                                    env[k] = v;
                            env.caps = caps;
                            // 注：expose:'all' 的工具带 env.qq 的那份在 ensureExtToolsGlobal 里全局注册
                            //     （非 QQ 会话只有继承到那一份才能用），这里不再重复注入。
                        }
                        catch (err) {
                            extDiag(`能力包构造失败(不影响工具本身): ${err instanceof Error ? err.message : String(err)}`);
                        }
                        try {
                            const r = await def.run(args, env);
                            if (r && typeof r === 'object') {
                                // 2026-10-25 兼容三种写法：{ok,msg} / {ok,message} / 裸对象（如 get 直接返回查询结果）
                                //   之前只认 r.msg，导致作者写 {ok:true, message:'已开启'} 也显示成 "已完成: done"，
                                //   而 get 分支返回裸对象时 r.ok 是 undefined → 显示成 "失败: done"。
                                const rr = r;
                                const okFlag = typeof rr.ok === 'boolean' ? rr.ok : !rr.error;
                                const text = rr.msg ?? rr.message ?? rr.error ?? 'done';
                                return { ok: okFlag, msg: String(text) };
                            }
                            return { ok: true, msg: r === undefined || r === null ? 'done' : String(r) };
                        }
                        catch (err) {
                            return { ok: false, msg: err instanceof Error ? err.message : String(err) };
                        }
                    },
                });
                // ★★ 2026-11-14：把扩展的 `enabled` 包成宿主的步骤级条件 `register(def, { when })`。
                //   入参是宿主给的 `{ agent, modelSelection, signal }`，这里**归一**成扩展熟悉的老形状
                //   （`{ ctx, agent, provider, manager, dataRoot, logger }`）⇒ **扩展侧签名一个字都不用改**，
                //   老扩展在新宿主上自动获得"每步重算 + 拿得到真实 provider"的能力。
                const whenFn = (typeof def.enabled === 'function' && whenSupported)
                    ? async (act) => {
                        try {
                            const effMgr = qqCh?.manager ?? bridgeCh?.manager;
                            return (await def.enabled({
                                ctx,
                                agent: act?.agent,
                                provider: act?.modelSelection?.provider ? String(act.modelSelection.provider) : '',
                                model: act?.modelSelection?.model ? String(act.modelSelection.model) : '',
                                manager: effMgr,
                                dataRoot: extRoot,
                                logger: ctx.logger,
                                signal: act?.signal,
                                channel: resolveChannelForMgr(effMgr, qqCh?.sender ?? bridgeCh?.sender),
                            })) !== false;
                        }
                        catch (err) {
                            // ⚠️ when 抛错 = 步骤准备失败（TOOL_ACTIVATION_FAILED），整步都会被判死。
                            //   判据出错绝不能拖垮回合 ⇒ 一律放行（宁可见、不可炸）。
                            extDiag('when 判据抛错 ⇒ 按可见处理: ' + def.name + ' :: '
                                + (err instanceof Error ? err.message : String(err)));
                            return true;
                        }
                    }
                    : undefined;
                // ★★ 2026-12-13（DSH 0.3.0-alpha.1）：注册改三路。
                //   · whenFn 存在（0.2.2 线）→ 仍旧 `register(def, { when })`，行为一字不改；
                //   · 'agent-registry'（0.3 线）→ 先进 AgentToolRegistry，循环后按 agent set()；
                //   · 其余 → 裸 register（两版都支持）。
                let dispose;
                if (whenFn) {
                    dispose = ctx.tools
                        .register(tool, { when: whenFn });
                }
                else if (useAgentRegistry && typeof def.enabled === 'function') {
                    const reg = ensureAgentToolRegistry(ctx, agentRegistryCtor, (r) => ctx.tools.include(r));
                    dispose = reg.register(tool);
                    // set() 会校验名字确实注册过；用工具对象自己的 name 最稳（不靠外部拼接）
                    pendingConditional.push({ name: String(tool.name ?? scopedName), def });
                }
                else {
                    dispose = ctx.tools.register(tool);
                }
                // 收下 disposer —— 下次(热刷/重装配)靠它做同名替换，不然只能重启宿主
                if (typeof dispose === 'function')
                    myDisposers.set(scopedName, dispose);
                extItemSigs.set(def.name, itemSig);
                ctx.logger?.info?.(`[channel-tools] 已注册扩展工具: ${scopedName}`);
                diag(`扩展工具注册成功: ${def.name}`);
                extDiag(`注册成功: ${def.name}`);
            }
            catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (/already registered/i.test(msg)) {
                    extDiag(`already registered: ${def.name}`);
                    continue;
                }
                ctx.logger?.warn?.(`[channel-tools] 扩展工具注册失败 ${def.name}: ${msg}`);
                diag(`扩展工具注册失败: ${def.name} → ${msg}`);
                extDiag(`注册失败: ${def.name} → ${msg}`);
            }
        }
        // ★★ 2026-12-13（DSH 0.3.0-alpha.1）：按 Agent 一次性决定可见集合。
        //   判据与 mount-time 老路**完全一致**（enabled 抛错 ⇒ **不可见**，fail-closed），
        //   只是换成注册表的 set()：0.3 的 AgentToolRegistry 要求先 set(agent, names)，
        //   没 set 过的 Agent 什么都看不见。
        if (useAgentRegistry && pendingConditional.length === 0) {
            // 条件工具全没了（删光/注册失败）：把该 Agent 的旧集合清空，避免旧状态残留。
            const existing = getAgentToolRegistry(ctx);
            if (existing) {
                const gen = beginAgentRegistryMount(ctx, mountAgent);
                if (isLatestAgentRegistryMount(ctx, mountAgent, gen)) {
                    try {
                        existing.set(mountAgent, []);
                        extArSetSigStore.delete(mountAgent);
                    }
                    catch { /* 清空失败只能放弃 */ }
                }
            }
        }
        if (useAgentRegistry && pendingConditional.length > 0) {
            const includeReg = (r) => ctx.tools.include(r);
            let reg;
            let mountGen = 0;
            try {
                reg = ensureAgentToolRegistry(ctx, agentRegistryCtor, includeReg);
                // ★ 兔子 Major：并发重挂时只认最新一代，避免旧挂载覆盖新结果
                mountGen = beginAgentRegistryMount(ctx, mountAgent);
                const envForAgent = buildEnabledEnv(mountAgent);
                // ★ 2026-12-13（同步快路径）：全同步的 enabled 不产生微任务，避免 0.3 第 1 步工具表为空。
                //   有任何一项返回 thenable 时自动转异步，语义不变（fail-closed 由 sync-first 内部保证）。
                const evaluated = visibleToolNamesSyncFirst(pendingConditional, (item) => {
                    const fn = item.def.enabled;
                    if (typeof fn !== 'function')
                        return true;
                    return fn(envForAgent);
                }, (item, err) => {
                    extDiag(`enabled 抛错(按不可见处理): ${item.name} → ${err instanceof Error ? err.message : String(err)}`);
                });
                const names = Array.isArray(evaluated) ? evaluated : await evaluated;
                if (!isLatestAgentRegistryMount(ctx, mountAgent, mountGen)) {
                    extDiag(`AgentToolRegistry: 已有更新的挂载接管，本次跳过 set(${names.length} 个)`);
                }
                else {
                    // ★ 复审自查修：把 registry 实例 id 也拼进 set 签名 —— registry 重建后 id 变，
                    //   否则 names 相同会幂等跳过 ⇒ 新 registry 里没 set 过该 agent ⇒ 条件工具全不可见。
                    const setSig = extRegIdOf(reg) + '|' + names.join(',');
                    const prevSetSig = extArSetSigStore.get(mountAgent);
                    if (prevSetSig !== setSig) {
                        reg.set(mountAgent, names);
                        extArSetSigStore.set(mountAgent, setSig);
                        extDiag(`AgentToolRegistry: set ${names.length}/${pendingConditional.length} 可见 (provider=${envForAgent.provider || '-'})`);
                    }
                }
            }
            catch (err) {
                // ★ 2026-12-13（三轮审查）：**不要**在这里「放行全部」。
                //   visibleToolNames 与 buildEnabledEnv 内部已吞掉各自异常，能抛到这里的基本只有
                //   ensureAgentToolRegistry / reg.set 本身；再拿全集重试既大概率同样失败，
                //   一旦成功还会把本该隐藏的高危/收费工具全部放出去 —— 与刚统一的 fail-closed 相反。
                extDiag(`AgentToolRegistry.set 失败(保持不可见): ${err instanceof Error ? err.message : String(err)}`);
                // ★ 兔子 Major：只记日志还不够 —— 0.3 的 AgentToolRegistry 在 set 抛错时会**保留旧映射**，
                //   旧集合里本该隐藏的工具会继续可见。仍是最新一代时显式清空（空数组不触发
                //   "unregistered tool" 校验），严格 fail-closed。晚到的旧挂载不清，避免误清新状态。
                if (reg && isLatestAgentRegistryMount(ctx, mountAgent, mountGen)) {
                    extArSetSigStore.delete(mountAgent);
                    try {
                        reg.set(mountAgent, []);
                    }
                    catch { /* 清空失败只能放弃 */ }
                }
            }
        }
        // ★ 2026-10-24（主人实测驱动）：回收「本轮没扫到」的旧工具。
        //   原实现只在 for(def of defs) 里按名字替换 —— 停用/删除的扩展**不在 defs 里**，
        //   于是它上次注册的 disposer 永远躺在 myDisposers 里不被调用 ⇒ 工具残留在 AI 侧，
        //   表现就是"能热启动、不能热关闭"。这里循环结束后统一比对，多余的统统 dispose。
        try {
            const current = new Set(defs.map((d) => d.name));
            for (const [name, dispose] of [...myDisposers]) {
                if (current.has(name))
                    continue;
                try {
                    dispose();
                }
                catch { /* 旧句柄已失效 */ }
                myDisposers.delete(name);
                extItemSigs?.delete(name);
                extDiag('回收停用/删除的扩展工具: ' + name);
            }
        }
        catch { /* 清理失败不影响主流程 */ }
    }
    catch (err) {
        ctx.logger?.warn?.(`[channel-tools] 扩展工具加载异常(已忽略): ${err instanceof Error ? err.message : String(err)}`);
        extDiag(`加载异常: ${err instanceof Error ? err.message : String(err)}`);
    }
}
/**
 * host 面板用(2026-09-13 主人要的「让ai写」按钮):
 * **照抄定时任务的做法** —— 伪造一条消息直接调 handleInbound 唤醒该群/私聊的 AI 回合
 * (见 features/scheduler.ts fireTask: 与 SDK 消息同形, messageId 空 → 出站自动走主动推送;
 *  senderName 用中性名、不打假 (@you), 防污染主人交互记忆)。
 *
 * 为什么不复用高层轮子: wakeSessionAgent 要先配"群组管理器会话"; injectSynthetic 是塞聚合窗口(要等人停口);
 *  而面板按钮要的是**立刻触发** —— 与"定时任务到点必须触发回合"同理, 直调 handleInbound 最贴合。
 *
 * host 半边(settings-host.js) 通过 import('@zaofan/dsh-qqbot/channel-tools') 调用(manager 只在插件侧)。
 */
export async function askAiToWriteSamples(ns, scope, peerId) {
    const root = (() => {
        try {
            const managers = managersOf();
            const nsOf = (m) => String(m?.settingsNs ?? '');
            const mgr = managers.find((m) => nsOf(m) === ns) ?? managers[0];
            return String(mgr?.dataRoot ?? '');
        }
        catch {
            return '';
        }
    })();
    const prompt = [
        '【样例库维护】主人点了面板上的「让ai写(有聊天记录最好)」, 请你来维护本地小模型的"开口标准"样例库。',
        `· 样例库(你要写的): ${root}/.qqbot/value-samples.jsonl —— 一行一条 {"m":"群消息文本","y":1} / y=0; 1=你会想接话, 0=你不会理`,
        `· 评分记录(你来读): ${root}/.qqbot/value-scores.jsonl —— 一行一行 JSON, 字段: text=消息原文, score=本地小模型给的分, worth=是否判值得接, min=本会话门槛, gate=当时生效的模式(block=低分不唤醒/log=只记录不拦), conf=置信度(越接近1越有把握), mention=是否被@, top=最近邻样例, agg=聚合条数`,
        '做法: ①读评分记录最近 100~200 条(用文件工具) ②挑出标注可疑的 —— 尤其 conf<0.5(地图上没这类样本)、mention=true 却 worth=false(被点名却没打算回)、内容与分数明显不符的',
        '③对照真人群聊语境, 提炼 20~40 条新样例 ④用文件工具把它们**追加**写入样例库(不要覆盖整库) ⑤回报加了几条、都补了哪类。',
        '样例写法(一行一条 JSON): {"m":"消息文本","y":1或0} —— y=1 她会想接话(提问/求助/@她/她接得住的梗) / y=0 她不会理(群友互聊/短应答/表情)。',
    ].join('\n');
    return askAiToWriteFakeMsg(ns, scope, peerId, '样例库维护', prompt);
}
/**
 * 「伪造一条用户消息 → 直调 handleInbound 唤醒该会话 AI」的共用实现(2026-10-05 抽出来)。
 *
 * 原实现只服务"让ai写样例库"; botplay 自定义事件也要同一条路(面板「🤖 让 AI 写」),
 * 于是把可复用的骨架抽到这里, 只有 senderName/正文不同 —— 两处行为完全一致, 少一套要维护的语义。
 *
 * 细节(继承自 2026-09-13 的样例库版本, 不要改):
 *   · messageId 留空 → 出站自动走**主动推送**(不受 5 条被动回复限制);
 *   · senderName 用中性名、正文不打假 (@you) → 防污染主人交互记忆;
 *   · 与定时任务 fireTask 同姿势(伪造消息唤醒回合), 而不是塞聚合窗口(那个要等人停口)。
 */
export async function askAiToWriteFakeMsg(ns, scope, peerId, senderName, prompt) {
    try {
        const managers = managersOf();
        if (managers.length === 0)
            return { ok: false, msg: '还没有活跃的机器人实例' };
        const nsOf = (m) => String(m?.settingsNs ?? '');
        const mgr = managers.find((m) => nsOf(m) === ns) ?? managers[0];
        if (!mgr)
            return { ok: false, msg: '找不到该机器人实例' };
        if (!peerId)
            return { ok: false, msg: '请先在面板上方选一个群/私聊目标' };
        const cfg = mgr.config;
        if (!cfg)
            return { ok: false, msg: '该实例配置未就绪' };
        const now = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const ts = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
        const fakeMsg = {
            kind: scope,
            senderId: scope === 'c2c' ? peerId : 'master',
            senderName: String(senderName || '面板任务'),
            content: `[面板任务 ${ts}] ${prompt}`,
            messageId: '',
            timestamp: now.toISOString(),
            groupOpenid: scope === 'group' ? peerId : undefined,
            msgType: 0,
            attachments: undefined,
        };
        const noop = () => { };
        const logger = { info: noop, warn: noop, debug: noop, error: noop };
        // ★ 2026-11-01（issue #37 同源问题）：面板按钮 / "让 AI 写" 这类**人为触发**的伪造入站，
        //   以前也传 `undefined` ⇒ 同样会被价值评分拦（且伪造消息不带 @ ⇒ mentioned 也为 false）。
        //   语义上和定时任务一样：值不值得回在"点按钮那一刻"就定了，不该由评分二次裁决。
        await handleInbound(fakeMsg, mgr, cfg, logger, {
            qqInboundForceWake: true,
            qqInboundForceWakeReason: 'panel-task',
        });
        return { ok: true, msg: `已伪造一条消息唤醒 ${scope === 'group' ? '群' : '私聊'} …${peerId.slice(-6)} 的 AI 回合, 稍等她回复 ✧` };
    }
    catch (e) {
        return { ok: false, msg: `异常: ${e instanceof Error ? e.message : String(e)}` };
    }
}
// ── botplay 自定义事件: 面板出口(2026-10-05) ────────────────────────────────
// host 半边(settings-host.js)只能 `import('@zaofan/dsh-qqbot/channel-tools')`, 拿不到 manager/controller;
// 所以自定义事件相关的三件事(模块状态 / 热重载 / 让AI写)都在这里做转发, 与 askAiToWriteSamples
// 「桥只负责递话、实现留在插件侧」同一姿势。
/**
 * 面板用: 某实例的自定义事件模块状态(路径/是否存在/mtime/hooks/加载错误)。
 * 未注册实例返回 [] (面板显示"未就绪", 不报错)。
 */
export function botplayExtStatus(ns) {
    return botplayExtStatusOf(ns);
}
/** 面板「🔄 重载模块」用: 热重载指定模块(空=全部); 不重启宿主 */
export function reloadBotplayExt(ns, file) {
    return reloadBotplayExtOf(ns, file);
}
/**
 * 「让 AI 写」自定义事件: 把拼好的提示词当作**用户消息**唤醒该群/私聊的 AI 回合。
 *
 * 为什么不能用函数参数把提示词传进来: host 半边是**另一份模块实例**(它 import 的是 dist 里的同一份
 * 文件, 但跨模块传函数/大对象容易撞上"参数必须是纯数据"的边界, 也难排查)。
 * 于是照抄 settings-host 里"写样例库"的既有做法 —— 用 setXxxPrompt 先递数据, 再调无参入口。
 *
 * ⚠️ 提示词由 host 现拼(需求原文 + 接口文档索引摘录 + 契约 + 环境信息), 这里只负责"送进去"。
 */
let botplayWritePrompt = '';
export function setBotplayWritePrompt(text) {
    botplayWritePrompt = String(text ?? '');
}
/**
 * 「让 AI 写」自定义事件: 把拼好的提示词当作**用户消息**唤醒该群/私聊的 AI 回合。
 *
 * 提示词由 host 现拼(需求原文 + 官方文档链接 + 自定义事件契约 + 环境信息 + 要求), 这里只负责"送进去"。
 * 参考资料给的是**官方文档链接**(不随包塞本地镜像) —— 理由见 settings-host.js 的 apiV2DocLinks 注释。
 */
export async function askAiToWriteBotplayEvent(ns, scope, peerId) {
    const prompt = botplayWritePrompt;
    if (!prompt.trim())
        return { ok: false, msg: '内部错误: 写作请求内容为空(请重试)' };
    // 借用既有的"伪造一条用户消息唤醒 AI"链路(与「让ai写样例库」完全同一条路, 不新开渠道)
    return askAiToWriteFakeMsg(ns, scope, peerId, 'botplay自定义事件', prompt);
}
/**
 * Dock 单会话设置「🤖 让 AI 帮配指令面板」桥接出口：
 *  1. 严格精确匹配目标运行实例（绝不回退 managers[0] 串打其他账号）；
 *  2. 前置检查 outboundMode === 'nothink'，避免未唤醒却误报成功；
 *  3. 按需向当前会话注册 `qq_panel_manage` 工具并授予一次性 Dock 回合信任；
 *  4. 拼装一次性指令面板指南（区分查询失败与真实空列表）并复用同一经过验证的 mgr 唤醒 AI。
 */
export async function askAiToConfigurePanels(ns, scope, peerId, requirement) {
    try {
        const reqNs = String(ns ?? '').trim();
        const pid = String(peerId ?? '').trim();
        if (!pid)
            return { ok: false, msg: '请先在面板上方选一个群/私聊目标' };
        const managers = managersOf();
        if (managers.length === 0)
            return { ok: false, msg: '还没有活跃的机器人实例' };
        const nsOf = (m) => String(m?.settingsNs ?? '').trim();
        // 严格按 settingsNs 精确匹配运行实例，绝不将 AppID 混作命名空间，避免数字命名空间撞车
        const mgr = reqNs
            ? managers.find((m) => nsOf(m) === reqNs)
            : (managers.length === 1 ? managers[0] : undefined);
        if (!mgr) {
            return {
                ok: false,
                msg: `找不到运行中的机器人实例「${reqNs || '(未指定)'}」（可能已停用或未连接），已拒绝由其他账号代办`,
            };
        }
        const cfg = mgr.config;
        if (!cfg)
            return { ok: false, msg: '该实例配置未就绪' };
        if (cfg.outboundMode === 'nothink') {
            return {
                ok: false,
                msg: '当前账号处于 nothink（不思考）模式，未启用工具也未唤醒 AI；请先切换出站模式后重试',
            };
        }
        const realNs = nsOf(mgr) || reqNs || 'im-qqbot';
        const mgrAny = mgr;
        let existingPanels;
        let panelsFetchNote;
        const api = mgrAny.mediaApi ?? mgrAny.groupAdmin;
        if (api) {
            try {
                const [gRes, cRes] = await Promise.all([
                    api.listPanels('group', { limit: 50 }),
                    api.listPanels('c2c', { limit: 50 }),
                ]);
                const list = [];
                const fails = [];
                const gValid = isValidPanelListResult(gRes);
                const cValid = isValidPanelListResult(cRes);
                if (gValid) {
                    if (Array.isArray(gRes.data?.records))
                        list.push(...gRes.data.records);
                }
                else {
                    fails.push(`群聊面板查询失败(${gRes.ok ? '返回缺少 records 数组' : (gRes.err?.human ?? '未知')})`);
                }
                if (cValid) {
                    if (Array.isArray(cRes.data?.records))
                        list.push(...cRes.data.records);
                }
                else {
                    fails.push(`私聊面板查询失败(${cRes.ok ? '返回缺少 records 数组' : (cRes.err?.human ?? '未知')})`);
                }
                if (!gValid && !cValid) {
                    existingPanels = undefined;
                    panelsFetchNote = `现有面板拉取失败（${fails.join('；')}），当前配置未知，请先调用 qq_panel_manage(action="list_panels") 核实，切勿假设当前无面板。`;
                }
                else {
                    const toDetail = list.filter((p) => p.scope === scope && p.target_type === 'specific').slice(0, 10);
                    let detailFails = 0;
                    await Promise.all(toDetail.map(async (p) => {
                        const det = await api.getPanel(p.panel_id);
                        if (det.ok && det.data) {
                            p.group_openids = det.data.group_openids;
                            p.user_openids = det.data.user_openids;
                        }
                        else {
                            detailFails += 1;
                        }
                    }));
                    existingPanels = list;
                    const notes = [...fails];
                    if (detailFails > 0)
                        notes.push(`${detailFails} 个 specific 面板的绑定详情未拉取到`);
                    if (notes.length > 0)
                        panelsFetchNote = `快照不完整（${notes.join('；')}），修改前请用 qq_panel_manage 核实。`;
                }
            }
            catch (err) {
                existingPanels = undefined;
                panelsFetchNote = `拉取现有面板异常（${err instanceof Error ? err.message : String(err)}），现有配置未知，请先调用 qq_panel_manage(action="list_panels") 核实。`;
            }
        }
        // 确认运行实例仍在线后再登记按会话工具，并把单回合面板授权严格绑定到本次实际派发的回合
        if (!managersOf().includes(mgr)) {
            return { ok: false, msg: `实例「${realNs}」在准备期间已下线，已中止唤醒` };
        }
        const hadToolBefore = mgrAny.hasPanelToolForPeer?.(scope, pid) === true;
        const toolEnabled = mgrAny.enablePanelToolForPeer?.(scope, pid) === true;
        const leaseGen = mgrAny.getPanelToolLeaseGen?.(scope, pid);
        const guide = buildPanelGuidePrompt({
            ns: realNs,
            scope,
            peerId: pid,
            commands: getCommandCatalog(realNs),
            existingPanels,
            panelsFetchNote,
            requirement: String(requirement ?? '').trim(),
        });
        const owners = Array.isArray(cfg.groupAdmin?.owners)
            ? cfg.groupAdmin.owners.map((x) => String(x ?? '').trim()).filter(Boolean)
            : [];
        const now = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const ts = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
        // 私聊 senderId 必须固定为所选对象的 pid（peerOfMessage 靠 senderId 定位私聊目标），绝不能用 owners[0] 替代！
        const fakeMsg = {
            kind: scope,
            senderId: scope === 'c2c' ? pid : (owners[0] || 'master'),
            senderName: '指令面板配置',
            content: `[面板任务 ${ts}] ${guide}`,
            messageId: '',
            timestamp: now.toISOString(),
            groupOpenid: scope === 'group' ? pid : undefined,
            msgType: 0,
            attachments: undefined,
        };
        const noop = () => { };
        const logger = { info: noop, warn: noop, debug: noop, error: noop };
        const inboundResult = { dispatched: false };
        try {
            await handleInbound(fakeMsg, mgr, cfg, logger, {
                qqInboundForceWake: true,
                qqInboundForceWakeReason: 'panel-task',
                qqInboundPanelAuthorized: true,
                qqInboundResult: inboundResult,
            });
        }
        catch (err) {
            if (!hadToolBefore)
                mgrAny.revokePanelToolForPeer?.(scope, pid, leaseGen);
            throw err;
        }
        if (!inboundResult.dispatched) {
            if (!hadToolBefore)
                mgrAny.revokePanelToolForPeer?.(scope, pid, leaseGen);
            const reasonMsg = (inboundResult.reason === 'busy-non-owner' || inboundResult.reason === 'busy')
                ? '当前会话正忙，请等本轮结束后再点「让 AI 帮配」'
                : `未能派发到目标会话（${inboundResult.reason || '会话未就绪'}），已取消本次面板授权`;
            return { ok: false, toolEnabled: false, msg: reasonMsg };
        }
        return {
            ok: true,
            toolEnabled,
            msg: `已为实例「${realNs}」的${scope === 'group' ? '群' : '私聊'} …${pid.slice(-6)} ${toolEnabled ? '启用 qq_panel_manage 工具' : '登记工具（将在建会话时挂载）'}并唤醒 AI 回合 ✧`,
        };
    }
    catch (e) {
        return { ok: false, msg: `唤醒异常（若此前已登记工具，下次该会话由主人触发仍可用）: ${e instanceof Error ? e.message : String(e)}` };
    }
}
/** 每个 agentCtx 已注册的上下文工具 disposer（WeakMap：多会话互不影响） */
const ctxToolDisposers = new WeakMap();
/** 三个上下文工具定义（在 apply() 里赋值 —— 那里才拿得到 defineTool 的产物） */
var contextMemoTool = defineTool({
    name: 'context_memo',
    description: '查看/追加/修改/删除/清空「你自己的备忘」。备忘存在独立文件里，压缩或丢弃历史时**永远不会被丢**；'
        + '用来长期留着跨话题需要记住的事（对方偏好、未完成的事、之前聊过什么）。',
    parameters: {
        action: {
            type: 'string',
            required: true,
            enum: ['list', 'append', 'edit', 'delete', 'clear'],
            description: 'list=查看全部 / append=追加一条 / edit=改某条 / delete=删某条 / clear=全清',
        },
        text: { type: 'string', description: 'append/edit 时的内容（要留下的要点）' },
        id: { type: 'string', description: 'edit/delete 时的条目 id（先 list 拿到）' },
    },
    output: {
        schema: {
            type: 'object',
            additionalProperties: true,
            properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
        },
        render: (_a, v) => [{ type: 'text', text: String(v?.msg ?? '') }],
    },
    async execute(args, exec) {
        const r = await resolveCtxMemoEnv(exec);
        if (!r)
            return { ok: false, msg: '未找到当前会话，无法读写备忘' };
        const a = (args ?? {});
        const action = String(a.action || 'list');
        try {
            if (action === 'list') {
                const items = listContextMemo(r.dataRoot, r.sessionKey);
                return {
                    ok: true,
                    msg: items.length ? items.map((x) => '[' + x.id + '] ' + x.text).join('\n') : '(备忘是空的)',
                };
            }
            if (action === 'append') {
                const it = appendContextMemo(r.dataRoot, r.sessionKey, String(a.text || ''));
                return it ? { ok: true, msg: '已追加备忘 [' + it.id + ']' } : { ok: false, msg: 'text 不能为空' };
            }
            if (action === 'edit') {
                const ok = editContextMemo(r.dataRoot, r.sessionKey, String(a.id || ''), String(a.text || ''));
                return { ok, msg: ok ? '已修改 [' + String(a.id) + ']' : '没找到该 id，或 text 为空' };
            }
            if (action === 'delete') {
                const ok = deleteContextMemo(r.dataRoot, r.sessionKey, String(a.id || ''));
                return { ok, msg: ok ? '已删除 [' + String(a.id) + ']' : '没找到该 id' };
            }
            if (action === 'clear') {
                const cnt = clearContextMemo(r.dataRoot, r.sessionKey);
                return { ok: true, msg: '已清空 ' + cnt + ' 条' };
            }
            return { ok: false, msg: '未知 action' };
        }
        catch (e) {
            return { ok: false, msg: String(e?.message ?? e) };
        }
    },
});
var contextCompactTool = defineTool({
    name: 'context_compact',
    description: '压缩本会话的上下文：把旧历史压掉、只留最近几条，真正释放 token。'
        + '本工具只**登记**，会在下一个回合开始时执行（回合内无法直接压）。'
        + 'note 参数用来写「压缩后仍然需要记住的要点」——它存进你的备忘，压缩碰不到，适合一两句话。'
        + 'summary 参数是**详细的上下文摘要**，与 note 分工不同：note 走长期备忘、只适合短要点；'
        + 'summary 可以把即将被压掉的历史**完整写下来**（聊了什么、定了什么结论、做到哪、还差什么、'
        + '对方说过哪些原话），长度不限（上限 8000 字），下一回合会**尝试**执行裁剪；**裁剪成功的那一回合**当即注入给首个请求（可压内容不足时请求保留、下回合再试）。未确认落库前会自动重试，直到确认进入上下文，'
        + '之后不再保留。两者可以同时写——note 留长期、summary 补细节。',
    parameters: {
        note: { type: 'string', description: '要点：压缩后仍需要记住的信息（会存进备忘，建议一两句话）' },
        summary: {
            type: 'string',
            description: '详细摘要：把即将被压掉的上下文完整总结下来，可写很长（建议 500~3000 字，上限 8000）。'
                + '下一回合会尝试执行裁剪；仅在**裁剪成功的那一回合**注入给首个请求（可压内容不足则请求保留、下回合再试）。未确认落库前自动重试，确认进入上下文后不再重复。'
                + '建议写：① 在做什么任务、进行到哪；② 已确认的结论/决定（含理由）；'
                + '③ 对方的关键原话与偏好；④ 还没做完的事、下一步；⑤ 任何"忘了就会重犯"的坑。',
        },
        keep: { type: 'number', description: '保留最近几条消息（默认 3；0 = 全清）' },
    },
    output: {
        schema: {
            type: 'object',
            additionalProperties: true,
            properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
        },
        render: (_a, v) => [{ type: 'text', text: String(v?.msg ?? '') }],
    },
    async execute(args, exec) {
        const r = await resolveCtxMemoEnv(exec);
        if (!r)
            return { ok: false, msg: '未找到当前会话' };
        const a = (args ?? {});
        // ★ 2026-12-08（CodeRabbit Minor）：note 挪到**摘要 + 压缩登记都成功之后**再存 ——
        //   否则摘要写失败 → 工具让模型重试 → 同一句话又被追加一条备忘（ID 不同、正文相同），
        //   白占备忘条数上限。
        const noteText = String(a.note ?? '').trim();
        // ★ 2026-12-08（主人要求）：详细摘要只随 pending 走 —— **不进长期备忘**，
        //   因为备忘每条都常驻注入、写长了会把每轮上下文撑大；摘要是一次性的。
        //   上限 8000 字（比 note 的 500 大得多，主人要求"允许写得很详细"）。
        const summary = String(a.summary ?? '').trim().slice(0, 8000);
        const sid = execSessionId(exec) || undefined;
        const now = Date.now();
        // ★ Batch 2.8② / M1 / M5 / CodeRabbit r4838290101：
        //   pending 与本次 summary 作为单一原子提交单元写入 `<key>.json`：
        //   - 写入失败 → 原先已登记的 pending 与摘要原样保留（不覆写、不删除、不写 note）；
        //   - 写入成功 → 原子替换旧请求（无 summary 时显式置 summary: null），随后再顺手清理旧版遗留的独立 `.summary.txt`。
        const okPend = writeContextPending(r.dataRoot, r.sessionKey, {
            mode: 'compact',
            keep: normalizeKeep(a.keep, 3),
            at: now,
            sessionId: sid,
            summary: summary
                ? { id: randomUUID().slice(0, 8), sessionId: sid ?? '', text: summary, at: now }
                : null,
        });
        if (!okPend) {
            return {
                ok: false,
                msg: summary
                    ? '摘要与压缩登记写入失败（磁盘/权限问题），**本次没有覆盖原有待执行请求** —— 否则下回合可能压掉历史却拿不出摘要。'
                        + '请重试一次；仍然失败就改用 note 把最关键的一两句写进备忘。'
                    : '压缩登记写入失败（磁盘/权限问题），本次未登记压缩，请重试。',
            };
        }
        clearUnpromotedSummary(r.dataRoot, r.sessionKey, sid);
        if (noteText)
            appendContextMemo(r.dataRoot, r.sessionKey, noteText);
        return { ok: true, msg: '已登记压缩：下一个回合开始时执行'
                + (noteText ? '（要点已存进你的备忘）' : '（本次没写要点；若压缩后有需要记住的，请带上 note）')
                + (summary ? '；详细摘要 ' + summary.length + ' 字，压缩完成时立刻注入一次' : '') };
    },
});
var contextDropTool = defineTool({
    name: 'context_drop',
    description: '丢弃本会话的历史上下文（只留下你自己写的备忘）。话题彻底结束、不再需要原文时用它。'
        + '本工具只**登记**，会在下一个回合开始时执行（回合内无法直接压）。'
        + '调用前请用 note 参数写下要点——它存进你的备忘，丢弃碰不到。',
    parameters: {
        note: { type: 'string', description: '要点：丢弃后仍需要记住的信息（会存进备忘）' },
    },
    output: {
        schema: {
            type: 'object',
            additionalProperties: true,
            properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
        },
        render: (_a, v) => [{ type: 'text', text: String(v?.msg ?? '') }],
    },
    async execute(args, exec) {
        const r = await resolveCtxMemoEnv(exec);
        if (!r)
            return { ok: false, msg: '未找到当前会话' };
        const a = (args ?? {});
        const sid = execSessionId(exec) || undefined;
        // ★ M5 / CodeRabbit r4838290101：先原子写入 drop 登记（含 summary: null）；
        //   只有写入成功后才清理旧版独立未提升摘要，失败时保留此前待执行请求及其摘要。
        const okPend = writeContextPending(r.dataRoot, r.sessionKey, { mode: 'drop', keep: 0, at: Date.now(), sessionId: sid, summary: null });
        if (!okPend) {
            return { ok: false, msg: '丢弃登记写入失败（磁盘/权限问题），原有待执行请求保持不变，请重试。' };
        }
        clearUnpromotedSummary(r.dataRoot, r.sessionKey, sid);
        if (a.note)
            appendContextMemo(r.dataRoot, r.sessionKey, String(a.note));
        return { ok: true, msg: '已登记丢弃：下一个回合开始时执行'
                + (a.note ? '（要点已存进你的备忘）' : '（本次没写要点；丢弃后这些历史就找不回来了，建议带 note）') };
    },
});
/**
 * QQ 群管理工具 —— 用主人自己的 QQ 号管理「我创建 / 我管理」的群。
 * 纯 HTTP（qun.qq.com 的 qun_mgr 接口），**不需要浏览器**，新用户装完插件自己扫码就能用。
 * 不受「无上下文」开关影响，永远挂在会话上。
 *
 * ★ 2026-11-17 主人要求：**这个工具要保留，并强调它的特殊性**。
 *   它是**唯一能看到 QQ 号（uin）** 的群管理入口 —— 官方 API 只给 openid，
 *   而"某个人到底是哪个 QQ"这种需求只有这条老网页版通道能满足。
 *   所以 `group_kick`（官方 API）和它**并存**，各管一边，不要互相替代。
 */
// ══════════════════════════════════════════════════════════════════════════
// 工具可见性（2026-11-26，issue #94）
// ══════════════════════════════════════════════════════════════════════════
//
// 语义与扩展工具的 `enabled(env)` 完全一致（见 extension-store.ts:211-221）：
//   **注册前判定，false ⇒ 不注册**，AI 完全看不见，其 schema 也不再占 context。
//   不配置 = 永远可见 ⇒ 存量用户行为逐字不变。
//
// 两层结构：类开关给默认值，单项 overrides 给它做例外。
/**
 * 已注册内置工具的 disposer，用于「改配置后真的能撤销」（原来 register 的返回值被直接丢弃）。
 *
 * ⚠️ 2026-11-26（审核 P0-4）：必须**按 agentCtx 分桶**。
 *   `ctx.tools.register()` 是 per-agent 各注册一份，若只用工具名做 key（模块级 Map），
 *   会话 B 的 apply 会把会话 A 的句柄覆盖掉 ⇒ A 的那份永远撤不掉，还会出现
 *   「撤掉的是别的会话的工具」。
 *   用 WeakMap 查（不阻止 ctx 回收）+ Map 登记桶（需要枚举时用）。
 */
/** 上一次的隐藏集合签名（用于抑制重复 info 日志，见 P1-3） */
let lastVisibilitySig = '';
const MOUNT_SIG_SYMBOL = Symbol.for('qqbot.builtinMount.sig');
function builtinMountStateOf() {
    const g = globalThis;
    let w = g[MOUNT_SIG_SYMBOL];
    if (!w) {
        w = new WeakMap();
        g[MOUNT_SIG_SYMBOL] = w;
    }
    return w;
}
/**
 * 每个 agentCtx 的内置工具 disposer 桶。
 *
 * ★★ 评审 Major：必须挂 **globalThis**（不是模块级 WeakMap）——
 *   `hotReloadChannelTools` 用 `?hot=<mtime>` 会加载出**第二份模块实例**，
 *   模块级 WeakMap 在新实例里是空的 ⇒ ① `myDisposers.size > 0` 永远为假，
 *   热刷后每条消息都重跑全量 register；② 旧实例里的 disposer 新实例拿不到，
 *   后续隐藏工具时关不掉。用 `Symbol.for` 跨实例共享同一份。
 */
const DISPOSER_SYMBOL = Symbol.for('qqbot.builtinMount.disposers');
function disposerBucketOf(ctx) {
    const g = globalThis;
    let store = g[DISPOSER_SYMBOL];
    if (!store) {
        store = new WeakMap();
        g[DISPOSER_SYMBOL] = store;
    }
    const key = ctx;
    let m = store.get(key);
    if (!m) {
        m = new Map();
        store.set(key, m);
    }
    return m;
}
/**
 * 这个工具在**当前配置**下是否可见。
 *
 * 判定顺序：单项覆盖 → 类开关 → 默认可见。
 * `overrides` 优先是刻意的：用户先按类关掉 10 个群工具，再单独把 group_kick 勾回来，是可预期的。
 */
export function toolVisible(name, scope, config) {
    // 官方 IM 专属按需媒体下载工具：自研 QQ 通道严格不可见，零 token 占用
    if (name === 'download_im_media' && config?.transport !== 'official-im') {
        return false;
    }
    const vis = config?.visibility?.tools;
    const ov = vis?.overrides;
    if (ov && typeof ov[name] === 'boolean')
        return ov[name];
    // ★ 2026-12-05（外部审查 P2）：`text_break` 已改名 `text_wait` —— 老用户在面板里
    //   单独关过 `text_break` 的（落盘 `overrides.text_break=false`），升级后会因为
    //   查不到 `text_wait` 而回落到 classes 默认 true ⇒ **工具静默复活**。
    //   这里按旧名回落一次；前端 `visOf()` 必须同步（双源）。
    if (name === 'text_wait' && ov && typeof ov.text_break === 'boolean')
        return ov.text_break;
    const cls = vis?.classes;
    if (cls && typeof cls[scope] === 'boolean')
        return cls[scope];
    return true; // 未配置 ⇒ 可见（与旧版行为一致）
}
/**
 * dock 标签的可见性。语义基准：**client 的 dockOn() 必须与此逐行一致**
 * （overrides → classes → true，且都用 `typeof === 'boolean'` 严格判）。
 * client 是手写 bundle（不 import dist），两者是**双源同步**关系 ——
 * 改这里记得同步改 `client/qqbot-settings.js` 的 visOf()。
 */
export function dockTabVisible(key, cap, config) {
    const vis = config?.visibility?.dock;
    const ov = vis?.overrides;
    if (ov && typeof ov[key] === 'boolean')
        return ov[key];
    const cls = vis?.classes;
    if (cls && typeof cls[cap] === 'boolean')
        return cls[cap];
    return true;
}
var qunAdminTool = defineTool({
    name: 'qq_group_admin',
    description: '【老网页版通道 · 唯一能看 QQ 号】用主人自己的 QQ 号管理群（我创建/我管理的群）：登录、看群列表、查群成员、踢人。'
        + '\n\n'
        + '⚠️ **和 `group_kick`（官方 API）的区别，选之前先想清楚**：\n'
        + '· 本工具走 qun.qq.com 的老 cgi 接口 → **能看到成员的 QQ 号（uin）、群名片、加群时间**；'
        + '但要**用主人自己的 QQ 身份**操作（扫码一次，之后长期免扫）。\n'
        + '· `group_kick` 走官方 bot 接口 → **不需要扫码**、用机器人自己的凭据；'
        + '但**只认 openid**，而官方「拉群成员列表」还在内邀中 ⇒ 它拿不到名单，也看不到 QQ 号。\n'
        + '· 所以：**主人要"踢掉 QQ 号 123456"这种话，只能走本工具**；'
        + '手里已经有 openid、想免扫码批量踢，走 `group_kick`。\n\n'
        + '登录用 action=login —— 会自动开一个隐藏的浏览器去「点头像授权」，有 QQ 登录态时**免扫码直接登**；'
        + '若这台机器上还没有 QQ 登录态，它会出一张二维码，你立刻用 send_media 发给主人扫，再调 action=status 等结果（一次最多等 20 秒，没等到再调）。'
        + '⚠️ 踢人前必须先跟主人确认「哪个群、哪个人」，确认无误后才带 confirmed=true 调用；绝不自己决定踢谁。',
    parameters: {
        action: {
            type: 'string',
            required: true,
            enum: ['status', 'login', 'groups', 'members', 'kick'],
            description: 'status=登录状态/继续等扫码 / login=出二维码 / groups=群列表 / members=查成员 / kick=踢人',
        },
        group: { type: 'string', description: '群号或群名（members/kick 必填；群名支持模糊匹配）' },
        keyword: { type: 'string', description: 'members 用：uin（精确查）或昵称片段' },
        uins: { type: 'string', description: 'kick 用：要踢的 uin，多个用逗号分隔' },
        confirmed: { type: 'boolean', description: 'kick 用：主人已明确同意踢这些人时才传 true' },
    },
    output: {
        schema: {
            type: 'object',
            additionalProperties: true,
            properties: {
                ok: { type: 'boolean', required: true },
                msg: { type: 'string', required: true },
            },
        },
        render: (_a, v) => [{ type: 'text', text: String(v?.msg ?? '') }],
    },
    async execute(args, exec) {
        // 群管理只认数据目录（不要 sessionKey —— pre-step 里它经常是空的）
        const dataRoot = await resolveCtxDataRoot(exec);
        if (!dataRoot)
            return { ok: false, msg: '没找到会话的数据目录，无法读写 QQ 登录凭据' };
        const a = (args ?? {});
        const action = String(a.action || 'status');
        try {
            // ── 登录状态 / 继续等扫码 ──
            if (action === 'status') {
                // ① 浏览器会话还在等（免扫码那条路）→ 先问它
                if (qunLoginSessionAlive(dataRoot)) {
                    const w = await qunBrowserLoginWait(dataRoot, 20000);
                    if (w.cookie) {
                        saveQunCookie(dataRoot, { ...w.cookie, at: Date.now() });
                        return { ok: true, msg: `登录成功（浏览器头像授权），uin=${w.cookie.uin}。可以直接 groups / members / kick 了。` };
                    }
                    return { ok: w.ok, msg: w.msg };
                }
                const c = loadQunCookie(dataRoot);
                if (c && !qunLoginPending(dataRoot)) {
                    return { ok: true, msg: `已登录：uin=${c.uin}（凭据可用）。可以直接 groups / members / kick。` };
                }
                if (qunLoginPending(dataRoot)) {
                    const p = await qunLoginPoll(dataRoot, 20000);
                    if (p.done)
                        return { ok: true, msg: p.msg };
                    return { ok: p.ok, msg: p.msg + '（还没确认就再调一次 status；二维码 3 分钟有效）' };
                }
                return { ok: false, msg: '还没登录。请调 action=login。' };
            }
            // ── 登录：① 先静默无头试（有登录态/有头像就零打扰完成）；② 要扫码就把二维码送上 dsh 网页 ──
            if (action === 'login') {
                const b = await qunBrowserLoginStart(dataRoot, { headless: true });
                if (b.cookie) {
                    saveQunCookie(dataRoot, { ...b.cookie, at: Date.now() });
                    return {
                        ok: true,
                        msg: `免扫码登录成功（静默点头像授权，全程没弹窗口），uin=${b.cookie.uin}。可以直接用 groups / members / kick 了。`,
                    };
                }
                // ⚠️ 需要人扫码时**不要试图弹浏览器窗口**：实测宿主 spawn 的浏览器窗口根本到不了用户桌面
                //   （headless=False 也一样，进程查不到任何可见窗口）。也别发图 —— 用户在手机上收到图
                //   扫不了自己的屏幕。最稳的做法：**直接给出二维码的本地文件路径**，用户在自己电脑上打开它扫。
                if (b.qrPath) {
                    return {
                        ok: true,
                        msg: '需要扫一次码。二维码已经生成到本地文件：\n'
                            + '  ' + b.qrPath + '\n'
                            + '请在**电脑上打开这张图片**（双击它、或用看图软件），然后用手机 QQ 的「扫一扫」，'
                            + '**摄像头对着电脑屏幕**扫 —— 腾讯只认摄像头，用相册或长按识别会被拒绝。'
                            + '扫完调 action=status 等结果。',
                    };
                }
                // ③ 浏览器这条路不通（没装/起不来）→ 退回纯网络二维码（也是同一个本地文件路径）
                const s = await qunLoginStart(dataRoot);
                if (!s.ok || !s.qrPath)
                    return { ok: false, msg: '登录失败：' + b.msg + ' ／ ' + s.msg };
                return {
                    ok: true,
                    msg: '（浏览器方式不可用，已改用纯网络二维码）二维码已生成到本地文件：\n'
                        + '  ' + s.qrPath + '\n'
                        + '在电脑上打开这张图，用手机 QQ 摄像头对着屏幕扫，然后调 action=status 等结果。',
                };
            }
            // 以下都要已登录
            if (!loadQunCookie(dataRoot)) {
                return { ok: false, msg: '还没登录 QQ。先调 action=login 出二维码（再用 send_media 发给主人扫）。' };
            }
            // ── 群列表 ──
            if (action === 'groups') {
                const gs = await qunGroups(dataRoot);
                if (!gs.length)
                    return { ok: true, msg: '我名下没有「我创建/我管理」的群。' };
                return {
                    ok: true,
                    msg: `共 ${gs.length} 个群（群号\t群名\t身份）：\n` + gs.map((g) => `${g.gc}\t${g.gn}\t[${g.role}]`).join('\n'),
                };
            }
            // ── 查成员 ──
            if (action === 'members') {
                const res = await qunResolveGc(dataRoot, String(a.group || ''));
                if (!res.ok)
                    return { ok: false, msg: res.msg };
                const kw = String(a.keyword || '').trim();
                const m = await qunMembers(dataRoot, res.gc, kw || undefined);
                const head = `群 ${res.gc}${res.gn ? '(' + res.gn + ')' : ''} 共 ${m.count ?? '?'} 人`
                    + (kw ? `，命中 ${m.members.length} 人` : `，本次取回 ${m.members.length} 人`) + (m.note || '') + '：';
                const show = m.members.slice(0, 80);
                const body = show.map((x) => `${x.uin}\t${x.nick}`).join('\n');
                const tail = m.members.length > show.length ? `\n…（还有 ${m.members.length - show.length} 人，建议加 keyword 精确查）` : '';
                return { ok: true, msg: m.members.length ? head + '\n' + body + tail : head + '\n(无匹配)' };
            }
            // ── 踢人 ──
            if (action === 'kick') {
                const list = String(a.uins || '').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
                if (!list.length)
                    return { ok: false, msg: '请给要踢的 uin（uins 参数，多个用逗号分隔）' };
                if (a.confirmed !== true) {
                    return { ok: false, msg: `还没确认：准备踢 ${list.join('、')}。请先跟主人核对「群 + 人」，主人明确同意后再带 confirmed=true 调用。` };
                }
                const res = await qunResolveGc(dataRoot, String(a.group || ''));
                if (!res.ok)
                    return { ok: false, msg: res.msg };
                const rs = await qunKick(dataRoot, res.gc, list);
                const okCnt = rs.filter((x) => x.ec === 0).length;
                return {
                    ok: okCnt > 0,
                    msg: `群 ${res.gc}${res.gn ? '(' + res.gn + ')' : ''} 踢人结果（成功 ${okCnt}/${rs.length}）：\n`
                        + rs.map((x) => `${x.uin}\t${x.ec === 0 ? '✅' : '❌'} ${x.msg}`).join('\n'),
                };
            }
            return { ok: false, msg: '未知 action：' + action };
        }
        catch (e) {
            const msg = String(e?.message ?? e);
            if (msg.includes('NOT_LOGGED_IN'))
                return { ok: false, msg: '登录已失效，请重新调 action=login 出二维码。' };
            return { ok: false, msg: '出错：' + msg.slice(0, 200) };
        }
    },
});
// 模块级直接拿（不依赖 apply —— apply 只在会话首建时跑，agent 重建后不会重跑）
//   注意：三个工具定义在同文件下方（var 声明，有提升），故这里用取值函数避免 TDZ。
/**
 * 智能提示的运行时文本（照小传的 pending 模式）：
 *   session-manager 在 pre-step 里拼好 → 塞进来；index.ts 注册的 systemPrompt.context 只负责读。
 *   ⚠️ 注册必须发生在**主插件的 ctx** 上（见 index.ts 小传那段）—— 注册在 agentCtx 上会随 agent 重建丢失。
 */
let ctxSmartTextPending = '';
export function setCtxSmartText(t) { ctxSmartTextPending = String(t || ''); if (ctxSmartTextPending)
    console.log('[spctx-set] 已塞入 ' + ctxSmartTextPending.length + ' 字'); }
export function getCtxSmartText() { if (!ctxSmartTextPending)
    console.log('[spctx-get] 读时为空'); return ctxSmartTextPending; }
let CTX_TOOLS_REF = [];
/** 惰性取三件套（首次调用时求值，那时定义已就绪） */
function ctxToolsRef() {
    if (CTX_TOOLS_REF.length === 0) {
        try {
            CTX_TOOLS_REF = [contextMemoTool, contextCompactTool, contextDropTool];
        }
        catch { /* ignore */ }
    }
    return CTX_TOOLS_REF;
}
let QUN_TOOLS_REF = [];
/** 惰性取 QQ 群管理工具（不分开关，永远挂） */
function qunAdminRef() {
    if (QUN_TOOLS_REF.length === 0) {
        try {
            QUN_TOOLS_REF = [qunAdminTool];
        }
        catch { /* ignore */ }
    }
    return QUN_TOOLS_REF;
}
const ctxEnvMap = new WeakMap();
/** 工具执行时取会话坐标：优先用注册时记下的（最准），取不到再回退反查 */
function ctxEnvOf(exec) {
    try {
        const c = exec?.agent?.ctx;
        if (c && typeof c === 'object') {
            const hit = ctxEnvMap.get(c);
            if (hit && hit.dataRoot && hit.sessionKey)
                return hit;
        }
    }
    catch { /* fallthrough */ }
    return undefined;
}
/** 工具挂载诊断：直接追加到 ~/.dsh/contextless-trace.log（与 session-manager 的 trace 同一文件）
 *  为什么要它：插件工具层（注册/挂载）以前完全没法验证，只能靠猜。有了这行，重启后一眼就能看出
 *  「群管理工具有没有真的挂上去、dataRoot 传的是什么」。 */
function traceToolReg(line) {
    try {
        const home = process.env['HOME'] || process.env['USERPROFILE'] || '';
        if (!home)
            return;
        diagWrite('contextless-trace', line); // ★ 收口：与 contextless-store 共用同一个底座，不再各写各的
    }
    catch { /* ignore */ }
}
/**
 * 按会话开关**动态**注册/注销三个上下文工具（context_memo / context_compact / context_drop）。
 * 由 session-manager 在每个回合的 pre-step 里调用（拿 rec.agentCtx）。
 * 这样面板一改开关，**下一回合就生效**，不需要重启，也没有"apply 时读全局变量"的时序竞态。
 */
/**
 * ★ 2026-11-06（主人实测：web 回合里 outbound_mode 报「出站模式切换器未注册(ns=(未指定))」）：
 *   内置工具本身注册上了，但**执行时拿不到会话坐标** —— `ctxEnvMap` 只在
 *   `syncContextTools`（pre-step）/`syncChannelScopedTools`（claimed）里写，
 *   而我在 `agent/created` 里只调了 `mountChannelTools`，没写坐标
 *   ⇒ 工具跑起来 `findSessionRec` 查不到 ns/dataRoot。
 *   这里开一个小口子，让早期注册点也能把坐标种进去。
 */
export function setCtxEnv(agentCtx, env) {
    if (!agentCtx || typeof agentCtx !== 'object')
        return;
    if (!env?.dataRoot)
        return;
    try {
        ctxEnvMap.set(agentCtx, { dataRoot: String(env.dataRoot), sessionKey: String(env.sessionKey ?? '') });
    }
    catch { /* ignore */ }
}
/**
 * ⚠️ 2026-11-26：**已废弃**（全仓无调用点）。qq_group_admin 现在只经
 * `syncChannelScopedTools` 注册，可见性由那里的 `toolVisible` 判定。
 * 若将来要复活本函数，必须补上同样的 toolVisible 判定，否则 issue #94 的洞会重新打开。
 */
export function syncContextTools(agentCtx, shouldHave, env, reminderText) {
    void reminderText; // 保留签名（提示文本改由主 ctx 的 systemPrompt.context 提供，见 index.ts）
    if (!agentCtx || typeof agentCtx !== 'object')
        return;
    const ctxObj = agentCtx;
    const key = agentCtx;
    try {
        // ① 先记会话坐标（每次 pre-step 都刷新；这是工具执行时唯一的可靠来源）
        //   ⚠️ 只要 dataRoot 就够了：pre-step 里 sessionKey 经常为空（实测 sk= 空），
        //     但群管理工具只要数据目录；备忘类工具由 resolveCtxMemoEnv 自己要求 sessionKey 非空。
        if (env && env.dataRoot) {
            ctxEnvMap.set(key, { dataRoot: String(env.dataRoot), sessionKey: String(env.sessionKey ?? '') });
        }
        const cur = ctxToolDisposers.get(key);
        // ⚠️ 2026-10-02：不能靠"缓存里已注册"就跳过 —— agent/ctx 一变，实际工具表就作废了，
        //   而缓存还记着"注册过" ⇒ 永久挂不上（实测：工具表里没有 context_*，但日志显示 syncTools 在跑）。
        //   改为每次都"先注销旧、再重新注册"，幂等刷新，代价极小。
        if (cur) {
            for (const d of cur) {
                try {
                    d();
                }
                catch { /* ignore */ }
            }
            ctxToolDisposers.delete(key);
        }
        const reg = ctxObj.tools?.register;
        if (typeof reg !== 'function')
            return;
        const ds = [];
        // ① 三个上下文工具：只在「无上下文·智能判断」开启时挂
        if (shouldHave) {
            for (const t of ctxToolsRef()) {
                try {
                    const d = reg.call(ctxObj.tools, t);
                    if (typeof d === 'function')
                        ds.push(d);
                }
                catch { /* 单个工具注册失败不影响其他 */ }
            }
        }
        // ② QQ 群管理工具：QQ 通道的会话都挂。
        //   注：syncContextTools 本来就**只在 QQ 会话**里被调用（web/终端会话不经过这里），
        //   所以不存在"污染其它会话"的问题。2026-10-02 曾误加"只挂私聊"限制，主人指出多余，已撤销。
        for (const t of qunAdminRef()) {
            try {
                const d = reg.call(ctxObj.tools, t);
                if (typeof d === 'function')
                    ds.push(d);
            }
            catch { /* ignore */ }
        }
        if (ds.length)
            ctxToolDisposers.set(key, ds);
        traceToolReg(`[ctxtool-reg] shouldHave=${shouldHave} 挂载=${ds.length} 件 dataRoot=${String(env?.dataRoot ?? '')} sk=${String(env?.sessionKey ?? '')}`);
    }
    catch (e) {
        // fail-soft：工具挂载失败绝不影响会话；但必须留下证据
        traceToolReg('[ctxtool-reg] 异常: ' + String(e?.message ?? e).slice(0, 160));
    }
}
// ══════════════════════════════════════════════════════════════════════════
// 2026-10-09 架构微调（主人定）：**注册不动 + 按会话实时剪枝可见性**
// ══════════════════════════════════════════════════════════════════════════
// 旧做法是 pre-step 每步都 `syncContextTools()`：内部"先注销、再重新注册"，
// 于是**每一步都动一次工具表** → 宿主每步都发"工具已更新 · 移除/新增"（还进上下文，纯烧 token），
// 多会话并存时更是"你挂我卸"来回抖。
//
// 主人的判断是对的：不该用"注册/注销"表达"这个会话要不要有"，而该
// **注册只做一次，可见性按会话实时剪枝** —— 宿主正好提供了这个接口：
// `ctx.tools.restrict({ allow | deny })`，**per-scope**（只作用于调用方那一个 agent 作用域），
// 且"只过滤**继承**来的工具（全局层+祖先层），不动该作用域自己注册的"。
//
// 于是现在的分工：
//   · {@link ensureContextToolsGlobal} —— 全局注册一次（永不注销），幂等；
//   · {@link restrictContextTools}   —— 每个会话每次 pre-step 声明"我要不要看得到那三个"，
//                                      状态没变就一根手指都不动（不产生任何变更通知）。
// =========================================================================
/** 三个上下文工具的名字（restrict 用；必须与 ctxToolsRef() 里的 name 完全一致） */
/** 需要"按会话剪枝"的工具名（restrict 用）。
 *  ⚠️ 2026-10-10：`qq_group_admin` 也在这里 —— 它跟 context_* 一样是**QQ 通道专属**，
 *  全局注册后若不在非 QQ 会话里 deny 掉，会白占每个会话的 token（主人要求剪枝覆盖非 QQ 会话）。 */
const CTX_TOOL_NAMES = ['context_memo', 'context_compact', 'context_drop', 'qq_group_admin'];
/** 本轮扫描到的「可领取」扩展工具（full 名 → 条目） */
const extToolIndex = new Map();
/** 已领取到某个会话作用域的工具（agentCtx → full → disposer）—— metaMode 下用 */
const extGranted = new WeakMap();
/**
 * 「默认全剪枝 + 按需放开」的授予集合（2026-10-28，主人定）。
 *
 * 目标形态：`expose:'all'` 的工具**始终全局注册**（注册表不动、不抖），
 * 但每个会话**默认被 deny 掉全部**（模型清单里连名字都看不到 = 零 token），
 * 只有 `gain_qq_tools.enable` 过的名字才从 deny 名单里拿掉。
 *
 * 复用的是仓库里已有的 `tools.restrict({ deny })` + `liftRestriction`（见 restrictContextTools 注释），
 * 不新造机制。
 */
const extGrantSet = new WeakMap();
const extRestrictState2 = new WeakMap();
/** 见过的会话作用域 → 它的 selfTag（扫描完成后要按新索引**重放一次**剪枝） */
/**
 * ★★ 4.2（第二版修正）：**不能再是强引用 Map** ——
 *   键是 agent 的 cordis ctx，强引用会让**每个被回收的会话的 ctx 永久留在内存里**
 *   （长跑机器人 + 群多 ⇒ 单调增长，且这些 ctx 带着整棵作用域树）。
 *
 * 拆成两层：
 *   · `extSeenTag`：`WeakMap` 存 tag —— 不阻止 GC（读 tag 走这里）；
 *   · `extSeenRefs`：`Set<WeakRef>` 供**遍历**（WeakMap 不可遍历，而扫描后要按新索引重放剪枝）；
 *   · `extSeenRegistry`：ctx 被回收时把对应的 WeakRef 从 Set 里摘掉（否则 Set 自身会涨）。
 */
const extSeenTag = new WeakMap();
const extSeenRefs = new Set();
const extSeenRegistry = new FinalizationRegistry((ref) => {
    extSeenRefs.delete(ref);
});
/** 登记/更新某 ctx 的 selfTag（首次登记时补一个弱引用，供后续遍历） */
function extSeenRemember(ctx, tag) {
    const isNew = !extSeenTag.has(ctx);
    extSeenTag.set(ctx, tag);
    if (isNew) {
        try {
            const ref = new WeakRef(ctx);
            extSeenRefs.add(ref);
            extSeenRegistry.register(ctx, ref);
        }
        catch { /* 老运行时没有 WeakRef/FinalizationRegistry → 退化为"只记 tag，不参与重放" */ }
    }
}
/** 遍历所有**还活着**的 ctx（死引用顺手摘掉） */
function extSeenForEach(fn) {
    for (const ref of [...extSeenRefs]) {
        const c = ref.deref();
        if (c === undefined) {
            extSeenRefs.delete(ref);
            continue;
        }
        const tg = extSeenTag.get(c);
        if (tg !== undefined)
            fn(c, tg);
    }
}
/**
 * 「用户主动关掉」的工具（per agent）：`gain_qq_tools.disable` 加进来，`enable` 移出去。
 * applyExtToolVisibility 计算该注册哪些时**排除**它们 —— 否则"自己实例那份"每轮都会被
 * 无条件算回 want，disable 就形同虚设（主人实测：关了还能调）。
 */
const extUserOff = new WeakMap();
/** 按当前会话的「已领取集合」重设一次剪枝（幂等：deny 名单没变就不动） */
export function applyExtToolVisibility(agentCtx, selfTag) {
    try {
        const ctx = agentCtx;
        if (!ctx || typeof ctx !== 'object')
            return;
        const prevTag = extSeenTag.get(ctx) ?? '';
        const tag = selfTag !== undefined ? String(selfTag) : prevTag;
        // ★ 2026-11-28（复审 Y31）：**先判空、再登记**。
        //   反过来（先 `set` 再判空）会把 `extSeenCtx` 里这个 ctx 的 tag 抹成 `''` ——
        //   `extSeenCtx` 是**模块级、全实例共享**的。多开实例同 cwd 时，B 对"本不该碰的 A 的 ctx"
        //   调一次本函数（传空 tag）就会踩掉 A 的记录；之后 A 那边 `gain_qq_tools.enable(...)` 的
        //   补注册（不传 selfTag、靠 prevTag 回落）与整表重放都会因拿不到 tag 直接 return
        //   ⇒ 表现成「enable 了却调不到」，极难查。
        if (!tag) {
            traceToolReg('[ext-vis] 跳过（拿不到 selfTag）');
            return;
        }
        extSeenRemember(ctx, tag);
        // ⚠️ `''` 的语义是**「不碰」**，不是「清空这个 ctx 的记录」—— 判空在登记之前，
        //   所以传空 tag 不会把已有记录抹掉。要"撤销某个 ctx 的 tag"得另加 API（目前没有这需求）。
        // ★★★ 2026-10-31（主人实测后的最终结论）：**改成 per-agent 注册**。
        //   实测对照：同一次运行里
        //     · ensureExtToolsGlobal 注册到 apply(ctx)  → QQ 会话调不到（unknown tool）
        //     · gain_qq_tools.enable 注册到 agent.ctx   → 立刻可用 ✅
        //   说明只有**注册进 agent 自己的作用域**才算数。所以这里改成：
        //     该 agent 应有的 = 本实例自己的（__selfTag）+ 已领取的，逐个注册到它的 ctx；
        //   既不用 deny，也不用 root —— 非 QQ agent 不走这段，天然零泄漏。
        //   ⚠️ 拿不到 tag 就什么都不做（否则会把"自己实例那份"也漏掉）。
        const all = [...extToolIndex.values()];
        if (!all.length)
            return; // 还没扫到东西：先不动
        const metaOnNow = globalThis.__qqbotExtMetaOn !== false;
        if (!metaOnNow)
            extGrantSet.delete(ctx);
        const granted = metaOnNow ? (extGrantSet.get(ctx) || new Set()) : new Set();
        const ownSuffix = '__' + tag;
        // ★★★ 2026-10-31（主人实测：disable 之后还能调用）——
        //   "自己实例那份"是靠 `endsWith(ownSuffix)` 无条件进 want 的，所以 disable 只删 grant 没用：
        //   下一轮 apply 又把它算进 want ⇒ 重新注册 ⇒ 照样能调。
        //   现在加一个"用户主动关掉"的集合 `extUserOff`：want 计算时排除它；
        //   enable 时移除、disable 时加入并**立即**调 disposer 注销。
        const offSet = extUserOff.get(ctx) ?? new Set();
        const want = new Map();
        for (const ent of all) {
            if (offSet.has(ent.full))
                continue; // 用户关掉的，一律不注册
            if (ent.full.endsWith(ownSuffix) || granted.has(ent.full))
                want.set(ent.full, ent);
            // 注：granted 里可能有别的实例的工具（gain 领取的），也一并注册进本 agent
        }
        const sig = (metaOnNow ? '1' : '0') + '|' + [...want.keys()].sort().join(',');
        const st = extRestrictState2.get(ctx);
        if (st && st.sig === sig)
            return; // 状态一致 → 不动（防抖）
        const toolsObj = toolsOfScope(ctx);
        const reg = toolsObj?.register;
        if (!toolsObj || typeof reg !== 'function') {
            traceToolReg('[ext-vis] per-agent 注册失败: 拿不到 tools.register');
            return;
        }
        // 先撤掉不再需要的
        const disposers = st?.disposers ?? new Map();
        for (const [name, d] of [...disposers]) {
            if (want.has(name))
                continue;
            try {
                d();
            }
            catch { /* ignore */ }
            disposers.delete(name);
        }
        // 再补缺的
        for (const [full, ent] of want) {
            if (disposers.has(full))
                continue;
            try {
                const tool = buildExtTool(ent, pluginApplyCtx ?? ctx, (ctx.logger) ?? console);
                const d = reg.call(toolsObj, tool);
                if (typeof d === 'function')
                    disposers.set(full, d);
                traceToolReg('[ext-vis] per-agent 注册 ' + full);
            }
            catch (e) {
                traceToolReg('[ext-vis] 注册失败 ' + full + ': ' + String(e?.message ?? e).slice(0, 100));
            }
        }
        extRestrictState2.set(ctx, { sig, dispose: undefined, disposers });
        traceToolReg('[ext-vis] per-agent 应注册=' + want.size + '（own=' + ownSuffix + ' granted=' + granted.size + '）');
    }
    catch (e) {
        traceToolReg('[ext-vis] 异常: ' + String(e?.message ?? e).slice(0, 140));
    }
}
const GAIN_TOOL_NAME = 'gain_qq_tools';
/** 取当前调用方的 agent ctx（enable 的目标作用域） */
function agentCtxOf(exec) {
    try {
        const c = exec?.agent?.ctx;
        return c && typeof c === 'object' ? c : undefined;
    }
    catch {
        return undefined;
    }
}
/** 把一个扩展工具定义包成 dsh 工具（与全局注册同款；抽出来给 enable 复用） */
function buildExtTool(ent, globalCtx, logger) {
    return defineTool({
        name: ent.full,
        description: String(ent.def.description ?? '') + ' (用户扩展工具 · ' + ent.tag + ')',
        parameters: (ent.def.inputSchema ?? { type: 'object', properties: {} }),
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : ('失败: ' + v.msg) }],
        },
        async execute(args, exec) {
            let pack;
            try {
                pack = buildWorkspaceQqPack(ent.tag, ent.inst.dataRoot);
            }
            catch {
                pack = undefined;
            }
            const env = {
                cwd: ent.inst.cwd || ent.inst.dataRoot,
                exec,
                ctx: globalCtx,
                logger,
                qq: pack,
            };
            try {
                const sess = findSessionRec(channelOf(exec), exec);
                if (sess) {
                    env.manager = sess.ch.manager;
                    env.sender = sess.ch.sender;
                    env.replyTarget = sess.rec.replyTarget;
                }
                else if (pack) {
                    env.sender = pack.sender;
                }
            }
            catch { /* ignore */ }
            try {
                const r = await ent.def.run(args, env);
                if (r && typeof r === 'object')
                    return { ok: r.ok === true, msg: String(r.msg ?? 'done') };
                return { ok: true, msg: r === undefined || r === null ? 'done' : String(r) };
            }
            catch (err) {
                return { ok: false, msg: err instanceof Error ? err.message : String(err) };
            }
        },
    });
}
/** 元工具本体（全局注册一次） */
function makeGainTool(globalCtx, logger) {
    return defineTool({
        name: GAIN_TOOL_NAME,
        description: '按需取用「QQ 实例的扩展工具」：先 list / search 看有哪些（只回名字+一句话），'
            + '再 enable 把某个装进当前会话，之后就能调用它（非 QQ 会话想往 QQ 发消息、读会话时用）。'
            + 'disable 可卸下。',
        // ⚠️ 2026-10-28（引擎控制台实录）：defineTool 的 parameters 要的是**扁平字段表**，
        //   ；写成 JSON Schema（type/properties/required）
        //   会被判 "unsupported JSON schema: parameters.type must be a value schema object" ⇒ 注册直接失败。
        parameters: {
            action: { type: 'string', required: true, enum: ['list', 'search', 'enable', 'disable'], description: 'list=列出全部 / search=按关键词搜 / enable=装到当前会话 / disable=卸下' },
            query: { type: 'string', description: 'search 用：关键词（匹配工具名与描述）' },
            tool: { type: 'string', description: 'enable/disable 用：工具名，可用逗号或空格**批量**（如 qq_send__whale-girl,bing_search__standard；先 list 查）' },
            tag: { type: 'string', description: '可选：只看某个实例（tag）' },
            limit: { type: 'integer', description: 'list/search 返回条数 1~50（默认 20）' },
        },
        output: {
            schema: {
                type: 'object', additionalProperties: false,
                properties: { ok: { type: 'boolean', required: true }, msg: { type: 'string', required: true } },
            },
            render: (_a, v) => [{ type: 'text', text: v.ok ? v.msg : ('失败: ' + v.msg) }],
        },
        async execute(args, exec) {
            const action = String(args?.action ?? 'list');
            const q = String(args?.query ?? '').trim().toLowerCase();
            const wantTools = String(args?.tool ?? '').trim()
                .split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
            const wantTag = String(args?.tag ?? '').trim();
            const limRaw = Number(args?.limit);
            const lim = Math.max(1, Math.min(50, Number.isFinite(limRaw) && limRaw > 0 ? Math.trunc(limRaw) : 20));
            // ★★ 2026-10-31（主人定）：**不该看到自己的工具** —— 本实例那批 expose:'all' 的工具
            //   已经在 agent ctx 自动注册、随时可用，列进"可领取"里纯属噪音（还容易重复 enable）。
            //   非 QQ 会话拿不到 selfTag ⇒ 不过滤（能领所有已勾选实例的）。
            let selfTagOfCaller = '';
            try {
                const sess0 = findSessionRec(channelOf(exec), exec);
                const mgr0 = sess0?.ch?.manager;
                if (mgr0)
                    selfTagOfCaller = instanceTagOfManager(mgr0);
            }
            catch { /* ignore */ }
            const rows = [...extToolIndex.values()]
                .filter((e) => !selfTagOfCaller || e.tag !== selfTagOfCaller)
                .filter((e) => (!wantTag || e.tag === wantTag));
            try {
                if (action === 'list' || action === 'search') {
                    const hit = action === 'search'
                        ? rows.filter((e) => !q || e.full.toLowerCase().includes(q) || String(e.description).toLowerCase().includes(q))
                        : rows;
                    if (!hit.length)
                        return { ok: true, msg: rows.length ? '没有匹配的工具（换关键词试试）' : '当前没有可领取的扩展工具' };
                    const shown = hit.slice(0, lim);
                    const lines = shown.map((e) => e.full + '  —  ' + String(e.description || '').slice(0, 90)).join('\n');
                    const more = hit.length > shown.length
                        ? ('\n……（共 ' + hit.length + ' 个，已显示前 ' + shown.length + ' 个；加 limit 或 search 缩小）')
                        : '';
                    return { ok: true, msg: '可领取的扩展工具 ' + hit.length + ' 个（enable 时 tool 写全名，可逗号批量）:\n' + lines + more };
                }
                if (action === 'enable') {
                    if (!wantTools.length)
                        return { ok: false, msg: 'tool 必填（先 action=list 查名字）' };
                    const actx = agentCtxOf(exec);
                    if (!actx)
                        return { ok: false, msg: '拿不到当前会话作用域（本工具只能在会话内使用）' };
                    let gset = extGrantSet.get(actx);
                    if (!gset) {
                        gset = new Set();
                        extGrantSet.set(actx, gset);
                    }
                    const toolsObj = toolsOfScope(actx);
                    const regFn = toolsObj?.register;
                    let mm = extGranted.get(actx);
                    if (!mm) {
                        mm = new Map();
                        extGranted.set(actx, mm);
                    }
                    const okList = [];
                    const badList = [];
                    for (const name of wantTools) {
                        const ent = extToolIndex.get(name) || rows.find((e) => e.baseName === name) || undefined;
                        if (!ent) {
                            badList.push(name);
                            continue;
                        }
                        gset.add(ent.full);
                        // enable 时把它从"用户主动关掉"的集合里移出来（否则 apply 仍会排除它）
                        try {
                            extUserOff.get(actx)?.delete(ent.full);
                        }
                        catch { /* ignore */ }
                        // 兜底：按需取用模式下工具未全局注册，得真注册一次
                        if (!mm.has(ent.full) && toolsObj && typeof regFn === 'function') {
                            try {
                                const d = regFn.call(toolsObj, buildExtTool(ent, globalCtx, logger));
                                if (typeof d === 'function')
                                    mm.set(ent.full, d);
                            }
                            catch { /* 已全局注册时覆盖同名，失败无妨 */ }
                        }
                        okList.push(ent.full);
                    }
                    applyExtToolVisibility(actx);
                    const head = okList.length ? ('已放开 ' + okList.length + ' 个：' + okList.join(', ')) : '没有放开任何工具';
                    const tail = badList.length ? ('；找不到：' + badList.join(', ')) : '';
                    return { ok: badList.length === 0, msg: head + tail + '（本会话可见；换会话要重新 enable）' };
                }
                if (action === 'disable') {
                    const actx = agentCtxOf(exec);
                    if (actx) {
                        // ★★★ 2026-10-31（主人实测：disable 后还能调用）——
                        //   两个都要做：① 加进"用户主动关掉"集合（apply 计算 want 时排除）
                        //              ② **立即**调 disposer 注销（否则本会话的 schema 还在，照样能调）
                        const offNow = (() => {
                            let s = extUserOff.get(actx);
                            if (!s) {
                                s = new Set();
                                extUserOff.set(actx, s);
                            }
                            return s;
                        })();
                        const killNow = (full) => {
                            try {
                                const stAny = extRestrictState2.get(actx);
                                const dm = stAny?.disposers;
                                const d = dm?.get(full);
                                if (d) {
                                    d();
                                    dm.delete(full);
                                }
                                const g2 = extGranted.get(actx);
                                const d2 = g2?.get(full);
                                if (d2) {
                                    d2();
                                    g2.delete(full);
                                }
                            }
                            catch { /* ignore */ }
                        };
                        if (!wantTools.length) {
                            const all2 = [...extToolIndex.keys()];
                            for (const full of all2) {
                                offNow.add(full);
                                killNow(full);
                            }
                            extGrantSet.get(actx)?.clear();
                            extRestrictState2.set(actx, { sig: '', dispose: undefined });
                            return { ok: true, msg: '已在本会话关闭全部扩展工具（已注销）' };
                        }
                        const done = [];
                        for (const name of wantTools) {
                            const ent = extToolIndex.get(name) || rows.find((e) => e.baseName === name) || undefined;
                            const full = ent ? ent.full : name;
                            offNow.add(full);
                            killNow(full);
                            extGrantSet.get(actx)?.delete(full);
                            done.push(full);
                        }
                        // 让下一轮 apply 按新状态重算（sig 置空强制重跑）
                        extRestrictState2.set(actx, { sig: '', dispose: undefined });
                        return {
                            ok: true,
                            msg: '已在本会话关闭 ' + done.length + ' 个：' + done.join(', ') + '（已注销，再调用会报 unknown tool）',
                        };
                    }
                    const m = extGranted.get(actx);
                    if (!m || !m.size)
                        return { ok: true, msg: '当前会话没有领取过扩展工具' };
                    const target = wantTools[0] ?? '';
                    if (target) {
                        const d = m.get(target);
                        if (!d)
                            return { ok: false, msg: '当前会话没装: ' + target };
                        try {
                            d();
                        }
                        catch { /* ignore */ }
                        m.delete(target);
                        return { ok: true, msg: '已卸下：' + target };
                    }
                    for (const [k, d] of m) {
                        try {
                            d();
                        }
                        catch { /* ignore */ }
                        void k;
                    }
                    m.clear();
                    return { ok: true, msg: '已卸下本会话领取的全部扩展工具' };
                }
                return { ok: false, msg: '未知 action: ' + action };
            }
            catch (e) {
                return { ok: false, msg: (e instanceof Error ? e.message : String(e)) };
            }
        },
    });
}
/** 全局注册/注销元工具（幂等；on=false 时**真注销**，对应设置页的热关闭） */
function ensureGainToolGlobal(globalCtx, logger, on = true) {
    try {
        const g = globalThis;
        // ★ 2026-10-28（主人 + issue 反馈）：**热关闭** —— 开关关掉时元工具必须真的消失，
        //   否则「非 QQ 会话零 QQ 工具」这条做不到（还会白占几十 token）。
        if (!on) {
            if (typeof g.__qqbotGainToolReg === 'function') {
                try {
                    g.__qqbotGainToolReg();
                }
                catch { /* ignore */ }
                g.__qqbotGainToolReg = undefined;
                logger?.info?.('[channel-tools] 已注销元工具 ' + GAIN_TOOL_NAME);
            }
            return;
        }
        if (g.__qqbotGainToolReg)
            return;
        const rootCtx = rootOf(globalCtx); // issue #64: cordis ≥ rc.12 移除了 ctx.root，可选链也拦不住抛错
        const gctx = rootCtx;
        let toolsObj;
        try {
            toolsObj = gctx.get?.('tools');
        }
        catch { /* ignore */ }
        if (!toolsObj || typeof toolsObj.register !== 'function')
            return;
        const d = toolsObj.register.call(toolsObj, makeGainTool(globalCtx, logger));
        if (typeof d === 'function')
            g.__qqbotGainToolReg = d;
        gctx.logger?.info?.('[channel-tools] 已注册元工具 ' + GAIN_TOOL_NAME);
    }
    catch (e) {
        // ⚠️ 2026-10-28：这里原来静默 catch ⇒ "开了开关却连元工具都没有"，完全查不出原因。
        const msg = e instanceof Error ? e.message : String(e);
        try {
            console.error('[channel-tools] 元工具注册失败: ' + msg);
        }
        catch { /* ignore */ }
    }
}
export function ensureExtToolsGlobal(globalCtx) {
    // 节流：本函数挂在 agent/pre-step（**每个 step** 都触发）—— 15 秒内不重复扫盘；
    // 幂等保证：即便节流窗口外重复进入，已注册的 name@tag 也会被跳过。
    extGlobDiag('enter ctxType=' + (globalCtx === null ? 'null' : typeof globalCtx));
    const nowMs = Date.now();
    if (nowMs - lastExtGlobAt < 15000)
        return;
    lastExtGlobAt = nowMs;
    extGlobDiag('pass-throttle');
    void (async () => {
        try {
            if (!globalCtx || typeof globalCtx !== 'object')
                return;
            // ★★ 2026-10-31（主人第三次纠正，要求"详查到底怎么注册的"）：
            //   普通扩展工具注册在 **`apply(ctx)` 的参数 ctx** 上（见本文件 apply 里的 `ctx.tools.register`），
            //   而 expose:'all' 这条一直用的是 **session-manager 传来的 this.ctx** —— 两者**不是同一个作用域对象**！
            //   （中途还试过 `ctx.root`（根层）、`ctx.get('tools')`（向上查找到的根层服务），都会落到全局层。）
            //   ⇒ 统一用 `pluginApplyCtx`（apply 时记下的那个），与普通工具**完全同一个对象**。
            const rootCtx = (pluginApplyCtx ?? globalCtx);
            extGlobDiag('scope=apply-ctx（同普通扩展工具）' + (pluginApplyCtx ? '' : '（未记录，退回传入 ctx）'));
            const gctx = rootCtx;
            let toolsObj;
            // ⚠️ 必须**优先 `ctx.tools`（属性访问 → 绑定本作用域）**；
            //    `ctx.get('tools')` 是服务查找，会向上拿到**根层**的实例 ⇒ 注册等于挂全局。
            try {
                toolsObj = gctx.tools;
            }
            catch { /* 未 inject 会抛 */ }
            if (!toolsObj || typeof toolsObj.register !== 'function') {
                try {
                    toolsObj = gctx.get?.('tools');
                }
                catch { /* ignore */ }
            }
            if (!toolsObj || typeof toolsObj.register !== 'function') {
                extGlobDiag('FAIL 拿不到 tools 服务');
                extDiag('[extglob] 拿不到 tools 服务, 跳过');
                return;
            }
            // 2026-10-28：元工具**先注册**，且不依赖"有没有实例"——
            //   上一版放在扫描末尾，若中途 early-return 就永远注册不上（实测：开了按需取用却连元工具都没有）。
            // ★★★ 2026-10-31（主人实测：关掉三号的勾选，非 QQ 会话的 gain 也被移除了）——
            //   **只要有一个启动中的实例还勾着，gain_qq_tools 就必须在**。
            //   以前第 ① 步读的是 `managersOf()[0]`（通常是三号 standard），它一关就 return false，
            //   把 gain 整个摘掉 ⇒ 二号明明还开着，非 QQ 会话却没入口了。
            //   现在：遍历**所有实例**，任一勾选即 true（文件优先，config 兜底）。
            const metaOn = (() => {
                let anyOn = false;
                try {
                    for (const m of managersOf()) {
                        const mm = m;
                        let dr = String(mm.dataRoot ?? '').trim();
                        if (!dr) {
                            try {
                                dr = dataRootOf(mm.config);
                            }
                            catch {
                                dr = '';
                            }
                        }
                        if (dr) {
                            try {
                                const o = JSON.parse(readFileSync(join(dr, '.qqbot', 'ext-meta-tool.json'), 'utf8'));
                                if (o?.on === true)
                                    anyOn = true;
                                continue; // 该实例有明确文件设置，按文件算
                            }
                            catch { /* 没文件，看 config */ }
                        }
                        if (mm.config?.extMetaTool === true)
                            anyOn = true;
                    }
                }
                catch { /* ignore */ }
                // 进程级热标记：只在"刚保存为开"时补一票（绝不能因为它是 false 就否定别的实例）
                try {
                    if (globalThis.__qqbotExtMetaTool === true)
                        anyOn = true;
                }
                catch { /* ignore */ }
                return anyOn;
            })();
            // ★ 2026-10-28（主人急）：**无条件注册元工具** —— 它是个极轻的入口，本来就不该被任何开关挡住。
            //   "开了按需取用却连 gain_qq_tools 都看不到" 这种状态毫无意义：要么两个都有，要么两个都没有。
            ensureGainToolGlobal(globalCtx, gctx.logger, metaOn);
            // 实例清单：每个账号实例注册一份（tag = 人设 id）
            const insts = [];
            try {
                for (const m of managersOf()) {
                    const mm = m;
                    const tag = instanceTagOfManager(mm);
                    if (tag && mm.dataRoot)
                        insts.push({ tag, dataRoot: String(mm.dataRoot), cwd: String(mm.cwd ?? '') });
                }
            }
            catch { /* ignore */ }
            extGlobDiag('instances=' + insts.length + ' :: ' + insts.map((x) => x.tag).join(','));
            if (!insts.length) {
                extGlobDiag('FAIL 暂无实例');
                extDiag('[extglob] 暂无实例, 跳过');
                return;
            }
            const g = globalThis;
            if (!g.__qqbotExtToolsGlobal)
                g.__qqbotExtToolsGlobal = new Map();
            const reg = g.__qqbotExtToolsGlobal;
            void reg; // 2026-10-31：全局注册表已弃用（改 per-agent 注册），保留键名只为兼容。
            // 开关（默认开 = 按需取用）：关掉后回到"扩展工具全部全局注册"的旧行为
            // 2026-10-28（主人实测纠正）：默认**保持旧行为**（全部 expose:'all' 全局注册）。
            //   原因：第一版把默认值设成"按需取用"，结果元工具没注册上 => 所有会话一个扩展工具都没有
            //   （主人截图："怎么你改一下代码把自己的扩展工具都给不注册了"）。
            //   ⇒ 现在只有显式打开 extMetaTool 才进按需取用，默认一切照旧。
            const metaMode = metaOn; // 与上面同一个口径（含 live 标记）
            extToolIndex.clear();
            globalThis.__qqbotExtMetaOn = metaMode;
            extGlobDiag('metaMode=' + String(metaMode));
            // ── 阶段 1：扫描，**只填索引**（不注册）────────────────────────────
            // ★★ 2026-10-31（主人实测：关掉三号的开关，gain 还能列/领它的工具）：
            //   **只扫"勾了按需取用"的实例**。没勾的实例，它扩展目录里的 expose:'all'
            //   既不进索引、也就不会出现在 gain 的可领取列表里、更领不到。
            for (const inst of insts) {
                const optIn = (() => {
                    try {
                        const o = JSON.parse(readFileSync(join(inst.dataRoot, '.qqbot', 'ext-meta-tool.json'), 'utf8'));
                        if (typeof o?.on === 'boolean')
                            return o.on;
                    }
                    catch { /* 没文件 → 看 config */ }
                    try {
                        for (const m of managersOf()) {
                            const mm = m;
                            if (String(mm.dataRoot ?? '') === inst.dataRoot && mm.config?.extMetaTool === true)
                                return true;
                        }
                    }
                    catch { /* ignore */ }
                    return false;
                })();
                if (!optIn) {
                    extGlobDiag('SKIP not-opted-in: ' + inst.tag);
                    continue;
                }
                let defs = [];
                try {
                    defs = await loadExtensionTools(inst.dataRoot, (gctx.logger ?? console));
                }
                catch {
                    defs = [];
                }
                const exposed = defs.filter((d) => d.expose === 'all');
                extGlobDiag('inst=' + inst.tag + ' defs=' + defs.length + ' exposeAll=' + exposed.length);
                for (const def of exposed) {
                    // ⚠️ 工具名只允许 [a-zA-Z0-9_-]（LLM API 硬约束，2026-10-10 事故）
                    const full = def.name + '__' + inst.tag;
                    if (!/^[a-zA-Z0-9_-]+$/.test(full)) {
                        extGlobDiag('SKIP illegal global name: ' + full);
                        continue;
                    }
                    extToolIndex.set(full, {
                        full, tag: inst.tag, baseName: def.name,
                        description: String(def.description ?? ''),
                        def: def, inst,
                    });
                }
            }
            // ★★ 2026-10-31（主人要求）：**每个实例各自落一份清单**到自己的 dataRoot：
            //   `{dataRoot}/.qqbot/ext-tools-index.json`，只列**自己 tag** 的 expose:'all' 工具。
            //   用途：① 非 QQ 会话的 gain_qq_tools 读它来"看见能领什么"并现场注册；
            //         ② 重启后即使扫描还没跑，也能从文件读出名单。
            //   注意：注册行为与它无关（注册早已改成 per-agent，见 applyExtToolVisibility）。
            for (const inst of insts) {
                if (!inst || !inst.dataRoot)
                    continue;
                try {
                    const f = join(inst.dataRoot, '.qqbot', 'ext-tools-index.json');
                    const mine = [...extToolIndex.values()].filter((e) => e.tag === inst.tag);
                    const payload = {
                        updatedAt: new Date().toISOString(),
                        instance: inst.tag,
                        dataRoot: inst.dataRoot,
                        note: "expose:'all' 扩展工具清单（本实例；供 gain_qq_tools 查询与现场注册）",
                        tools: mine.map((e) => ({
                            full: e.full,
                            tag: e.tag,
                            baseName: e.baseName,
                            description: String(e.description || '').slice(0, 200),
                            dataRoot: e.inst?.dataRoot,
                            cwd: e.inst?.cwd,
                        })),
                    };
                    mkdirSync(dirname(f), { recursive: true });
                    writeFileSync(f, JSON.stringify(payload, null, 2), 'utf8');
                    extGlobDiag('清单已落盘: ' + f + ' (' + payload.tools.length + ' 件, ' + inst.tag + ')');
                }
                catch (e) {
                    extGlobDiag('清单落盘失败(' + inst.tag + '): ' + ((e instanceof Error ? e.message : String(e)) || '').slice(0, 120));
                }
            }
            // ── 阶段 2：**先剪枝**（此时索引已完整）──────────────────────────
            //   ★ 2026-10-28（主人抓到抖动："新增 7 个 → 下个 step 又移除 7 个"）：
            //   以前是「循环里边扫描边注册」⇒ 注册发生时 deny 名单还不完整 ⇒ 模型先看到一步、下一步才被剪掉。
            //   现在顺序固定为 **扫描 → 剪枝 → 注册**：注册落地时 deny 已经就位，模型永远看不到那一步。
            extSeenForEach((c, tg) => applyExtToolVisibility(c, tg));
            // ── 阶段 3：**不再全局注册**（2026-10-31 实测定论）──────────────
            //   实测对照：注册到 apply(ctx) 后 QQ 会话调不到（unknown tool），
            //   而 gain_qq_tools.enable 用 agent.ctx 注册**立刻可用**。
            //   ⇒ 注册一律走 per-agent（见 applyExtToolVisibility），这里只保留索引。
            void rootCtx;
            void toolsObj;
            extGlobDiag('index=' + extToolIndex.size + ' 可领取');
        }
        catch (e) {
            extGlobDiag('EXCEPTION ' + ((e instanceof Error ? e.message : String(e)) || '').slice(0, 200));
            extDiag('[extglob] 异常: ' + ((e instanceof Error ? e.message : String(e)) || '').slice(0, 160));
        }
    })();
}
/**
 * ⚠️ 2026-11-26：**已废弃**（全仓无调用点）。理由同 syncContextTools ——
 * 它内部 `for (const t of [...ctxToolsRef(), ...qunAdminRef()])` 是无条件注册，
 * 复活前必须先接 toolVisible。
 */
export function ensureContextToolsGlobal(globalCtx) {
    // 2026-10-21 修（trace 实证）：restrict 报 "names unknown global tools" => 我们注册的层不是「全局层」。
    //   cordis 的 ctx.root 才是根作用域；拿不到就退回传入值（行为不变）。
    const rootOfGlobal = rootOf(globalCtx); // issue #64
    if (rootOfGlobal !== globalCtx)
        traceToolReg('[ctxtool-reg] 用 root ctx 注册（不同于传入的 ctx）');
    try {
        if (!globalCtx || typeof globalCtx !== 'object')
            return;
        // ⚠️ 2026-10-09 修（实测抓到）：apply 的注入列表是 `["settings","webServer"]`，**没有 `tools`** ⇒
        //   直接读 `ctx.tools` 会被宿主拒（`cannot get property "tools" without inject`），异常被 catch 吞掉，
        //   表现就是"全局注册压根没发生"（trace 里只有别的报错、没有"全局注册 N 件"）。
        //   正解：**用 cordis 的运行时取服务 `ctx.get('tools')`**（不需要 inject 声明）——
        //   本插件别处也是这个姿势（见 ext-capabilities 给扩展工具的 kernel 文档：`ctx.get('tools')`）。
        const ctxObj = rootOfGlobal;
        let toolsObj;
        try {
            toolsObj = ctxObj.tools;
        }
        catch { /* 未声明 inject 时会抛 —— 忽略，下面改走 get */ }
        if (!toolsObj || typeof toolsObj.register !== 'function') {
            try {
                toolsObj = ctxObj.get?.('tools');
            }
            catch { /* ignore */ }
        }
        const reg = toolsObj?.register;
        if (!toolsObj || typeof reg !== 'function') {
            traceToolReg('[ctxtool-reg] 全局注册跳过: 拿不到 tools 服务（ctx.tools 被拒 且 ctx.get("tools") 为空）');
            return;
        }
        const g = globalThis;
        if (Array.isArray(g.__qqbotCtxToolsGlobal) && g.__qqbotCtxToolsGlobal.length > 0)
            return;
        const ds = [];
        for (const t of [...ctxToolsRef(), ...qunAdminRef()]) {
            try {
                const d = reg.call(toolsObj, t);
                if (typeof d === 'function')
                    ds.push(d);
            }
            catch { /* 单个失败不影响其它 */ }
        }
        g.__qqbotCtxToolsGlobal = ds;
        traceToolReg(`[ctxtool-reg] 全局注册 ${ds.length} 件（永不注销；可见性改由 per-scope restrict 控制）`);
    }
    catch (e) {
        traceToolReg('[ctxtool-reg] 全局注册异常: ' + String(e?.message ?? e).slice(0, 160));
    }
}
/** 每个 agent 作用域当前的可见性状态（幂等用：状态没变就不动） */
const ctxRestrictState = new WeakMap();
/** 释放 restriction 的唯一正确姿势（2026-10-21，抄 dsh-computer-use/internal/schema-visibility.mjs）：
 *  cordis 的 `ctx.effect(fn)` 返回的是**函数**（`Disposable<T> = () => T`），
 *  对函数调 `.dispose?.()` 会**静默变成空操作** —— 限制挂上去、再也没摘下来。
 *  所以函数优先，`.dispose()` 只作兼容。
 */
function liftRestriction(disposable) {
    if (typeof disposable === 'function') {
        try {
            disposable();
        }
        catch { /* ignore */ }
        return;
    }
    const d = disposable;
    if (d && typeof d.dispose === 'function') {
        try {
            d.dispose();
        }
        catch { /* ignore */ }
    }
}
/**
 * 从 agent 现算「当前模型服务商」—— 给扩展工具的 `env.provider` 用。
 *
 * 2026-11-14 加：`enabled(env)` 的 env 里本来就有 provider，但 `run(args, env)` 的 env
 *   一直缺（只有 cwd/manager/sender/...）⇒ 同一个扩展在"可见性判定"和"执行"两处
 *   拿到相反答案（有 Key 却判没 Key）。现在两处同源同口径。
 *
 * 顺序：`agent.session.requestContext()`（运行时真实路由）→ `agent.model.current()` → `''`。
 * 拿不到就返回空串，由扩展自己决定要不要保守处理。
 */
function providerFromAgent(agent) {
    if (!agent || typeof agent !== 'object')
        return '';
    try {
        const rc = agent
            .session?.requestContext?.();
        if (rc?.provider)
            return String(rc.provider);
    }
    catch { /* ignore */ }
    try {
        const sel = agent.model?.current?.();
        if (sel?.provider)
            return String(sel.provider);
    }
    catch { /* ignore */ }
    return '';
}
/** 取某作用域的 tools 服务：`ctx.tools` 在未声明 inject 时会抛，退化到 cordis 运行时 `ctx.get('tools')`。 */
function toolsOfScope(agentCtx) {
    const c = agentCtx;
    try {
        const t = c?.tools;
        if (t && typeof t === 'object')
            return t;
    }
    catch { /* 未 inject 时读 ctx.tools 会抛 */ }
    try {
        const t = c?.get?.('tools');
        if (t && typeof t === 'object')
            return t;
    }
    catch { /* ignore */ }
    return undefined;
}
/**
 * 按会话**实时剪枝**三个上下文工具的可见性（2026-10-09 起；2026-10-21 按 `dsh-computer-use` 的实测修）。
 *
 * 语义：**开了「无上下文模式 + 智能判断」**的会话 → 看得见那三个工具；
 * 否则该会话**连工具名都看不到**（模型清单里没有 = 零 token），而**注册表纹丝不动**。
 * 面板一改开关 → 下一次 pre-step（下一回合 / 下一 step）即生效。
 *
 * 2026-10-21 修两处（对齐 `dsh-plugins/dsh-computer-use/internal/schema-visibility.mjs`）：
 *   ① `ctx.tools` 在未 inject 时会抛 ⇒ 必须退化到 `ctx.get('tools')`，否则"剪枝"整段被 catch 吞掉；
 *   ② `restrict()` 的返回值是**函数**，释放必须走 {@link liftRestriction}。
 * 幂等：同一作用域状态没变化就直接 return，不重复设/撤 restriction（避免无谓变更通知与抖动）。
 */
/**
 * 扩展工具启停：用 per-scope restrict 剪枝（2026-10-24）
 *
 * 为什么不能只靠"扫描时跳过"：
 *   hotReloadChannelTools 的实现是 **重新 apply**（只注册新工具），
 *   而工具注册表按名字覆盖 —— **停用的工具因为这次没注册，就留在原地不动**。
 *   所以"关掉开关"对 AI 侧无效，必须显式让它不可见。
 *
 * DSH 自己的做法就是这个（见 session-manager 里 ensureContextToolsGlobal 那段注释）：
 *   工具全局注册一次、永不注销，再用 ctx.tools.restrict({ deny }) 按会话剪枝。
 *   我们照抄：停用的扩展工具名进 deny 列表。
 *
 * 幂等：restrict 返回 dispose；每次 apply 先撤销上一次的，再按当前 disabled 重挂。
 */
// ══════════════════════════════════════════════════════════════════════════
// 2026-10-28（主人定，对应 issue #26）：上下文/群管理工具改为**按 QQ 会话注册**
// ══════════════════════════════════════════════════════════════════════════
// 旧做法（2026-10-09 起）：「插件根作用域全局注册一次 + pre-step 逐会话 restrict deny」。
//   · 当初改成全局，是为了避开"每步先注销再重注册 → 工具表反复变动 → 宿主每步发
//     「工具已更新·移除/新增」"的抖动（那批通知还进上下文，纯烧 token）。
//   · 代价是：① 第一次 pre-step 之前，无关工作区的会话也能看到这四个名字；
//             ② `restrict` 只过滤**继承来的**工具，全局层本身就是泄漏源，剪枝只是事后补救。
//
// 现在照 `mountChannelTools` 的路子（**per-agent register**），配一个幂等状态机：
//   · 状态没变 → 一根手指都不动（不产生任何变更通知，同样不抖）；
//   · 状态变了 → 先撤旧的、再按新状态注册（面板一改开关，下一 step 生效）。
// 非 QQ 会话根本不经过这里 ⇒ 天生看不到，零窗口期、零 token。
const ctxScopeState = new WeakMap();
/**
 * 按会话同步「上下文压缩三件套 + QQ 群管理」的**注册状态**（幂等）。
 *
 * @param agentCtx 该 QQ 会话的 agent 作用域（`record.agentCtx` 或 `agent.ctx`）
 * @param opts.ctxTools   要不要 context_memo / context_compact / context_drop（跟「无上下文·智能判断」开关）
 * @param opts.groupAdmin 要不要 qq_group_admin（跟 groupAdmin.enabled）
 * @param opts.dataRoot   会话坐标（工具执行时反查数据根用）
 * @param opts.sessionKey 会话坐标（备忘类工具要求非空）
 *
 * 失败策略：拿不到 `tools.register` 或注册抛错时**不记状态**（写 `__retry`），下一次 pre-step 重试；
 * 绝不影响会话主流程。
 */
export function syncChannelScopedTools(agentCtx, opts) {
    try {
        if (!agentCtx || typeof agentCtx !== 'object')
            return;
        const key = agentCtx;
        // 会话坐标每次都刷新（工具执行时靠它定位数据根/会话）
        if (opts.dataRoot) {
            ctxEnvMap.set(key, { dataRoot: String(opts.dataRoot), sessionKey: String(opts.sessionKey ?? '') });
        }
        // ★ 2026-11-26（审核 R2 同类坑）：sig 只有两位时，新增的判定维度改了它也不会变
        //   ⇒ `if (st.sig === sig) return` 直接跳过 ⇒ 静默不生效。把可见性也并进来。
        // ★ 复审 A 的防御：**不影响 want 的维度不要进 sig**。
        //   groupAdmin 关着时 want 本来就不含 qq_group_admin，此时若 qunVisible 仍随配置变化，
        //   任何一处漏传 config 的调用点都会算出不同 sig → 每 step 抖动。
        const qunVisible = opts.groupAdmin && !toolVisible('qq_group_admin', 'group', opts.config) ? '0' : '1';
        const sig = `${opts.ctxTools ? '1' : '0'}${opts.groupAdmin ? '1' : '0'}${qunVisible}`;
        const st = ctxScopeState.get(key);
        if (st && st.sig === sig)
            return; // 状态一致 → 不动（这是"不抖"的关键）
        const toolsObj = toolsOfScope(agentCtx);
        const reg = toolsObj?.register;
        if (!toolsObj || typeof reg !== 'function') {
            traceToolReg('[scoped-tool] 拿不到 tools.register，跳过（下次再试）');
            return;
        }
        // 先撤旧的（换开关后不能叠加）
        if (st)
            for (const d of st.disposers) {
                try {
                    d();
                }
                catch { /* ignore */ }
            }
        // ★ 2026-11-26（issue #94 / 审核 P1-2）：qq_group_admin 是**最像群治理**的工具
        //   （描述很长，每轮都占 context），以前只受 groupAdmin.enabled 管，
        //   用户把 visibility.tools.classes.group 关掉它还在。现在两者都要过。
        const want = [
            ...(opts.ctxTools ? ctxToolsRef() : []),
            ...(opts.groupAdmin && qunVisible === '1' ? qunAdminRef() : []),
        ];
        const disposers = [];
        for (const t of want) {
            try {
                const d = reg.call(toolsObj, t);
                if (typeof d === 'function')
                    disposers.push(d);
            }
            catch { /* 单个工具失败不影响其它 */ }
        }
        // 全成功才认这个 sig；否则标 __retry，下一 step 重来
        const okAll = disposers.length === want.length;
        ctxScopeState.set(key, { sig: okAll ? sig : `__retry-${sig}`, disposers });
        traceToolReg(`[scoped-tool] 按会话注册 ctx=${opts.ctxTools ? 1 : 0} groupAdmin=${opts.groupAdmin ? 1 : 0} qunVisible=${qunVisible}`
            + ` want=${want.length} ok=${disposers.length}`
            + ` dataRoot=${String(opts.dataRoot ?? '')} sk=${String(opts.sessionKey ?? '')}`);
    }
    catch (e) {
        traceToolReg('[scoped-tool] 异常: ' + String(e?.message ?? e).slice(0, 160));
    }
}
// ★ Batch 2.8②：每个 agentCtx 各自持有自己的剪枝 disposer。
//   原来是模块级单槽 `__extRestrictDispose` —— 多会话共用一个变量，
//   会话 B 一调用就把会话 A 的 dispose 掉，A 的「已停用扩展剪枝」随即失效，
//   而 A 自己毫不知情（下次再调才会重建）。改 WeakMap：ctx 被回收时条目自动消失。
const extRestrictDispose = new WeakMap();
/**
 * ⚠️⚠️ 2026-12-08 审查结论（Batch 2.8②）：**本函数目前没有任何调用点**。
 *   `git log -S` 追到引入它的 04ae54a（1.10.27 插件市场）→ 到 HEAD 为止，每个版本都只有
 *   这一处 `export function` 定义，**从来没有被调过**。所谓"停用扩展的剪枝不生效"，
 *   真根因是**压根没接上**，不是下面那个 `require`（`require` 只是"接了也会炸"的第二层）。
 *   下面这些修法（静态 import / WeakMap 分桶）都是**为将来接线准备好的正确形态**，
 *   ≠ "剪枝已生效"。要真正接上还差一步：`ExtensionToolDef` 不带源文件绝对路径
 *   （extension-store.ts 里 `abs` 只是局部变量，没进 def），得先把它暴露出来，
 *   才能在注册工具处构造 `"toolName\u0000absPath"` 数组。
 */
export function applyExtDisabledRestrict(agentCtx, dataRoot, extToolNames) {
    try {
        const ctxObj = agentCtx && typeof agentCtx === 'object' ? agentCtx : null;
        // 只撤掉**这个 ctx** 上一次的剪枝（换开关后不叠加；先删表再隔离执行 prev，防止旧 disposer 抛错阻断新 deny）
        if (ctxObj) {
            const prev = extRestrictDispose.get(ctxObj);
            if (prev) {
                extRestrictDispose.delete(ctxObj);
                try {
                    prev();
                }
                catch { /* ignore */ }
            }
        }
        if (!agentCtx || !dataRoot || extToolNames.length === 0)
            return;
        const toolsObj = toolsOfScope(agentCtx);
        const restrict = toolsObj?.restrict;
        if (typeof restrict !== 'function')
            return;
        // 读「已停用」集合，与每个扩展工具的真实路径比对，得出要 deny 的名字
        // ★ Batch 2.8②：原来这里是 `require('../features/ext-packs.js')` ——
        //   ① ESM 模块里没有 require ⇒ 必抛 ReferenceError；
        //   ② 路径还多了一层 `../`（从 src/channel-tools.ts 出发应指向 `./features/`）。
        //   两个错叠在一起，又被下面的 catch 吞掉 ⇒ disabled 恒为空 ⇒ **剪枝永远不生效**，
        //   停用扩展后工具照样挂着。改顶部静态 import。
        let disabled = new Set();
        try {
            disabled = readDisabledKeys(dataRoot);
        }
        catch { /* 拿不到就当全启用 */ }
        if (disabled.size === 0)
            return;
        // extToolNames 里我们放的是 "toolName\u0000absPath"
        const deny = [];
        const norm = (v) => String(v).split('\\').join('/').replace(/\/+$/, '');
        const root = norm(dataRoot);
        for (const entry of extToolNames) {
            const [name, abs] = entry.split('\u0000');
            if (!name || !abs)
                continue;
            const rel = norm(abs);
            const key = rel.indexOf(root + '/') === 0 ? rel.slice(root.length + 1) : rel;
            if (disabled.has(key))
                deny.push(name);
        }
        if (deny.length === 0)
            return;
        const d = restrict.call(toolsObj, { deny });
        let dispose;
        if (typeof d === 'function')
            dispose = d;
        else if (d && typeof d.dispose === 'function') {
            const dd = d;
            dispose = () => { dd.dispose(); };
        }
        if (dispose && ctxObj)
            extRestrictDispose.set(ctxObj, dispose);
    }
    catch { /* 剪枝失败不影响主流程：工具会多留一个，但不是致命错 */ }
}
export function restrictContextTools(agentCtx, shouldHave, env) {
    try {
        if (!agentCtx || typeof agentCtx !== 'object')
            return;
        const key = agentCtx;
        // 会话坐标每次都刷新（工具执行时靠它定位数据根/会话）
        if (env && env.dataRoot) {
            ctxEnvMap.set(key, { dataRoot: String(env.dataRoot), sessionKey: String(env.sessionKey ?? '') });
        }
        const st = ctxRestrictState.get(key);
        if (st && st.shouldHave === shouldHave)
            return; // ← 状态一致：不动（这是"不抖"的关键）
        if (st?.dispose)
            liftRestriction(st.dispose);
        let dispose;
        if (!shouldHave) {
            const toolsObj = toolsOfScope(agentCtx);
            const restrict = toolsObj?.restrict;
            if (typeof restrict !== 'function') {
                traceToolReg('[ctxtool-reg] 剪枝失败: 拿不到 tools.restrict（ctx.tools 与 ctx.get("tools") 都取不到）');
                ctxRestrictState.set(key, { shouldHave });
                return;
            }
            try {
                const d = restrict.call(toolsObj, { deny: [...CTX_TOOL_NAMES] });
                if (typeof d === 'function')
                    dispose = d;
                else if (d && typeof d.dispose === 'function') {
                    const dd = d;
                    dispose = () => { dd.dispose(); };
                }
                traceToolReg('[ctxtool-reg] 剪枝已挂 deny=' + CTX_TOOL_NAMES.join(',') + ' 返回形态=' + (typeof d));
            }
            catch (e) {
                traceToolReg('[ctxtool-reg] restrict 抛错: ' + String(e?.message ?? e).slice(0, 160));
            }
        }
        ctxRestrictState.set(key, dispose ? { shouldHave, dispose } : { shouldHave });
        traceToolReg(`[ctxtool-reg] ${shouldHave ? '放开(本会话继承全局三个工具)' : '剪枝(本会话看不到三个工具)'}`
            + ` dispose=${dispose ? '有' : '无'} dataRoot=${String(env?.dataRoot ?? '')} sk=${String(env?.sessionKey ?? '')}`);
    }
    catch (e) {
        traceToolReg('[ctxtool-reg] 剪枝异常: ' + String(e?.message ?? e).slice(0, 160));
    }
}
//# sourceMappingURL=channel-tools.js.map