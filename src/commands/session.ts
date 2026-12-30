/**
 * 会话相关命令：/bot-reset /bot-clear /bot-new
 */
import type { SlashCommand, SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';
import type { CommandDeps } from './types.js';
import type { ReplyTarget } from '../types.js';
import { getScopePeer } from '../shared/index.js';
import { stripMentions } from '../shared/mention-clean.js';
import { resolveCommandTarget } from '../features/botplay.js';
import { sendPresetCard } from '../features/preset-switcher.js';
import { ownerOnlyAuth } from './auth.js';
import { getCommandReceiptStore } from './command-receipts.js';
import { dataRootOf } from '../gateway/data-root.js';

/**
 * 取会话 scope/peer，带兜底。
 *
 * `getScopePeer` 直接读 `msg.kind`：当命令在**没有 message 上下文**的场景被调用
 * （web / dock / 兜底调用）时会抛 TypeError，用户看到的是内部异常而不是人话。
 * 这里先用 `caps.replyTarget` 兜底，两者都没有才抛明确错误。
 */
function scopePeerOf(cmdCtx: SlashCommandHandlerContext): { scope: 'c2c' | 'group'; peerId: string } {
  try {
    return getScopePeer(cmdCtx);
  } catch {
    const c = cmdCtx as unknown as { caps?: { replyTarget?: unknown }; replyTarget?: unknown };
    const t = (c?.caps?.replyTarget ?? c?.replyTarget ?? {}) as Record<string, unknown>;
    const rawScope = String(t.scope ?? '');
    const peerId = String(t.targetId ?? t.peerId ?? '');
    // 只接受 SDK 的两种合法 scope，避免把脏值传给 manager（它是 'c2c' | 'group' 联合类型）
    if ((rawScope === 'group' || rawScope === 'c2c') && peerId) return { scope: rawScope, peerId };
    throw new Error('命令上下文缺失（既没有 message，也没有 replyTarget）');
  }
}

/**
 * 解析「会话目标 + 回复目标」，保证两者出自同一份结果。
 *
 * `resolveCommandTarget` 只读 `cmdCtx.message`：命令在没有 message 上下文
 * （web / dock / 兜底调用）时返回 `targetId: ''`，于是：
 *   · 无参 `/preset` 直接判「无法定位当前会话」，预设卡片发不出去；
 *   · `/bot-new` `/new` 把空 target 当 replyTarget 传给 `startNewSession`。
 * 而同一场景下 `scopePeerOf` 是能从 `caps.replyTarget` 兜底拿到`scope`/`peerId` 的。
 *
 * 这里复用 `scopePeerOf` 的结果补全 target，让"会话定位"和"回复目标"永不分叉。
 * `message` 存在时的行为完全不变。
 */
function targetOf(cmdCtx: SlashCommandHandlerContext): { target: ReplyTarget; triggererId: string } {
  const r = resolveCommandTarget(cmdCtx as never);
  if (r.target.targetId) return r;
  try {
    const { scope, peerId } = scopePeerOf(cmdCtx);
    return { target: { ...r.target, scope, targetId: peerId }, triggererId: r.triggererId };
  } catch {
    return r;
  }
}

/** `/bot-new` fork 超时：宿主卡住时 startNewSession 可能长时间不返回 → QQ 侧永远等不到回复。 */
const FORK_TIMEOUT_MS = Math.max(1000, Number(process.env.QQBOT_FORK_TIMEOUT_MS) || 20_000);

/** 超时返回哨兵字符串 'timeout'（不抛）——让用户拿到人话而不是异常。 */
function forkWithTimeout<T>(promise: Promise<T>): Promise<T | 'timeout'> {
  return Promise.race([
    promise,
    new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), FORK_TIMEOUT_MS)),
  ]);
}

/** 提取命令触发消息的稳定事件 ID（无 eventId 的 Web/手工触发返回空串，跳过幂等缓存） */
function commandEventIdOf(cmdCtx: SlashCommandHandlerContext): string {
  const m = (cmdCtx as unknown as {
    message?: { messageId?: unknown; id?: unknown; eventId?: unknown; raw?: { id?: unknown; event_id?: unknown } };
  }).message;
  const cand = m?.messageId ?? m?.id ?? m?.eventId ?? m?.raw?.id ?? m?.raw?.event_id;
  const s = typeof cand === 'string' || typeof cand === 'number' ? String(cand).trim() : '';
  return s;
}

/** 构造持久化命令回执键（按 bot/scope/peer/cmd/eventId 隔离） */
function receiptKeyOf(
  config: CommandDeps['config'],
  cmdName: string,
  scope: string,
  peerId: string,
  cmdCtx: SlashCommandHandlerContext,
): string | undefined {
  const eventId = commandEventIdOf(cmdCtx);
  if (!eventId) return undefined;
  const botTag = String(config.appId || config.settingsNs || 'default').trim() || 'default';
  return `${botTag}|${scope}:${peerId}|${cmdName}|${eventId}`;
}

/** 标记本次命令命中崩溃遗留的未到期 pending 回执，通知官方管线不要锁死事件去重 */
function markCommandPending(cmdCtx: SlashCommandHandlerContext, pending: boolean | undefined): void {
  if (!pending) return;
  const obj = cmdCtx as unknown as { state?: Record<string, unknown> };
  if (!obj.state || typeof obj.state !== 'object') obj.state = {};
  obj.state.qqCommandPending = true;
}

const RESET_DISPOSE_WAIT_MS = 5_000;

/** /bot-reset /bot-clear — 重置当前会话 */
export function resetCommand({ manager, config }: CommandDeps): SlashCommand {
  return {
    name: ['bot-reset', 'bot-clear'],
    description: '重置当前会话（清除上下文）',
    handler: async (cmdCtx) => {
      const { scope, peerId } = scopePeerOf(cmdCtx);
      const key = receiptKeyOf(config, 'bot-reset', scope, peerId, cmdCtx);
      const store = getCommandReceiptStore(dataRootOf(config));
      const { reply, pending } = await store.run(key, async () => {
        // 状态清除与 sessionId 轮换在 manager.remove 头部同步完成；对异步 handle.dispose 设置上限，防宿主清理挂死导致命令无回执
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          manager.remove(scope, peerId).catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, RESET_DISPOSE_WAIT_MS);
            timer.unref?.();
          }),
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        });
        return '会话已重置 ✓';
      });
      markCommandPending(cmdCtx, pending);
      return reply;
    },
  };
}

/** /bot-new — 开启新会话(真 fork: 旧会话存档可回看, 本会话开新档; 2026-09-08 修假实现)
 *  2026-09-11 补: 会话损坏(历史加载失败)导致无活跃记录时, 不再回「无需开新」,
 *  而是轮换 sessionId 直接另起新档 —— 主人可在 QQ 上弃掉炸掉的档重开。 */
export function newCommand({ manager, config }: CommandDeps): SlashCommand {
  return {
    name: 'bot-new',
    description: '开启新会话(保留旧会话存档, 可回看; 旧档损坏时直接另起新档)',
    handler: async (cmdCtx) => {
      const { scope, peerId } = scopePeerOf(cmdCtx);
      const { target, triggererId } = targetOf(cmdCtx);
      const key = receiptKeyOf(config, 'bot-new', scope, peerId, cmdCtx);
      const store = getCommandReceiptStore(dataRootOf(config));
      const { reply, pending } = await store.run(
        key,
        async () => {
          const r = await forkWithTimeout(manager.startNewSession(scope, peerId, false, undefined, { replyTarget: target, senderId: triggererId }));
          if (r === 'timeout') return '开新会话等待超时（宿主可能卡住；若后台稍后完成仍可能生效，请稍候发 /status 确认或直接重试）';
          if (r === 'superseded') return '⚠️ 本次开新会话已被更新的切换操作取代，未生效（请以最新会话为准）';
          if (r === 'forked') {
            const usedPreset = manager.getEffectivePreset(scope, peerId);
            return `已开启新会话 ✓(旧会话已存档${usedPreset ? `，当前人格: ${usedPreset}` : ''})`;
          }
          if (r === 'rotated') {
            const usedPreset = manager.getEffectivePreset(scope, peerId);
            return `已开启新会话 ✓(原会话档无法加载或不存在, 已直接另起新档${usedPreset ? `，当前人格: ${usedPreset}` : ''}; 坏档文件保留在磁盘)`;
          }
          return '开新会话失败: ' + (manager.lastCreateError || '请稍后再试(可先聊一句再试 /bot-new)');
        },
        // 仅提交明确成功的新建回执；超时/失败/被取代不落盘 done，允许用户立刻重试
        { shouldCommit: (text) => text.startsWith('已开启新会话') },
      );
      markCommandPending(cmdCtx, pending);
      return reply;
    },
  };
}

/** /new <preset> — 按会话切换 agent preset(2026-09-08, 学 DLive 社区版; fork 开新档用指定人格) */
export function newPresetCommand({ manager, config, logger }: CommandDeps): SlashCommand {
  return {
    name: 'new',
    description: '以指定人格开新会话: /new <preset>(如 /new code); 不带参=/bot-new; /presets 查看可选人格',
    usage: '/new [preset]',
    handler: async (cmdCtx) => {
      const { scope, peerId } = scopePeerOf(cmdCtx);
      const { target, triggererId } = targetOf(cmdCtx);
      // ★ 2026-10-31（群友截图）：`/preset whale-girl @鲸鱼娘` 这种写法，参数里会残留
      //   `<@openid>` ⇒ 与人设 id 精确匹配失败（报“找不到人格「whale-girl @鲸鱼娘（万能ai）」”）。
      //   命令参数一律先剥掉 @ 标记再匹配。
      const args = stripMentions(String((cmdCtx.command?.raw ?? '').trim()));
      const store = getCommandReceiptStore(dataRootOf(config));
      const key = receiptKeyOf(config, args ? `new:${args}` : 'new', scope, peerId, cmdCtx);
      if (!args) {
        // ★ 2026-12-06（fork 移植 S1）：这里原来是**裸 await** —— 宿主 create/resume 卡住时
        //   `/new` 永不返回、QQ 侧零回执。同文件的 `/bot-new` 早就用了 forkWithTimeout，
        //   这里补上同一套。
        const { reply, pending } = await store.run(
          key,
          async () => {
            const r = await forkWithTimeout(manager.startNewSession(scope, peerId, false, undefined, { replyTarget: target, senderId: triggererId }));
            if (r === 'timeout') return '开新会话等待超时（宿主可能卡住；若后台稍后完成仍可能生效，请稍候发 /status 确认或直接重试）';
            if (r === 'superseded') return '⚠️ 本次开新会话已被更新的切换操作取代，未生效（请以最新会话为准）';
            if (r === 'forked') {
              const usedPreset = manager.getEffectivePreset(scope, peerId);
              return `已开启新会话 ✓(${usedPreset ? `当前人格: ${usedPreset}` : '使用当前默认人格'})`;
            }
            if (r === 'rotated') {
              const usedPreset = manager.getEffectivePreset(scope, peerId);
              return `已开启新会话 ✓(原会话档无法加载或不存在, 已直接另起新档${usedPreset ? `，当前人格: ${usedPreset}` : ''})`;
            }
            return '开新会话失败: ' + (manager.lastCreateError || '请稍后再试');
          },
          { shouldCommit: (text) => text.startsWith('已开启新会话') },
        );
        markCommandPending(cmdCtx, pending);
        return reply;
      }
      // ★ 2026-10-30（主人定）：/new **不带参**=开新会话，群友用没问题；
      //   **带参**=指定人设开新档 ⇒ 属于管理动作，只认主人白名单。
      {
        const verdict = ownerOnlyAuth(config, logger)(cmdCtx as never);
        if (verdict !== true) {
          return typeof verdict === 'string' ? verdict : '⚠️ 指定人设开新会话只有主人能用。';
        }
      }

      // 精确匹配 preset id(先验存在, 避免未知 id 建错会话)
      const list = await manager.listPresets();
      const hit = list.find((p) => p.id === args && !p.broken);
      if (!hit) {
        const lines = [`找不到人格「${args}」— 可用:`];
        for (const p of list) {
          lines.push(`- ${p.id}${p.name ? `(${p.name})` : ''}${p.broken ? ' [损坏]' : ''}`);
        }
        return lines.join('\n');
      }
      // ★ 2026-12-06（fork 移植 S1）：同样补超时 —— 与上面无参分支一个理由。
      const { reply, pending } = await store.run(
        key,
        async () => {
          const r = await forkWithTimeout(manager.startNewSession(scope, peerId, false, hit.id, { replyTarget: target, senderId: triggererId }));
          if (r === 'timeout') return `开新会话等待超时（宿主可能卡住；若后台稍后完成仍可能切换为「${hit.id}」，请稍候发 /status 确认或直接重试）`;
          if (r === 'superseded') return `⚠️ 本次切换人格「${hit.id}」已被更新的操作取代，未生效（请以最新会话为准）`;
          if (r === 'forked') return `✅ 已用人格「${hit.id}」开启新会话(旧会话存档可回看)`;
          if (r === 'rotated') return `✅ 已用人格「${hit.id}」另起新档(原会话档无法加载或不存在)`;
          return '开新会话失败: ' + (manager.lastCreateError || '请稍后再试(可先聊一句再试 /new)');
        },
        { shouldCommit: (text) => text.startsWith('✅ 已用人格') },
      );
      markCommandPending(cmdCtx, pending);
      return reply;
    },
  };
}

/** /preset <id> — 切换/记录当前会话的人格(preset)（空会话即时热切；已开始会话记录到本会话偏好，下次开新会话生效） */
export function presetSwitchCommand({ manager, config }: CommandDeps): SlashCommand {
  return {
    name: 'preset',
    description: '切换/记录当前会话人格: /preset <id>（空会话热切，已开始会话下次 /new 生效）；/presets 查看可选',
    usage: '/preset <id>',
    handler: async (cmdCtx) => {
      const { scope, peerId } = scopePeerOf(cmdCtx);
      // ★ 2026-10-31（群友截图）：`/preset whale-girl @鲸鱼娘` 这种写法，参数里会残留
      //   `<@openid>` ⇒ 与人设 id 精确匹配失败（报“找不到人格「whale-girl @鲸鱼娘（万能ai）」”）。
      //   命令参数一律先剥掉 @ 标记再匹配。
      const args = stripMentions(String((cmdCtx.command?.raw ?? '').trim()));
      if (!args) {
        // 无参 → 发人格切换按钮卡片(点按钮切换/记录; 仿 /botplay 目录卡翻页)
        const { target } = targetOf(cmdCtx);
        if (!target.targetId) return '无法定位当前会话, 请稍后再试~';
        const ns = (String(config.settingsNs ?? '').trim() || 'im-qqbot');
        return sendPresetCard(ns, target, scope, peerId, 0);
      }
      const list = await manager.listPresets();
      const hit = list.find((p) => p.id === args && !p.broken);
      if (!hit) {
        const lines = [`找不到人格「${args}」— 可用:`];
        for (const p of list) {
          lines.push(`- ${p.id}${p.name ? `(${p.name})` : ''}${p.broken ? ' [损坏]' : ''}`);
        }
        return lines.join('\n');
      }
      const label = hit.name ? `${hit.id}(${hit.name})` : hit.id;
      const r = await manager.switchPreset(scope, peerId, hit.id);
      if (r === 'ok') return `✅ 已热切换人格为「${label}」，对话历史保留，即时生效！`;
      if (r === 'deferred') {
        return `📌 当前会话已开始对话（宿主已锁定不可原地热切），已为本会话记录预设「${label}」，下次发 \`/new\` 或 \`/bot-new\` 开新会话时自动生效！`;
      }
      if (r === 'recorded') {
        return `✅ 已为本会话记录预设「${label}」，下次开会话（发消息或 \`/new\`）时自动生效！`;
      }
      if (r === 'no-session') return '当前没有活跃会话, 请先聊一句再切换';
      if (r === 'no-preset') return `人格「${hit.id}」不可用`;
      if (r === 'locked') {
        return `⚠️ 当前会话已开始对话，宿主已锁定人格不可原地热切；请发 \`/new ${hit.id}\` 以「${hit.name || hit.id}」开新会话！`;
      }
      if (r === 'stale') {
        return 'ℹ️ 切换期间当前会话已更替（如触发了 /new），已放弃旧会话人格写回，不影响新会话当前人格。';
      }
      return `⚠️ 切换失败（宿主预设切换接口不可用或失败），可发 \`/new ${hit.id}\` 开新档`;
    },
  };
}

/** /presets — 列出全部可用 agent preset(2026-09-08, 配合 /new 切人格) */
export function presetsCommand({ manager }: CommandDeps): SlashCommand {
  return {
    name: 'presets',
    description: '列出可用人格(preset), 配合 /preset <id> 切换或记录 / /new <id> 立即开新档',
    handler: async () => {
      const list = await manager.listPresets();
      if (list.length === 0) return '宿主暂未提供 agent preset(或未挂载 agentPresets 服务)';
      const lines = ['### 🧬 可用人格(preset)', '', '发 `/preset <id>` 切换或记录本会话预设（空会话即时热切；已开始会话下次 `/new` 生效）；`/new <id>` 立即以该人格开新会话:'];
      for (const p of list) {
        lines.push(`- **${p.id}**${p.name ? ` ${p.name}` : ''}${p.broken ? ' ⚠️损坏' : ''}`);
      }
      lines.push('', '提示: `/preset` 写入本会话偏好(与模型偏好一致); `/new` 不带参按本会话已记录人格开新档');
      return lines.join('\n');
    },
  };
}
