/**
 * menu-seed.ts — 机器人连接成功（Bot ready）时自动铺设私聊底部默认开关菜单（2026-12-18）
 *
 * 目标：新用户（及升级的老用户）连上 QQ 机器人后，私聊输入框底部自动出现两个开箱即用的开关按钮：
 *   1. `不唤醒AI`（switch_id: `no_wake`）—— 连续发图和说明时开启，内容静默进上下文不唤醒 AI，说完再关；
 *   2. `联网搜索`（switch_id: `web_search`）—— 示例开关，开启后在消息前标记提示 AI 开启联网搜索。
 *
 * 四道防误覆盖与防重复护栏：
 *   ① 本地一次生效标记：`{dataRoot}/.qqbot/menu-seed-state.json` 按 `appId` 记录，
 *      生效过（已写入 / 检测到已有 / 菜单已满）后永不再触发（用户后续手动删掉也不会反复加回来）；
 *   ② 跨设备防重复：即使换了新设备没有本地标记，只要线上菜单非空且已包含本插件配置的任一开关 ID
 *      （`no_wake` / `web_search`），直接认定已配置过、跳过 PUT 并补记本地状态；
 *   ③ 容量守卫：QQ 私聊自定义菜单上限 10 项；已满（≥10）不覆盖并记状态；未满时在保留用户原有全部按钮的前提下，
 *      仅追加剩余槽位能放下的默认开关（最多 2 项）；
 *   ④ 严防覆盖线上菜单：GET 失败、返回非对象/数组/异常结构时立即中止，绝不调用 PUT，也不记本地完成标记。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ApiResult, MenuConfig, MenuItem, MenuResponse } from '../api/group-admin.js';
import type { Logger } from '../types.js';

export const SEED_SWITCH_NO_WAKE = 'no_wake';
export const SEED_SWITCH_WEB_SEARCH = 'web_search';

export const DEFAULT_C2C_MENU_SWITCHES: ReadonlyArray<MenuItem> = [
  {
    name: '不唤醒AI',
    type: 'switch',
    switch: { switch_id: SEED_SWITCH_NO_WAKE, default: false },
  },
  {
    name: '联网搜索',
    type: 'switch',
    switch: { switch_id: SEED_SWITCH_WEB_SEARCH, default: false },
  },
];

const SEEDED_SWITCH_IDS = new Set(
  DEFAULT_C2C_MENU_SWITCHES.map((it) => String(it.switch?.switch_id ?? '').trim().toLowerCase()).filter(Boolean),
);

const MAX_MENU_ITEMS = 10;

export interface MenuSeedRecord {
  version: 1;
  status: 'seeded' | 'already-present' | 'full';
  seededAt: string;
  addedIds?: string[];
  existingCount?: number;
}

export type MenuSeedOutcome =
  | { outcome: 'already-seeded-local' }
  | { outcome: 'already-present'; existingCount: number }
  | { outcome: 'full'; existingCount: number }
  | { outcome: 'seeded'; addedIds: string[]; existingCount: number }
  | { outcome: 'skipped'; reason: string }
  | { outcome: 'get-failed'; reason: string }
  | { outcome: 'put-failed'; reason: string };

export interface MenuSeedApiLike {
  getMenu(): Promise<ApiResult<MenuResponse>>;
  updateMenu(menu: MenuConfig): Promise<ApiResult<{ version?: number }>>;
}

export interface MaybeSeedMenuOpts {
  appId: string;
  dataRoot: string;
  api?: MenuSeedApiLike;
  logger?: Logger;
  isDisposed?: () => boolean;
  /** 可选：确认当前运行实例已实际装载支持 `no_wake` 的入站扩展；返回 false 时跳过铺设且不写完成标记 */
  isConsumerReady?: () => boolean;
}

const STATE_REL = join('.qqbot', 'menu-seed-state.json');

/** 按 appId 单飞锁：避免断线重连短时间内并发触发两次 PUT /v2/menu（同时记录发起方是否已卸载） */
const inFlightByAppId = new Map<string, { promise: Promise<MenuSeedOutcome>; isDisposed?: () => boolean }>();

function isPlainObj(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === 'object' && !Array.isArray(x);
}

function readAllState(dataRoot: string): Record<string, MenuSeedRecord> {
  try {
    const file = join(dataRoot, STATE_REL);
    if (!existsSync(file)) return {};
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!isPlainObj(parsed)) return {};
    return parsed as Record<string, MenuSeedRecord>;
  } catch {
    return {};
  }
}

function writeAppState(dataRoot: string, appId: string, rec: MenuSeedRecord): void {
  const dir = join(dataRoot, '.qqbot');
  const file = join(dataRoot, STATE_REL);
  mkdirSync(dir, { recursive: true });
  const all = readAllState(dataRoot);
  all[appId] = rec;
  const payload = JSON.stringify(all, null, 2);
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmp, payload, 'utf8');
    renameSync(tmp, file);
  } catch {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    writeFileSync(file, payload, 'utf8');
  }
}

const ALLOWED_TOP_KEYS = new Set(['version', 'menu']);
const ALLOWED_MENU_KEYS = new Set(['items']);

/** 校验 GET /v2/menu 响应：严格白名单键检查，拒绝显式 null 与非法数组项，仅放行 `{}` 或结构完好的 `{ version?, menu?: { items?: MenuItem[] } }` */
function parseExistingMenuItems(data: unknown): { ok: true; items: MenuItem[] } | { ok: false; reason: string } {
  if (!isPlainObj(data)) return { ok: false, reason: '响应不是对象' };
  const keys = Object.keys(data);
  if (keys.some((k) => !ALLOWED_TOP_KEYS.has(k))) {
    return { ok: false, reason: '返回包含未识别字段' };
  }
  const badMenuObj = data.menu !== undefined && !isPlainObj(data.menu);
  const badMenuKeys = isPlainObj(data.menu) && Object.keys(data.menu).some((k) => !ALLOWED_MENU_KEYS.has(k));
  const badItems = isPlainObj(data.menu) && data.menu.items !== undefined && !Array.isArray(data.menu.items);
  const badVersion = data.version !== undefined && (typeof data.version !== 'number' || !Number.isFinite(data.version));
  if (badMenuObj || badMenuKeys || badItems || badVersion) {
    return { ok: false, reason: '返回结构异常' };
  }
  const rawItems = isPlainObj(data.menu) && Array.isArray(data.menu.items)
    ? data.menu.items
    : [];
  if (rawItems.some((it) => !isPlainObj(it))) {
    return { ok: false, reason: '菜单项包含空值或非对象元素' };
  }
  return { ok: true, items: rawItems as MenuItem[] };
}

/**
 * 老用户升级保护（PR #155 复审细节 #9）：
 * 若用户此前按旧文档手动放过旧版 `switch-watch.mjs`（源码不含 `no_wake` 或 `silentOnly`），
 * 因为自动铺设遵循「只补不覆盖」，旧脚本不会拦截 `no_wake`，此时先跳过铺设并提醒升级该文件，
 * 不写本地完成标记，用户更新后重连即可自动补齐默认开关。
 */
function hasOutdatedSwitchWatch(dataRoot: string): { outdated: boolean; file: string } {
  const file = join(dataRoot, '.qqbot-extensions', 'inbound', 'switch-watch.mjs');
  try {
    if (!existsSync(file)) return { outdated: false, file };
    const src = readFileSync(file, 'utf8');
    const supportsNoWake = src.includes(SEED_SWITCH_NO_WAKE) && src.includes('silentOnly');
    return { outdated: !supportsNoWake, file };
  } catch {
    return { outdated: false, file };
  }
}

function collectSwitchIds(items: MenuItem[]): Set<string> {
  const out = new Set<string>();
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    if (it.type === 'switch') {
      const sid = String(it.switch?.switch_id ?? '').trim().toLowerCase();
      if (sid) out.add(sid);
    }
  }
  return out;
}

async function runSeed(opts: MaybeSeedMenuOpts): Promise<MenuSeedOutcome> {
  const appId = String(opts.appId ?? '').trim();
  const dataRoot = String(opts.dataRoot ?? '').trim();
  const { api, logger, isDisposed } = opts;

  if (!appId || !dataRoot) return { outcome: 'skipped', reason: '缺少 appId 或 dataRoot' };
  if (!api || typeof api.getMenu !== 'function' || typeof api.updateMenu !== 'function') {
    return { outcome: 'skipped', reason: '缺少菜单 API 客户端' };
  }
  if (isDisposed?.()) return { outcome: 'skipped', reason: '实例已卸载' };
  // PUT 前复查消费者就绪态（防止 GET 等待期间用户停用并重载了入站扩展）
  if (typeof opts.isConsumerReady === 'function' && !opts.isConsumerReady()) {
    logger?.warn?.('[menu-seed] 写入菜单前检测到 no_wake 消费者已停用或卸载，跳过本次自动铺设');
    return { outcome: 'skipped', reason: '未装载支持 no_wake 的入站扩展' };
  }

  // ① 本地一次生效检查（零网络请求）
  const local = readAllState(dataRoot)[appId];
  if (local && local.version === 1) {
    return { outcome: 'already-seeded-local' };
  }

  // ①.5 确认本实例实际已装载且启用了支持 `no_wake` 的入站处理器；
  //      仅在未提供运行时 `isConsumerReady` 检查时才回退磁盘旧版 `switch-watch.mjs` 检查。
  if (typeof opts.isConsumerReady === 'function') {
    if (!opts.isConsumerReady()) {
      logger?.warn?.(
        `[menu-seed] 本实例未装载或已停用支持 no_wake 的入站扩展（如 switch-watch.mjs 已停用、缺失或升级后未重载），暂跳过自动铺设私聊默认开关`,
      );
      return { outcome: 'skipped', reason: '未装载支持 no_wake 的入站扩展' };
    }
  } else {
    const swCheck = hasOutdatedSwitchWatch(dataRoot);
    if (swCheck.outdated) {
      logger?.warn?.(
        `[menu-seed] 检测到旧版入站扩展 ${swCheck.file} 尚不支持 no_wake / silentOnly，暂跳过自动铺设私聊默认开关（请更新该文件并重启，届时将自动补齐）`,
      );
      return { outcome: 'skipped', reason: '旧版 switch-watch.mjs 不支持 no_wake / silentOnly' };
    }
  }

  // ② 拉取线上当前菜单
  let getRes: ApiResult<MenuResponse>;
  try {
    getRes = await api.getMenu();
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logger?.warn?.(`[menu-seed] appId=${appId} 读取私聊菜单异常（跳过本次自动配置）: ${reason}`);
    return { outcome: 'get-failed', reason };
  }
  if (isDisposed?.()) return { outcome: 'skipped', reason: '实例已卸载' };
  // PUT 前复查消费者就绪态（防止 GET 等待期间用户停用并重载了入站扩展）
  if (typeof opts.isConsumerReady === 'function' && !opts.isConsumerReady()) {
    logger?.warn?.('[menu-seed] 写入菜单前检测到 no_wake 消费者已停用或卸载，跳过本次自动铺设');
    return { outcome: 'skipped', reason: '未装载支持 no_wake 的入站扩展' };
  }

  if (!getRes || !getRes.ok) {
    const reason = (getRes && !getRes.ok && getRes.err?.human) || '读取失败';
    logger?.debug?.(`[menu-seed] appId=${appId} 读取私聊菜单失败（不覆盖、待下次重试）: ${reason}`);
    return { outcome: 'get-failed', reason };
  }

  const parsed = parseExistingMenuItems(getRes.data);
  if (!parsed.ok) {
    logger?.warn?.(`[menu-seed] appId=${appId} 私聊菜单结构异常（${parsed.reason}），跳过自动配置防覆盖`);
    return { outcome: 'get-failed', reason: parsed.reason };
  }

  const existing = parsed.items;

  // ③ 跨设备防重复：线上非空且已包含本插件配置的任一开关 ID ⇒ 认为已配置过，绝不重复追加
  if (existing.length > 0) {
    const existingIds = collectSwitchIds(existing);
    const hasSeededId = [...SEEDED_SWITCH_IDS].some((id) => existingIds.has(id));
    if (hasSeededId) {
      try {
        writeAppState(dataRoot, appId, {
          version: 1,
          status: 'already-present',
          seededAt: new Date().toISOString(),
          existingCount: existing.length,
        });
      } catch { /* 写标记失败不影响主链 */ }
      logger?.debug?.(`[menu-seed] appId=${appId} 线上私聊菜单已包含插件开关，跳过自动配置`);
      return { outcome: 'already-present', existingCount: existing.length };
    }
  }

  // ④ 容量检查：上限 10 项，已满则跳过并记录一次生效标记
  if (existing.length >= MAX_MENU_ITEMS) {
    try {
      writeAppState(dataRoot, appId, {
        version: 1,
        status: 'full',
        seededAt: new Date().toISOString(),
        existingCount: existing.length,
      });
    } catch { /* ignore */ }
    logger?.info?.(`[menu-seed] appId=${appId} 私聊菜单已满（${existing.length}/${MAX_MENU_ITEMS}），跳过自动配置默认开关`);
    return { outcome: 'full', existingCount: existing.length };
  }

  const slots = MAX_MENU_ITEMS - existing.length;
  const toAdd: MenuItem[] = DEFAULT_C2C_MENU_SWITCHES.slice(0, slots).map((it) => ({
    ...it,
    ...(it.switch ? { switch: { ...it.switch } } : {}),
  }));
  const merged: MenuItem[] = [...existing, ...toAdd];

  if (isDisposed?.()) return { outcome: 'skipped', reason: '实例已卸载' };
  // PUT 前复查消费者就绪态（防止 GET 等待期间用户停用并重载了入站扩展）
  if (typeof opts.isConsumerReady === 'function' && !opts.isConsumerReady()) {
    logger?.warn?.('[menu-seed] 写入菜单前检测到 no_wake 消费者已停用或卸载，跳过本次自动铺设');
    return { outcome: 'skipped', reason: '未装载支持 no_wake 的入站扩展' };
  }

  let putRes: ApiResult<{ version?: number }>;
  try {
    putRes = await api.updateMenu({ items: merged });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logger?.warn?.(`[menu-seed] appId=${appId} 写入默认私聊菜单异常: ${reason}`);
    return { outcome: 'put-failed', reason };
  }

  if (!putRes || !putRes.ok) {
    const reason = (putRes && !putRes.ok && putRes.err?.human) || '写入失败';
    logger?.warn?.(`[menu-seed] appId=${appId} 自动配置默认私聊菜单失败（不影响启动）: ${reason}`);
    return { outcome: 'put-failed', reason };
  }

  const addedIds = toAdd.map((it) => String(it.switch?.switch_id ?? ''));
  try {
    writeAppState(dataRoot, appId, {
      version: 1,
      status: 'seeded',
      seededAt: new Date().toISOString(),
      addedIds,
      existingCount: existing.length,
    });
  } catch (err) {
    logger?.warn?.(`[menu-seed] appId=${appId} 写本地状态标记失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  const names = toAdd.map((it) => `${it.name}(${it.switch?.switch_id ?? ''})`).join('、');
  logger?.info?.(`[menu-seed] 已为机器人自动配置私聊默认开关: ${names} (appId=${appId}, 原有=${existing.length}项, 现共=${merged.length}项)`);
  return { outcome: 'seeded', addedIds, existingCount: existing.length };
}

/**
 * 在机器人连接成功（`ready`）时调用：按 `appId` 单飞防并发，永不抛异常。
 */
export function maybeSeedDefaultPrivateMenu(opts: MaybeSeedMenuOpts): Promise<MenuSeedOutcome> {
  const appId = String(opts.appId ?? '').trim();
  if (!appId) return Promise.resolve({ outcome: 'skipped', reason: '缺少 appId' });
  const existing = inFlightByAppId.get(appId);
  if (existing) {
    // ★ 2026-12-18（PR #155 复审 Minor #6 + CodeRabbit）：保持同 appId 串行；
    //   若旧任务因旧实例卸载而跳过，或旧实例已卸载且任务未确认完成（get-failed / put-failed），
    //   且新调用方仍活跃，则用新调用方的客户端串行补跑一轮（先 GET，若旧 PUT 已生效自动按 ID 去重）。
    return existing.promise.then((prev) => {
      const oldDisposed = existing.isDisposed?.() === true;
      const unfinished = prev.outcome === 'skipped' || prev.outcome === 'get-failed' || prev.outcome === 'put-failed';
      if (unfinished && (oldDisposed || prev.reason === '实例已卸载') && !opts.isDisposed?.()) {
        return maybeSeedDefaultPrivateMenu(opts);
      }
      return prev;
    });
  }
  const entry: { promise: Promise<MenuSeedOutcome>; isDisposed?: () => boolean } = {
    isDisposed: opts.isDisposed,
    promise: Promise.resolve({ outcome: 'skipped', reason: 'init' }),
  };
  const p = runSeed(opts)
    .catch((err): MenuSeedOutcome => ({
      outcome: 'skipped',
      reason: err instanceof Error ? err.message : String(err),
    }))
    .finally(() => {
      if (inFlightByAppId.get(appId) === entry) inFlightByAppId.delete(appId);
    });
  entry.promise = p;
  inFlightByAppId.set(appId, entry);
  return p;
}
