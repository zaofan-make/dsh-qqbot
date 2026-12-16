/**
 * scheduler.ts — 定时唤醒（M3, 2026-09-03 新增, v3 改造）
 *
 * 对应设计文档 M3「定时+互动召回」。
 *
 * 机制（v3，主人指正后重构）：
 *  - 配置按"目标分组"：config.schedule.targets[] = {id,name?,scope(group|c2c),
 *    targetId, tasks:[{id,time "HH:MM",enabled,prompt?}]} —— 号码只填一次, 下面挂多条时刻。
 *  - 每 30s 检查；当前本地时刻 HH:MM 命中某 target 下某条 enabled 任务且今天没触发 → 触发。
 *  - **触发 = 伪造一条"定时任务发来"的入站消息，直接喂 handleInbound**——
 *    与真实 QQ 消息走完全同一条链路：getOrCreate 用同 peerKey → 命中/resume 该聊天
 *    的**原 dsh 会话**（有群历史记忆/人格/工具上下文），mention 标记 (@you)；
 *    AI 的正常回复经既有 outbound 链路以 bot 身份主动推送到目标聊天。
 *    ✅ 不再另起游离对话、上下文连续、群/私聊都能看到。
 *  - 平台主动消息限制：群需开通"主动消息"权限(已开通, 有频控)；私聊需近 48h
 *    互动窗，窗外拒收 → bootstrap sendMarkdown 三级降级(markdown→text→wakeup)。
 *  - lastRun 落盘 {cwd}/schedule-state.json，触发瞬间乐观记账，每天至多一次；
 *    错过的时刻不补发(等明天)。lastError 留痕最近失败。
 *
 * ⚠️ 本地手改功能（fork 新增）：维护清单见工作区根《插件改动维护注意事项.md》。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataRootOf, stickerDirOf } from '../gateway/data-root.js';
import { handleInbound } from '../transport/inbound.js';
import { writeTextAtomic } from '../shared/debounced-json.js';
import { getChatDeliveryStatus } from './chat-ledger.js';
/** 轮询间隔: 30s(分钟级精度足够, 不会跳整分钟) */
const TICK_MS = 30_000;
/** 每日定时任务默认补发宽限窗口（分钟）：覆盖事件循环卡顿、短重启、笔记本休眠唤醒 */
export const DEFAULT_SCHEDULER_CATCH_UP_MIN = 30;
/**
 * 判断每日定时任务在 `now` 时刻是否到期（含宽限补发窗口，不跨午夜）。
 * - `catchUpMin = 0`：退化为严格同分钟匹配。
 * - `catchUpMin = 30`（默认）：只要今天已过设定时刻且距设定时刻 <= 30 分钟即视为到期。
 * - 跨午夜（例如 23:55 设定的任务在次日 00:05）：`elapsedMin < 0`，不补发昨天任务。
 */
export function isDailyTaskDue(taskTime, now, catchUpMin = DEFAULT_SCHEDULER_CATCH_UP_MIN) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(taskTime ?? '').trim());
    if (!m)
        return false;
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59)
        return false;
    const targetMin = hh * 60 + mm;
    const nowMin = now.getHours() * 60 + now.getMinutes();
    const elapsedMin = nowMin - targetMin;
    const windowMin = Number.isFinite(catchUpMin) ? Math.max(0, Math.floor(catchUpMin)) : DEFAULT_SCHEDULER_CATCH_UP_MIN;
    return elapsedMin >= 0 && elapsedMin <= windowMin;
}
/**
 * 查询定时任务目标是否已退群/删好友或关闭主动消息（源自 chat-ledger 生命周期事件）。
 */
export function shouldSkipScheduledTarget(dataDir, scope, targetId) {
    const status = getChatDeliveryStatus(dataDir, scope, targetId);
    if (status.leftAt !== undefined) {
        return {
            skip: true,
            reason: scope === 'group' ? '机器人已不在该群（GROUP_DEL_ROBOT），跳过主动定时推送' : '对方已删除好友（FRIEND_DEL），跳过主动定时推送',
        };
    }
    if (status.rejectAt !== undefined) {
        return {
            skip: true,
            reason: scope === 'group' ? '该群已关闭机器人主动消息（GROUP_MSG_REJECT），跳过定时推送' : '对方已关闭机器人主动消息（C2C_MSG_REJECT），跳过定时推送',
        };
    }
    return { skip: false };
}
function todayKey(d = new Date()) {
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}-${m}-${day}`;
}
/**
 * 启动定时调度器。返回 stop()：停止轮询并落盘。
 * config 为 live 对象引用(schedule.targets 现读, Web 设置热更新即时生效)。
 */
export function startScheduler(manager, config, logger) {
    const stateFile = join(dataRootOf(config), 'schedule-state.json');
    const state = { lastRun: {} };
    try {
        const raw = readFileSync(stateFile, 'utf8');
        const parsed = JSON.parse(raw);
        state.lastRun = parsed?.lastRun ?? {};
        state.lastError = parsed?.lastError;
    }
    catch {
        state.lastRun = {};
    }
    const inFlight = new Set();
    /** 本日已记录过的不可达跳过原因（taskId -> `${today}|${reason}`），防 30s 重复刷屏且不把 once/daily 永久标死 */
    const skipNoted = new Map();
    function persist() {
        try {
            writeTextAtomic(stateFile, JSON.stringify(state, null, 1));
        }
        catch (err) {
            logger.warn?.(`[scheduler] state 落盘失败: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    /** 触发 = 伪造一条"主人发来"的入站消息, 走与真实 QQ 消息完全相同的链路 */
    async function fireTask(target, task) {
        const scope = target.scope === 'c2c' ? 'c2c' : 'group';
        const key = `${scope}:${target.targetId}`;
        logger.info(`[scheduler] fire task=${task.id} (${target.name || target.id}) → ${key} @ ${task.time}`);
        try {
            // 伪造入站消息(与 SDK 消息同形; 无 messageId → 出站自动走主动推送)
            // - 本质仍是"伪造一条消息唤醒 AI 回合"(定时任务必须触发回合), 但内容自报家门:
            //   前缀带 [定时任务 + 系统日期时间], senderName 用中性名, 不打假 (@you) —— AI 干活照干,
            //   但不会把定时触发记成"主人真人发言/被真人点名"(防污染主人交互记忆)。
            // - group: peerId 取 groupOpenid(=target.targetId)
            // - c2c:   peerId 取 senderId —— 必须等于 target.targetId(该用户 openid), 才能命中原会话
            const now = new Date();
            const pad = (n) => String(n).padStart(2, '0');
            const ts = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
            const rawPrompt = task.prompt?.trim() || '在吗~ 出来说说话吧';
            const trigger = `[定时任务 ${ts}] ${rawPrompt}`;
            const fakeMsg = {
                kind: scope,
                senderId: scope === 'c2c' ? target.targetId : 'master',
                senderName: '定时任务',
                content: trigger,
                messageId: '',
                timestamp: now.toISOString(),
                groupOpenid: scope === 'group' ? target.targetId : undefined,
                msgType: 0,
                attachments: undefined,
            };
            await handleInbound(fakeMsg, manager, config, logger, 
            // ★ 2026-11-01（issue #37，作者 LLLCCKK 定位得很准）：
            //   以前这里传 `undefined` ⇒ 价值评分拿不到"强制入站"标记；而伪造消息又**故意不带 @**
            //   （避免污染"被点名"语义）⇒ `gate:'block'` 下"提醒大家该睡觉了"这类提醒句恒定低分
            //   （实测 0.11~0.14 < 0.5）→ 只 append 进上下文、群里一个字都不发，
            //   可 schedule-state.json 里 lastRun 已写 ⇒ 当天不再补发，用户只觉得"定时任务没生效"。
            //   定时任务是"主人自己排的闹钟"，值不值得回在配置那一刻就定了，不该再由价值评分二次裁决
            //   ⇒ 带上插件已有的强制入站标记（它**不伪造 @**，真实消息的评分与拦截不受影响）。
            {
                qqInboundForceWake: true,
                qqInboundForceWakeReason: 'scheduled-task',
            });
            logger.info(`[scheduler] injected inbound → handleInbound: task=${task.id} key=${key}`);
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            state.lastError = { taskId: task.id, at: new Date().toISOString(), message: msg };
            persist();
            logger.error(`[scheduler] fire failed: task=${task.id} ${msg}`);
        }
    }
    function tick() {
        let targets = [];
        try {
            targets = config.schedule?.targets ?? [];
        }
        catch { /* config 未就绪 */ }
        const tasksNow = [];
        for (const target of targets) {
            if (!target?.id || !target.targetId)
                continue;
            for (const task of target.tasks ?? []) {
                if (!task?.id || !task.enabled)
                    continue;
                tasksNow.push({ target, task });
            }
        }
        if (tasksNow.length === 0)
            return;
        const now = new Date();
        const today = todayKey(now);
        const nowMs = now.getTime();
        const catchUpMin = typeof config.schedulerCatchUpMin === 'number' && Number.isFinite(config.schedulerCatchUpMin)
            ? Math.max(0, Math.floor(config.schedulerCatchUpMin))
            : DEFAULT_SCHEDULER_CATCH_UP_MIN;
        const ledgerDataDir = stickerDirOf(config);
        for (const { target, task } of tasksNow) {
            // ★ 2026-11-01：支持「一次性」(kind='once')。
            //   · daily(默认/未填) —— 命中设定时刻及之后 catchUpMin 分钟宽限窗（默认 30 分钟，不跨午夜）+ 今天没跑过
            //   · once          —— dueAt 到点（≤现在）且没跑过 ⇒ 触发一次
            //   触发后统一记进 lastRun：once 记 `DONE`（永不重复），daily 记日期。
            //   ⚠️ 不删配置行：面板上留着能看见"这条跑过了"，用户自己决定要不要删。
            const isOnce = task.kind === 'once';
            if (isOnce) {
                if (!task.dueAt || nowMs < task.dueAt)
                    continue;
            }
            else {
                if (!isDailyTaskDue(task.time, now, catchUpMin))
                    continue;
            }
            if (state.lastRun[task.id] === today)
                continue; // 今天已触发
            if (isOnce && state.lastRun[task.id] === 'DONE')
                continue; // 一次性已用掉
            if (inFlight.has(task.id))
                continue; // 同分钟并发防重
            // 若目标已退群/删好友或关闭主动消息，跳过触发（避免浪费 LLM 回合与撞平台限频）；
            // 不写入 lastRun（避免 once 被永久消耗或当天恢复主动消息后无法补发），按天+原因去重记一次日志与 lastError。
            const scope = target.scope === 'c2c' ? 'c2c' : 'group';
            const skipCheck = shouldSkipScheduledTarget(ledgerDataDir, scope, target.targetId);
            if (skipCheck.skip) {
                const reason = skipCheck.reason ?? '目标不可达，跳过推送';
                const sig = `${today}|${reason}`;
                if (skipNoted.get(task.id) !== sig) {
                    skipNoted.set(task.id, sig);
                    state.lastError = { taskId: task.id, at: now.toISOString(), message: reason };
                    persist();
                    logger.info(`[scheduler] skip task=${task.id} → ${scope}:${target.targetId}: ${reason}`);
                }
                continue;
            }
            skipNoted.delete(task.id);
            inFlight.add(task.id);
            // 触发瞬间即记账(乐观) —— 宁可漏发也不重复打扰
            state.lastRun[task.id] = isOnce ? 'DONE' : today;
            persist();
            void fireTask(target, task).finally(() => inFlight.delete(task.id));
        }
    }
    const timer = setInterval(tick, TICK_MS);
    timer.unref?.();
    // 启动后先跑一次: 命中当前时刻或在 catchUpMin 宽限窗内且今天未触发的任务会立刻补发（不跨午夜）。
    tick();
    const targetCount = (config.schedule?.targets ?? []).length;
    logger.info(`[scheduler] started (${targetCount} targets, state=${stateFile})`);
    return () => {
        clearInterval(timer);
        persist();
        logger.info('[scheduler] stopped');
    };
}
//# sourceMappingURL=scheduler.js.map