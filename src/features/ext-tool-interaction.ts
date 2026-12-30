/**
 * ext-tool-interaction.ts — 扩展工具的「按钮回调」分发控制器（2026-10-08 新增）
 *
 * 由来
 *   扩展工具以前收不到自己卡片上的按钮点击（详见 `参考文档/组件需求`与
 *   `ext-tool-cards.ts` 头部注释）。本控制器补上这条链路：
 *
 *   `bot.on('interaction')`（`INTERACTION_CREATE`, `type=11`）
 *     └─ 解析 `button_data`
 *          ├─ 不是 `ext:` 前缀 → **立刻 return false**（零打扰，交回原有兜底）
 *          ├─ 是 `ext:` 但查注册表未命中/已过期 → return false（同样交回兜底）
 *          └─ 命中 → 按 `toolName` 加载扩展工具模块 → 调它的 `onInteraction(ctx, info)`
 *                    → 非空字符串作为回执发给点击者 → return true（已消费）
 *
 * 设计纪律
 *   · **只在"确实是我们的事"时才消费**：前缀不对/查不到卡/模块没导出钩子 → 一律 false，
 *     保证"无任何消费者时仍只 ack"这条既有行为不变；
 *   · 钩子抛错 = 该次未消费（记日志 + 给点击者一句失败回执），**绝不让异常冒到分发串**；
 *   · ctx 由调用方（bootstrap）注入工厂生成 —— 复用 `makeExtCaps`，
 *     保证"点按钮时拿到的能力"与"工具 `run()` 时拿到的能力"是同一套；
 *   · ack 统一由 bootstrap 的交互处理器做（本控制器不碰 `PUT /interactions/{id}`）。
 */
import type { Logger } from '../types.js';
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadExtensionTools, loadExtensionCommands } from './extension-store.js';
import { dshHomePath } from '../shared/utils.js';
import { lookupExtToolCard, parseExtToolButtonData } from './ext-tool-cards.js';

/**
 * ★ 派发链诊断（2026-10-13 主人要求）：把派发每一步写死到一个文件里。
 * 目的：主人点按钮后就能直接看出 —— 事件到没到、注册表命中没、找到工具/命令没、钩子调没调。
 * 只记录、绝不影响派发结果（任何异常都吞掉）。
 */
/**
 * 派发诊断日志落点（2026-10-24 修：原来硬编码 D:/newwenjianjia/... —— Linux/Android 上会
 * 在家目录里造一个名为 "D:" 的目录，issue #17 就是别人踩到这个来的）。
 * 优先用环境变量覆盖，否则落到 ~/.dsh 下。
 */
const DISPATCH_DIAG = process.env.QQBOT_DISPATCH_DIAG
  || dshHomePath('qqbot-dispatch-diag.log');
/** 诊断文件大小上限；超了就轮转成 .1（只留一份，避免无限涨） */
const DIAG_MAX_BYTES = 512 * 1024;
/** 每次 append 都 stat 太浪费：每 N 次检查一次 */
const DIAG_CHECK_EVERY = 50;
let diagWrites = 0;
function dlog(msg: string): void {
  try {
    mkdirSync(dirname(DISPATCH_DIAG), { recursive: true });
    // ★★ 2026-11-14 修（审查发现）：原来只 append **从不轮转** ——
    //   派发诊断默认常开（主人 2026-10-13 要求），长跑后文件无限涨；
    //   而且每次按钮点击都同步写一次。现在超过 512KB 就轮转成 .1（留一份够排查）。
    diagWrites += 1;
    if (diagWrites % DIAG_CHECK_EVERY === 1) {
      try { if (statSync(DISPATCH_DIAG).size > DIAG_MAX_BYTES) renameSync(DISPATCH_DIAG, DISPATCH_DIAG + '.1'); } catch { /* 文件还不存在 */ }
    }
    appendFileSync(DISPATCH_DIAG, new Date().toISOString() + ' ' + msg + '\n');
  } catch { /* ignore */ }
}

/** 点击者身份 */
export interface ExtToolActor {
  openid: string;
  name: string;
  isOwner: boolean;
}

export interface ExtToolInteractionDeps {
  /** 插件数据根（拓展工具目录 = `{dataRoot}/.qqbot-extensions/tools`，注册表也在数据根下） */
  dataRoot: string;
  logger: Logger;
  /**
   * 组 ctx：bootstrap 侧用 `makeExtCaps` 包一层，注入 selfName / 点击者身份 / 会话坐标。
   * 返回值会作为 `onInteraction(ctx, info)` 的第一个参数。
   */
  makeCtx: (args: {
    toolName: string;
    replyTarget: unknown;
    actor: ExtToolActor;
    scope: string;
    peerId: string;
    clickedBefore: boolean;
    cardId?: string;
    messageId?: string;
    extFilePath?: string;
  }) => Record<string, unknown>;
  /** 回执（发给点击者；发不出去不影响 ack 与消费判定） */
  sendReceipt: (replyTarget: unknown, text: string) => Promise<void>;
}

export interface ExtToolInteractionController {
  handleInteraction(event: unknown, replyTarget: unknown): Promise<boolean>;
}

/**
 * 「这张卡的这个按钮，有哪些人点过」—— 内存态，仅用于给模块一个 `clickedBefore` 提示。
 * ⚠️ 重启即丢；**权威判重请模块自己用 `ctx.store` 落盘**（别把这个当账本）。
 */
const clickedMemory = new Map<string, Set<string>>();

function noteClicked(cardId: string, buttonId: string, openid: string): boolean {
  const key = `${cardId}:${buttonId}`;
  let set = clickedMemory.get(key);
  const before = !!set && set.has(openid);
  if (!set) {
    set = new Set<string>();
    clickedMemory.set(key, set);
    if (clickedMemory.size > 512) {
      const oldest = clickedMemory.keys().next().value;
      if (oldest !== undefined) clickedMemory.delete(oldest);
    }
  } else {
    // 触碰提升 LRU
    clickedMemory.delete(key);
    clickedMemory.set(key, set);
  }
  set.add(openid);
  // 防御：单按钮最多记 5000 人（正常远达不到）
  if (set.size > 5000) clickedMemory.delete(key);
  return before;
}

export function createExtToolInteractionController(deps: ExtToolInteractionDeps): ExtToolInteractionController {
  const { dataRoot, logger, makeCtx, sendReceipt } = deps;

  return {
    async handleInteraction(event: unknown, replyTarget: unknown): Promise<boolean> {
      const e = event as {
        id?: string;
        message_id?: string;
        data?: { type?: number; resolved?: { button_data?: string } };
        group_member_openid?: string;
        user_openid?: string;
        group_openid?: string;
      };
      // ① 只看按钮回调
      if (e?.data?.type !== 11) return false;
      const parsed = parseExtToolButtonData(e.data?.resolved?.button_data);
      if (!parsed) return false; // 不是我们的前缀：零打扰

      const { toolName, cardId, buttonId } = parsed;
      // ② 查注册表（谁发的、按钮属于谁、过期没）
      const hit = lookupExtToolCard(dataRoot, { toolName, cardId, buttonId });
      if (!hit) {
        // 未登记/已过期/按钮不属于该卡 → 不消费（交回原有兜底；最后仍只 ack）
        dlog(`[miss] 注册表未命中 tool=${toolName} card=${cardId} btn=${buttonId}`);
        logger.debug?.(`[ext-tool-btn] 未命中注册表 tool=${toolName} card=${cardId} btn=${buttonId}`);
        return false;
      }
      dlog(`[hit] 注册表命中 tool=${toolName} card=${cardId} btn=${buttonId}`);

      // ③ 找模块 + 它的 onInteraction
      //    ★ 2026-10-13：工具里没有这个钩子 → 再找**同名的「扩展命令」**（命令现在也能收按钮回调）。
      //    于是「一条斜杠命令独立完成 启动→翻页→收尾」不必再额外搭一个 tools/ 模块。
      let mod: Awaited<ReturnType<typeof loadExtensionTools>>[number] | undefined;
      let handler: ((ctx: never, info: never) => unknown) | undefined;
      let extFilePath: string | undefined;
      try {
        const defs = await loadExtensionTools(dataRoot, logger);
        mod = defs.find((d) => d.name === toolName);
        handler = mod?.onInteraction;
        if (typeof handler === 'function') extFilePath = mod?.absPath;
        dlog(`[tool] 工具数=${defs.length} 找到=${!!mod} 有钩子=${typeof mod?.onInteraction === 'function'}`);
        if (typeof handler !== 'function') {
          const cmds = await loadExtensionCommands(dataRoot, logger);
          const hitCmd = cmds.find((x) => (Array.isArray(x.name) ? x.name : [x.name]).map(String).includes(toolName));
          handler = (hitCmd as { onInteraction?: typeof handler } | undefined)?.onInteraction;
          if (typeof handler === 'function') {
            extFilePath = (hitCmd as { __absPath?: string } | undefined)?.__absPath;
          }
          dlog(`[cmd] 命令数=${cmds.length} 命中=${!!hitCmd} 有钩子=${typeof handler === 'function'} 名字=${cmds.map((c) => (Array.isArray(c.name) ? c.name.join('/') : String(c.name))).join(',')}`);
        }
      } catch (err) {
        dlog(`[error] 加载扩展工具/命令失败: ${err instanceof Error ? err.stack : String(err)}`);
        logger.warn(`[ext-tool-btn] 加载扩展工具/命令失败: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (typeof handler !== 'function') {
        dlog(`[nohandler] 「${toolName}」没有可用钩子 → 不消费`);
        logger.warn(`[ext-tool-btn] 「${toolName}」既不是导出 onInteraction 的工具、也不是这种扩展命令 → 不消费`);
        return false;
      }
      dlog(`[call] 即将调用 onInteraction tool=${toolName} btn=${buttonId}`);

      // ④ 点击者身份：群聊看 group_member_openid，单聊看 user_openid
      const openid = String(e.group_member_openid ?? e.user_openid ?? '');
      const scope = e.group_member_openid ? 'group' : 'c2c';
      // 2026-11-14 记：曾想改成 e.group_openid 优先（防"卡片转发后在别的群点击写回原群"），
      //   但主人实测：**按钮卡片转发后会直接变成纯文本，按钮消失** ⇒ 点击事件根本不会发生，
      //   两个值永远相同。故保持原样，不为不存在的情况增加分支。
      const peerId = scope === 'group' ? String(hit.targetId || e.group_openid || '') : openid;
      const clickedBefore = noteClicked(cardId, buttonId, openid);
      const rtMsgId = (replyTarget && typeof replyTarget === 'object')
        ? String((replyTarget as { msgId?: unknown }).msgId ?? '').trim()
        : '';
      const messageId = String(e.message_id ?? rtMsgId ?? '').trim() || undefined;

      // ⑤ 组 ctx 并调用（抛错=未消费，但给点击者一句回执，别让人干等）
      let ctx: Record<string, unknown>;
      try {
        ctx = makeCtx({
          toolName,
          replyTarget,
          actor: { openid, name: '', isOwner: false }, // name/isOwner 由 makeCtx 内部按 owners 补齐
          scope,
          peerId,
          clickedBefore,
          cardId,
          ...(messageId ? { messageId } : {}),
          ...(extFilePath ? { extFilePath } : {}),
        });
      } catch (err) {
        logger.warn(`[ext-tool-btn] 组 ctx 失败: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }

      const info = {
        cardId,
        buttonId,
        buttonLabel: String((e as { data?: { resolved?: { button_label?: string } } }).data?.resolved?.button_label ?? ''),
        clickedBefore,
        ...(messageId ? { messageId } : {}),
        event,
      };
      try {
        const call = handler as unknown as (c: Record<string, unknown>, i: Record<string, unknown>) => unknown;
        const out = await call(ctx, info);
        const text = typeof out === 'string' ? out.trim() : '';
        if (text) await sendReceipt(replyTarget, text);
        logger.info(`[ext-tool-btn] 已派发 tool=${toolName} card=${cardId} btn=${buttonId} openid=${openid.slice(0, 8)}…`);
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn(`[ext-tool-btn] onInteraction 异常 tool=${toolName}: ${msg}`);
        // 钩子挂了：给点击者一句实话（这条不算消费成功，但既然点了我们的卡，就该有反馈）
        try { await sendReceipt(replyTarget, `⚠️ 处理失败：${msg.slice(0, 120)}`); } catch { /* ignore */ }
        return false;
      }
    },
  };
}
