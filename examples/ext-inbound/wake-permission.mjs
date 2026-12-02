// 面板两处都读**全文**（1.13.41 起）：列表发现（有没有 ⚙ 按钮、标题）曾经只读前 4KB，
// 声明写在文件后半就不显示；打开设置页一直是全文。⇒ 声明位置随意（顶层即可）。
// ⚠️ 别在注释里照抄声明那一行（带 `= {` 的）：老版本解析器只取第一个正则匹配，会先命中注释，
//    求值炸掉 ⇒ 这个扩展的 15 项设置**全都调不出来**（2026-11-30 真踩到）。
export const qqbotSettingsPage = {
  title: '唤醒前切权限档 · 设置',
  desc: 'AI 回合开始前那一刻，看这一段里谁在说话，据此切换本会话权限档（与 /perm 同底层）。判据是真数据：此刻这段已定格、回合还没启动。以下全部可调。',
  schema: [
    { key: 'enabled', type: 'bool', label: '启用', default: false, hint: '关着则本扩展完全不介入。' },
    { key: 'scopeMode', type: 'select', label: '在哪些会话生效', default: 'both', options: [{ value: 'both', label: '群聊+私聊' }, { value: 'group', label: '只群聊' }, { value: 'c2c', label: '只私聊' }], hint: '群和私聊风险不同，可先只在群里生效。' },
    { key: 'excludeList', type: 'list', label: '豁免会话（一行一个 openid）', default: [], hint: '写群或用户 openid；命中的会话永远不切。' },
    { key: 'maxGapMinutes', type: 'number', label: '时间窗（分钟）', default: 10, hint: '只统计最近这么多分钟内的消息；0=不限。' },
    { key: 'maxItems', type: 'number', label: '条数窗（最近几条）', default: 30, hint: '先按时间筛，再取最近 N 条。' },
    { key: 'whoCounts', type: 'select', label: '谁算「在场」', default: 'ownerOrWhitelist', options: [{ value: 'ownerOrWhitelist', label: '主人或白名单' }, { value: 'ownerOnly', label: '只看主人（不含额外白名单）' }, { value: 'triggerOwner', label: '只看叫醒她那条' }, { value: 'anyone', label: '任何人都算（仍受条数阈值）' }], hint: '「叫醒她那条」是 0/1 判定，会忽略条数阈值；「任何人都算」仍要满足下面的条数阈值，必要时才会落到"只有别人"那一档。' },
    { key: 'minSpeakerCount', type: 'number', label: '「在场」至少要几条', default: 1, hint: '防"只冒个泡就算在场"，2=至少两条。' },
    { key: 'extraWhitelist', type: 'list', label: '额外白名单 openid（一行一个）', default: [], hint: '与主人同等对待；留空=只认插件主人白名单。' },
    { key: 'presetWhenOwner', type: 'select', label: '在场 → 切到', default: 'danger-full-access', options: ['不变', { value: 'read-only', label: 'read-only' }, { value: 'workspace-write', label: 'workspace-write' }, { value: 'danger-full-access', label: 'danger-full-access' },   { value: 'read-only+protect', label: '只读（禁改 dataroot）' },
  { value: 'workspace-write+protect', label: '工作区（禁改 dataroot）' },
  { value: 'danger-full-access+protect', label: '全权限（禁改 dataroot）' },], hint: '默认全权：主人在场不该被卡。' },
    { key: 'presetWhenOthers', type: 'select', label: '只有别人 → 切到', default: 'read-only', options: ['不变', { value: 'read-only', label: 'read-only' }, { value: 'workspace-write', label: 'workspace-write' }, { value: 'danger-full-access', label: 'danger-full-access' },   { value: 'read-only+protect', label: '只读（禁改 dataroot）' },
  { value: 'workspace-write+protect', label: '工作区（禁改 dataroot）' },
  { value: 'danger-full-access+protect', label: '全权限（禁改 dataroot）' },], hint: '默认收窄成只读。收窄后群友单独叫她干活会失败，不想这样改成「不变」。' },
    { key: 'presetWhenEmpty', type: 'select', label: '窗口内没人说话 → 切到', default: '不变', options: ['不变', { value: 'read-only', label: 'read-only' }, { value: 'workspace-write', label: 'workspace-write' }, { value: 'danger-full-access', label: 'danger-full-access' },   { value: 'read-only+protect', label: '只读（禁改 dataroot）' },
  { value: 'workspace-write+protect', label: '工作区（禁改 dataroot）' },
  { value: 'danger-full-access+protect', label: '全权限（禁改 dataroot）' },], hint: '默认不变=沿用上一次的档。' },
    { key: 'syntheticPreset', type: 'select', label: '定时任务/插件合成唤醒 → 切到', default: '不变', options: ['不变', '跟随规则', 'read-only', 'workspace-write', 'danger-full-access'], hint: '这类唤醒的"这一段"里可能混着从没叫醒过她的群友闲聊，默认不拿它当判据。⚠️ 私聊里会先走下面的「私聊专用档」。' },
    { key: 'c2cPreset', type: 'select', label: '私聊专用档（覆盖上面）', default: '跟随规则', options: ['跟随规则', '不变', 'read-only', 'workspace-write', 'danger-full-access'], hint: '私聊里优先于上面的来源/判据（含"定时任务"那一档）。' },
    { key: 'minSwitchIntervalSec', type: 'number', label: '同会话最短切换间隔（秒）', default: 30, hint: '防抖动；升级（放宽权限）不受此限，永远立即生效。0=不限。' },
    { key: 'skipWhenBusy', type: 'bool', label: '★ 有活就不切（强烈建议开）', default: true, hint: '本会话还开着终端 / 有后台任务在跑 / 有子代理在跑时，本轮不切，但会**欠着**等它们结束再补。关掉的风险：切权限会让正在跑的 workflow 被 abort（日志里是 "sandbox mode changed"），或者在有终端时直接抛错。' },
    { key: 'debug', type: 'bool', label: '打诊断日志', default: false, hint: '每次决策写一行判据与结果。' },
  ],
};

/**
 * wake-permission.mjs — 唤醒前挂点：**按"这一段里谁在说话"决定这一回合给多大权限**（2026-11-30）
 *
 * 放在 `{数据根}/.qqbot-extensions/inbound/wake-permission.mjs`；改完 `/tools-reload` 立即生效。
 * **默认关闭**（面板第一项），装上不动手。
 *
 * ══════════════════════════════════════════════════════════════════════════
 * ## 它解决什么（主人原话）
 *
 * > 「如果 AI 的回合开始的那一刻，判断上段消息内（有条数或者时间上限）主人是否发话？
 * >   白名单成员是否发话？如果有发话，切换成什么权限？如果没发话，切换成什么权限？」
 *
 * ## 为什么只能用 `onWake`（第三挂点，2026-11-30 新增）
 *
 * ```
 * 每条消息入站
 *   → ★ onInbound（早）     ← 门控/冷却/评分/debounce 一个都没跑，"会不会唤醒"不知道
 *   → mentionGate → ★ onDecide（晚）  ← 只知道"@ 没 @"，后面还有 debounce/冷却/评分
 *   → debounce → 冷却 → 价值评分 → 【这里才决定唤醒】→ captureSegment → ★ onWake ★
 *   → agent.followup()       ← AI 回合真的开始
 * ```
 *
 * 前两个挂点都**站在"是否唤醒"这个终局之前**：拿一条不会唤醒她的路人消息就把权限放成全权，
 * 等于被白嫖。只有 `onWake` 站在那一刻 —— **这段已定格、回合还没开始**。
 *
 * ## 它拿到的判据（全是真的，不用猜）
 *
 * | 字段 | 含义 |
 * |---|---|
 * | `wake.segment.items[]` | `{ id, s(发送者), n(昵称), t(毫秒时间戳), k, x, me(她自己发的) }` |
 * | `wake.segment.hasOwner` / `ownerCount` | 这一段里主人说了几条（**整段**统计，不受窗口影响） |
 * | `wake.isOwner` | **触发唤醒那条**是不是主人发的 |
 * | `wake.owners` | 主人白名单（`config.groupAdmin.owners`） |
 * | `wake.scope` / `wake.peerId` | `'group' \| 'c2c'` / 群或用户 openid |
 * | `wake.currentPermissionPreset()` | 当前档名（避免"已经是这档还反复切"） |
 * | `wake.switchPermissionPreset(name)` | 切档；失败返回 `{ok:false,msg}`，**不抛** |
 * | `wake.dataRoot` | 数据根（本文件靠它读面板存的那份设置） |
 *
 * ## 三道保命件
 *
 *   · **预算**：整批 onWake 共享 1.5 秒，超了插件直接跳过剩下的（回合照常开始，不等它）；
 *   · **异常隔离**：本文件抛错只落一条 warn，不影响唤醒，也不影响别的扩展；
 *   · **失败即放行**：切不动档（没装 dsh-permission-presets / 会话还没建立）就原样继续。
 *
 * ## ⚠️ 两个现实约束
 *
 *   ① **首次唤醒切不动**：底层要"当前会话已建立"（与 `/perm` 同一个限制），所以某个群/私聊
 *      的**第一句话**唤不醒会话时切不了；从第二回合起正常。
 *   ② **只影响下一次唤醒**：已在跑的回合不会中途变权限（有意的 —— 不许半路改合同）。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** 日志展示名 */
export const name = 'wake-permission';

/**
 * 声明自己站在哪一段（与出站 `phase: 'turnEnd'` 对称）。
 * 只是自我说明：装载器认的是有没有导出 `onWake`，不靠这个字段。
 */
export const phase = 'wakeStart';

/** 扩展文件名（不含扩展名）——与面板侧 extConfigPathOf 的规则一致 */
const EXT_ID = 'wake-permission';

/** 面板上的哨兵值（不是真档名） */
const KEEP = '不变';
const FOLLOW = '跟随规则';

/** 允许的档名（填错就当"不变"，别拿错名字去调 svc.set） */

/**
 * 带保护后缀的档位（2026-12-02）：**切到的是同一个真实档位**，区别只在
 * 切完会写一个标记文件，让 `hooks/data-root-guard.mjs` 开始拦「写 dataRoot」。
 *
 * 为什么用后缀而不是两套独立档位：宿主沙箱只有三档（`SandboxMode`），第四档切不出来。
 * 显示名和值都带后缀（面板的 select 存字符串），切档前用 `splitProtect()` 拆开。
 */
const PROTECT_SUFFIX = '+protect'

/** 拆出「真实档位」和「是否要保护」 */
function splitProtect(v) {
  const raw = String(v ?? '').trim()
  if (raw.endsWith(PROTECT_SUFFIX)) {
    return { preset: raw.slice(0, -PROTECT_SUFFIX.length), protect: true }
  }
  return { preset: raw, protect: false }
}

/** 读当前保护状态（切档防抖要用：档名相同但保护开关不同，仍算"需要切"） */
function readGuardProtect(wake) {
  try {
    const root = String(wake?.dataRoot ?? '')
    if (!root) return false
    const p = join(root, '.qqbot-extensions', '.state', 'data-root-guard.json')
    if (!existsSync(p)) return false
    const raw = JSON.parse(readFileSync(p, 'utf8'))
    return raw && raw.protect === true
  } catch { return false }
}

/**
 * 保护开关落盘：{dataRoot}/.qqbot-extensions/.state/data-root-guard.json（hook 读它）
 *
 * @returns {boolean} 是否真的写成功。**调用方必须检查** —— 写不进去时 hook 读到的还是旧值
 *   （多半是 `protect:false`），用户以为「禁改数据根」开了，实际没开。
 */
function writeGuardState(wake, protect, preset) {
  try {
    const root = String(wake?.dataRoot ?? '')
    if (!root) return false
    const dir = join(root, '.qqbot-extensions', '.state')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'data-root-guard.json'),
      JSON.stringify({ protect: protect === true, preset: String(preset ?? ''), at: Date.now() }),
      'utf8',
    )
    return true
  } catch { return false /* 写不进去也不能影响切档，由调用方告警 */ }
}

/**
 * 落盘保护标记，失败时**一定要出声**（2026-12-02 审查）：
 * 切档成功了但标记没落盘 ⇒ 这一档次秒起就"看起来有保护、实际没有"，静默吞掉等于骗主人。
 */
function syncGuardState(wake, protect, preset, target) {
  const ok = writeGuardState(wake, protect, preset)
  if (!ok) {
    try { wake?.logger?.warn?.(`[wake-permission] 保护标记写入失败：${target ?? preset}（开关=${protect}）`); } catch { /* ignore */ }
    say(wake, `⚠ 保护标记写入失败，「禁改数据根」这一档可能不生效 → ${target ?? preset}`);
  }
  return ok
}

/** 允许的档名（含 +protect 变体；填错就当"不变"，别拿错名字去调 svc.set） */
const BASE_PRESETS = ['read-only', 'workspace-write', 'danger-full-access'];
const PRESETS = new Set([
  ...BASE_PRESETS,
  ...BASE_PRESETS.map((p) => p + '+protect'),
]);

/**
 * 档位宽松度（越大越宽）—— 用于"**升级不受防抖限制**"。
 * `read-only < workspace-write < danger-full-access`；`不变`不在表里（=不切）。
 */
const RANK = {
  'read-only': 1, 'workspace-write': 2, 'danger-full-access': 3,
  // 带后缀的按**基础档**排名（保护只加限制、不改变宽松度）
  'read-only+protect': 1, 'workspace-write+protect': 2, 'danger-full-access+protect': 3,
};

/** 同一会话上次切换时刻：key = `${dataRoot}::${scope}:${peerId}`（多实例/多群不串） */
const lastSwitchAt = new Map();

/**
 * **欠账表**：因为本会话还有活（pty / 后台任务 / 子代理）而被推迟的切换。
 *
 * 为什么不直接丢掉这次切换：主人的诉求是"能切，但别把正在跑的东西打断"，
 * 丢掉就等于"她忙的时候权限永远不更新"，那主人设的全权/只读就时灵时不灵。
 * 所以推迟到下一回合，等 `wake.busy` 空了再补 —— 效果是"晚一拍但一定切"。
 *
 * value 是**目标档名**（不是时间戳）；key 与 `lastSwitchAt` 同构。
 */
const pendingPreset = new Map();

/** 欠账超过这么久还没机会补，就放弃（防止某个会话的终端一直开着 → 账永远挂着） */
const PENDING_TTL_MS = 30 * 60 * 1000;

/** 带时间戳的欠账：`Map<key, { preset, at }>` 用的包装（对外仍暴露 pendingPreset 语义） */
function setPending(key, preset) { pendingPreset.set(key, { preset: String(preset), at: Date.now() }); }

/** 取欠账（过期自动清掉；返回档名或空串） */
function getPending(key) {
  const v = pendingPreset.get(key);
  if (!v) return '';
  if (typeof v === 'object' && v !== null) {
    if (Date.now() - Number(v.at ?? 0) > PENDING_TTL_MS) { pendingPreset.delete(key); return ''; }
    return String(v.preset ?? '');
  }
  return String(v);   // 兼容早期直接存字符串
}

/** 归一档名：'不变'/空/非法 → ''（= 不切） */
function normPreset(v) {
  const s = String(v ?? '').trim();
  return PRESETS.has(s) ? s : '';
}

/** 读自己的设置（{dataRoot}/.qqbot-extensions/.state/ext-config/wake-permission.json） */
function readSettings(wake) {
  const fallback = {
    enabled: false,
    scopeMode: 'both',
    excludeList: [],
    maxGapMinutes: 10,
    maxItems: 30,
    whoCounts: 'ownerOrWhitelist',
    minSpeakerCount: 1,
    extraWhitelist: [],
    presetWhenOwner: 'danger-full-access',
    presetWhenOthers: 'read-only',
    presetWhenEmpty: KEEP,
    syntheticPreset: KEEP,
    c2cPreset: FOLLOW,
    minSwitchIntervalSec: 30,
    skipWhenBusy: true,
    debug: false,
  };
  try {
    const root = String(wake?.dataRoot ?? '');
    if (!root) return fallback;
    const p = join(root, '.qqbot-extensions', '.state', 'ext-config', `${EXT_ID}.json`);
    if (!existsSync(p)) return fallback;
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    if (!raw || typeof raw !== 'object') return fallback;
    const num = (v, d, min) => (Number.isFinite(Number(v)) ? Math.max(min, Number(v)) : d);
    const list = (v, d) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : d);
    const str = (v, d) => (typeof v === 'string' && v ? v : d);
    return {
      enabled: raw.enabled === true,
      scopeMode: str(raw.scopeMode, fallback.scopeMode),
      excludeList: list(raw.excludeList, fallback.excludeList),
      maxGapMinutes: num(raw.maxGapMinutes, fallback.maxGapMinutes, 0),
      maxItems: Math.trunc(num(raw.maxItems, fallback.maxItems, 1)),
      whoCounts: str(raw.whoCounts, fallback.whoCounts),
      minSpeakerCount: Math.trunc(num(raw.minSpeakerCount, fallback.minSpeakerCount, 1)),
      extraWhitelist: list(raw.extraWhitelist, fallback.extraWhitelist),
      presetWhenOwner: str(raw.presetWhenOwner, fallback.presetWhenOwner),
      presetWhenOthers: str(raw.presetWhenOthers, fallback.presetWhenOthers),
      presetWhenEmpty: str(raw.presetWhenEmpty, fallback.presetWhenEmpty),
      syntheticPreset: str(raw.syntheticPreset, fallback.syntheticPreset),
      c2cPreset: str(raw.c2cPreset, fallback.c2cPreset),
      minSwitchIntervalSec: num(raw.minSwitchIntervalSec, fallback.minSwitchIntervalSec, 0),
      // 缺省 true（安全优先）：只有明确写 false 才关；字符串 'false' 也算关（面板可能存成字符串）
      skipWhenBusy: raw.skipWhenBusy !== false && raw.skipWhenBusy !== 'false',
      debug: raw.debug === true,
    };
  } catch {
    return fallback;
  }
}

/** 只往 logger 写（onWake 里没什么值得落盘的东西） */
function say(wake, msg) {
  try {
    wake?.logger?.info?.(`[wake-permission] ${msg}`);
  } catch { /* ignore */ }
}

/**
 * 决策（纯函数，好读也好测）：返回 `{ target, why }`，`target` 为空串 = 本回合不切。
 *
 * 顺序即优先级：
 *   豁免会话 → 作用范围 → **来源（定时/合成）** → 私聊专用档 → 时间/条数窗 → 判据 → 档位映射。
 */
function decide(cfg, wake, now) {
  const scope = wake.scope === 'c2c' ? 'c2c' : 'group';
  const peerId = String(wake.peerId ?? '');

  // ① 豁免会话：永远不切（比什么判据都优先）
  if (peerId && cfg.excludeList.includes(peerId)) return { target: '', why: '本会话在豁免名单里' };

  // ② 作用范围
  if (cfg.scopeMode === 'group' && scope !== 'group') return { target: '', why: '设置里只对群聊生效' };
  if (cfg.scopeMode === 'c2c' && scope !== 'c2c') return { target: '', why: '设置里只对私聊生效' };

  // ③ 私聊专用档（用户对"私聊"这个维度的**明确指定**，优先于下面的来源判断 —— 审查 B5：
  //   原来来源判断写在它前面，导致"私聊专用档"在定时/合成唤醒时被跳过，与面板 hint「覆盖上面」相反）
  if (scope === 'c2c' && cfg.c2cPreset !== FOLLOW) {
    const t = normPreset(cfg.c2cPreset);
    return { target: t, why: t ? `私聊专用档=${t}` : '私聊专用档=不变' };
  }

  // ④ ★ 来源不是真人消息（定时任务 / 插件合成）⇒ 段内容不能代表"本回合现场"
  //   2026-11-30 审查 A4/A5 抓出来的真 bug：这两种唤醒也走 handleInbound，
  //   而 captureSegment 定格的是**当前 pending 段** —— 里面可能混着"从没叫醒过她的群友闲聊"。
  //   拿它当判据 ⇒ 定时任务被按路人的话降权（它要写文件时直接失败）。
  const origin = String(wake.origin ?? 'message');
  if (origin === 'scheduled' || origin === 'synthetic') {
    if (cfg.syntheticPreset === FOLLOW) {
      // 「跟随规则」= 明知段不可靠也照走。给了这个选项，但默认不选它。
    } else {
      const t = normPreset(cfg.syntheticPreset);
      return { target: t, why: t ? `来源=${origin}，按"定时/合成"档切` : `来源=${origin}，配的是「不变」` };
    }
  }

  // ⑤ 窗口：先按时间筛，再取最近 N 条（她自己发的（me）不算"有人在场"）
  const items = Array.isArray(wake?.segment?.items) ? wake.segment.items : [];
  const cutoff = cfg.maxGapMinutes > 0 ? now - cfg.maxGapMinutes * 60_000 : 0;
  const inWindow = items.filter((it) => {
    if (!it || it.me === true) return false;
    const t = Number(it?.t);
    return Number.isFinite(t) && (!cutoff || t >= cutoff);
  });
  const recent = inWindow.slice(-cfg.maxItems);

  // ⑥ 窗口内没人 → 按 presetWhenEmpty（默认"不变"）
  if (recent.length === 0) {
    const t = normPreset(cfg.presetWhenEmpty);
    return { target: t, why: t ? '窗口内没人说话' : `窗口内没人说话（整段 ${items.length} 条，均在窗口外）` };
  }

  // ⑦ 判据
  //   ★ 两个"主人"来源必须分开（审查 A1）：
  //     · 主人白名单 = wake.owners（config.groupAdmin.owners）
  //     · 额外白名单 = cfg.extraWhitelist（用户自己加的）
  //   `ownerOnly`（"只看主人"）**只认前者**；`ownerOrWhitelist`（默认）认两者并集。
  //   之前两个分支写成了同一段代码，"只看主人"实际把额外白名单也算进去了。
  const ownerSet = new Set((Array.isArray(wake.owners) ? wake.owners : []).map(String));
  const trustedSet = new Set([...ownerSet, ...cfg.extraWhitelist.map(String)]);
  let hitList;
  if (cfg.whoCounts === 'triggerOwner') {
    hitList = wake.isOwner === true ? [1] : [];
  } else if (cfg.whoCounts === 'ownerOnly') {
    hitList = recent.filter((it) => ownerSet.has(String(it?.s ?? '')));
  } else if (cfg.whoCounts === 'anyone') {
    hitList = recent;
  } else {
    // ownerOrWhitelist（默认）
    hitList = recent.filter((it) => trustedSet.has(String(it?.s ?? '')));
  }
  // ★ `triggerOwner` 是 0/1 判定，**不受条数阈值约束**（审查 A2）：
  //   它的"命中数"最多 1，套 `>= 2` 的话 `minSpeakerCount=2` 一配就恒 false ——
  //   结果正好反了：主人亲自叫她，反而按"只有别人"降权。
  const present = cfg.whoCounts === 'triggerOwner'
    ? hitList.length > 0
    : hitList.length >= Math.max(1, cfg.minSpeakerCount);

  // ⑧ 档位映射
  const want = present ? cfg.presetWhenOwner : cfg.presetWhenOthers;
  const target = normPreset(want);
  const thr = cfg.whoCounts === 'triggerOwner' ? 'n/a' : String(cfg.minSpeakerCount);
  const detail = `判据=${cfg.whoCounts} 命中=${hitList.length}条 阈值=${thr}`
    + ` 窗口=${recent.length}条/${cfg.maxGapMinutes}分钟 来源=${origin}`;
  return { target, why: target ? `${present ? '在场' : '只有别人'} → ${target}（${detail}）` : `${present ? '在场' : '只有别人'}档配的是「不变」（${detail}）` };
}

/**
 * ★★ 唤醒前那一刻 ★★
 *
 * 纪律：**永远不抛**（插件外层也兜，但这里先兜一道，省一条 warn）；
 *       **拿不准就不切**（宁可权限没变，也不要按错的判据改权限）。
 */
export async function onWake(wake) {
  try {
    if (!wake || typeof wake !== 'object') return;
    const cfg = readSettings(wake);
    if (!cfg.enabled) return;

    const now = Date.now();
    // ── 会话 key（提前算：欠账表 / 防抖表都用它）─────────────────────────────
    const key = `${String(wake.dataRoot ?? '')}::${wake.scope}:${String(wake.peerId ?? '')}`;

    // ── ⑧ 本会话还有没有活（2026-12-01，主人实测后加）────────────────────────
    //   切权限在 DSH 底层 = 追加 `sandbox/mode` 事件，两处消费者会当场炸：
    //     · ptc-runtime：abort 正在跑的程序（workflow 死法就是 "sandbox mode changed"）
    //     · terminal-bash：本会话有活跃 pty 时**直接抛错**
    //   而且 apply() 是「先写 permission/preset、再 setSandboxMode」，后者抛错会留下
    //   **半切换状态**（记录说只读、实际还是全权）——比不切更糟。
    //   ⇒ 有活就**不切**，但把想要的档**欠着**，下一回合没活了再补。
    const busy = wake.busy && typeof wake.busy === 'object' ? wake.busy : null;
    const isBusy = Boolean(busy && (busy.pty === true || Number(busy.jobs) > 0 || Number(busy.children) > 0));
    const busyText = busy?.reason ? String(busy.reason) : (busy?.pty ? 'pty' : '');

    // ── ⑨ **先算本轮判据**（2026-12-01 审查 A1 修正：必须在还账之前！）──
    //   为什么：欠账是**上一回合**的结论。若拿它直接切，就会出现"判据早变了、还照旧账切"：
    //     · 上回合只有路人 + 有活 → 欠 read-only
    //     · 本回合主人在场 + 不忙 → 本该切 full-access，却补了 read-only ⇒ 主人被降权
    //     · 反过来更糟：上回合主人在场 → 欠 full-access；本回合**只有路人** ⇒ 路人拿到全权
    //   ⇒ 判据变了就**丢旧账**，一切按本回合走。
    const { target, why } = decide(cfg, wake, now);

    // ── ⑩ 还欠账（上一轮因为忙被推迟的那次切换）──────────────────────────────
    const owed = getPending(key);
    if (owed) {
      // ⚠️ 这里也要服从 skipWhenBusy（2026-12-01 CodeRabbit #117 指出）：
      //   原来无条件 `isBusy → return`，导致「先欠了账、之后用户关掉开关」再也恢复不了 ——
      //   只要会话一直忙，就永远走不到下面那个 `cfg.skipWhenBusy !== false` 的检查。
      if (isBusy && cfg.skipWhenBusy !== false) {
        if (cfg.debug) say(wake, `欠账继续挂着 → ${owed}（还忙：${busyText}）`);
        return;
      }
      if (!target || owed !== target) {
        // ★ 判据变了（或本回合压根不该切）⇒ 旧账作废，不 return，继续按本轮判据往下走
        pendingPreset.delete(key);
        say(
          wake,
          `欠账作废：上轮想要 ${owed}，本轮判据变成 ${target || '不切'}`
          + `｜会话=${wake.scope}:${String(wake.peerId ?? '').slice(0, 12)}`,
        );
      } else {
        // 本轮判据仍要这一档 ⇒ 补切（等价于"本轮该切"，只是延后了）
        // ⚠️ 补切是**防抖豁免**的：它走本分支、不经过下面的 ⑬ 防抖。
        //    可接受的理由：① 判据已经过 decide() 校验（不是无脑补）；
        //    ② 补切成功会立刻刷新 lastSwitchAt，等于把这一轮算成"刚切过"。
        const _sp0 = splitProtect(owed);
        let cur0 = '';
        try { cur0 = String(wake.currentPermissionPreset?.() ?? ''); } catch { /* ignore */ }
        // ⚠️ 比较要「档位 + 保护开关」两项：带后缀的目标名永远不等于裸档名，
        //    只比档名会让"已经是这档"永远判不出来，白白再切一次（2026-12-02 审查）。
        if (cur0 && cur0 === _sp0.preset && readGuardProtect(wake) === _sp0.protect) {
          pendingPreset.delete(key);   // 已经意外是这档了，清账即可
          return;
        }
        const r0 = await wake.switchPermissionPreset(_sp0.preset);
        if (r0 && r0.ok === true) syncGuardState(wake, _sp0.protect, _sp0.preset, owed);
        if (r0 && r0.ok === true) {
          pendingPreset.delete(key);
          lastSwitchAt.set(key, now);
          say(wake, `补切（上次因为有活在跑而推迟）→ ${owed}｜会话=${wake.scope}:${String(wake.peerId ?? '').slice(0, 12)}`);
        } else {
          // 还失败就继续欠着（比如又开了终端），下次再来
          if (cfg.debug) say(wake, `补切失败，继续挂着 → ${owed}｜原因：${r0?.msg ?? '未知'}`);
        }
        return;
      }
    }

    if (!target) {
      if (cfg.debug) say(wake, `不切：${why} ｜${wake.scope}:${String(wake.peerId ?? '').slice(0, 12)}`);
      return;
    }

    // ⑩ 当前档（拿不到 = 空串）。**必须在防抖之前取** —— 升级判定要用它。
    let cur = '';
    try { cur = String(wake.currentPermissionPreset?.() ?? ''); } catch { /* 拿不到就算了 */ }

    // ⑪ 已经是这档就别动（省一次 svc.set，也免得日志刷屏）
    //   ⚠️ **不更新 `lastSwitchAt`**（2026-11-30 CodeRabbit #104 Minor）：
    //   这里并没有真的切档，若顺手把时间刷新了，会把后面那次**真实**的降权挡在冷却窗口外
    //   （例：0s 切全权 → 20s 又判成全权（没切）→ 35s 请求只读，却因 20s 那次刷新而"看起来只过了 15s"被拒）。
    const _want = splitProtect(target)
    const _wantProtect = _want.protect
    const curGuardProtect = readGuardProtect(wake)
    // 档名相同 **且** 保护状态相同才算"已经是这档"；只差保护开关也要继续往下走（去写标记）
    if (cur && cur === _want.preset && curGuardProtect === _wantProtect) {
      if (cfg.debug) say(wake, `不切：已经是 ${target}（${why}）`);
      return;
    }

    // ⑫ ★ 有活 ⇒ 不切，记欠账（2026-12-01）
    //   放在「已是这档」和防抖**之后**：那两个是"本来就不该切"，不必欠账；
    //   这里是"该切但现在不能切"，才需要欠着。
    if (isBusy && cfg.skipWhenBusy !== false) {
      setPending(key, target);
      say(
        wake,
        `有活在跑（${busyText || '忙'}），本轮不切，已欠着 → ${target}`
        + `｜会话=${wake.scope}:${String(wake.peerId ?? '').slice(0, 12)}`
        + (cur ? ` 原档=${cur}` : ''),
      );
      return;
    }

    // ⑬ 防抖：**只拦降权/横向，绝不拦升级**
    //    2026-11-30 审查 A3：原来是无条件拦 ⇒ 「路人叫她 → 只读」之后 30 秒内主人再叫她，
    //    会被她自己刚设的防抖挡在只读门外，而且**不重试**（下一回合才可能切）。
    //    放宽权限永远该立即生效 —— 这是安全阀的方向：往宽走不设障，往窄走才防抖。
    const gapMs = cfg.minSwitchIntervalSec > 0 ? cfg.minSwitchIntervalSec * 1000 : 0;
    const last = lastSwitchAt.get(key) ?? 0;
    const isUpgrade = !cur || (RANK[target] ?? 0) > (RANK[cur] ?? 0);
    // 保护开关是否要变（双向）。⚠️ `+protect` 与它的基础档 RANK 相同 ⇒ 单改保护开关
    // 永远不算"升级"，会被防抖挡掉。挡掉本身没错（收窄该防抖），但**必须记账**：
    // 光 return 会让「刚配好禁改 dataRoot」在这一回合静默失效（2026-12-02 审查）。
    const protectChanged = curGuardProtect !== _wantProtect;
    if (gapMs > 0 && last && now - last < gapMs && !isUpgrade) {
      if (protectChanged) {
        setPending(key, target);
        say(
          wake,
          `距上次切换仅 ${Math.round((now - last) / 1000)}s（下限 ${cfg.minSwitchIntervalSec}s），`
          + `保护开关变化已记账，下一回合补 → ${target}`,
        );
        return;
      }
      if (cfg.debug) say(wake, `不切：距上次切换仅 ${Math.round((now - last) / 1000)}s（下限 ${cfg.minSwitchIntervalSec}s，且本次不是升级）`);
      return;
    }

    // ⑭ 切
    const _sp = _want
    const r = await wake.switchPermissionPreset(_sp.preset);
    if (r && r.ok === true) syncGuardState(wake, _sp.protect, _sp.preset, target);
    const ok = r && r.ok === true;
    if (ok) lastSwitchAt.set(key, now);
    say(
      wake,
      `${ok ? '已切' : '切换失败(不影响回合)'} → ${target}${isUpgrade ? '（升级）' : ''}｜${why}`
      + `｜会话=${wake.scope}:${String(wake.peerId ?? '').slice(0, 12)}`
      + ` 触发=${wake.path} 来源=${String(wake.origin ?? 'message')}${cur ? ` 原档=${cur}` : ''}`
      + (ok ? '' : `｜原因：${r?.msg ?? '未知'}`),
    );
  } catch (e) {
    // 绝不抛：onWake 抛错只会换来一条插件 warn，还不如自己咽掉
    try { wake?.logger?.warn?.(`[wake-permission] onWake 异常(已忽略): ${e?.message ?? e}`); } catch { /* ignore */ }
  }
}
