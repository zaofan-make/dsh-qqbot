/**
 * switch-watch.mjs — 示例入站中间件：消费 QQ 私聊底部菜单「开关（type: 'switch'）」状态
 *
 * 放在 `{数据根}/.qqbot-extensions/inbound/switch-watch.mjs`
 * （插件启动时自动铺设，只补不覆盖；改完发 `/tools-reload` 立即热重载）。
 *
 * ── 它配套两个自动铺设的私聊底部菜单开关 ────────────────────────────────────
 * 机器人首次连接成功（Bot ready）时，若私聊菜单未满且从未配置过，插件会自动添加两个默认开关：
 *   1. **不唤醒AI**（`switch_id: 'no_wake'`）
 *      · 适合在私聊里连续发多张图片和说明，不想每发一条就触发 AI 抢答；
 *      · 开启期间发出的图片、文件、文字都会照常下载/组装并**静默写入 AI 上下文，不唤醒 AI**；
 *      · 全部发完后再次点击按钮关闭，再发一句正常消息即可让 AI 带着前面全部图文一起回答。
 *   2. **联网搜索**（`switch_id: 'web_search'`，兼容旧别名 `search` / `serach`）
 *      · 示例开关：开启后在普通消息开头拼上 `【主人打开了联网搜索】`（非主人写 `【用户打开了联网搜索】`），
 *        提醒 AI 本轮优先联网检索；你可以照这个写法继续扩展自己的菜单开关。
 *
 * ── 运行机制 ─────────────────────────────────────────────────────────────────
 *   · QQ 私聊底部菜单 `type: 'switch'` 拨动开关本身不发独立事件，而是把 `<switch_id>=1`
 *     附带在后续每条普通私聊消息的 `messageScene.ext` 里（关闭时不带）。
 *   · 未拨开任何开关时，本扩展完全直通、零改写、零落盘。
 *   · 斜杠命令（如 `/help`、`/tools-reload`）一律跳过，不被改写也不被静默。
 *   · 如你本地装有 `/开关监听 关`（写 `../data/switch-watch.json` 的 `enabled: false`），
 *     本扩展会尊重该总开关；文件不存在时默认启用（开箱即用）。
 */
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const name = 'switch-watch';
/** 声明本入站扩展支持的私聊菜单开关能力（供 Bot ready 自动铺设菜单前核验） */
export const capabilities = ['no_wake', 'web_search'];

/** 触发「仅静默写入上下文、不唤醒 AI」的开关 ID 集合 */
const NO_WAKE_IDS = new Set(['no_wake']);

/** 其它开关 ID → 中文显示名（未列出的自定义 switch_id 将原样显示） */
const SWITCH_LABELS = {
  web_search: '联网搜索',
  search: '联网搜索',
  serach: '联网搜索',
};

const STATE_FILE = fileURLToPath(new URL('../data/switch-watch.json', import.meta.url));

/** 供宿主就绪检查调用：确认本开关监听器当前确实处于启用状态（尊重 ../data/switch-watch.json 的 enabled:false） */
export function isNoWakeEnabled() {
  return isEnabled();
}
function isEnabled() {
  try {
    if (!existsSync(STATE_FILE)) return true;
    const j = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    if (j && typeof j.enabled === 'boolean') return j.enabled;
    return true;
  } catch {
    return true;
  }
}

/** 优先读 SDK 驼峰 messageScene.ext，同时兼容蛇形与 raw（先过滤字符串再判空） */
export function extractSceneExt(msg) {
  for (const c of [
    msg?.messageScene?.ext,
    msg?.message_scene?.ext,
    msg?.raw?.message_scene?.ext,
    msg?.raw?.messageScene?.ext,
  ]) {
    if (!Array.isArray(c)) continue;
    const strs = c.filter((x) => typeof x === 'string');
    if (strs.length > 0) return strs;
  }
  return [];
}

/** 挑出 `<switch_id>=1` 标记（返回去重后的 switch_id 列表），排除 QQ 内置引用索引 */
export function parseActiveSwitchIds(ext) {
  const seen = new Set();
  const ids = [];
  for (const item of ext) {
    if (typeof item !== 'string') continue;
    if (!/^[^=\s]+=1$/.test(item)) continue;
    if (/^(ref_msg_idx|msg_idx)=/.test(item)) continue;
    const id = item.slice(0, -2);
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/** 早挂点必加：斜杠命令不改写也不静默（否则 `/help`、`/tools-reload` 会失效） */
export function looksLikeSlashCommand(raw) {
  return String(raw ?? '').replace(/<@!?[^>]+>\s*/g, '').trim().startsWith('/');
}

export async function onInbound(ctx, next) {
  const msg = (ctx && ctx.message) || {};
  const ids = parseActiveSwitchIds(extractSceneExt(msg));
  // 未拨开任何开关时零磁盘 I/O、零干预直接放行
  if (ids.length === 0) return typeof next === 'function' ? next() : undefined;

  const raw = String(msg.content ?? '');
  if (!looksLikeSlashCommand(raw) && isEnabled()) {
    const hasNoWake = ids.some((id) => NO_WAKE_IDS.has(id.toLowerCase()));
    if (hasNoWake) {
      // ① 「不唤醒AI」开关：走插件完整的仅静默入站路径（保留多图/文件/语音/引用，不唤醒 LLM）
      if (typeof ctx.silentOnly === 'function' && ctx.silentOnly({ reason: '私聊菜单「不唤醒AI」开关' }) === true) {
        return typeof next === 'function' ? next() : undefined;
      }
      // 兼容老版本插件（或 silentOnly 返回 false）：退回 ctx.silentInto + annihilate，
      // 消灭成功后返回包装后的 next() 让运行器读取消灭标记并干净终止下游链路（避免触发主人兜底放行）。
      if (raw.trim() && typeof ctx.silentInto === 'function' && ctx.silentInto({ text: raw, reason: '私聊菜单「不唤醒AI」开关' })) {
        const killed = typeof ctx.annihilate === 'function'
          ? ctx.annihilate({ reason: '私聊菜单「不唤醒AI」开关（已静默注入）', ownerAck: true }) === true
          : false;
        if (killed && typeof next === 'function') return next();
        return undefined;
      }
    } else {
      // ② 仅对本扩展认识的提示类开关（SWITCH_LABELS）拼前缀，忽略 QQ 未来新增或未知的 `k=1` 扩展项
      const who = ctx.isOwner === true ? '主人' : '用户';
      const labels = [];
      for (const id of ids) {
        const label = SWITCH_LABELS[id.toLowerCase()] || SWITCH_LABELS[id];
        if (label && !labels.includes(label)) labels.push(label);
      }
      const pref = labels.map((l) => `【${who}打开了${l}】`).join('');
      if (pref && !raw.startsWith(pref)) {
        const newText = pref + raw;
        let ok = false;
        try {
          ok = typeof ctx.rewrite === 'function'
            ? !!ctx.rewrite({ text: newText, reason: '私聊菜单开关状态' })
            : false;
        } catch { /* ignore */ }
        if (!ok) {
          try { (ctx.message || msg).content = newText; } catch { /* ignore */ }
        }
      }
    }
  }
  return typeof next === 'function' ? next() : undefined;
}
