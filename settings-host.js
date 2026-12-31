/**
 * qqbot-settings — host 半边: ①im-qqbot settings 命名空间经同源路由暴露给设置面板;
 * ②表情包图库管理 API(列表/缩略图/批量/导入), 与 dsh-qqbot 共享同进程 store 单例。
 * 仅 web profile 装配; 同源 fence 抄 modsearch。
 */
import { readFileSync, writeFileSync, appendFileSync, rmSync, mkdirSync, existsSync, readdirSync, statSync, chmodSync, cpSync, renameSync, createReadStream, createWriteStream, constants as fsConstants } from 'node:fs';
import { access } from 'node:fs/promises';
import { basename, extname, join, resolve, dirname, normalize, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';   // 懒加载 zlib（zstd 是 Node 22.15+ 才有，静态 import 会在老 Node 上直接炸）
import { spawn, execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
/** 合法机器人实例 ID 前缀（主 im-qqbot* + 历史 im-tg* 均识别；置于模块顶层避免首次 parsePatch TDZ） */
const BOT_ID_RE = /^im-(?:qqbot|tg)(-|$)/;
/** 官方 IM 组件包名与进程级单飞安装锁（模块顶层共享，防止多实例并发触发 dsh plugin add） */
const OFFICIAL_IM_BUNDLE_NAME = '@deepseek-ai/dsh-im-bundle';
const PROFILE_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
let officialImInstallInFlight = null;
import { getStickerStore } from '@zaofan/dsh-qqbot/sticker-store';
import { getScheduleStore, findScheduleStoreByNs } from '@zaofan/dsh-qqbot/schedule-store';
import {
  getSessionPrompt,
  setSessionPrompt,
  clearSessionPrompt,
  listSessionPrompts,
  SESSION_PROMPT_MAX_CHARS,
} from '@zaofan/dsh-qqbot/session-prompt-store';
import {
  getSlimChoice,
  setSlimChoice,
  clearSlimChoice,
  readSlimChoiceFile,
  slimChoiceFile,
} from '@zaofan/dsh-qqbot/slim-choice-store';

/**
 * 根据 workspaceRegistry 与会话 ID 集合反查工作区主目录路径（DSH 0.4.0+）。
 * 使用 WorkspaceEntity.accounts() / sessionIds + defaultEnvironmentId + environments.mainDirectory。
 */
export function resolveWorkspacePathFromRegistry(reg, sidSet) {
  if (!reg || typeof reg.list !== 'function' || !sidSet || !sidSet.size) return '';
  const all = reg.list() || [];
  const hit = all.find((w) => {
    if (!w) return false;
    // DSH 0.4.0+：WorkspaceEntity.sessionIds 会过滤未进索引的会话，优先用 accounts() 查完整持久化列表
    if (typeof w.accounts === 'function') {
      for (const s of sidSet) {
        try {
          if (w.accounts(String(s))) return true;
        } catch { /* 异常时继续回退检查公开数组 */ }
      }
    }
    if (Array.isArray(w.sessionIds) && w.sessionIds.some((s) => sidSet.has(String(s)))) return true;
    const recordIds = w.record && Array.isArray(w.record.sessionIds) ? w.record.sessionIds : [];
    return recordIds.some((s) => sidSet.has(String(s)));
  });
  if (!hit) return '';
  const envId = hit.defaultEnvironmentId || (hit.record && hit.record.defaultEnvironmentId);
  if (envId && reg.environments && typeof reg.environments.mainDirectory === 'function') {
    try {
      const mainDir = reg.environments.mainDirectory(envId);
      if (mainDir) return String(mainDir);
    } catch { /* 异常 envId 返回空串交由上层 zstd/解码路径兜底 */ }
  }
  return '';
}

export const name = 'qqbot-settings';
/**
 * 服务依赖(2026-09-10 排查修复): 只声明必备的 settings/webServer。
 * ⚠️ 曾声明 ['settings','webServer','agentPresets'] —— cordis 对 inject 声明的服务是
 *    「等齐才调用 apply」语义: 若宿主未提供 agentPresets, 桥的 apply 永远不被调用,
 *    所有 /api/qqbot-settings/* 路由都不会注册(实测表现为全部 404, 面板显示「无账号」)。
 *    agentPresets 现改为可选: apply 内使用时判空降级(缺失时该路由返回 500 提示)。
 */
export const inject = ['settings', 'webServer'];

const NS = 'im-qqbot';
/**
 * 定位宿主 profile 根(账号实例 patch 所在)。优先代码位置(实体安装: 包根上溯 3 级 = profile 根,
 * 上溯层级在单包合并时已按包根位置修正); 若该位置没有 cordis.patch.yml(link/symlink 安装时
 * 本文件被从源码目录加载), 则扫描 ~/.dsh/profiles/* 找装着 @zaofan/dsh-qqbot 的 profile。
 */
function resolveProfileRoot() {
  // 2026-10-20 修(GitHub issue #14): 生成式安装(dsh-market / DSH Desktop)下,
  //   "包根上溯 3 级"得到的是 profiles/.generations/live/<pkg>, 不是 profile 根;
  //   且 Desktop 的 DSH_HOME 在 %APPDATA%dsh-desktopharness, 原兜底写死 ~/.dsh 扫不到。
  //   → 显式环境变量 > 代码位置 > .generations 反推 > 多 home 扫描。
  for (const k of ['DSH_PROFILE_DIR', 'DSH_PROFILE_ROOT']) {
    const v = (process.env[k] ?? '').trim();
    if (v) { try { if (existsSync(join(v, 'cordis.patch.yml'))) return v; } catch { /* 下一个 */ } }
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const byLocation = resolve(here, '..', '..', '..');
  try {
    if (existsSync(join(byLocation, 'cordis.patch.yml'))) return byLocation;
  } catch { /* 继续扫描 */ }
  const roots = [];
  try {
    let cur = here;
    for (let n = 0; n < 12; n++) {
      cur = dirname(cur);
      if (basename(cur) === '.generations') { roots.push(dirname(cur)); break; }
    }
  } catch { /* ignore */ }
  const homeEnv = (process.env.DSH_HOME ?? '').trim();
  if (homeEnv) roots.push(join(homeEnv, 'profiles'));
  roots.push(join(homedir(), '.dsh', 'profiles'));
  for (const base of roots) {
    try {
      for (const name of readdirSync(base)) {
        const prof = resolve(base, name);
        try {
          if (!statSync(prof).isDirectory()) continue;
        } catch { continue; }
        try {
          if (existsSync(join(prof, 'cordis.patch.yml'))) return prof;
        } catch { /* 走下一判据 */ }
        try {
          if (existsSync(join(prof, 'node_modules', '@zaofan', 'dsh-qqbot'))) return prof;
        } catch { /* 走下一判据 */ }
        try {
          const pkg = JSON.parse(readFileSync(join(prof, 'package.json'), 'utf8'));
          const blob = JSON.stringify(pkg.dsh?.profile?.bundles ?? []) + JSON.stringify(pkg.dependencies ?? {});
          if (blob.includes('@zaofan/dsh-qqbot')) return prof;
        } catch { /* 无 package.json, 跳过 */ }
      }
    } catch { /* 该 profiles 根不存在 */ }
  }
  return byLocation;
}
const PROFILE_ROOT = resolveProfileRoot();
/**
 * 本插件自身的版本号（读包根 package.json）。
 * 2026-10-25 主人要求：面板上要能直接看到当前装的 qqbot 插件版本 ——
 * 之前只能靠 npm/github 记录去猜，出问题时对不上版本。
 * 读不到就空串，前端显示 "—"，绝不影响面板其他部分。
 */
const PLUGIN_VERSION = (() => {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const j = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'));
    return String(j.version || '');
  } catch { return ''; }
})();

/**
 * 语义化版本比较（只比前 3 段，容忍 'v' 前缀与 -beta 之类的尾巴）。
 * @returns a<b → -1，a===b → 0，a>b → 1；任一侧空串 → 0（视为不比较）
 */
function cmpVer(a, b) {
  const norm = (v) => String(v || '').replace(/^v/i, '').split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  const pa = norm(a); const pb = norm(b);
  if (!String(a || '') || !String(b || '')) return 0;
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** cordis.patch.yml = 宿主插件装配文件(账号实例声明处; 改它需重启 dsh 生效) */
const PATCH_FILE = join(PROFILE_ROOT, 'cordis.patch.yml');

/** dsh 家目录(与宿主保持一致: 优先环境变量 DSH_HOME, 否则回落 ~/.dsh) */
const DSH_HOME_DIR = ((process.env.DSH_HOME ?? '').trim()) || join(homedir(), '.dsh');
/** agent 预设根目录 —— ⚠️ 仅 ≤0.1.6 的**旧机制**(每预设一个子目录, 目录名=预设 id)。
 *  dsh 0.1.7 起预设改为「profile 配置里的声明行」(@deepseek-ai/dsh-agent-preset),
 *  既没有目录、也没有写接口, 所以这里只作为旧版回落路径保留。 */
const PRESET_ROOT = join(DSH_HOME_DIR, '.agent-presets');
/** 复制预设时排除的备份/压缩类文件(不把主人的隐私压缩包带进新预设) */
const COPY_SKIP = /\.(rar|zip|7z|bak|tmp|log|diag)$/i;
/** 预设 id 校验: 文件夹命名规范(字母数字开头, 允许 - _) */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** 同源回环 fence: 仅本机 loopback + 同源/无 Origin 放行 */
/**
 * 规范化 host：'1.2.3.4:8443' / 'http://a.b' / 'a.b' → 'a.b:8443' 或 'a.b'
 * 解析失败就原样小写返回，让比较退化成字符串相等。
 */
function normHost(v) {
  const t = String(v || '').trim().toLowerCase();
  if (!t) return '';
  try { return new URL(t.includes('://') ? t : `http://${t}`).host; } catch { return t; }
}

/**
 * 宿主 dsh web 的 --trusted-host 白名单（issue #22）
 *
 * 为什么读 process.argv：插件与 dsh web **同进程**，宿主已经用它放行了远程访问，
 * 插件这边再自己维护一套 loopback 判断就会两边策略打架 —— 反代场景下
 * Caddy 保留原始 Host（如 example.com:8443），插件一律 403 而宿主放行。
 *
 * 支持两种写法：
 *   --trusted-host a.com:8443 b.com      （一个参数跟多个值，遇到 - 开头结束）
 *   --trusted-host=a.com:8443
 */
let TRUSTED_HOST_CACHE;
function trustedHostList() {
  if (TRUSTED_HOST_CACHE !== undefined) return TRUSTED_HOST_CACHE;
  const set = new Set();
  const argv = process.argv || [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (typeof a !== 'string') continue;
    if (a === '--trusted-host') {
      for (let j = i + 1; j < argv.length; j++) {
        const v = argv[j];
        if (typeof v !== 'string' || !v || v.startsWith('-')) break;
        const n = normHost(v);
        if (n) set.add(n);
      }
    } else if (a.startsWith('--trusted-host=')) {
      const n = normHost(a.slice('--trusted-host='.length));
      if (n) set.add(n);
    }
  }
  TRUSTED_HOST_CACHE = set;
  return set;
}

/** 请求的 host 是否命中 --trusted-host 白名单（带端口精确比；不带端口则比 hostname） */
function hostAllowed(host, hostname) {
  const list = trustedHostList();
  if (!list.size) return false;
  for (const t of list) {
    if (t === host) return true;
    if (!t.includes(':')) {
      try { if (new URL(`http://${t}`).hostname === hostname) return true; } catch { /* 忽略 */ }
    }
  }
  return false;
}

function isTrusted(req) {
  const h = req.headers?.host;
  if (typeof h !== 'string') return false;
  let hostname;
  try { hostname = new URL(`http://${h}`).hostname; } catch { return false; }
  const loopback = /^(\[::1\]|localhost|127(\.\d{1,3}){3})$/.test(hostname);
  // ★ 2026-10-26（issue #22）：loopback ∪ 宿主 --trusted-host 白名单
  if (!loopback && !hostAllowed(String(h).toLowerCase(), hostname)) return false;
  if (req.headers?.['sec-fetch-site'] === 'cross-site') return false;
  const o = req.headers?.origin;
  if (o === undefined) return true;
  try { return new URL(o).host === req.headers.host; } catch { return false; }
}

function writeJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 8 * 1024 * 1024) return undefined;
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return undefined; }
}

/** 读命名空间当前解析值 + revision(redact 防密钥外泄) */
/**
 * 兜底：从 profile 的 cordis.patch.yml 里读某个 entry 的 config（2026-09-23 适配 dsh 0.1.7）。
 *
 * 背景：0.1.7 把设置机制换成了「从 profile 里插件条目的 config schema 推导」，
 * 注册入口 `installSection` 已移除 → 插件静默降级后 `describe()` 里不再有本实例的 ns，
 * 于是 /read 返回 {value:undefined,revision:undefined}（JSON 序列化后正好是 {}），
 * 前端就显示"读取失败: {}"。
 *
 * 这里只做「块级 + 简单标量」提取（不整文件 YAML 解析，因为含 !!js 标签）：
 * 找 `- id: <entryId>` 块的 `config:` 子树，逐行取标量，跳过 !!js 与嵌套子块；
 * secret 类字段按宿主 describe(redactSecrets) 的口径打码。
 */
function readEntryConfigFromPatch(entryId, opts) {
  try {
    if (!existsSync(PATCH_FILE)) return null;
    const lines = readFileSync(PATCH_FILE, 'utf8').split(/\r\n|\n/);
    const esc = String(entryId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const headRe = new RegExp('^\\s*-\\s*id:\\s*[\'"]?' + esc + '[\'"]?\\s*$');
    const start = lines.findIndex((l) => headRe.test(l));
    if (start < 0) return null;
    const headIndent = (lines[start].match(/^\s*/) || [''])[0].length;
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
      const ind = (lines[i].match(/^\s*/) || [''])[0].length;
      if (/- /.test(lines[i]) && ind <= headIndent) { end = i; break; }
    }
    const block = lines.slice(start + 1, end);
    const ci = block.findIndex((l) => /^\s*config:\s*$/.test(l));
    if (ci < 0) return null;
    const cfgIndent = (block[ci].match(/^\s*/) || [''])[0].length;
    const out = {};
    const parseScalar = (v) => {
      const s = String(v).trim().replace(/^['"]|['"]$/g, '');
      if (s === 'true') return true;
      if (s === 'false') return false;
      if (s === 'null' || s === '~') return null;
      if (/^-?\d+$/.test(s)) return Number(s);
      return s;
    };
    // 递归解析（2026-09-24：之前只取一层，groupAdmin 这类嵌套对象的子字段全被跳过 →
    // 前端读回来是 undefined，勾选后"保存了却跳回去"）
    const parseBlock = (from, to, indent) => {
      const obj = {};
      for (let i = from; i < to; i++) {
        const raw = block[i];
        if (!raw.trim() || /^\s*#/.test(raw)) continue;
        if (((raw.match(/^\s*/) || [''])[0]).length !== indent) continue;
        const m = /^\s*([A-Za-z0-9_-]+):\s*(.*)$/.exec(raw);
        if (!m) continue;
        const key = m[1];
        const rest = m[2].trim();
        let subEnd = i + 1;
        while (subEnd < to) {
          const l = block[subEnd];
          if (l.trim() && ((l.match(/^\s*/) || [''])[0]).length <= indent) break;
          subEnd++;
        }
        if (rest === '') {
          const inner = block.slice(i + 1, subEnd);
          if (inner.some((l) => /^\s*-\s/.test(l))) {
            const arr = [];
            for (const l of inner) {
              const am = /^\s*-\s*(.*)$/.exec(l);
              if (am && am[1].trim()) arr.push(parseScalar(am[1]));
            }
            obj[key] = arr;
          } else {
            obj[key] = parseBlock(i + 1, subEnd, indent + 2);
          }
        } else if (rest === '[]') {
          obj[key] = [];
        } else if (rest.startsWith('!!js')) {
          obj[key] = rest;                                  // 表达式：原样返回（前端只读展示）
        } else {
          obj[key] = parseScalar(rest);
        }
        i = subEnd - 1;
      }
      return obj;
    };
    const parsed = parseBlock(ci + 1, block.length, cfgIndent + 2);
    if (!opts || opts.redact !== false) {
      const redact = (o) => {
        if (!o || typeof o !== 'object') return o;
        for (const k of Object.keys(o)) {
          if (/secret|token|password|_key$/i.test(k)) o[k] = '__REDACTED__';
          else if (o[k] && typeof o[k] === 'object') redact(o[k]);
        }
        return o;
      };
      redact(parsed);
    }
    for (const [k, v] of Object.entries(parsed)) out[k] = v;
    return Object.keys(out).length ? out : null;
  } catch { return null; }
}
/** 仅服务端内部使用的未脱敏 telegramHost 嵌套配置读取（优先宿主 describe，回退 patch，绝不回传前端明文） */
function readRawTelegramHostFromConfig(settings, ns, fallbackEntryId) {
  const target = ns || NS;
  try {
    const list = settings?.describe?.({ redactSecrets: false }) || [];
    const hit = list.find((x) => x && x.ns === target);
    if (hit?.value?.telegramHost && typeof hit.value.telegramHost === 'object') {
      return hit.value.telegramHost;
    }
  } catch { /* fallback to patch */ }
  const patchKeys = [target, ...(fallbackEntryId && fallbackEntryId !== target ? [String(fallbackEntryId)] : [])];
  for (const pk of patchKeys) {
    try {
      const raw = readEntryConfigFromPatch(pk, { redact: false });
      if (raw?.telegramHost && typeof raw.telegramHost === 'object') return raw.telegramHost;
    } catch { /* ignore */ }
  }
  return undefined;
}
function isMaskedSecret(val) {
  const s = String(val ?? '').trim();
  return !s || s === SECRET_MASK || s === '__REDACTED__';
}
/** 仅在代理 URL 包含认证密码时将其掩码为 SECRET_MASK，无账密的本地代理（如 http://127.0.0.1:29290）原样返回便于编辑 */
function maskProxyUrlForUi(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (!u.password) return s;
    const proto = u.protocol;
    const user = u.username ? `${u.username}:${SECRET_MASK}@` : `:${SECRET_MASK}@`;
    const host = u.hostname.includes(':') && !u.hostname.startsWith('[') ? `[${u.hostname}]` : u.hostname;
    const port = u.port ? `:${u.port}` : '';
    return `${proto}//${user}${host}${port}`;
  } catch {
    return s.includes('@') ? SECRET_MASK : s;
  }
}
/** 保存/测试时，若入参代理密码为掩码且与原代理的协议/主机/端口/用户名一致，则回填服务端已存密码 */
function restoreMaskedProxyUrl(incoming, prevRaw) {
  const s = String(incoming ?? '').trim();
  if (!s) return '';
  if (s === SECRET_MASK || s === '__REDACTED__') return String(prevRaw ?? '').trim();
  try {
    const u = new URL(s);
    let pass = '';
    try { pass = decodeURIComponent(u.password); } catch { pass = u.password; }
    if (pass === SECRET_MASK || pass === '__REDACTED__') {
      const p = String(prevRaw ?? '').trim();
      if (p) {
        const pu = new URL(p);
        if (
          pu.protocol.toLowerCase() === u.protocol.toLowerCase()
          && pu.hostname.toLowerCase() === u.hostname.toLowerCase()
          && pu.port === u.port
          && pu.username === u.username
        ) {
          return p;
        }
      }
      // 无法匹配原代理时剥掉掩码密码，绝不把 '********' 当真实密码写盘
      u.password = '';
      return u.toString().replace(/\/$/, '');
    }
  } catch { /* keep as-is for downstream validator */ }
  return s;
}
/** 读一个实例的配置视图；宿主 describe 拿不到时回落到 profile patch。 */
function viewOf(settings, ns) {
  const target = ns || NS;
  let list = [];
  try { list = settings.describe({ redactSecrets: true }) || []; } catch { list = []; }
  const d = list.find((x) => x.ns === target);
  if (d) return { value: d.value, revision: d.revision };
  const fb = readEntryConfigFromPatch(target);
  // revision 用 -1 标记"兜底视图、没有乐观锁基线"（/update 见负数就跳过 expectedRevision）
  if (fb) return { value: fb, revision: -1 };
  return { value: undefined, revision: undefined };
}

/**
 * ── 插件自有设置存储（2026-09-24）──
 *
 * 为什么不再写 profile 的 `cordis.patch.yml`：
 *   ① 0.1.7 下写 patch 会被宿主当**热更新**提交 → 插件重新 apply → 本插件启动时若凭据无效会再写
 *      → 自反馈闭环（实测把 dsh 启动刷死、无限弹二维码）；
 *   ② 手拼 YAML 保不住字段类型（实测 appId 写成裸数字、owners 空数组写成空串 → 宿主 schema 校验失败）；
 *   ③ 不支持"新增键"（groupAdmin.pollJoinRequests 这类写不进去）。
 *
 * 改用插件自己的 JSON 存储：不触发任何热更新、JSON 天生有类型、随便加键，
 * 而且**用户不需要手改任何配置文件**（可视化的初衷）。
 * 位置：{DSH_HOME}/qqbot-settings/<instanceNs>.json
 */
const OWN_SETTINGS_DIR = join(DSH_HOME_DIR, 'qqbot-settings');
/** appSecret 的回显掩码：前端看到它 / 空值 = 保留原值（不覆盖）。
 *  2026-10-25 提到模块级：/read 与 /accounts 都要用。 */
const SECRET_MASK = '********';

/**
 * 路径按 profile 隔离（2026-10-11；规则必须与 `src/features/ns-guard.ts` 的 `nsPathsOf()` 保持一致，改一处同步另一处）：
 *   新布局 `{DSH_HOME}/qqbot-settings/<profile>/<ns>.json` —— 各 profile 各一份，**同一个 ns 也不再互相覆盖**；
 *   老布局 `{DSH_HOME}/qqbot-settings/<ns>.json`            —— 所有 profile 共用（就是本次踩坑的根源），仅作读取兜底。
 * 读：新路径优先 → 老路径兜底（老数据不丢）；写：一律写新路径 —— 读取已兜底到老文件，首次保存天然是
 * "老内容 + 本次改动"，等于**自动搬家**。
 *
 * ⚠️ profile 名（2026-10-12 修）：**不能只读 `process.env.DSH_PROFILE`**。宿主不会把 profile 名放进
 * 自己的环境变量 —— DSH 是通过 `ctx.get('profileContext').name` 提供的，`DSH_PROFILE` 只在
 * **每次 shell / 工具调用**时由 harness 临时注入（见 `@deepseek-ai/dsh-shell-env`）。于是这里永远拿到空
 * → 永远落 `_default/`，"各 profile 各一份"形同虚设（实测 `writer.json` 记的是 `"profile": "unknown"`）。
 * 现在与 `src/shared/utils.ts` 的 `resolveProfileName()` **同规则**：环境变量 → `PROFILE_ROOT` 目录名
 * （要求其父目录名为 `profiles`，挡住源码 checkout 目录）→ 落 `_default`。改一处务必同步另一处。
 */
function resolveProfileName() {
  // ── 按维护手册 §「profile 定位的正解：回写环境变量，别改推断逻辑」 ──
  //    宿主的 profileContext 是权威答案，src/index.ts 的 apply() 已经把它回写到：
  //      process.env.DSH_PROFILE / DSH_PROFILE_DIR
  //      globalThis.__dshProfileName / __dshProfileContext
  //    这里只要**读**它，别自己猜路径。

  // ① 环境变量（apply 阶段回写，最直接）
  const env = String(process.env.DSH_PROFILE || '').trim();
  if (env) return env;

  // ② apply() 落下的全局变量 —— **这是关键补的一层**：
  //    settings-host.js 有可能在 apply() 之前就被加载（模块顶层求值），
  //    那时环境变量还没回写；但真正用到 profile 名是在请求处理阶段（惰性化后），
  //    那时 __dshProfileName 早就有了。
  try {
    const g = globalThis.__dshProfileName;
    if (typeof g === 'string' && g.trim()) return g.trim();
  } catch { /* 下一层 */ }

  // ③ 老宿主没有 profileContext 服务 → 只能从 PROFILE_ROOT 目录名反推
  try {
    if (basename(dirname(PROFILE_ROOT)) === 'profiles') {
      const n = basename(PROFILE_ROOT);
      if (n && n !== 'profiles') return n;
    }
  } catch { /* 放弃 */ }

  return '';
}
/**
 * 当前 profile 对应的存档子目录名。
 *
 * ⚠️ 2026-10-25 修 issue #20：原来是个**模块顶层求值的 const** ——
 *   Desktop 宿主在模块加载那一刻还没往环境里放 DSH_PROFILE，
 *   算出来就是 `_default`，之后永不重算 ⇒ 读 qqbot-settings/_default/xxx.json
 *   （真实存档在 qqbot-settings/desktop/xxx.json）⇒ 凭据读不到 ⇒ nsBot() null。
 *   改成每次调用时现算（开销是几次字符串/目录读，API 请求级，可忽略）。
 */
function nsProfileDir() {
  // 惰性求值（issue #20 的核心修复）：原来这是个模块顶层 const，
  // 算的时候 apply() 还没回写 DSH_PROFILE → 永远落 _default。
  const n = String(resolveProfileName()).trim().replace(/[^A-Za-z0-9_-]/g, '_');
  if (n) return n;
  return '_default';
}
function safeNsOf(ns) {
  return String(ns || NS).replace(/[^A-Za-z0-9_-]/g, '_') || 'im-qqbot';
}
function ownSettingsDir(ns) {
  return join(OWN_SETTINGS_DIR, nsProfileDir(ns));
}
function ownSettingsPath(ns) {
  return join(ownSettingsDir(ns), safeNsOf(ns) + '.json');
}
function legacySettingsPath(ns) {
  return join(OWN_SETTINGS_DIR, safeNsOf(ns) + '.json');
}
/**
 * ownSettings 读取缓存（Batch 3.5）。
 *
 * `readOwnSettings` 在面板轮询/`nsBot`/群列表等路径上被高频调用，每次都要
 * `existsSync + readFileSync + JSON.parse` 两个候选路径（新路径优先、老路径兜底）。
 * 按 `mtimeMs:size` 指纹缓存后，文件没变就直接返回。
 *
 * ⚠️ 三个坑：
 *   ① **命中必须返回深拷贝** —— `saveInstances` 里有
 *      `Object.assign(readOwnSettings(nsKey), ownKv)` / `cur.appId = …` 这种**原地改返回值**的写法，
 *      直接返回缓存引用会被永久改脏（尤其 NS_CONFLICT / 写盘失败时）。
 *   ② **缓存键必须用解析后的真实路径** —— `nsProfileDir()` 是惰性求值、还有 [新路径, 老路径] 回退，
 *      只拿 `ns` 做键会把"同一个 ns 在不同 profile 下的槽位"混成一个。
 *   ③ **必须按 cacheKey 分桶（Map），不能单槽** —— 评审 Major：配了 ≥2 个账号时，
 *      `bcTick` / `/accounts` / `join-summary` 轮询会互相顶掉，单槽缓存等于白加（0% 命中）。
 */
const ownSettingsCache = new Map();   // cacheKey -> { stamp, value }
const OWN_CACHE_MAX = 64;
function deepCloneJson(v) {
  return JSON.parse(JSON.stringify(v));
}
function ownCacheKeyOf(ns) {
  return [ownSettingsPath(ns), legacySettingsPath(ns)].join('\u0000');
}
/** 写缓存 + 上限淘汰（空结果也走这里 —— 否则探测性的 missing-ns 会让 Map 无限涨） */
function setOwnCache(cacheKey, entry) {
  // LRU 顺序：命中先把旧项删掉再插，淘汰时才是"最久没写过"的
  if (ownSettingsCache.has(cacheKey)) ownSettingsCache.delete(cacheKey);
  ownSettingsCache.set(cacheKey, entry);
  // ★ 评审 Minor：用 while 而不是 if，任何情况下都不会超过上限
  while (ownSettingsCache.size > OWN_CACHE_MAX) {
    const oldest = ownSettingsCache.keys().next().value;
    if (oldest === undefined) break;
    ownSettingsCache.delete(oldest);
  }
}
function readOwnSettings(ns) {
  const paths = [ownSettingsPath(ns), legacySettingsPath(ns)];   // 新优先 → 老兜底
  const cacheKey = ownCacheKeyOf(ns);
  // ① 命中：只校验**缓存来源的那个路径**的指纹 —— 缓存值和指纹必须来自同一次观察，
  //    否则"主文件在统计时存在、检查时缺失"会让旧路径内容挂到主文件指纹下（评审 Minor）。
  const hit = ownSettingsCache.get(cacheKey);
  if (hit) {
    // ★ 评审 Minor：命中时还要确认**更高优先级的候选路径仍然不存在**。
    //   原来只校验来源文件指纹 —— 首次读的是 legacy 老路径，之后新路径文件出现了
    //   （例如 `/outmode silent` 在 settings.update 失败时会建新路径文件），缓存照样命中，
    //   面板仍显示旧模式、后续 /update 还会把旧值写回新文件。
    if (!hit.path) {
      // 空结果缓存：只有所有候选路径仍不存在才命中
      if (!paths.some((p2) => existsSync(p2))) return deepCloneJson(hit.value);
    } else {
      const idx = paths.indexOf(hit.path);
      let priorityOk = true;
      for (let i = 0; i < (idx < 0 ? paths.length : idx); i += 1) {
        if (existsSync(paths[i])) { priorityOk = false; break; }
      }
      if (priorityOk) {
        let stamp = '';
        try {
          const st = statSync(hit.path);
          stamp = `${st.mtimeMs}:${st.size}`;
        } catch { stamp = ''; }
        if (stamp === hit.stamp) return deepCloneJson(hit.value);
      }
    }
  }
  // ② 未命中：按实际命中的路径读，指纹用**同一次 stat**
  for (const p of paths) {
    try {
      const st = statSync(p);
      const o = JSON.parse(readFileSync(p, 'utf8'));
      if (o && typeof o === 'object') {
        setOwnCache(cacheKey, { path: p, stamp: `${st.mtimeMs}:${st.size}`, value: o });
        return deepCloneJson(o);
      }
    } catch { /* ENOENT / 解析失败 → 下一个 */ }
  }
  // ③ 只有"所有候选路径都确实不存在"才缓存空结果（path 用 '' 标记"两个都没有"）
  if (!paths.some((p2) => existsSync(p2))) {
    setOwnCache(cacheKey, { path: '', stamp: '', value: {} });
  }
  return {};
}
/**
 * 写入者指纹（2026-10-11）：`<ns>.writer.json` 记「这个设置槽是哪个 profile 在写」。
 *
 * 起因（主人实测）：web 与 desktop 两个 profile 挂了**同一个 settingsNs**，于是共用
 * `{DSH_HOME}/qqbot-settings/<ns>.json` —— 谁最后保存谁生效，凭据(appId/appSecret)/preset/cwd
 * 一起被换掉（web 的配置被 desktop 顶替，紧接着 QQ 连接也被顶掉、收不到消息）。
 *
 * 指纹放**单独文件**而不塞进设置 JSON：配置结构保持干净，前端无感。
 * 规则：槽里已记着"别的 profile"、而本实例在另一个 profile → **拒绝静默覆盖**（抛 NS_CONFLICT）。
 * 想强行接管：删掉 `<ns>.writer.json` 再保存，或干脆给其中一个 profile 换 settingsNs。
 */
function nsWriterPath(ns) {
  return ownSettingsPath(ns).replace(/\.json$/, '.writer.json');
}
function readNsWriter(ns) {
  try {
    const p = nsWriterPath(ns);
    if (!existsSync(p)) return null;
    const o = JSON.parse(readFileSync(p, 'utf8'));
    return o && typeof o === 'object' ? o : null;
  } catch { return null; }
}
function myProfileName() {
  // 2026-10-12：改用 resolveProfileName()（同规则见其定义处注释）——
  // 原来只读 process.env.DSH_PROFILE，宿主里永远是空 → 指纹恒为 "unknown" → NS_CONFLICT 拦截永久失效。
  return resolveProfileName() || 'unknown';
}
/** 该设置槽是否正被**别的** profile 占用（供 /read 与 /update 共用） */
function nsConflictOf(ns) {
  const prev = readNsWriter(ns);
  const me = myProfileName();
  if (!prev || !prev.profile) return null;
  if (prev.profile === 'unknown' || me === 'unknown' || prev.profile === me) return null;
  return { prev: String(prev.profile), me };
}
function writeOwnSettings(ns, obj) {
  const p = ownSettingsPath(ns);
  const me = myProfileName();
  const conflict = nsConflictOf(ns);
  if (conflict) {
    const err = new Error(
      `设置槽 "${ns}" 已被 profile "${conflict.prev}" 占用，而本实例在 profile "${conflict.me}"：` +
      `两个 profile 共用同一个 settingsNs 会互相覆盖（凭据/preset/cwd 一起被换）。` +
      `修法：给其中一个 profile 换 settingsNs（如 "${ns}-${conflict.me}"）；` +
      `确实要让本 profile 接管，就先删掉 ${nsWriterPath(ns)} 再保存。`,
    );
    err.code = 'NS_CONFLICT';
    throw err;
  }
  try { mkdirSync(ownSettingsDir(ns), { recursive: true }); } catch { /* ignore */ }
  try { if (existsSync(p)) writeFileSync(p + '.bak-' + Date.now(), readFileSync(p)); } catch { /* 备份失败不阻塞 */ }
  // 原子写盘（先写同目录临时文件再 rename 替换），避免部分写入失败破坏原文件
  const tmpFile = `${p}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    writeFileSync(tmpFile, JSON.stringify(obj, null, 2), 'utf8');
    renameSync(tmpFile, p);
  } catch (writeErr) {
    try { if (existsSync(tmpFile)) rmSync(tmpFile, { force: true }); } catch { /* ignore */ }
    throw writeErr;
  }
  // ★ Batch 3.5：写盘后主动失效读取缓存 —— Windows 上同毫秒同字节的改写会让 `mtimeMs:size`
  //   指纹撞车（缓存以为没变，继续返回旧值），主动清掉最稳。
  try { ownSettingsCache.delete(ownCacheKeyOf(ns)); } catch { /* ignore */ }
  try { writeFileSync(nsWriterPath(ns), JSON.stringify({ profile: me, at: Date.now(), file: p }, null, 2), 'utf8'); } catch { /* 指纹写失败不阻塞 */ }
  return p;
}
/** 深合并一层（够用：本插件嵌套只到 groupAdmin / sticker.gates 这一层）。 */
function mergeDeepOne(cur, patch) {
  const out = Object.assign({}, cur);
  for (const [k, v] of Object.entries(patch || {})) {
    // ★ M15：防御原型链污染（HTTP body.patch 直接进入此处）
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (v === undefined) continue;
    if (v === '__REDACTED__') continue;   // 脱敏占位符绝不写回
    // ★ issue #21：/read 回显的掩码 '********' 也是"未修改"，绝不能当真实值写回。
    if (v === SECRET_MASK) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const base = (out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) ? out[k] : {};
      // ★ M15：即使 out[k] 原先不存在，也递归过 mergeDeepOne({}, v)，剥掉嵌套 SECRET_MASK/__REDACTED__ 并过滤危险键
      out[k] = mergeDeepOne(base, v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** 按 (条目, **所属映射**, 键名) 去掉重复键，保留**最后一次**出现（YAML 语义）。
 *  2026-09-24 兜底：写 patch 前必跑。重复键会让宿主的 YAML 严格解析直接抛错
 *  （YAMLException: duplicated mapping key）→ dsh 完全启动不了。
 *
 *  ⚠️ 2026-10-09 修：旧签名是 `条目id + 缩进长度 + 键名`，而"同一 `- id:` 块内的同一
 *  缩进"**不等于**"同一个映射"——并列的两个子映射只要共用键名，前一个的键就会被整段
 *  删掉。实测 profile patch 里的两个典型形状都会被写坏：
 *    · `presets.read-only` / `presets.workspace-write`（键名 sandbox/approval 相同）
 *      → 前两个只剩空值，只有最后一个 danger-full-access 还留着键；
 *    · `perModel` 下两个模型的 pin（键名 upstreams/exclude/pinMode 相同）
 *      → 第一个模型的键被删，留下一个裸列表。
 *  后果不是"启动不了"，而是更隐蔽的**该行配置校验失败、被宿主静默跳过**：
 *  例如 `@deepseek-ai/dsh-permission-presets` 的 presets 缺必填 sandbox ⇒ 权限预设
 *  服务不注册（面板报 permissionPresets 不可用），`dsh-cline-pass` 的 perModel 期望对象
 *  却拿到列表 ⇒ 面板路由 404。设置页每保存一次账号就复现一次。
 *
 *  现在的签名带上**父键路径**（缩进栈）：只有真正同一个映射里的同名键才算重复，
 *  与 YAML 的 `duplicated mapping key` 判定一致。同时修两处漏判：
 *    · 键名不再限定 `[A-Za-z0-9_-]` —— `cline-pass/deepseek-v4.1-flash:` 这种含 `/` `.`
 *      的键原来被当成"非键行"，它下面的键就失去了父级，仍会被误删；
 *    · 块标量（`section: |`）的正文按缩进跳过，不会被当成键参与判重。 */
export function dedupeYamlKeys(text) {
  const lines = String(text).split(/\r?\n/);
  const seen = new Map(); const keep = new Array(lines.length).fill(true);
  let cur = '';
  const stack = [];           // 打开的父键路径: [{ indent, key }]
  let blockIndent = -1;       // ≥0 = 正在跳过某个块标量的正文
  let listSeq = 0;            // ★ 列表项序号（issue #11 修①）—— 必须在循环外，循环内会被逐行重置
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const blank = l.trim() === '';
    const indent = blank ? -1 : l.length - l.trimStart().length;
    // 块标量正文: 比键更深的行全部跳过, 直到缩进回到键这一层。
    if (blockIndent >= 0) {
      if (blank || indent > blockIndent) continue;
      blockIndent = -1;
    }
    if (blank || l.trimStart().startsWith('#')) continue;
    const mId = /^(\s*)-\s*id:\s*(\S+)\s*$/.exec(l);
    if (mId) { cur = mId[2]; seen.clear(); stack.length = 0; continue; }

    // ★★ 2026-10-16（issue #11 / tyjianxianyu 报，本机已复现并验证）★★
    //   修①：**列表项必须压栈**。YAML 里 `- provider: buddy` 的每个 item 都是**独立节点**，
    //   原来这里把 `-` 开头的行直接放过去、不压栈 ⇒ 它下面的子键（如 `model: A`）会挂到
    //   **上一个 item 的父级**上 ⇒ 两个 item 的同名子键拿到**同一个签名** ⇒ 前一个被当成
    //   "重复键"删掉。实测（issue 的最小输入）：`allowedModels` 两项的 `model:` 2 个 → 只剩 1 个。
    //   线上真实后果：删掉 `subagent-model-selection-settings` 的 `model:` 行 ⇒
    //   "subagent model selection requires non-empty provider and model ids" ⇒ 该 entry 校验失败
    //   ⇒ 服务不注册 ⇒ **所有会话 resume 失败**。
    //   用递增序号标识同层不同 item，保证签名互不相同。
    //   ⚠️ 序号计数器必须在**循环外**（放循环里每行重置 ⇒ 所有 item 都叫 `-[1]` ⇒ 等于没修）。
    const mItem = /^(\s*)-\s+\S/.exec(l);
    if (mItem) {
      const itemIndent = mItem[1].length;
      while (stack.length && stack[stack.length - 1].indent >= itemIndent) stack.pop();
      stack.push({ indent: itemIndent, key: '-[' + (++listSeq) + ']' });
      continue;
    }

    //   修②：**键名允许含冒号**。YAML 键名可以带 `:`（如 `include:aaa:`、`include:mnemon-xxx:`），
    //   原正则 `([^\s:][^:]*?)` 明确禁止冒号 ⇒ 这类行不被识别为键、不压栈 ⇒ 它们下面的子键
    //   挂错父级 ⇒ 同样被误删（issue 里的"位置 1"，隐蔽、不报错，只是 auto-capture 拿不到数据源）。
    //   `(?!-)` 保留：行首 `-` 已由上面的列表项分支处理，这里只认真正的键。
    const mK = /^(\s*)(?!-)(\S.*?):(\s|$)/.exec(l);
    if (!mK) continue;
    const keyIndent = mK[1].length;
    const key = mK[2];
    if (/^[|>]/.test(l.slice(mK[0].length).trim())) blockIndent = keyIndent;
    while (stack.length && stack[stack.length - 1].indent >= keyIndent) stack.pop();
    const parent = stack.map((f) => f.key).join('/');
    const sig = cur + '|' + parent + '|' + key;
    if (seen.has(sig)) keep[seen.get(sig)] = false;
    seen.set(sig, i);
    stack.push({ indent: keyIndent, key });
  }
  return lines.filter((_, i) => keep[i]).join('\n');
}

/** 请求里的目录参数(dataDir 显式传; 空=primary 主账号) */
function dirOf(u, key) {
  return (u?.searchParams?.get(key) || '').trim() || undefined;
}

const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };

/** 注册一条路由, 统一 fence + method 检查。
 * ⚠️ 2026-09-10 关键修复: 同 path 只向 dsh webServer register 一次, 多 method 内部按
 *    req.method 分发。原实现对每个 route() 调用各 register 一次 —— dsh webServer 对同一
 *    path 重复 register 会抛错, 导致 apply 从该处中断, 其后所有路由全部未注册
 *    (实测: /group/botplay-events 的 GET+POST 同路径 → 其后 30 个路由缺失,
 *     dock 聊天视图/群发/审批全挂)。route() 本就接受 method 数组, 这里补按 path 去重。 */
const routeByPath = new Map();
function route(ctx, method, path, handler) {
  const methods = (Array.isArray(method) ? method : [method]).map((m) => String(m).toUpperCase());
  let reg = routeByPath.get(path);
  if (!reg) {
    reg = { handlers: new Map() };
    routeByPath.set(path, reg);
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path,
      handler: async (req, res) => {
        if (!isTrusted(req)) return writeJson(res, 403, { error: 'refused: same-origin loopback only' });
        const h = reg.handlers.get(String(req.method || '').toUpperCase());
        if (!h) return writeJson(res, 405, { error: 'method not allowed' });
        try { await h(req, res); } catch (e) { writeJson(res, 500, { error: String(e?.message ?? e) }); }
      },
    }), `qqbot-settings: ${path}`);
  }
  for (const m of methods) reg.handlers.set(m, handler);
}

// ── workspace 会话重排：SSE 中枢（全进程单例）──────────────────────────────
//   ⚠️ 2026-10-05 修复「watchers 恒为 0、前端永远收不到推送」：
//   该 SSE 端点原先写在 apply() 内、用裸 ctx.webServer.register 注册；而 route() 的按 path
//   去重是**模块级**的 ⇒ 多 bot 实例（im-qqbot-2 / im-qqbot-3 各 apply 一次）时，SSE handler
//   与 debug / test-reorder 的 handler 会落在**不同实例的闭包**里：浏览器把连接加进 A 实例的
//   Set，debug 端点读的却是 B 实例的 Set ⇒ 永远 watchers:0，推送也发给了空集合。
//   实测铁证：curl 订阅 SSE 已收到 ': connected'，同一时刻 debug 仍报 watchers:0。
//   改法：订阅集合/状态/注册全部收敛到 globalThis 单例 —— 无论模块被求值几次、apply 几次，
//   全进程只有一份，谁注册的 handler 都读写同一份。
const WS_HUB = (globalThis.__qqbotWorkspaceWatchHub || (globalThis.__qqbotWorkspaceWatchHub = {
  watchers: new Set(),
  last: { at: 0, sessionId: '' },
  registered: false,
  bound: false,
}));

/** 向所有订阅中的浏览器推一条"某会话刚产出"（空 sessionId = 测试帧，让前端自己挑） */
function wsBroadcast(sessionId) {
  WS_HUB.last = { at: Date.now(), sessionId: String(sessionId || '') };
  const frames = [...WS_HUB.watchers];
  if (!frames.length) return;
  const isTest = !sessionId;
  for (const r of frames) {
    try {
      r.write(isTest
        ? 'data: ' + JSON.stringify({ sessionId: null, test: true, at: Date.now() }) + '\n\n'
        : 'data: ' + JSON.stringify({ sessionId: String(sessionId), at: Date.now() }) + '\n\n');
    } catch { WS_HUB.watchers.delete(r); }
  }
}

export function apply(ctx) {
  /**
   * `parsePatch()` 的 mtimeMs:size 缓存（Batch 3.5）。
   *
   * ⚠️ **必须在这里（apply 顶部）声明**：`apply()` 在下面第 ~764 行就会同步调用
   * `parsePatch()`，而 `let` 有 TDZ —— 如果声明在后面，首次调用会抛 ReferenceError，
   * 被外层 try 吞掉后整个启动同步循环都被跳过（评审 Minor）。
   */
  let patchCache = null;   // { stamp, value }
  // ── 桥装载诊断(2026-09-10 排查路由全 404): 落 ~/.dsh/qqbot-bridge-diag.log ──
  // 用途: 宿主重启后可确认 apply 是否真的被 cordis 调用(以及当时 ctx 上有哪些服务)。
  try {
    // ⚠️ 未在 inject 声明的服务裸访问会抛 "without inject"（0.1.7 实测）→ 逐个 try 探测
    const probe = (n) => { try { return (ctx && ctx[n]) ? 'Y' : 'N'; } catch { return 'NO-INJECT'; } };
    const services = ['settings', 'webServer', 'agentPresets'].map((s) => s + '=' + probe(s)).join(' ');
    appendFileSync(
      join(homedir(), '.dsh', 'qqbot-bridge-diag.log'),
      `[${new Date().toISOString()}] bridge apply 被调用 inject=${JSON.stringify(inject)} ${services}\n`,
    );
  } catch { /* 诊断失败不影响装载 */ }
  // ── 临时诊断(排查"设置读取失败"): settings 服务可用性 + 已注册命名空间 ──
  route(ctx, 'GET', '/api/qqbot-settings/_debug', async (req, res) => {
    try {
      const hasSettings = !!ctx.settings;
      let nss = [];
      let describeErr = null;
      try {
        const all = ctx.settings.describe({});
        nss = (Array.isArray(all) ? all : []).map((x) => x.ns);
      } catch (e) { describeErr = String(e?.message ?? e); }
      // 触发式反归档诊断(2026-09-11): 有多少次真的把归档的 QQ 会话拉回可见(见 dist/session/workspace-attach.js)
      let workspaceAttach = null;
      try {
        const wa = await import('./dist/session/workspace-attach.js');
        workspaceAttach = typeof wa.workspaceAttachState === 'function' ? wa.workspaceAttachState() : null;
      } catch { /* 模块未部署时忽略 */ }
      writeJson(res, 200, {
        hasSettings, nss, describeErr, workspaceAttach,
        // ★ issue #22 诊断：远程访问被 403 时看这里 —— 空集合说明 dsh web 没带 --trusted-host
        trustedHosts: [...trustedHostList()],
        hostHeader: req.headers?.host || '(无)',
        hostTrusted: isTrusted(req),
      });
    } catch (e) { writeJson(res, 500, { error: String(e?.message ?? e) }); }
  });

  // ── 设置面板读写桥(多账号: ?ns= 选实例命名空间; 缺省 im-qqbot 主账号) ──
  route(ctx, 'GET', '/api/qqbot-settings/read', async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const ns = u.searchParams.get('ns') || NS;
    const base = viewOf(ctx.settings, ns) || {};
    const own = readOwnSettings(ns);
    // 自有存储优先：它就是用户在设置页保存的那份
    // ★ Batch 2.7⑥：浅合并会让嵌套对象**整个被替换**。
    //   例：base 有 groupAdmin={enabled,pollJoinRequests:{…}}，own 只有 groupAdmin={enabled:false}
    //   ⇒ Object.assign 之后 pollJoinRequests 整块消失，面板读到的是残缺配置。
    //   mergeDeepOne 本来就是真递归（还顺带过滤密钥掩码），这里没理由不用它。
    const value = mergeDeepOne(base.value || {}, own);
    // ── 2026-10-25 修「保存一次 appSecret 就变成旧值」──────────────────────
    //   原来把 appSecret 明文一起回给前端。value = Object.assign(base.value, own)，
    //   而 base 来自 cordis.patch.yml（**历史旧值**，2026-09-24 起就不再写它了）。
    //   一旦 own 里缺 appSecret，patch 的旧值就露出来；前端把它当"当前值"，
    //   下次保存原样提交回来 → 盖掉用户存的那份 → 每次保存都被顶回去。
    //   修法：这个接口永远只回掩码，前端已有的「掩码/空 = 保留原值」逻辑会正确处理。
    if (value && typeof value === 'object' && value.appSecret) {
      value.appSecret = SECRET_MASK;
    }
    if (value && typeof value === 'object' && value.telegramHost && typeof value.telegramHost === 'object') {
      const th = { ...value.telegramHost };
      if (th.botToken) th.botToken = SECRET_MASK;
      if (th.apiHash) th.apiHash = SECRET_MASK;
      if (th.proxy) th.proxy = maskProxyUrlForUi(th.proxy);
      value.telegramHost = th;
    }
    // 2026-10-11: 顺手把"这个槽是谁在写"告诉前端 —— 被**别的 profile**占用时设置页能一眼看到（判据同 writeOwnSettings）
    const w = readNsWriter(ns);
    const conflict = nsConflictOf(ns);
    writeJson(res, 200, {
      value,
      revision: base.revision,
      source: Object.keys(own).length ? 'own' : 'patch',
      writerProfile: w && w.profile ? String(w.profile) : '',
      writerAt: w && w.at ? Number(w.at) : 0,
      nsConflict: conflict ? { writtenBy: conflict.prev, currentProfile: conflict.me } : null,
    });
  });

  // ── 单会话群守则（2026-12-14 · 需求 B）────────────────────────────────
  //
  // 三个接口：
  //   GET    ?ns=&sessionKey=   带 sessionKey → 单条；不带 → 列全部（管理页用）
  //   POST   body{ns,sessionKey,mode,text,enabled}
  //   DELETE ?ns=&sessionKey=
  //
  // ⚠️ 多实例隔离（MAINTAINER-NOTES §26.0）：
  //   - `ns` **必须**能唯一匹配到实例；显式给了 ns 却匹配不上 ⇒ 404 拒绝，
  //     绝不回退「第一个启用实例」（那样会把 A 的设置写进 B）。
  //   - store 内部按 appId 分文件，所以即使两个实例共用 dataRoot 也不会互相读写。
  /** ns → { dataRoot, inst }；找不到返回 null（fail-closed） */
  function resolveSessionPromptTarget(ns) {
    try {
      const parsed = parsePatch();
      const botsAll = (parsed && Array.isArray(parsed.bots)) ? parsed.bots : [];
      const want = String(ns || '').trim();
      const scoped = want ? botsAll.filter((b) => nsMatches(b, want)) : [];
      // ★ 显式 ns 匹配不上 ⇒ 直接失败，不回退
      if (want && scoped.length === 0) return null;
      const bots = scoped.length ? scoped : botsAll.filter((x) => x && !x.disabled);
      for (const b of bots) {
        if (!b || b.disabled) continue;
        const root = effectiveRootOf(b);
        if (!root) continue;
        const cfg = b.cfg || {};
        // ★ 2026-12-14 复审修（Gemini + CodeRabbit 第二条）：
        //   appId 必须**按运行时的同一套规则**解析，否则面板写的文件名和插件读的不一致。
        //   运行时的规则见 src/index.ts:228 + src/shared/utils.ts:203-208 的 resolveEnv：
        //     ① 自有存储 > patch（用户在设置页改账号只写自有存储）
        //     ② patch 里的 YAML 标量可能带引号（`appId: "1905515836"`）⇒ 必须 yamlScalar 去引号，
        //        否则 store 会把引号替换成下划线 ⇒ 写成 `_1905515836_.json`
        //     ③ 值为空 / `__FROM_ENV__` / `process.env.*` ⇒ 回退读 QQBOT_APPID 环境变量
        const id = yamlScalar(cfg.settingsNs) || yamlScalar(b.id) || '';
        let own = {};
        try { own = id ? (readOwnSettings(id) || {}) : {}; } catch { /* ignore */ }
        const rawOwnAppId = String((own && own.appId) || '').trim();
        const rawPatchAppId = String(yamlScalar(cfg.appId) || '').trim();
        const rawAppId = rawOwnAppId || rawPatchAppId;
        const appId = (!rawAppId || rawAppId === '__FROM_ENV__' || rawAppId.startsWith('process.env'))
          ? String(process.env.QQBOT_APPID || '').trim()
          : rawAppId;
        return { dataRoot: root, inst: { appId, ns: id } };
      }
    } catch { /* ignore */ }
    return null;
  }

  route(ctx, 'GET', '/api/qqbot-settings/session-prompt', async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const ns = u.searchParams.get('ns') || NS;
    const sessionKey = String(u.searchParams.get('sessionKey') || '').trim();   // ★ 拒绝纯空白键
    const t = resolveSessionPromptTarget(ns);
    if (!t) return writeJson(res, 404, { error: 'no instance matches ns' });
    if (!sessionKey) {
      return writeJson(res, 200, {
        list: listSessionPrompts(t.dataRoot, t.inst),
        maxChars: SESSION_PROMPT_MAX_CHARS,
        instance: { appId: t.inst.appId, ns: t.inst.ns },
      });
    }
    writeJson(res, 200, {
      entry: getSessionPrompt(t.dataRoot, t.inst, sessionKey) || null,
      maxChars: SESSION_PROMPT_MAX_CHARS,
      instance: { appId: t.inst.appId, ns: t.inst.ns },
    });
  });

  route(ctx, 'POST', '/api/qqbot-settings/session-prompt', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'body must be JSON object' });
    const ns = typeof body.ns === 'string' && body.ns ? body.ns : NS;
    const sessionKey = String(body.sessionKey || '').trim();
    if (!sessionKey) return writeJson(res, 400, { error: 'sessionKey required' });
    const t = resolveSessionPromptTarget(ns);
    if (!t) return writeJson(res, 404, { error: 'no instance matches ns' });
    const mode = body.mode === 'override' ? 'override' : 'append';
    const text = typeof body.text === 'string' ? body.text : '';
    const enabled = body.enabled === true;
    const ok = setSessionPrompt(t.dataRoot, t.inst, sessionKey, { mode, text, enabled });
    // ★ 2026-12-14 复审修（Gemini Minor）：回显真实落盘内容 ——
    //   超过 2000 字会被 store 截断，前端拿到 entry 就能立刻显示"实际存了多少"。
    writeJson(res, ok ? 200 : 500, {
      ok,
      ...(ok ? { entry: getSessionPrompt(t.dataRoot, t.inst, sessionKey) || null } : {}),
    });
  });

  route(ctx, 'DELETE', '/api/qqbot-settings/session-prompt', async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const ns = u.searchParams.get('ns') || NS;
    const sessionKey = String(u.searchParams.get('sessionKey') || '').trim();
    if (!sessionKey) return writeJson(res, 400, { error: 'sessionKey required' });
    const t = resolveSessionPromptTarget(ns);
    if (!t) return writeJson(res, 404, { error: 'no instance matches ns' });
    const removed = clearSessionPrompt(t.dataRoot, t.inst, sessionKey);
    // ★ 2026-12-14 复审修（Gemini Minor）：区分「本来就不存在」（removed=false 但成功）
    //   与「写盘失败」（也应该失败）。store 现在两者都返回 false，所以这里再探一次：
    //   删完还读得到 ⇒ 是写盘失败；读不到 ⇒ 本来就没有。
    const stillThere = Boolean(getSessionPrompt(t.dataRoot, t.inst, sessionKey));
    if (stillThere) return writeJson(res, 500, { ok: false, error: 'persist failed' });
    writeJson(res, 200, { ok: true, removed });
  });

  // ── 需求 A 正式版：单会话「工具精简」选择（dock 单会话设置）────────────────
  route(ctx, 'GET', '/api/qqbot-settings/session-slim', async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const ns = u.searchParams.get('ns') || NS;
    const sessionKey = String(u.searchParams.get('sessionKey') || '').trim();
    const t = resolveSessionPromptTarget(ns);
    if (!t) return writeJson(res, 404, { error: 'no instance matches ns' });
    const file = slimChoiceFile(t.dataRoot, { appId: t.inst.appId, ns: t.inst.ns });
    if (!file) return writeJson(res, 200, { choice: null, available: false, instance: { appId: t.inst.appId, ns: t.inst.ns } });
    // ★ 复审修（CodeRabbit）：读失败要回错误 —— 不能把损坏/不可读的文件展示成「跟随全局」
    const r = readSlimChoiceFile(file);
    if (r.status === 'error') return writeJson(res, 500, { error: 'read slim choices failed' });
    const choice = (sessionKey && r.status === 'ok' && Object.prototype.hasOwnProperty.call(r.data, sessionKey))
      ? r.data[sessionKey]
      : null;
    writeJson(res, 200, {
      choice,
      available: true,
      instance: { appId: t.inst.appId, ns: t.inst.ns },
    });
  });

  route(ctx, 'POST', '/api/qqbot-settings/session-slim', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'body must be JSON object' });
    const ns = typeof body.ns === 'string' && body.ns ? body.ns : NS;
    const sessionKey = String(body.sessionKey || '').trim();
    if (!sessionKey) return writeJson(res, 400, { error: 'sessionKey required' });
    const t = resolveSessionPromptTarget(ns);
    if (!t) return writeJson(res, 404, { error: 'no instance matches ns' });
    const file = slimChoiceFile(t.dataRoot, { appId: t.inst.appId, ns: t.inst.ns });
    if (!file) return writeJson(res, 400, { error: 'no appId for instance' });
    const ch = (body.choice && typeof body.choice === 'object') ? body.choice : null;
    if (!ch) return writeJson(res, 400, { error: 'choice required' });
    const TONES = ['minimal', 'cute', 'tsundere', 'butler', 'lazy', 'queen'];
    if (!TONES.includes(ch.tone)) return writeJson(res, 400, { error: 'invalid tone' });
    if (ch.toneScope !== undefined && ch.toneScope !== 'guidance' && ch.toneScope !== 'full') return writeJson(res, 400, { error: 'invalid toneScope' });
    const ok = setSlimChoice(file, sessionKey, {
      enabled: ch.enabled !== false,
      tone: ch.tone,
      toneScope: ch.toneScope === 'full' ? 'full' : 'guidance',
      injectBaseTone: ch.injectBaseTone !== false,
    });
    if (!ok) return writeJson(res, 500, { ok: false, error: 'persist failed' });
    writeJson(res, 200, { ok: true, choice: getSlimChoice(file, sessionKey) || null });
  });

  route(ctx, 'DELETE', '/api/qqbot-settings/session-slim', async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const ns = u.searchParams.get('ns') || NS;
    const sessionKey = String(u.searchParams.get('sessionKey') || '').trim();
    if (!sessionKey) return writeJson(res, 400, { error: 'sessionKey required' });
    const t = resolveSessionPromptTarget(ns);
    if (!t) return writeJson(res, 404, { error: 'no instance matches ns' });
    const file = slimChoiceFile(t.dataRoot, { appId: t.inst.appId, ns: t.inst.ns });
    if (!file) return writeJson(res, 400, { error: 'no appId for instance' });
    const ok = clearSlimChoice(file, sessionKey);
    if (!ok) return writeJson(res, 500, { ok: false, error: 'persist failed' });
    writeJson(res, 200, { ok: true });
  });
  // ★ 2026-10-28：启动时把各实例自有存储里的 extMetaTool 同步到进程级标记。
  //   config 是启动快照（schema 默认 false），而用户可能早就勾了这个开关 —— 不同步的话，
  //   重启后开关看着是勾上的、插件却读不到（"勾了但没生效"）。
  try {
    for (const b of (parsePatch()?.bots || [])) {
      const mg = mergeOwnIntoCfg(b.cfg || {}, b.cfg?.settingsNs || b.id);
      if (typeof mg?.extMetaTool === 'boolean') { globalThis.__qqbotExtMetaTool = mg.extMetaTool; break; }
    }
  } catch { /* ignore */ }

  route(ctx, 'POST', '/api/qqbot-settings/update', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'body must be JSON object' });
    const ns = typeof body.ns === 'string' && body.ns ? body.ns : NS;
    // ⚠️ 2026-09-24 起：保存一律写**插件自有存储**（{DSH_HOME}/qqbot-settings/<ns>.json），
    //    绝不写 profile 的 cordis.patch.yml —— 写 patch 会被宿主当热更新提交，本插件启动时
    //    若凭据无效会再写配置，形成自反馈闭环（实测把 dsh 启动刷死、无限弹二维码）。
    //    自有存储还让「用户不必手改任何配置文件」（可视化的初衷）。
    try {
      const cur = readOwnSettings(ns);
      const patchIn = (body.patch && typeof body.patch === 'object') ? { ...body.patch } : {};
      if (patchIn.telegramHost && typeof patchIn.telegramHost === 'object') {
        const baseTg = readRawTelegramHostFromConfig(ctx.settings, ns) || {};
        const prevTg = { ...baseTg, ...((cur?.telegramHost && typeof cur.telegramHost === 'object') ? cur.telegramHost : {}) };
        const thIn = { ...patchIn.telegramHost };
        if (typeof thIn.proxy === 'string') {
          thIn.proxy = restoreMaskedProxyUrl(thIn.proxy, prevTg.proxy || '');
        }
        if (typeof thIn.botToken === 'string' && isMaskedSecret(thIn.botToken)) {
          thIn.botToken = isMaskedSecret(prevTg.botToken) ? '' : String(prevTg.botToken || '').trim();
        }
        if (typeof thIn.apiHash === 'string' && isMaskedSecret(thIn.apiHash)) {
          thIn.apiHash = isMaskedSecret(prevTg.apiHash) ? '' : String(prevTg.apiHash || '').trim();
        }
        patchIn.telegramHost = thIn;
      }
      const merged = mergeDeepOne(cur, patchIn);
      const hostTgAfter = readRawTelegramHostFromConfig(ctx.settings, ns);
      const tgEnabledEff = merged?.telegramHost?.enabled === true
        || (merged?.telegramHost?.enabled === undefined && hostTgAfter?.enabled === true);
      if (tgEnabledEff && typeof merged?.telegramHost?.botToken === 'string') {
        const tm = /^(\d{5,20}):[A-Za-z0-9_-]{20,}$/.exec(merged.telegramHost.botToken.trim());
        if (tm) {
          merged.officialSatoriId = `telegram:${tm[1]}`;
          merged.appId = tm[1];
        }
      }
      // 跨账号唯一性校验：通用 /update 切换 officialSatoriId / Bot Token 或启用账号时，阻止与其他已启用账号撞号
      try {
        const { bots: patchBots } = parsePatch();
        const selfB = patchBots.find((b) => b.id === ns || (yamlScalar(b.cfg?.settingsNs) || b.id) === ns) || null;
        const selfDisabled = Boolean(selfB?.disabled || merged?.disabled === true);
        const nextEffSid = effectiveOfficialSatoriIdFor(selfB, merged).toLowerCase();
        if (nextEffSid && !selfDisabled) {
          for (const b of patchBots) {
            const bNs = yamlScalar(b.cfg?.settingsNs) || b.id;
            if (b.id === ns || bNs === ns) continue;
            let bOwn = {};
            try { bOwn = readOwnSettings(bNs) || {}; } catch { bOwn = {}; }
            if (b.disabled || bOwn.disabled === true) continue;
            const otherSid = effectiveOfficialSatoriIdFor(b, bOwn).toLowerCase();
            if (otherSid && otherSid === nextEffSid) {
              return writeJson(res, 409, {
                error: `保存被拒：账号 ${b.id} 已绑定相同的官方机器人 ${nextEffSid}，同时启用会导致双连互踢，请先停用该账号或更换 Bot Token`,
              });
            }
          }
        }
      } catch { /* ignore */ }
      const file = writeOwnSettings(ns, merged);
      // ★ 2026-10-28：extMetaTool 是「热开关」—— config 是启动快照，面板保存后不会自己变，
      //   所以这里写一份进程级标记（桥与插件同进程，globalThis 共享），插件下次扫描(≤15s)即可读到。
      try { if (typeof merged?.extMetaTool === 'boolean') globalThis.__qqbotExtMetaTool = merged.extMetaTool; } catch { /* ignore */ }
      // ★ 2026-10-28：同时**落到数据根文件**（插件侧每次扫描现读，不依赖 config 快照 / globalThis 生命周期）
      try {
        if (typeof merged?.extMetaTool === 'boolean') {
          const b0 = nsBot(ns);
          const dr0 = String((b0 && (b0.dataRoot || (b0.cfg && b0.cfg.dataRoot))) || '').trim();
          if (dr0) {
            mkdirSync(join(dr0, '.qqbot'), { recursive: true });
            writeFileSync(join(dr0, '.qqbot', 'ext-meta-tool.json'), JSON.stringify({ on: merged.extMetaTool }), 'utf8');
          }
        }
      } catch { /* ignore */ }
      // 通知插件实例重新读取（桥与插件同进程；不写宿主配置 → 不触发任何热更新）
      try { ctx.emit('qqbot/settings-changed', ns); } catch { /* 无监听者也无妨 */ }
      const base = viewOf(ctx.settings, ns) || {};
      // 2026-10-25：响应与 /read 一样只回掩码 —— 否则前端会把 base(patch 旧值) 当成"当前值"
      // 存进表单状态，下一次保存原样提交回来，绕一圈又把旧密码写回自有存储。
      // ★ Batch 2.7⑥：同 /read —— 浅合并会把嵌套块冲掉（响应回给前端后，前端又拿它当"当前值"）
      const respValue = mergeDeepOne(base.value || {}, merged);
      if (respValue && typeof respValue === 'object' && respValue.appSecret) respValue.appSecret = SECRET_MASK;
      if (respValue && typeof respValue === 'object' && respValue.telegramHost && typeof respValue.telegramHost === 'object') {
        const th = { ...respValue.telegramHost };
        if (th.botToken) th.botToken = SECRET_MASK;
        if (th.apiHash) th.apiHash = SECRET_MASK;
        if (th.proxy) th.proxy = maskProxyUrlForUi(th.proxy);
        respValue.telegramHost = th;
      }
      writeJson(res, 200, {
        value: respValue,
        revision: base.revision,
        mode: 'own',
        file,
        note: '已保存（插件自有存储，热生效）',
      });
    } catch (e) {
      // 2026-10-11: 设置槽被**别的 profile** 占用 → 409 + 原样文案（前端直接显示；绝不静默覆盖）
      if (e && e.code === 'NS_CONFLICT') return writeJson(res, 409, { error: String(e.message ?? e), code: 'NS_CONFLICT' });
      writeJson(res, 500, { error: '保存失败：' + String(e?.message ?? e) });
    }
  });

  // ── 定时唤醒辅助: 机器人见过的聊天台账(群/私聊带昵称) ──
  // 台账文件 {store.dataDir}/known-chats.jsonl 由 dsh-qqbot 中间件 append(见 dsh-qqbot src/features/chat-ledger.ts)。
  // 用途: Web 设置④区下拉点选目标(免抄 openid)——群无群名, 用最近发言者昵称帮主人辨认。
  // 多账号: ?dataDir= 指定账号图库目录(台账与之同目录); 缺省 primary。
  // ── 推断本插件的 dataRoot（与插件 src/gateway/data-root.ts 的算法保持一致）──
  //   为什么要这么做：桥和插件在运行时可能是**两份模块实例**（各自的模块级变量不共享）。
  //   插件在 bootstrap 里 initContextlessStore(dataRoot) 用的是正确路径；桥若没 init，
  //   contextless-store 的 ensurePath() 只能兜底到 {DSH_HOME}，于是"面板保存"写一个文件、
  //   "插件实际读取"读另一个文件 → 表现为保存无效 / 开关显示不一致（2026-09-27 实测）。
  /**
   * YAML 标量去引号（2026-12-05 · CodeRabbit Minor）。
   *
   * 本插件自己写 patch 时用的是 `yq()`（见 L1401 `${pad4}settingsNs: ${yq(id)}`），
   * 写出来是 `settingsNs: "im-qqbot-2"`；`parsePatchFrom` 把那对引号**原样留在值里**。
   * 于是 `nsOf(b) === want` 永远不等 —— 裸值 / 单引号 / 双引号必须归一化后再比。
   */
  function yamlScalar(v) {
    let s = String(v == null ? '' : v).trim();
    if (!s) return '';
    // 成对引号包裹时先剥离引号外可能附带的 YAML 行尾注释（保留引号内部 #）
    if (s[0] === '"' || s[0] === "'") {
      const q = s[0];
      const m = q === '"'
        ? /^"((?:\\.|[^"\\])*)"(?:\s+#.*)?$/.exec(s)
        : /^'((?:''|[^'])*)'(?:\s+#.*)?$/.exec(s);
      if (m) return (q === "'" ? m[1].replace(/''/g, "'") : m[1]).trim();
    }
    // 非引号标量剥离 YAML 行尾注释（空白 + #）
    return s.replace(/\s+#.*$/, '').trim();
  }
  /**
   * 与实例标识比较：`cfg.settingsNs` 和 `id` **都算**（2026-12-05 · CodeRabbit Major）。
   *
   * `/accounts` 给面板的 `ns` 是 `b.id`，而实例可能显式配了与 id 不同的 `settingsNs`
   * （主实例就不写 settingsNs）。只比其中一个，就会出现"面板请求被判未知 ⇒ 404"。
   */
  function nsMatches(b, want) {
    if (!want) return false;
    return yamlScalar(b && b.cfg && b.cfg.settingsNs) === want || yamlScalar(b && b.id) === want;
  }
  /**
   * 计算实例的有效数据根：先逐字段合并自有存储与 patch（own.dataRoot || patch.dataRoot，
   * own.cwd || patch.cwd），再按 dataRoot 优先于 cwd/dshqqbot 推导（与 src/index.ts + dataRootOf 同口径）。
   * 面板改 `cwd` / `dataRoot` 只写自有存储不写 patch，但若 patch 配了 dataRoot 而自有存储只写了 cwd，
   * 合并后 dataRoot 仍有效，不能被 own.cwd/dshqqbot 误覆盖。
   */
  function effectiveRootOf(b) {
    try {
      const cfg = (b && b.cfg) || {};
      const key = yamlScalar(cfg.settingsNs) || yamlScalar(b && b.id) || '';
      const o = key ? readOwnSettings(key) : null;
      const own = (o && typeof o === 'object') ? o : {};
      const ownHas = (k) => Object.prototype.hasOwnProperty.call(own, k);
      // ★ 2026-12-08（CodeRabbit）：**显式清空要有覆盖语义**。
      //   原来写 `own.dataRoot || cfg.dataRoot` —— 用户在面板里把 dataRoot 清空（存成 ''）后，
      //   空串是 falsy ⇒ 又回落到 patch 里的旧值，等于「清不掉」。
      //   现在先看 own **有没有这个字段**：有就采信（哪怕空串），没有才回落 patch。
      const ownDr = ownHas('dataRoot') ? String(own.dataRoot ?? '').trim() : undefined;
      const ownCw = ownHas('cwd') ? String(own.cwd ?? '').trim() : undefined;
      // ★★ 2026-12-08（CodeRabbit Minor）：**默认目录推导一次性做完**，不要留空让调用方再回退。
      //   反例：patch={dataRoot:'/oldroot', cwd:'/old'}、own={dataRoot:'', cwd:''} 时，
      //   这里返回 ''，调用方又去读**原始** cfg.cwd ⇒ 最终给出 /old/dshqqbot；
      //   而运行时 dataRootOf() 遇到两个空串用的是 {process.cwd()}/dshqqbot —— 两边不是同一个目录，
      //   contextless 保存会写进运行时根本不读的地方。
      //   现在：合并后 cw 为空就退回 process.cwd()，与 dataRootOf() 完全同口径。
      const dr = ownDr !== undefined ? ownDr : yamlScalar(cfg.dataRoot);
      const cw = ownCw !== undefined ? ownCw : yamlScalar(cfg.cwd);
      if (dr) return dr;
      const baseCwd = absCwd(cw) || cw || process.cwd();
      const satoriId = effectiveOfficialSatoriIdFor(b, own);
      const transport = String(own.transport || yamlScalar(cfg.transport) || (satoriId ? 'official-im' : '')).trim();
      if (transport === 'official-im' || satoriId) {
        const plat = String(
          own.platform || yamlScalar(cfg.platform) || (satoriId.includes(':') ? satoriId.split(':')[0] : ''),
        ).trim();
        const selfId = satoriId.includes(':')
          ? satoriId.slice(satoriId.indexOf(':') + 1).trim()
          : String(own.appId ?? yamlScalar(cfg.appId) ?? '').trim();
        const offRoot = defaultOfficialDataRootOf(baseCwd, plat, selfId);
        if (offRoot) return offRoot;
      }
      return join(baseCwd, 'dshqqbot');
    } catch { /* ignore */ }
    return '';
  }
  /**
   * 请求里的 `ns` 对应的**设置命名空间**（2026-12-05 · CodeRabbit Minor）。
   *
   * 插件按 `cfg.settingsNs || id` 存自有设置（`mergeOwnIntoCfg(cfg, b.cfg?.settingsNs || b.id)`），
   * 而面板请求的 `ns` 可能是实例 `id`。直接拿请求的 `ns` 去读自有存储 / 配置视图，
   * 派生字段（`globalSmart` / `effectiveSmart`）就会读空 —— 明明全局开着，面板显示"跟随全局(关)"。
   * 归一化之前这个请求是 404，反而"没错"；现在放行了就得把口径对齐。
   */
  function settingsNsFor(ns) {
    const want = String(ns || '').trim();
    if (!want) return NS;
    try {
      const parsed = parsePatch();
      const botsAll = (parsed && Array.isArray(parsed.bots)) ? parsed.bots : [];
      const hit = botsAll.find((b) => nsMatches(b, want));
      if (hit) return yamlScalar(hit.cfg && hit.cfg.settingsNs) || yamlScalar(hit.id) || NS;
    } catch { /* ignore */ }
    return want;
  }
  /**
   * `ns` 是不是一个**真实存在的实例标识**（2026-12-05 · CodeRabbit）。
   *
   * 为什么要单独判：`resolveContextlessDataRoot(ns)` 匹配不上时会**回退到第一个启用实例** ——
   * 那是给"老面板没带 ns / ns 写错"做的兼容。对**读**勉强能忍，对**写**就是事故：
   * 面板停在已被删除的实例上（只剩 im-qqbot，面板还带 ns=im-qqbot-2），保存会写进 im-qqbot。
   * 所以带 ns 的请求先过这一关，匹配不上直接拒绝。
   * 没带 ns（`''`）算"没指定"，仍然交给默认实例，保持老面板兼容。
   */
  function isKnownNs(ns) {
    const want = String(ns || '').trim();
    if (!want) return true;
    try {
      const parsed = parsePatch();
      const botsAll = (parsed && Array.isArray(parsed.bots)) ? parsed.bots : [];
      return botsAll.some((b) => nsMatches(b, want));
    } catch {
      return false;
    }
  }
  function resolveContextlessDataRoot(ns) {
    try {
      const parsed = parsePatch();
      const botsAll = (parsed && Array.isArray(parsed.bots)) ? parsed.bots : [];
      // ★ 2026-12-05（外部审查 P2）：按 `?ns=` 限定实例 —— 多账号各自数据根时，
      //   GET/POST 必须读写**同一个实例**的目录，否则会出现"读 B 的 globalSmart、
      //   contextless.json 却写进 A 的目录"。ns 匹配不上就退回原来的"第一个启用实例"。
      const want = String(ns || '').trim();
      // 与 isKnownNs 用同一套比较（见 nsMatches）：`settingsNs` 可以是带引号的 YAML 标量，
      // 而 `/accounts` 给面板的是 `id` —— 两边都得认，否则"校验通过、scoped 却为空"，
      // 解析会回退到第一个启用实例（多实例下就是写进别人家）。
      const scoped = want ? botsAll.filter((b) => nsMatches(b, want)) : [];
      const bots = scoped.length ? scoped : botsAll;
      // ★ 2026-12-05（反重力复审 Q5）+ 2026-12-08（CodeRabbit）：
      //   先启用实例、后禁用/离线实例；每个实例先逐字段合并自有存储与 patch（dataRoot 优先于 cwd/dshqqbot）。
      for (const b of bots.filter((x) => x && !x.disabled)) {
        const root = effectiveRootOf(b);
        if (root) return root;
      }
      for (const b of bots.filter((x) => x && x.disabled)) {
        const root = effectiveRootOf(b);
        if (root) return root;
      }

      // ★ 2026-10-30 修 issue #33：**实例没写 cwd/dataRoot 时也要能推出来**。
      //   插件侧 src/gateway/data-root.ts 的默认口径是
      //       dataRoot = config.dataRoot || {absCwd(config.cwd) || process.cwd()}/dshqqbot
      //   也就是说 patch 里不写 cwd，插件照样在 {process.cwd()}/dshqqbot 下建数据。
      //   以前桥这边只认"显式写出"的 cwd ⇒ 返回空 ⇒ qun/* 全部报「推不出数据根」
      //   （现象：群管理的二维码/踢人/成员列表在简配实例上完全不可用），而 market/* 走
      //   resolveDataRootForWorkspace() 有完整兜底，所以看起来"市场能用、群管理坏了"。
      //   这里补上同一套保守兜底：只在**确实存在启用中的实例**时返回默认根，
      //   一个实例都没有仍然返回空（面板不该替用户凭空造数据根）。
      // ★★ 2026-12-08（CodeRabbit Minor）：这层兜底也必须用**合并后**的 cwd，
      //   不能回头读原始 patch.cwd —— 否则 "own 显式清空 cwd" 的语义在这里被绕过一次。
      //   （effectiveRootOf 现在保证返回非空，正常走不到这里；留着是防它抛异常。）
      const enabled = bots.filter((b) => b && !b.disabled && b.cfg);
      if (enabled.length) {
        const first = enabled[0].cfg || {};
        const ownOfFirst = readOwnSettings(yamlScalar(first.settingsNs) || yamlScalar(enabled[0].id) || '') || {};
        const ownCw = Object.prototype.hasOwnProperty.call(ownOfFirst, 'cwd')
          ? String(ownOfFirst.cwd ?? '').trim()
          : undefined;
        const cw = ownCw !== undefined ? ownCw : yamlScalar(first.cwd);
        const base = absCwd(cw) || cw || process.cwd();
        return join(base, 'dshqqbot');
      }
    } catch { /* 推不出来就交给 ensurePath 兜底 */ }
    return '';
  }
  /**
   * 确保 contextless-store 绑定到正确的数据根（幂等；路径变了会重新绑定）。
   *
   * ⚠️ 2026-12-05（CodeRabbit Major）：**绑定本身不等于隔离** —— 模块级 `storePath` 会被并发的
   *   另一个请求改掉。所以写操作必须拿这里返回的 `dataRoot` 显式钉根
   *   （`setContextlessIn` / `clearContextlessIn`），而不是靠"当前绑定到哪"。
   *   根在这里一并返回，调用方不用再算一遍（也避免两次求值结果不一致）。
   */
  async function loadContextlessStore(ns) {
    const mod = await import('./dist/features/contextless-store.js');   // ← 函数体内用真正的动态 import（不能调自己）
    let dataRoot = '';
    try {
      dataRoot = resolveContextlessDataRoot(ns) || '';
      if (dataRoot) mod.initContextlessStore(dataRoot);
    } catch { /* ignore */ }
    return { mod, dataRoot };
  }

  // ── QQ 群管理登录二维码 → 直接送到 dsh web 界面 ──
  //   为什么需要它（2026-10-02）：AI 登录 qun.qq.com 时用的是**无头**浏览器（没有窗口），
  //   二维码只能"发图"给主人；而主人在手机上收到图后**扫不了自己的屏幕**
  //   （腾讯只认摄像头对着另一块屏幕扫："不支持图片识别或长按扫描二维码授权"）。
  //   把二维码挂到 dsh web 上，主人就能在**自己电脑的浏览器**里打开、用手机对着屏幕扫。
  //   用法：http://127.0.0.1:<dsh端口>/api/qqbot-settings/qun-qr
  route(ctx, 'GET', '/api/qqbot-settings/qun-qr', async (req, res) => {
    try {
      const cands = [];
      const ns = qunNsOf(req, null, res);
      if (ns === null) return;
      if (!qunNsGuard(res, ns)) return;
      const dr = qunRoot(ns);
      if (dr) cands.push(join(dr, 'qun-login-qr.png'));
      // ★ 4.5③：**显式传了 ns 就只认这个实例** —— 原来无条件遍历所有 bots 的 dataRoot，
      //   多账号下会把 A 账号的二维码当成 B 的显示出来（扫码登错号）。
      //   只有"没指定 ns"（老面板）才保留兜底扫描，维持兼容。
      if (!ns) {
        try {
          const parsed = parsePatch();
          for (const b of ((parsed && parsed.bots) || [])) {
            const c = (b && b.cfg && (b.cfg.dataRoot || b.cfg.cwd)) || '';
            if (c) cands.push(join(String(c), 'dshqqbot', 'qun-login-qr.png'));
          }
        } catch { /* ignore */ }
      }
      let hit = '';
      for (const c of cands) {
        try { if (c && existsSync(c)) { hit = c; break; } } catch { /* ignore */ }
      }
      if (!hit) {
        return writeJson(res, 404, { ok: false, error: '还没有二维码（先让 AI 调 qq_group_admin 的 action=login）', tried: cands });
      }
      const buf = readFileSync(hit);
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store, must-revalidate' });
      res.end(buf);
    } catch (e) {
      writeJson(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  });

  // ── 🔨 锤子 · 踢人面板（2026-10-02 主人定）──
  //   登录态与 AI **完全共享**：两边读写同一个 {dataRoot}/qun-cookie.json，
  //   所以「面板登录完 AI 立刻能用 / AI 登录完面板立刻已登录」，不需要任何同步逻辑。
  async function qunAdminMod() { return import('./dist/features/qun-admin.js'); }
  async function qunLoginMod() { return import('./dist/features/qun-login.js'); }
  /**
   * 踢人面板统一取数据根（与插件/工具同源）。
   * ★ 4.5③：**必须透传 ns** —— 多账号各自数据根时，不传 ns 会退化成"第一个启用实例"，
   *   面板操作第二个账号的群会读写到第一个账号的目录（踢人踢错号、退出登录清错凭据）。
   */
  function qunRoot(ns) { return resolveContextlessDataRoot(ns) || ''; }
  /**
   * 从请求里取 ns（GET 走 query，POST 走 body）—— 两种都认，前端漏带也不至于串号。
   *
   * ★ 哈基米审计（2026-12-10）：**两处都传了却不一致时必须报错**。
   *   原来 `query` 优先、`body` 直接被忽略 ⇒ 前端一半参数走 query 一半走 body 时，
   *   会静默按 query 执行，用户看到"操作了 B 账号"实际动了 A（写操作尤其危险）。
   * @returns ns 字符串（`''` = 没指定）；`null` = 冲突，**已经写过 400 响应**，调用方直接 return
   */
  function qunNsOf(req, body, res) {
    let q = '';
    try { q = String(new URL(req.url ?? '/', 'http://x').searchParams.get('ns') || '').trim(); } catch { /* ignore */ }
    const b = (body && typeof body === 'object') ? String(body.ns || '').trim() : '';
    if (q && b && q !== b) {
      if (res) {
        writeJson(res, 400, { ok: false, error: '请求参数冲突：URL 里的 ns=' + q + ' 与请求体的 ns=' + b + ' 不一致' });
      }
      return null;
    }
    return q || b;
  }
  /** 带 ns 的写操作必须先过这关：实例不存在就 404，绝不回退到别人家 */
  function qunNsGuard(res, ns) {
    if (ns && !isKnownNs(ns)) {
      writeJson(res, 404, { ok: false, error: '找不到该账号实例: ' + ns + '（请刷新面板）' });
      return false;
    }
    return true;
  }
  function qunErrHuman(m) {
    return m.indexOf('NOT_LOGGED_IN') >= 0 ? '还没登录（先刷新二维码扫码）' : m;
  }

  /** 登录状态（顺手拿群列表验证凭据是否还有效） */
  route(ctx, 'GET', '/api/qqbot-settings/qun/status', async (req, res) => {
    try {
      const ns = qunNsOf(req, null, res);
      if (ns === null) return;
      if (!qunNsGuard(res, ns)) return;
      const dr = qunRoot(ns);
      if (!dr) return writeJson(res, 200, { ok: true, logged: false, hint: '推不出数据根' });
      const mod = await qunAdminMod();
      const c = mod.loadQunCookie(dr);
      if (!c) return writeJson(res, 200, { ok: true, logged: false });
      let valid = false;
      let groups = [];
      try {
        // ★ 用**真实接口**验证凭据是否有效，不能靠"群列表有没有数据"猜：
        //   之前靠猜，skey 已被顶掉（接口 ec:4 no login）时依然报 valid=true，
        //   面板显示"已登录"、群列表却是空的，非常误导。
        valid = await mod.verifyQunCookie(dr);
        if (valid) groups = await mod.qunGroups(dr);
      } catch { valid = false; }
      writeJson(res, 200, {
        ok: true, logged: true, valid, uin: c.uin,
        groups: (groups || []).map((g) => ({ gc: g.gc, gn: g.gn, role: g.role })),
      });
    } catch (e) { writeJson(res, 500, { ok: false, error: String((e && e.message) || e) }); }
  });

  /** 触发/刷新登录：静默无头先试（有凭据或有本机 QQ 头像就免扫码），需要扫码就写出二维码文件 */
  route(ctx, 'POST', '/api/qqbot-settings/qun/login', async (req, res) => {
    try {
      const ns = qunNsOf(req, await readJsonBody(req).catch(() => null), res);
      if (ns === null) return;
      if (!qunNsGuard(res, ns)) return;
      const dr = qunRoot(ns);
      if (!dr) return writeJson(res, 400, { ok: false, error: '推不出数据根' });
      const admin = await qunAdminMod();
      let qr = false;
      let msg = '';
      try {
        const lg = await qunLoginMod();
        const r = await lg.qunBrowserLoginStart(dr, { headless: true });
        msg = r.msg || '';
        if (r.cookie) {
          admin.saveQunCookie(dr, { ...r.cookie, at: Date.now() });
          return writeJson(res, 200, { ok: true, logged: true, uin: r.cookie.uin, msg });
        }
        qr = !!r.qrPath;
      } catch (e) { msg = String((e && e.message) || e); }
      if (!qr) {
        // 浏览器这条路不通 → 退回纯网络二维码（写的是同一个文件路径）
        try {
          const s = await admin.qunLoginStart(dr);
          qr = !!(s && s.ok && s.qrPath);
          if (s && s.msg) msg = (msg ? msg + ' / ' : '') + s.msg;
        } catch { /* ignore */ }
      }
      writeJson(res, 200, { ok: true, logged: false, needScan: qr, msg });
    } catch (e) { writeJson(res, 500, { ok: false, error: String((e && e.message) || e) }); }
  });

  /** 轮询扫码结果（顺带把挂着的登录会话推进一次） */
  route(ctx, 'GET', '/api/qqbot-settings/qun/poll', async (req, res) => {
    try {
      const ns = qunNsOf(req, null, res);
      if (ns === null) return;
      if (!qunNsGuard(res, ns)) return;
      const dr = qunRoot(ns);
      if (!dr) return writeJson(res, 200, { ok: true, logged: false });
      const admin = await qunAdminMod();
      try {
        const lg = await qunLoginMod();
        if (lg.qunLoginSessionAlive(dr)) {
          const w = await lg.qunBrowserLoginWait(dr, 2500);
          if (w.cookie) {
            admin.saveQunCookie(dr, { ...w.cookie, at: Date.now() });
            return writeJson(res, 200, { ok: true, logged: true, uin: w.cookie.uin });
          }
        }
      } catch { /* ignore */ }
      try {
        if (admin.qunLoginPending(dr)) {
          const p = await admin.qunLoginPoll(dr, 2500);
          if (p.done) return writeJson(res, 200, { ok: true, logged: true });
        }
      } catch { /* ignore */ }
      const c = admin.loadQunCookie(dr);
      writeJson(res, 200, { ok: true, logged: !!(c && c.skey), uin: c ? c.uin : '' });
    } catch (e) { writeJson(res, 500, { ok: false, error: String((e && e.message) || e) }); }
  });

  /** 成员搜索：?gc=群号&q=uin或昵称（q 可空 = 全量） */
  route(ctx, 'GET', '/api/qqbot-settings/qun/members', async (req, res) => {
    try {
      const ns = qunNsOf(req, null, res);
      if (ns === null) return;
      if (!qunNsGuard(res, ns)) return;
      const dr = qunRoot(ns);
      if (!dr) return writeJson(res, 400, { ok: false, error: '推不出数据根' });
      const u = new URL(req.url ?? '/', 'http://x');
      const gc = String(u.searchParams.get('gc') || '').trim();
      const q = String(u.searchParams.get('q') || '').trim();
      if (!gc) return writeJson(res, 400, { ok: false, error: 'gc 必填' });
      const mod = await qunAdminMod();
      const r = await mod.qunMembers(dr, gc, q || undefined);
      writeJson(res, 200, { ok: true, count: r.count, note: r.note, members: (r.members || []).slice(0, 300) });
    } catch (e) { writeJson(res, 200, { ok: false, error: qunErrHuman(String((e && e.message) || e)) }); }
  });

  /** 踢人 {gc, uins:[...]} */
  route(ctx, 'POST', '/api/qqbot-settings/qun/kick', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { ok: false, error: 'bad body' });
    const gc = String(body.gc || '').trim();
    const list = (Array.isArray(body.uins) ? body.uins : []).map((x) => String(x).trim()).filter(Boolean);
    if (!gc || !list.length) return writeJson(res, 400, { ok: false, error: 'gc / uins 必填' });
    try {
      const ns = qunNsOf(req, body, res);
      if (ns === null) return;
      if (!qunNsGuard(res, ns)) return;
      const dr = qunRoot(ns);
      if (!dr) return writeJson(res, 400, { ok: false, error: '推不出数据根' });
      const mod = await qunAdminMod();
      const rs = await mod.qunKick(dr, gc, list.slice(0, 20));
      const okCount = rs.filter((x) => x.ec === 0).length;
      writeJson(res, 200, { ok: okCount > 0, results: rs, msg: '成功 ' + okCount + '/' + rs.length });
    } catch (e) { writeJson(res, 200, { ok: false, error: qunErrHuman(String((e && e.message) || e)) }); }
  });

  /**
   * 官方 API 踢人（2026-11-17）
   *
   * 和老网页版 `qun/kick` 的区别：
   *   · 这个走**机器人自己的 token**（appId + appSecret），**不需要扫码**
   *   · 但只认 **member_openid**，不认 QQ 号
   *   · 老网页版能看 QQ 号，这个看不到（官方 listMembers 还在内邀中）
   *
   * 官方 2026-11-16 把「批量移除」从内邀改成正式开放，请求体只剩 `member_openids`
   * （`add_to_member_blacklist` 已从文档移除，这里不传）。
   *
   * ★ 2026-11-17 CodeRabbit 两条修正：
   *   ① **按目标实例取凭据** —— 面板可能操作的是第二个实例的群，原来固定取「第一个启用实例」
   *      ⇒ 第二个实例的群永远踢不动。现在用请求里的 `ns` 走 `groupClientOf(ns)`。
   *   ② **不要直接读 `bot.cfg.appSecret`** —— 用户在面板改密码时只写自有存储、不写 patch，
   *      直接读 patch 会拿到旧密钥 ⇒ 换 token 失败。`groupClientOf` 内部用的是合并后的真实值。
   */
  route(ctx, 'POST', '/api/qqbot-settings/qun/api-kick', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { ok: false, error: 'bad body' });
    const gid = String(body.gid || '').trim();
    const openids = (Array.isArray(body.openids) ? body.openids : []).map((x) => String(x).trim()).filter(Boolean);
    if (!gid) return writeJson(res, 400, { ok: false, error: 'gid 必填' });
    if (!openids.length) return writeJson(res, 400, { ok: false, error: 'openids 必填' });
    if (openids.length > 20) return writeJson(res, 400, { ok: false, error: '一次最多 20 个 openid' });
    try {
      // ① 按请求的 ns 解析实例（拿不到就用当前面板上下文兜底）
      const gc = await groupClientOf(String(body.ns || ''));
      if (!gc || !gc.client) return writeJson(res, 400, { ok: false, error: '找不到该账号实例（先确认 appId/appSecret 已配好）' });
      // ② 用实例自己的客户端（凭据是合并后的真实值）
      const r = await gc.client.removeMembers(gid, openids, false);
      if (r && r.ok === true) {
        writeJson(res, 200, { ok: true, data: r.data ?? {}, msg: '已提交移出 ' + openids.length + ' 人' });
      } else {
        const err = (r && r.err) || {};
        writeJson(res, 200, { ok: false, error: String(err.human || err.code || '平台无返回'), code: String(err.code || '') });
      }
    } catch (e) {
      writeJson(res, 200, { ok: false, error: String((e && e.message) || e) });
    }
  });

  /** 退出登录（清掉本地凭据，下次要重新扫码） */
  route(ctx, 'POST', '/api/qqbot-settings/qun/logout', async (req, res) => {
    try {
      // ★ 4.5③：body 可空（老面板不带 body 也照样能退出），ns 从 query 或 body 取
      const ns = qunNsOf(req, await readJsonBody(req).catch(() => null), res);
      if (ns === null) return;
      if (!qunNsGuard(res, ns)) return;
      const dr = qunRoot(ns);
      if (!dr) return writeJson(res, 400, { ok: false, error: '推不出数据根' });
      const mod = await qunAdminMod();
      mod.clearQunCookie(dr);
      try {
        const lg = await qunLoginMod();
        lg.qunLoginSessionClose(dr);
      } catch { /* ignore */ }
      writeJson(res, 200, { ok: true, msg: '已退出登录' });
    } catch (e) { writeJson(res, 500, { ok: false, error: String((e && e.message) || e) }); }
  });

  // ── 无上下文模式（2026-09-27 主人定）──
  //   会话级开关：dock 面板里对**某个会话**开启；开启后该会话每轮只带
  //   「@ 之前 N 条群消息 + 系统规则」，历史对话全部丢弃（大幅省 token）。
  //   开关存 {dataRoot}/.qqbot/contextless.json（由插件在 bootstrap 时初始化）。
  route(ctx, 'GET', '/api/qqbot-settings/contextless', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const key = (u.searchParams.get('sessionKey') || '').trim();
      const nsRaw = (u.searchParams.get('ns') || '').trim();
      // ★ 2026-12-05（CodeRabbit Minor · 未知 ns 回退）：带 ns 却匹配不到实例时拒绝，不回退。
      if (nsRaw && !isKnownNs(nsRaw)) {
        return writeJson(res, 404, { error: '实例 ' + nsRaw + ' 不存在（可能已被删除），请刷新面板重选实例' });
      }
      const ns = nsRaw || NS;
      const { mod } = await loadContextlessStore(ns);   // 先 init 到同一个 dataRoot（按 ns 选实例）
      if (!key) return writeJson(res, 200, { list: mod.listContextless() });
      const s = mod.getContextless(key);
      // ★ 2026-12-05（CodeRabbit #123 · Minor）：面板要能分辨「会话级显式设置」与「继承全局」。
      //   原来只回原始值：`smart` 是 undefined 时前端只看到"不是 true" ⇒ 显示成关闭，
      //   用户改别的设置再保存还会把 `smart:false` 写进去，等于把"继承"变成"显式关闭"，
      //   全局 contextlessSmart=true 对这会话永久失效。
      //   这里补**四个**派生字段（前端只读、不改存储）：smartExplicit / smartInherited / globalSmart / effectiveSmart。
      let globalSmart = false;
      try {
        // ★ 2026-12-05（CodeRabbit Minor）：按**设置命名空间**读，不能直接拿请求的 ns ——
        //   面板可能传的是实例 id，而插件按 cfg.settingsNs 存，读串了就会把"全局开着"显示成关。
        const nsSet = settingsNsFor(ns);
        const own = readOwnSettings(nsSet) || {};
        const base = (viewOf(ctx.settings, nsSet) || {}).value || {};
        globalSmart = (own.contextlessSmart === undefined ? base.contextlessSmart : own.contextlessSmart) === true;
      } catch { /* 拿不到配置就按 false：面板显示「跟随全局(关)」，不影响存储 */ }
      const explicit = typeof s?.smart === 'boolean';
      return writeJson(res, 200, {
        ...s,
        smartExplicit: explicit,
        smartInherited: !explicit,
        globalSmart,
        effectiveSmart: explicit ? s.smart === true : globalSmart,
      });
    } catch (e) {
      return writeJson(res, 500, { error: String((e && e.message) || e) });
    }
  });
  route(ctx, 'POST', '/api/qqbot-settings/contextless', async (req, res) => {
    try {
      const body = await readJsonBody(req);
      if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'body must be JSON object' });
      const key = String(body.sessionKey || '').trim();
      if (!key) return writeJson(res, 400, { error: 'sessionKey required' });
      // ★ 2026-12-05（外部审查 P2 + CodeRabbit Minor）：与 GET 同口径 —— 面板会带 ns，写到该实例的数据根。
      //   带 ns 却匹配不到实例时**拒绝**（见 isKnownNs 注释）：回退到"第一个启用实例"正是跨实例写入。
      const nsRaw = String(body.ns || '').trim();
      if (nsRaw && !isKnownNs(nsRaw)) {
        return writeJson(res, 404, { error: '实例 ' + nsRaw + ' 不存在（可能已被删除），拒绝写入其他实例' });
      }
      const ns = nsRaw || NS;
      // ★★ 2026-12-05（CodeRabbit Major · 多实例并发）：写入必须**显式带上本次请求的根**。
      //   只靠 loadContextlessStore() 绑定的模块级 storePath 是不够的 —— 两个请求交错时，
      //   A 的新会话会写进 B 的文件（删除同理）。根推不出来就 fail-closed：按 §26 的口径，
      //   "查不到归属"宁可报错，也不要回退到"唯一/最近那个"，那正是串实例的源头。
      const { mod, dataRoot: dr } = await loadContextlessStore(ns);
      if (!dr) return writeJson(res, 400, { error: '推不出该实例的数据根（检查 patch 里该 bot 的 cwd / dataRoot），未写入' });
      if (body.remove === true) {
        const removed = mod.clearContextlessIn(dr, key);
        return writeJson(res, 200, { ok: true, removed: removed !== false });
      }
      // 2026-10-01: smart = 无上下文模式·智能判断（与 window 互斥）
      // 2026-11-06: segment = 分段压缩（与 window 互斥；**与 smart 可以同时开** —— 2026-12-05 主人纠正，
      //             两者做的是不同的事：smart 决定历史怎么筛，segment 只压「上回合结束→本回合开始」那段）
      const next = mod.setContextlessIn(dr, key, { enabled: body.enabled, window: body.window, smart: body.smart, memoMax: body.memoMax, segment: body.segment, segmentKeep: body.segmentKeep, segmentScoreMin: body.segmentScoreMin });
      return writeJson(res, 200, { ok: true, value: next });
    } catch (e) {
      return writeJson(res, 500, { error: String((e && e.message) || e) });
    }
  });

  /**
   * 读 `known-chats.jsonl` 并解析成行数组（★ 4.5③：带 `mtimeMs:size` 缓存）。
   *
   * 这份台账被 3 个路由各读一遍（known-chats / session-lookup / 群列表补名），
   * 每次都是「整文件读 + 逐行 JSON.parse」。加缓存后空载轮询不再重复解析。
   *
   * ⚠️ 两个坑：
   *   ① **文件不存在时不缓存** —— 缓存"不存在"会让新建的台账永远读不到；
   *   ② 返回的数组是**共享只读**的，调用方不许原地改元素。
   */
  const knownChatsLinesCache = new Map();
  const KNOWN_CHATS_CACHE_MAX = 32;
  function knownChatsLinesOf(dataDir) {
    const file = join(dataDir, 'known-chats.jsonl');
    let stamp = '';
    try { const st = statSync(file); stamp = st.mtimeMs + ':' + st.size; } catch { return []; }
    const hit = knownChatsLinesCache.get(file);
    if (hit && hit.stamp === stamp) return hit.lines;
    const lines = [];
    try {
      const raw = readFileSync(file, 'utf8');
      for (const l of raw.split('\n')) {
        const t = l.trim();
        if (!t) continue;
        try {
          const o = JSON.parse(t);
          if (o && typeof o.id === 'string' && (o.scope === 'group' || o.scope === 'c2c') && o.id) lines.push(o);
        } catch { /* 坏行跳过 */ }
      }
    } catch { return []; }
    knownChatsLinesCache.set(file, { stamp, lines });
    if (knownChatsLinesCache.size > KNOWN_CHATS_CACHE_MAX) {
      const first = knownChatsLinesCache.keys().next().value;
      if (first !== undefined) knownChatsLinesCache.delete(first);
    }
    return lines;
  }
  route(ctx, 'GET', '/api/qqbot-settings/known-chats', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const store = dirOf(u, 'dataDir') ? getStickerStore(dirOf(u, 'dataDir')) : getStickerStore();
      const dataDir = store.dataDir;
      const lines = knownChatsLinesOf(dataDir).map((o) => ({
        ts: typeof o.ts === 'number' ? o.ts : 0,
        scope: o.scope,
        id: o.id,
        name: typeof o.name === 'string' ? o.name : undefined,
        ...(typeof o.unionGroupId === 'string' && o.unionGroupId ? { unionGroupId: o.unionGroupId } : {}),
        ...(o.isThread === true ? { isThread: true } : {}),
        ...(typeof o.parentId === 'string' && o.parentId ? { parentId: o.parentId } : {}),
        ...(typeof o.leftAt === 'number' ? { leftAt: o.leftAt } : {}),
        ...(o.leftCleared === true ? { leftCleared: true } : {}),
        ...(typeof o.rejectAt === 'number' ? { rejectAt: o.rejectAt } : {}),
        ...(typeof o.rejectReason === 'string' && o.rejectReason ? { rejectReason: o.rejectReason } : {}),
        ...(o.rejectCleared === true ? { rejectCleared: true } : {}),
      })).sort((a, b) => a.ts - b.ts);
      const map = new Map();
      for (const l of lines) {
        const key = l.scope + ':' + l.id;
        const isLifecycleOnly = l.leftAt !== undefined || l.leftCleared === true || l.rejectAt !== undefined || l.rejectCleared === true;
        let cur = map.get(key);
        if (!cur) {
          cur = { scope: l.scope, id: l.id, name: l.name, lastSeen: l.ts, count: isLifecycleOnly ? 0 : 1 };
          map.set(key, cur);
        } else {
          if (!isLifecycleOnly) cur.count += 1;
          if (l.ts >= cur.lastSeen) { cur.lastSeen = l.ts; if (l.name) cur.name = l.name; }
        }
        if (l.unionGroupId) cur.unionGroupId = l.unionGroupId;
        if (l.isThread === true) cur.isThread = true;
        if (l.parentId) cur.parentId = l.parentId;
        if (l.leftAt !== undefined) {
          cur.leftAt = l.leftAt;
        } else if (l.leftCleared === true || !isLifecycleOnly) {
          delete cur.leftAt;
        }
        if (l.rejectAt !== undefined) {
          cur.rejectAt = l.rejectAt;
          if (l.rejectReason) cur.rejectReason = l.rejectReason;
        } else if (l.rejectCleared === true) {
          delete cur.rejectAt;
          delete cur.rejectReason;
        }
      }
      const chats = [...map.values()].sort((a, b) => b.lastSeen - a.lastSeen).slice(0, 80);
      writeJson(res, 200, { chats });
    } catch (e) {
      writeJson(res, 500, { error: String(e?.message ?? e) });
    }
  });

  // ── 定时任务管理(会话内 AI 用 schedule_timer 建的: once/daily, .qqbot/timers.json) ──
  // 多账号: ?schedDir= / body.schedDir 指定账号定时目录(join(cwd,'.qqbot'));
  //   或 ?ns= / body.ns 指定实例标识（先校验存在性并归一到实际 settingsNs / 数据根，找不到则拒绝，绝不回退首实例）。
  // 本页只管 查看/开关/删除(新建在 QQ 会话里让 AI 建)。
  function timerStoreOf(schedDir, ns) {
    if (schedDir) return { store: getScheduleStore(schedDir) };
    const nsClean = String(ns || '').trim();
    if (nsClean) {
      if (!isKnownNs(nsClean)) {
        return { error: '实例 ' + nsClean + ' 不存在（可能已被删除），请刷新面板重选实例', status: 404 };
      }
      const nsSet = settingsNsFor(nsClean);
      // 1) 优先命中运行中实例按 settingsNs 注册的 store（与 bootstrap.ts 完全同源）
      if (typeof findScheduleStoreByNs === 'function') {
        const live = findScheduleStoreByNs(nsSet);
        if (live) return { store: live };
      }
      // 2) 未启动/未注册时，按该实例自身的数据根显式打开 {dataRoot}/.qqbot
      const dataRoot = resolveContextlessDataRoot(nsClean);
      if (dataRoot) return { store: getScheduleStore(join(dataRoot, '.qqbot')) };
      // 3) 显式指定了实例但无法定位目录 → 拒绝请求，禁止静默回退到首个实例
      return { error: '实例 ' + nsClean + ' 尚未配置数据目录，无法定位其定时任务存储', status: 404 };
    }
    return { store: getScheduleStore() };
  }
  function timerJobs(store) {
    const now = Date.now();
    return store.list().map((j) => ({
      id: j.id, kind: j.kind, scope: j.scope, peerId: j.peerId,
      atTime: j.atTime || null, dueAt: j.dueAt || null,
      prompt: j.prompt, createdAt: j.createdAt, enabled: j.enabled,
      lastRunDate: j.lastRunDate || null,
      nextFireAt: store.nextFireAt(j, now),
    }));
  }
  route(ctx, ['GET', 'POST'], '/api/qqbot-settings/timers', async (req, res) => {
    // POST = 旧版客户端统一 action: body {id, schedDir?, ns?, enabled?} —— enabled 存在=开关, 缺省=删除
    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body || typeof body.id !== 'string') return writeJson(res, 400, { error: 'id required' });
      const resolved = timerStoreOf(typeof body.schedDir === 'string' ? body.schedDir : '', body.ns);
      if (resolved.error) return writeJson(res, resolved.status || 404, { error: resolved.error });
      const store = resolved.store;
      const removing = body.enabled === undefined;
      const ok = removing ? store.remove(body.id) : store.setEnabled(body.id, body.enabled === true);
      try { store.flush(); } catch { /* ignore */ }
      if (!ok) return writeJson(res, 404, { error: '任务不存在' });
      return writeJson(res, 200, { ok: true });
    }
    const u = new URL(req.url ?? '/', 'http://x');
    const resolved = timerStoreOf(dirOf(u, 'schedDir'), u.searchParams.get('ns') || '');
    if (resolved.error) return writeJson(res, resolved.status || 404, { error: resolved.error });
    writeJson(res, 200, { jobs: timerJobs(resolved.store) });
  });
  // 开关: {id, enabled, schedDir?, ns?}
  route(ctx, 'POST', '/api/qqbot-settings/timers/toggle', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body.id !== 'string') return writeJson(res, 400, { error: 'id required' });
    const resolved = timerStoreOf(typeof body.schedDir === 'string' ? body.schedDir : '', body.ns);
    if (resolved.error) return writeJson(res, resolved.status || 404, { error: resolved.error });
    const store = resolved.store;
    const ok = store.setEnabled(body.id, body.enabled === true);
    try { store.flush(); } catch { /* ignore */ }
    if (!ok) return writeJson(res, 404, { error: '任务不存在' });
    writeJson(res, 200, { ok: true });
  });
  // 删除: {id, schedDir?, ns?}
  route(ctx, 'POST', '/api/qqbot-settings/timers/delete', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body.id !== 'string') return writeJson(res, 400, { error: 'id required' });
    const resolved = timerStoreOf(typeof body.schedDir === 'string' ? body.schedDir : '', body.ns);
    if (resolved.error) return writeJson(res, resolved.status || 404, { error: resolved.error });
    const store = resolved.store;
    const ok = store.remove(body.id);
    try { store.flush(); } catch { /* ignore */ }
    if (!ok) return writeJson(res, 404, { error: '任务不存在' });
    writeJson(res, 200, { ok: true });
  });

  // ── 账号与预设管理(第4 tab) ──
  // 账号实例声明在 cordis.patch.yml(改它需重启 dsh 生效); appSecret 明文存本机 profile, 勿提交 git。

  /** YAML 单引号标量(含 ' 转义为 '') */
  function yq(v) { return `'${String(v ?? '').replace(/'/g, "''")}'` }

  /**
   * 「需要引号才引」的标量写法（2026-11-08）。
   *
   * 为什么不是无脑 yq()：我们的 `- id:` 行**自己也会被解析回来**（isBotHead / botIdOf / insert 扫描），
   * 如果一律加引号，读回来的就是 `'im-qqbot-2'`（带引号）→ `/^im-qqbot/` 判不出来 → 实例直接消失。
   * 所以：**像标识符的原样写**（im-qqbot、im-qqbot-2），**其余一律加引号**（数字 1、true、含空格/冒号/中文…）。
   */
  function yqLoose(v) {
    const t = String(v ?? '');
    return /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(t) ? t : yq(t);
  }

  /** 去掉 YAML 标量外层的一对单引号（'' → ' 还原）；没引号则原样返回 */
  function unq(v) {
    const t = String(v ?? '');
    const m = /^'(.*)'$/.exec(t);
    return m ? m[1].replace(/''/g, "'") : t;
  }

  /**
   * **自愈历史遗留的裸数字 id**（2026-11-08，dsh-market issue #1071）。
   *
   * 用户完全可能把实例 id 填成 `1`、`2` 这种纯数字 —— 这是合法输入，不该拒绝。
   * 但裸写进 YAML 会被解析成 **number**：DSH loader 只判 falsy 所以照样收下，
   * 下游（插件市场等）对 id 调 `.split()` 就抛 TypeError，现象是"已安装列表空白 + 400 空 body + 零日志"。
   *
   * 所以：**允许用户填数字，但落盘一律转成字符串**（加引号），并且在每次写 patch 前
   * 把历史文件里已经裸写出来的数字 id 顺手补上引号（幂等）。
   */
  function quoteNumericIds(text) {
    try {
      const raw = String(text ?? '');
      // 必须感知 YAML 块标量（| / |- / > / >- 等），绝不能改写 persona 正文里的 `- id: 123` 示例行
      const parts = raw.split(/(\r?\n)/);
      let blockScalarIndent = -1;
      for (let i = 0; i < parts.length; i += 2) {
        const line = parts[i];
        const trimmed = line.trim();
        if (blockScalarIndent >= 0) {
          if (trimmed === '') continue;
          const indent = line.length - line.trimStart().length;
          if (indent > blockScalarIndent) continue;
          blockScalarIndent = -1;
        }
        if (trimmed === '' || trimmed.startsWith('#')) continue;
        const indent = line.length - line.trimStart().length;
        // 检测开启块标量的键或列表项：`- key: |-` 基线为 key 本身（含 `- ` 前缀），`key: |-` 与 `- |-` 基线为行首缩进
        const mListKey = /^(\s*)(-\s+)[^#\s][^:]*:\s*[|>](?:[+-][1-9]?|[1-9][+-]?)?(?:\s+#.*)?$/.exec(line);
        if (mListKey) {
          blockScalarIndent = mListKey[1].length + mListKey[2].length;
          continue;
        }
        if (
          /^\s*[^#\s][^:]*:\s*[|>](?:[+-][1-9]?|[1-9][+-]?)?(?:\s+#.*)?$/.test(line)
          || /^\s*-\s+[|>](?:[+-][1-9]?|[1-9][+-]?)?(?:\s+#.*)?$/.test(line)
        ) {
          blockScalarIndent = indent;
          continue;
        }
        parts[i] = line.replace(/^(\s*-\s*id:\s*)([0-9]+)(\s*)$/, (_m, a, b, c) => `${a}'${b}'${c}`);
      }
      return parts.join('');
    } catch { return text; }
  }
  /** appSecret 裸写规则: 纯安全字符直接裸, 否则单引号 */
  function ysec(v) { const s = String(v ?? ''); return /^[A-Za-z0-9+/=_\-]+$/.test(s) ? s : yq(s) }
  /** 顶层块行判断(0 缩进以 "- " 开头) */
  function isTopLine(l) { return /^-\s/.test(l) }
  /** 块头是 im-qqbot（含历史 im-tg）实例? */
  // ⚠️ 取值后必须 unq()：文件里可能是 `- id: '1'`（自动加过引号），带引号会让 BOT_ID_RE 判不出来
  function isBotHead(l) { const m = /^-\s*id:\s*(\S+)\s*$/.exec(l.trim()); return m ? BOT_ID_RE.test(unq(m[1])) : false }
  function botIdOf(headLine) { const m = /^-\s*id:\s*(\S+)\s*$/.exec(headLine.trim()); return m ? unq(m[1]) : '' }

  /** 解析 patch: 返回 {raw, bots:[{id,start,end,ins,cfg:{appId,appSecret,preset,cwd},disabled}], hasFile}
   *  patch 语义(宿主 dsh-app-boot applyEntryPatches): 顶层 `- id: X` 只能覆盖已存在 id(bundle insert 建的);
   *  新增实例必须 `- insert:` 包装(其下 4 空格 `- id: Y`)。本文件里两种形态都识别。 */
  function parsePatchFrom(rawText) {
    const hasFile = existsSync(PATCH_FILE);
    const raw = rawText !== undefined && rawText !== null ? String(rawText) : (hasFile ? readFileSync(PATCH_FILE, 'utf8') : '');
    // 行尾容错: 兼容 CRLF(2026-09-08 曾因 patch 被写成 CRLF 导致整段解析失败)
    const lines = raw.split(/\r?\n/);
    const bots = [];
    let i = 0;
    while (i < lines.length) {
      const t = lines[i];
      if (isTopLine(t) && isBotHead(t)) {
        // 顶层覆盖形态: head 缩进 0
        const id = botIdOf(t);
        const start = i;
        let j = i + 1;
        const cfg = {};
        let disabled = false;
        let inCfg = false;
        while (j < lines.length && (lines[j].trim() === '' || !isTopLine(lines[j]))) {
          const c = lines[j];
          if (/^\s{2}config:\s*$/.test(c)) inCfg = true;
          else if (/^\s{2}disabled:\s*true\s*$/.test(c)) disabled = true;
          else if (inCfg && /^\s{4}(\S[^:]*):\s*(.*)$/.test(c)) {
            const km = /^\s{4}(\S[^:]*):\s*(.*)$/.exec(c);
            cfg[km[1]] = km[2].trim().replace(/^'|'$/g, '').replace(/''/g, "'");
          }
          j += 1;
        }
        bots.push({ id, start, end: j, ins: false, cfg, disabled, headLine: start });
        i = j;
      } else if (isTopLine(t) && /^\s*-\s*insert:\s*$/.test(t)) {
        // insert 形态: 扫描其下全部 4 空格 `- id: <botId>` 条目，并在下一个同级 `- id:` 处精确截断块边界（绝不吞并同 insert 下相邻的非机器人插件）
        const insStart = i;
        let k = i + 1;
        while (k < lines.length && (lines[k].trim() === '' || (/^\s/.test(lines[k]) && !isTopLine(lines[k])))) {
          const c = lines[k];
          const m4 = /^\s{4}-\s*id:\s*(\S+)\s*$/.exec(c);
          if (m4 && BOT_ID_RE.test(unq(m4[1]))) {
            const id = unq(m4[1]);
            const headLine = k;
            let j = k + 1;
            const cfg = {};
            let disabled = false;
            let inCfg = false;
            while (
              j < lines.length
              && (lines[j].trim() === '' || (/^\s{2,}/.test(lines[j]) && !isTopLine(lines[j]) && !/^\s{4}-\s*id:\s*/.test(lines[j])))
            ) {
              const lc = lines[j];
              if (/^\s{6}config:\s*$/.test(lc)) inCfg = true;
              else if (/^\s{6}disabled:\s*true\s*$/.test(lc)) disabled = true;
              else if (inCfg && /^\s{8}(\S[^:]*):\s*(.*)$/.test(lc)) {
                const km = /^\s{8}(\S[^:]*):\s*(.*)$/.exec(lc);
                cfg[km[1]] = km[2].trim().replace(/^'|'$/g, '').replace(/''/g, "'");
              }
              j += 1;
            }
            bots.push({ id, start: insStart, end: j, ins: true, cfg, disabled, headLine });
            k = j;
            continue;
          }
          k += 1;
        }
        i = k;
      } else {
        i += 1;
      }
    }
    // ★ 2026-10-30 修 issue #33（同类问题一次收口）：
    //   patch 里**没写** cwd/dataRoot 的实例，解析结果里 cwd 一直是空，
    //   而下游一大票路由都是 `bot.cfg.dataRoot || bot.cwd` ⇒ 全拿到空串
    //   （qun/* 报「推不出数据根」；导出、图库、群台账、join-pending… 同理）。
    //   这里按插件 src/gateway/data-root.ts 的口径补默认值：
    //       dataRoot || {absCwd(cfg.cwd) || process.cwd()}/dshqqbot
    //   ⚠️ bot.cwd 的历史语义就是【数据根】，不是工作目录（cfg.cwd 才是工作目录）。
    for (const b of bots) {
      if (!b) continue;
      const cfg = b.cfg || {};
      if (b.cwd) continue;
      try {
        b.cwd = cfg.dataRoot
          ? String(cfg.dataRoot)
          : join(absCwd(cfg.cwd) || process.cwd(), 'dshqqbot');
      } catch { b.cwd = ''; }
    }
    return { raw, hasFile, bots };
  }
  /**
   * parsePatch 缓存（Batch 3.5）。
   *
   * 空载时 `bcTick` 等轮询每 1.5s 就会调一次 `parsePatch()`，每次都「读整个
   * cordis.patch.yml + 逐行解析」—— 实测空载 1 分钟约 400 次读盘。
   * 用 `mtimeMs:size` 指纹缓存后，文件没变就直接返回。
   *
   * ⚠️ **必须返回深拷贝**：`GET /group/join-summary` 里有
   * `bot.cfg = mergeOwnIntoCfg(bot.cfg || {}, …)` 这种**原地改返回值**的写法 ——
   * 直接返回缓存引用会把 ownSettings（含 appSecret/cwd/dataRoot）永久写进缓存，
   * 破坏 `effectiveRootOf` 的「清空覆盖」和 `saveInstances` 回填。
   */
  function patchStamp() {
    try {
      const st = statSync(PATCH_FILE);
      return `${st.mtimeMs}:${st.size}`;
    } catch { return ''; }
  }
  function deepClonePatch(v) {
    // 解析结果全是纯数据（id/start/end/cfg/raw/bots），JSON 深拷贝足够；比 reread+reparse 便宜得多
    return JSON.parse(JSON.stringify(v));
  }
  /** 从磁盘读取并解析(parsePatchFrom 的包装；Batch 3.5 加了 mtimeMs:size 缓存) */
  function parsePatch() {
    const stamp = patchStamp();
    if (patchCache && patchCache.stamp === stamp) return deepClonePatch(patchCache.value);
    const value = parsePatchFrom(undefined);
    patchCache = { stamp, value };
    return deepClonePatch(value);
  }

  /** 渲染一个实例块。主 im-qqbot(bundle 已 insert)→ 顶层覆盖; 新实例 → `- insert:` 包装(4/6/8 缩进) */
  function renderBotBlock(inst) {
    const id = String(inst.id || 'im-qqbot');
    const isMain = id === 'im-qqbot';
    const L0 = isMain ? 0 : 4; // 条目行缩进(主=0, insert 内=4)
    const pad0 = ' '.repeat(L0);
    const pad2 = ' '.repeat(L0 + 2);
    const pad4 = ' '.repeat(L0 + 4);
    const out = [];
    if (!isMain) out.push('- insert:');
    // ★ 2026-11-08（dsh-market issue #1071 指出）：**必须加引号**。
    //   实例 id 是用户填的，填「1」就会写出 `- id: 1` —— js-yaml 解析成 **number**，
    //   而 DSH loader 只判 falsy（数字 1 是 truthy，照收），下游市场插件对 id 调 `.split()`
    //   就抛 TypeError，表现成"已安装列表空白 + 400 空 body + 零日志"，极难排查。
    out.push(`${pad0}- id: ${yqLoose(id)}`);
    if (!isMain) out.push(`${pad2}name: '@zaofan/dsh-qqbot'`);
    if (inst.disabled) out.push(`${pad2}disabled: true`);
    const isOfficialIm = inst.transport === 'official-im';
    out.push(`${pad2}config:`);
    if (isOfficialIm) {
      out.push(`${pad4}transport: 'official-im'`);
      if (inst.platform) out.push(`${pad4}platform: ${yq(inst.platform)}`);
      if (inst.officialSatoriId) out.push(`${pad4}officialSatoriId: ${yq(inst.officialSatoriId)}`);
      if (inst.officialLabel) out.push(`${pad4}officialLabel: ${yq(inst.officialLabel)}`);
    }
    if (inst.appId) out.push(`${pad4}appId: ${yq(inst.appId)}`);
    if (!isOfficialIm && inst.appSecret) out.push(`${pad4}appSecret: ${ysec(inst.appSecret)}`);
    if (!isMain) out.push(`${pad4}settingsNs: ${yq(id)}`); // 多账号实例身份: settings 命名空间按实例唯一
    if (inst.preset) out.push(`${pad4}preset: ${yq(inst.preset)}`);
    out.push(`${pad4}requireMention: ${isOfficialIm ? 'true' : 'false'}`);
    out.push(`${pad4}historyLimit: 20`);
    if (inst.cwd) out.push(`${pad4}cwd: ${yq(inst.cwd)}`);
    if (inst.dataRoot) out.push(`${pad4}dataRoot: ${yq(inst.dataRoot)}`); // 数据根(可选; 保存时保留, 见 saveInstances)
    return out.join('\n');
  }

  /** 在已有条目块内只更新指定键，保留原结构(缩进/位置/未知字段如 groupAdmin、dataRoot、name)。
   *  ⚠️ 2026-09-10 新增: 原实现用 renderBotBlock 整块重建 —— 会把 insert: 下的 im-qqbot-2 提成顶层
   *  `- id: im-qqbot`(新版无此 entry, 直接让整棵插件树加载失败), 并丢掉 name/settingsNs/historyLimit/
   *  groupAdmin/dataRoot 等未在渲染里列出的字段。改为原地增量更新后结构不再被破坏。
   *  ⚠️ 2026-09-10 二次修复: 除更新已存在的键外, 还要**补写缺失的键**(如原本没有 cwd 的实例),
   *  否则前端填了 cwd 也保存不进去(实测 im-qqbot-3 只更新 3/4 个键)。disabled 走块头层(children of id)。
   *  @param {string[]} lines 文件全部行(会被原地修改)
   *  @param {number} start 块首行索引(含, 即 `- id:` 或 `- insert:` 行)
   *  @param {number} end 块结束行索引(不含)
   *  @param {Record<string,string>} kv 要写入的键值(值为字符串); 已存在则改, 缺失则按规矩新增
   *  @returns {number} 实际写入的键数 */
  function updateKeysInBlock(lines, start, end, kv) {
    // 块头行: insert 包装时块首是 `- insert:`, 真正的 `- id:` 在下一行
    let headIdx = start;
    for (let i = start; i < Math.min(start + 3, end); i += 1) {
      if (/^\s*-\s*id:/.test(lines[i])) { headIdx = i; break; }
    }
    const headIndent = ((lines[headIdx] ?? '').match(/^\s*/) ?? [''])[0].length;
    const childIndent = headIndent + 2;      // name: / disabled: / config: 的缩进

    const pending = new Map(Object.entries(kv));
    let touched = 0;
    // ① 已存在的键: 原地改写(保留原缩进)
    for (let i = headIdx + 1; i < end && pending.size > 0; i += 1) {
      const m = /^(\s*)([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(lines[i]);
      if (!m) continue;
      const key = m[2];
      if (!pending.has(key)) continue;
      lines[i] = `${m[1]}${key}: ${pending.get(key)}`;
      pending.delete(key);
      touched += 1;
    }
    if (pending.size === 0) return touched;

    // ② 缺失的键: 找本条目自己的 `config:` 行(缩进 = childIndent, 避免命中嵌套的 groupAdmin 等)
    let cfgLine = -1;
    for (let i = headIdx + 1; i < end; i += 1) {
      if (new RegExp(`^\\s{${childIndent}}config:\\s*$`).test(lines[i])) { cfgLine = i; break; }
    }
    const keyIndent = childIndent + 2;       // config 下子键的缩进
    const addLines = [];
    for (const [key, val] of pending) {
      // disabled 属于条目层(childIndent), 也放这里 —— YAML 不要求键顺序
      addLines.push(`${' '.repeat(key === 'disabled' ? childIndent : keyIndent)}${key}: ${val}`);
    }
    if (cfgLine >= 0) {
      // 找 config: 之下最后一个同级键(含其子块), 插在后面。
      // 注意: 同级键的缩进 == keyIndent(不是 >), 用 >= 才能走到最后一个键;
      //       带子块的键(如 groupAdmin:) 其子行缩进 > keyIndent 也要一并跨过。
      let scan = cfgLine + 1;
      let lastLine = cfgLine;
      while (scan < end) {
        const blank = lines[scan].trim() === '';
        const ind = ((lines[scan].match(/^\s*/) ?? [''])[0]).length;
        if (!blank && ind >= keyIndent) { lastLine = scan; scan += 1; continue; }
        break;
      }
      lines.splice(lastLine + 1, 0, ...addLines);
    } else {
      // 没有 config: —— 在块头后补一个 config: 再放键
      let insertAt = end;
      for (let i = headIdx + 1; i < end; i += 1) {
        const ind = ((lines[i].match(/^\s*/) ?? [''])[0]).length;
        if (lines[i].trim() !== '' && ind <= headIndent && /- /.test(lines[i])) { insertAt = i; break; }
      }
      lines.splice(insertAt, 0, `${' '.repeat(childIndent)}config:`, ...addLines);
    }
    return touched + addLines.length;
  }


  /** 保存实例清单(全量同步; 行级重建, 其它插件行/注释原样保留)
   *  借鉴 dsh-qqbot-panel(2026-09-06): appSecret 空值/掩码(********) = 保留原值,
   *  只有提供全新非掩码值才覆盖 —— 前端只回显掩码, 不会因漏传/未改而误清 secret。
   *  ⚠️ 2026-09-09: dataRoot 同理 —— 前端不编辑它, 保存时必须保留原值,
   *     否则 accounts/save 会把 patch.yml 里的 dataRoot 覆盖掉(图库路径回退 cwd 的根因)。
   *  ⚠️ 2026-09-10: 已存在的条目改为"原地只更新字段", 不再整块重建(见 updateKeysInBlock 注释)。 */
  function saveInstances(instances) {
    // ★ 评审 Minor：**写路径必须读磁盘最新内容**（不走 parsePatch 缓存）——
    //   缓存若因"同字节数 + 同 mtimeMs"失效（外部工具保留 mtime 写入），
    //   会拿旧 raw 生成 .bak 和新文件，把外部改动静默回滚。
    const { raw, hasFile, bots } = parsePatchFrom(undefined);
    if (!hasFile) return { ok: false, error: '找不到 cordis.patch.yml(仅 web profile 支持)' };
    const lines = raw.split('\n');
    const removals = [];
    const updates = [];
    const appends = [];
    const targetIds = new Set(instances.filter((x) => !x.remove).map((x) => String(x.id)));
    // 删除: 只删「没被提交的机器人条目」或显式 remove 的条目, 且范围严格限定在该条目自身:
    //   起点 = 它自己的 `- id:` 行(headLine, 不是包裹它的 `- insert:` 行),
    //   终点 = 下一个同级机器人条目的 headLine(或该 insert 块结束)。
    // ⚠️ 2026-09-10 事故一: 原用 { start: b.start }(insert 包装时为 `- insert:` 行) 且 end 取块末,
    //    导致同一 insert 下的其它插件条目(mcp-chrome)被连带删除。现改为按 headLine 精确切分。
    // ⚠️ 2026-09-10 事故二: 前端把"空骨架实例"(如用于禁用幽灵 im-qqbot 的 `- id: im-qqbot`
    //    + disabled: true, appId/appSecret 均为空)过滤掉不提交 → 会被当成"要删除"而误删,
    //    删掉后下次启动又触发扫码。故: 无凭据(appId/appSecret 皆空)的条目一律保留, 不参与自动删除。
    const removeIds = new Set(instances.filter((x) => x.remove).map((x) => String(x.id)));
    const doomed = bots.filter((b) => {
      if (removeIds.has(b.id)) return true;
      if (targetIds.has(b.id)) return false;
      const hasCred = !!(b.cfg?.appId || b.cfg?.appSecret || b.cfg?.officialSatoriId || b.cfg?.transport === 'official-im');
      return hasCred;
    });
    for (const b of doomed) {
      const sameGroup = bots
        .filter((o) => o !== b && o.ins === b.ins && o.start === b.start && o.headLine > b.headLine)
        .sort((x, y) => x.headLine - y.headLine);
      // 严守 b.end 上界，避免同 insert 块内两机器人之间夹着的非机器人插件被连带删除
      const nextHead = sameGroup.length ? Math.min(sameGroup[0].headLine, b.end) : b.end;
      let tail = nextHead;
      while (tail > b.headLine + 1 && (lines[tail - 1] ?? '').trim() === '') tail -= 1;
      removals.push({ start: b.headLine, end: tail });
    }
    for (const inst of instances) {
      if (inst.remove) continue;
      const orig = bots.find((b) => b.id === String(inst.id));
      const origNs = orig ? (yamlScalar(orig.cfg?.settingsNs) || String(orig.id)) : '';
      // 新建账号统一与 renderBotBlock 保持一致，锁定槽名为实例 id，避免自定义 settingsNs 与宿主条目分歧或写串他槽
      const resolvedNs = orig ? origNs : String(inst.id);
      if (orig && inst.settingsNs !== undefined && String(inst.settingsNs).trim() && String(inst.settingsNs).trim() !== origNs) {
        return { ok: false, error: `账号 ${inst.id} 不允许在批量保存中修改既有 settingsNs（当前为 ${origNs}）` };
      }
      // 掩码/空 → 保留原 secret(仅当原值存在; 全新账号本就无原值则维持空)
      // ⚠️ 2026-10-25 修「什么都不改、再点一次保存，appSecret 就变回 cordis.patch.yml 里的旧值」：
      //   回填源必须是**插件自有存储**（{DSH_HOME}/qqbot-settings/<ns>.json，用户真正保存过的那份），
      //   绝不能拿 patch 里的 appSecret 顶着。
      //   原因链：/api/qqbot-settings/accounts 只回掩码(SECRET_MASK)，前端提交的必然是空或掩码 →
      //   旧代码从 orig.cfg.appSecret 取 patch 值（自 2026-09-24 起 patch 就再没被写过，那是历史旧值）
      //   → 写进自有存储 → 覆盖用户刚存的新密码。第一次保存正常、第二次必坏，症状完全吻合。
      let secret = String(inst.appSecret ?? '');
      if (!secret || secret === SECRET_MASK) {
        let ownSecret = '';
        try { ownSecret = String(readOwnSettings(resolvedNs).appSecret || ''); } catch { /* 读不到才走 patch 兜底 */ }
        secret = ownSecret || (orig?.cfg?.appSecret ? String(orig.cfg.appSecret) : '');
      }
      // 前端不编辑 dataRoot → 保留原值(2026-09-09: 曾因保存覆盖丢失导致图库路径回退 cwd)
      let dataRoot = inst.dataRoot;
      if (dataRoot === undefined && orig?.cfg?.dataRoot) dataRoot = orig.cfg.dataRoot;

      // 合并单实例 telegramHost 凭据（掩码/空值保留自有存储或未脱敏配置原值，绝不把 '********' 或 '__REDACTED__' 写盘）
      const mergeTelegramHost = (nsKey, incoming, fallbackPrev) => {
        if (!incoming || typeof incoming !== 'object') return undefined;
        let prevTg = (fallbackPrev && typeof fallbackPrev === 'object') ? fallbackPrev : {};
        try {
          const own0 = readOwnSettings(nsKey);
          if (own0 && own0.telegramHost && typeof own0.telegramHost === 'object') {
            prevTg = { ...prevTg, ...own0.telegramHost };
          }
        } catch { /* ignore */ }
        const enabled = incoming.enabled === true;
        const rawMode = incoming.mode === 'bot-api' || incoming.mode === 'mtproto'
          ? incoming.mode
          : (prevTg.mode === 'bot-api' || prevTg.mode === 'mtproto' ? prevTg.mode : undefined);
        let botToken = String(incoming.botToken ?? '').trim();
        if (isMaskedSecret(botToken)) botToken = isMaskedSecret(prevTg.botToken) ? '' : String(prevTg.botToken).trim();
        let apiHash = String(incoming.apiHash ?? '').trim();
        if (isMaskedSecret(apiHash)) apiHash = isMaskedSecret(prevTg.apiHash) ? '' : String(prevTg.apiHash).trim();
        const rawApiId = incoming.apiId !== undefined && String(incoming.apiId).trim() !== ''
          ? Number(incoming.apiId)
          : (prevTg.apiId !== undefined ? Number(prevTg.apiId) : undefined);
        const apiId = Number.isInteger(rawApiId) && rawApiId > 0 ? rawApiId : undefined;
        const mode = rawMode ?? (apiId !== undefined && apiHash ? 'mtproto' : 'bot-api');
        const proxy = incoming.proxy !== undefined
          ? restoreMaskedProxyUrl(incoming.proxy, prevTg.proxy)
          : String(prevTg.proxy ?? '').trim();
        const richMessages = (incoming.richMessages === 'auto' || incoming.richMessages === 'on' || incoming.richMessages === 'off')
          ? incoming.richMessages
          : ((prevTg.richMessages === 'on' || prevTg.richMessages === 'off') ? prevTg.richMessages : 'auto');
        const linkPreview = incoming.linkPreview !== undefined ? !!incoming.linkPreview : !!prevTg.linkPreview;
        const out = { enabled, mode, proxy, richMessages, linkPreview };
        if (botToken) out.botToken = botToken;
        if (apiId !== undefined) out.apiId = apiId;
        if (apiHash) out.apiHash = apiHash;
        if (prevTg.testMode !== undefined) out.testMode = !!prevTg.testMode;
        return out;
      };
      const baseTgFromConfig = readRawTelegramHostFromConfig(ctx.settings, resolvedNs, String(inst.id));
      const mergedTgHost = mergeTelegramHost(resolvedNs, inst.telegramHost, baseTgFromConfig);
      if (mergedTgHost?.enabled && mergedTgHost.botToken) {
        const tm = /^(\d{5,20}):[A-Za-z0-9_-]{20,}$/.exec(mergedTgHost.botToken);
        if (tm) {
          inst.transport = 'official-im';
          inst.platform = 'telegram';
          inst.officialSatoriId = `telegram:${tm[1]}`;
          inst.appId = tm[1];
        }
      }

      if (orig) {
        const kv = {};
        // ✅ 2026-09-24：已有账号的 appId/appSecret/preset/cwd 只写**自有存储**，不再写 patch。
        //    原因：patch 里 - insert: 下挂多条目时，updateKeysInBlock 的块边界会跨到隔壁条目，
        //    实测把 im-qqbot-2 的凭据写进了 mcp-chrome、并给 im-qqbot-3 追加重复键。
        //    插件启动时自有存储会覆盖 patch 值，所以只写自有存储完全等效，且绝不会写歪。
        //    disabled 例外：它是宿主的 entry 属性、不在 config 里，必须继续写 patch。
        if (inst.disabled !== undefined) kv.disabled = inst.disabled ? 'true' : 'false';
        // ★★ 4.4（第二版修正）：这里原来有**两行** push ——
        //   上面一行带 `if (Object.keys(kv).length)` 守卫，紧跟着又一行**无条件** push 同样的内容。
        //   后果：同一个 id 进 updates 两次 ⇒ `updateKeysInBlock` 对同一块跑两遍
        //   （该方法会插入不存在的键 ⇒ 重复插入 / 顺序错乱）。只保留带守卫的那一行。
        if (Object.keys(kv).length) updates.push({ id: String(inst.id), kv });
      } else {
        appends.push(renderBotBlock({ ...inst, appSecret: secret, dataRoot }));
      }
    }
    // 先删块(倒序), 再逐条原地改字段。
    // ⚠️ 每次更新前重新 parsePatch 取最新下标: splice 过(删除或插入新键)之后,
    //    之前算好的 start/end 会错位, 曾导致插入落到错误缩进上把 YAML 写坏。
    for (const r of removals.sort((a, b) => b.start - a.start)) lines.splice(r.start, r.end - r.start);
    for (const u of updates) {
      let fresh = null;
      try {
        const reparsed = parsePatchFrom(lines.join('\n'));
        fresh = reparsed.bots.find((b) => b.id === u.id) ?? null;
      } catch { fresh = null; }
      if (!fresh) continue;
      // 使用该条目自身的 headLine 作为更新起点，避免共享 - insert: 块时误改同组第一个条目的属性
      updateKeysInBlock(lines, fresh.headLine ?? fresh.start, fresh.end, u.kv);
    }
    let out = lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
    if (appends.length) out += (out.trimEnd() ? '\n' : '') + appends.join('\n') + '\n';
    writeFileSync(`${PATCH_FILE}.bak`, raw, 'utf8');
    // ✅ 2026-09-24 兜底①：写前按 (条目,缩进,键) 去重。
    //    起因：`- insert:` 下挂多条目时块边界会跨到隔壁条目，曾把凭据写进 mcp-chrome、
    //    并给 im-qqbot-3 追加重复键；重复键会让宿主 YAML 解析抛错、dsh 完全起不来。
    out = dedupeYamlKeys(out);
    // ✅ 2026-09-24 兜底②：统一事务化写入所有实例的自有存储（仅对实际写成功的槽位登记快照，任一 Telegram 托管写入或 patch 写入失败即全量回滚，绝不触碰未写或被 NS_CONFLICT 拒绝的槽位）。
    const ownSnapshots = new Map();
    const rollbackOwnSettings = () => {
      for (const [nsKey, snap] of ownSnapshots.entries()) {
        try {
          const p = ownSettingsPath(nsKey);
          if (snap.existed) writeFileSync(p, snap.raw, 'utf8');
          else {
            if (existsSync(p)) rmSync(p, { force: true });
            // 若本次新建槽连带写出了新的写入者指纹，回滚时一并清除，防残留锁阻断其他 profile
            if (!snap.writerExisted) {
              const wp = nsWriterPath(nsKey);
              if (existsSync(wp)) rmSync(wp, { force: true });
            }
          }
          try { ownSettingsCache.delete(ownCacheKeyOf(nsKey)); } catch { /* ignore */ }
        } catch { /* best-effort rollback */ }
      }
    };
    const changedEntries = [];
    for (const inst of instances) {
      if (inst.remove) continue;
      // 已有自定义 settingsNs 的条目沿用 patch 中的原 settingsNs（统一 yamlScalar 去引号）；新建条目锁定为实例 id 与 renderBotBlock 保持一致
      const origForNs = bots.find((b) => b.id === String(inst.id));
      const nsKey = origForNs
        ? (yamlScalar(origForNs.cfg?.settingsNs) || String(origForNs.id))
        : String(inst.id);
      let snap = null;
      if (!ownSnapshots.has(nsKey)) {
        const p = ownSettingsPath(nsKey);
        if (existsSync(p)) {
          try {
            snap = { existed: true, raw: readFileSync(p, 'utf8'), writerExisted: true };
          } catch (snapErr) {
            // 只有本次要写 Telegram 托管的事务槽才必须拿到快照（失败即中止，防误删原文件）；
            // 其余槽沿用基线语义：读不到快照不阻断整批（例如运营方原本仍能落盘的停用操作）。
            const mustSnapshot = !!(inst.telegramHost && typeof inst.telegramHost === 'object');
            if (mustSnapshot) {
              rollbackOwnSettings();
              return { ok: false, error: `读取账号 ${nsKey} 原有设置快照失败（已中止写入以保护原文件）: ${snapErr?.message ?? snapErr}` };
            }
            snap = null;
          }
        } else {
          snap = { existed: false, raw: '', writerExisted: existsSync(nsWriterPath(nsKey)) };
        }
      }
      const cur = readOwnSettings(nsKey);
      let sec = String(inst.appSecret ?? '');
      // 掩码/空 = 保留原值；原值只认自有存储（上面已保证自己这份是最新的），不再回看 patch。
      if (!sec || sec === SECRET_MASK) sec = cur.appSecret ? String(cur.appSecret) : '';
      if (inst.transport !== undefined) cur.transport = String(inst.transport);
      if (inst.platform) cur.platform = String(inst.platform);
      if (inst.officialSatoriId) cur.officialSatoriId = String(inst.officialSatoriId);
      if (inst.officialLabel !== undefined) cur.officialLabel = String(inst.officialLabel);
      if (inst.appId !== undefined) cur.appId = inst.appId;
      if (sec) cur.appSecret = sec;
      if (inst.telegramHost && typeof inst.telegramHost === 'object') {
        const baseTg = readRawTelegramHostFromConfig(ctx.settings, nsKey);
        const prevTg = {
          ...(baseTg || {}),
          ...((cur.telegramHost && typeof cur.telegramHost === 'object') ? cur.telegramHost : {}),
        };
        const thIn = inst.telegramHost;
        let tok = String(thIn.botToken ?? '').trim();
        if (isMaskedSecret(tok)) tok = isMaskedSecret(prevTg.botToken) ? '' : String(prevTg.botToken).trim();
        let ah = String(thIn.apiHash ?? '').trim();
        if (isMaskedSecret(ah)) ah = isMaskedSecret(prevTg.apiHash) ? '' : String(prevTg.apiHash).trim();
        const rawAid = thIn.apiId !== undefined && String(thIn.apiId).trim() !== ''
          ? Number(thIn.apiId)
          : (prevTg.apiId !== undefined ? Number(prevTg.apiId) : undefined);
        const aid = Number.isInteger(rawAid) && rawAid > 0 ? rawAid : undefined;
        const rawMode = thIn.mode === 'bot-api' || thIn.mode === 'mtproto'
          ? thIn.mode
          : (prevTg.mode === 'bot-api' || prevTg.mode === 'mtproto' ? prevTg.mode : undefined);
        const mode = rawMode ?? (aid !== undefined && ah ? 'mtproto' : 'bot-api');
        const px = thIn.proxy !== undefined
          ? restoreMaskedProxyUrl(thIn.proxy, prevTg.proxy)
          : String(prevTg.proxy ?? '').trim();
        const rm = (thIn.richMessages === 'auto' || thIn.richMessages === 'on' || thIn.richMessages === 'off')
          ? thIn.richMessages
          : ((prevTg.richMessages === 'on' || prevTg.richMessages === 'off') ? prevTg.richMessages : 'auto');
        const nextTg = {
          enabled: thIn.enabled === true,
          mode,
          proxy: px,
          richMessages: rm,
          linkPreview: thIn.linkPreview !== undefined ? !!thIn.linkPreview : !!prevTg.linkPreview,
        };
        if (tok) nextTg.botToken = tok;
        if (aid !== undefined) nextTg.apiId = aid;
        if (ah) nextTg.apiHash = ah;
        if (prevTg.testMode !== undefined) nextTg.testMode = !!prevTg.testMode;
        cur.telegramHost = nextTg;
      }
      if (inst.preset) cur.preset = String(inst.preset);
      if (inst.cwd) cur.cwd = String(inst.cwd);
      if (inst.dataRoot) cur.dataRoot = String(inst.dataRoot);
      if (inst.disabled !== undefined) cur.disabled = !!inst.disabled;
      try {
        writeOwnSettings(nsKey, cur);
        if (snap && !ownSnapshots.has(nsKey)) ownSnapshots.set(nsKey, snap);
        changedEntries.push({ nsKey, disabled: !!cur.disabled });
      } catch (writeErr) {
        if (inst.telegramHost && typeof inst.telegramHost === 'object') {
          rollbackOwnSettings();
          return { ok: false, error: `保存账号 ${nsKey} 的 Telegram 托管凭据失败: ${writeErr?.message ?? writeErr}` };
        }
      }
    }
    try {
      writeFileSync(PATCH_FILE, quoteNumericIds(out), 'utf8');
    } catch (patchErr) {
      rollbackOwnSettings();
      return { ok: false, error: `写入 ${PATCH_FILE} 失败: ${patchErr?.message ?? patchErr}` };
    }
    patchCache = null;   // ★ Batch 3.5：写盘后失效（防 Windows 同毫秒同字节改写撞 mtimeMs:size 指纹）
    return { ok: true, file: PATCH_FILE, needRestart: true, _changedEntries: changedEntries };
  }

  /** 按停用→等拆旧完成→启用的顺序通知各实例热重载；即使拆旧超过 5s，启用方也严格挂在拆旧完成之后触发，防抢跑撞锁 */
  async function notifySettingsChangedOrdered(changedEntries) {
    if (!Array.isArray(changedEntries) || !changedEntries.length) return;
    const disabledList = changedEntries.filter((x) => x && x.disabled);
    const enabledList = changedEntries.filter((x) => x && !x.disabled);
    const emitEnabled = () => {
      for (const item of enabledList) {
        try { ctx.emit('qqbot/settings-changed', item.nsKey); } catch { /* ignore */ }
      }
    };
    if (disabledList.length) {
      const teardownWaiters = [];
      for (const item of disabledList) {
        try { ctx.emit('qqbot/settings-changed', item.nsKey, teardownWaiters); } catch { /* ignore */ }
      }
      if (teardownWaiters.length) {
        const chained = Promise.allSettled(teardownWaiters).then(() => {
          emitEnabled();
        });
        await Promise.race([
          chained,
          new Promise((r) => setTimeout(r, 5000)),
        ]);
        return;
      }
    }
    emitEnabled();
  }


  // 账号列表(多账号: 每条带 settings ns 与数据目录, 供二级 UI 按账号读写)
  // 借鉴 zhengjy01/dsh-qqbot-panel(2026-09-06): appSecret 只回显掩码(不泄露明文),
  // 并带 hasSecret 供前端区分"已保存"与"真空"; 保存时空值/掩码 = 保留原 secret。

  route(ctx, 'GET', '/api/qqbot-settings/accounts', async (_req, res) => {
    try {
      const { bots, hasFile } = parsePatch();
      const reg = await import('./dist/features/session-registry.js');
      writeJson(res, 200, {
        hasFile,
        instances: bots.map((b) => {
          // ⚠️ 2026-09-28 修：保存时 cwd/preset/appId 只写【自有存储】(见 saveInstances 的 2026-09-24 注释)，
          //   但回显原先只读 patch → 界面上填过的 cwd/preset 保存后就"变空"/"显示旧值"。
          //   **自有存储优先**（那是用户在设置页保存的最新值；patch 是历史旧值），与 /read 一致。
          let ownCfg = {};
          const acctNs = yamlScalar(b.cfg?.settingsNs) || String(b.id);
          try { ownCfg = readOwnSettings(acctNs) || {}; } catch { ownCfg = {}; }
          const pickOwn = (k) => {
            const o = ownCfg[k];
            if (o !== undefined && o !== '') return o;
            const c = b.cfg ? b.cfg[k] : undefined;
            return c !== undefined && c !== '' ? c : '';
          };
          const cwd = pickOwn('cwd');
          const presetMerged = pickOwn('preset');
          const appIdMerged = pickOwn('appId');
          const hasSecretMerged = !!pickOwn('appSecret');
          const transportMerged = pickOwn('transport') === 'official-im' ? 'official-im' : 'qq';
          const officialSatoriId = effectiveOfficialSatoriIdFor(b, ownCfg);
          const platformMerged = pickOwn('platform') || (transportMerged === 'official-im' && officialSatoriId.includes(':') ? officialSatoriId.split(':')[0] : 'qq');
          const officialLabel = ownCfg.officialLabel !== undefined ? String(ownCfg.officialLabel) : String(b.cfg?.officialLabel ?? '');
          const cfgTgHost = readRawTelegramHostFromConfig(ctx.settings, b.id);
          const patchTgHost = (b.cfg?.telegramHost && typeof b.cfg.telegramHost === 'object') ? b.cfg.telegramHost : undefined;
          const ownTgHost = (ownCfg.telegramHost && typeof ownCfg.telegramHost === 'object') ? ownCfg.telegramHost : undefined;
          const rawTgHost = (cfgTgHost || patchTgHost || ownTgHost)
            ? { ...(cfgTgHost || {}), ...(patchTgHost || {}), ...(ownTgHost || {}) }
            : undefined;
          const hasTgBotToken = Boolean(rawTgHost && !isMaskedSecret(rawTgHost.botToken));
          const hasTgApiHash = Boolean(rawTgHost && !isMaskedSecret(rawTgHost.apiHash));
          const tgMode = rawTgHost
            ? (rawTgHost.mode === 'bot-api' || rawTgHost.mode === 'mtproto'
              ? rawTgHost.mode
              : (Number.isInteger(Number(rawTgHost.apiId)) && Number(rawTgHost.apiId) > 0 && hasTgApiHash ? 'mtproto' : 'bot-api'))
            : 'bot-api';
          const telegramHost = rawTgHost
            ? {
                enabled: rawTgHost.enabled === true,
                mode: tgMode,
                botToken: hasTgBotToken ? SECRET_MASK : '',
                hasBotToken: hasTgBotToken,
                apiId: rawTgHost.apiId ?? '',
                apiHash: hasTgApiHash ? SECRET_MASK : '',
                hasApiHash: hasTgApiHash,
                proxy: maskProxyUrlForUi(rawTgHost.proxy),
                richMessages: rawTgHost.richMessages === 'on' || rawTgHost.richMessages === 'off' ? rawTgHost.richMessages : 'auto',
                linkPreview: !!rawTgHost.linkPreview,
              }
            : undefined;
          const officialSelfId = appIdMerged || (officialSatoriId.includes(':') ? officialSatoriId.slice(officialSatoriId.indexOf(':') + 1) : '');
          // 数据根与 dist 侧保持单一事实口径: QQ 未配 dataRoot → `{cwd}/dshqqbot`; 官方 IM 未配 dataRoot → `{cwd}/dshqqbot-im/<platform>-<selfId>`
          const droot = pickOwn('dataRoot') || b.cfg?.dataRoot
            || (transportMerged === 'official-im'
              ? defaultOfficialDataRootOf(cwd, platformMerged, officialSelfId)
              : (cwd ? join(cwd, 'dshqqbot') : ''));
          return {
            id: b.id,
            ns: b.id, // settings 命名空间 = 实例 id(主 im-qqbot; 非主实例 render 已写 settingsNs=id)
            transport: transportMerged,
            platform: platformMerged,
            officialSatoriId,
            officialLabel,
            ...(telegramHost ? { telegramHost } : {}),
            appId: appIdMerged || (transportMerged === 'official-im' && officialSatoriId.includes(':') ? officialSatoriId.slice(officialSatoriId.indexOf(':') + 1) : ''),
            appSecret: hasSecretMerged ? SECRET_MASK : '', // 掩码回显(借鉴 panel: masked)
            hasSecret: hasSecretMerged,
            preset: presetMerged,
            cwd,
            disabled: !!b.disabled || ownCfg.disabled === true,
            online: typeof reg.isBotOnline === 'function' ? reg.isBotOnline(b.id) : false, // 在线状态(bot ws ready 事件驱动)
            // 账号数据目录(各号各库各定时): 图库={cwd}/表情包, 定时={cwd}/.qqbot
            dataDir: droot ? join(droot, '表情包') : '',
            schedDir: droot ? join(droot, '.qqbot') : '',
            // ★ 2026-10-27 补：把**数据根本身**也回给前端。
            //   上面 dataDir 是「图库目录」({dataRoot}/表情包)，不是 dataRoot ——
            //   扩展 UI 按 dataRoot 扫（{dataRoot}/.qqbot-extensions/ui/），拿 dataDir 会找错地方。
            dataRoot: droot || '',
          };
        }),
      });
    } catch (e) { writeJson(res, 500, { error: String(e?.message ?? e) }); }
  });
  /** 按运行时口径解析 QQ appId 的环境占位符（__FROM_ENV__ / process.env.*），用于同号碰撞检查 */
  /** 官方 IM 默认数据根隔离路径（与 dist/im-bridge/runner.ts 单一事实口径，防共享 cwd 撞 QQ 数据根） */
  function defaultOfficialDataRootOf(cwd, platform, selfId) {
    if (!cwd) return '';
    const safePlat = String(platform || '').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'im';
    const safeSelf = String(selfId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'bot';
    return join(cwd, 'dshqqbot-im', `${safePlat}-${safeSelf}`);
  }
  /** Telegram Bot Token → 派生 satoriId（telegram:<botId>）；格式不符返回 '' */
  function telegramSatoriIdOfToken(tok) {
    const m = /^(\d{5,20}):[A-Za-z0-9_-]{20,}$/.exec(String(tok ?? '').trim());
    return m ? `telegram:${m[1]}` : '';
  }
  /**
   * 账号当前的有效官方身份：与运行时 src/index.ts resolveEffectiveOfficialSatoriId 同口径 ——
   * Telegram 托管启用且 Token 合法时，以 Token 派生的 telegram:<botId> 为准（换 Token = 换 bot）；
   * 否则回退已保存的 officialSatoriId（自有存储优先，patch 兜底）。
   * 供 official-im/list、official-im/claim、/accounts、accounts/save 唯一性校验共用。
   */
  function effectiveOfficialSatoriIdFor(bot, ownIn) {
    const cfg = (bot && bot.cfg) || {};
    const cfgNs = yamlScalar(cfg.settingsNs) || yamlScalar(bot && bot.id) || '';
    let own = ownIn;
    if (!own) {
      try { own = cfgNs ? (readOwnSettings(cfgNs) || {}) : {}; } catch { own = {}; }
    }
    let hostTg = null;
    try { hostTg = cfgNs ? (readRawTelegramHostFromConfig(ctx.settings, cfgNs) || null) : null; } catch { hostTg = null; }
    const tg = Object.assign(
      {},
      hostTg || {},
      (cfg.telegramHost && typeof cfg.telegramHost === 'object') ? cfg.telegramHost : {},
      (own && own.telegramHost && typeof own.telegramHost === 'object') ? own.telegramHost : {},
    );
    if (tg.enabled === true) {
      const derived = telegramSatoriIdOfToken(tg.botToken);
      if (derived) return derived;
    }
    return String((own && own.officialSatoriId) || yamlScalar(cfg.officialSatoriId) || '').trim();
  }
  function resolveQqAppIdForCollision(raw) {
    const s = String(raw ?? '').trim();
    if (!s) return '';
    if (s === '__FROM_ENV__') return String(process.env.QQBOT_APPID || '').trim();
    if (s.startsWith('process.env.')) {
      const k = s.slice('process.env.'.length).trim();
      return k ? String(process.env[k] || '').trim() : '';
    }
    return s;
  }
  // 保存账号清单: body {instances:[{id,appId,appSecret,preset,cwd,disabled,remove}]}
  route(ctx, 'POST', '/api/qqbot-settings/accounts/save', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || !Array.isArray(body.instances)) return writeJson(res, 400, { error: 'instances 数组必填' });
    try {
      // 校验启用中的自研 QQ 账号与启用中的官方 QQ 账号是否同 appId 碰撞；同时校验 Telegram 托管凭据与官方 satoriId 唯一性
      const enabledQqByApp = new Map();
      const enabledOfficialQq = [];
      const enabledOfficialSatoriIds = new Map();
      const existingPatchBots = (() => { try { return parsePatch().bots || []; } catch { return []; } })();
      for (const inst of body.instances) {
        if (!inst || inst.remove) continue;
        const origBot0 = existingPatchBots.find((b) => b.id === String(inst.id || '')) || null;
        const origNs0 = origBot0 ? (yamlScalar(origBot0.cfg?.settingsNs) || String(origBot0.id)) : '';
        if (origBot0 && inst.settingsNs !== undefined && String(inst.settingsNs).trim() && String(inst.settingsNs).trim() !== origNs0) {
          return writeJson(res, 400, { error: `账号 ${inst.id || ''} 不允许修改既有 settingsNs（当前为 ${origNs0}）` });
        }
        const effectiveNs0 = origBot0 ? origNs0 : String(inst.id || '');
        // 若启用了 telegramHost 托管，先按自有存储回填掩码后强校验凭据格式并同步 officialSatoriId
        if (inst.telegramHost && typeof inst.telegramHost === 'object' && inst.telegramHost.enabled === true) {
          let prevTg = {};
          const rawCfgTg = readRawTelegramHostFromConfig(ctx.settings, effectiveNs0, String(inst.id || ''));
          if (rawCfgTg) prevTg = { ...prevTg, ...rawCfgTg };
          try {
            const own0 = readOwnSettings(effectiveNs0);
            if (own0 && own0.telegramHost && typeof own0.telegramHost === 'object') prevTg = { ...prevTg, ...own0.telegramHost };
          } catch { /* ignore */ }
          let tok = String(inst.telegramHost.botToken ?? '').trim();
          if (isMaskedSecret(tok)) tok = isMaskedSecret(prevTg.botToken) ? '' : String(prevTg.botToken).trim();
          let ah = String(inst.telegramHost.apiHash ?? '').trim();
          if (isMaskedSecret(ah)) ah = isMaskedSecret(prevTg.apiHash) ? '' : String(prevTg.apiHash).trim();
          const aid = inst.telegramHost.apiId !== undefined && String(inst.telegramHost.apiId).trim() !== ''
            ? Number(inst.telegramHost.apiId)
            : Number(prevTg.apiId);
          const tgMode = inst.telegramHost.mode === 'bot-api' || inst.telegramHost.mode === 'mtproto'
            ? inst.telegramHost.mode
            : (prevTg.mode === 'bot-api' || prevTg.mode === 'mtproto'
              ? prevTg.mode
              : (Number.isInteger(aid) && aid > 0 && ah ? 'mtproto' : 'bot-api'));
          inst.telegramHost.mode = tgMode;
          const tm = /^(\d{5,20}):[A-Za-z0-9_-]{20,}$/.exec(tok);
          if (!inst.disabled) {
            if (!tm) {
              return writeJson(res, 400, { error: `账号 ${inst.id || ''} 的 Telegram Bot Token 格式无效（应为 BotFather 签发的 <数字ID>:<密钥>）` });
            }
            if (tgMode === 'mtproto') {
              if (!Number.isInteger(aid) || aid < 1) {
                return writeJson(res, 400, { error: `账号 ${inst.id || ''} 的 Telegram MTProto api_id 必须为正整数（请在 my.telegram.org 申请，或切为免 api_id 的 Bot API 模式）` });
              }
              if (!ah) {
                return writeJson(res, 400, { error: `账号 ${inst.id || ''} 缺少 Telegram MTProto api_hash（可切为免 api_id 的 Bot API 模式）` });
              }
            }
            const rawProxy = restoreMaskedProxyUrl(inst.telegramHost.proxy, prevTg.proxy);
            if (rawProxy) {
              try {
                const u = new URL(rawProxy);
                const p = u.protocol.toLowerCase();
                if (p !== 'http:' && p !== 'socks5:' && p !== 'socks5h:' && p !== 'socks:') {
                  return writeJson(res, 400, { error: `账号 ${inst.id || ''} 的代理协议不支持 (${p})，仅支持 http:// 或 socks5://` });
                }
                if (!u.hostname) return writeJson(res, 400, { error: `账号 ${inst.id || ''} 的代理地址缺少主机名` });
                if (u.port !== '') {
                  const pn = Number(u.port);
                  if (!Number.isInteger(pn) || pn < 1 || pn > 65535) {
                    return writeJson(res, 400, { error: `账号 ${inst.id || ''} 的代理端口无效 (${u.port})，必须在 1~65535 之间` });
                  }
                }
              } catch {
                return writeJson(res, 400, { error: `账号 ${inst.id || ''} 的代理地址格式无效（示例：http://127.0.0.1:29290 或 socks5://127.0.0.1:1080）` });
              }
            }
          }
          inst.transport = 'official-im';
          inst.platform = 'telegram';
          if (tm) {
            inst.officialSatoriId = `telegram:${tm[1]}`;
            inst.appId = tm[1];
          }
        }
        if (inst.disabled) continue;
        // 按「本次提交值 → 自有设置 → 已有 patch 配置」优先级推导有效身份，防省略字段绕过重复官方 ID 校验
        const patchCfg0 = (origBot0 && origBot0.cfg) || {};
        let persistedOwn = {};
        try { persistedOwn = readOwnSettings(effectiveNs0) || {}; } catch { persistedOwn = {}; }
        // Telegram 托管启用时 Token 派生 ID 才是运行时真实身份（换 Token = 换 bot），优先于可能尚未同步的 officialSatoriId
        let mergedTgForId = {};
        try { mergedTgForId = readRawTelegramHostFromConfig(ctx.settings, effectiveNs0, String(inst.id || '')) || {}; } catch { mergedTgForId = {}; }
        mergedTgForId = Object.assign({}, mergedTgForId,
          (patchCfg0.telegramHost && typeof patchCfg0.telegramHost === 'object') ? patchCfg0.telegramHost : {},
          (persistedOwn.telegramHost && typeof persistedOwn.telegramHost === 'object') ? persistedOwn.telegramHost : {},
          (inst.telegramHost && typeof inst.telegramHost === 'object') ? inst.telegramHost : {});
        const derivedTgSid = mergedTgForId.enabled === true ? telegramSatoriIdOfToken(mergedTgForId.botToken) : '';
        const effTransport = inst.transport || persistedOwn.transport || yamlScalar(patchCfg0.transport) || (derivedTgSid ? 'official-im' : 'qq');
        const effSatoriId = String(derivedTgSid || inst.officialSatoriId || persistedOwn.officialSatoriId || yamlScalar(patchCfg0.officialSatoriId) || '').trim();
        const isOff = effTransport === 'official-im' || !!effSatoriId;
        if (isOff) {
          const sid = effSatoriId.toLowerCase();
          if (sid) {
            const dup = enabledOfficialSatoriIds.get(sid);
            if (dup && dup !== String(inst.id || '')) {
              return writeJson(res, 409, {
                error: `保存被拒：账号 ${dup} 与 ${inst.id} 绑定了相同的官方机器人 ${sid}，同时启用会导致双连互踢，请先停用其中一个`,
              });
            }
            enabledOfficialSatoriIds.set(sid, String(inst.id || ''));
          }
          const plat = String(inst.platform || (sid.includes(':') ? sid.split(':')[0] : '')).trim().toLowerCase();
          const selfId = sid.includes(':') ? sid.slice(sid.indexOf(':') + 1).trim() : String(inst.appId || '').trim();
          if (plat === 'qq' && selfId) enabledOfficialQq.push({ id: String(inst.id || ''), selfId });
        } else {
          const realApp = resolveQqAppIdForCollision(inst.appId);
          if (realApp) enabledQqByApp.set(realApp, String(inst.id || ''));
        }
      }
      for (const off of enabledOfficialQq) {
        const hit = enabledQqByApp.get(off.selfId);
        if (hit) {
          return writeJson(res, 409, {
            error: `保存被拒：自研 QQ 账号 ${hit} 与官方 QQ 账号 ${off.id} 使用了相同的 appId (${off.selfId})，同时启用会被腾讯网关互踢，请先停用其中一个`,
          });
        }
      }
      const r = saveInstances(body.instances);
      if (r.ok && r._changedEntries) {
        try { await notifySettingsChangedOrdered(r._changedEntries); } catch { /* ignore */ }
      }
      const { _changedEntries: _omit, ...resp } = r;
      writeJson(res, r.ok ? 200 : 400, resp);
    } catch (e) { writeJson(res, 500, { error: String(e?.message ?? e) }); }
  });

  // 单账号手动连接 / 重连（免重启 DSH：适用于代理后启动、网络恢复或临时重连）
  route(ctx, 'POST', '/api/qqbot-settings/accounts/reconnect', async (req, res) => {
    const body = await readJsonBody(req);
    const nsStr = body && typeof body.ns === 'string' ? body.ns.trim() : '';
    if (!nsStr) return writeJson(res, 400, { ok: false, error: '缺少账号 ns 参数' });
    if (!isKnownNs(nsStr)) return writeJson(res, 404, { ok: false, error: `账号 ${nsStr} 不存在` });
    const targetNs = settingsNsFor(nsStr);
    try {
      const waiters = [];
      try { ctx.emit('qqbot/force-reconnect', targetNs, waiters); } catch { /* ignore */ }
      if (!waiters.length) {
        return writeJson(res, 200, {
          ok: false,
          notLoaded: true,
          error: `实例 ${nsStr} 尚未被 DSH 宿主装载（新建实例首次需重启一次 DSH，之后随时可一键手动重连）`,
        });
      }
      const timeoutToken = Symbol('timeout');
      const settled = await Promise.race([
        Promise.allSettled(waiters),
        new Promise((r) => setTimeout(() => r(timeoutToken), 15_000)),
      ]);
      if (settled === timeoutToken) {
        return writeJson(res, 200, { ok: false, error: `实例 ${nsStr} 连接超时（15s），仍在后台尝试中，请稍后刷新查看状态` });
      }
      const firstFulfilled = settled.find((x) => x.status === 'fulfilled');
      const r0 = firstFulfilled ? firstFulfilled.value : { ok: false, error: '重连回调异常' };
      const isOk = Boolean(r0 && r0.ok);
      const isOnline = Boolean(r0 && r0.online);
      return writeJson(res, 200, {
        ok: isOk,
        started: Boolean(r0 && r0.started),
        online: isOnline,
        pending: isOk && !isOnline,
        error: (r0 && r0.error) ? String(r0.error) : '',
        message: isOk
          ? (isOnline ? `实例 ${nsStr} 已重新连接并上线` : `实例 ${nsStr} 已触发重连，正在后台建连中（请稍候观察状态灯）`)
          : ((r0 && r0.error) || `实例 ${nsStr} 连接失败`),
      });
    } catch (e) {
      return writeJson(res, 500, { ok: false, error: String(e?.message ?? e) });
    }
  });

  // ── 官方 Telegram 组件环境探测 & 单实例代理连通性测试（目标写死 Telegram DC2 防 SSRF） ──
  route(ctx, 'GET', '/api/qqbot-settings/telegram/env', async (_req, res) => {
    try {
      const hostMod = await import('./dist/im-bridge/telegram-host.js');
      const status = typeof hostMod.probeOfficialTelegramEnv === 'function'
        ? hostMod.probeOfficialTelegramEnv()
        : { installed: false, hasStore: false, hasAdapter: false, installCommand: '' };
      writeJson(res, 200, { ok: true, ...status });
    } catch (e) {
      writeJson(res, 500, { ok: false, error: String(e?.message ?? e) });
    }
  });

  route(ctx, 'POST', '/api/qqbot-settings/telegram/test-proxy', async (req, res) => {
    const body = await readJsonBody(req);
    try {
      let proxyUrl = body && typeof body.proxy === 'string' ? body.proxy.trim() : '';
      const nsStr = body && typeof body.ns === 'string' ? body.ns.trim() : '';
      let savedProxy = '';
      if (nsStr && isKnownNs(nsStr)) {
        const targetNs = settingsNsFor(nsStr);
        try {
          const own0 = readOwnSettings(targetNs);
          const ownTg = own0 && own0.telegramHost && typeof own0.telegramHost === 'object' ? own0.telegramHost : null;
          // 显式保存的空字符串 '' 代表用户已切换为直连，不可用 || 回退到旧宿主配置
          if (ownTg && Object.prototype.hasOwnProperty.call(ownTg, 'proxy')) {
            savedProxy = String(ownTg.proxy ?? '').trim();
          } else {
            savedProxy = String(readRawTelegramHostFromConfig(ctx.settings, targetNs)?.proxy ?? '').trim();
          }
        } catch { /* ignore */ }
      }
      if (!proxyUrl && body?.useSaved === true) {
        proxyUrl = savedProxy;
      } else if (proxyUrl && savedProxy) {
        proxyUrl = restoreMaskedProxyUrl(proxyUrl, savedProxy);
      }
      const proxyMod = await import('./dist/im-bridge/telegram-proxy.js');
      const testMode = body && body.mode === 'bot-api' ? 'bot-api' : 'mtproto';
      const result = await proxyMod.testTelegramProxy(proxyUrl, { timeoutMs: 6000, mode: testMode });
      writeJson(res, 200, result);
    } catch (e) {
      writeJson(res, 500, { ok: false, error: String(e?.message ?? e) });
    }
  });

  // ── 官方 IM 连接器机器人发现 & 一键认领为独立账号（DSH 0.3.x+ 兼容；0.2.x 返回空列表） ──
  function normalizeExactSemver(raw) {
    const cleaned = String(raw || '').trim().replace(/^[~^=]/, '');
    return SAFE_SEMVER_RE.test(cleaned) ? cleaned : '';
  }

  function detectDshHostVersion() {
    const profPkgPath = join(PROFILE_ROOT, 'package.json');
    // ① 优先读 profile node_modules 里的 @deepseek-ai/dsh-agent / 核心官方包版本
    const preferredPkgs = [
      '@deepseek-ai/dsh-agent',
      '@deepseek-ai/dsh-core',
      '@deepseek-ai/dsh-web',
      '@deepseek-ai/dsh-mcp-client',
      '@deepseek-ai/dsh-feishu',
    ];
    for (const name of preferredPkgs) {
      try {
        const parts = name.split('/');
        const p = join(PROFILE_ROOT, 'node_modules', ...parts, 'package.json');
        if (existsSync(p)) {
          const v = normalizeExactSemver(JSON.parse(readFileSync(p, 'utf8'))?.version);
          if (v) return v;
        }
      } catch { /* ignore */ }
    }
    if (existsSync(profPkgPath)) {
      try {
        const req = createRequire(profPkgPath);
        for (const name of preferredPkgs) {
          try {
            const resolved = req.resolve(`${name}/package.json`);
            if (resolved && existsSync(resolved)) {
              const v = normalizeExactSemver(JSON.parse(readFileSync(resolved, 'utf8'))?.version);
              if (v) return v;
            }
          } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    }
    // ② 次优先：扫 profile/node_modules/@deepseek-ai/dsh-*（排除 dsh-im-bundle 本身）
    try {
      const scopeDir = join(PROFILE_ROOT, 'node_modules', '@deepseek-ai');
      if (existsSync(scopeDir)) {
        for (const entry of readdirSync(scopeDir)) {
          if (!entry.startsWith('dsh-') || entry === 'dsh-im-bundle') continue;
          try {
            const p = join(scopeDir, entry, 'package.json');
            if (existsSync(p)) {
              const v = normalizeExactSemver(JSON.parse(readFileSync(p, 'utf8'))?.version);
              if (v) return v;
            }
          } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
    // ③ 次优先：读 profile/package.json 中非 dsh-im-bundle 的 @deepseek-ai/dsh-* 精确依赖版本
    try {
      if (existsSync(profPkgPath)) {
        const pj = JSON.parse(readFileSync(profPkgPath, 'utf8'));
        const deps = (pj && pj.dependencies && typeof pj.dependencies === 'object') ? pj.dependencies : {};
        for (const [k, rawV] of Object.entries(deps)) {
          if (!k.startsWith('@deepseek-ai/dsh-') || k === OFFICIAL_IM_BUNDLE_NAME) continue;
          const v = normalizeExactSemver(rawV);
          if (v) return v;
        }
      }
    } catch { /* ignore */ }
    // ④ 兜底：从当前运行的 DSH 主进程脚本向上查 package.json（@deepseek-ai/dsh*）
    try {
      let cur = process.argv[1] ? dirname(resolve(process.argv[1])) : '';
      for (let i = 0; i < 6 && cur; i++) {
        const p = join(cur, 'package.json');
        if (existsSync(p)) {
          const j = JSON.parse(readFileSync(p, 'utf8'));
          if (typeof j?.name === 'string' && /^@deepseek-ai\/dsh(?:-|$)/.test(j.name)) {
            const v = normalizeExactSemver(j.version);
            if (v) return v;
          }
        }
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    } catch { /* ignore */ }
    return '';
  }

  function inspectOfficialImBundle() {
    const resolvedProf = resolveProfileName();
    const profileName = (resolvedProf && resolvedProf !== '_default' && PROFILE_NAME_RE.test(resolvedProf))
      ? resolvedProf
      : '';
    let bundleInstalled = false;
    let bundleDeclared = false;
    let bundleVersion = '';
    const hostVersion = detectDshHostVersion();
    try {
      const modPkgPath = join(PROFILE_ROOT, 'node_modules', '@deepseek-ai', 'dsh-im-bundle', 'package.json');
      if (existsSync(modPkgPath)) {
        bundleInstalled = true;
        const mj = JSON.parse(readFileSync(modPkgPath, 'utf8'));
        if (mj && mj.version) bundleVersion = String(mj.version);
      } else {
        const profPkgPath = join(PROFILE_ROOT, 'package.json');
        if (existsSync(profPkgPath)) {
          const req = createRequire(profPkgPath);
          const resolvedPkg = req.resolve(`${OFFICIAL_IM_BUNDLE_NAME}/package.json`);
          if (resolvedPkg && existsSync(resolvedPkg)) {
            bundleInstalled = true;
            const mj = JSON.parse(readFileSync(resolvedPkg, 'utf8'));
            if (mj && mj.version) bundleVersion = String(mj.version);
          }
        }
      }
    } catch { /* ignore */ }
    try {
      const profPkgPath = join(PROFILE_ROOT, 'package.json');
      if (existsSync(profPkgPath)) {
        const pj = JSON.parse(readFileSync(profPkgPath, 'utf8'));
        const deps = (pj && pj.dependencies && typeof pj.dependencies === 'object') ? pj.dependencies : {};
        const bundles = Array.isArray(pj?.dsh?.profile?.bundles) ? pj.dsh.profile.bundles : [];
        if (deps[OFFICIAL_IM_BUNDLE_NAME] || bundles.includes(OFFICIAL_IM_BUNDLE_NAME)) {
          bundleDeclared = true;
          if (!bundleVersion && deps[OFFICIAL_IM_BUNDLE_NAME]) {
            bundleVersion = String(deps[OFFICIAL_IM_BUNDLE_NAME]);
          }
        }
      }
    } catch { /* ignore */ }
    const pkgSpec = hostVersion ? `${OFFICIAL_IM_BUNDLE_NAME}@${hostVersion}` : '';
    const installCommand = (profileName && pkgSpec) ? `dsh plugin --profile ${profileName} add ${pkgSpec}` : '';
    return {
      bundleInstalled,
      bundleDeclared,
      bundleVersion: normalizeExactSemver(bundleVersion) || bundleVersion,
      hostVersion,
      profileName,
      pkgSpec,
      installCommand,
    };
  }

  function execChildCommand(cmd, args, env) {
    return new Promise((resolveRun) => {
      execFile(cmd, args, {
        windowsHide: true,
        timeout: 180_000,
        maxBuffer: 2 * 1024 * 1024,
        env,
      }, (err, stdout, stderr) => {
        const combined = `${String(stdout || '')}\n${String(stderr || '')}`.trim();
        const tail = combined.length > 1200 ? combined.slice(-1200) : combined;
        if (err) {
          resolveRun({ ok: false, code: err.code || '', error: String(err.message || err), output: tail });
        } else {
          resolveRun({ ok: true, code: '', output: tail });
        }
      });
    });
  }

  async function runDshPluginAdd(profileName, hostVersion) {
    if (!profileName || !PROFILE_NAME_RE.test(profileName)) {
      return { ok: false, error: '无法确定当前 DSH profile 名称，请确认在有效 profile 下运行或手动在终端安装', output: '' };
    }
    const safeVersion = normalizeExactSemver(hostVersion);
    if (!safeVersion) {
      return { ok: false, error: '无法确定当前 DSH 宿主版本，为避免装入不兼容频道的 bundle 已拒绝自动安装，请手动安装与当前 DSH 同版本的 @deepseek-ai/dsh-im-bundle', output: '' };
    }
    const safeSpec = `${OFFICIAL_IM_BUNDLE_NAME}@${safeVersion}`;
    const isWin = process.platform === 'win32';
    const nodeDir = dirname(process.execPath);
    const pathKey = isWin
      ? (Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'Path')
      : 'PATH';
    const curPath = String(process.env[pathKey] || '');
    const sepChar = isWin ? ';' : ':';
    const childEnv = Object.assign({}, process.env, {
      [pathKey]: curPath ? `${nodeDir}${sepChar}${curPath}` : nodeDir,
    });
    const runViaNpx = () => {
      const npxCmd = isWin ? (process.env.ComSpec || 'cmd.exe') : 'npx';
      const npxArgs = isWin
        ? ['/d', '/c', 'npx', '--yes', '@deepseek-ai/dsh', 'plugin', '--profile', profileName, 'add', safeSpec]
        : ['--yes', '@deepseek-ai/dsh', 'plugin', '--profile', profileName, 'add', safeSpec];
      return execChildCommand(npxCmd, npxArgs, childEnv);
    };
    if (isWin) {
      const whereRes = await execChildCommand('where.exe', ['dsh'], childEnv);
      if (!whereRes.ok) return runViaNpx();
    }
    const dshCmd = isWin ? (process.env.ComSpec || 'cmd.exe') : 'dsh';
    const dshArgs = isWin
      ? ['/d', '/c', 'dsh', 'plugin', '--profile', profileName, 'add', safeSpec]
      : ['plugin', '--profile', profileName, 'add', safeSpec];
    const first = await execChildCommand(dshCmd, dshArgs, childEnv);
    if (first.ok) return first;
    if (!isWin && first.code === 'ENOENT') return runViaNpx();
    return first;
  }

  route(ctx, 'GET', '/api/qqbot-settings/official-im/list', async (_req, res) => {
    try {
      const hookMod = await import('./dist/im-bridge/hook.js');
      const rootMod = await import('./dist/shared/root-ctx.js');
      const discovered = typeof hookMod.discoverOfficialBots === 'function'
        ? hookMod.discoverOfficialBots(ctx)
        : [];
      const rootCtx = typeof rootMod.rootOf === 'function' ? rootMod.rootOf(ctx) : ctx;
      const hasImConnector = !!(rootCtx && typeof rootCtx.get === 'function' && rootCtx.get('imConnector'));
      const bundleInfo = inspectOfficialImBundle();
      const { bots: patchBots, hasFile } = parsePatch();
      // 建立「已认领 satoriId → ns」与「已启用自研 QQ appId → ns」反查表（解析 __FROM_ENV__ / process.env.*）
      const claimedMap = new Map();
      const qqAppMap = new Map();
      for (const b of patchBots) {
        let own = {};
        try { own = readOwnSettings(String(b.cfg?.settingsNs || b.id)) || {}; } catch { own = {}; }
        const disabled = !!b.disabled || own.disabled === true;
        const satoriId = effectiveOfficialSatoriIdFor(b, own);
        const transport = ((own.transport || b.cfg?.transport) === 'official-im' || !!satoriId) ? 'official-im' : 'qq';
        const appId = resolveQqAppIdForCollision(own.appId !== undefined && own.appId !== '' ? own.appId : b.cfg?.appId);
        if (transport === 'official-im' && satoriId) {
          claimedMap.set(satoriId, { ns: b.id, disabled });
        } else if (transport === 'qq' && appId && !disabled) {
          qqAppMap.set(appId, b.id);
        }
      }
      const envClaims = String(process.env.DSH_QQBOT_CLAIM_IM || '').trim()
        .split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);
      const envClaimSet = new Set(envClaims);
      const items = discovered.map((b) => {
        const claimed = claimedMap.get(b.satoriId);
        const qqCollisionNs = b.platform === 'qq' ? (qqAppMap.get(b.selfId) || '') : '';
        return {
          satoriId: b.satoriId,
          platform: b.platform,
          selfId: b.selfId,
          label: b.label || b.satoriId,
          state: b.state || 'unknown',
          source: b.source,
          accessMode: b.accessMode || '',
          owner: b.owner || '',
          dispatch: b.dispatch || undefined,
          claimedByNs: claimed ? claimed.ns : '',
          claimedDisabled: claimed ? claimed.disabled : false,
          claimedByEnv: envClaimSet.has(b.satoriId),
          qqCollisionNs,
        };
      });
      writeJson(res, 200, {
        ok: true,
        hasFile,
        hasImConnector,
        bundleInstalled: bundleInfo.bundleInstalled,
        bundleDeclared: bundleInfo.bundleDeclared,
        bundleVersion: bundleInfo.bundleVersion,
        profileName: bundleInfo.profileName,
        installCommand: bundleInfo.installCommand,
        installing: !!officialImInstallInFlight,
        bots: items,
      });
    } catch (e) {
      writeJson(res, 500, { error: String(e?.message ?? e) });
    }
  });

  route(ctx, 'POST', '/api/qqbot-settings/official-im/install-bundle', async (_req, res) => {
    try {
      if (officialImInstallInFlight) {
        const r = await officialImInstallInFlight;
        return writeJson(res, r.ok ? 200 : 500, r);
      }
      const before = inspectOfficialImBundle();
      if (!before.profileName) {
        return writeJson(res, 400, {
          ok: false,
          installed: before.bundleInstalled,
          error: '无法确定当前 DSH profile 名称，请确认在有效 profile 下运行或手动在终端安装 @deepseek-ai/dsh-im-bundle',
        });
      }
      if (!before.hostVersion) {
        return writeJson(res, 400, {
          ok: false,
          installed: before.bundleInstalled,
          profileName: before.profileName,
          error: '无法确定当前 DSH 宿主版本，为避免跨频道装错 bundle 版本已拒绝自动安装；请在终端手动运行 dsh plugin --profile ' + before.profileName + ' add @deepseek-ai/dsh-im-bundle@<当前DSH版本>',
        });
      }
      const task = (async () => {
        const run = await runDshPluginAdd(before.profileName, before.hostVersion);
        const after = inspectOfficialImBundle();
        const versionMatched = !!after.bundleInstalled && after.bundleVersion === before.hostVersion;
        if (!run.ok || !versionMatched) {
          return {
            ok: false,
            installed: after.bundleInstalled,
            bundleDeclared: after.bundleDeclared,
            bundleVersion: after.bundleVersion,
            hostVersion: before.hostVersion,
            profileName: after.profileName,
            installCommand: after.installCommand,
            error: run.error || (after.bundleInstalled
              ? `已安装的 @deepseek-ai/dsh-im-bundle 版本 (${after.bundleVersion || '未知'}) 与当前宿主版本 (${before.hostVersion}) 不一致`
              : '命令已退出但未在当前 profile 检测到 @deepseek-ai/dsh-im-bundle 安装包'),
            output: run.output || '',
          };
        }
        return {
          ok: true,
          installed: true,
          bundleDeclared: after.bundleDeclared,
          bundleVersion: after.bundleVersion,
          hostVersion: before.hostVersion,
          profileName: after.profileName,
          installCommand: after.installCommand,
          needRestart: true,
          output: run.output || '',
        };
      })();
      officialImInstallInFlight = task;
      task.finally(() => {
        if (officialImInstallInFlight === task) officialImInstallInFlight = null;
      });
      const out = await task;
      writeJson(res, out.ok ? 200 : 500, out);
    } catch (e) {
      writeJson(res, 500, { ok: false, error: String(e?.message ?? e) });
    }
  });

  route(ctx, 'POST', '/api/qqbot-settings/official-im/claim', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
    try {
      const envMod = await import('./dist/im-bridge/envelope.js');
      const hookMod = await import('./dist/im-bridge/hook.js');
      const satoriId = envMod.normalizeSatoriBotId(String(body.satoriId || ''));
      if (!satoriId) return writeJson(res, 400, { error: 'satoriId 格式无效（应为 platform:selfId，如 lark:cli_xxx）' });
      const { platform, selfId } = envMod.parseSatoriBotId(satoriId);
      const { bots: patchBots, hasFile } = parsePatchFrom(undefined);
      if (!hasFile) return writeJson(res, 400, { error: '找不到 cordis.patch.yml(仅 web profile 支持)' });

      // 校验是否已被认领 / 是否与自研 QQ appId 冲突（解析 __FROM_ENV__ / process.env.*）
      const existingIds = new Set(patchBots.map((b) => b.id));
      for (const b of patchBots) {
        let own = {};
        try { own = readOwnSettings(String(b.cfg?.settingsNs || b.id)) || {}; } catch { own = {}; }
        const disabled = !!b.disabled || own.disabled === true;
        const curSid = effectiveOfficialSatoriIdFor(b, own);
        const transport = ((own.transport || b.cfg?.transport) === 'official-im' || !!curSid) ? 'official-im' : 'qq';
        const curAppId = resolveQqAppIdForCollision(own.appId !== undefined && own.appId !== '' ? own.appId : b.cfg?.appId);
        if (transport === 'official-im' && curSid === satoriId) {
          return writeJson(res, 409, { error: `该官方机器人已由账号 ${b.id} 认领${disabled ? '（当前已停用，可在账号页重新启用）' : ''}`, existingNs: b.id });
        }
        if (platform === 'qq' && transport === 'qq' && !disabled && curAppId === selfId) {
          return writeJson(res, 409, { error: `拒绝认领：QQ appId ${selfId} 正在由自研 QQ 账号 ${b.id} 连接，双连会被腾讯网关互踢` });
        }
      }

      // 补充官方连接器的 label / dispatch 默认值
      const discovered = typeof hookMod.discoverOfficialBots === 'function'
        ? hookMod.discoverOfficialBots(ctx)
        : [];
      const found = discovered.find((d) => d.satoriId === satoriId);
      const label = String(body.label || found?.label || satoriId).trim();
      const dispatchCwd = String(found?.dispatch?.cwd || '').trim();
      const chosenCwd = String(body.cwd || (dispatchCwd && existsSync(dispatchCwd) ? dispatchCwd : '') || '').trim();
      const chosenPreset = String(body.preset || found?.dispatch?.agentPreset || '').trim();
      // ★ 默认 dataRoot 强制按平台与机器人 ID 隔离（dshqqbot-im/<platform>-<selfId>），
      //   彻底杜绝与 QQ 实例或其他官方 IM（Telegram/Discord/飞书）共用 cwd 时撞台账/预热/model-prefs/outboundOwner！
      const safePlat = platform.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'im';
      const chosenDataRoot = String(
        body.dataRoot || defaultOfficialDataRootOf(chosenCwd, platform, selfId) || '',
      ).trim();

      // 生成符合 `/^im-qqbot(-|$)/` 且绑定本机器人短指纹的唯一实例 id（任何非空且非本 satoriId 的残留配置槽均视为已占用）
      const shortTag = selfId.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(-6) || 'bot';
      const baseNewId = `im-qqbot-${safePlat}-${shortTag}`;
      let newId = baseNewId;
      let seq = 2;
      const isOccupiedByOtherBot = (candidateId) => {
        if (existingIds.has(candidateId)) return true;
        try {
          const prevOwn = readOwnSettings(candidateId);
          if (prevOwn && Object.keys(prevOwn).length > 0 && prevOwn.officialSatoriId !== satoriId) {
            return true;
          }
        } catch { /* ignore */ }
        return false;
      };
      while (isOccupiedByOtherBot(newId)) {
        newId = `${baseNewId}-${seq}`;
        seq += 1;
      }

      // ★ 必须在 saveInstances(nextInstances) 之前读取磁盘旧设置并判断归属，
      //   否则 saveInstances 会先写入新的 officialSatoriId 导致 sameBot 永远误判为 true！
      let prevOwnBeforeSave = {};
      try { prevOwnBeforeSave = readOwnSettings(newId) || {}; } catch { prevOwnBeforeSave = {}; }
      const sameBot = prevOwnBeforeSave.officialSatoriId === satoriId;

      // 保留全部现有实例，仅追加新的 official-im 实例
      const nextInstances = patchBots.map((b) => {
        let own = {};
        try { own = readOwnSettings(String(b.cfg?.settingsNs || b.id)) || {}; } catch { own = {}; }
        const pick = (k) => (own[k] !== undefined && own[k] !== '' ? own[k] : (b.cfg?.[k] ?? ''));
        const lblVal = own.officialLabel !== undefined ? own.officialLabel : b.cfg?.officialLabel;
        return {
          id: b.id,
          transport: pick('transport') === 'official-im' ? 'official-im' : 'qq',
          platform: pick('platform') || undefined,
          officialSatoriId: pick('officialSatoriId') || undefined,
          ...(lblVal !== undefined ? { officialLabel: lblVal } : {}),
          appId: pick('appId') || '',
          appSecret: SECRET_MASK,
          preset: pick('preset') || '',
          cwd: pick('cwd') || '',
          dataRoot: pick('dataRoot') || undefined,
          ...(b.disabled || own.disabled === true ? { disabled: true } : {}),
        };
      });
      nextInstances.push({
        id: newId,
        transport: 'official-im',
        platform,
        officialSatoriId: satoriId,
        officialLabel: label,
        appId: selfId,
        appSecret: '',
        preset: chosenPreset,
        cwd: chosenCwd,
        dataRoot: chosenDataRoot || undefined,
        disabled: false,
      });

      const saved = saveInstances(nextInstances);
      if (!saved.ok) return writeJson(res, 400, saved);

      // 初始化新账号自有设置：基于保存前的归属快照决定是否保留旧自定义项，非明确同号一律从干净默认起步
      try {
        const baseOwn = sameBot ? prevOwnBeforeSave : {};
        writeOwnSettings(newId, Object.assign({}, baseOwn, {
          transport: 'official-im',
          platform,
          officialSatoriId: satoriId,
          officialLabel: label,
          appId: selfId,
          outboundMode: (sameBot && baseOwn.outboundMode) || 'adaptive',
          requireMention: (sameBot && baseOwn.requireMention !== undefined) ? baseOwn.requireMention : true,
          webTurnSilent: (sameBot && baseOwn.webTurnSilent !== undefined) ? baseOwn.webTurnSilent : false,
          ...(chosenPreset ? { preset: chosenPreset } : {}),
          ...(chosenCwd ? { cwd: chosenCwd } : {}),
          ...(chosenDataRoot ? { dataRoot: chosenDataRoot } : {}),
          disabled: false,
        }));
      } catch { /* ignore */ }

      writeJson(res, 200, {
        ok: true,
        id: newId,
        ns: newId,
        satoriId,
        platform,
        selfId,
        label,
        cwd: chosenCwd,
        preset: chosenPreset,
        dataRoot: chosenDataRoot,
        dataDir: chosenDataRoot ? join(chosenDataRoot, '表情包') : '',
        schedDir: chosenDataRoot ? join(chosenDataRoot, '.qqbot') : '',
        needRestart: true,
      });
    } catch (e) {
      writeJson(res, 500, { error: String(e?.message ?? e) });
    }
  });

  // ── 工作区列表(借鉴 zhengjy01/dsh-qqbot-panel 的 workspace picker, 2026-09-06):
  //    列出"已有 dsh 会话"的工作区目录 + 会话数, 供账号 cwd 挑选(避免指到空目录/错目录)。
  //    dsh 把会话按工作区路径归到 ~/.dsh/sessions/--<编码路径>--, 目录内 *.zstd = 会话数。
  /** dsh session 目录名 → 工作区绝对路径(~XXXX 为 UTF-16 code unit, - 为段分隔, 首段补盘符冒号) */
  // ── 会话文件头读 cwd（2026-10-26，为 decodeSessionDirName 的第二层）──────────
  //   为什么需要：registry 只认「已登记的工作区」。用 session_create 在带横杠的目录里
  //   建会话时它落"未分组"，registry 查不到，只能靠文件头。
  //   文件是 zstd 压缩（session*.jsonl.zstd），Node 22.15+ 才有 zstdDecompressSync；
  //   拿不到就返回 ''，调用方退到旧的拆 '-' 逻辑。
  let _zlibLazy;                                  // undefined=没试过 / null=不可用 / obj=可用
  function getZlibSync() {
    if (_zlibLazy !== undefined) return _zlibLazy;
    try {
      const req = createRequire(import.meta.url);
      const z = req('node:zlib');
      _zlibLazy = (z && typeof z.zstdDecompressSync === 'function') ? z : null;
    } catch { _zlibLazy = null; }
    return _zlibLazy;
  }
  const _cwdHeaderCache = new Map();              // dirName → { cwd, at }（负缓存 60s，防反复全目录解压）
  function readCwdFromSessionHeader(dirName) {
    if (!dirName) return '';
    const hit = _cwdHeaderCache.get(dirName);
    if (hit && (hit.cwd || Date.now() - hit.at < 60000)) return hit.cwd;
    let result = '';
    const z = getZlibSync();
    if (z) {
      const root = join(homedir(), '.dsh', 'sessions', dirName);
      const stack = [root];
      let guard = 0;
      while (stack.length && guard++ < 200 && !result) {
        const cur = stack.pop();
        let ents = [];
        try { ents = readdirSync(cur, { withFileTypes: true }); } catch { continue; }
        for (const f of ents) {
          if (f.name.includes('~deleting-')) continue;
          const p = join(cur, f.name);
          if (f.isDirectory()) {
            stack.push(p);
            continue;
          }
          if (!/session.*\.jsonl\.zstd$/i.test(f.name)) continue;
          try {
            const txt = z.zstdDecompressSync(readFileSync(p)).toString('utf8');
            const j = JSON.parse(txt.split(String.fromCharCode(10))[0]);
            if (j && typeof j.cwd === 'string' && j.cwd) { result = j.cwd; break; }
          } catch { /* 该文件读不通，继续下一个 */ }
        }
      }
    }
    _cwdHeaderCache.set(dirName, { cwd: result, at: Date.now() });
    if (_cwdHeaderCache.size > 256) {
      const oldest = _cwdHeaderCache.keys().next().value;
      if (oldest !== undefined) _cwdHeaderCache.delete(oldest);
    }
    return result;
  }

  function decodeSessionDirName(name) {
    // ══ ★ 2026-10-26（实测验证后改）：先问 dsh 官方 Workspace Registry，用 sid 反查 ══
    //   dsh 把工作区路径转成 `--D-agent-sandbox--` 这种目录名时，转义是**有损**的：
    //   '-' 既是路径分隔符、也是路径本身的合法字符，编码没有区分两者。
    //   于是 `split('-')` 还原必然出歧义 —— 路径里一带连字符就错：
    //       D:\agent-sandbox  →  被还原成 D:\agent\sandbox
    //   现象（PR #23）：扩展面板「当前工作区/内置目录/扩展包目录」全指向不存在的路径，
    //   内置扩展计数恒为 0，工作区选择器列出一堆假的。
    //
    //   根治方式不是"猜转义规则"，而是**根本不解码**：
    //     实测 ctx.get('workspaceRegistry').list() 返回
    //       [{ id, record: { path, title, sessionIds: [...] } }, ...]
    //   拿「这个 sessions 目录里出现的 sid 集合」去反查 record.sessionIds，命中即得真 path。
    //   零歧义、不受 dsh 以后改转义规则影响。
    try {
      const reg = (typeof ctx.get === 'function') ? ctx.get('workspaceRegistry') : null;
      if (reg && typeof reg.list === 'function') {
        const sroot = join(homedir(), '.dsh', 'sessions', String(name || ''));
        if (existsSync(sroot)) {
          const sidSet = new Set();
          const stack = [sroot];
          let guard = 0;
          while (stack.length && guard++ < 500) {
            const cur = stack.pop();
            let ents = [];
            try { ents = readdirSync(cur, { withFileTypes: true }); } catch { continue; }
            for (const f of ents) {
              if (!f.isDirectory() || f.name.includes('~deleting-')) continue;
              // 会话子目录名就是 sessionId（UUID）
              if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(f.name)) sidSet.add(f.name);
              stack.push(join(cur, f.name));
            }
          }
          if (sidSet.size) {
            const resolved = resolveWorkspacePathFromRegistry(reg, sidSet);
            if (resolved) return resolved;
          }
        }
      }
    } catch { /* 拿不到就往下走旧逻辑，绝不影响主链 */ }

    // ══ ★ 2026-10-26 第二层：registry 没命中（工作区未分组/未登记）→ 读 session header 的 cwd ══
    //   实测（造 D:/newwenjianjia/aiwork/test-ws 验证过）：用 session_create 在带横杠的目录里
    //   建会话时，该目录还没被登记成"工作区"，registry.list() 查不到它，第一层就落空。
    //   但**会话文件头里写着真实 cwd**：
    //       sessions/<目录名>/<sid>/session*.jsonl.zstd → 第一行 JSON 的 cwd
    //   实测该用例：旧解码给出 D:\...\test\ws（错），header 给出 D:/.../test-ws（对）。
    //   文件是 zstd 压缩（Node 22.15+ 才有 zstdDecompressSync），拿不到就跳过、退第三层。
    try {
      const fromHeader = readCwdFromSessionHeader(String(name || ''));
      if (fromHeader) return fromHeader;
    } catch { /* 继续往下 */ }

    // ② 旧逻辑：按 '-' 拆分还原（保留为兜底 —— 老宿主没有 workspaceRegistry 时）
    try {
      const segs = name.split('-').filter(Boolean);
      if (segs.length === 0) return '';
      const decoded = segs.map((s) => s.replace(/~([0-9A-F]{4})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16))));
      // 首段是盘符(D / C) → 补冒号; 其余段拼回路径分隔
      // ① Windows 盘符：首段是单个字母 → X:\a\b
      if (/^[A-Za-z]$/.test(decoded[0])) {
        const sep = '\\';
        return decoded[0] + ':' + (decoded.length > 1 ? sep + decoded.slice(1).join(sep) : sep);
      }
      // ② POSIX（Linux/Android）：编码时丢了前导 '/'，这里补回来
      return '/' + decoded.join('/');
    } catch { return ''; }
  }
  let _workspacesCache = null;
  route(ctx, 'GET', '/api/qqbot-settings/workspaces', async (_req, res) => {
    try {
      if (_workspacesCache && Date.now() - _workspacesCache.at < 5000) {
        return writeJson(res, 200, { workspaces: _workspacesCache.workspaces });
      }
      const sessionsRoot = join(homedir(), '.dsh', 'sessions');
      const reg = (typeof ctx.get === 'function') ? ctx.get('workspaceRegistry') : null;
      const out = [];
      if (existsSync(sessionsRoot)) {
        for (const ent of readdirSync(sessionsRoot, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name.includes('~deleting-')) continue;
          const dir = join(sessionsRoot, ent.name);
          let count = 0;
          const sidSet = new Set();
          try {
            // 单遍遍历同时统计 .zstd 数量并收集 UUID 会话目录，避免 decodeSessionDirName 二次递归扫盘
            const stack = [dir];
            while (stack.length) {
              const cur = stack.pop();
              for (const f of readdirSync(cur, { withFileTypes: true })) {
                if (f.name.includes('~deleting-')) continue;
                const p = join(cur, f.name);
                if (f.isDirectory()) {
                  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(f.name)) sidSet.add(f.name);
                  stack.push(p);
                } else if (f.isFile() && f.name.endsWith('.zstd')) count += 1;
              }
            }
          } catch { /* 目录读取失败忽略 */ }
          let path = '';
          if (reg && typeof reg.list === 'function' && sidSet.size) {
            try { path = resolveWorkspacePathFromRegistry(reg, sidSet) || ''; } catch { path = ''; }
          }
          if (!path) path = decodeSessionDirName(ent.name);
          out.push({ dir: ent.name, path: path || ent.name, count });
        }
      }
      out.sort((a, b) => b.count - a.count);
      _workspacesCache = { at: Date.now(), workspaces: out };
      writeJson(res, 200, { workspaces: out });
    } catch (e) { writeJson(res, 500, { error: String(e?.message ?? e) }); }
  });

  // ── agent 预设: 列表/复制/打开文件夹/说明 ──
  /** QQ 通道工具插件的规范行 id/name(复制预设时自动补上; 新行名跟随本安装主包) */
  const CHANNEL_TOOLS_ROW_ID = 'qqbot-channel-tools';
  const CHANNEL_TOOLS_ROW_NAME = '@zaofan/dsh-qqbot/channel-tools';
  /** 检测 preset 的 agent.cordis.yml 是否已含 qqbot-channel-tools 插件行 */
  function presetHasChannelTools(base) {
    try {
      const txt = readFileSync(join(base, 'agent.cordis.yml'), 'utf8');
      // 匹配连续的 "- id: qqbot-channel-tools" 与 "name: .../channel-tools" 两行(m: $=每行行尾)
      return /id:\s*qqbot-channel-tools\s*\n[ \t]*name:\s*['"]?[^'\n]*\/channel-tools['"]?\s*$/m.test(txt);
    } catch { return false; }
  }
  /** 若 preset 缺 channel-tools 插件行, 在 agent.cordis.yml 末尾自动补上(幂等) */
  function ensureChannelToolsRow(base) {
    const p = join(base, 'agent.cordis.yml');
    let txt = '';
    try { txt = readFileSync(p, 'utf8'); } catch { return false; }
    if (presetHasChannelTools(base)) return true;
    const sep = txt.endsWith('\n') ? '' : '\n';
    txt += `${sep}- id: ${CHANNEL_TOOLS_ROW_ID}\n  name: '${CHANNEL_TOOLS_ROW_NAME}'\n`;
    writeFileSync(p, txt, 'utf8');
    return true;
  }
  function scanPresets() {
    if (!existsSync(PRESET_ROOT)) return [];
    const out = [];
    for (const dir of readdirSync(PRESET_ROOT, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const id = dir.name;
      const base = join(PRESET_ROOT, id);
      if (!existsSync(join(base, 'agent.cordis.yml'))) continue;
      let name = '';
      try {
        const pm = join(base, 'preset.yml');
        if (existsSync(pm)) {
          const m = /^name:\s*(.*)$/m.exec(readFileSync(pm, 'utf8'));
          if (m) name = m[1].trim().replace(/^["']|["']$/g, '');
        }
      } catch { /* ignore */ }
      let mtime = 0;
      try { mtime = statSync(join(base, 'agent.cordis.yml')).mtimeMs; } catch { /* ignore */ }
      out.push({ id, name: name || id, mtime, hasChannelTools: presetHasChannelTools(base) });
    }
    return out.sort((a, b) => b.mtime - a.mtime);
  }
  /**
   * 列出可用预设（双模式，2026-09-23 适配 dsh 0.1.7）。
   *  - dsh 0.1.7+：走宿主 `agentPresets.list()` —— 新版预设是 profile 配置里的
   *    「声明行」(@deepseek-ai/dsh-agent-preset)，**已无目录**，扫目录只会得到空列表；
   *  - dsh ≤0.1.6：回落 `scanPresets()` 扫 {DSH_HOME}/.agent-presets 目录（旧机制）。
   *  统一返回 [{id, name, description, source}]，source=registry|dir。
   */
  /**
   * 安全取宿主 agentPresets 服务（2026-09-23 实测修正）。
   * ⚠️ cordis 对**未在 inject 里声明**的服务, 裸访问 `ctx.xxx` 会直接抛
   *    "cannot get property \"agentPresets\" without inject"（0.1.7 上实测命中）。
   *    而桥的 inject 只声明 settings/webServer（多声明会让宿主缺服务时整个 apply 不执行），
   *    所以这里必须用 **ctx.get()**（不抛）探测，拿不到返回 null 走旧目录回落。
   */
  function getAgentPresets() {
    try {
      if (ctx && typeof ctx.get === 'function') {
        const svc = ctx.get('agentPresets');
        if (svc) return svc;
      }
    } catch { /* ignore */ }
    try { return (ctx && ctx.agentPresets) || null; } catch { return null; }
  }
  async function presetPatchMod() {
    return import('./dist/shared/preset-patch-editor.js');
  }
  const BUILTIN_PRESET_LABELS = {
    ptc: '智能体模式',
    standard: '传统模式',
    chat: '聊天模式',
    minimal: '极简模式',
  };
  function presetDisplayNameOf(p) {
    const id = String((p && p.id) || '');
    const rawName = p && typeof p.name === 'string' ? p.name.trim() : '';
    if (rawName) return rawName;
    if (Object.prototype.hasOwnProperty.call(BUILTIN_PRESET_LABELS, id)) {
      return BUILTIN_PRESET_LABELS[id];
    }
    return id;
  }
  /** 备份 + 原子写回 cordis.patch.yml（统一过 quoteNumericIds、保留收紧权限与 patchCache 失效） */
  function writePresetPatchAtomically(rawBefore, nextText, tag) {
    const safeNext = quoteNumericIds(nextText);
    let origMode = 0o600;
    try {
      const st = statSync(PATCH_FILE);
      if (typeof st.mode === 'number') origMode = st.mode & 0o777;
    } catch { /* 原文件不存在时默认仅本用户可读写 0o600，避免 umask 0022 泄露 appSecret */ }
    const bakMode = (origMode & 0o600) || 0o600;
    const bak = PATCH_FILE + `.bak-${tag}-` + Date.now();
    let backupPath = '';
    try {
      writeFileSync(bak, rawBefore, { encoding: 'utf8', mode: bakMode });
      try { chmodSync(bak, bakMode); } catch { /* Windows 等平台忽略 */ }
      backupPath = bak;
    } catch { /* 备份失败不阻塞 */ }
    const tmp = PATCH_FILE + `.tmp-${process.pid}-` + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
    try {
      writeFileSync(tmp, safeNext, { encoding: 'utf8', mode: origMode });
      try { chmodSync(tmp, origMode); } catch { /* Windows 等平台忽略 */ }
      renameSync(tmp, PATCH_FILE);
    } catch (err) {
      try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw err;
    }
    patchCache = null;
    return { backup: backupPath };
  }
  /** 检查哪些已配置账号正在使用指定 presetId（合并 patch 与自有存储） */
  function findAccountsUsingPreset(rawPatch, presetId) {
    const using = [];
    try {
      const parsed = parsePatch(rawPatch);
      const bots = Array.isArray(parsed?.bots) ? parsed.bots : [];
      for (const b of bots) {
        const resolvedNs = String(yamlScalar(b?.cfg?.settingsNs || '') || b?.id || '').trim();
        let own = {};
        try { own = readOwnSettings(resolvedNs) || {}; } catch { own = {}; }
        const curPreset = String(
          (own.preset !== undefined && own.preset !== '' ? own.preset : yamlScalar(b?.cfg?.preset || '')) || '',
        ).trim();
        if (curPreset && curPreset === presetId) {
          using.push(String(b.id || resolvedNs));
        }
      }
    } catch { /* ignore */ }
    return using;
  }

  async function listPresets() {
    const ap = getAgentPresets();
    if (ap && typeof ap.list === 'function') {
      try {
        const arr = await ap.list();
        if (Array.isArray(arr) && arr.length) {
          let patchIds = new Set();
          let parseDiagFn = null;
          try {
            const mod = await presetPatchMod();
            parseDiagFn = mod.parseBrokenDiagnostics;
            if (existsSync(PATCH_FILE)) {
              patchIds = mod.listPatchPresetIds(readFileSync(PATCH_FILE, 'utf8'));
            }
          } catch { /* 容错：加载编辑器模块失败时降级仅返回基本字段 */ }
          const defaultId = typeof ap.defaultId === 'string' ? ap.defaultId : '';
          return arr
            .map((p) => {
              const id = String((p && p.id) || '');
              const broken = p && typeof p.broken === 'string' && p.broken.trim() ? p.broken.trim() : '';
              const diag = broken && parseDiagFn ? parseDiagFn(broken) : { items: [], general: [] };
              const inPatch = patchIds.has(id);
              const builtIn = !inPatch;
              return {
                id,
                name: presetDisplayNameOf(p),
                description: String((p && p.description) || ''),
                source: 'registry',
                isDefault: Boolean(defaultId && id === defaultId),
                inPatch,
                builtIn,
                editable: inPatch,
                ...(broken ? {
                  broken,
                  brokenCount: diag.items.length || diag.general.length || 1,
                  brokenItems: diag.items,
                } : { brokenCount: 0, brokenItems: [] }),
              };
            })
            .filter((p) => p.id);
        }
      } catch { /* registry 不可用 → 回落旧目录 */ }
    }
    return scanPresets().map((p) => ({
      id: p.id,
      name: p.name,
      description: '',
      source: 'dir',
      mtime: p.mtime,
      hasChannelTools: p.hasChannelTools,
      inPatch: false,
      builtIn: false,
      editable: !!p.hasChannelTools,
      brokenCount: 0,
      brokenItems: [],
    }));
  }
  /**
   * 写操作在新版下的统一提示（2026-09-23）。
   * dsh 0.1.7+ 的注册表「不写入任何声明、没有任何接口接受 YAML 写回」，
   * 新增/覆盖预设只能写 profile 的 bundle 补丁 —— 与其静默失败，不如给出明确指引。
   * 返回 null 表示走旧版目录流程。
   */
  function presetWriteBlocked() {
    const ap = getAgentPresets();
    if (ap && typeof ap.list === 'function') {
      return '当前 dsh 版本的预设是「profile 配置里的声明行」，不再是目录文件（官方注册表不接受任何写回）。'
        + '请在 profile 的 cordis.patch.yml 里用 `- insert:` 添加/修改 `@deepseek-ai/dsh-agent-preset` 行'
        + '（或用创造模式生成 bundle），保存后由 patchReload 热生效。';
    }
    return null;
  }
  route(ctx, 'GET', '/api/qqbot-settings/presets', async (_req, res) => {
    try {
      const presets = await listPresets();
      const viaRegistry = presets.some((p) => p.source === 'registry');
      writeJson(res, 200, { root: viaRegistry ? null : PRESET_ROOT, presets, mode: viaRegistry ? 'registry' : 'dir' });
    } catch (e) {
      writeJson(res, 500, { error: String((e && e.message) || e) });
    }
  });
  // 复制并双名: {sourceId, newId, newName}
  route(ctx, 'POST', '/api/qqbot-settings/presets/copy', async (req, res) => {
    const body = await readJsonBody(req);
    // dsh 0.1.7+：预设是 profile patch 里的声明行 → 复制 = 整段搬运 + 改写 id/name
    if (getAgentPresets()) {
      if (!body || typeof body.sourceId !== 'string' || typeof body.newId !== 'string') {
        return writeJson(res, 400, { error: 'sourceId/newId 必填' });
      }
      const nId = body.newId.trim();
      if (!ID_RE.test(nId)) return writeJson(res, 400, { error: '预设 id 只能字母/数字开头，含 - _' });
      if (nId === String(body.sourceId).trim()) return writeJson(res, 400, { error: '新预设 id 不能与源相同' });
      const nName = String(body.newName ?? nId).trim() || nId;
      try {
        const arr = await getAgentPresets().list();
        if (Array.isArray(arr) && arr.some((x) => x && x.id === nId)) {
          return writeJson(res, 409, { error: '预设 ' + nId + ' 已存在' });
        }
      } catch { /* 列表不可用时靠 patch 自身判断 */ }
      const srcId = String(body.sourceId).trim();
      // 先按 patch 里的原块整段复制（原汁原味、字节保真）；
      // patch 里没有（如宿主内置预设 standard）→ 回退用宿主文档读出组成再生成
      let r = copyPresetDecl(srcId, nId, nName);
      if (!r.ok) r = await copyPresetViaDocument(srcId, nId, nName);
      if (!r.ok) return writeJson(res, 404, { error: r.error });
      return writeJson(res, 200, { ok: true, newId: nId, backup: r.backup, note: '已写入 profile patch，热生效（新会话生效）' });
    }
    if (!body || typeof body.sourceId !== 'string' || typeof body.newId !== 'string') {
      return writeJson(res, 400, { error: 'sourceId/newId 必填' });
    }
    const newId = body.newId.trim();
    if (!ID_RE.test(newId)) return writeJson(res, 400, { error: '预设 id 只能字母/数字开头，含 - _（也是文件夹名）' });
    const src = join(PRESET_ROOT, String(body.sourceId).trim());
    const dst = join(PRESET_ROOT, newId);
    if (!existsSync(join(src, 'agent.cordis.yml'))) return writeJson(res, 404, { error: '源预设不存在' });
    if (existsSync(dst)) return writeJson(res, 409, { error: `预设 ${newId} 已存在` });
    try {
      cpSync(src, dst, { recursive: true, filter: (s) => !COPY_SKIP.test(s) });
      // 复制出的新预设自动补上 QQ 通道工具插件行(缺则加; 幂等)——保证新人格在 QQ 里能发图/查表情包
      ensureChannelToolsRow(dst);
      // 人设名写入新 preset.yml(name 为 YAML 双引号标量; JSON 转义兼容)
      const pm = join(dst, 'preset.yml');
      if (existsSync(pm)) {
        const txt = readFileSync(pm, 'utf8');
        const nameYaml = JSON.stringify(String(body.newName ?? newId));
        const next = txt.replace(/^name:.*$/m, `name: ${nameYaml}`);
        writeFileSync(pm, next, 'utf8');
      }
      writeJson(res, 200, { ok: true, newId });
    } catch (e) { writeJson(res, 500, { error: String(e?.message ?? e) }); }
  });
  // 从内置"标准模式(standard)"新建一个预设(空机器起步用): 复制宿主 standard + 自动补 QQ 通道工具行
  // 复用宿主原生 agentPresets.copy(from,id,name) —— 复制出的正是宿主当前标准版, 保证能跑; 无需自己拼组合。
  route(ctx, 'POST', '/api/qqbot-settings/presets/new', async (req, res) => {
    const body = await readJsonBody(req);
    // dsh 0.1.7+：从 profile patch 里的 preset-standard 声明整段复制出一个新预设
    if (getAgentPresets()) {
      const nId = String(body?.id ?? '').trim();
      const nName = String(body?.name ?? '').trim() || nId;
      if (!ID_RE.test(nId)) return writeJson(res, 400, { error: '预设 id 只能字母/数字开头，含 - _' });
      // standard 是**宿主内置**预设（不在用户 patch 里）→ 用宿主的预设文档读它的组成
      let r = await copyPresetViaDocument('standard', nId, nName);
      if (!r.ok) {
        // 兜底：万一 patch 里正好也有一份 preset-standard，就直接整段复制
        const local = copyPresetDecl('standard', nId, nName);
        if (local.ok) r = local;
      }
      if (!r.ok) return writeJson(res, 500, { error: r.error });
      return writeJson(res, 200, { ok: true, newId: nId, backup: r.backup, note: '已从 standard 生成新预设并写入 profile patch，热生效' });
    }
    const newId = String(body?.id ?? '').trim();
    const newName = String(body?.name ?? '').trim() || undefined;
    if (!ID_RE.test(newId)) return writeJson(res, 400, { error: '预设 id 只能字母/数字开头，含 - _（也是文件夹名）' });
    try {
      const ap = getAgentPresets();
      if (!ap || typeof ap.copy !== 'function') {
        return writeJson(res, 500, { error: '宿主未提供 agentPresets 服务, 无法从标准模式新建' });
      }
      await ap.copy('standard', newId, newName);
      const dstDir = join(PRESET_ROOT, newId);
      ensureChannelToolsRow(dstDir);
      writeJson(res, 200, { ok: true, newId });
    } catch (e) {
      const msg = String(e?.message ?? e);
      // 宿主 RemoteError 里的用户可读文案: 取含中文(预设/已存在)的后段
      const m = /(预设|preset|id|已存在|exist)[^\n]*$/im.exec(msg);
      writeJson(res, 500, { error: m ? m[0] : msg });
    }
  });
  // 打开预设文件夹(本机弹资源管理器; 仅限 presetRoot 内白名单路径)
  route(ctx, 'POST', '/api/qqbot-settings/presets/open', async (req, res) => {
    const blocked = presetWriteBlocked();
    if (blocked) return writeJson(res, 501, { error: blocked });
    const body = await readJsonBody(req);
    const id = String(body?.id ?? '').trim();
    if (!ID_RE.test(id)) return writeJson(res, 400, { error: '非法的预设 id' });
    const dir = join(PRESET_ROOT, id);
    if (!dir.startsWith(PRESET_ROOT) || !existsSync(join(dir, 'agent.cordis.yml'))) {
      return writeJson(res, 404, { error: '预设不存在' });
    }
    try {
      // 跨平台：Windows 资源管理器 / macOS open / Linux xdg-open。
      // ⚠️ spawn 失败是**异步**的（'error' 事件），try/catch 接不住 —— 不监听的话
      //    Linux/macOS 上命令不存在会抛未捕获异常，把宿主进程带崩（2026-12-09 兼容性检查发现）。
      const opener = process.platform === 'win32' ? 'explorer'
        : process.platform === 'darwin' ? 'open' : 'xdg-open';
      const child = spawn(opener, [dir], { detached: true, stdio: 'ignore' });
      // ★ 评审 Minor：**等 spawn 结果**再回响应 —— 目标程序不存在时 spawn 是异步失败，
      //   原来只记一条日志、仍返回 `{ok:true}`，用户既看不到目录也收不到原因。
      const spawnErr = await new Promise((resolve) => {
        let settled = false;
        const done = (e) => { if (!settled) { settled = true; resolve(e); } };
        const t = setTimeout(() => done(null), 1500);   // 兜底：1.5s 内无 error 就当已启动
        child.once('error', (e) => { clearTimeout(t); done(e); });
        child.once('spawn', () => { clearTimeout(t); done(null); });
      });
      try { child.unref(); } catch { /* ignore */ }
      if (spawnErr) {
        writeJson(res, 500, { error: '无法打开目录（' + opener + ' 不可用）: ' + String(spawnErr?.message ?? spawnErr) });
        return;
      }
      writeJson(res, 200, { ok: true });
    } catch (e) { writeJson(res, 500, { error: String(e?.message ?? e) }); }
  });


  // ── 预设人格文件浏览/编辑(2026-09-07): "展开改写人格"。安全: 仅 PRESET_ROOT/{id} 内白名单文件;
  //    写权限仅限"复制出来带QQ工具标记"的副本(防误改内置/半成品); 大小上限 200KB。
  //
  // ── 2026-09-24 适配 dsh 0.1.7：预设改为 profile patch 里的声明行后，目录没了，
  //    但「人设正文」仍在 patch 内（persona 插件 config.prefix 的块标量）。
  //    这里为它提供"虚拟文件"读写：只动那一段块标量，其余内容一个字节都不碰。
  const PRESET_EDIT_EXT = /.(yml|yaml|json|mjs|js|md|txt)$/i;
  const PRESET_EDIT_MAX = 200 * 1024;

  /** 定位 profile patch 里某个预设声明块 `- id: preset-<id>`。 */
  function locatePresetBlock(lines, presetId) {
    const esc = String(presetId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('^\\s*-\\s*id:\\s*[\'"]?preset-' + esc + '[\'"]?\\s*$');
    const head = lines.findIndex((l) => re.test(l));
    if (head < 0) return null;
    const headIndent = (lines[head].match(/^\s*/) || [''])[0].length;
    let end = lines.length;
    for (let i = head + 1; i < lines.length; i++) {
      const ind = (lines[i].match(/^\s*/) || [''])[0].length;
      if (/- /.test(lines[i]) && ind <= headIndent) { end = i; break; }
    }
    return { head, headIndent, end };
  }

  /**
   * 读预设的人设正文（0.1.7 路径）。
   * 结构: preset 块 → `- id: persona` → `prefix|text|prompt: |-` → 块标量正文
   * @returns {{text:string, indent:number, bodyStart:number, bodyEnd:number}|null}
   */
  function readPresetPersona(presetId, linesOverride) {
    try {
      if (!existsSync(PATCH_FILE)) return null;
      const lines = linesOverride || readFileSync(PATCH_FILE, 'utf8').split(/\r\n|\n/);
      const blk = locatePresetBlock(lines, presetId);
      if (!blk) return null;
      let pi = -1;
      for (let i = blk.head + 1; i < blk.end; i++) {
        if (/^\s*-\s*id:\s*['"]?persona['"]?\s*$/.test(lines[i])) { pi = i; break; }
      }
      if (pi < 0) return null;
      const personaIndent = (lines[pi].match(/^\s*/) || [''])[0].length;
      let ki = -1;
      let indent = 0;
      let inline = false;
      let inlineVal = '';
      for (let i = pi + 1; i < blk.end; i++) {
        const l = lines[i];
        if (/^\s*#/.test(l)) continue;                                   // 注释行跳过
        const mB = /^(\s*)(?:prefix|text|prompt):\s*\|-?\s*$/.exec(l);
        if (mB) { ki = i; indent = mB[1].length; inline = false; break; }
        const mI = /^(\s*)(?:prefix|text|prompt):\s+(\S.*)$/.exec(l);    // 行内标量写法
        if (mI) { ki = i; indent = mI[1].length; inline = true; inlineVal = mI[2].trim(); break; }
        const ind = (l.match(/^\s*/) || [''])[0].length;
        if (/- /.test(l) && ind <= personaIndent) break;
      }
      if (ki < 0) return null;
      if (inline) {
        // 行内写法（如 `prefix: 你是一个 xx 助手`）→ 直接返回那一句
        let v = inlineVal;
        if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) v = v.slice(1, -1);
        return { text: v, indent: indent + 2, bodyStart: ki + 1, bodyEnd: ki + 1, inline: true, lineIndex: ki };
      }
      let bEnd = ki + 1;
      while (bEnd < blk.end) {
        const raw = lines[bEnd];
        if (raw.trim() === '') { bEnd++; continue; }
        if (((raw.match(/^\s*/) || [''])[0]).length <= indent) break;
        bEnd++;
      }
      let last = bEnd;
      while (last > ki + 1 && lines[last - 1].trim() === '') last--;
      const body = lines.slice(ki + 1, last);
      const cuts = body.filter((l) => l.trim()).map((l) => (l.match(/^\s*/) || [''])[0].length);
      const cut = cuts.length ? Math.min(...cuts) : indent + 2;
      // 纯空白行原样保留（既不切片也不补缩进），保证「读出 → 原样写回」字节级一致
      const text = body.map((l) => (l.trim() === '' ? l : l.slice(cut))).join('\n');
      return { text, indent: cut, bodyStart: ki + 1, bodyEnd: last };
    } catch { return null; }
  }

  /**
   * 复制一个预设声明（dsh 0.1.7 路径）：在 profile patch 里把 `- id: preset-<src>` 整段
   * 复制一份，只改写三处后追加到顶层数组 —— `- id:` / `config.id` / `config.name`，其余一个字节不动。
   * 行内换行按原文保真，缩进原样搬运。
   */
  function copyPresetDecl(srcId, newId, newName) {
    try {
      if (!existsSync(PATCH_FILE)) return { ok: false, error: 'profile patch 不存在' };
      const raw = readFileSync(PATCH_FILE, 'utf8');
      const parts = raw.split(/(\r\n|\n)/);
      const lineTexts = [];
      const eols = [];
      for (let i = 0; i < parts.length; i++) {
        if (i % 2 === 0) lineTexts.push(parts[i]);
        else eols.push(parts[i]);
      }
      const blk = locatePresetBlock(lineTexts, srcId);
      if (!blk) return { ok: false, error: '在 profile patch 里找不到源预设 preset-' + srcId };
      const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const headRe = new RegExp('id:\\s*[\'"]?preset-' + escRe(srcId) + '[\'"]?');
      const seg = lineTexts.slice(blk.head, blk.end);
      const out = [];
      let cfgIndent = -1;
      for (let i = 0; i < seg.length; i++) {
        let l = seg[i];
        const ind = (l.match(/^\s*/) || [''])[0].length;
        if (i === 0) {
          l = l.replace(headRe, 'id: preset-' + newId);
        } else {
          const mCfg = /^(\s*)config:\s*$/.exec(l);
          if (mCfg) { cfgIndent = mCfg[1].length; }
          else if (cfgIndent >= 0 && ind === cfgIndent + 2) {
            if (/^\s*id:\s/.test(l)) l = l.replace(/id:\s*.*$/, 'id: ' + newId);
            else if (/^\s*name:\s/.test(l)) l = l.replace(/name:\s*.*$/, 'name: ' + newName);
          }
        }
        out.push(l);
      }
      const eol = eols[blk.end - 1] || eols[blk.head] || '\n';
      let add = '';
      for (const l of out) add += l + eol;
      let text = raw;
      if (!/[\r\n]$/.test(text)) text += eol;
      text += add;
      const bak = PATCH_FILE + '.bak-copy-' + Date.now();
      try { writeFileSync(bak, raw, 'utf8'); } catch { /* 备份失败不阻塞 */ }
      writeFileSync(PATCH_FILE, quoteNumericIds(text), 'utf8');
  patchCache = null;   // ★ Batch 3.5：写盘后失效（防 Windows 同毫秒同字节改写撞 mtimeMs:size 指纹）
      return { ok: true, backup: bak, newId };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }

  /**
   * 用宿主的 `agentPresets.readDocument(id)` 读来源预设的组成，生成一条新的 preset 声明写进 patch。
   * 用途：**内置预设**（如 `standard`，它不在用户 patch 里）或任何 patch 中不存在的预设。
   * readDocument 官方标注"仅用于查看"——我们只把它当模板读出来，写进**自己的** profile patch。
   */
  async function copyPresetViaDocument(srcId, newId, newName) {
    const ap = getAgentPresets();
    if (!ap || typeof ap.readDocument !== 'function') {
      return { ok: false, error: '宿主未提供 agentPresets.readDocument（读不了内置预设的组成）' };
    }
    let doc;
    try { doc = await ap.readDocument(srcId); }
    catch (e) { return { ok: false, error: '读取源预设 ' + srcId + ' 失败：' + String((e && e.message) || e) }; }
    const content = String((doc && doc.content) || '');
    if (!content.trim()) return { ok: false, error: '源预设 ' + srcId + ' 的组成为空' };
    const pad = '          ';
    const head = [
      '# ── 复制自 ' + srcId + '（组成由宿主的预设文档读出）──',
      '- insert:',
      '    - id: preset-' + newId,
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: ' + newId,
      '        name: ' + newName,
      '        plugins:',
    ];
    const bodyLines = content.split(/\r\n|\n/).map((l) => (l.trim() === '' ? '' : pad + l));
    const raw = readFileSync(PATCH_FILE, 'utf8');
    const parts = raw.split(/(\r\n|\n)/);
    const eol = parts[1] ?? '\n';
    let text = raw;
    if (!/[\r\n]$/.test(text)) text += eol;
    text += head.join(eol) + eol + bodyLines.join(eol) + eol;
    const bak = PATCH_FILE + '.bak-newpreset-' + Date.now();
    try { writeFileSync(bak, raw, 'utf8'); } catch { /* 备份失败不阻塞 */ }
    writeFileSync(PATCH_FILE, text, 'utf8');
  patchCache = null;   // ★ Batch 3.5：写盘后失效（防 Windows 同毫秒同字节改写撞 mtimeMs:size 指纹）
    return { ok: true, backup: bak, newId, from: 'document' };
  }

  /** 写回人设正文（只替换那段块标量，写前自动备份整个 patch）。
   *  ⚠️ 换行符**逐行保真**：patch 可能 LF/CRLF 混用（实测踩过），统一 eol 会改掉别处字节。 */
  /**
   * 写盘前自检（2026-11-11，issue #46 建议）。
   *
   * 事故背景：一个人设保存把整份 `cordis.patch.yml` 覆盖掉了（变量名写错）。
   * 这类"一个变量写错就毁掉全部配置"的路径，光靠 review 兜不住，所以在**落盘前**挡一道：
   *   ① 新内容必须仍然以顶层数组条目开头（`- id:` / `- insert:`），不能是裸文本；
   *   ② 新内容必须包含**旧文件里所有的顶层 id**（少一个都算把别人的配置写没了）。
   * 不满足 ⇒ 不写盘，返回原因（备份文件仍然保留，用户可手动回滚）。
   */
  function guardPatchWrite(before, after) {
    const topIds = (txt) => {
      const out = new Set();
      for (const line of String(txt || '').split(/\r?\n/)) {
        const m = /^-\s*id:\s*'?([^'\s]+)'?\s*$/.exec(line);
        if (m) out.add(m[1]);
      }
      return out;
    };
    const a = String(after || '');
    if (!a.trim()) return { ok: false, reason: '新内容为空' };
    if (!/^\s*-\s*(id:|insert:)/m.test(a)) return { ok: false, reason: '新内容不是顶层 YAML 数组（没有任何 - id: / - insert:）' };
    const beforeIds = topIds(before);
    const afterIds = topIds(a);
    if (beforeIds.size > 0) {
      const lost = [...beforeIds].filter((id) => !afterIds.has(id));
      if (lost.length > 0) return { ok: false, reason: `丢失 ${lost.length} 个既有条目（${lost.slice(0, 3).join(', ')}…）` };
    }
    return { ok: true };
  }

  function writePresetPersona(presetId, text) {
    try {
      if (!existsSync(PATCH_FILE)) return { ok: false, error: 'profile patch 不存在' };
      const raw = readFileSync(PATCH_FILE, 'utf8');
      const parts = raw.split(/(\r\n|\n)/);
      const lineTexts = [];
      const eols = [];
      for (let i = 0; i < parts.length; i++) {
        if (i % 2 === 0) lineTexts.push(parts[i]);
        else eols.push(parts[i]);
      }
      const found = readPresetPersona(presetId, lineTexts);
      if (!found) return { ok: false, error: '没找到该预设的人设段落（persona / prefix）' };
      let pad;
      let insertAt;
      let endAt;
      if (found.inline) {
        // 行内标量 → 升级成块标量（`prefix: |-` + 缩进正文），这样多行人设也存得下
        const keyRaw = lineTexts[found.lineIndex];
        const key = (/(prefix|text|prompt):/.exec(keyRaw) || [])[1] || 'prefix';
        const keyIndent = (keyRaw.match(/^\s*/) || [''])[0];
        lineTexts[found.lineIndex] = keyIndent + key + ': |-';
        pad = keyIndent + '  ';
        insertAt = found.lineIndex + 1;
        endAt = found.lineIndex + 1;
      } else {
        pad = ' '.repeat(found.indent);
        insertAt = found.bodyStart;
        endAt = found.bodyEnd;
      }
      const nl = eols[insertAt - 1] || '\n';   // 沿用原段落的换行风格
      const body = String(text).split(/\r\n|\n|\r/).map((l) => (l.trim() === '' ? l : pad + l));
      const head = lineTexts.slice(0, insertAt);
      const tail = lineTexts.slice(endAt);
      let out = '';
      for (let i = 0; i < head.length; i++) out += head[i] + (eols[i] ?? '\n');
      for (const l of body) out += l + nl;
      for (let i = 0; i < tail.length; i++) {
        out += tail[i];
        const ei = endAt + i;
        if (ei < eols.length) out += eols[ei];
      }
      const bak = PATCH_FILE + '.bak-persona-' + Date.now();
      try { writeFileSync(bak, raw, 'utf8'); } catch { /* 备份失败不阻塞 */ }
      // ⚠️⚠️ 2026-11-11 issue #46 事故：这里原来写的是 `text`（函数参数 = 新人设正文），
      //   不是拼好的 `out` ⇒ 点「保存」会把整份 cordis.patch.yml 覆盖成一段人设纯文本，
      //   42732 字节 → 1230 字节，全部 loader 条目消失，**下次重启直接起不来**。
      //   写法与 copyPresetDecl 里的 `quoteNumericIds(text)` 看似相同，但那边的 text 是累积后
      //   的完整 patch（局部变量），两处含义完全不同 —— 极易误判，别再改回去。
      const nextText = quoteNumericIds(out);
      // 写盘前自检（#46 建议）：必须是"看起来还是那份 patch"才允许落盘，否则直接拒绝并保留备份。
      const guard = guardPatchWrite(raw, nextText);
      if (!guard.ok) return { ok: false, error: `拒绝写入：${guard.reason}（已备份到 ${bak}）`, backup: bak };
      writeFileSync(PATCH_FILE, nextText, 'utf8');
  patchCache = null;   // ★ Batch 3.5：写盘后失效（防 Windows 同毫秒同字节改写撞 mtimeMs:size 指纹）
      return { ok: true, backup: bak };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }

  function presetDirSafe(id) {
    if (!ID_RE.test(String(id || ''))) return null;
    const dir = resolve(PRESET_ROOT, id);
    if (!dir.startsWith(resolve(PRESET_ROOT) + sep)) return null;
    if (!existsSync(join(dir, 'agent.cordis.yml'))) return null;
    return dir;
  }
  function presetWritable(id) {
    // 安全规则: 仅"复制出来带 QQ 工具标记"的预设可改写(底层/实验预设保持只读)。
    const p = scanPresets().find((x) => x.id === id);
    return !!(p && p.hasChannelTools);
  }
  route(ctx, 'GET', '/api/qqbot-settings/presets/files', async (req, res) => {
    const q = new URL(req.url, 'http://x').searchParams;
    const rid = String(q.get('id') || '').trim();
    // dsh 0.1.7+：预设声明在 profile patch 里 → 对外虚拟成「人设正文」一个可编辑文件
    if (getAgentPresets()) {
      if (!ID_RE.test(rid)) return writeJson(res, 400, { error: '非法的预设 id' });
      const persona = readPresetPersona(rid);
      if (!persona) return writeJson(res, 404, { error: '该预设没有内联人设段落（persona / prefix）；人格可能在外部 .mjs 文件里' });
      return writeJson(res, 200, {
        id: rid,
        dir: '(profile patch)',
        writable: true,
        files: [{ name: 'persona（人设正文）', size: Buffer.byteLength(persona.text, 'utf8'), mtime: 0 }],
      });
    }
    const dir = presetDirSafe(rid);
    if (!dir) return writeJson(res, 404, { error: '预设不存在' });
    try {
      const files = readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isFile() && PRESET_EDIT_EXT.test(d.name))
        .map((d) => { const st = statSync(join(dir, d.name)); return { name: d.name, size: st.size, mtime: st.mtimeMs }; })
        .sort((a, b) => (b.name === 'agent.cordis.yml' ? 1 : 0) - (a.name === 'agent.cordis.yml' ? 1 : 0) || a.name.localeCompare(b.name));
      writeJson(res, 200, { id: q.get('id'), dir, writable: presetWritable(q.get('id')), files });
    } catch (e) { writeJson(res, 500, { error: String(e?.message ?? e) }); }
  });
  route(ctx, ['GET', 'PUT'], '/api/qqbot-settings/presets/file', async (req, res) => {
    // dsh 0.1.7+：只支持「人设正文」这一个虚拟文件的读写（落在 profile patch 的 persona 块标量里）
    if (getAgentPresets()) {
      if (req.method === 'PUT') {
        const body = await readJsonBody(req);
        const id = String(body?.id ?? '').trim();
        if (!ID_RE.test(id)) return writeJson(res, 400, { error: '非法的预设 id' });
        const content = String(body?.content ?? '');
        if (Buffer.byteLength(content, 'utf8') > PRESET_EDIT_MAX) return writeJson(res, 400, { error: '内容过大(上限 200KB)' });
        const w = writePresetPersona(id, content);
        if (!w.ok) return writeJson(res, 500, { error: w.error });
        return writeJson(res, 200, {
          ok: true,
          name: 'persona（人设正文）',
          size: Buffer.byteLength(content, 'utf8'),
          backup: w.backup,
          note: '已写入 profile patch，patchReload 热生效（新会话生效）',
        });
      }
      const q = new URL(req.url, 'http://x').searchParams;
      const id = String(q.get('id') || '').trim();
      if (!ID_RE.test(id)) return writeJson(res, 400, { error: '非法的预设 id' });
      const persona = readPresetPersona(id);
      if (!persona) return writeJson(res, 404, { error: '该预设没有内联人设段落（persona / prefix）' });
      return writeJson(res, 200, { id, name: 'persona（人设正文）', content: persona.text, writable: true });
    }
    if (req.method === 'PUT') {
      const body = await readJsonBody(req);
      const id = String(body?.id ?? '');
      const dir = presetDirSafe(id);
      const name = String(body?.name ?? '');
      if (!dir || !PRESET_EDIT_EXT.test(name)) return writeJson(res, 400, { error: '参数不合法' });
      const p = join(dir, name);
      if (!existsSync(p) || !resolve(p).startsWith(resolve(dir) + sep)) return writeJson(res, 404, { error: '文件不存在' });
      if (!presetWritable(id)) return writeJson(res, 403, { error: '安全限制: 仅"带QQ工具标记"的复制预设可改写(底层预设只读)' });
      const content = String(body?.content ?? '');
      if (Buffer.byteLength(content, 'utf8') > PRESET_EDIT_MAX) return writeJson(res, 400, { error: '内容过大(上限 200KB)' });
      try {
        const tmp = p + '.tmp-' + Date.now();
        writeFileSync(tmp, content, 'utf8');
        renameSync(tmp, p);
        writeJson(res, 200, { ok: true, name, size: Buffer.byteLength(content, 'utf8') });
      } catch (e) { writeJson(res, 500, { error: String(e?.message ?? e) }); }
      return;
    }
    const q = new URL(req.url, 'http://x').searchParams;
    const id = q.get('id') || '';
    const dir = presetDirSafe(id);
    const name = String(q.get('name') || '');
    if (!dir || !PRESET_EDIT_EXT.test(name)) return writeJson(res, 400, { error: '参数不合法' });
    const p = join(dir, name);
    if (!existsSync(p) || !resolve(p).startsWith(resolve(dir) + sep)) return writeJson(res, 404, { error: '文件不存在' });
    try { writeJson(res, 200, { id, name, content: readFileSync(p, 'utf8') }); }
    catch (e) { writeJson(res, 500, { error: String(e?.message ?? e) }); }
  });

  // ── 精确预设编辑器 API（DSH 0.1.7+ / 0.4.1+ 声明式预设）：
  //    ① /presets/inspect：逐条查看工具与分组、实时纤维状态、失效诊断原因，及可同步的官方模式列表；
  //    ② /presets/source-rows：查看某个官方/源模式的所有工具项（供「从官方添加工具」多选）；
  //    ③ /presets/tools/toggle：精确停用/启用单条工具或分组；
  //    ④ /presets/tools/delete：精确删除指定工具/分组，或 pruneBroken=true 一键剔除全部失效工具；
  //    ⑤ /presets/tools/add-from：从指定官方模式按条挑选工具补入目标自定义预设；
  //    ⑥ /presets/tools/sync-official：dryRun Diff 预览 / 一键同步官方指定模式工具集（保留原人设与可选第三方插件）；
  //    ⑦ /presets/delete：安全删除自定义预设（内置只读禁止删除，有账号在用时返回 409 要求二次确认）。
  route(ctx, 'GET', '/api/qqbot-settings/presets/inspect', async (req, res) => {
    const ap = getAgentPresets();
    if (!ap || typeof ap.list !== 'function') {
      return writeJson(res, 501, { error: '当前 DSH 版本未提供声明式 agentPresets 服务，不支持精确工具集检查' });
    }
    const q = new URL(req.url, 'http://x').searchParams;
    const id = String(q.get('id') || '').trim();
    if (!ID_RE.test(id)) return writeJson(res, 400, { error: '非法的预设 id' });
    try {
      const mod = await presetPatchMod();
      const [allList, invList] = await Promise.all([
        ap.list().catch(() => []),
        typeof ap.compositionInventory === 'function' ? ap.compositionInventory().catch(() => []) : Promise.resolve([]),
      ]);
      const arr = Array.isArray(allList) ? allList : [];
      const meta = arr.find((x) => x && x.id === id) || null;
      const invEntry = Array.isArray(invList) ? invList.find((x) => x && x.id === id) : null;
      let docYaml = '';
      if (typeof ap.readDocument === 'function') {
        try {
          const doc = await ap.readDocument(id);
          docYaml = String((doc && doc.content) || '');
        } catch { /* ignore */ }
      }
      const patchRaw = existsSync(PATCH_FILE) ? readFileSync(PATCH_FILE, 'utf8') : '';
      const patchIds = mod.listPatchPresetIds(patchRaw);
      const inPatch = patchIds.has(id);
      const builtIn = !inPatch;
      if (!meta && !inPatch && !docYaml) {
        return writeJson(res, 404, { error: `找不到预设 ${id}` });
      }
      const broken = (meta && typeof meta.broken === 'string' && meta.broken.trim())
        ? meta.broken.trim()
        : (invEntry && typeof invEntry.broken === 'string' && invEntry.broken.trim() ? invEntry.broken.trim() : undefined);
      const defaultId = typeof ap.defaultId === 'string' ? ap.defaultId : '';
      const view = mod.buildPresetInspectionView({
        presetId: id,
        name: meta ? presetDisplayNameOf(meta) : presetDisplayNameOf({ id }),
        description: String((meta && meta.description) || ''),
        broken,
        isDefault: Boolean(defaultId && id === defaultId),
        builtIn,
        patchRaw,
        docYaml,
        inventoryRows: Array.isArray(invEntry?.rows) ? invEntry.rows : [],
      });
      // 可作为「同步/添加来源」的官方与健康预设列表（内置优先、排除已失效项）
      const sourcePresets = arr
        .filter((x) => x && x.id && x.id !== id && !x.broken)
        .map((x) => ({
          id: String(x.id),
          name: presetDisplayNameOf(x),
          description: String(x.description || ''),
          builtIn: !patchIds.has(String(x.id)),
          isDefault: Boolean(defaultId && x.id === defaultId),
        }))
        .sort((a, b) => Number(b.builtIn) - Number(a.builtIn) || Number(b.isDefault) - Number(a.isDefault) || a.id.localeCompare(b.id));
      writeJson(res, 200, { ...view, sourcePresets });
    } catch (e) {
      writeJson(res, 500, { error: String((e && e.message) || e) });
    }
  });

  route(ctx, 'GET', '/api/qqbot-settings/presets/source-rows', async (req, res) => {
    const ap = getAgentPresets();
    if (!ap || typeof ap.readDocument !== 'function') {
      return writeJson(res, 501, { error: '宿主未提供 agentPresets.readDocument，无法读取源模式工具列表' });
    }
    const q = new URL(req.url, 'http://x').searchParams;
    const sourceId = String(q.get('id') || '').trim();
    if (!ID_RE.test(sourceId)) return writeJson(res, 400, { error: '非法的源预设 id' });
    try {
      const mod = await presetPatchMod();
      const doc = await ap.readDocument(sourceId);
      const docYaml = String((doc && doc.content) || '');
      const view = mod.buildPresetInspectionView({
        presetId: sourceId,
        name: presetDisplayNameOf({ id: sourceId, name: doc?.name }),
        description: String(doc?.description || ''),
        builtIn: true,
        docYaml,
      });
      writeJson(res, 200, { id: sourceId, name: view.name, rows: view.rows });
    } catch (e) {
      writeJson(res, 500, { error: '读取源预设失败：' + String((e && e.message) || e) });
    }
  });

  route(ctx, 'POST', '/api/qqbot-settings/presets/tools/toggle', async (req, res) => {
    const ap = getAgentPresets();
    if (!ap) return writeJson(res, 501, { error: '当前 DSH 版本不支持声明式预设工具编辑' });
    const body = await readJsonBody(req);
    const id = String(body?.id ?? '').trim();
    const targetPath = String(body?.path ?? '').trim();
    if (typeof body?.disabled !== 'boolean') return writeJson(res, 400, { error: '缺少布尔参数 disabled' });
    const disabled = body.disabled;
    if (!ID_RE.test(id)) return writeJson(res, 400, { error: '非法的预设 id' });
    if (!targetPath) return writeJson(res, 400, { error: '缺少工具条目 path' });
    if (!existsSync(PATCH_FILE)) return writeJson(res, 404, { error: 'profile cordis.patch.yml 不存在' });
    try {
      const mod = await presetPatchMod();
      const raw = readFileSync(PATCH_FILE, 'utf8');
      const r = mod.togglePresetPluginInPatch(raw, id, targetPath, disabled);
      if (!r.ok) return writeJson(res, 400, { error: r.error || '切换失败' });
      let backup = '';
      if (r.changed && typeof r.nextText === 'string') {
        backup = writePresetPatchAtomically(raw, r.nextText, 'preset-toggle').backup;
      }
      writeJson(res, 200, { ok: true, id, path: targetPath, disabled, changed: !!r.changed, backup });
    } catch (e) {
      writeJson(res, 500, { error: String((e && e.message) || e) });
    }
  });

  route(ctx, 'POST', '/api/qqbot-settings/presets/tools/delete', async (req, res) => {
    const ap = getAgentPresets();
    if (!ap) return writeJson(res, 501, { error: '当前 DSH 版本不支持声明式预设工具编辑' });
    const body = await readJsonBody(req);
    const id = String(body?.id ?? '').trim();
    const pruneBroken = body?.pruneBroken === true;
    if (!ID_RE.test(id)) return writeJson(res, 400, { error: '非法的预设 id' });
    if (!existsSync(PATCH_FILE)) return writeJson(res, 404, { error: 'profile cordis.patch.yml 不存在' });
    try {
      const mod = await presetPatchMod();
      // 先完成所有异步查询（如 pruneBroken 时拉最新诊断），再同步读盘→改写→原子落盘，避免 TOCTOU 竞态
      let liveBroken = '';
      let liveInvRows = [];
      if (pruneBroken) {
        const [allList, invList] = await Promise.all([
          typeof ap.list === 'function' ? ap.list().catch(() => []) : Promise.resolve([]),
          typeof ap.compositionInventory === 'function' ? ap.compositionInventory().catch(() => []) : Promise.resolve([]),
        ]);
        const meta = Array.isArray(allList) ? allList.find((x) => x && x.id === id) : null;
        const inv = Array.isArray(invList) ? invList.find((x) => x && x.id === id) : null;
        liveBroken = String((meta && meta.broken) || (inv && inv.broken) || '').trim();
        liveInvRows = Array.isArray(inv?.rows) ? inv.rows : [];
      }

      const raw = readFileSync(PATCH_FILE, 'utf8');
      let targetPaths = Array.isArray(body?.paths)
        ? body.paths.map((x) => String(x ?? '').trim()).filter(Boolean)
        : [];
      if (pruneBroken) {
        const view = mod.buildPresetInspectionView({
          presetId: id,
          broken: liveBroken || undefined,
          patchRaw: raw,
          inventoryRows: liveInvRows,
        });
        targetPaths = view.rows
          .filter((r) => !r.group && r.canDelete && (r.status === 'failed' || (r.status === 'pending' && !!r.error)))
          .map((r) => r.path);
        if (targetPaths.length === 0) {
          return writeJson(res, 200, { ok: true, id, changed: false, removedPaths: [], note: '当前预设没有可剔除的失效工具' });
        }
      }
      if (targetPaths.length === 0) return writeJson(res, 400, { error: '未指定要删除的工具条目' });
      const r = mod.deletePresetPluginsInPatch(raw, id, targetPaths);
      if (!r.ok) return writeJson(res, 400, { error: r.error || '删除工具失败' });
      let backup = '';
      if (r.changed && typeof r.nextText === 'string') {
        backup = writePresetPatchAtomically(raw, r.nextText, 'preset-deltools').backup;
      }
      writeJson(res, 200, { ok: true, id, changed: !!r.changed, removedPaths: r.removedPaths || [], backup });
    } catch (e) {
      writeJson(res, 500, { error: String((e && e.message) || e) });
    }
  });

  route(ctx, 'POST', '/api/qqbot-settings/presets/tools/add-from', async (req, res) => {
    const ap = getAgentPresets();
    if (!ap || typeof ap.readDocument !== 'function') {
      return writeJson(res, 501, { error: '宿主未提供 agentPresets.readDocument，无法从其他模式添加工具' });
    }
    const body = await readJsonBody(req);
    const id = String(body?.id ?? '').trim();
    const sourceId = String(body?.sourceId ?? '').trim();
    const paths = Array.isArray(body?.paths) ? body.paths.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
    if (!ID_RE.test(id) || !ID_RE.test(sourceId)) return writeJson(res, 400, { error: '非法的预设 id' });
    if (paths.length === 0) return writeJson(res, 400, { error: '请至少选择一个要添加的工具' });
    if (!existsSync(PATCH_FILE)) return writeJson(res, 404, { error: 'profile cordis.patch.yml 不存在' });
    try {
      const mod = await presetPatchMod();
      const doc = await ap.readDocument(sourceId);
      const docYaml = String((doc && doc.content) || '');
      if (!docYaml.trim()) return writeJson(res, 404, { error: `源预设 ${sourceId} 的组成为空` });
      const raw = readFileSync(PATCH_FILE, 'utf8');
      const r = mod.addPresetPluginsFromDocInPatch(raw, id, docYaml, paths);
      if (!r.ok) return writeJson(res, 400, { error: r.error || '添加工具失败' });
      let backup = '';
      if (r.changed && typeof r.nextText === 'string') {
        backup = writePresetPatchAtomically(raw, r.nextText, 'preset-addtools').backup;
      }
      writeJson(res, 200, {
        ok: true,
        id,
        sourceId,
        changed: !!r.changed,
        addedPaths: r.addedPaths || [],
        skippedPaths: r.skippedPaths || [],
        backup,
      });
    } catch (e) {
      writeJson(res, 500, { error: String((e && e.message) || e) });
    }
  });

  route(ctx, 'POST', '/api/qqbot-settings/presets/tools/sync-official', async (req, res) => {
    const ap = getAgentPresets();
    if (!ap || typeof ap.readDocument !== 'function') {
      return writeJson(res, 501, { error: '宿主未提供 agentPresets.readDocument，无法同步官方模式工具集' });
    }
    const body = await readJsonBody(req);
    const id = String(body?.id ?? '').trim();
    const sourceId = String(body?.sourceId ?? '').trim();
    const keepCustomPlugins = body?.keepCustomPlugins !== false;
    const dryRun = body?.dryRun === true;
    if (!ID_RE.test(id) || !ID_RE.test(sourceId)) return writeJson(res, 400, { error: '非法的预设 id' });
    if (id === sourceId) return writeJson(res, 400, { error: '源预设不能与当前预设相同' });
    if (!existsSync(PATCH_FILE)) return writeJson(res, 404, { error: 'profile cordis.patch.yml 不存在' });
    try {
      const mod = await presetPatchMod();
      const doc = await ap.readDocument(sourceId);
      const docYaml = String((doc && doc.content) || '');
      if (!docYaml.trim()) return writeJson(res, 404, { error: `官方源预设 ${sourceId} 的组成为空` });
      const raw = readFileSync(PATCH_FILE, 'utf8');
      const r = mod.syncPresetToolsWithDocInPatch(raw, id, docYaml, { keepCustomPlugins, dryRun });
      if (!r.ok) return writeJson(res, 400, { error: r.error || '同步失败' });
      if (dryRun) {
        return writeJson(res, 200, { ok: true, dryRun: true, id, sourceId, changed: !!r.changed, diff: r.diff });
      }
      let backup = '';
      if (r.changed && typeof r.nextText === 'string') {
        backup = writePresetPatchAtomically(raw, r.nextText, 'preset-sync').backup;
      }
      writeJson(res, 200, { ok: true, id, sourceId, changed: !!r.changed, diff: r.diff, backup });
    } catch (e) {
      writeJson(res, 500, { error: String((e && e.message) || e) });
    }
  });

  route(ctx, 'POST', '/api/qqbot-settings/presets/delete', async (req, res) => {
    const ap = getAgentPresets();
    if (!ap) return writeJson(res, 501, { error: '当前 DSH 版本不支持在线删除声明式预设' });
    const body = await readJsonBody(req);
    const id = String(body?.id ?? '').trim();
    const force = body?.force === true;
    if (!ID_RE.test(id)) return writeJson(res, 400, { error: '非法的预设 id' });
    if (!existsSync(PATCH_FILE)) return writeJson(res, 404, { error: 'profile cordis.patch.yml 不存在' });
    try {
      const mod = await presetPatchMod();
      const raw = readFileSync(PATCH_FILE, 'utf8');
      const patchIds = mod.listPatchPresetIds(raw);
      if (!patchIds.has(id)) {
        return writeJson(res, 403, { error: `预设 ${id} 属于宿主内置预设（不在 cordis.patch.yml 中），不可删除` });
      }
      const inUseBy = findAccountsUsingPreset(raw, id);
      if (ap.defaultId && String(ap.defaultId) === id) {
        inUseBy.unshift('DSH 全局默认预设');
      }
      if (inUseBy.length > 0 && !force) {
        return writeJson(res, 409, {
          error: `以下账号正在使用预设「${id}」：${inUseBy.join('、')}。请先改绑账号预设，或确认强制删除。`,
          inUseBy,
          needConfirm: true,
        });
      }
      const r = mod.deleteCustomPresetInPatch(raw, id);
      if (!r.ok) return writeJson(res, 400, { error: r.error || '删除预设失败' });
      const { backup } = writePresetPatchAtomically(raw, r.nextText, 'preset-delete');
      writeJson(res, 200, { ok: true, deletedId: id, inUseBy, backup });
    } catch (e) {
      writeJson(res, 500, { error: String((e && e.message) || e) });
    }
  });

  // ── QQ 菜单/指令面板管理: 经 GroupAdminClient 转发官方接口(v2/menu、v2/panels CRUD+target)。
  //    面板=机器人在会话/群里的指令入口; 菜单=私聊底部快捷菜单。严格白名单（防 .. 穿越与无 id 的 /panels/target），仅本机 loopback 可调。
  const QQ_API_PATH_RE = /^\/v2\/(?:menu|panels(?:\/(?!target(?:\/|$))[A-Za-z0-9_-]+(?:\/target)?)?)$/;
  route(ctx, 'POST', '/api/qqbot-settings/qq/proxy', async (req, res) => {
    const body = await readJsonBody(req);
    const ns = String(body?.ns ?? '');
    const method = String(body?.method ?? 'GET').toUpperCase();
    const path = String(body?.path ?? '');
    if (!QQ_API_PATH_RE.test(path)) return writeJson(res, 400, { ok: false, error: '仅支持 /v2/menu 与 /v2/panels 相关接口' });
    if (!['GET', 'POST', 'PUT', 'DELETE'].includes(method)) return writeJson(res, 400, { ok: false, error: '不支持的方法' });
    try {
      const gc = await groupClientOf(ns);
      if (!gc || !gc.client || typeof gc.client.apiCall !== 'function') {
        return writeJson(res, 400, { ok: false, error: '找不到该账号实例(未配置/缺少凭据)' });
      }
      let fullPath = path;
      if (body && body.query && typeof body.query === 'object') {
        const qs = new URLSearchParams();
        for (const [k, v] of Object.entries(body.query)) {
          if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
        }
        const qStr = qs.toString();
        if (qStr) fullPath += (fullPath.includes('?') ? '&' : '?') + qStr;
      }
      const r = await gc.client.apiCall(
        method,
        fullPath,
        (method === 'GET' || method === 'DELETE') ? undefined : body?.body,
      );
      if (r && r.ok) {
        return writeJson(res, 200, { ok: true, data: r.data ?? {} });
      }
      return writeJson(res, 200, { ok: false, err: r?.err || { code: 'QQ_API_ERROR', human: 'QQ 接口调用失败' } });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const code = e && e.code;
      writeJson(res, 200, { ok: false, err: { code: code || 'QQ_API_ERROR', human: msg } });
    }
  });

  /**
   * 按配置表解析账号身份（仅用于定位 settingsNs 与 dataRoot，**不**校验 YAML 里是否明文写了 appId/appSecret），
   * 避免仅通过 QQBOT_APPID/QQBOT_SECRET 环境变量配置凭据的运行实例被误拒，并统一经 yamlScalar 去除引号。
   */
  function resolveConfiguredBotNs(rawNs) {
    const clean = yamlScalar(rawNs);
    const { bots } = parsePatch();
    const want = clean || 'im-qqbot';
    // 严格校验：若 id 与 settingsNs 分别命中不同账号，或有多个账号共享同一 settingsNs，直接判为歧义拒绝
    const idHit = bots.find((b) => yamlScalar(b.id) === want);
    const nsHits = bots.filter((b) => yamlScalar(b.cfg && b.cfg.settingsNs) === want);
    if ((idHit && nsHits.some((b) => b !== idHit)) || nsHits.length > 1) {
      return { found: false, ambiguous: true, ns: want, dataRoot: '' };
    }
    const hit = idHit || nsHits[0];
    if (hit) {
      const targetNs = yamlScalar(hit.cfg && hit.cfg.settingsNs) || yamlScalar(hit.id) || want;
      return { found: true, ambiguous: false, ns: targetNs, dataRoot: effectiveRootOf(hit) };
    }
    return { found: false, ambiguous: false, ns: clean || 'im-qqbot', dataRoot: '' };
  }

  // ── 探测当前实例全部斜杠命令（内置 + 扩展），供设置页指令面板挑选器使用 ──
  // 严格按归一化（去 YAML 引号）后的 settingsNs 精确查找，绝不回退到其他账号的命令目录
  route(ctx, 'GET', '/api/qqbot-settings/commands/list', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const rawNs = NSQ(u);
      const resolved = resolveConfiguredBotNs(rawNs);
      if (resolved.ambiguous) {
        return writeJson(res, 200, { ok: false, error: '实例标识「' + resolved.ns + '」同时命中多个不同账号配置（id 与 settingsNs 冲突），已拒绝查询', commands: [] });
      }
      const targetNs = resolved.ns;
      const sym = Symbol.for('dsh-qqbot.commandCatalog');
      const map = globalThis[sym];
      let commands = [];
      let live = false;
      if (map && typeof map.get === 'function') {
        const hit = map.get(targetNs);
        if (Array.isArray(hit)) {
          commands = hit.slice();
          live = true;
        }
      }
      // 仅扫描本账号自己的扩展命令目录（含 extension-packs/*/commands），绝不借用其他账号目录
      if (commands.length === 0) {
        const dr = resolved.dataRoot || '';
        const seen = new Set();
        const scanDir = (dir) => {
          if (!dir || !existsSync(dir)) return;
          try {
            const files = readdirSync(dir).filter((f) => /\.(mjs|js|cjs)$/i.test(f));
            for (const f of files) {
              const name = f.replace(/\.(mjs|js|cjs)$/i, '');
              if (seen.has(name.toLowerCase())) continue;
              seen.add(name.toLowerCase());
              commands.push({ name, aliases: [], description: '扩展命令（离线扫描，连接后补全描述）', usage: '/' + name, source: 'extension', ownerOnly: false });
            }
          } catch { /* ignore */ }
        };
        if (dr) {
          scanDir(join(dr, '.qqbot-extensions', 'commands'));
          const packsDir = join(dr, 'extension-packs');
          if (existsSync(packsDir)) {
            try {
              for (const ent of readdirSync(packsDir)) {
                scanDir(join(packsDir, ent, 'commands'));
              }
            } catch { /* ignore */ }
          }
        }
      }
      writeJson(res, 200, { ok: true, ns: targetNs, live, commands });
    } catch (e) {
      writeJson(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  });

  // ── 指令面板总览（含可选 specific 绑定详情 & 私聊全局菜单）──
  route(ctx, 'GET', '/api/qqbot-settings/panels/overview', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const ns = NSQ(u);
      const scopeQ = (u.searchParams.get('scope') || 'all').trim();
      const withTargets = u.searchParams.get('withTargets') === '1';
      const withMenu = u.searchParams.get('withMenu') === '1';
      const gc = await groupClientOf(ns);
      if (!gc || !gc.client) return writeJson(res, 200, { ok: false, error: '找不到该账号实例(未配置/缺少凭据)' });
      const scopes = (scopeQ === 'group' || scopeQ === 'c2c') ? [scopeQ] : ['group', 'c2c'];
      const panels = [];
      const warnings = [];
      let okScopes = 0;
      for (const sc of scopes) {
        let cursor = '';
        let scOk = false;
        for (let page = 0; page < 5; page += 1) {
          const r = await gc.client.listPanels(sc, { cursor, limit: 50 });
          const validPage = !!(r && r.ok && r.data && (Array.isArray(r.data.records) || (r.data.records === undefined && r.data.is_end === true)));
          if (!validPage) {
            warnings.push(sc + ': ' + ((r && !r.ok && r.err && r.err.human) || '拉取失败（返回缺少 records 数据）'));
            scOk = false;
            break;
          }
          scOk = true;
          const recs = Array.isArray(r.data.records) ? r.data.records : [];
          for (const rec of recs) panels.push(rec);
          if (r.data.is_end || !r.data.next_cursor) break;
          cursor = String(r.data.next_cursor);
        }
        if (scOk) okScopes += 1;
      }
      if (withTargets) {
        const specs = panels.filter((p) => p && p.target_type === 'specific' && p.panel_id);
        // 限并发 4 避免大量 specific 面板同时拉取撞 30 QPM 429，且显式标记每个面板详情是否成功读取
        for (let i = 0; i < specs.length; i += 4) {
          await Promise.all(specs.slice(i, i + 4).map(async (p) => {
            try {
              const det = await gc.client.getPanel(p.panel_id);
              if (det && det.ok && det.data) {
                p.user_openids = Array.isArray(det.data.user_openids) ? det.data.user_openids : [];
                p.group_openids = Array.isArray(det.data.group_openids) ? det.data.group_openids : [];
                p._targetsOk = true;
              } else {
                p._targetsOk = false;
                p._targetsErr = (det && det.err && det.err.human) || '绑定详情拉取失败';
                warnings.push('面板 ' + p.panel_id + ' 绑定详情拉取失败: ' + p._targetsErr);
              }
            } catch (e) {
              p._targetsOk = false;
              p._targetsErr = String((e && e.message) || e);
              warnings.push('面板 ' + p.panel_id + ' 绑定详情异常: ' + p._targetsErr);
            }
          }));
        }
      }
      let menu = null;
      let menuErr = '';
      if (withMenu) {
        try {
          const mr = await gc.client.getMenu();
          const isPlainObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
          if (mr && mr.ok && isPlainObj(mr.data)) {
            // GroupAdminClient 已拦截空正文与非 JSON 响应；此处只承认两类「已知状态」：
            //   ① 合法空 JSON `{}`（新机器人尚未配置过菜单，Go omitempty）；
            //   ② 带 `menu`（纯对象，items 为数组或省略）和/或 `version`（有限数字）的正常快照。
            // ★ 2026-12-18（PR #154 复审）：数组形态（`[]` / `{ menu: [] }`）、非数字 version、
            //   以及既无 menu 也无 version 却带其它字段的对象，一律视为「无法确认线上状态」并锁定保存，
            //   绝不归一化成空菜单（客户端保存是整份覆盖的 PUT，误判会清掉线上已有菜单）。
            const d = mr.data;
            const keys = Object.keys(d);
            const badTopKeys = keys.some((k) => k !== 'version' && k !== 'menu');
            const badMenuObj = d.menu !== undefined && !isPlainObj(d.menu);
            const badMenuKeys = isPlainObj(d.menu) && Object.keys(d.menu).some((k) => k !== 'items');
            const badItems = isPlainObj(d.menu) && d.menu.items !== undefined && !Array.isArray(d.menu.items);
            const badItemEntries = isPlainObj(d.menu) && Array.isArray(d.menu.items) && d.menu.items.some((it) => !isPlainObj(it));
            const badVersion = d.version !== undefined && (typeof d.version !== 'number' || !Number.isFinite(d.version));
            if (badTopKeys || badMenuObj || badMenuKeys || badItems || badItemEntries || badVersion) {
              menuErr = '拉取私聊菜单返回结构异常，已禁用保存防覆盖';
            } else {
              menu = {
                version: typeof d.version === 'number' ? d.version : 0,
                menu: {
                  items: (isPlainObj(d.menu) && Array.isArray(d.menu.items)) ? d.menu.items : [],
                },
              };
            }
          } else if (mr && mr.ok) {
            menuErr = '拉取私聊菜单返回结构异常，已禁用保存防覆盖';
          } else {
            menuErr = (mr && !mr.ok && mr.err && mr.err.human) || '拉取私聊菜单失败';
          }
        } catch (e) { menuErr = String((e && e.message) || e); }
      }
      if (okScopes === 0 && warnings.length > 0) {
        return writeJson(res, 200, { ok: false, error: warnings.join('；'), panels: [], total: 0, maxPanels: 20, warnings, menu, menuErr });
      }
      writeJson(res, 200, { ok: true, panels, total: panels.length, maxPanels: 20, warnings, menu, menuErr });
    } catch (e) {
      writeJson(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  });

  // ── Dock 单会话设置「🤖 让 AI 帮配指令面板」：与凭据文件解耦（支持环境变量部署），先去引号归一化 settingsNs 再交由运行时精确匹配 ──
  route(ctx, 'POST', '/api/qqbot-settings/panels/let-ai-configure', async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const rawNs = yamlScalar((body && body.ns) || '');
      const resolved = rawNs ? resolveConfiguredBotNs(rawNs) : null;
      if (resolved && resolved.ambiguous) {
        return writeJson(res, 200, { ok: false, error: '实例标识「' + resolved.ns + '」同时命中多个不同账号配置（id 与 settingsNs 冲突），已拒绝执行' });
      }
      const targetNs = resolved ? resolved.ns : '';
      const scope = String((body && body.scope) || 'group') === 'c2c' ? 'c2c' : 'group';
      const peerId = String((body && body.peerId) || '').trim();
      const requirement = String((body && body.requirement) || '').trim();
      const mod = await import('@zaofan/dsh-qqbot/channel-tools');
      if (typeof mod.askAiToConfigurePanels !== 'function') {
        return writeJson(res, 500, { ok: false, error: '线上插件还是旧版本(需重启宿主加载新代码)' });
      }
      const r = await mod.askAiToConfigurePanels(targetNs, scope, peerId, requirement);
      writeJson(res, 200, r);
    } catch (e) {
      writeJson(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  });

  // ── 群内机器人状态体检（GET /v2/groups/{gid}/bot_state，供 Dock 展示角色/权限/收消息/主动推送）──
  route(ctx, 'GET', '/api/qqbot-settings/group/bot-state', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const ns = NSQ(u);
      const gid = (u.searchParams.get('gid') || '').trim();
      const force = u.searchParams.get('force') === '1';
      if (!gid) return writeJson(res, 400, { ok: false, error: '缺少 gid' });
      const gc = await groupClientOf(ns);
      if (!gc || !gc.client || typeof gc.client.getBotState !== 'function') {
        return writeJson(res, 200, { ok: false, error: '找不到该账号实例(未配置/缺少凭据)' });
      }
      const r = await gc.client.getBotState(gid, { force });
      if (r && r.ok) return writeJson(res, 200, { ok: true, state: r.data });
      return writeJson(res, 200, { ok: false, error: (r && r.err && r.err.human) || '查询群内状态失败', code: r && r.err && r.err.code });
    } catch (e) {
      writeJson(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  });

  // ── 扫码绑定注册流程(每个账号走 QQ 官方绑定, 拿平台下发的 appId/appSecret) ──(每个账号走 QQ 官方绑定, 拿平台下发的 appId/appSecret) ──
  // 前端拿 qrUrl 打开授权页(手机 QQ 扫码) → host 轮询 → 完成回填。displayQrCodeToConsole=false。
  const bindSessions = new Map(); // id -> {url, creds, error, stop, at}
  let bindSeq = 0;
  // ★★ 4.4（第二版修正）：**扫码会话必须有过期回收** ——
  //   原来只在"成功/失败/首图超时"三条路上 delete；用户开了扫码页又直接关掉时，
  //   条目（连同 stop 函数、可能的 creds）永久留在 Map 里。
  const BIND_TTL_MS = 10 * 60_000;
  function sweepBindSessions() {
    const now = Date.now();
    for (const [k, v] of bindSessions) {
      if (!v || now - (v.at || 0) <= BIND_TTL_MS) continue;
      try { v.stop && v.stop(); } catch (e) { /* ignore */ }
      bindSessions.delete(k);
    }
  }
  route(ctx, 'POST', '/api/qqbot-settings/bind/start', async (_req, res) => {
    sweepBindSessions();
    const id = 'bind-' + (++bindSeq) + '-' + Date.now().toString(36);
    try {
      const { startQrConnect } = await import('@tencent-connect/qqbot-connector');
      const sess = { url: '', creds: null, error: null, at: Date.now() };
      bindSessions.set(id, sess);
      const stop = startQrConnect({
        onSuccess: (creds) => { sess.creds = Array.isArray(creds) ? creds[0] : creds; },
        onFailure: (err) => { sess.error = String(err?.message ?? err); },
        onQrDisplayed: (url) => { sess.url = url; },
        onQrExpired: () => { /* 前端轮询会拿到新 url */ },
      }, { displayQrCodeToConsole: false, source: 'dsh-qqbot' });
      sess.stop = stop;
      // 等第一个二维码 URL(最多 12s)
      const deadline = Date.now() + 12000;
      while (!sess.url && !sess.error && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 300));
      }
      if (!sess.url) {
        stop();
        bindSessions.delete(id);
        return writeJson(res, 500, { error: sess.error || '获取绑定二维码超时' });
      }
      writeJson(res, 200, { id, url: sess.url });
    } catch (e) {
      writeJson(res, 500, { error: String(e?.message ?? e) });
    }
  });
  route(ctx, 'GET', '/api/qqbot-settings/bind/poll', async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const id = u.searchParams.get('id') || '';
    const sess = bindSessions.get(id);
    if (!sess) return writeJson(res, 404, { error: '绑定会话不存在或已结束' });
    if (sess.creds) { bindSessions.delete(id); return writeJson(res, 200, { status: 'done', appId: sess.creds.appId, appSecret: sess.creds.appSecret }); }
    if (sess.error) { bindSessions.delete(id); return writeJson(res, 200, { status: 'error', error: sess.error }); }
    writeJson(res, 200, { status: 'wait', url: sess.url });
  });
  route(ctx, 'POST', '/api/qqbot-settings/bind/cancel', async (req, res) => {
    const body = await readJsonBody(req);
    const sess = bindSessions.get(String(body?.id ?? ''));
    if (sess) { try { sess.stop?.(); } catch { /* ignore */ } bindSessions.delete(String(body?.id ?? '')); }
    writeJson(res, 200, { ok: true });
  });

  // ── 图库管理 ──
  // 列表: /api/qqbot-settings/stickers?layer=&q=&untagged=1&includeTrash=1
  route(ctx, 'GET', '/api/qqbot-settings/stickers', async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const layer = u.searchParams.get('layer') || undefined;
    const q = u.searchParams.get('q') || undefined;
    const untagged = u.searchParams.get('untagged') === '1';
    const includeTrash = u.searchParams.get('includeTrash') === '1';
    const store = dirOf(u, 'dataDir') ? getStickerStore(dirOf(u, 'dataDir')) : getStickerStore();
    const items = store.queryAll({ layer: layer === 'all' ? undefined : layer, q: q || undefined, untagged, includeTrash });
    writeJson(res, 200, { items, total: items.length });
  });

  // 缩略图: /api/qqbot-settings/sticker-img?id=xxx (id 由 store 内部解析路径, 不外接路径; 流式输出避免并发卡事件循环)
  route(ctx, 'GET', '/api/qqbot-settings/sticker-img', async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const id = u.searchParams.get('id') || '';
    const store = dirOf(u, 'dataDir') ? getStickerStore(dirOf(u, 'dataDir')) : getStickerStore();
    const meta = store.get(id);
    if (!meta) return writeJson(res, 404, { error: 'not found' });
    const p = store.pathOf(id);
    try {
      await access(p, fsConstants.R_OK);
    } catch (e) {
      const code = (e && e.code === 'ENOENT') ? 404 : 403;
      return writeJson(res, code, { error: code === 404 ? 'not found' : 'unreadable' });
    }
    if (res.destroyed || res.writableEnded) return;
    const ext = extname(p).replace('.', '').toLowerCase();
    const rs = createReadStream(p);
    res.on('close', () => { try { rs.destroy(); } catch { /* ignore */ } });
    rs.once('open', () => {
      if (res.destroyed || res.writableEnded) { try { rs.destroy(); } catch { /* ignore */ } return; }
      res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream', 'cache-control': 'private, max-age=3600' });
      rs.pipe(res);
    });
    rs.on('error', (e) => {
      if (!res.headersSent) {
        const code = (e && e.code === 'ENOENT') ? 404 : (e && e.code === 'EACCES' ? 403 : 500);
        writeJson(res, code, { error: 'read failed' });
      } else {
        try { res.destroy(); } catch { /* ignore */ }
      }
    });
  });

  // 批量: {op:'promote'|'trash'|'restore'|'tag', ids:[], tags?:string[], desc?:string}
  route(ctx, 'POST', '/api/qqbot-settings/stickers/batch', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
    const store = typeof body.dataDir === 'string' && body.dataDir ? getStickerStore(body.dataDir) : getStickerStore();
    const op = body.op;
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
    let okN = 0;
    for (const id of ids) {
      if (op === 'promote') { if (store.promote(id)) okN += 1; }
      else if (op === 'trash') { if (store.markTrash(id)) okN += 1; }
      else if (op === 'restore') { if (store.restore(id)) okN += 1; }
      else if (op === 'tag') { if (store.setDescTags(id, Array.isArray(body.tags) ? body.tags : undefined, typeof body.desc === 'string' ? body.desc : undefined)) okN += 1; }
      else return writeJson(res, 400, { error: `unknown op ${op}` });
    }
    try { store.flush(); } catch { /* ignore */ } // 批量改完立即落盘, 防杀进程丢最后一笔
    writeJson(res, 200, { ok: okN, total: ids.length });
  });

  // 导入: {paths?: string[], urls?: string[], files?: [{name,dataBase64}]} → 逐项导入
  route(ctx, 'POST', '/api/qqbot-settings/stickers/import', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
    const store = typeof body.dataDir === 'string' && body.dataDir ? getStickerStore(body.dataDir) : getStickerStore();
    const results = [];
    const paths = Array.isArray(body.paths) ? body.paths : [];
    const urls = Array.isArray(body.urls) ? body.urls : [];
    const files = Array.isArray(body.files) ? body.files : [];
    for (const p of paths) {
      try {
        const r = store.importLocalFile(String(p));
        results.push({ ref: String(p), status: r.status, id: r.id, error: r.error });
      } catch (e) { results.push({ ref: String(p), status: 'error', error: String(e?.message ?? e) }); }
    }
    for (const url of urls) {
      try {
        const r = await store.capture(String(url), { sourceUrl: String(url) }, undefined);
        results.push({ ref: String(url), status: r.status, id: r.id, error: r.error });
      } catch (e) { results.push({ ref: String(url), status: 'error', error: String(e?.message ?? e) }); }
    }
    for (const f of files) {
      const name = String(f?.name ?? 'upload');
      const b64 = typeof f?.dataBase64 === 'string' ? f.dataBase64 : '';
      try {
        if (!b64) throw new Error('no data');
        const buf = Buffer.from(b64, 'base64');
        const tmpDir = join(store.dataDir, '.import');
        mkdirSync(tmpDir, { recursive: true });
        const tmp = join(tmpDir, `${Date.now()}-${name.replace(/[^a-zA-Z0-9._-]/g, '_')}`);
        writeFileSync(tmp, buf);
        const r = store.importLocalFile(tmp);
        try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
        results.push({ ref: name, status: r.status, id: r.id, error: r.error });
      } catch (e) { results.push({ ref: name, status: 'error', error: String(e?.message ?? e) }); }
    }
    try { store.flush(); } catch { /* ignore */ } // 导入完立即落盘
    writeJson(res, 200, { results });
  });

  // ── ⑥QQ 群管理面板(P3, 2026-09-05): 多群管理 host 路由(读/写走 GroupAdminClient; 面板=主人直发免 QQ 审批) ──
  // 数据: {cwd}/.qqbot/{groups.json 群注册表, join-pending.json 待审, group-audit.jsonl 审计日志}
  // 鉴权: 与全路由一致走 route() 同源 loopback fence; 面板主人级鉴权(P4 加强)。
  /**
   * 把【插件自有存储】的值合并进 patch 解析出的实例列表。
   *
   * ⚠️ 2026-09-28 根治同类问题：
   *   自 2026-09-24 起，已有账号的 appId / appSecret / preset / cwd 只写自有存储、不写 patch
   *   （避免多条目 insert 时块边界写歪 YAML）。但桥里有若干地方**只读 patch** 取账号配置，
   *   于是用户存进自有存储的值读不到 —— 表现为：
   *     · 账号页填了「工作目录」保存后回显为空
   *     · 改「Agent 预设(人格)」后界面仍显示旧人格（看起来"没改成"）
   *     · nsBot() 拿到旧的 appSecret/cwd → 用错凭据连不上（掉线）/ 群管理图库走错路径
   *
   * ⚠️⚠️ 优先级必须【自有存储优先】：自有存储 = 用户在设置页保存的最新值；
   *   patch = 历史遗留的旧值。这与 /read 接口的做法一致：
   *     const value = Object.assign({}, base.value || {}, own)   // own 覆盖 base
   *   （人家第一版写成"patch 优先"，方向搞反，导致界面始终显示旧人格 —— 已修正。）
   */
  function mergeOwnIntoCfg(cfg, nsLike) {
    let own = {};
    try { own = readOwnSettings(String(nsLike)) || {}; } catch { own = {}; }
    // ── 2026-10-25 修「保存一次密钥就变」的另一半 ──────────────────────
    //   patch 里的 appSecret 是**历史旧值**（2026-09-24 起已不再写 patch）。
    //   原来自有存储缺 appSecret 时就一直回退到 patch ⇒ patch 一旦被写脏，
    //   用户怎么保存都会被它顶回去。改成：**只在自有存储没有时继承一次并落盘**，
    //   之后永远以自有存储为准。
    try {
      if ((!own || !own.appSecret) && cfg && cfg.appSecret) {
        const seeded = Object.assign({}, own, { appSecret: String(cfg.appSecret) });
        writeOwnSettings(String(nsLike), seeded);
        own = seeded;
      }
    } catch { /* 继承失败不影响本次读取 */ }
    const pick = (k) => {
      const o = own[k];
      if (o !== undefined && o !== '') return o;      // ← 自有存储优先（用户最新保存的）
      const c = cfg ? cfg[k] : undefined;
      return c !== undefined && c !== '' ? c : (cfg ? cfg[k] : undefined);
    };
    return {
      ...cfg,
      transport: pick('transport'),
      platform: pick('platform'),
      officialSatoriId: pick('officialSatoriId'),
      officialLabel: own.officialLabel !== undefined ? own.officialLabel : (cfg ? cfg.officialLabel : undefined),
      appId: pick('appId'),
      appSecret: pick('appSecret'),
      preset: pick('preset'),
      cwd: pick('cwd'),
      dataRoot: pick('dataRoot'),
      // ⚠️ 2026-09-30 补：localModel 也是"面板保存写自有存储"的字段之一。
      //   漏了它 → /local-model/status 与 localModelDirOf 读的是 patch 默认值 →
      //   一开面板就把 lexicalFallback 同步成 false（"评分又没了"）。
      localModel: (() => {
        const o = own.localModel;
        if (o && typeof o === 'object') return o;
        const c = cfg ? cfg.localModel : undefined;
        return c && typeof c === 'object' ? c : (o !== undefined ? o : c);
      })(),
    };
  }

  function nsBot(ns) {
    const { bots } = parsePatch();
    const id = ns && ns !== 'im-qqbot' ? String(ns) : 'im-qqbot';
    const b = bots.find((x) => x.id === id);
    if (!b) return null;
    // ⚠️ 2026-09-28 修（同类问题根治）：自 2026-09-24 起，已有账号的 appId/appSecret/preset/cwd
    //   只写【插件自有存储】，不再写 profile patch（避免多条目 insert 时块边界写歪 YAML）。
    //   但这里原先只读 patch → 用户存进自有存储的 cwd/appSecret 读不到 →
    //   数据目录算成空 / 用错凭据连不上（掉线）→ 群管理、图库、无上下文、Excel 导出全部走错路径。
    //   现在统一走 mergeOwnIntoCfg（**自有存储优先**，与 /read 接口一致；patch 是历史旧值）。
    const m = mergeOwnIntoCfg(b.cfg || {}, b.cfg?.settingsNs || id);
    const transport = m.transport === 'official-im' ? 'official-im' : 'qq';
    const officialSatoriId = String(m.officialSatoriId || '').trim();
    const isOfficialIm = transport === 'official-im' && !!officialSatoriId;
    const appId = m.appId || (isOfficialIm && officialSatoriId.includes(':') ? officialSatoriId.slice(officialSatoriId.indexOf(':') + 1) : '');
    const appSecret = m.appSecret || '';
    const platform = m.platform || (isOfficialIm && officialSatoriId.includes(':') ? officialSatoriId.split(':')[0] : 'qq');
    // 数据根: dataRoot(新) > 官方 IM `{cwd}/dshqqbot-im/<platform>-<selfId>` / QQ `{cwd}/dshqqbot` (与 dist 侧保持单一事实口径);
    // nsBot 的 cwd 字段按数据根返回(全为数据目录用途) —— 未配 dataRoot 的实例不再落到工作目录。
    const cwdCfg = m.cwd || '';
    const cwd = m.dataRoot
      || (isOfficialIm ? defaultOfficialDataRootOf(cwdCfg, platform, appId) : (cwdCfg ? join(cwdCfg, 'dshqqbot') : ''));
    if (!isOfficialIm && (!appId || !appSecret)) return null;
    // ⚠️ 2026-09-30 修（同类问题继续根治）：
    //   下游有大量 `bot.cfg.dataRoot` / `bot.cfg.localModel` 写法（export.xlsx、value-samples、
    //   图库、群管理、localModelDirOf …），但 nsBot 原先**只返回 {id,appId,appSecret,cwd,ns}**，
    //   根本没有 cfg 字段 → 那些地方拿到的永远是 undefined → 数据根算空 / 找不到模型目录。
    //   这里把"合并自有存储后的 cfg"一并带出（并补上推导出的 dataRoot），让下游写法自然成立。
    //   注意：cwd 字段仍是【数据根】（历史语义），cfg.cwd 才是工作目录，别混用。
    const cfgMerged = { ...m, transport, platform, officialSatoriId, dataRoot: m.dataRoot || cwd };
    return { id, appId, appSecret, cwd, ns: id, transport, platform, officialSatoriId, officialLabel: m.officialLabel || '', cfg: cfgMerged };
  }
  /** 按 (id, appId, appSecret) 缓存 GroupAdminClient，复用 TokenCache 与 5 分钟 bot_state 缓存 */
  const GROUP_CLIENT_CACHE = new Map();
  async function groupClientOf(ns) {
    const bot = nsBot(ns);
    if (!bot || bot.transport === 'official-im' || !bot.appSecret) return null;
    const ck = `${bot.id}\u0000${bot.appId}\u0000${bot.appSecret}`;
    let client = GROUP_CLIENT_CACHE.get(ck);
    if (!client) {
      const mod = await import('./dist/api/group-admin.js');
      client = mod.createGroupAdmin({ appId: bot.appId, appSecret: bot.appSecret });
      if (GROUP_CLIENT_CACHE.size >= 16) {
        const first = GROUP_CLIENT_CACHE.keys().next().value;
        if (first !== undefined) GROUP_CLIENT_CACHE.delete(first);
      }
      GROUP_CLIENT_CACHE.set(ck, client);
    }
    return { bot, client };
  }
  /** 已判定「群不存在」的 gid → 判定时刻（死群退避用，24h TTL；内存即可，重启重探一次） */
  const DEAD_GROUP_CACHE = new Map();
  /**
   * 审计日志滚动上限（2026-09-14 补）：原来是纯 append，没有上限 ——
   *   面板群列表接口每刷一次就要为**每个已死的群**写一条 group.dead（实测 9 天 4.2 万行 / 7.5MB）。
   *   这里加**大小上限**：超过 2MB 就只保留最近 2000 行，任何一类事件刷屏都挡得住。
   */
  const AUDIT_MAX_BYTES = 2 * 1024 * 1024;
  const AUDIT_KEEP_LINES = 2000;
  function audit(cwd, entry) {
    try {
      mkdirSync(join(cwd, '.qqbot'), { recursive: true });
      const af = join(cwd, '.qqbot', 'group-audit.jsonl');
      writeFileSync(af, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', { flag: 'a' });
      try {
        if (statSync(af).size > AUDIT_MAX_BYTES) {
          const lines = readFileSync(af, 'utf8').split('\n').filter(Boolean);
          writeFileSync(af, lines.slice(-AUDIT_KEEP_LINES).join('\n') + '\n', 'utf8');
        }
      } catch { /* 压缩失败不影响主链 */ }
    } catch { /* ignore */ }
  }
  function readGroupsJson(cwd) {
    try { return JSON.parse(readFileSync(join(cwd, '.qqbot', 'groups.json'), 'utf8') || '{}'); } catch { return {}; }
  }
  function writeGroupsJson(cwd, g) {
    try {
      const dir = join(cwd, '.qqbot');
      mkdirSync(dir, { recursive: true });
      const dest = join(dir, 'groups.json');
      const tmp = `${dest}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      writeFileSync(tmp, JSON.stringify(g, null, 1), 'utf8');
      renameSync(tmp, dest);
    } catch { /* ignore */ }
  }
  // 🗂 目标分组(2026-09-12 从浏览器 localStorage 搬到 host): 主人与 AI **共用同一份分组** ——
  //    dock「📇 群组管理 → 🗂 分组」编辑它, agent 侧 broadcast_send 直接按分组名群发。
  //    结构: [{ id, name, members: ['group:openid' | 'c2c:openid', ...] }] → {cwd}/.qqbot/target-groups.json
  function readTargetGroupsJson(cwd) {
    try {
      const o = JSON.parse(readFileSync(join(cwd, '.qqbot', 'target-groups.json'), 'utf8') || '{}');
      return Array.isArray(o && o.groups) ? o.groups : [];
    } catch { return []; }
  }
  function writeTargetGroupsJson(cwd, groups) {
    try { mkdirSync(join(cwd, '.qqbot'), { recursive: true }); writeFileSync(join(cwd, '.qqbot', 'target-groups.json'), JSON.stringify({ groups }, null, 1), 'utf8'); } catch { /* ignore */ }
  }
  function readPendingJson(cwd) {
    try { return JSON.parse(readFileSync(join(cwd, '.qqbot', 'join-pending.json'), 'utf8') || '{}'); } catch { return {}; }
  }
  // ── botplay 事件独立文件存储(2026-09-10 M4.3): {dataRoot}/botplay-events.json
  //    (主人定: 事件配置放工作目录根, 和「表情包」等平级; 曾放 .qqbot 子目录, 读时兼容迁移)
  function readBotplayEventsFile(cwd) {
    try {
      const root = join(cwd, 'botplay-events.json');
      if (existsSync(root)) return JSON.parse(readFileSync(root, 'utf8') || '{}');
      const legacy = join(cwd, '.qqbot', 'botplay-events.json');
      if (existsSync(legacy)) { try { renameSync(legacy, root); } catch { /* 迁移失败继续读旧 */ } return JSON.parse(readFileSync(existsSync(root) ? root : legacy, 'utf8') || '{}'); }   // Batch 2.5：rename 成功后 legacy 已不存在，必须读 root
      return {};
    } catch { return {}; }
  }
  function writeBotplayEventsFile(cwd, events) {
    try {
      const f = join(cwd, 'botplay-events.json');
      const tmp = f + '.tmp-' + Date.now();
      writeFileSync(tmp, JSON.stringify({ version: 1, events: Array.isArray(events) ? events : [] }, null, 2), 'utf8');
      renameSync(tmp, f);
      return true;
    } catch { return false; }
  }
  // 从 settings 现值取 botplayEvents(迁移/兜底用)
  function botplayEventsFromSettings(ns) {
    try { const v = viewOf(ctx.settings, ns); const ev = v && v.value && v.value.botplayEvents; return Array.isArray(ev) ? ev : []; } catch { return []; }
  }
  const NSQ = (u) => (u.searchParams.get('ns') || '').trim() || undefined;
  const GQ = (u) => (u.searchParams.get('gid') || '').trim();

  // ── Web 会话 → QQ 目标反查(悬浮球自动选目标用) ──
  // dsh-qqbot 的 sessionId = sha256(`qqbot:{appId}:{scope}:{peerId}`) 前 32 hex 排成 UUID。
  // 输入 web 当前会话 sessionId, 遍历所有实例的注册表群 + 台账私聊, 命中即返回归属。
  function deriveSessionIdOf(appId, scope, peerId) {
    const hash = createHash('sha256').update(`qqbot:${appId}:${scope}:${peerId}`).digest('hex');
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
  }
  function chatLedgerNames(dataDir) {
    const out = new Map(); // key=scope:id -> {name, ts, nameTs}
    // ★ 4.5③：走共享缓存（原实现每次整文件读 + 逐行 parse）
    // 分别维护最大 ts 与最近非空 name，避免无 name 的生命周期行（退群/拒收/删好友等）覆盖已有昵称
    for (const o of knownChatsLinesOf(dataDir)) {
      const key = o.scope + ':' + o.id;
      const ts = typeof o.ts === 'number' ? o.ts : 0;
      const nm = typeof o.name === 'string' && o.name.trim() ? o.name.trim() : '';
      const cur = out.get(key);
      if (!cur) {
        out.set(key, { name: nm, ts, nameTs: nm ? ts : -1 });
      } else {
        if (ts > cur.ts) cur.ts = ts;
        if (nm && ts >= cur.nameTs) {
          cur.name = nm;
          cur.nameTs = ts;
        }
      }
    }
    return out;
  }
  route(ctx, 'GET', '/api/qqbot-settings/session-lookup', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const sessionId = (u.searchParams.get('sessionId') || '').trim();
      if (!sessionId) return writeJson(res, 400, { error: 'sessionId 必填' });
      // 先查 15s 缓存再做 parsePatch / nsBot，避免每次命中缓存还反复深拷贝整个 patch
      const cache = (globalThis.__qqsLookupCache = globalThis.__qqsLookupCache || new Map());
      const cached = cache.get(sessionId);
      if (cached && Date.now() - cached.at < 15000) return writeJson(res, 200, cached.data);

      const { bots } = parsePatch();
      const botByNs = new Map();
      for (const bot of bots) {
        const merged = nsBot(bot.id);
        if (bot.disabled || !merged) continue;
        botByNs.set(bot.id, merged);
      }
      const hits = [];
      const seen = new Set();
      // 按实例台账补昵称(dataRoot/表情包/known-chats.jsonl)
      const nameOf = (ns, scope, peerId) => {
        const bot = botByNs.get(ns);
        if (!bot) return '';
        const nc = (globalThis.__qqsLedgerNameCache = globalThis.__qqsLedgerNameCache || new Map());
        const ck = ns + '|' + scope + '|' + peerId;
        const hitN = nc.get(ck);
        if (hitN && Date.now() - hitN.at < 30000) return hitN.name;
        const putName = (name) => {
          nc.set(ck, { at: Date.now(), name });
          if (nc.size > 500) {
            const oldest = nc.keys().next().value;
            if (oldest !== undefined) nc.delete(oldest);
          }
          return name;
        };
        try {
          const cwd = bot.cwd;   // nsBot.cwd = 数据根（不是工作目录）
          if (scope === 'group') {
            try {
              const reg = readGroupsJson(cwd);
              const g = reg && reg[peerId];
              const gn = g && (g.name || g.groupName);
              if (gn && String(gn).trim()) return putName(String(gn).trim());
            } catch { /* 没有注册表 → 走台账兜底 */ }
          }
          const ld = chatLedgerNames(join(cwd, '表情包')).get(scope + ':' + peerId);
          return putName((ld && ld.name) || '');
        } catch { return '' }
      };
      const pushHit = (ns, scope, peerId, name, via) => {
        const key = ns + ':' + scope + ':' + peerId;
        if (seen.has(key)) return;
        seen.add(key);
        hits.push({ ns, scope, peerId, name, via });
      };

      // ① 快路 A：反查持久偏好（{dataRoot}/.qqbot/model-prefs.json 的 sessionKey → 最新 sessionId）
      //   覆盖"宿主刚启动、会话记录还没恢复"以及"fork/新建后 sessionId 是 randomUUID、derive 推不出"。
      //   ⚠️ 2026-10-28：必须走 botByNs（合并自有存储 + 补 dshqqbot 数据根），
      //      原来遍历 parsePatch 的裸 bots 且要求 bot.cfg.cwd —— patch 无 cwd 时整条快路被 continue 掉。
      for (const bot of botByNs.values()) {
        const cwd = bot.cwd;
        const ns = bot.id;
        try {
          const raw = readFileSync(join(cwd, '.qqbot', 'model-prefs.json'), 'utf8');
          const prefs = JSON.parse(raw);
          const ids = prefs && prefs.sessionIds;
          if (!ids || typeof ids !== 'object') continue;
          for (const [sk0, sid] of Object.entries(ids)) {
            if (!sid || String(sid) !== sessionId) continue;
            // 兼容 "sessionKey@sessionId" 形态（overrides 的键是那个形状，sessionIds 一般不带）
            const sk = String(sk0).split('@')[0];
            // ★★ 2026-11-05（issue #39 问题 2 前半：群会话 hits 恒为空）：
            //   sessionKey 的不定形态是 `qqbot:<appId>:group:<group_openid>`，
            //   原来按**第一个**冒号切 ⇒ scope 变成 'qqbot' ⇒ 被下面那行过滤掉，
            //   结果群会话永远查不到（私聊能中是因为它的 key 恰好以 c2c 开头）。
            //   改成按**最后一个** `group:` / `c2c:` 定位。
            const m = /(?:^|:)(group|c2c):(.+)$/.exec(sk);
            if (!m) continue;
            const scope = m[1];
            const peerId = m[2];
            if (!peerId) continue;
            pushHit(ns, scope, peerId, nameOf(ns, scope, peerId), 'prefs');
          }
        } catch { /* 没有偏好文件 / JSON 坏了：跳过 */ }
      }
      // ② 快路 B：确定性推导（会话记录未建立/被回收时，从群注册表 + 台账推导）
      if (hits.length === 0) {
        for (const bot of botByNs.values()) {
          const appId = bot.appId;
          const cwd = bot.cwd;
          const ns = bot.id;
          const ledger = chatLedgerNames(join(cwd, '表情包'));
          const groups = readGroupsJson(cwd);
          const gids = new Set([...Object.keys(groups), ...[...ledger.keys()].filter((k) => k.startsWith('group:')).map((k) => k.slice(6))]);
          for (const gid of gids) {
            if (!gid) continue;
            if (deriveSessionIdOf(appId, 'group', gid) !== sessionId) continue;
            const regMeta = groups[gid];
            const ld = ledger.get('group:' + gid);
            pushHit(ns, 'group', gid, (regMeta && regMeta.name) || (ld && ld.name) || '', 'derive');
          }
          for (const [key2, ld] of ledger) {
            if (!key2.startsWith('c2c:')) continue;
            const openid = key2.slice(4);
            if (!openid || deriveSessionIdOf(appId, 'c2c', openid) !== sessionId) continue;
            pushHit(ns, 'c2c', openid, ld.name || '', 'derive');
          }
        }
      }
      // ③ 慢路（只在快路全落空时才走）：真实会话记录，权威但需要动态 import
      if (hits.length === 0) {
        try {
          const sessReg = await import('./dist/features/session-registry.js');
          for (const r of sessReg.findSessionBySessionIdWeb(sessionId)) {
            pushHit(r.ns, r.scope, r.peerId, nameOf(r.ns, r.scope, r.peerId), 'session');
          }
        } catch { /* 模块不可用：按未命中处理 */ }
      }
      const data = { ok: true, sessionId, hits };
      cache.set(sessionId, { at: Date.now(), data });
      if (cache.size > 300) { let n = 0; for (const k of cache.keys()) { cache.delete(k); if (++n >= 150) break } }
      writeJson(res, 200, data);
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });

  // 群列表(注册表 + pending 出现过的群 + 台账群; 逐个调官方 info 校验有效性+补群名, 11255=群已注销/不存在则标记失效并过滤)
  route(ctx, 'GET', '/api/qqbot-settings/group/accounts', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const bot = nsBot(NSQ(u));
      if (!bot) return writeJson(res, 400, { error: '找不到该账号实例(请先在账号页配置 appId/appSecret)' });
      const reg = readGroupsJson(bot.cwd);
      const pend = readPendingJson(bot.cwd);
      const map = new Map();
      for (const [gid, meta] of Object.entries(reg)) {
        if (!gid) continue;
        map.set(gid, { gid, name: (meta && meta.name) || '', from: 'registry', lastAt: (meta && meta.lastAt) || 0 });
      }
      for (const gid of Object.keys(pend)) {
        if (!gid) continue;
        if (map.has(gid)) { const m = map.get(gid); m.from = 'registry+pending'; }
        else map.set(gid, { gid, name: '', from: 'pending', lastAt: 0 });
      }
      try {
        const store = getStickerStore(bot.cwd ? join(bot.cwd, '表情包') : undefined);
        // ★ 4.5③：走共享缓存
        for (const o of knownChatsLinesOf(store.dataDir)) {
          if (o.scope !== 'group') continue;
          if (map.has(o.id)) { if (!map.get(o.id).name && o.name) map.get(o.id).name = o.name; }
          else map.set(o.id, { gid: o.id, name: o.name || '', from: 'ledger', lastAt: typeof o.ts === 'number' ? o.ts : 0 });
        }
      } catch { /* 无台账 */ }
      // 逐个校验有效性 + 用官方群名补全显示名(注册表里的群也顺手回写官方名)
      const gc = await groupClientOf(NSQ(u));
      const out = [];
      if (gc) {
        // ★ 2026-12-08（CodeRabbit Major · 第二轮）：**只有"明确群不存在"才允许判死**。
        //   原来 `else` 分支把 `!info.ok` 一律当"群已注销"：但 `src/api/group-admin.ts` 的
        //   `call()` 对 HTTP 503 / 频控 / 接口异常也是返回 `{ ok:false, err:{code:'503'} }`（**不进 catch**）
        //   ⇒ 它们的码也被算进 checkedCount，注册表只有群 A 时会被空对象覆盖，A 还进了 24h 死群缓存。
        //   现在：只有这些码才算"确认没了"（其余一律保守保留，不进死群缓存）。
        //   11255 = 群不存在或已注销（见 api/group-admin.ts getGroupInfo 注释）。
        const GROUP_GONE_CODES = new Set(['11255']);
        const deadKey = (gid) => `${bot.id || 'default'}:${gid}`;
        // ★ M14：死群缓存按 `${bot.id}:${gid}` 隔离；若群已被重新加回（reg 中 lastAt > deadAt），立即放行重探而不误删
        const aliveList = [...map.values()]
          .sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0))
          .filter((g) => {
            const deadAt = DEAD_GROUP_CACHE.get(deadKey(g.gid));
            if (!deadAt || Date.now() - deadAt >= 24 * 3600_000) return true;
            const regLast = reg[g.gid] && typeof reg[g.gid].lastAt === 'number' ? reg[g.gid].lastAt : 0;
            if (regLast > deadAt) {
              DEAD_GROUP_CACHE.delete(deadKey(g.gid));
              return true;
            }
            return false;
          });
        const CONC = 5;
        const keep = new Array(aliveList.length).fill(false);
        const regEntry = new Array(aliveList.length).fill(null);
        const confirmedGone = new Set();
        let checkedCount = 0;
        for (let i = 0; i < aliveList.length; i += CONC) {
          await Promise.all(aliveList.slice(i, i + CONC).map(async (g, k) => {
            const idx = i + k;
            const keepEntry = () => {
              keep[idx] = true;
              // ★ 2026-12-08（CodeRabbit Minor）：**瞬时失败（503/网络）只用于本次响应，不进回写表**。
              //   原来这里也写 regEntry ⇒ 它会被当成"本轮结论"参与合并；
              //   两个请求并发时（一个先收到 A=11255 并把 A 删了，另一个后来只收到 A=503）
              //   后者的旧快照就会把 A **复活**。
              //   现在回写以磁盘最新快照为底，这类项：磁盘还在就自然保留，被别的请求删了就不复活。
            };
            try {
              const info = await gc.client.getGroupInfo(g.gid);
              if (info.ok && info.data) {
                const official = info.data.group_name || '';
                if (official) g.name = official;
                keep[idx] = true;
                checkedCount += 1;
                regEntry[idx] = { name: official || (reg[g.gid] && reg[g.gid].name) || '', lastAt: (reg[g.gid] && reg[g.gid].lastAt) || Date.now() };
              } else {
                const code = String((info.err && info.err.code) || '');
                if (GROUP_GONE_CODES.has(code)) {
                  DEAD_GROUP_CACHE.set(deadKey(g.gid), Date.now());
                  confirmedGone.add(g.gid);
                  checkedCount += 1;
                  audit(bot.cwd, { ev: 'group.dead', ns: bot.id, gid: g.gid, code: info.err && info.err.code, human: info.err && info.err.human });
                } else {
                  audit(bot.cwd, { ev: 'group.check-error', ns: bot.id, gid: g.gid, code, human: info.err && info.err.human });
                  keepEntry();
                }
              }
            } catch (e2) {
              audit(bot.cwd, { ev: 'group.check-error', ns: bot.id, gid: g.gid, error: String((e2 && e2.message) || e2) });
              keepEntry();
            }
          }));
        }
        // ★ 2026-12-08（CodeRabbit Minor）：这里只装**本轮明确校验成功**的群（keepEntry 现在不写 regEntry）
        const verifiedAliveReg = {};
        for (let i = 0; i < aliveList.length; i++) {
          if (keep[i]) out.push(aliveList[i]);
          if (regEntry[i]) verifiedAliveReg[aliveList[i].gid] = regEntry[i];
        }
        out.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
        // ★ M14：仅在拿到明确结论（checkedCount > 0）时回写，绝不在瞬断读空（map.size === 0）时写空表；
        //   且写前重读磁盘，保留本轮网络等待期间新注册进来的群，只剔除本轮确认为 11255 的死群。
        // ★ 2026-12-08（CodeRabbit Minor）：改成「最新磁盘快照为底 + 只用明确成功项覆盖」——
        //   两段判断合成一段，且瞬时失败项不再从旧快照复活已确认删除的群。
        if (checkedCount > 0) {
          const latestReg = readGroupsJson(bot.cwd);
          const mergedReg = {};
          // 1) 以最新磁盘快照为底，剔除本轮确认的死群 + **仍在本 bot 死群缓存里的群**。
          //    ★ 2026-12-08：后者是"前次写盘失败 / 并发写回"残留在 groups.json 里的死群 ——
          //    它会被死群退避跳过（本轮根本不校验），只剔 confirmedGone 的话要等缓存过期才清。
          for (const [gid, entry] of Object.entries(latestReg)) {
            if (!gid || confirmedGone.has(gid)) continue;
            const deadAt = DEAD_GROUP_CACHE.get(deadKey(gid));
            // ★ 2026-12-08（CodeRabbit Minor）：和请求开头的 `regLast > deadAt` 放行规则对齐 ——
            //   等待期间 /group/bind 重写过 lastAt 的群，即使还在死群缓存窗口里也要保留，
            //   否则会把刚绑定成功的登记删掉（用户只能重新绑）。
            const latestAt = Number(entry && entry.lastAt) || 0;
            if (deadAt && Date.now() - deadAt < 24 * 3600_000 && latestAt <= deadAt) continue;
            mergedReg[gid] = entry;
          }
          // 2) 只用本轮「明确校验成功」的群覆盖
          //    瞬时失败（503 等）：磁盘还在 → 第 1 步已保留；已被别的请求删掉 → 这里也不会复活
          // ★★ 2026-12-08（CodeRabbit 两条）：
          //   ① 请求开始时就在旧表、提交时最新磁盘表已没有 ⇒ 期间被别的请求确认删除了，**不复活**；
          //   ② 磁盘上已有更新的记录（比如等待期间 /group/bind 重写了 lastAt）⇒ 取更大的 lastAt，
          //      否则用旧值覆盖会让下一轮 `lastAt > deadAt` 判断失败，刚重新登记的群会被死群缓存继续挡 24h。
          for (const [gid, entry] of Object.entries(verifiedAliveReg)) {
            const existedAtStart = Object.prototype.hasOwnProperty.call(reg, gid);
            const latestEntry = latestReg[gid];
            if (existedAtStart && !latestEntry) continue;
            if (latestEntry && typeof latestEntry === 'object') {
              const latestAt = Number(latestEntry.lastAt) || 0;
              const entryAt = Number(entry && entry.lastAt) || 0;
              mergedReg[gid] = { ...latestEntry, ...entry, lastAt: Math.max(latestAt, entryAt) };
            } else {
              mergedReg[gid] = entry;
            }
          }
          writeGroupsJson(bot.cwd, mergedReg);
        }
      } else {
        out.push(...map.values());
      }
      writeJson(res, 200, { groups: out });
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });

  // 待审入群申请(官方列表 + 本地 pending 已处理标记)
  route(ctx, 'GET', '/api/qqbot-settings/group/join_requests', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const gid = GQ(u);
      if (!gid) return writeJson(res, 400, { error: 'gid 必填' });
      const gc = await groupClientOf(NSQ(u));
      if (!gc) return writeJson(res, 400, { error: '找不到该账号实例(请先在账号页配置 appId/appSecret)' });
      const r = await gc.client.listJoinRequests(gid);
      if (!r.ok) return writeJson(res, 200, { ok: false, err: r.err });
      const pend = readPendingJson(gc.bot.cwd);
      const local = (pend[gid] || []).map((x) => ({ member_openid: x.member_openid, join_request_id: x.join_request_id, notified: !!x.notified, seen_at: x.seen_at }));
      // 验证信息人话化: verify_info 的 method 是英文枚举(admin_review_qa), 复用 dist 的 verifyHuman 翻译
      const gaMod = await import('./dist/api/group-admin.js');
      const vh = (gaMod && typeof gaMod.verifyHuman === 'function') ? gaMod.verifyHuman : (vi) => (vi && (vi.verify_message || vi.method)) || '-';
      const list = (r.data.list || []).map((j) => ({ ...j, verify_human: vh(j.verify_info) }));
      writeJson(res, 200, { ok: true, list, local });
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });

  // ── 本地小模型(2026-09-13 主人定): 状态检测 + 一键下载 ──
  // 模型: bge-small-zh-v1.5 (ONNX q8 ≈ 23MB, 中文专训); 放用户级 {DSH_HOME|~/.dsh}/models/bge-small-zh
  // (跨工作区共享一份), 可用 localModel.modelDir 覆盖。下载走 node:https + 镜像兜底。
  const LOCAL_MODEL_FILES = ['onnx/model_quantized.onnx', 'tokenizer.json', 'tokenizer_config.json', 'config.json'];
  const LOCAL_MODEL_BASES = [
    'https://hf-mirror.com/Xenova/bge-small-zh-v1.5/resolve/main',
    'https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/main',
  ];
  function localModelDirOf(bot) {
    const cfgDir = String((bot && bot.cfg && bot.cfg.localModel && bot.cfg.localModel.modelDir) || '').trim();
    if (cfgDir) return cfgDir;
    const dshHome = (process.env.DSH_HOME && process.env.DSH_HOME.trim()) || join(homedir(), '.dsh');
    return join(dshHome, 'models', 'bge-small-zh');
  }
  /** 下载单文件(跟随重定向); 失败抛错 */
  async function downloadFile(url, dest, hops = 0) {
    const { default: https } = await import('node:https');
    return await new Promise((resolve, reject) => {
      const req = https.get(url, { headers: { 'user-agent': 'dsh-qqbot', accept: '*/*' } }, (resp) => {
        const code = resp.statusCode || 0;
        if (code >= 300 && code < 400 && resp.headers.location && hops < 6) {
          resp.resume();
          const next = new URL(resp.headers.location, url).toString();
          return downloadFile(next, dest, hops + 1).then(resolve, reject);
        }
        if (code !== 200) {
          resp.resume();
          return reject(new Error(`HTTP ${code}`));
        }
        const tmp = dest + '.part';
        const ws = createWriteStream(tmp);
        resp.pipe(ws);
        ws.on('finish', () => ws.close(() => {
          try { renameSync(tmp, dest); } catch (e) { return reject(e); }
          resolve(dest);
        }));
        ws.on('error', reject);
      });
      req.on('error', reject);
      req.setTimeout(180000, () => req.destroy(new Error('下载超时(180s)')));
    });
  }
  // ── 本地小模型：强制重置加载状态（面板「🔄 重新检测」调用）──
  // 背景：local-embed 曾有"一次失败永久关闭"的缺陷，用户点重新检测时希望能立刻再试一次。
  // ⚠️ 桥与插件在同进程：动态 import 同一份 dist 模块，拿到的就是插件正在用的那个实例表。
  route(ctx, 'POST', '/api/qqbot-settings/local-model/reset', async (req, res) => {
    try {
      const mod = await import('./dist/features/local-embed.js');
      let n = 0;
      try { n = typeof mod.resetAllEmbedders === 'function' ? mod.resetAllEmbedders() : 0; } catch (e) { n = -1; }
      return writeJson(res, 200, { ok: true, reset: n });
    } catch (e) {
      return writeJson(res, 500, { error: String((e && e.message) || e) });
    }
  });

  route(ctx, 'GET', '/api/qqbot-settings/local-model/status', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const bot = nsBot(NSQ(u));
      const dir = localModelDirOf(bot);
      const missing = LOCAL_MODEL_FILES.filter((rel) => !existsSync(join(dir, rel)));
      let bytes = 0;
      for (const rel of LOCAL_MODEL_FILES) { try { bytes += statSync(join(dir, rel)).size; } catch { /* 缺文件不计数 */ } }
      // ⚠️ 2026-09-30 修(主人反馈"评分又没了"): 原来取 bot.cfg.localModel —— 那是**安装 patch 里的默认值**,
      //   而面板保存写的是插件自有 settings; 两边不一致 → 每次打开面板就把 lexicalFallback 同步成 false
      //   (并 resetAllEmbedders) → 评分立刻全部变成"无分"。改为与读取路由同源: 自有 settings 优先, patch 兜底。
      let cfg = (bot && bot.cfg && bot.cfg.localModel) || {};
      try {
        const own = readOwnSettings(NSQ(u));
        if (own && own.localModel && typeof own.localModel === 'object') cfg = own.localModel;
      } catch { /* 自有 settings 读不到就用 patch 默认值兜底 */ }
      // 程序兜底(2026-09-30): 把开关同步进嵌入器模块 —— 变更时顺带重置, 下一次用到的就是新模式(无需重启)
      // ⚠️ 2026-09-31 同时取【嵌入器真实状态】：模型加载失败时评分会静默变成 undefined，
      //   面板只显示"无分"，失败原因只在 dsh 终端的 logger.warn 里 → 用户无从知晓。
      //   这里把 status().reason 一并返回，面板可明确提示"模型加载失败：<原因>"。
      let embStatus;
      try {
        const le = await import('./dist/features/local-embed.js');
        const want = cfg.lexicalFallback === true;
        if (le.isLexicalFallback() !== want) { le.setLexicalFallback(want); le.resetAllEmbedders(); }
        const e = le.createLocalEmbedder({ modelDir: dir });
        if (e && typeof e.status === 'function') embStatus = e.status();
      } catch { /* 嵌入器模块不可用不影响状态接口 */ }
      writeJson(res, 200, {
        ok: true,
        enabled: cfg.enabled !== false,
        modelDir: dir,
        available: missing.length === 0,
        missing,
        bytes,
        // ⚠️ 2026-09-13 修(主人反馈"选了低分不唤醒, 过一会又跳回去"): 原来这里漏返回 valueGate,
        //    面板读回 undefined → 一律按默认 'log' 渲染 → 看着像"保存没生效"(其实配置里已是 block)。
        valueGate: cfg.valueGate === 'off' || cfg.valueGate === 'block' ? cfg.valueGate : 'log',
        valueMinScore: typeof cfg.valueMinScore === 'number' ? cfg.valueMinScore : 0.5,
        // ⚠️ 同 valueGate: **必须返回**, 否则面板勾了保存又跳回未勾选
        lexicalFallback: cfg.lexicalFallback === true,
        embStatus,
        // 附件唤醒开关（2026-09-15）：跟 valueGate 一样**必须返回** ——
        //   否则面板读回 undefined → 勾选框永远按默认渲染，看着像"保存没生效"。
        attachmentPassthrough:
          cfg.attachmentPassthrough && typeof cfg.attachmentPassthrough === 'object'
            ? cfg.attachmentPassthrough
            : undefined,
      });
    } catch (e) { writeJson(res, 500, { ok: false, error: String((e && e.message) || e) }); }
  });
  route(ctx, 'POST', '/api/qqbot-settings/local-model/download', async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const bot = nsBot(String((body && body.ns) || ''));
      const dir = localModelDirOf(bot);
      mkdirSync(join(dir, 'onnx'), { recursive: true });
      const done = [];
      for (const rel of LOCAL_MODEL_FILES) {
        const dest = join(dir, rel);
        if (existsSync(dest)) { done.push(rel + ': 已存在'); continue; }
        let lastErr = '';
        let ok = false;
        for (const base of LOCAL_MODEL_BASES) {
          try { await downloadFile(base + '/' + rel, dest); ok = true; lastErr = ''; break; }
          catch (e) { lastErr = String((e && e.message) || e); }
        }
        if (!ok) return writeJson(res, 500, { ok: false, error: `${rel} 下载失败: ${lastErr}`, done, modelDir: dir });
        done.push(rel + ': OK');
      }
      // ★ M7：下载完成后立刻重置进程内嵌入器与 30s 资产缓存，避免卡死在旧 failedAt / lexical / assetsCache
      try {
        const em = await import('./dist/features/local-embed.js');
        if (typeof em.resetAllEmbedders === 'function') em.resetAllEmbedders();
      } catch { /* ignore */ }
      writeJson(res, 200, { ok: true, done, modelDir: dir });
    } catch (e) { writeJson(res, 500, { ok: false, error: String((e && e.message) || e) }); }
  });
  // 导出 Excel（2026-09-14 主人："好感度熟识度可以一键导出 excel 表格，i need to share"）
  //   零依赖：xlsx 由 dist/features/xlsx.js 现场拼（见那个文件头：不为了导出拖进 exceljs）
  //   三张表：熟识度 / 好感度 / 口径说明（分享给别人时看得懂）
  route(ctx, 'GET', '/api/qqbot-settings/export.xlsx', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const bot = nsBot(NSQ(u));
      const dataRoot = (bot && bot.cfg && typeof bot.cfg.dataRoot === 'string' && bot.cfg.dataRoot) ? bot.cfg.dataRoot : ((bot && bot.cwd) || '');
      if (!dataRoot) return writeJson(res, 400, { ok: false, error: '找不到数据根目录' });
      const [{ buildXlsx }, affMod, attMod] = await Promise.all([
        import('./dist/features/xlsx.js'),
        import('./dist/features/local-signals.js'),
        import('./dist/features/attitude.js'),
      ]);
      const limit = Math.max(1, Math.min(500, Number(u.searchParams.get('limit')) || 200));
      const aff = affMod.topAffinity(dataRoot, limit) || [];
      const att = attMod.topAttitude(dataRoot, limit) || [];
      const fmt = (ts) => (ts ? new Date(ts).toLocaleString('zh-CN') : '');
      const shortId = (k) => String(k || '').replace(/^(person|group|c2c):/, '');

      const rows1 = [['#', '昵称', 'openid', '熟识度', '档位', '来过(天)', '消息数', '被点名', '接话', '最近活跃']];
      aff.forEach((x, i) => rows1.push([i + 1, x.name || '', shortId(x.key), x.score ?? '', x.tier || '', x.reviews ?? 0, x.msgs ?? 0, x.mentions ?? 0, x.replies ?? 0, fmt(x.lastAt)]));

      const rows2 = [['#', '昵称', 'openid', '好感度', '档位', '好感占比', '事件数', '最近一次涨跌原因', '最近活跃']];
      att.forEach((x, i) => {
        let tier = '';
        let ratio = '';
        try {
          const g = attMod.attitudeGateFor(dataRoot, x.key);
          tier = g.tier;
          ratio = Math.round(g.ratio * 1000) / 1000;
        } catch { /* 算不出留空 */ }
        rows2.push([i + 1, x.name || '', shortId(x.key), x.a ?? '', tier, ratio, x.events ?? 0, x.lastWhy || '', fmt(x.lastAt)]);
      });

      // 总览：两个维度**按人合并成一行**放第一张（2026-09-14 主人打开文件问"好感度呢？"——
      //   分表藏在底部标签页里容易漏看；分享场景下，一张总表最直观）
      const attByKey = new Map(att.map((x) => [x.key, x]));
      const seenKeys = new Set();
      const merged = [];
      for (const x of aff) { merged.push({ key: x.key, name: x.name, aff: x, att: attByKey.get(x.key) }); seenKeys.add(x.key); }
      for (const x of att) { if (!seenKeys.has(x.key)) merged.push({ key: x.key, name: x.name, aff: undefined, att: x }); }
      merged.sort((a, b) => (b.att?.a ?? -99) - (a.att?.a ?? -99));
      const rows0 = [['#', '昵称', 'openid', '熟识度', '熟识档位', '好感度', '好感档位', '好感占比', '来过(天)', '消息数', '被点名', '接话', '事件数', '最近一次涨跌原因', '最近活跃']];
      merged.forEach((m, i) => {
        let tier = '';
        let ratio = '';
        if (m.att) {
          try {
            const g = attMod.attitudeGateFor(dataRoot, m.key);
            tier = g.tier;
            ratio = Math.round(g.ratio * 1000) / 1000;
          } catch { /* 算不出留空 */ }
        }
        rows0.push([i + 1, m.name || '', shortId(m.key), m.aff?.score ?? '', m.aff?.tier ?? '', m.att?.a ?? '', tier, ratio,
          m.aff?.reviews ?? '', m.aff?.msgs ?? '', m.aff?.mentions ?? '', m.aff?.replies ?? '', m.att?.events ?? '', m.att?.lastWhy ?? '',
          fmt(m.att?.lastAt || m.aff?.lastAt)]);
      });

      const rows3 = [
        ['一键导出 · 口径说明', ''],        ['生成时间', new Date().toLocaleString('zh-CN')],
        ['熟识度', '她把你记得多牢 —— 客观计数 + 记忆曲线，慢变（来过几天、说了多少、被点名、接话）'],
        ['好感度', '她对你什么态度 —— 随事件可升可降（内心倾向判「亲近/拒绝/任务」+ 正文情绪判「暖/冷/中性」）'],
        ['“最近一次涨跌原因”', '形如「内心亲近 +0.5」「内心拒绝 −0.5 / 又烦又冷(重罚) −0.5」「两好相凑 ×1.2」'],
        ['判定把握', '本地小模型对不上号时会**弃权**（不给标签、不动分），所以有些格子是空的'],
        ['红线', '负好感只退礼貌档：少主动，绝不冷落、阴阳、攻击'],
        ['来源', 'dsh-qqbot 插件 · 数据文件 .qqbot/affinity.json 与 attitude.json'],
      ];

      const buf = buildXlsx([
        { name: '总览', rows: rows0, widths: [5, 18, 34, 9, 10, 9, 10, 10, 9, 9, 9, 8, 9, 44, 20] },
        { name: '熟识度', rows: rows1, widths: [5, 18, 34, 10, 10, 10, 9, 9, 8, 20] },
        { name: '好感度', rows: rows2, widths: [5, 18, 34, 10, 10, 11, 9, 44, 20] },
        { name: '说明', rows: rows3, widths: [20, 90] },
      ]);
      const when = new Date();
      const p2 = (n) => String(n).padStart(2, '0');
      const cn = `熟识度好感度_${when.getFullYear()}${p2(when.getMonth() + 1)}${p2(when.getDate())}_${p2(when.getHours())}${p2(when.getMinutes())}.xlsx`;
      res.writeHead(200, {
        'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'content-disposition': `attachment; filename="qqbot-stats.xlsx"; filename*=UTF-8''${encodeURIComponent(cn)}`,
        'content-length': String(buf.length),
        'cache-control': 'no-store',
      });
      res.end(buf);
      audit(dataRoot, { ev: 'export.xlsx', ns: bot && bot.id, rows: aff.length + att.length });
    } catch (e) { writeJson(res, 500, { ok: false, error: String((e && e.message) || e) }); }
  });

  // 好感度台账(2026-09-13 主人定, 观察期): 只读, 供面板显示"谁跟她最熟"
  //   数据源: {dataRoot}/.qqbot/affinity.json (每条群消息累计 互动/被点名/接话; 熟度现算, 公式透明)
  route(ctx, 'GET', '/api/qqbot-settings/affinity', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const bot = nsBot(NSQ(u));
      const dataRoot = (bot && bot.cfg && typeof bot.cfg.dataRoot === 'string' && bot.cfg.dataRoot) ? bot.cfg.dataRoot : ((bot && bot.cwd) || '');
      if (!dataRoot) return writeJson(res, 200, { ok: true, items: [] });
      const mod = await import('./dist/features/local-signals.js');
      const limit = Math.max(1, Math.min(50, Math.round(Number(u.searchParams.get('limit'))) || 8));
      const items = (mod.topAffinity(dataRoot, limit) || []).map((x) => ({
        key: x.key, name: x.name || '', score: x.score, tier: x.tier || '', reviews: x.reviews || 0, msgs: x.msgs, mentions: x.mentions, replies: x.replies, lastAt: x.lastAt,
      }));
      writeJson(res, 200, { ok: true, items });
    } catch (e) { writeJson(res, 500, { ok: false, error: String((e && e.message) || e) }); }
  });

  // 好感度(2026-09-14 主人"直接推进"): A 值台账 —— 与「熟识度」是**两个维度**, 面板分两列
  //   熟识度 = 她把他记多牢(客观计数+记忆曲线, 慢变) ｜ 好感度 = 她对他什么态度(随事件可升可降)
  //   数据源: {dataRoot}/.qqbot/attitude.json (内心倾向 + 正文情绪 → Δ → A 值, 见 features/attitude.ts)
  route(ctx, 'GET', '/api/qqbot-settings/attitude', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const bot = nsBot(NSQ(u));
      const dataRoot = (bot && bot.cfg && typeof bot.cfg.dataRoot === 'string' && bot.cfg.dataRoot) ? bot.cfg.dataRoot : ((bot && bot.cwd) || '');
      if (!dataRoot) return writeJson(res, 200, { ok: true, items: [] });
      const mod = await import('./dist/features/attitude.js');
      // ⚠️ 2026-09-15 修(主人反馈"小明不是有好感度吗, 怎么显示 0/—"):
      //   面板那张熟识度表是**按 key 左连接**好感度的(top N 只够"排行榜", 不够"连接") ——
      //   原来默认 limit=8, 排第 9 的人(小明 a=0.064 但 events=128)就 join 不到 → 显示 "—"。
      //   all=1 = 要全量(连接用); 默认仍是 top N 排行语义, 不破坏别处调用。
      const wantAll = u.searchParams.get('all') === '1';
      const limit = wantAll ? 100000 : Math.max(1, Math.min(50, Math.round(Number(u.searchParams.get('limit'))) || 8));
      const items = (mod.topAttitude(dataRoot, limit) || []).map((x) => {
        // 档位名（面板显示用，2026-09-14 主人要求）：按"好感度占其范围的比例"分 很亲近/亲近/中立/冷淡/疏远
        let tier = '';
        let ratio = 0;
        try {
          const g = mod.attitudeGateFor(dataRoot, x.key);
          if (g) { tier = g.tier; ratio = Math.round(g.ratio * 1000) / 1000; }
        } catch { /* 算不出就不显示档位 */ }
        return {
          key: x.key, name: x.name || '', a: x.a, events: x.events || 0, lastAt: x.lastAt || 0, why: x.lastWhy || '', codes: x.lastCodes || [], tier, ratio,
        };
      });
      writeJson(res, 200, { ok: true, items });
    } catch (e) { writeJson(res, 500, { ok: false, error: String((e && e.message) || e) }); }
  });

  // 价值样例库读写(2026-09-13 主人定): {dataRoot}/.qqbot/value-samples.jsonl —— 用户可直接编辑
  function valueSamplesPathOf(bot) {
    const dataRoot = (bot && bot.cfg && typeof bot.cfg.dataRoot === 'string' && bot.cfg.dataRoot)
      ? bot.cfg.dataRoot
      : ((bot && bot.cwd) || '');
    return dataRoot ? join(dataRoot, '.qqbot', 'value-samples.jsonl') : '';
  }
  route(ctx, 'GET', '/api/qqbot-settings/value-samples', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const p = valueSamplesPathOf(nsBot(NSQ(u)));
      if (!p) return writeJson(res, 400, { ok: false, error: '找不到数据目录' });
      const exists = existsSync(p);
      const text = exists ? readFileSync(p, 'utf8') : '';
      const lines = text.split('\n').filter((l) => l.trim());
      let pos = 0;
      let neg = 0;
      let bad = 0;
      for (const l of lines) {
        try { const o = JSON.parse(l); if (o.y === 1) pos += 1; else neg += 1; } catch { bad += 1; }
      }
      writeJson(res, 200, { ok: true, text, total: lines.length, pos, neg, bad, isDefault: !exists, path: p });
    } catch (e) { writeJson(res, 500, { ok: false, error: String((e && e.message) || e) }); }
  });
  route(ctx, 'POST', '/api/qqbot-settings/value-samples', async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const p = valueSamplesPathOf(nsBot(String((body && body.ns) || '')));
      if (!p) return writeJson(res, 400, { ok: false, error: '找不到数据目录' });
      const lines = String((body && body.text) || '').split('\n').filter((l) => l.trim());
      const bad = [];
      const clean = [];
      lines.forEach((l, i) => {
        try {
          const o = JSON.parse(l);
          const m = String(o && o.m ? o.m : '').trim();
          if (!m) throw new Error('缺 m 字段');
          clean.push(JSON.stringify({ m, y: o.y === 1 ? 1 : 0, src: typeof o.src === 'string' ? o.src : 'manual' }));
        } catch (e) { bad.push(`第${i + 1}行 ${String((e && e.message) || e)}`); }
      });
      if (bad.length) return writeJson(res, 400, { ok: false, error: `有 ${bad.length} 行格式不对 → ${bad.slice(0, 3).join('; ')}` });
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, clean.join('\n') + (clean.length ? '\n' : ''), 'utf8');
      const pos = clean.filter((l) => JSON.parse(l).y === 1).length;
      writeJson(res, 200, { ok: true, saved: clean.length, pos, neg: clean.length - pos, path: p });
    } catch (e) { writeJson(res, 500, { ok: false, error: String((e && e.message) || e) }); }
  });
  // 「让ai写」(2026-09-13 主人要的): 模拟一条用户消息唤醒她(照抄定时任务的做法: 伪造 msg → handleInbound)
  route(ctx, 'POST', '/api/qqbot-settings/value-samples/let-ai-write', async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const ns = String((body && body.ns) || '');
      const mod = await import('@zaofan/dsh-qqbot/channel-tools');
      if (typeof mod.askAiToWriteSamples !== 'function') {
        return writeJson(res, 500, { ok: false, error: '线上插件还是旧版本(需重启宿主加载新代码)' });
      }
      const scope = String((body && body.scope) || 'group') === 'c2c' ? 'c2c' : 'group';
      let peerId = String((body && body.peerId) || '');
      if (!peerId) {
        // 兜底(免得非要先选目标): 从最近评分记录里取最近活跃的群
        try {
          const b2 = nsBot(ns);
          const dr = (b2 && b2.cfg && typeof b2.cfg.dataRoot === 'string' && b2.cfg.dataRoot) ? b2.cfg.dataRoot : ((b2 && b2.cwd) || '');
          const pf = dr ? join(dr, '.qqbot', 'value-scores.jsonl') : '';
          if (pf && existsSync(pf)) {
            const rows = readFileSync(pf, 'utf8').split('\n').filter((l) => l.trim());
            for (let i = rows.length - 1; i >= 0; i--) {
              try { const o = JSON.parse(rows[i]); if (o && o.gid) { peerId = String(o.gid); break; } } catch { /* 坏行跳过 */ }
            }
          }
        } catch { /* 兜底失败就按"没有目标"返回 */ }
      }
      const r = await mod.askAiToWriteSamples(ns, scope, peerId);
      writeJson(res, 200, r);
    } catch (e) { writeJson(res, 500, { ok: false, error: String((e && e.message) || e) }); }
  });

  // 价值评分记录(观察期): {dataRoot}/.qqbot/value-scores.jsonl 尾 N 条
  // gid= 时**只给该群的记录**(2026-09-13 主人要求: 评分要跟随面板"当前会话"命中的群, 与群管理页一致)
  /**
   * 读 `value-scores.jsonl`（★ 4.5③：带 `mtimeMs:size` 缓存）。
   * 原来每次请求都「整文件读 + 每行 JSON.parse」两遍（gid 过滤一遍、取尾部再一遍）。
   * @returns `null` = 文件读不了（调用方按空处理）
   */
  const valueScoreRowsCache = new Map();
  const VALUE_SCORES_CACHE_MAX = 16;
  function valueScoreRowsOf(file) {
    let stamp = '';
    try { const st = statSync(file); stamp = st.mtimeMs + ':' + st.size; } catch { return null; }
    const hit = valueScoreRowsCache.get(file);
    if (hit && hit.stamp === stamp) return hit;
    const rows = [];
    let totalAll = 0;
    try {
      const raw = readFileSync(file, 'utf8');
      for (const l of raw.split('\n')) {
        const t = l.trim();
        if (!t) continue;
        totalAll += 1;
        try { const o = JSON.parse(t); if (o && typeof o === 'object') rows.push(o); } catch { /* 坏行跳过 */ }
      }
    } catch { return null; }
    const entry = { stamp, rows, totalAll };
    valueScoreRowsCache.set(file, entry);
    if (valueScoreRowsCache.size > VALUE_SCORES_CACHE_MAX) {
      const first = valueScoreRowsCache.keys().next().value;
      if (first !== undefined) valueScoreRowsCache.delete(first);
    }
    return entry;
  }
  route(ctx, 'GET', '/api/qqbot-settings/value-scores', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const bot = nsBot(NSQ(u));
      const gid = (u.searchParams.get('gid') || '').trim();
      const limit = Math.max(1, Math.min(100, Number(u.searchParams.get('limit')) || 20));
      const dataRoot = (bot && bot.cfg && typeof bot.cfg.dataRoot === 'string' && bot.cfg.dataRoot)
        ? bot.cfg.dataRoot
        : ((bot && bot.cwd) || '');
      const p = dataRoot ? join(dataRoot, '.qqbot', 'value-scores.jsonl') : '';
      const cache = p ? valueScoreRowsOf(p) : null;
      if (!cache) return writeJson(res, 200, { ok: true, items: [], total: 0, totalAll: 0, gid });
      const filtered = gid ? cache.rows.filter((o) => String(o.gid || '') === gid) : cache.rows;
      const items = filtered.slice(-limit);
      writeJson(res, 200, { ok: true, items, total: filtered.length, totalAll: cache.totalAll, gid });
    } catch (e) { writeJson(res, 500, { ok: false, error: String((e && e.message) || e) }); }
  });

  // 本地成员清单(官方成员列表未开放 → 用机器人见过的发言者兜底; 供禁言"选人"与成员 Tab 展示)
  route(ctx, 'GET', '/api/qqbot-settings/group/members_local', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const gid = GQ(u);
      const bot = nsBot(NSQ(u));
      if (!bot) return writeJson(res, 400, { error: '找不到该账号实例(请先在账号页配置 appId/appSecret)' });
      const store = getStickerStore(bot.cwd ? join(bot.cwd, '表情包') : undefined);
      // 与台账同 dataDir 的 group-members.jsonl
      const mod = await import('./dist/features/chat-ledger.js');
      const members = mod.readGroupMembers(store.dataDir, gid || undefined);
      writeJson(res, 200, { ok: true, members });
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });

  // 手动审批入群 {ns?, gid, member_openid, op:approve|decline, reason?}
  route(ctx, 'POST', '/api/qqbot-settings/group/approve', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
    const gid = String(body.gid || '');
    const mid = String(body.member_openid || '');
    const op = String(body.op || '');
    if (!gid || !mid || (op !== 'approve' && op !== 'decline')) return writeJson(res, 400, { error: 'gid/member_openid/op(approve|decline) 必填' });
    try {
      const gc = await groupClientOf(String(body.ns || ''));
      if (!gc) return writeJson(res, 400, { error: '找不到该账号实例(请先在账号页配置 appId/appSecret)' });
      const listR = await gc.client.listJoinRequests(gid);
      const found = listR.ok ? (listR.data.list || []).find((x) => x.member_openid === mid) : undefined;
      const r = await gc.client.approveJoinRequest(gid, mid, op, {
        ...(found ? { join_request_id: found.join_request_id } : {}),
        ...(op === 'decline' && String(body.reason || '') ? { reject_reason: String(body.reason) } : {}),
      });
      audit(gc.bot.cwd, { ev: 'group.approve', ns: gc.bot.id, gid, member_openid: mid, op, reason: String(body.reason || ''), ok: r.ok, code: r.ok ? undefined : (r.err && r.err.code) });
      writeJson(res, r.ok ? 200 : 200, r.ok ? { ok: true, msg: op === 'approve' ? '已放行' : '已拒绝' } : { ok: false, err: r.err });
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });

  // 禁言状态 {ns?, gid}
  route(ctx, 'GET', '/api/qqbot-settings/group/mute_state', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const gid = GQ(u);
      if (!gid) return writeJson(res, 400, { error: 'gid 必填' });
      const gc = await groupClientOf(NSQ(u));
      if (!gc) return writeJson(res, 400, { error: '找不到该账号实例(请先在账号页配置 appId/appSecret)' });
      const r = await gc.client.getMuteState(gid);
      writeJson(res, 200, r.ok ? { ok: true, data: r.data } : { ok: false, err: r.err });
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });

  // 手动禁言/解禁 {ns?, gid, member_openid, action:mute|unmute, seconds?}
  route(ctx, 'POST', '/api/qqbot-settings/group/mute', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
    const gid = String(body.gid || '');
    const mid = String(body.member_openid || '');
    const action = String(body.action || '');
    if (!gid || !mid || (action !== 'mute' && action !== 'unmute')) return writeJson(res, 400, { error: 'gid/member_openid/action(mute|unmute) 必填' });
    try {
      const gc = await groupClientOf(String(body.ns || ''));
      if (!gc) return writeJson(res, 400, { error: '找不到该账号实例(请先在账号页配置 appId/appSecret)' });
      const secs = action === 'mute' ? Math.max(1, Math.min(30 * 86400, Math.round(Number(body.seconds || 600)))) : 0;
      const p2 = (n) => String(n).padStart(2, '0');
      const expire = action === 'mute' ? new Date(Date.now() + secs * 1000) : null;
      const rfc = expire ? expire.getFullYear() + '-' + p2(expire.getMonth() + 1) + '-' + p2(expire.getDate()) + 'T' + p2(expire.getHours()) + ':' + p2(expire.getMinutes()) + ':' + p2(expire.getSeconds()) + '+08:00' : null;
      const r = await gc.client.setMemberMute(gid, mid, rfc);
      audit(gc.bot.cwd, { ev: 'group.mute', ns: gc.bot.id, gid, member_openid: mid, action, seconds: secs, ok: r.ok, code: r.ok ? undefined : (r.err && r.err.code) });
      // ⚠️ 官方对"禁言已退群成员"静默返回成功但不生效(实测 HTTP 200 空体, 状态列表无此人)
      // → 禁言后回读 restrict_chat_setting 验证: 目标不在成员列表 = 已不在群/无法禁言 → 人话提示 + 自动剔除本地名单
      if (r.ok && action === 'mute') {
        try {
          const st = await gc.client.getMuteState(gid);
          const stMembers = (st.ok && st.data && Array.isArray(st.data.members) ? st.data.members : []) || [];
          const present = stMembers.some((m) => m.member_openid === mid);
          if (!present) {
            const store = getStickerStore(gc.bot.cwd ? join(gc.bot.cwd, '表情包') : undefined);
            const ledgerMod = await import('./dist/features/chat-ledger.js');
            ledgerMod.removeGroupMember(store.dataDir, gid, mid);
            audit(gc.bot.cwd, { ev: 'group.member-auto-remove', ns: gc.bot.id, gid, member_openid: mid, reason: '禁言无效(成员已不在群)' });
            return writeJson(res, 200, { ok: false, err: { code: 'MEMBER_NOT_IN_GROUP', human: '该成员已不在群(可能已退群)——已自动从本地成员清单剔除' } });
          }
        } catch (e2) { /* 回读失败不阻断, 按成功返回 */ }
      }
      writeJson(res, r.ok ? 200 : 200, r.ok ? { ok: true, msg: action === 'mute' ? '已禁言 ' + Math.round(secs / 60) + ' 分钟' : '已解除禁言' } : { ok: false, err: r.err });
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });

  // 面板代发消息: 以机器人身份向群发文本 {ns?, gid, text, insertContext?}
  // insertContext=true → 发完后往该 QQ 会话 append 一条 user/message(模拟用户消息, 内容以
  // 「用户代你发送: 」开头, web 流可见、不唤醒、不开回合——与入群申请通知同款姿势)。
  // 该文本只进 web 流, QQ 群里收到的是干净原文。
  route(ctx, 'POST', '/api/qqbot-settings/group/send', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
    const gid = String(body.gid || '').trim();
    const text = String(body.text || '').trim();
    if (!gid || !text) return writeJson(res, 400, { error: 'gid 与 text 必填' });
    if (text.length > 2000) return writeJson(res, 400, { error: '文本过长(最多 2000 字符)' });
    try {
      const nsStr = String(body.ns || '');
      const botInfo = nsBot(nsStr);
      if (botInfo && botInfo.transport === 'official-im') {
        const reg = await import('./dist/features/session-registry.js');
        const mgr = typeof reg.getManagerByNs === 'function' ? reg.getManagerByNs(botInfo.ns) : undefined;
        const sender = mgr && mgr.sender;
        if (!sender || typeof sender.sendMarkdown !== 'function') {
          return writeJson(res, 200, { ok: false, err: { human: '官方 IM 实例尚未就绪（请确认已重启加载）' } });
        }
        try {
          await sender.sendMarkdown({ scope: 'group', targetId: gid }, text);
        } catch (sendErr) {
          const msg = String((sendErr && sendErr.message) || sendErr);
          if (botInfo.cwd) audit(botInfo.cwd, { ev: 'group.send', ns: botInfo.id, gid, text: text.slice(0, 120), ok: false, error: msg, transport: 'official-im' });
          return writeJson(res, 200, { ok: false, err: { human: msg } });
        }
        if (botInfo.cwd) audit(botInfo.cwd, { ev: 'group.send', ns: botInfo.id, gid, text: text.slice(0, 120), ok: true, transport: 'official-im' });
        let ctxNote = '';
        if (body.insertContext === true) {
          const why = await appendUserRelayToPeer(botInfo.ns, 'group', gid, text).catch(() => 'failed');
          ctxNote = why ? '(' + (WHY_MAP[why] || why) + ')' : '(已写入上下文: 用户代你发送)';
        }
        return writeJson(res, 200, { ok: true, msg: '已发送 ✓ ' + ctxNote });
      }
      const gc = await groupClientOf(nsStr);
      if (!gc) return writeJson(res, 400, { error: '找不到该账号实例(请先在账号页配置 appId/appSecret)' });
      const r = await gc.client.sendGroupText(gid, text);
      audit(gc.bot.cwd, { ev: 'group.send', ns: gc.bot.id, gid, text: text.slice(0, 120), ok: r.ok, code: r.ok ? undefined : (r.err && r.err.code) });
      let ctxNote = '';
      if (r.ok && body.insertContext === true) {
        const why = await appendUserRelayToPeer(String(body.ns || 'im-qqbot'), 'group', gid, text).catch((e) => { audit(gc.bot.cwd, { ev: 'group.send.insertContext-failed', ns: gc.bot.id, error: String((e && e.message) || e) }); return 'failed'; });
        if (why) audit(gc.bot.cwd, { ev: 'group.send.insertContext-skipped', ns: gc.bot.id, gid, reason: why });
        ctxNote = why ? '(' + (WHY_MAP[why] || why) + ')' : '(已写入上下文: 用户代你发送)';
      }
      writeJson(res, r.ok ? 200 : 200, r.ok ? { ok: true, msg: '已发送 ✓ ' + ctxNote } : { ok: false, err: r.err });
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });

  // 面板代发私聊: 以机器人身份向用户发文本 {ns?, openid, text, insertContext?}(悬浮球 dock 发消息用)
  route(ctx, 'POST', '/api/qqbot-settings/chat/send', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
    const openid = String(body.openid || '').trim();
    const text = String(body.text || '').trim();
    if (!openid || !text) return writeJson(res, 400, { error: 'openid 与 text 必填' });
    if (text.length > 2000) return writeJson(res, 400, { error: '文本过长(最多 2000 字符)' });
    try {
      const nsStr = String(body.ns || '');
      const botInfo = nsBot(nsStr);
      if (botInfo && botInfo.transport === 'official-im') {
        const reg = await import('./dist/features/session-registry.js');
        const mgr = typeof reg.getManagerByNs === 'function' ? reg.getManagerByNs(botInfo.ns) : undefined;
        const sender = mgr && mgr.sender;
        if (!sender || typeof sender.sendMarkdown !== 'function') {
          return writeJson(res, 200, { ok: false, err: { human: '官方 IM 实例尚未就绪（请确认已重启加载）' } });
        }
        try {
          await sender.sendMarkdown({ scope: 'c2c', targetId: openid }, text);
        } catch (sendErr) {
          const msg = String((sendErr && sendErr.message) || sendErr);
          if (botInfo.cwd) audit(botInfo.cwd, { ev: 'chat.send', ns: botInfo.id, openid, text: text.slice(0, 120), ok: false, error: msg, transport: 'official-im' });
          return writeJson(res, 200, { ok: false, err: { human: msg } });
        }
        if (botInfo.cwd) audit(botInfo.cwd, { ev: 'chat.send', ns: botInfo.id, openid, text: text.slice(0, 120), ok: true, transport: 'official-im' });
        let ctxNote = '';
        if (body.insertContext === true) {
          const why = await appendUserRelayToPeer(botInfo.ns, 'c2c', openid, text).catch(() => 'failed');
          ctxNote = why ? '(' + (WHY_MAP[why] || why) + ')' : '(已写入上下文: 用户代你发送)';
        }
        return writeJson(res, 200, { ok: true, msg: '已发送 ✓ ' + ctxNote });
      }
      const gc = await groupClientOf(nsStr);
      if (!gc) return writeJson(res, 400, { error: '找不到该账号实例(请先在账号页配置 appId/appSecret)' });
      const r = await gc.client.sendC2cText(openid, text);
      audit(gc.bot.cwd, { ev: 'chat.send', ns: gc.bot.id, openid, text: text.slice(0, 120), ok: r.ok, code: r.ok ? undefined : (r.err && r.err.code) });
      let ctxNote = '';
      if (r.ok && body.insertContext === true) {
        const why = await appendUserRelayToPeer(String(body.ns || 'im-qqbot'), 'c2c', openid, text).catch((e) => { audit(gc.bot.cwd, { ev: 'chat.send.insertContext-failed', ns: gc.bot.id, error: String((e && e.message) || e) }); return 'failed'; });
        if (why) audit(gc.bot.cwd, { ev: 'chat.send.insertContext-skipped', ns: gc.bot.id, openid, reason: why });
        ctxNote = why ? '(' + (WHY_MAP[why] || why) + ')' : '(已写入上下文: 用户代你发送)';
      }
      writeJson(res, r.ok ? 200 : 200, r.ok ? { ok: true, msg: '已发送 ✓ ' + ctxNote } : { ok: false, err: r.err });
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });

  // ── 自定义卡片按钮(2026-09-10 主人要求: 卡片按钮要能写「回文本 / 跳链接 / 执行命令」) ──
  // client 传结构化 cardButtons=[{label, action:'text'|'cmd'|'url', payload}]。
  // 这里生成 cardId、把按钮动作写进 {dataRoot}/.qqbot/card-callbacks.json —— 格式与 dist 侧
  // src/features/card-callback.ts 严格一致(改格式两边都要改); 按钮 data 编 `bpk:<cardId>:<btnId>`:
  //   action=url  → action.type=0 官方跳转(客户端直接跳, 不走回调)
  //   其余        → action.type=1 回调 → 点击后 QQ 推 INTERACTION_CREATE → bootstrap 的
  //                 cardCallbackController 查表执行(text 回文本 / cmd 走命令执行器)
  function writeCardCallbacks(dataRoot, card) {
    try {
      const p = join(dataRoot, '.qqbot', 'card-callbacks.json');
      mkdirSync(dirname(p), { recursive: true });
      let f = { version: 1, cards: [] };
      try { if (existsSync(p)) f = JSON.parse(readFileSync(p, 'utf8')) || f; } catch { f = { version: 1, cards: [] }; }
      const now = Date.now();
      const kept = (Array.isArray(f.cards) ? f.cards : []).filter(c => c && c.cardId !== card.cardId && (c.expireAt || 0) > now);
      kept.push(card);
      writeFileSync(p, JSON.stringify({ version: 1, cards: kept.slice(-200) }, null, 1), 'utf8');
    } catch { /* 写失败只影响按钮回调, 不阻断发卡 */ }
  }
  function buildCardKeyboardFromPairs(dataRoot, pairs, meta) {
    // QQ 实测上限 5 行 × 每行 10 列 = 50 键（≤5 个保持每行 1 个竖排；>5 个自动折成最多 10 列确保 ≤5 行）
    const list = (Array.isArray(pairs) ? pairs : []).filter(b => b && b.label).slice(0, 50);
    if (!list.length) return undefined;
    const cardId = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const buttons = list.map((b, i) => ({
      id: 'b' + (i + 1),
      label: String(b.label).slice(0, 20),
      action: b.action === 'url' ? 'url' : (b.action === 'cmd' ? 'cmd' : 'text'),
      payload: String(b.payload == null ? '' : b.payload),
    }));
    const perRow = buttons.length <= 5 ? 1 : Math.min(10, Math.ceil(buttons.length / 5));
    const mkBtn = b => ({
      id: b.id,
      render_data: { label: b.label, style: 1 },
      action: {
        type: b.action === 'url' ? 0 : 1, // 0=跳转 1=回调
        permission: { type: 2 },
        data: 'bpk:' + cardId + ':' + b.id,
        unsupport_tips: '请在支持的客户端点击',
      },
    });
    const rows = [];
    for (let i = 0; i < buttons.length; i += perRow) {
      rows.push({ buttons: buttons.slice(i, i + perRow).map(mkBtn) });
    }
    writeCardCallbacks(dataRoot, {
      cardId,
      buttons,
      createdAt: Date.now(),
      expireAt: Date.now() + 7 * 24 * 3600 * 1000,
      scope: meta && meta.scope,
      targetId: meta && meta.targetId,
    });
    return { content: { rows } };
  }

  // ── 自定义 markdown 卡片发送(2026-09-10 主人实测: markdown 嵌网络图+按钮可渲染):
  //     接收 {ns?, gid | openid, markdown, keyboard?} → 群用 sendGroupCard / 私聊用 sendC2cCard;
  //     群发走 broadcast/create(type=markdown)。openid 支持为 2026-09-10 主人要求(卡片可选私聊目标)。
  route(ctx, 'POST', '/api/qqbot-settings/chat/send-card', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
    const gid = String(body.gid || '').trim();
    const openid = String(body.openid || '').trim();
    const md = String(body.markdown || '').trim();
    if (!gid && !openid) return writeJson(res, 400, { error: 'gid 或 openid 必填' });
    if (!md) return writeJson(res, 400, { error: 'markdown 必填' });
    if (md.length > 8000) return writeJson(res, 400, { error: 'markdown 过长(最多 8000 字符)' });
    try {
      const gc = await groupClientOf(String(body.ns || ''));
      if (!gc) return writeJson(res, 400, { error: '找不到该账号实例' });
      // 结构化按钮(新路径) → 生成回调表 + bpk: 键盘; 也兼容旧路径直接给 keyboard
      let kb = body.keyboard && body.keyboard.content && Array.isArray(body.keyboard.content.rows) ? body.keyboard : undefined;
      if (!kb && Array.isArray(body.cardButtons) && body.cardButtons.length) {
        kb = buildCardKeyboardFromPairs(gc.bot.cwd, body.cardButtons, { scope: openid ? 'c2c' : 'group', targetId: openid || gid });
      }
      const r = openid
        ? await gc.client.sendC2cCard(openid, md, kb)
        : await gc.client.sendGroupCard(gid, md, kb);
      audit(gc.bot.cwd, { ev: 'chat.send-card', ns: gc.bot.id, gid, openid, mdLen: md.length, kbRows: kb ? kb.content.rows.length : 0, cbButtons: Array.isArray(body.cardButtons) ? body.cardButtons.length : 0, ok: r.ok, code: r.ok ? undefined : (r.err && r.err.code) });
      writeJson(res, 200, r.ok
        ? { ok: true, msg: '✅ 卡片已发送' + (openid ? '(私聊)' : '(群)'), id: r.data && r.data.id }
        : { ok: false, err: r.err });
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });

  // ── botplay 事件独立文件存储(M4.3): GET 读 / POST 写, 均按 ns 取 dataRoot ──
  // ⚠️ 2026-09-10 修复: NSQ 参数是 URL 对象(内部调 u.searchParams.get), 原写法 NSQ(req.url)
  //    传了字符串 → "Cannot read properties of undefined (reading 'get')" 500。
  route(ctx, 'GET', '/api/qqbot-settings/group/botplay-events', async (req, res) => {
    const ns = NSQ(new URL(req.url ?? '/', 'http://x'));
    const bot = nsBot(ns);
    if (!bot || !bot.cwd) return writeJson(res, 400, { error: '找不到该账号实例' });
    const fromFile = readBotplayEventsFile(bot.cwd);
    let events = Array.isArray(fromFile.events) ? fromFile.events : (Array.isArray(fromFile) ? fromFile : []);
    // 文件缺失/空 → 迁移 settings 旧数据(botplay 事件曾存 settings.yaml, 2026-09-10 前)
    if (events.length === 0) {
      const legacy = botplayEventsFromSettings(bot.ns);
      if (Array.isArray(legacy) && legacy.length > 0) { writeBotplayEventsFile(bot.cwd, legacy); events = legacy; }
    }
    writeJson(res, 200, { ok: true, events, source: 'file' });
  });

  route(ctx, 'POST', '/api/qqbot-settings/group/botplay-events', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
    const ns = String(body.ns || 'im-qqbot').trim();
    const bot = nsBot(ns);
    if (!bot || !bot.cwd) return writeJson(res, 400, { error: '找不到该账号实例' });
    if (!Array.isArray(body.events)) return writeJson(res, 400, { error: 'events 必须为数组' });
    const okFile = writeBotplayEventsFile(bot.cwd, body.events);
    // settings 现值同步清空(2026-09-10: 事件已独立文件, settings 里残留旧数组会与新文件重复/歧义 → 置空)
    let okSettings = true;
    try {
      const cur = viewOf(ctx.settings, bot.ns);
      const curVal = (cur && cur.value) || {};
      if (curVal.botplayEvents !== undefined && Array.isArray(curVal.botplayEvents) && curVal.botplayEvents.length > 0) {
        const patch = Object.assign({}, curVal, { botplayEvents: [] });
        await ctx.settings.update(bot.ns, patch, (cur && cur.revision) || undefined);
      }
    } catch { okSettings = false; }
    audit(bot.cwd, { ev: 'botplay.events-save', ns: bot.ns, n: body.events.length, okFile, okSettings });
    writeJson(res, 200, { ok: okFile, msg: okFile ? '✅ 已保存(独立文件, live 热更已生效)' : '写入文件失败' });
  });

  // ── botplay 自定义事件(2026-10-05): 模块状态 / 热重载 / 看源码 ───────────
  // 自定义事件 = 事件 JSON 里带 `file`, 由 {dataRoot}/.qqbot-extensions/botplay/<file> 的 JS 模块驱动。
  // 面板要给主人看: 模块文件**完整路径**、是否存在、最后修改时间、加载错误摘要 → 走 GET status。
  // 「🔄 重载模块」走 reload: 只清插件内存里的模块缓存(下次发卡/点击重新 import),
  //   **不需要重启宿主**, 也不需要重启插件 —— 这是本功能"改完即生效"的关键。
  // 数据源: channel-tools 的 botplayExtStatus/reloadBotplayExt(只有插件侧才拿得到 controller)。
  // ── web 会话列表自动重排（2026-10-05 主人定）──────────────────────────
  //   需求：QQ 消息入站到某个 web 会话、且 LLM 真的产出了 ⇒ 把那个 web 会话在
  //   侧边栏列表里"上浮"：从列表头往下数 n 个仍是"热的"(对话间隔<10min)会话，
  //   就插到第 n+1 位；若第 1 个就冷掉了(n=0) ⇒ 直接插第 1 位。
  //   置顶(「进行中」)的会话不参与计数、位置也不动。
  //
  //   ⚠️ 分工：本端点只负责"告诉前端【哪个 dsh 会话刚刚活跃了】"——
  //      排序本身在浏览器端做（列表顺序是 browser-local 的 localStorage 状态，
  //      服务端改不了；DOM 那边由 client/qqbot-settings.js 改）。
  // ── web 会话列表自动重排（2026-10-05 主人定）────────────────────────────
  //   需求：QQ 消息入站到某个 web 会话、且 LLM 真的产出了 ⇒ 让那个 web 会话在
  //   侧边栏列表里"上浮"：从列表头往下数 n 个仍是"热的"（对话间隔 < 10min）的会话，
  //   就插到第 n+1 位；若第 1 个就冷掉了（n=0）⇒ 直接插第 1 位。
  //   置顶（列表里的「进行中」）不参与计数、位置也不动。
  //
  //   ⚠️ 分工：本端点只负责"告诉前端【哪个 dsh 会话刚刚活跃了】"。
  //      排序本身在浏览器端做 —— 列表顺序是 browser-local 的 localStorage 状态
  //      （dsh.workspace.view.v5），服务端改不了；由 client/qqbot-settings.js 改。
  // ── web 会话列表自动重排（2026-10-05 主人定）────────────────────────────
  //   需求：QQ 消息入站到某个 web 会话、且 LLM 真的产出了 ⇒ 让那个 web 会话在
  //   侧边栏列表里"上浮"：从列表头往下数 n 个仍是"热的"（对话间隔 < 10min）的会话，
  //   就插到第 n+1 位；若第 1 个就冷掉了（n=0）⇒ 直接插第 1 位。
  //   置顶（列表里的「进行中」）不参与计数、位置也不动。
  //
  //   ⚠️ 分工：侧边栏顺序是 browser-local 的（localStorage["dsh.workspace.view.v5"]），
  //      服务端改不了 ⇒ 本端点只负责【给数据】：
  //        · active   —— 哪个 dsh 会话"刚刚"被激活了（插件侧 QQ↔dsh 映射）
  //        · sessions —— 所有 dsh 会话的 { sessionId, at }（扫磁盘会话文件 mtime）
  //                     ⚠️ 这样浏览器端不必读 DOM、也不必解析"16小时"这种相对时间
  //        · ready    —— dsh 是否已就绪（没就绪前端不排序，见下）
  // ── web 会话列表自动重排（2026-10-05 主人定）────────────────────────────
  //   规则：QQ 消息入站到某个 web 会话、且 AI 真的产出了
  //         ⇒ 从侧边栏列表头往下数 n 个仍"热的"（对话间隔 < 10min）会话，
  //           把目标会话插到第 n+1 位；若第 1 个就冷掉（n=0）⇒ 直接插第 1 位。
  //           · 置顶（「进行中」）不参与计数、位置也不动。
  //
  //   ★ 事件驱动，不轮询（2026-10-05 主人要求）——
  //     判据："AI 真的产出了" = 该会话出现 assistant/message 事件。
  //     我们直接订阅宿主自己的 session/event（与出站层同一个事件源），
  //     命中就向订阅中的浏览器推一条 SSE；没人订阅 ⇒ 零开销、零扫描。
  //
  //   分工：侧边栏顺序是 browser-local 的 localStorage["dsh.workspace.view.v5"]，
  //         服务端改不了 ⇒ 这里只"通知"，排序在 client/qqbot-settings.js 里做。
  // ★ 全部走模块级单例 WS_HUB —— 跨 bot 实例共享（见文件顶部说明）
  const wsWatchers = WS_HUB.watchers;

  // ★ 测试端点：一眼看出「有没有浏览器在订阅、最后推了什么」
  route(ctx, 'GET', '/api/qqbot-settings/workspace/debug', async (req, res) => {
    try {
      writeJson(res, 200, { ok: true, watchers: WS_HUB.watchers.size, lastBroadcastAt: WS_HUB.last.at, lastSessionId: WS_HUB.last.sessionId, now: Date.now() });
    } catch (e) {
      writeJson(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  });

  // 订阅宿主会话事件：assistant/message = 这一轮 AI 真的说话了（判据见上）
  //   ⚠️ 只绑一次（全局单例），否则两个 bot 实例会各推一帧、前端重复处理
  if (!WS_HUB.bound) {
    WS_HUB.bound = true;
    ctx.on('session/event', (session, event) => {
      try {
        if (!event || event.type !== 'assistant/message') return;
        const sid = String((session && (session.id || session.sessionId)) || '');
        if (!sid) return;
        wsBroadcast(sid);
      } catch { /* 兜底：绝不影响主链 */ }
    });
  }

  // ★ SSE 端点：绕过 route() helper（它是一次性请求/响应，不适合长连接），直接注册
  //   ⚠️ 只注册一次（全局单例）—— 同 path 被两个 bot 实例各注册一次会互相覆盖，
  //      且 route() 的模块级去重管不到裸 register，正是 watchers 恒为 0 的根因。
  if (!WS_HUB.registered) {
    WS_HUB.registered = true;
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: '/api/qqbot-settings/workspace/watch',
      handler: (req, res) => {
        try {
          if (!isTrusted(req)) { res.writeHead(403); res.end(); return; }
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          });
          res.write(': connected\n\n');   // 立刻 flush，让浏览器认为连上了
          WS_HUB.watchers.add(res);
          const hb = setInterval(() => {
            try { res.write(': hb\n\n'); } catch { clearInterval(hb); WS_HUB.watchers.delete(res); }
          }, 25_000);
          req.on('close', () => { clearInterval(hb); WS_HUB.watchers.delete(res); });
        } catch { try { res.end(); } catch { /* ignore */ } }
      },
    }), 'qqbot-settings: workspace/watch');
  }

  // ── 辅助端点（前端处于「手动排序」模式且收到 SSE 后调一次，拿各会话最后活动时间与官方置顶集合）──
  //   ★ 2026-12-24 升级：优先读取 DSH 0.3 官方 sessionController.list()（覆盖 SQLite 与内存实时会话）
  //     与 workspaceRegistry.pinnedSessionIds（官方权威置顶列表），仅在无 sessionController 的老宿主回落扫盘 .jsonl。
  let wsSessionsCache = { at: 0, list: [], pinned: [] };
  async function wsListSessions() {
    const now = Date.now();
    if (now - wsSessionsCache.at < 3000) return wsSessionsCache;
    let list = [];
    let pinned = [];
    try {
      const reg = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : null;
      if (reg && Array.isArray(reg.pinnedSessionIds)) {
        pinned = reg.pinnedSessionIds.map((x) => String(x)).filter(Boolean);
      }
    } catch { /* 读不到置顶列表时由前端 DOM 兜底 */ }
    try {
      const sc = typeof ctx.get === 'function' ? ctx.get('sessionController') : null;
      if (sc && typeof sc.list === 'function') {
        const ac = new AbortController();
        const timer = setTimeout(() => { try { ac.abort(); } catch { /* ignore */ } }, 5000);
        try {
          const res = await sc.list({}, ac.signal);
          const items = Array.isArray(res && res.items) ? res.items : [];
          for (const it of items) {
            const sid = it && it.sessionId ? String(it.sessionId) : '';
            const upd = Number(it && it.updatedAt);
            if (sid && Number.isFinite(upd) && upd > 0) {
              list.push({ sessionId: sid, at: Math.round(upd) });
            }
          }
        } finally {
          clearTimeout(timer);
        }
      }
    } catch { /* 宿主接口失败则回落旧扫盘 */ }

    // 旧版 DSH 0.2 回落：扫 ~/.dsh/sessions/**/session.v*.jsonl
    if (list.length === 0) {
      try {
        const home = process.env.USERPROFILE || process.env.HOME || '';
        const root = home ? join(home, '.dsh', 'sessions') : '';
        if (root && existsSync(root)) {
          for (const wsDir of readdirSync(root)) {
            if (wsDir.includes('~deleting-')) continue;
            const wsPath = join(root, wsDir);
            let st1 = null;
            try { st1 = statSync(wsPath); } catch { continue; }
            if (!st1.isDirectory()) continue;
            for (const sid of readdirSync(wsPath)) {
              if (sid.includes('~deleting-')) continue;
              const sidPath = join(wsPath, sid);
              let newest = 0;
              try {
                for (const fn of readdirSync(sidPath)) {
                  if (!/^session\.v\d+\.jsonl/.test(fn)) continue;
                  try { const st = statSync(join(sidPath, fn)); if (st.mtimeMs > newest) newest = st.mtimeMs; } catch { /* skip */ }
                }
              } catch { continue; }
              if (newest > 0) list.push({ sessionId: sid, at: Math.round(newest) });
            }
          }
        }
      } catch { /* 扫不动就空表 */ }
    }
    wsSessionsCache = { at: now, list, pinned };
    return wsSessionsCache;
  }

  route(ctx, 'GET', '/api/qqbot-settings/workspace/sessions', async (req, res) => {
    try {
      const snap = await wsListSessions();
      writeJson(res, 200, { ok: true, ready: snap.list.length > 0, sessions: snap.list, pinned: snap.pinned, at: Date.now() });
    } catch (e) {
      writeJson(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  });

  route(ctx, 'GET', '/api/qqbot-settings/group/botplay-ext/status', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const ns = NSQ(u);
      const b2 = nsBot(ns);
      const dataRoot = (b2 && b2.cfg && typeof b2.cfg.dataRoot === 'string' && b2.cfg.dataRoot) ? b2.cfg.dataRoot : ((b2 && b2.cwd) || '');
      const dir = dataRoot ? join(dataRoot, '.qqbot-extensions', 'botplay') : '';
      let dirExists = false;
      try { dirExists = !!dir && existsSync(dir); } catch { dirExists = false; }
      // 目录实况(size; 插件侧状态里没有这个字段, 面板要显示"多大")
      const files = [];
      if (dirExists) {
        try {
          for (const f of readdirSync(dir)) {
            if (!/\.(mjs?|cjs)$/i.test(f)) continue;
            let mtime = 0; let size = 0;
            try { const st = statSync(join(dir, f)); mtime = Math.floor(st.mtimeMs); size = st.size; } catch { /* 单文件读不到就按 0 */ }
            files.push({ file: f, path: join(dir, f), mtime, size });
          }
        } catch { /* 目录读不了就空列表 */ }
      }
      let mods = [];
      let note = '';
      try {
        const mod = await import('@zaofan/dsh-qqbot/channel-tools');
        if (typeof mod.botplayExtStatus === 'function') mods = mod.botplayExtStatus(ns) || [];
        else note = '线上插件还是旧版本(需重启宿主加载新代码) —— 现在只能显示文件路径';
      } catch (e) { note = String((e && e.message) || e); }
      // 合并: 插件侧状态(带 hooks/加载错误) + 目录实况; 插件未就绪时退化成"只报路径"
      const merged = (mods.length ? mods : files).map((m) => {
        const hit = files.find((f) => f.file === m.file);
        return Object.assign({ hooks: [], error: '', name: '', loadedMtime: 0, exists: false, mtime: 0 }, m, {
          size: hit ? hit.size : 0,
          path: m.path || (hit ? hit.path : (dir ? join(dir, m.file) : m.file)),
          exists: typeof m.exists === 'boolean' ? m.exists : !!hit,
          mtime: m.mtime || (hit ? hit.mtime : 0),
        });
      });
      writeJson(res, 200, { ok: true, dir, dirExists, dataRoot, mods: merged, note });
    } catch (e) { writeJson(res, 500, { ok: false, error: String((e && e.message) || e) }); }
  });

  // 「🔄 重载模块」: {ns?, file?}(file 空=全部模块) —— 热重载, 不重启宿主
  route(ctx, 'POST', '/api/qqbot-settings/group/botplay-ext/reload', async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const ns = String((body && body.ns) || NS);
      const file = String((body && body.file) || '').trim();
      const mod = await import('@zaofan/dsh-qqbot/channel-tools');
      if (typeof mod.reloadBotplayExt !== 'function') {
        return writeJson(res, 500, { ok: false, error: '线上插件还是旧版本(需重启宿主加载新代码)' });
      }
      const r = mod.reloadBotplayExt(ns, file || undefined);
      const b2 = nsBot(ns);
      if (b2 && b2.cwd) audit(b2.cwd, { ev: 'botplay.ext-reload', ns, file: file || '(all)', ok: r.ok });
      writeJson(res, 200, r);
    } catch (e) { writeJson(res, 500, { ok: false, error: String((e && e.message) || e) }); }
  });

  // 「📄 查看源码」: 读模块文件原文(插件/宿主读不到时回落)
  route(ctx, 'GET', '/api/qqbot-settings/group/botplay-ext/source', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const ns = NSQ(u);
      const file = String(u.searchParams.get('file') || '').trim();
      if (!file) return writeJson(res, 400, { error: 'file 必填' });
      // 文件名安全校验(与插件侧 safeBotplayFileName 同款判据: 不许任何路径分隔符 → 防逃逸读任意文件)
      if (/[\\/]/.test(file) || file.includes('..') || !/^[A-Za-z0-9._@-]+$/.test(file)) {
        return writeJson(res, 400, { error: '文件名不合法' });
      }
      const b2 = nsBot(ns);
      const dataRoot = (b2 && b2.cfg && typeof b2.cfg.dataRoot === 'string' && b2.cfg.dataRoot) ? b2.cfg.dataRoot : ((b2 && b2.cwd) || '');
      if (!dataRoot) return writeJson(res, 400, { error: '找不到数据目录' });
      const p = join(dataRoot, '.qqbot-extensions', 'botplay', file);
      if (!existsSync(p)) return writeJson(res, 404, { error: '文件不存在: ' + p });
      const st = statSync(p);
      if (st.size > 512 * 1024) return writeJson(res, 400, { error: '文件过大(>512KB), 请直接用编辑器打开: ' + p });
      writeJson(res, 200, { ok: true, path: p, text: readFileSync(p, 'utf8') });
    } catch (e) { writeJson(res, 500, { ok: false, error: String((e && e.message) || e) }); }
  });

  /**
   * 给 AI 的"官方接口文档"指引(2026-10-05 主人定的最终形态)。
   *
   * 为什么给**链接**而不是随包塞一份本地文档镜像(这段是踩过两轮后的结论, 别再改回去):
   *   ① 本地镜像 4.2MB / 191 页, 塞进 npm 包会把包体积从 ~2.1MB 抬到 ~6MB —— 为了一个
   *      "给 AI 看一眼"的功能不值当;
   *   ② 之前一版还写过"运行时按包根解析本地路径" —— 能跑, 但那等于把**开发机/本包**的
   *      文件布局变成功能依赖: 换个装法(link/软链)、文档没被 files 带上, 功能就静默失效;
   *   ③ 官方文档是**权威且持续更新**的, 而 AI 自己能联网读页面 —— 给链接既省体积也更新鲜。
   * ⚠️ 这里只放"最该看的 3 个": 总入口 + interaction_create(按钮回调事件) + 互动回调 API。
   *   全量清单让 AI 从总入口自己爬, 不在提示词里堆(堆了也是噪音, 还吃 token)。
   */
  function apiV2DocLinks() {
    return [
      '── 官方接口文档（需要细节时自行查阅）──',
      '· 总入口：https://bot.q.qq.com/wiki/develop/api-v2/',
      '· 按钮交互事件 interaction_create（用户点击按钮时触发，本功能的核心事件）：',
      '  https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/interaction_create.html',
      '· 互动回调 API（PUT /interactions/{interaction_id}，回执 / 更新按钮状态用）：',
      '  https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/interactions_interaction_id.put.html',
    ];
  }

  /**
   * 给 AI 的"如何注册成 botplay 自定义事件"契约说明(纯文案, 与 features/botplay-ext.ts 的契约一一对应)。
   * ⚠️ 改契约时**两处都要改**(这里 + botplay-ext.ts 的类型与注释), 否则 AI 会按旧契约写出跑不起来的模块。
   */
  /**
   * botplay 自定义事件的契约正文 —— **已搬到 docs/botplay-contract.md**（可版本管理，改契约不用动本文件）。
   *
   * 2026-10-05 拆分：原来近 90 行契约硬编码在这里的字符串数组里，改一句话要翻 4000 行，
   *   也没法给人直接看 ⇒ 改为读 md；动态部分用占位符，运行时替换：
   *     {{EXT_DIR}}      模块目录（数据根下）
   *     {{EVENTS_FILE}}  事件登记文件
   *     {{NS}}           账号实例 id
   *   md 里 <!-- 开头的行是给人看的注释，拼接时剔除。
   *   ⚠️ 读不到（旧包/文件缺失）不报错，回落成一句可操作提示，保证「让 AI 写」仍可用。
   */
  function botplayContractLines(extDir, ns, eventsFile) {
    const dir = extDir || '{dataRoot}/.qqbot-extensions/botplay'
    const evFile = eventsFile || '{dataRoot}/botplay-events.json'
    try {
      const p = join(dirname(fileURLToPath(import.meta.url)), 'docs', 'botplay-contract.md')
      const raw = readFileSync(p, 'utf8')
      const txt = raw
        .split(/\r?\n/)
        .filter((l) => !l.trim().startsWith('<!--'))
        .join('\n')
        .replace(/\{\{EXT_DIR\}\}/g, dir)
        .replace(/\{\{EVENTS_FILE\}\}/g, evFile)
        .replace(/\{\{NS\}\}/g, String(ns || ''))
      const out = txt.split(/\n/)
      while (out.length && !out[out.length - 1].trim()) out.pop()
      if (out.length > 5) return out
    } catch { /* 读不到 → 回落 */ }
    return [
      '（契约文件 docs/botplay-contract.md 读取失败，请检查插件包是否完整）',
      `1) 模块文件放：${dir}/<文件名>.mjs（必须 .mjs/.js/.cjs）`,
      `4) 登记事件：在 ${evFile} 的 events 数组里加 { "id":"...", "name":"...", "file":"<文件名>.mjs" }`,
      '5) 改完在面板点「🔄 重载模块」即可生效（不用重启）。',
    ]
  }


  // ── 🤖「让 AI 写」自定义事件(2026-10-05 主人要求) ─────────────────────────
  // 面板输入需求 → 这里把「需求 + 接口文档索引 + 自定义事件契约 + 环境信息 + 要求」拼成一条消息,
  // 用**面板既有的"唤醒当前会话 AI"通道**(channel-tools.askAiToWriteBotplayEvent, 内部伪造一条
  // 用户消息直调 handleInbound —— 与「让ai写样例库」「定时任务到点」同一条路)发过去。
  // 为什么不新开渠道: 面板"代你发送/让ai写"已经是主人认可的交互姿势, 再开一条只会多一套要维护的语义。
  //
  // ⚠️ 两个诚实点(写进给 AI 的文案里, 免得它乱猜):
  //   ① 接口文档目录是**运行时按包根算出来的**(PKG_ROOT = 本文件所在目录), 不是写死的开发机路径 ——
  //      插件被别人 npm 装到任何 profile 下都对, 因为 docs/ 是随包发布的(见 package.json 的 files);
  //   ② appSecret 只报"已配置/未配置", 绝不把内容输出到会话里。
  route(ctx, 'POST', '/api/qqbot-settings/group/botplay-ext/let-ai-write', async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const ns = String((body && body.ns) || NS);
      const scope = String((body && body.scope) || 'group') === 'c2c' ? 'c2c' : 'group';
      const peerId = String((body && body.peerId) || '');
      const reqText = String((body && body.requirement) || '').trim();
      if (!reqText) return writeJson(res, 400, { ok: false, error: '请先在输入框里写你要的事件需求' });
      if (reqText.length > 4000) return writeJson(res, 400, { ok: false, error: '需求太长了(最多 4000 字)' });
      if (!peerId) return writeJson(res, 400, { ok: false, error: '当前会话不是 QQ 群/私聊(顶栏「当前会话」未命中) —— 请先切到与 bot 的群或私聊会话' });

      const bot = nsBot(ns);
      if (!bot) return writeJson(res, 400, { ok: false, error: '找不到该账号实例' });
      const dataRoot = (bot.cfg && typeof bot.cfg.dataRoot === 'string' && bot.cfg.dataRoot) ? bot.cfg.dataRoot : (bot.cwd || '');
      const extDir = dataRoot ? join(dataRoot, '.qqbot-extensions', 'botplay') : '';
      const eventsFile = dataRoot ? join(dataRoot, 'botplay-events.json') : '';

      // ── 环境信息(从既有配置读; 读不到就照降级写法) ──
      // value 来源与 /read 一致: patch 基线 + 自有存储覆盖(**自有存储优先**, 就是用户在设置页存的那份)
      let value = {};
      try {
        const base = viewOf(ctx.settings, bot.ns) || {};
        const own = readOwnSettings(bot.ns);
        // ★ Batch 2.7⑥：同 /read
        value = mergeDeepOne(base.value || {}, own);
      } catch { value = {}; }
      const appId = String(value.appId || (bot.cfg && bot.cfg.appId) || '').trim();
      const hasSecret = !!String(value.appSecret || (bot.cfg && bot.cfg.appSecret) || '').trim();
      const owners = (value.groupAdmin && Array.isArray(value.groupAdmin.owners) ? value.groupAdmin.owners : [])
        .map((x) => String(x)).filter(Boolean);
      const masterOpenid = owners.length ? owners[0] : '';

      const prompt = [
        '【botplay 自定义事件 · 写作请求】',
        reqText,
        '',
        '── 参考资料 ──',
        ...apiV2DocLinks(),
        '',
        '── 如何注册成 botplay 事件 ──',
        ...botplayContractLines(extDir, ns, eventsFile),
        '',
        '── 环境信息 ──',
        `bot appId: ${appId || '未配置'}`,
        `主人 openid: ${masterOpenid || '未配置'}`,
        // appSecret 绝不输出内容, 只报状态(主人明确要求)
        `appSecret: ${hasSecret ? '已配置（位置：设置 → QQ 机器人）' : '未配置'}`,
        `数据根 dataRoot: ${dataRoot || '未配置'}`,
        `事件登记文件: ${eventsFile || '未配置'}`,
        `当前会话: ${scope === 'group' ? '群' : '私聊'} ${peerId}`,
        '',
        '── 要求 ──',
        `请按上面的契约写一个可直接用的自定义事件模块（写进 ${extDir || '{dataRoot}/.qqbot-extensions/botplay'}），并在 botplay-events.json 里登记对应事件（id/name/file）。`,
        '写完自己核对一遍语法；可以用 /botplay 事件id 在群里发卡试一下, 或让主人去面板点「🔄 重载模块」后再发卡。',
      ].join('\n');

      const mod = await import('@zaofan/dsh-qqbot/channel-tools');
      if (typeof mod.setBotplayWritePrompt !== 'function' || typeof mod.askAiToWriteBotplayEvent !== 'function') {
        return writeJson(res, 500, { ok: false, error: '线上插件还是旧版本(需重启宿主加载新代码)' });
      }
      // 接口是纯数据参数(函数不能跨模块实例传值), 所以先用 setter 把提示词递过去
      mod.setBotplayWritePrompt(prompt);
      const r = await mod.askAiToWriteBotplayEvent(ns, scope, peerId);
      if (bot.cwd) audit(bot.cwd, { ev: 'botplay.let-ai-write', ns, scope, peerId, reqLen: reqText.length, ok: r.ok });
      writeJson(res, 200, r);
    } catch (e) { writeJson(res, 500, { ok: false, error: String((e && e.message) || e) }); }
  });

  // ── M3 群发任务队列(2026-09-10): 持久化状态机 draft→queued→sending→done, 二次确认, 可中止/撤回 ──
  // 数据: {dataRoot}/.qqbot/broadcast-tasks.json(broadcast.ts 管理); 推进由每次 list 请求驱动(串行, 天然限频)。
  // 路由: broadcast/create(草稿) → broadcast/confirm(二次确认后入队) → broadcast/list(推进+展示) →
  //       broadcast/cancel(中止) → broadcast/recall(撤回某目标已发消息)。
  async function broadcastMod() {
    return import('./dist/features/broadcast.js');
  }

  // 创建群发草稿 {ns?, type:'text'|'markdown', text, targets:[{scope,peerId,name?}]}
  route(ctx, 'POST', '/api/qqbot-settings/group/broadcast/create', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
    const text = String(body.text || '').trim();
    const targets = Array.isArray(body.targets) ? body.targets : [];
    // 卡片群发(2026-09-10 主人要求): type=card 时 text 为 markdown 正文, 另带 keyboard
    const wantCard = body.type === 'card';
    if (!text) return writeJson(res, 400, { error: wantCard ? 'markdown 必填' : 'text 必填' });
    if (text.length > (wantCard ? 8000 : 2000)) return writeJson(res, 400, { error: wantCard ? 'markdown 过长(最多 8000 字符)' : '文本过长(最多 2000 字符)' });
    // 卡片群发(2026-09-10 主人要求): type=card 时 text 为 markdown 正文, 另带 keyboard;
    // 优先用结构化 cardButtons 现生成(回调表+bpk: 键盘, 与 chat/send-card 同一套), 兼容直接给 keyboard
    let kb = wantCard && body.keyboard && body.keyboard.content && Array.isArray(body.keyboard.content.rows) ? body.keyboard : undefined;
    if (targets.length === 0) return writeJson(res, 400, { error: 'targets 至少一个(勾选群/私聊)' });
    if (targets.length > 200) return writeJson(res, 400, { error: '目标太多(最多 200)' });
    for (const t of targets) {
      if (!t || (t.scope !== 'group' && t.scope !== 'c2c') || !t.peerId) return writeJson(res, 400, { error: 'targets 每项需 scope(group|c2c)+peerId' });
    }
    try {
      const bot = nsBot(String(body.ns || ''));
      if (!bot) return writeJson(res, 400, { error: '找不到该账号实例(请先在账号页配置 appId/appSecret)' });
      // 结构化按钮 → 现生成回调表 + bpk: 键盘(与 chat/send-card 同一套; 群发各目标共用这张表)
      if (wantCard && !kb && Array.isArray(body.cardButtons) && body.cardButtons.length) {
        kb = buildCardKeyboardFromPairs(bot.cwd, body.cardButtons, { scope: 'group', targetId: '' });
      }
      const bm = await broadcastMod();
      const task = bm.createTask(bot.cwd, {
        type: wantCard ? 'card' : (body.type === 'markdown' ? 'markdown' : 'text'),
        content: text,
        keyboard: kb,
        targets: targets.map((t) => ({ scope: t.scope, peerId: t.peerId, name: t.name ? String(t.name) : undefined })),
        created_by: 'dock',
      });
      audit(bot.cwd, { ev: 'group.broadcast.create', ns: bot.id, task_id: task.task_id, targets: targets.length, type: wantCard ? 'card' : 'text' });
      writeJson(res, 200, { ok: true, task });
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });

  // 确认群发(二次确认后调用) {ns?, task_id}
  route(ctx, 'POST', '/api/qqbot-settings/group/broadcast/confirm', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
    const taskId = String(body.task_id || '');
    if (!taskId) return writeJson(res, 400, { error: 'task_id 必填' });
    try {
      const bot = nsBot(String(body.ns || ''));
      if (!bot) return writeJson(res, 400, { error: '找不到该账号实例' });
      const bm = await broadcastMod();
      const t = bm.confirmTask(bot.cwd, taskId);
      if (!t) return writeJson(res, 400, { error: '任务不存在' });
      if (t.state !== 'queued') return writeJson(res, 200, { ok: false, msg: `任务状态为 ${t.state}, 无法确认` });
      audit(bot.cwd, { ev: 'group.broadcast.confirm', ns: bot.id, task_id: taskId });
      writeJson(res, 200, { ok: true, task: t });
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });

  // 🗂 目标分组读写(2026-09-12): GET=读(供 client 加载/迁移), POST=整体写回(供 client 保存)。
  // 同 path 两个 method 必须合并成一次 route 注册(webServer 按 path 唯一, 分开注册会让整插件 effect 失败→全接口 404)。
  route(ctx, ['GET', 'POST'], '/api/qqbot-settings/group/target-groups', async (req, res) => {
    try {
      if (req.method === 'GET') {
        const u = new URL(req.url ?? '/', 'http://x');
        const bot = nsBot(NSQ(u));
        if (!bot) return writeJson(res, 400, { error: '找不到该账号实例' });
        return writeJson(res, 200, { ok: true, groups: readTargetGroupsJson(bot.cwd) });
      }
      const body = await readJsonBody(req);
      if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
      const bot = nsBot(String(body.ns || ''));
      if (!bot) return writeJson(res, 400, { error: '找不到该账号实例' });
      const groups = Array.isArray(body.groups) ? body.groups : [];
      writeTargetGroupsJson(bot.cwd, groups);
      audit(bot.cwd, { ev: 'group.target-groups.save', ns: bot.id, n: groups.length });
      writeJson(res, 200, { ok: true, groups });
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });

  // 群发任务列表(读时推进一个目标) {ns?}
  route(ctx, 'GET', '/api/qqbot-settings/group/broadcast/list', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const bot = nsBot(NSQ(u));
      if (!bot) return writeJson(res, 400, { error: '找不到该账号实例' });
      const bm = await broadcastMod();
      // ★ M16：尊重 ?noadvance=1 —— 仅查看任务列表时不触发实际发送
      if (u.searchParams.get('noadvance') !== '1') {
        // 推进一步: 找第一个 queued/sending 的任务推进(串行限频)
        const gc = await groupClientOf(NSQ(u));
        if (gc) {
          const tasks = bm.listTasks(bot.cwd);
          const active = tasks.find((t) => t.state === 'queued' || t.state === 'sending');
          if (active) await bm.advanceTask(bot.cwd, active.task_id, gc.client);
        }
      }
      const after = bm.listTasks(bot.cwd);
      writeJson(res, 200, { ok: true, tasks: after });
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });

  // 中止群发 {ns?, task_id}
  route(ctx, 'POST', '/api/qqbot-settings/group/broadcast/cancel', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
    const taskId = String(body.task_id || '');
    if (!taskId) return writeJson(res, 400, { error: 'task_id 必填' });
    try {
      const bot = nsBot(String(body.ns || ''));
      if (!bot) return writeJson(res, 400, { error: '找不到该账号实例' });
      const bm = await broadcastMod();
      const t = bm.cancelTask(bot.cwd, taskId, 'dock');
      if (!t) return writeJson(res, 400, { error: '任务不存在' });
      audit(bot.cwd, { ev: 'group.broadcast.cancel', ns: bot.id, task_id: taskId });
      writeJson(res, 200, { ok: true, task: t });
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });

  // 撤回群发中某目标已发的消息(2 分钟窗口) {ns?, task_id, peerId}
  route(ctx, 'POST', '/api/qqbot-settings/group/broadcast/recall', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
    const taskId = String(body.task_id || '');
    const peerId = String(body.peerId || '');
    if (!taskId || !peerId) return writeJson(res, 400, { error: 'task_id 与 peerId 必填' });
    try {
      const bot = nsBot(String(body.ns || ''));
      const gc = await groupClientOf(String(body.ns || ''));
      if (!bot || !gc) return writeJson(res, 400, { error: '找不到该账号实例' });
      const bm = await broadcastMod();
      const r = await bm.recallTaskMessage(bot.cwd, taskId, peerId, gc.client);
      audit(bot.cwd, { ev: 'group.broadcast.recall', ns: bot.id, task_id: taskId, peerId, ok: r.ok });
      writeJson(res, 200, r);
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });


  // 按"勾选目标"撤回最近一条广播消息(2026-09-12 主人要求): **不必知道 task_id** ——
  // 服务端自己在该目标的广播记录里找"最新的、已成功且带 message_id"的那条, 2 分钟窗口内撤回。
  // 存在意义: 主人只勾选了目标就该能撤, 不该被迫去任务列表里翻 task_id(那条路又长又容易看不见按钮)。
  route(ctx, 'POST', '/api/qqbot-settings/group/recall-last', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
    const targets = Array.isArray(body.targets) ? body.targets : [];
    if (targets.length === 0) return writeJson(res, 400, { error: 'targets 至少一个' });
    try {
      const bot = nsBot(String(body.ns || ''));
      const gc = await groupClientOf(String(body.ns || ''));
      if (!bot || !gc) return writeJson(res, 400, { error: '找不到该账号实例' });
      const bm = await broadcastMod();
      const tasks = bm.listTasks(bot.cwd).slice().sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
      const out = [];
      for (const t of targets) {
        const peerId = String((t && t.peerId) || '');
        if (!peerId) { out.push({ peerId: '', ok: false, err: '缺少 peerId' }); continue; }
        const hit = tasks.find((x) => x.results && x.results[peerId] && x.results[peerId].ok && x.results[peerId].message_id);
        if (!hit) { out.push({ peerId, ok: false, err: '该目标没有可撤回的广播消息(不是广播发的或没有 message_id)' }); continue; }
        const r = await bm.recallTaskMessage(bot.cwd, hit.task_id, peerId, gc.client);
        out.push({ peerId, ok: r.ok, err: r.err, message_id: r.message_id, task_id: hit.task_id });
        audit(bot.cwd, { ev: 'group.broadcast.recall-last', ns: bot.id, peerId, task_id: hit.task_id, ok: r.ok });
      }
      writeJson(res, 200, { ok: true, results: out });
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });


  // ── 悬浮球「💬 聊天视图」(2026-09-07): 读某 QQ 会话最近的入站/出站消息, 只读不建会话 ──
  // 会话事件结构(宿主 dsh-session): {type, seq, time, data}; user/message 的 data=消息体根(data.content),
  // assistant/message 的 data={turn,step,message:{role,content,…}}。只收这两型:
  //   · user/message   — 群友/对方发言(左气泡)。滤 source.kind='plugin'(runtime context/系统注入)与
  //                      伪造系统通知(入群申请/定时, 内容无 [当前时间 头); 剥「[当前时间 …]」头、
  //                      QQ 入站「[昵称 (openid)]」外壳、<@openid> 提及(换成群成员昵称)、尾部 (@you)、
  //                      长附件 URL(折叠成 [图片] 等)。面板代发(「用户代你发送: 」)标 tag=面板代发。
  //   · assistant/message — 机器人回复(右气泡)。只取 content 里 type=text 块; 纯思考/纯工具步(无正文)跳过。
  // chunk/tool-call/tool-result/step/turn/request 等一律不取 → 天然滤掉流式与工具噪声。
  // 分页: 事件 seq 全序(含 chunk 等), 倒扫快进后只保留聊天两型, 每页默认 50 条升序返回 + hasMore。
  function chatTextOf(blocks) {
    if (!Array.isArray(blocks)) return '';
    const parts = [];
    for (const b of blocks) if (b && b.type === 'text' && typeof b.text === 'string' && b.text) parts.push(b.text);
    return parts.join('\n').trim();
  }
  // ── 入站"块标记"在 dock 聊天视图里的解析（2026-09-15 起标记改短, 见插件 src/transport/markers.ts）──
  //   新标记: [引]…[/引] [当前] [历史]…[/历史] + 时间行 "[2026-09-15 周二 11:06]"（不再带"当前时间"四字）
  //   老标记: [Quoted message begins]…[ends] [Current message] [Chat history begins]/[ends] + "[当前时间 …]"
  //   ⚠️ **两套都要认**: 老会话里的历史消息是渲染时解析的, 只认新标记会让旧记录显示成一堆裸标记。
  const RE_TIME_HEAD = /^\s*\[(?:\d{4}-\d{2}-\d{2}\s[^\]]*|当前时间[^\]]*)\]\s*\r?\n?/;
  const isTimeHeadLine = (s) => /^\[(?:\d{4}-\d{2}-\d{2}\s|当前时间)/.test(s);
  //   ⚠️ 标记行一律**大小写不敏感**(老英文标记会被写成小写), 且老结束标记 `[Chat history ends]` **没有斜杠**。
  const RE_HIST_BEGIN_LINE = /^\[(?:历史|Chat history begins)\]$/i;
  const RE_HIST_END_LINE = /^\[\/?(?:历史|Chat history ends)\]$/i;
  const RE_CURRENT_LINE = /^\[(?:当前|Current message)\]$/i;
  const RE_QUOTE_BEGIN = /\[(?:引|Quoted message begins)\]/i;
  const RE_QUOTE_END = /\[\/(?:引|Quoted message ends)\]/i;
  const RE_CURRENT_ANY = /\[(?:当前|Current message)\]\s*/gi;
  // 历史块标记(新旧), 出现在正文里就整段抹掉 —— 内容已由 chatSplitHistoryBlock 拆成独立气泡
  const RE_HIST_MARK_ANY = /\[(?:\/?历史|\/?(?:Chat history begins|Chat history ends))\]/gi;
  // 这些词是**标记**不是昵称: 误当发送者时气泡会显示"历史"/"引用"(头像也跟着取错首字)
  const RE_MARKER_WORD = /^\/?(?:历|历史|当前|引|引用|图片聚合|图片已省略|消息号|Quoted message(?: begins| ends)?|Current message|Chat history(?: begins| ends)?)$/i;
  // ⚠️ 2026-10-01 修(主人 dock 聊天页截图暴露):
  //   原实现拿**整段 body.trim()** 去套"整行 == [历史]"的正则 → 对
  //   "[历史]\n[昵称] …\n[/历史]\n[当前]\n…" 永远不命中 → 历史打包分支形同虚设, 后果三连:
  //     ① tagM 把第一个方括号 `[历史]` 当成发送者 → 气泡发送者显示"历史"(头像"历");
  //     ② `[/历史]` 原样留在末尾(前端只认 [当前]/[引]…[/引], 不认它);
  //     ③ `[昵称] [图片: D:\…\x.gif]` 整行当正文 → 裸文本 + **本机绝对路径外泄**。
  //   改为**逐行**判定(老英文标记在行内任意位置也算)。
  const hasHistoryBlock = (s) => String(s || '').split(/\r?\n/).some((line) => {
    const t = line.trim();
    return RE_HIST_BEGIN_LINE.test(t) || /\[Chat history begins\]/i.test(t);
  });
  function chatPeelTimeHead(text) {
    // QQ 入站文本头形如 "[2026-09-15 周二 11:06]\n\n"（老版是 "[当前时间 2026-09-05 周六 19:08]"）, 整体剥掉
    return String(text || '').replace(RE_TIME_HEAD, '');
  }
  function chatDisplayClean(text, nameByMid) {
    let s = String(text || '');
    // <@openid> 提及 → @昵称(群成员表有则换名, 否则 @短id)
    s = s.replace(/<@([A-Za-z0-9_-]{6,})>/g, (all, id) => {
      const nm = (nameByMid && nameByMid.get && nameByMid.get(id)) || '';
      return nm ? ('@' + nm) : ('@' + id.slice(0, 6));
    });
    // 行尾 (@you) 等点名标记剥掉(那是给 LLM 的, QQ 界面不显示)
    s = s.replace(/\s*\(@you\)\s*$/, '');
    return s.trim();
  }
  const QQ_MEDIA_RE = /(?:multimedia\.nt\.qq\.com\.cn|multimedia\.qq\.com|qpic\.cn|qlogo\.cn)/i;
  const QQ_URL_RE = /https?:\/\/[^\s\]\)）]+/g;
  // 从聊天文本抽离 QQ 媒体 URL(图/附件直显用), 附件描述行整行吞掉; 返回 {text, images}
  // 面板代发媒体标记 "[MEDIA:类型|来源]": 网络图直接当图; 本机路径图/音频/视频转成 raw-media 直出 URL
  function chatMediaSrcToImg(kind, src) {
    const k = String(kind || '')
      .replace(/图片|img/gi, 'image').replace(/视频|video/gi, 'video')
      .replace(/语音|音频|voice/gi, 'voice').replace(/文件|file/gi, 'file');
    const s = String(src || '').trim();
    if (!s) return null;
    if (/^https?:\/\//i.test(s)) return { url: s, kind: k };
    if (k === 'image' || k === 'voice' || k === 'video') {
      return { url: '/api/qqbot-settings/chat/raw-media?p=' + encodeURIComponent(s), kind: k };
    }
    return null; // 本地文件类型不确定时不渲染, 保留文字
  }
  // 按扩展名判本机文件类型(整行本地路径的文本消息也能看图/播音频)
  function chatLocalExtKind(path) {
    const ext = String(path || '').split('?')[0].split('.').pop().toLowerCase();
    if (/^(jpe?g|png|gif|webp|bmp)$/.test(ext)) return 'image';
    if (/^(mp3|wav|ogg|opus|m4a|aac|amr|silk)$/.test(ext)) return 'voice';
    if (/^(mp4|webm|mov|m4v)$/.test(ext)) return 'video';
    return null;
  }
  // 来源短名(标注用): 路径/URL 尾段去 query
  function chatSrcShortName(src) {
    let s = String(src || '').trim();
    const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    if (i >= 0) s = s.slice(i + 1);
    return s.replace(/[?#].*$/, '') || src || '';
  }
  function chatLocalRawUrl(p) {
    return '/api/qqbot-settings/chat/raw-media?p=' + encodeURIComponent(p);
  }
  // ── 图片台账(兜底) ──────────────────────────────────────────────────────────
  // 格式与 dist/features/image-url-ledger.js 完全一致: `{表情包目录}/image-url-ledger.jsonl`,
  //   一行一条 {id,url,at}; 查表从后往前取最新的那条。上限 1000 条(写侧维护)。
  // ⚠️ 渲染链是同步的 → 这里自带一份**同步只读**实现(按 mtime+size 缓存), 不去 await 那个模块。
  const CHAT_LEDGER_NAME = 'image-url-ledger.jsonl';
  const chatLedgerCache = new Map();
  // `…\表情包\lib\candidate\x.jpg` → `…\表情包`(找不到 lib 段就退回上一级)
  function chatLedgerDirOf(imgPath) {
    const p = String(imgPath || '');
    const s = p.indexOf('\\') >= 0 ? '\\' : '/';
    const parts = p.split(/[\\/]/);
    const i = parts.lastIndexOf('lib');
    return i > 0 ? parts.slice(0, i).join(s) : dirname(p);
  }
  function chatLedgerEntry(dir) {
    const file = join(dir, CHAT_LEDGER_NAME);
    let key = 'missing';
    try { const st = statSync(file); key = st.mtimeMs + ':' + st.size; } catch (e) { /* 台账还没建 */ }
    const hit = chatLedgerCache.get(file);
    if (hit && hit.key === key) return hit;
    const index = new Map();
    const byUrl = new Map();
    try {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        const s = line.trim();
        if (!s) continue;
        try {
          const o = JSON.parse(s);
          if (o && o.id && o.url) {
            const idStr = String(o.id);
            const urlStr = String(o.url);
            index.set(idStr, urlStr); // 后出现的覆盖 = 最新链接
            byUrl.set(urlStr, idStr);
          }
        } catch (e) { /* 坏行跳过 */ }
      }
    } catch (e) { /* 没有台账文件 */ }
    const entry = { key, index, byUrl };
    chatLedgerCache.set(file, entry);
    if (chatLedgerCache.size > 32) {
      const oldest = chatLedgerCache.keys().next().value;
      if (oldest !== undefined) chatLedgerCache.delete(oldest);
    }
    return entry;
  }
  function chatLedgerIndex(dir) {
    return chatLedgerEntry(dir).index;
  }
  // 图片文件路径 → 台账里的 QQ 链接(查不到返回 '')
  function chatLedgerImageUrl(imgPath) {
    try {
      const id = chatSrcShortName(imgPath).replace(/\.[a-z0-9]{1,6}$/i, '');
      if (!id) return '';
      return chatLedgerIndex(chatLedgerDirOf(imgPath)).get(id) || '';
    } catch (e) { return ''; }
  }
  // 反向: QQ 链接 → { id, dir }（O(1) 反查）
  function chatLedgerDirs() {
    const dirs = new Set();
    for (const k of chatLedgerCache.keys()) dirs.add(dirname(k));
    try { const dd = getStickerStore().dataDir; if (dd) dirs.add(String(dd)); } catch (e) { /* 图库不可用 */ }
    return [...dirs];
  }
  function chatLedgerOfUrl(url) {
    const u = String(url || '');
    if (!/^https?:\/\//i.test(u)) return null;
    for (const dir of chatLedgerDirs()) {
      const id = chatLedgerEntry(dir).byUrl.get(u);
      if (id) return { id, dir };
    }
    return null;
  }
  // 图库 id → 同源缩略图接口(sticker-img 按 id 解析, 与所在层无关)
  function chatStickerImgUrl(id, stickerDir) {
    if (!id) return '';
    return '/api/qqbot-settings/sticker-img?id=' + encodeURIComponent(id)
      + (stickerDir ? '&dataDir=' + encodeURIComponent(stickerDir) : '');
  }
  // 图库里的真实路径: 文件名就是图库 id, 但**文件会搬层**(candidate→library→trash),
  //   消息里记的是"当时"的路径 → 这里问 store 拿当前路径(2026-09-13 主人实测的 [图加载失败] 就是这个)
  function chatStickerRealPath(imgPath) {
    try {
      const id = chatSrcShortName(imgPath).replace(/\.[a-z0-9]{1,6}$/i, '');
      if (!/^[0-9a-f]{6,}$/i.test(id)) return '';
      const dir = chatLedgerDirOf(imgPath);
      const store = getStickerStore(dir);
      if (!store || typeof store.get !== 'function' || !store.get(id)) return '';
      const p = typeof store.pathOf === 'function' ? store.pathOf(id) : '';
      return p && chatLocalFileExists(p) ? p : '';
    } catch (e) { return ''; }
  }
  function chatLocalFileExists(p) {
    try { return statSync(p).isFile(); } catch (e) { return false; }
  }
  // 附件行里的**本机目标**(2026-09-13 主人要求: dock 聊天界面图片要同时兼容 url 与本地路径/图库链接)
  //   背景: 入站消息的图片从 QQ 链接改成本地路径后(`- Image: 名 (1086×1448) → D:\…\a.jpg`),
  //   dock 里图片直接不显示了 —— 这里把本机目标转成同源直出 URL 给 <img> 用。
  //   支持三种: ① Windows 绝对路径 ② /api/qqbot-settings/... 本插件接口(含 sticker-img?id=)
  //   ③ 其它绝对路径(POSIX)。返回 { url, kind, name, fb } 或 null。
  //   顺序: ①图库查**当前真实路径**(搬层也能对上) ②文件不在 → 台账 QQ 链接 ③都不行 → 原路径(前端再兜)
  function chatLocalTargetOf(raw, hasVoiceCtx) {
    const l = String(raw || '');
    // 优先取 "→ " 之后到行尾(路径里可能有空格); 没有箭头就在行内找绝对路径
    const arrow = l.match(/→\s*([\s\S]+?)\s*$/);
    let cand = arrow ? arrow[1].trim() : '';
    if (!cand) {
      // 2026-10-01: `[图片: <本机路径>]` / `[File: <本机路径>]` 整行 —— 路径可能含空格,
      //   下面按空白截断的正则会切坏它, 所以先按"冒号后到右括号"整体取一次
      const br = l.match(/^\s*\[[^\]:：]+[:：]\s*([\s\S]+?)\s*\]\s*$/);
      if (br && /(?:[A-Za-z]:[\\/]|^\\\\|\/)/.test(br[1])) cand = br[1].trim();
    }
    if (!cand) {
      const m2 = l.match(/([A-Za-z]:[\\/][^\s]+)/);
      cand = m2 ? m2[1] : '';
    }
    if (!cand) return null;
    // ① 已经是本插件自己的接口路径 → 原样用(相对路径, 浏览器同源能取)
    if (/^\/api\/qqbot-settings\//i.test(cand)) {
      return { url: cand, kind: chatAttachmentKind(l, hasVoiceCtx, undefined) || 'image', name: chatSrcShortName(cand), fb: '' };
    }
    // ② 本机文件 → 先问图库拿**当前真实路径**(candidate→library 搬层后, 消息里那条路径已失效 ——
    //   主人实测的 [图加载失败] 就是这么来的), 文件真不在才退台账的 QQ 链接
    if (!/^[A-Za-z]:[\\/]/.test(cand) && !/^\\\\/.test(cand) && !cand.startsWith('/')) return null;
    const lk = chatLocalExtKind(cand) || chatAttachmentKind(l, hasVoiceCtx, undefined) || 'image';
    const realPath = chatStickerRealPath(cand);
    const usePath = realPath || cand;
    const alive = chatLocalFileExists(usePath);
    const qqUrl = chatLedgerImageUrl(cand) || chatLedgerImageUrl(usePath);
    const sid = (chatSrcShortName(cand).match(/^([0-9a-f]{6,})\.[a-z0-9]{1,6}$/i) || [])[1] || '';
    return {
      url: (!alive && qqUrl) ? qqUrl : chatLocalRawUrl(usePath),
      fb: alive ? (qqUrl || chatStickerImgUrl(sid, chatLedgerDirOf(usePath))) : '',
      kind: lk,
      name: chatSrcShortName(cand),
    };
  }
  // 附件行/URL 归属类型: 行内**显式类型标签**优先, 其次文件名/URL fname 扩展名, 最后行标签与上下文
  // ⚠️ 2026-09-10 根因修复(主人实测: "视频还是附件形式, 图片也变成附件了"):
  //   QQ 群聊里图片/视频的 content_type 实测可能是 `'file'`(不是 image/jpeg) —— 官方取值表:
  //   voice / image/jpeg|png|gif / video/mp4 / file(=群文件)。端上(media-kind.ts)已按
  //   MIME→扩展名→宽高→URL 特征(appid/orgfmt) 推断真实类型, 并以 `- Image: 名 → url` 注入 Layer 4。
  //   这里必须认这些**显式前缀**, 否则 `- File:` 会把图片/视频判成 📎 附件(图片不显示、视频不能播)。
  function chatAttachmentKind(line, hasVoiceCtx, defaultKind) {
    const l = String(line || '');
    // ① 显式类型标签(我方注入格式, 最权威)
    if (/^-\s*(?:Image|图片)\s*:/i.test(l) || /^\[(?:Image|图片)\s*:/i.test(l)) return 'image';
    if (/^-\s*(?:Video|视频)\s*:/i.test(l) || /^\[(?:Video|视频)\s*:/i.test(l)) return 'video';
    if (/^-\s*(?:Voice|语音|音频)\s*:/i.test(l) || /^\[(?:Voice|语音|音频)\s*:/i.test(l)) return 'voice';
    if (/^-\s*(?:File|文件)\s*:/i.test(l) || /^\[(?:File|文件)\s*:/i.test(l)) return 'file';
    // 从行内或 URL fname 参数取文件名
    let name = '';
    const fm = l.match(/fname=([^&\s]+)/);
    if (fm) { try { name = decodeURIComponent(fm[1]); } catch { name = fm[1]; } }
    const am = l.match(/\[Attachment:\s*([^\s\]]+)/i);
    if (am) name = am[1];
    const extM = name.match(/\.([a-z0-9]{2,5})$/i);
    const ext = extM ? extM[1].toLowerCase() : '';
    if (/^(ogg|amr|silk|mp3|wav|opus|m4a|aac)$/.test(ext) || /\[语音|\[音频|\[Voice message\]/i.test(l)) return 'voice';
    if (/^(jpe?g|png|gif|webp|bmp)$/.test(ext)) return 'image';
    if (/^(mp4|webm|mov|m4v)$/.test(ext)) return 'video';
    if (/^(zip|rar|7z|tar|gz|pdf|doc|docx|xls|xlsx|ppt|pptx|txt|csv|apk|exe|iso|json|md|html?|js|py|ts|xml)$/.test(ext)) return 'file';
    if (/\[文件:|\[File:|\[附件:|- File:|\bFile:/i.test(l)) return 'file';
    if (hasVoiceCtx) return 'voice';
    return defaultKind || 'image';
  }
  // 文件显示名: URL fname 参数解码优先, 否则路径尾名
  function chatFileDisplayName(u) {
    try { const q = new URL(u).searchParams.get('fname'); if (q) return decodeURIComponent(q); } catch { /* 继续 */ }
    return chatSrcShortName(u) || '文件';
  }
  function chatSplitMedia(text) {
    const images = [];
    const lines = String(text || '').split('\n');
    const out = [];
    // 语音消息上下文: 该条消息含 ASR/Voice message/语音标记 → 附件 URL 按音频渲染(可播放)
    const hasVoiceCtx = /- ASR:|\[Voice message\]|\[语音|\[音频|voice/i.test(String(text || ''));
    for (const line of lines) {
      const raw = line.trim();
      if (!raw) { out.push(''); continue; }
      // QQ 语音转文字: "- ASR: 内容" → 当消息正文保留
      if (/^- ASR:/i.test(raw)) { out.push(raw.replace(/^- ASR:\s*/i, '').trim()); continue; }
      // "[Voice message] 内容" → 剥壳当正文(与 ASR 重复时可留, dock 不丢文字)
      if (/^\[Voice message\]/i.test(raw)) { const vt = raw.replace(/^\[Voice message\]\s*/i, '').trim(); if (vt) out.push(vt); continue; }
      // 面板代发媒体标记(用户代发上下文格式): [MEDIA:图片|D:\…] / [MEDIA:图片|http…]
      const md = raw.match(/^\[MEDIA:([^\]|]+)\|([^\]]+)\]$/i);
      if (md) {
        const got = chatMediaSrcToImg(md[1], md[2]);
        const sn = chatSrcShortName(md[2]);
        if (got) {
          images.push({ url: got.url, kind: got.kind === 'image' ? 'image' : got.kind });
          const icon = got.kind === 'voice' ? '🎵' : got.kind === 'video' ? '🎬' : '📷';
          out.push(icon + ' ' + sn);
        } else {
          out.push('📎 ' + sn);
        }
        continue;
      }
      // 整行就是一个本机绝对路径(主人贴 <cwd>\a.jpg / a.mp3 文本) → 按扩展名转可看/可播
      const lp = raw.match(/^([A-Za-z]:[\\/].+)$/);
      if (lp) {
        const lk = chatLocalExtKind(lp[1]);
        if (lk) {
          const rp = chatStickerRealPath(lp[1]) || lp[1];  // 图库搬层也能对上当前路径
          const led = lk === 'image' ? chatLedgerImageUrl(lp[1]) : '';
          images.push({ url: chatLocalRawUrl(rp), kind: lk, fb: led });
          continue;
        }
      }
      // 附件描述行: "- Image: …" / "- Video: …" / "- Voice: …" / "- File: …" / "- Attachment URLs: …"
      //            / "[图片: …]" / "[视频: …]" / "[附件: …]" / "[Attachment: name -> …]" / Layer1 的英文标签行
      if (/^-\s*Attachment URLs:/i.test(raw) || /^-\s*(Image|Video|Voice|File)s?:/i.test(raw) || /^\[(图片|附件|文件|语音|视频|音频):/i.test(raw) || /^\[(Attachment|File|Image|Video):/i.test(raw)) {
        const urls = raw.match(QQ_URL_RE) || [];
        let got = 0;
        for (const u of urls) {
          const k = chatAttachmentKind(raw, hasVoiceCtx, undefined);
          // 图片/音频须是 QQ 媒体域; 文件(ftn.qq.com 等任意域)直接收
          // ⚠️ 图片带兜底: 这条链接以前被收进过图库 → 本地有文件, rkey 过期了也能显示(fb → sticker-img)
          const led = k === 'image' ? chatLedgerOfUrl(u) : null;
          const fb = led ? chatStickerImgUrl(led.id, led.dir) : '';
          if (k === 'file') { images.push({ url: u, kind: 'file', name: chatFileDisplayName(u) }); got++; }
          else if (QQ_MEDIA_RE.test(u)) { images.push({ url: u, kind: k, fb }); got++; }
        }
        if (!got) {
          // ⚠️ 2026-09-13 新增(主人实测: "web 界面出问题了/图片不显示了"): 目标可能是**本机路径**
          //   —— 图片入站改成给本地路径(`- Image: 名 (1086×1448) → D:\…\lib\candidate\x.jpg`)后,
          //   这里原来只认 http(s) URL, 于是图片被当成文本丢掉。现在转成同源直出 URL 正常显示。
          const lt = chatLocalTargetOf(raw, hasVoiceCtx);
          if (lt) {
            if (lt.kind === 'file') images.push({ url: lt.url, kind: 'file', name: lt.name || '文件', fb: lt.fb || '' });
            else images.push({ url: lt.url, kind: lt.kind, fb: lt.fb || '' });
            got += 1;
          }
        }
        if (!got) {
          // Layer 1 的英文描述行(`[Image: 名 800×600]` / `[Video: 名]` / `[File: 名 (1.2MB)]`)不含 URL,
          // 其媒体由 Layer 4 的 `- Image:/- Video:/- File:` 行承载 → 直接丢弃, 避免显示成
          // `📎 [Image: 名 800×600]` 这种丑文本(主人 2026-09-10 实测反馈)。
          if (/^\[(Image|Video|File):/i.test(raw)) continue;
          // 无 URL 的 File/附件描述行(如 "- File: a.zip (3.0MB)")→ 保留可读文本, 不给空占位
          const desc = raw
            .replace(/^-\s*File:\s*/i, '').replace(/^\[File:\s*/i, '')
            .replace(/^\[(图片|附件|文件|语音|视频|音频):\s*/i, '').trim().replace(/\]$/, '').trim();
          if (desc && !/^https?:/i.test(desc) && !/^Attachment\s*:/i.test(desc)) out.push('📎 ' + desc);
        }
        continue;
      }
      // 整行就是一个 QQ 媒体 URL(纯图片/音频消息体) → 当媒体(图片同样带本地兜底)
      const urls = raw.match(QQ_URL_RE) || [];
      if (urls.length === 1 && QQ_MEDIA_RE.test(raw) && raw === urls[0]) {
        const k1 = chatAttachmentKind(raw, hasVoiceCtx, 'image');
        const led1 = k1 === 'image' ? chatLedgerOfUrl(urls[0]) : null;
        images.push({ url: urls[0], kind: k1, fb: led1 ? chatStickerImgUrl(led1.id, led1.dir) : '' });
        continue;
      }
      // 普通行: 行内嵌的 QQ 媒体长 URL 抽走(防撑爆气泡), 其余保留
      if (urls.length) {
        let rest = raw;
        for (const u of urls) {
          if (QQ_MEDIA_RE.test(u)) {
            const k2 = chatAttachmentKind(raw, hasVoiceCtx, 'image');
            const led2 = k2 === 'image' ? chatLedgerOfUrl(u) : null;
            images.push({ url: u, kind: k2, fb: led2 ? chatStickerImgUrl(led2.id, led2.dir) : '' });
            rest = rest.split(u).join('');
          }
        }
        rest = rest.trim();
        if (rest) out.push(rest);
        continue;
      }
      out.push(raw);
    }
    // 去重保序
    // 去重: 同一 URL 在多行出现(描述行/标签行/Attachment 行)时保留最精确的类型
    // 权重: voice/video(扩展名实锤)=3 > image(图片扩展名)/file(标签/扩展名)=2 > 默认 image=1
    const kindW = (x) => {
      const k = typeof x === 'string' ? 'image' : ((x && x.kind) || 'image');
      if (k === 'voice' || k === 'video') return 3;
      if (k === 'file') return 2;
      return 2; // image(含默认)
    };
    const byUrl = new Map();
    for (const x of images) {
      const key = typeof x === 'string' ? x : (x && x.url);
      if (!key) continue;
      const prev = byUrl.get(key);
      if (!prev || kindW(x) >= kindW(prev)) byUrl.set(key, x);
    }
    const uniq = [...byUrl.values()];
    // 正文行去重(ASR 与 [Voice message] 常同文, 不重复显示)
    const rawLines = out.join('\n').split('\n');
    const textOut = rawLines.filter((l, i) => rawLines.indexOf(l) === i).join('\n').trim();
    return { text: textOut, images: uniq };
  }
  // 群延迟/冷却历史打包的分行器: [Chat history begins]…[Chat history ends] + [Current message]
  // 每行 "[昵称 (openid)] 内容" 开新气泡, 后续行并入该气泡; 系统提示段起截断(后面是给 LLM 的注入)
  /**
   * 解析入站发送者壳的**内层**文本 → { name, nick }，解析不出来返回 null。
   *
   * 要兼容的历史形态（改过三次，老会话里三种都还在）：
   *   ① `做早饭`                            —— 2026-09 初版
   *   ② `做早饭 #0913a`                      —— 2026-09-13 加短消息号
   *   ③ `做早饭 (FB3FB5B8A7B65973682C3CFEEEEFB14A)` —— 被 @ 时带 openid
   *   ④ `做早饭(群昵称:这是昵称) #0913a`      —— 2026-11-13 加群名片（本次）
   *
   * ⚠️ ④ 里**带冒号**，所以老那套「含冒号的方括号一律当附件标记」的判据必须放到
   *    名片解析**之后**，否则新格式整个漏判 → dock 聊天页整行当正文显示（主人 2026-11-13 截图）。
   */
  function chatParseSenderTag(inner) {
    let s = String(inner == null ? '' : inner).trim();
    if (!s) return null;
    // 尾：` #短号`（短号是 4~8 位字母数字，见 msg-index.ts）
    s = s.replace(/\s*#[A-Za-z0-9_-]{2,16}\s*$/, '').trim();
    // 尾：` (openid)`（老格式的 id 段）
    s = s.replace(/\s*\([A-Za-z0-9_-]{6,}\)\s*$/, '').trim();
    // 群名片后缀 `(群昵称:xxx)`
    const m = /^(.*?)\(群昵称[:：](.*)\)$/s.exec(s);
    if (m && m[1].trim()) return { name: m[1].trim(), nick: String(m[2] || '').trim() };
    if (!s) return null;
    // 老判据：含冒号的一律不当昵称（`[图片: url]` / `[文件: 名]` 这类附件标记）
    if (s.includes(':') || s.includes('：')) return null;
    return { name: s, nick: '' };
  }

  /**
   * 剥掉消息正文外层的「冒号 + 双引号」（2026-11-17 主人换消息格式的配套）。
   *
   *   新格式：`[发送者 #短号]: "正文"`
   *   标签剥完剩 `:"正文"` —— 冒号和双引号是**程序加的定界符**，不该显示给用户。
   *
   * ⚠️ 跨行消息的结尾引号在**最后一行**，所以必须在整段拼完之后剥，不能逐行处理。
   */
  function chatStripBodyWrap(raw) {
    const x = String(raw == null ? '' : raw);
    // ★ 2026-11-17 CodeRabbit（第二轮）：**按「前缀 / 正文 / 尾巴」三段切**，不要整串当正文。
    //
    //   为什么不能只判开头：一条消息剥掉标签之后，正文前后都可能挂着别的东西 ——
    //     · 前面：引用块占位符（\u0000Q<n>\u0000）、附件媒体元数据行（`- Image: …`）
    //     · 后面：历史分段路径的 pendingMeta（媒体元数据排在正文之后）
    //   只匹配「整串以 `: "` 开头」会全部漏掉；只剥开头引号又会把闭引号留在中间。
    //
    //   现在：第一个 `: "` 定位正文起点，**最后一个** `"` 定位终点，中间才是正文，
    //   前后两段原样保留。
    //
    //   ⚠️ 找不到定界符就原样返回 —— 旧记录 `[Alice] "你好"` / `[Alice] :D`
    //      一个字符都不动（它们本来就没有外壳）。
    const i = x.indexOf(': "');
    if (i < 0) return x.trim();
    const j = x.lastIndexOf('"');
    if (j <= i + 2) return x.trim();   // 只有开引号没闭合（被截断）→ 不动
    const head = x.slice(0, i);        // 引用占位符 / 附件元数据
    const body = x.slice(i + 3, j);    // ← 真正的正文
    const tail = x.slice(j + 1);       // pendingMeta 等尾巴
    return (head + body + tail).trim();
  }
  /** 气泡上显示的名字：有群名片且与账号名不同才追加 */
  function chatSenderLabel(info) {
    if (!info) return '';
    const n = String(info.name || '').trim();
    const k = String(info.nick || '').trim();
    return (k && k !== n) ? n + '(群昵称:' + k + ')' : n;
  }
  function chatSplitHistoryBlock(body) {
    const out = [];
    let cur = null;
    // ⚠️ 2026-09-10 修复(主人实测: 当前消息的语音被挂到了上一条历史消息上):
    //   Layer 4 的媒体元数据行(`- Attachment URLs:` / `- File:` …)排在 `[Current message]` 之后、
    //   带昵称的当前消息之前 —— 原逻辑"无昵称行并入上一个气泡"会把它算到上一条历史消息头上。
    //   改为: 这类 `- ` 开头的元数据行先暂存(pendingMeta), 等下一个带昵称的消息出现时归属它
    //   (即"元数据行属于它下面那条消息"), 找不到归属时才丢弃。
    let pendingMeta = [];
    const flush = () => {
      if (cur) {
        const t = chatStripBodyWrap(cur.lines.join('\n').trim());   // ★ 2026-11-17 剥掉 `: "正文"` 的外层
        out.push({ sender: cur.sender, text: t });
      }
      cur = null;
    };
    for (const line of String(body || '').split('\n')) {
      const s = line.trim();
      if (!s) continue;
      // ⚠️ 2026-10-01 修（主人实测："当前消息引用的消息显示给上一个人了"）：
      //   `[当前]` 是**分段点** —— 它之前属于历史（该收尾结算），之后的"引用块 + 正文"才是当前消息。
      //   原来这里直接 continue 不 flush，导致当前消息的 `[引]…[/引]` 被并进**上一条历史消息**里
      //   （于是界面上引用块挂在别人气泡上）。
      if (RE_CURRENT_LINE.test(s)) { flush(); continue; }
      if (RE_HIST_BEGIN_LINE.test(s) || RE_HIST_END_LINE.test(s) || isTimeHeadLine(s)) continue;
      if (/^\[系统提示\]/.test(s)) { flush(); return out; } // 系统注入段, 之后都不属于群聊内容
      // 媒体元数据行: 暂存, 等归属给下面那条带昵称的消息
      // (Layer 4 现输出 `- Image:/- Video:/- Voice:/- File:` 单数前缀, 此处一并覆盖)
      if (/^-\s*(Attachment URLs|Files?|Images?|ASR|Voices?|Videos?)\s*[:：]/i.test(s)) { pendingMeta.push(s); continue; }
      // 2026-09-12 适配(token 瘦身后历史行变成 "[昵称]"): id 段设为**可选**, 老格式 "[昵称 (openid)]" 仍认;
      // 同时排除含冒号的方括号(如 "[图片: url]"), 免得把附件标记当成发送者。
      const m = s.match(/^\[([^\]\n]+)\](.*)$/);
      // ⚠️ 2026-10-01 修（主人实测：dock 聊天界面冒出个叫「引」的人发消息）：
      //   `[引]` / `[/引]` / `[引用]` 是**块标记**而不是昵称壳 —— 命中它们时不能开新气泡，
      //   要当普通行并入当前段（真昵称在后面几行，交给 chatPolishOne 去找）。
      //   与 chatPolishOne 的 RE_MARKER_WORD 同款防御，此处之前漏了。
      // ★ 2026-11-13：解析交给 chatParseSenderTag（兼容 `(群昵称:xxx)` 与 `#短号` 尾巴）。
      const nickInfo = m ? chatParseSenderTag(m[1]) : null;
      const isNick = !!(nickInfo && nickInfo.name && !RE_MARKER_WORD.test(nickInfo.name));
      if (isNick) {
        const shown = chatSenderLabel(nickInfo);
        // ⚠️ 2026-10-01：当前消息的引用块会先形成一个 sender 为空的段 —— 紧随的 [昵称] 行要**接管**它
        //   （引用块 + 正文同属一条消息），否则引用块会独立成一个没有名字的气泡。
        if (cur && !cur.sender) {
          cur.sender = shown;
          cur.lines.push(...[m[2].trim(), ...pendingMeta].filter(Boolean));
        } else {
          flush();
          cur = { sender: shown, lines: [m[2].trim(), ...pendingMeta].filter(Boolean) };
        }
        pendingMeta = [];
      }
      else { if (cur) cur.lines.push(...pendingMeta, s); else { flush(); cur = { sender: '', lines: [...pendingMeta, s] }; } pendingMeta = []; }
    }
    flush();
    return out;
  }
  // 单条/子条通用清洗: 去 [Current message] 标记、引用块折叠、提取昵称标签、剥 [系统提示]、
  // 去提及/@you、抽离 QQ 媒体 URL。返回 { sender, mm:{text,images} }
  function chatPolishOne(body, fallbackSender, nameByMid) {
    let sender = fallbackSender;
    let b = String(body || '');
    b = b.replace(RE_CURRENT_ANY, ' ');
    // 2026-10-01: 历史块标记(新旧)先抹掉 —— 内容已被 chatSplitHistoryBlock 拆成独立气泡,
    //   残留标记会被下面的 tagM 当发送者(气泡显示"历史"), 也会在末尾显示成裸文本
    b = b.replace(RE_HIST_MARK_ANY, ' ');
    // 2026-10-01: 引用块**不再折叠成 `[引用]`**(v0.8.0 的老做法) —— 前端 chatRenderText 本来就有
    //   `[引]…[/引]` 的引用气泡样式(左边框+灰底), 折叠后原文丢失、只剩一个裸方括号,
    //   还会被下面的昵称提取当成发送者(气泡显示"引用")。这里先"摘出来占位",
    //   等昵称壳剥完再原样放回; 超长截断(被引用的原文可能有几百字)。
    const quotes = [];
    b = b.replace(new RegExp(`${RE_QUOTE_BEGIN.source}\\s*([\\s\\S]*?)\\s*${RE_QUOTE_END.source}`, 'g'), (_all, inner) => {
      const q = String(inner || '').trim();
      quotes.push('[引]' + (q.length > 300 ? q.slice(0, 300) + '…' : q) + '[/引]');
      return '\u0000Q' + (quotes.length - 1) + '\u0000';
    });
    // 2026-09-12 适配: "[昵称]" 与 "[昵称 (openid)]" 都认; 排除含冒号的方括号(附件标记)
    // 2026-10-01: **标记词**(`[引]`/`[历史]`/`[当前]`…)不算昵称, 跳过它继续往后找真昵称
    // ★ 2026-11-13: 正则放宽成"方括号里连续文本", 具体形态交给 chatParseSenderTag ——
    //   否则 `[做早饭(群昵称:这是昵称) #111310s]` 因为含冒号匹配不到, 整行漏进正文。
    const reTag = /\[([^\]\n]+)\]/g;
    let tmm;
    while ((tmm = reTag.exec(b)) !== null) {
      const info = chatParseSenderTag(tmm[1]);
      if (!info || !info.name) continue;
      if (RE_MARKER_WORD.test(info.name)) continue;
      sender = chatSenderLabel(info);
      b = b.replace(tmm[0], '');
      b = chatStripBodyWrap(b);   // ★ 2026-11-17 剥掉 `: "正文"` 的外层
      break;
    }
    if (quotes.length) b = b.replace(/\u0000Q(\d+)\u0000/g, (_all, i) => quotes[Number(i)] || '');
    const sysIdx = b.indexOf('[系统提示]');
    if (sysIdx >= 0) b = b.slice(0, sysIdx).replace(/\s*$/, '');
    const mm = chatSplitMedia(chatDisplayClean(b, nameByMid));
    return { sender, mm };
  }
  // 🔍 临时诊断已移除（2026-10-04）：
  //   原来会把含媒体标记的入站原文落盘到 ~/.dsh/qqbot-chat-raw.jsonl，
  //   注释里明明写着"主人验收通过后删除"，结果一直忘了删 —— 实测已经攒到 5.5 MB ✗
  //   核对 Layer1/Layer4 注入格式的需求早已过去，这里删掉，C 盘少一份垃圾。
  // 解码一条会话事件为聊天条目(群打包会展开成多条); 非聊天事件/噪声返回 null
  function chatDecodeEvent(ev, scope, nameByMid, fallbackSender) {
    if (!ev || typeof ev.type !== 'string') return null;
    const data = ev.data && typeof ev.data === 'object' ? ev.data : {};
    const time = typeof ev.time === 'number' ? ev.time : 0;
    if (ev.type === 'user/message') {
      const src = data.source && typeof data.source === 'object' ? data.source : {};
      // ⚠️ 2026-10-01 修(主人截图: 整段 `<system-reminder>` 系统提示词漏进了 dock 聊天界面):
      //   `user/message` 在 dsh 会话里**不只承载真人发言** —— 插件/宿主的运行时注入也走它:
      //     · 固定通道规则 + 群守则 → source.kind `qqbot:group-rules`(session-manager 拼的 <system-reminder>)
      //     · QQ 审批提醒            → source.kind `plugin:qqbot-approval`
      //     · 上下文压缩检查点        → source.kind `compact-checkpoint`
      //     · 其它插件/扩展工具       → source.kind `plugin:<name>`
      //   原实现只挡了 `kind === 'plugin'`(还是会话格式 V4 已废弃的写法) → 以上全漏。
      //   真人发言的 kind 是 `user`; 这里按"插件自有 kind 前缀"黑名单 + 内容特征双保险。
      const srcKind = typeof src.kind === 'string' ? src.kind : '';
      if (srcKind === 'plugin' || srcKind.startsWith('plugin:') || srcKind.startsWith('qqbot:') || srcKind === 'compact-checkpoint') return null;
      const raw0 = chatTextOf(data.content);
      if (!raw0) return null;
      // 兜底: 运行时上下文(user-role 快照)一律包在 <system-reminder> 里 → 不是对方说的话, 不进聊天视图
      if (/^\s*<system-reminder>/.test(raw0)) return null;
      const raw = chatPeelTimeHead(raw0);
      const isRelay = /^用户代你发送: /.test(raw);
      // 后台任务/面板大文件完成通知([系统] 后台任务…)→ 显示为 bot 侧气泡并打来源标; 其余系统注入滤掉
      const isBg = /^\[系统\]\s*后台任务/.test(raw0);
      // 伪造/系统注入(无时间头且非 web 直聊): 入群申请/定时 → 滤(QQ 里并没有这句话)
      if (!isTimeHeadLine(raw0) && !src.rpcId) {
        if (/^\[(入群申请|定时|到点)/.test(raw0)) return null;
        if (/^\[系统\]/.test(raw0) && !isBg) return null;
      }
      const isWeb = !!src.rpcId; // web 直聊(同一会话, 主人手打)
      let sender = fallbackSender;
      let body = raw;
      if (isRelay) body = body.replace(/^用户代你发送:\s*/, '');
      if (isBg) body = body.replace(/^\[系统\]\s*/, '');
      // 群延迟/冷却历史打包: [历史]…[/历史] + [当前]（老标记 [Chat history begins]…[ends] + [Current message]）
      // 历史段里每条都是真实发生过的群消息 → 逐条拆成独立气泡(不裁不丢), 返回多条
      if (hasHistoryBlock(body)) {
        const parts = chatSplitHistoryBlock(body);
        const out = [];
        for (const p of parts) {
          const polished = chatPolishOne(p.text, p.sender || fallbackSender, nameByMid);
          if (!polished.mm.text && polished.mm.images.length === 0) continue;
          out.push({ seq: ev.seq, time, dir: 'in', sender: polished.sender || '', text: polished.mm.text, images: polished.mm.images, tag: '' });
        }
        return out.length ? out : null;
      }
      // 普通单条(去标记/剥昵称壳/剥系统提示/抽媒体)
      const polished = chatPolishOne(body, sender, nameByMid);
      sender = polished.sender;
      const mm = polished.mm;
      if (!mm.text && mm.images.length === 0) return null;
      // 面板代发/后台任务完成 = bot 侧事实 → 右气泡 + 来源标(面板代发 / 后台任务)
      return {
        seq: ev.seq, time,
        dir: (isRelay || isBg) ? 'out' : 'in',
        sender: isBg ? '' : (sender || ''),
        text: mm.text,
        images: mm.images,
        tag: isBg ? '后台任务' : (isRelay ? '面板代发' : (isWeb ? 'Web' : '')),
      };
    }
    if (ev.type === 'assistant/message') {
      const msg = data.message && typeof data.message === 'object' ? data.message : null;
      if (!msg) return null;
      const text0 = chatTextOf(msg.content);
      if (!text0) return null; // 纯思考/纯工具步(没对群友说话)跳过
      const text = chatDisplayClean(text0, nameByMid);
      const mm = chatSplitMedia(text);
      if (!mm.text && mm.images.length === 0) return null;
      return { seq: ev.seq, time, dir: 'out', sender: '', text: mm.text, images: mm.images, tag: '' };
    }
    return null;
  }
  // GET /chat/history?ns&scope&peerId&beforeSeq&limit —— 聊天视图数据源
  route(ctx, 'GET', '/api/qqbot-settings/chat/history', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const ns = String(u.searchParams.get('ns') || '').trim() || undefined;
      const scope = String(u.searchParams.get('scope') || '').trim();
      const peerId = String(u.searchParams.get('peerId') || '').trim();
      if (scope !== 'group' && scope !== 'c2c') return writeJson(res, 400, { error: 'scope 必须为 group|c2c' });
      if (!peerId) return writeJson(res, 400, { error: 'peerId 必填' });
      const limit = Math.max(1, Math.min(200, Math.round(Number(u.searchParams.get('limit'))) || 50));
      // ★ 4.5③：诊断探针只在 ?debug=1 时跑（面板正常翻页不需要）
      const wantDebug = u.searchParams.get('debug') === '1';
      const _bStr = u.searchParams.get('beforeSeq');
      const bRaw = (_bStr === null || _bStr === '') ? NaN : Number(_bStr);   // 同理：空串/缺失不能当 0
      const beforeSeq = Number.isFinite(bRaw) && bRaw > 0 ? Math.floor(bRaw) : undefined;
      // 2026-10-01 新增 afterSeq：**往后取更新的消息**（dock 聊天页滚轮增量刷新用 ——
      //   只 append 新气泡，不重绘不闪、不跳滚动位置）。与 beforeSeq 互斥：给了 afterSeq 就正扫。
      // ⚠️ 2026-10-04 修复（主人实测：dock 聊天页永远只显示最旧那批，一直以为数据没加载）：
      //   Number(null) === 0！参数【不存在】时 searchParams.get() 返回 null，
      //   原来的 `aRaw >= 0` 于是成立 ⇒ afterSeq=0 ⇒ 走进【正扫】分支，
      //   从 seq=1 开始往前捞 ⇒ 捞到的全是最早的历史（表现：停在几天前，怎么刷新都一样）✗
      //   必须先判"参数是否真的存在"，缺失就送 NaN（→ undefined → 走倒扫）。
      const _aStr = u.searchParams.get('afterSeq');
      const aRaw = (_aStr === null || _aStr === '') ? NaN : Number(_aStr);
      const afterSeq = Number.isFinite(aRaw) && aRaw >= 0 ? Math.floor(aRaw) : undefined;
      let bot = nsBot(ns);
      if (!bot) return writeJson(res, 400, { error: '找不到该账号实例(请先在账号页配置 appId/appSecret)' });
      const reg = await import('./dist/features/session-registry.js');
      let rec = typeof reg.findRecordByPeerWeb === 'function'
        ? reg.findRecordByPeerWeb(String(ns || ''), scope, peerId) : undefined;
            // ⚠️ 2026-10-04 修复（主人实测：dock 聊天页只显示到几天前的最旧消息）：
      //   原实现兜底默认值硬编码 'im-qqbot'；多 bot 场景（主人在用 im-qqbot-2）会去查**另一个实例**，
      //   拿到那个实例里的过期会话记录 ⇒ 聊天停在很久以前（实际活跃会话在别的实例）。
      //   现在：按 ns 查不到就**遍历所有实例**，挑 seq 最大（= 最新）的那个。
      if ((!rec || !rec.agent) && typeof reg.listPeerRecordsWeb === 'function') {
        try {
          const cands = reg.listPeerRecordsWeb(scope, peerId) || [];
          if (cands.length) {
            cands.sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0));
            rec = cands[0];
            const b2 = nsBot(rec.ns);
            if (b2) bot = b2;
          }
        } catch { /* 兜底失败按原样走 */ }
      }
      if (!rec || !rec.agent) {
        return writeJson(res, 200, { ok: true, code: 'no-session', items: [], hasMore: false, msg: '该目标暂无活跃会话' });
      }
      const agent = rec.agent;
      const sess = agent && (agent.session || (agent.ctx && agent.ctx.session));
      if (!sess || typeof sess.seq !== 'number') {
        return writeJson(res, 200, { ok: true, code: 'no-session', items: [], hasMore: false, msg: '会话未就绪' });
      }
      const snap = typeof sess.snapshotEvents === 'function' ? sess.snapshotEvents.bind(sess) : undefined;
      // 名字映射: c2c 用台账兜底 sender; group 读群成员表把 <@openid> 换成昵称
      const dataDir = join(bot.cwd, '表情包');
      const ledger = chatLedgerNames(dataDir);
      const nameByMid = new Map();
      if (scope === 'group') {
        try {
          const lm = await import('./dist/features/chat-ledger.js');
          const mems = (lm.readGroupMembers && lm.readGroupMembers(dataDir, peerId)) || [];
          for (const m of mems) if (m && m.mid && m.name) nameByMid.set(m.mid, m.name);
        } catch { /* 无成员表不阻断 */ }
      }
      const fallbackSender = scope === 'c2c' ? ((ledger.get('c2c:' + peerId) || {}).name || '') : '';
      // 尾部倒扫: 默认从最新一条事件 seq 往前; beforeSeq=加载更早(beforeSeq 之前的)
      const items = [];
      const STEP = 200;   // 2026-10-04: 500 → 200（主人实测大跨度区间取不到数据，小步更容易落进有效区）
      const diagScan = wantDebug ? [] : null;   // 🔍 临时诊断：每轮扫了哪个 seq 区间、拿到几条
        let reachedEnd = false;
      if (afterSeq !== undefined) {
        // ★ 正扫：从 afterSeq+1 扫到最新（升序）—— 只取"比前端已有的更新"的那批
        const top = Math.max(0, sess.seq - 1);
        let low = afterSeq + 1;
        while (low <= top && items.length < limit) {
          const hi = Math.min(top, low + STEP - 1);
          let evs = [];
          if (snap) { try { evs = snap(low, hi + 1) || []; } catch { evs = []; } }
          if (!evs.length) { const all = sess.events; if (Array.isArray(all) && all.length && all.length > low) evs = all.slice(low, hi + 1); }
          for (const ev of evs) {
            const got = chatDecodeEvent(ev, scope, nameByMid, fallbackSender);
            if (got) {
              if (Array.isArray(got)) { for (const g of got) items.push(g); }
              else items.push(got);
            }
            if (items.length >= limit) break;
          }
          low = hi + 1;
        }
        reachedEnd = low > top;
      } else {
      let high = beforeSeq !== undefined ? Math.max(0, beforeSeq - 1) : Math.max(0, sess.seq - 1);
      while (high >= 0 && items.length < limit) {
        const low = Math.max(0, high - STEP + 1);
        let evs = [];
        if (snap) { try { evs = snap(low, high + 1) || []; } catch { evs = []; } }
        // 🔍 2026-10-04 临时诊断：记录每一轮"扫了哪个 seq 区间、拿到几条"
        //   主人实测"只显示 9/21 最旧那批"，而单点探针 snap(seq-5,seq) 却能拿到最新 ⇒
        //   怀疑 snapshotEvents 对大跨度区间返回空。这里把每轮的实况记下来，一眼可辨。
        try {
          if (diagScan && diagScan.length < 12) diagScan.push({ low, hi: high + 1, got: evs.length })
        } catch { /* ignore */ }
        if (!evs.length) { const all = sess.events; if (Array.isArray(all) && all.length && all.length > low) evs = all.slice(low, high + 1); }
        for (let i = evs.length - 1; i >= 0; i--) {
          const got = chatDecodeEvent(evs[i], scope, nameByMid, fallbackSender);
          if (got) {
            if (Array.isArray(got)) { for (const g of got) items.push(g); } // 群打包历史 → 多条
            else items.push(got);
          }
          if (items.length >= limit) { reachedEnd = !(i > 0 || low > 0); break; }
        }
        if (items.length >= limit) break;
        if (low === 0) { reachedEnd = true; break; }
        high = low - 1;
      }
      }
      // ⚠️ 2026-09-10 修复(主人实测"同一批次的历史消息会倒序"):
      //   原为 items.reverse() —— 倒扫时同一打包块([Chat history begins]…[Chat history ends])
      //   拆出的多条共用同一个 ev.seq, 块内本就是旧→新; 整体 reverse 会把"块内顺序"也翻反,
      //   表现为"整批之间顺序对、批内倒序"。
      //   改为: 按 seq 分块 → 块间倒序(旧→新), 块内保持原顺序。
      if (afterSeq === undefined) {
        const blocks = [];
        for (const it of items) {
          const last = blocks[blocks.length - 1];
          if (last && last.seq === it.seq) last.arr.push(it);
          else blocks.push({ seq: it.seq, arr: [it] });
        }
        blocks.reverse();
        items.length = 0;
        for (const b of blocks) for (const one of b.arr) items.push(one);
      }
      // QQ 媒体域的语音 URL → 经 /chat/voice-play 转 mp3 播放(浏览器解不了 SILK)
      for (const it of items) {
        if (!Array.isArray(it.images)) continue;
        for (const m of it.images) {
          if (m && typeof m === 'object' && m.kind === 'voice' && typeof m.url === 'string'
            && /^https?:/i.test(m.url) && QQ_MEDIA_RE.test(m.url)) {
            m.url = '/api/qqbot-settings/chat/voice-play?u=' + encodeURIComponent(m.url);
          }
        }
      }
      // 群图片/附件消息不带昵称壳 → 用之前最近一条有名字的群友文本消息推断发送者(只影响展示)
      {
        let prev = '';
        for (const it of items) {
          if (it.dir === 'in') {
            if (!it.sender && it.tag !== 'Web') it.sender = prev;
            if (it.text && it.tag !== 'Web') prev = it.sender;
          }
        }
      }
      // 🔍 2026-10-04 临时诊断（主人实测"聊天页只显示最旧的 9/21，刷新也一样"）：
      //   把"后端到底扫到了哪"直接回给前端，免得再靠猜。定位完可删。
      // 🔍 窗口探针：snapshotEvents 到底能往前回溯多少（主人实测单点可读、大跨度读空）
      // ★ 4.5③：诊断探针（4 次窗口快照 + 5 条事件回放 + 一大坨字段）**只在 ?debug=1 时跑**。
      //   面板正常翻历史根本不需要这些，原来每次翻页都白算一遍（会话越长越贵）。
      let diag = null
      if (wantDebug) {
        let winProbe = null
        try {
          const _w = (n) => { try { return snap ? (snap(Math.max(0, sess.seq - n), sess.seq) || []).length : -1 } catch (e) { return -1 } }
          winProbe = { w100: _w(100), w500: _w(500), w2000: _w(2000), w5000: _w(5000) }
        } catch (e) { winProbe = String((e && e.message) || e) }
        try {
          const _all = Array.isArray(sess.events) ? sess.events : null
          let _probe = null
          try {
            const _a = snap ? (snap(Math.max(0, sess.seq - 5), sess.seq) || []) : []
            _probe = { len: _a.length, last3: _a.slice(-3).map((e) => (e && e.type) || '?') }
          } catch (e) { _probe = 'ERR ' + String((e && e.message) || e) }
          diag = {
            sessionId: rec && rec.sessionId ? String(rec.sessionId) : '',
            seq: sess.seq,
            eventsLen: _all ? _all.length : -1,
            snapProbe: _probe,
            query: { scope, peerId, beforeSeq: beforeSeq === undefined ? null : beforeSeq, afterSeq: afterSeq === undefined ? null : afterSeq, limit },
            got: items.length,
            firstText: items.length ? String(items[0].text || '').slice(0, 40) : '',
            lastText: items.length ? String(items[items.length - 1].text || '').slice(0, 40) : '',
            reachedEnd,
            scan: diagScan,
            win: winProbe,
          }
        } catch (e) { diag = { err: String((e && e.message) || e) } }
      }
      writeJson(res, 200, { ok: true, items, hasMore: !reachedEnd, tailSeq: sess.seq, debug: diag });
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });

  // 面板富媒体发送: dock 聊天输入框 bbcode [MEDIA:kind|src] → 以机器人身份向群/私聊发富媒体。
  // src = http(s) 网络图/文件, 或本机绝对路径(D:\xxx\a.jpg)。复用 agentCtx 的
  // qqChannel.sender.sendMedia(与通道 send_media 工具同一咽喉, 含表情包闸门/撤回记账)。
  let hostBgSeq = 0; // dock 面板大文件后台任务序号(与通道工具后台任务同款语义)
  route(ctx, 'POST', '/api/qqbot-settings/chat/media', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
    const scope = String(body.scope || '');
    const peerId = String(body.peerId || '').trim();
    const kind = String(body.kind || '');
    const url = String(body.url || '').trim();
    const localPath = String(body.localPath || '').trim();
    if (scope !== 'group' && scope !== 'c2c') return writeJson(res, 400, { error: 'scope 必须为 group|c2c' });
    if (!peerId) return writeJson(res, 400, { error: 'peerId 必填' });
    if (!['image', 'video', 'voice', 'file'].includes(kind)) return writeJson(res, 400, { error: 'kind 必须为 image|video|voice|file' });
    const isUrl = /^https?:\/\//i.test(url);
    if (!isUrl && !localPath) return writeJson(res, 400, { error: 'url(http 链接) 或 localPath(本机路径) 至少给一个' });
    if (localPath) {
      // 本机直读: 面板和宿主同机, 文件存在才发(防手误/路径注入)
      try {
        const st = statSync(localPath);
        if (!st.isFile()) return writeJson(res, 200, { ok: false, msg: '本地文件不存在或不是文件: ' + localPath });
        if (st.size <= 0) return writeJson(res, 200, { ok: false, msg: '本地文件为空(0 字节)' });
      } catch {
        return writeJson(res, 200, { ok: false, msg: '读不到本地文件: ' + localPath + '(确认路径存在)' });
      }
    }
    const ns = String(body.ns || 'im-qqbot').trim();
    const kindLbl = kind === 'image' ? '图片' : kind === 'video' ? '视频' : kind === 'voice' ? '语音' : '文件';
    try {
      const reg = await import('./dist/features/session-registry.js');
      const rec = typeof reg.findRecordByPeerWeb === 'function' ? reg.findRecordByPeerWeb(ns, scope, peerId) : undefined;
      const aCtx = rec && rec.agent && (rec.agent.ctx || (rec.agent).agentCtx);
      const ch = aCtx && typeof aCtx.get === 'function' ? aCtx.get('qqChannel') : undefined;
      const mgrFallback = !ch && typeof reg.getManagerByNs === 'function' ? reg.getManagerByNs(ns) : undefined;
      const sm = (ch && ch.sender && typeof ch.sender.sendMedia === 'function')
        ? ch.sender
        : (mgrFallback && mgrFallback.sender && typeof mgrFallback.sender.sendMedia === 'function' ? mgrFallback.sender : undefined);
      if (!sm) return writeJson(res, 200, { ok: false, msg: rec ? '机器人通道未就绪(给该目标发条消息后再试)' : '该目标暂无活跃会话(让机器人先聊过几句)' });
      const srcDesc = localPath ? localPath : url.slice(0, 120);
      // 本地大文件(≥5MB): 后台异步发送(分片耗时), 立即返回; 完成/失败往会话写 [系统] 后台任务通知(dock 可见+来源标)
      let localSize = 0;
      if (localPath) { try { localSize = statSync(localPath).size; } catch { localSize = 0; } }
      const FILE_ASYNC_MIN = 5 * 1024 * 1024;
      if (localPath && localSize >= FILE_ASYNC_MIN) {
        const seq = ++hostBgSeq;
        const fname = localPath.split(/[\\/]/).pop() || 'file';
        const fnameClean = String(fname).split('?')[0];
        const doSend = () => sm.sendMedia({ scope, targetId: peerId }, kind, { localPath });
        void (async () => {
          let okNote = '成功';
          try {
            await doSend();
            if (body.insertContext === true) {
              try {
                const relayText = String(body.relayText || '').slice(0, 500) || localPath;
                await appendUserRelayToPeer(ns, scope, peerId, '[MEDIA:' + kindLbl + '|' + relayText + ']');
              } catch { /* 上下文写入失败不影响发送结果提示 */ }
            }
          } catch (e) {
            okNote = '失败: ' + String((e && e.message) || e).slice(0, 120);
            const bot2 = nsBot(ns || undefined);
            if (bot2 && bot2.cwd) audit(bot2.cwd, { ev: 'chat.media.bg', ns, scope, peerId, kind, src: srcDesc, ok: false, error: okNote });
          }
          await appendNoticeToPeer(ns, scope, peerId, '[系统] 后台任务 #' + seq + ' ' + (okNote === '成功' ? ('完成: 已发送 ' + fnameClean + '(' + Math.round(localSize / 1048576 * 10) / 10 + 'MB)。') : ('失败: ' + okNote)));
        })();
        const bot0 = nsBot(ns || undefined);
        if (bot0 && bot0.cwd) audit(bot0.cwd, { ev: 'chat.media.bg-start', ns, scope, peerId, kind, src: srcDesc, size: localSize });
        return writeJson(res, 200, { ok: true, msg: '📤 大文件已提交后台任务 #' + seq + '(' + Math.round(localSize / 1048576 * 10) / 10 + 'MB), 分片上传中… 完成后会有通知', id: undefined });
      }
      const r = await sm.sendMedia({ scope, targetId: peerId }, kind, localPath ? { localPath } : { url });
      const bot = nsBot(ns || undefined);
      if (bot && bot.cwd) audit(bot.cwd, { ev: 'chat.media', ns, scope, peerId, kind, src: srcDesc, ok: true });
      // 与文本发送一致: insertContext=true → 往该会话写「用户代你发送: …」模拟消息(web 流/dock 可见, 不唤醒不开回合)
      // 文本用 [MEDIA:类型|来源] 结构化 → dock 能渲染本地上传图, bot 上下文也知道发了哪个来源
      let ctxNote = '';
      if (body.insertContext === true) {
        const relayText = String(body.relayText || '').slice(0, 500);
        const inner = relayText || srcDesc || kindLbl;
        const why = await appendUserRelayToPeer(ns, scope, peerId, '[MEDIA:' + kindLbl + '|' + inner + ']').catch(() => 'failed');
        if (why) { if (bot && bot.cwd) audit(bot.cwd, { ev: 'chat.media.relay-skip', ns, reason: why }); ctxNote = ' (' + (WHY_MAP[why] || why) + ')'; }
        else ctxNote = ' (已记入上下文)';
      }
      writeJson(res, 200, { ok: true, msg: '已发送' + kindLbl + ' ✓' + ctxNote, id: r && r.id });
    } catch (e) {
      const msg = String((e && e.message) || e);
      const bot = nsBot(ns || undefined);
      if (bot && bot.cwd) audit(bot.cwd, { ev: 'chat.media', ns, scope, peerId, kind, src: localPath || url.slice(0, 120), ok: false, error: msg });
      writeJson(res, 200, { ok: false, msg: '发送失败: ' + msg });
    }
  });

  // 面板文件选择器后端(大文件流式版): dock 📎 选中的任意大小文件直接以 octet-stream body 上传,
  // 流式写盘(不占内存上限 readJsonBody 的 8MB), 落 cwd/.qqbot/dock-uploads → client 插 [MEDIA:kind|path]。
  // 参数走 query: ns(账号实例), ext(扩展名); body = 原始文件字节。
  route(ctx, 'POST', '/api/qqbot-settings/chat/upload-raw', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const bot = nsBot(String(u.searchParams.get('ns') || '').trim() || undefined);
      if (!bot || !bot.cwd) return writeJson(res, 400, { error: '找不到该账号实例(请先在账号页配置 appId/appSecret)' });
      let ext = String(u.searchParams.get('ext') || '').replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 6);
      if (!ext) ext = 'bin';
      const dir = join(bot.cwd, '.qqbot', 'dock-uploads');
      mkdirSync(dir, { recursive: true });
      const name = 'up' + Date.now() + '-' + Math.floor(Math.random() * 1e6) + '.' + ext;
      const target = join(dir, name);
      const ws = createWriteStream(target);
      const MAX = 300 * 1024 * 1024;
      let size = 0;
      let failed = null;
      try {
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAX) { failed = 'too large(>300MB)'; break; }
          if (!ws.write(chunk)) await new Promise((r) => ws.once('drain', r));
        }
      } catch (e) {
        failed = String((e && e.message) || e);
      }
      await new Promise((r) => ws.end(r));
      if (failed || size <= 0) {
        try { rmSync(target, { force: true }); } catch { /* 忽略 */ }
        return writeJson(res, failed ? 413 : 400, { error: failed || '空文件' });
      }
      writeJson(res, 200, { ok: true, path: target, size });
    } catch (e) {
      writeJson(res, 500, { error: String((e && e.message) || e) });
    }
  });

  // dock 本地图片直出(渲染用户代发/本地上传图): 读本机文件回 bytes。
  // 仅本机同源可访问(route fence); <img> 不能跨域读取内容, 只作图片预览用。
  route(ctx, 'GET', '/api/qqbot-settings/chat/raw-media', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const p = String(u.searchParams.get('p') || '').trim();
      if (!p) return writeJson(res, 400, { error: 'p 必填' });
      const st = statSync(p);
      if (!st.isFile()) return writeJson(res, 404, { error: 'file not found' });
      if (st.size > 200 * 1024 * 1024) return writeJson(res, 413, { error: 'too large(>200MB)' });
      const ext = extname(p).slice(1).toLowerCase();
      const AUDIO = { ogg: 'audio/ogg', opus: 'audio/ogg', mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', amr: 'audio/amr', silk: 'audio/silk', webm: 'audio/webm' };
      const VIDEO = { mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/mp4' };
      const type = MIME[ext] || AUDIO[ext] || VIDEO[ext] || 'application/octet-stream';
      // 支持 Range(视频/音频拖动播放需要): bytes=a-b
      let start = 0;
      let end = st.size - 1;
      let status = 200;
      const range = req.headers && req.headers.range;
      if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(String(range));
        if (m) {
          const s1 = m[1] === '' ? undefined : parseInt(m[1], 10);
          const e1 = m[2] === '' ? undefined : parseInt(m[2], 10);
          if (s1 !== undefined && s1 < st.size) start = s1;
          if (e1 !== undefined && e1 < st.size) end = e1;
          if (end < start) end = Math.min(start + 1024 * 1024, st.size - 1);
          status = 206;
        }
      }
      const len = end - start + 1;
      const headers = {
        'content-type': type,
        'content-length': len,
        'cache-control': 'no-store',
        'accept-ranges': 'bytes',
      };
      if (status === 206) headers['content-range'] = 'bytes ' + start + '-' + end + '/' + st.size;
      // ★ Batch 3.5：0 字节文件单独放行 —— `end = size-1 = -1` 会让 createReadStream 抛 RangeError。
      if (st.size === 0) {
        res.writeHead(200, { 'content-type': type, 'content-length': 0, 'cache-control': 'no-store' });
        res.end();
        return;
      }
      // ★ 评审 Minor：**写响应头之前**先确认文件可读 —— 普通文件可能"元数据可读、内容不可读"。
      //   否则 createReadStream 异步打开失败时只能 destroy，调用方看到的是连接中断而不是 JSON 错误。
      try {
        await access(p, fsConstants.R_OK);
      } catch (e) {
        const code = (e && e.code === 'ENOENT') ? 404 : 403;
        writeJson(res, code, { error: '无法读取文件: ' + String((e && e.message) || e) });
        return;
      }
      // ★ 评审 Minor：`await` 期间客户端可能已断开（close 事件早于下面注册的监听器）——
      //   这时再建流会留下一个暂停的流 + 打开的 FD。先确认响应仍然有效。
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, headers);
      // ★ Batch 3.5：改**流式**（原来 `readSync` 整块读进内存 —— 200MB 视频直接吃满堆，
      //   而且同步读会阻塞事件循环，心跳/其它面板请求一起卡）。
      const stream = createReadStream(p, { start, end });
      // 客户端拖动进度条 / 关页面会中止响应 → 必须销毁流，否则 Windows 上 FD 泄漏、文件被锁死
      res.on('close', () => { try { stream.destroy(); } catch { /* ignore */ } });
      stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
      stream.pipe(res);
    } catch (e) {
      writeJson(res, 404, { error: String((e && e.message) || e) });
    }
  });

  // dock QQ 语音播放: 下载 SILK → 纯 JS(silk-wasm + lamejs-fixed)转 mp3 → 返回(带磁盘缓存)。
  // 零系统依赖(不依赖 ffmpeg/外部工具), 通用插件可直接打包; 浏览器播放 mp3 兼容性最好。
  route(ctx, 'GET', '/api/qqbot-settings/chat/voice-play', async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const src = String(u.searchParams.get('u') || '').trim();
      if (!/^https?:\/\//i.test(src) || !QQ_MEDIA_RE.test(src)) return writeJson(res, 400, { error: 'u 必须为 QQ 媒体 URL' });
      const bot = nsBot(undefined);
      const cacheDir = join((bot && bot.cwd) || homedir(), '.qqbot', 'voice-cache');
      mkdirSync(cacheDir, { recursive: true });
      const key = createHash('sha256').update(src).digest('hex');
      const cf = join(cacheDir, key + '.mp3');
      if (!existsSync(cf)) {
        const resp = await fetch(src, { headers: { 'user-agent': 'Mozilla/5.0' } });
        if (!resp.ok) return writeJson(res, 502, { error: '语音下载失败(HTTP ' + resp.status + ')' });
        const buf = Buffer.from(await resp.arrayBuffer());
        const mod = await import('./voice-convert.mjs');
        if (!mod.isSilk(buf)) return writeJson(res, 415, { error: '该语音非 SILK 格式(QQ 语音均为 SILK)' });
        const { mp3 } = await mod.silkToMp3(buf);
        try { writeFileSync(cf, mp3); } catch { /* 缓存失败不影响播放 */ }
      }
      const mp3 = readFileSync(cf);
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': mp3.length, 'cache-control': 'public, max-age=86400' });
      res.end(mp3);
    } catch (e) {
      writeJson(res, 500, { error: String((e && e.message) || e) });
    }
  });

const WHY_MAP = { busy: '目标会话回合活跃,已等待至回合结束仍超时(跳过注入)', 'no-session': '未找到该群/私聊的活跃会话', 'no-msg': '构造消息失败', failed: '写入失败' };

  // 安全闸(兜底用): 目标会话 LLM 回合活跃(turn/start 已开、turn/end 未闭合——覆盖思考中/流式输出/工具执行)
  // 时禁止外部往该会话插入任何消息(含模拟用户消息), 防止把正在生成的回合流搞乱(曾因此写坏会话)。
  // 与 QQ 插件入站逻辑(debounce.ts 的 turnActive 排队)一致: 活跃时【等待回合结束】再插入, 而非跳过。
  // ⚠️ 只作 waitTurnIdle 的兜底轮询: 它回看最近 3000 条事件找 turn/start..turn/end(曾用 400 太小,
  // 长回合流式/tool 事件一多就漏判"空闲"导致插进 tool_calls↔tool_result 中间, INVALID_REQUEST)。
  // 查不到则放行(append 自身有 reenter 兜底)。
  function sessionTurnActive(sess) {
    try {
      const seq = typeof sess?.seq === 'number' ? sess.seq : -1;
      if (seq <= 0 || typeof sess.snapshotEvents !== 'function') return false;
      const tail = sess.snapshotEvents(Math.max(0, seq - 3000), seq);
      let lastStart = -1;
      let lastEnd = -1;
      for (const ev of tail) {
        if (ev.type === 'turn/start') lastStart = ev.seq;
        else if (ev.type === 'turn/end') lastEnd = ev.seq;
      }
      return lastStart > lastEnd;
    } catch { return false; }
  }

  /**
   * 等目标会话 LLM 回合结束再返回。
   * 主路径: 宿主 agent.whenIdle()(权威: 空闲立即返回、回合活跃时等 turn/end —— 与入群通知
   * safeAppendUserMessage 同款)。⚠️ 不能先用 sessionTurnActive 当第一判断: 它只回看 400 条事件,
   * 长回合(流式/tool 事件多)时窗口内查不到 turn/start 会误判"空闲", 正是历史事故的漏网点。
   * 超时(60s, 防 turn/end 丢失卡死)或宿主无 whenIdle → 回落 800ms 轮询, 仍超时返回 false。
   */
  const TURN_WAIT_MS = 60_000;
  async function waitTurnIdle(agent, sess) {
    // ① 权威: whenIdle —— 回合空闲立即 resolve; 活跃时等 turn/end 后再 resolve
    if (agent && typeof agent.whenIdle === 'function') {
      let idle = false;
      // ★ 4.5④：`Promise.race` 的裸写法会让超时 timer **一直挂着**（正常返回后还要等满
      //   TURN_WAIT_MS 才释放）。这里 race 结束后统一 clearTimeout。
      let timer = null;
      // ★ 4.5（第三版修正）：**只调一次 whenIdle()** ——
      //   原来这里挂一次 catch、Promise.race 里又调一次：若 whenIdle() 每次返回新 Promise，
      //   不仅白挂两份监听，进 race 的那份超时后 reject 依然会触发 UnhandledPromiseRejection。
      let idleP = null;
      try { idleP = agent.whenIdle(); } catch (e) { idleP = null; }
      if (idleP && typeof idleP.catch === "function") { try { void idleP.catch(() => {}); } catch (e) { /* ignore */ } }
      try {
        await Promise.race([
          (idleP || Promise.resolve()).then(() => { idle = true; }),
          new Promise((r) => { timer = setTimeout(r, TURN_WAIT_MS); }),
        ]);
      } catch { /* whenIdle 异常按未空闲处理 */ } finally {
        if (timer) clearTimeout(timer);
      }
      if (idle) return true;
    }
    // ② 兜底轮询: 与 QQ 入站 debounce 排队同款(800ms 重查, 等 turn/end), 超 60s 放弃
    if (sess && typeof sess.snapshotEvents === 'function') {
      const t0 = Date.now();
      for (;;) {
        if (!sessionTurnActive(sess)) return true;
        if (Date.now() - t0 >= TURN_WAIT_MS) return false;
        await new Promise((r) => setTimeout(r, 800));
      }
    }
    return true; // 无检测能力 → 放行(append 自身有 reenter 兜底)
  }

  // ── 线B(用户代发/后台通知 → 插入上下文)异步队列(2026-09-09) ──
  // 与 QQ 入站 debounce 排队同款语义: **先收下消息立即返回, 不阻塞任何 HTTP 请求/事件**,
  // 回合活跃时攒在 per-peer 队列里, 回合结束后(whenIdle/turnActive=false)再逐条 append。
  // 避免把 dock 发送请求挂在 waitTurnIdle 上 60s+(曾导致"第二条消息发不出去")。
  //
  // 性能护栏:
  //  - 队列按 peer 分 key, 单 peer 上限 RELAY_QUEUE_MAX(超限丢最老), 防止内存无限膨胀;
  //  - 队列空即删 key(不残留); drain 有 in-flight 去重, 同 key 不并发重复消费;
  //  - 等待靠 whenIdle 事件驱动(回合结束才 resolve, 不空转); 兜底 800ms 轮询只在无 whenIdle 时用;
  //  - waitTurnIdle 自身 60s 超时防 turn/end 丢失卡死, 超时该条放弃(不硬塞坏记录)。
  const RELAY_QUEUE_MAX = 200;
  const relayQueues = new Map(); // key = ns|scope|peerId → [{ ns, scope, peerId, kind:'relay'|'notice', text }]
  const relayDraining = new Set(); // 正在 drain 的 key(防同 key 并发重复消费)

  function relayQueueKey(ns, scope, peerId) { return ns + '|' + scope + '|' + peerId; }

  /** 入队一条待写上下文的消息(立即返回; 后台 drain 回合结束后落盘) */
  function enqueueRelayWrite(ns, scope, peerId, kind, text) {
    const key = relayQueueKey(ns, scope, peerId);
    let q = relayQueues.get(key);
    if (!q) { q = []; relayQueues.set(key, q); }
    if (q.length >= RELAY_QUEUE_MAX) q.shift(); // 防内存膨胀: 超限丢最老
    q.push({ ns, scope, peerId, kind, text });
    void drainRelayQueue(key);
  }

  /** 后台串行消费某 peer 的待写队列。
   *  - 单条 busy(回合卡死/超时): 保留队列并 break, 等下次入队再触发 drain 重试 —— 防整个队列
   *    逐条各等 60s 超时空挂; 回合只是暂时活跃(正常结束)时下条入队即重试成功。
   *  - 单条 fail(no-session / no-msg / append 异常): 丢弃该条, 继续下一条。 */
  async function drainRelayQueue(key) {
    if (relayDraining.has(key)) return;
    relayDraining.add(key);
    try {
      for (;;) {
        const q = relayQueues.get(key);
        const item = q && q[0];
        if (!item) { relayQueues.delete(key); break; } // 队列空 → 删 key, 不残留
        let st = 'fail';
        try {
          st = await appendOneRelayItem(item);
        } catch { st = 'fail'; }
        if (st === 'busy') break; // 回合长时间卡死: 保留剩余队列, 下条入队再重试(不空挂)
        q.shift();
        if (st === 'fail') {
          // 写失败(no-session / no-msg / append 异常): 不阻塞队列, 丢弃并继续
          try {
            const { bots } = parsePatch();
            const bot = bots.find((b) => b.id === item.ns);
            if (bot && bot.cwd) audit(bot.cwd, { ev: 'relay.drain-skip', ns: item.ns, scope: item.scope, peerId: item.peerId, kind: item.kind, reason: 'drain-failed' });
          } catch { /* audit 失败不阻断 */ }
        }
      }
    } finally {
      relayDraining.delete(key);
    }
  }

  /** 等回合结束 + 把单条消息 append 进会话(不唤醒、不开回合)。返回 'ok' | 'busy' | 'fail' */
  async function appendOneRelayItem({ ns, scope, peerId, kind, text }) {
    const reg = await import('./dist/features/session-registry.js');
    let rec = typeof reg.findRecordByPeerWeb === 'function' ? reg.findRecordByPeerWeb(ns, scope, peerId) : undefined;
    // 活跃表 miss(会话被 idle 回收/未建立)→ 与入群申请通知/定时任务同款: getOrCreate 恢复/重建会话(不开回合),
    // 保证 log 存在能 append(否则 findRecordByPeerWeb 永远 no-session, QQ 发出但 web 流无痕)。
    if (!rec && typeof reg.getOrCreateByPeerWeb === 'function') {
      try { rec = await reg.getOrCreateByPeerWeb(ns, scope, peerId, 'master'); } catch { /* 恢复失败按 no-session 走 */ }
    }
    if (!rec || !rec.agent) return 'fail';
    const agent = rec.agent;
    const sess = agent && (agent.session || (agent.ctx && agent.ctx.session));
    const appendFn = sess && typeof sess.append === 'function' ? sess.append.bind(sess) : undefined;
    if (!appendFn) return 'fail';
    // 🔒 等 LLM 回合结束(与 QQ 入站排队同款; 超时=busy 由 drain 保留重试)
    if (!(await waitTurnIdle(agent, sess))) return 'busy';
    if (kind === 'relay') {
      // 用户代发: 文本以「用户代你发送: 」开头(只进 web 流, QQ 收到干净原文); 主人下次真人消息
      // 开回合时该 user/message 作为历史被 deriveMessages 组装进上下文 → bot 自然看到"主人代我发了这句"。
      const llm = await import('@deepseek-ai/dsh-llm');
      const relayText = `用户代你发送: ${text}`;
      const msg = llm.createUserMessage
        ? llm.createUserMessage({ content: [{ type: 'text', text: relayText }], source: { kind: 'user' } })
        : undefined;
      if (!msg) return 'fail';
      // 与 agent-loop turn()/入群申请通知同款: user/message 的 data 就是消息体本身(不包 message 层)。
      appendFn('user/message', msg, { surfaceOp: 'append' });
    } else {
      // 后台任务结果通知(与通道工具 bgSend notifySession 同款形状: source kind user, 文本 [系统] 后台任务…)
      appendFn('user/message', {
        id: 'bg-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e9).toString(36),
        role: 'user',
        content: [{ type: 'text', text: String(text || '') }],
        source: { kind: 'user' },
      }, { surfaceOp: 'append' });
    }
    return 'ok';
  }

  // 线B 入口: 用户代发→插入上下文(入队即返回, 不阻塞请求)
  async function appendUserRelayToPeer(ns, scope, peerId, text) {
    enqueueRelayWrite(ns, scope, peerId, 'relay', text);
    return null; // 已入队; 实际写入由后台 drain 在回合结束后完成
  }

  // 后台任务结果通知写回会话(入队即返回, 不阻塞请求)
  async function appendNoticeToPeer(ns, scope, peerId, text) {
    enqueueRelayWrite(ns, scope, peerId, 'notice', text);
    return true;
  }

  // 入群申请红点汇总(悬浮球 dock 用): 先查 30s 缓存再读盘，缓存未命中时限流并发拉取
  route(ctx, 'GET', '/api/qqbot-settings/group/join-summary', async (_req, res) => {
    try {
      const { bots } = parsePatch();
      const cache = (globalThis.__qqsJoinSummaryCache = globalThis.__qqsJoinSummaryCache || new Map());
      const out = [];
      for (const bot of bots) {
        bot.cfg = mergeOwnIntoCfg(bot.cfg || {}, bot.cfg?.settingsNs || bot.id);
        if (bot.disabled || !bot.cfg?.appId || !bot.cfg?.appSecret) continue;
        try {
          const ns = bot.id;
          const hit = cache.get(ns);
          if (hit && Date.now() - hit.at < 30000) {
            out.push({ ns, pending: hit.pending });
            continue;
          }
          const root = String(bot.cfg.dataRoot || '').trim() || String(bot.cwd || '');
          const reg = readGroupsJson(root);
          const pendM = readPendingJson(root);
          const gids = new Set([...Object.keys(reg), ...Object.keys(pendM)]);
          try {
            const st = getStickerStore(join(root, '表情包'));
            for (const o of knownChatsLinesOf(st.dataDir)) {
              if (o && o.scope === 'group' && typeof o.id === 'string' && o.id) gids.add(o.id);
            }
          } catch { /* 无台账 */ }
          let pending = 0;
          try {
            const gc = await groupClientOf(ns);
            if (gc) {
              const nowMs = Date.now();
              const liveGids = [...gids].filter((gid) => {
                if (!gid) return false;
                const dk = `${ns || 'default'}:${gid}`;
                const deadAt = DEAD_GROUP_CACHE.get(dk);
                if (!deadAt || nowMs - deadAt >= 24 * 3600_000) return true;
                const regLast = reg[gid] && typeof reg[gid].lastAt === 'number' ? reg[gid].lastAt : 0;
                if (regLast > deadAt) {
                  DEAD_GROUP_CACHE.delete(dk);
                  return true;
                }
                return false;
              });
              const CONC = 5;
              for (let i = 0; i < liveGids.length; i += CONC) {
                const slice = liveGids.slice(i, i + CONC);
                const results = await Promise.all(slice.map(async (gid) => {
                  try {
                    const r = await gc.client.listJoinRequests(gid);
                    return (r.ok && Array.isArray(r.data?.list)) ? r.data.list.length : 0;
                  } catch { return 0; }
                }));
                for (const n of results) pending += n;
              }
            }
          } catch { /* 实例异常按 0 处理 */ }
          cache.set(ns, { at: Date.now(), pending });
          out.push({ ns, pending });
        } catch { /* 实例失败跳过 */ }
      }
      writeJson(res, 200, { ok: true, items: out });
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });

  // 绑定/登记群 {ns?, gid, name?}
  route(ctx, 'POST', '/api/qqbot-settings/group/bind', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
    const gid = String(body.gid || '').trim();
    if (!gid) return writeJson(res, 400, { error: 'gid 必填' });
    try {
      const bot = nsBot(String(body.ns || ''));
      if (!bot) return writeJson(res, 400, { error: '找不到该账号实例(请先在账号页配置 appId/appSecret)' });
      const reg = readGroupsJson(bot.cwd);
      reg[gid] = { name: String(body.name || '').trim(), lastAt: Date.now() };
      writeGroupsJson(bot.cwd, reg);
      audit(bot.cwd, { ev: 'group.bind', ns: bot.id, gid });
      writeJson(res, 200, { ok: true });
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });

  // ── 审批双通道: Web 浮层同源路由(读待办 / 点按钮结算) ──
  // 数据来自各实例 QqApprovalController(经 registerApprovalController 注册表),
  // 与 QQ 按钮卡片/文本码共用同一 pending —— 先到先得, 两端天然同步。
  route(ctx, 'GET', '/api/qqbot-settings/approval/pending', async (_req, res) => {
    try {
      const mod = await import('./dist/features/qq-approval.js');
      const list = typeof mod.listAllPendingWeb === 'function' ? mod.listAllPendingWeb() : [];
      writeJson(res, 200, { ok: true, pending: list });
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });
  // {code, act:'allow'|'deny'}
  route(ctx, 'POST', '/api/qqbot-settings/approval/decide', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
    const code = String(body.code || '').toUpperCase();
    const act = String(body.act || '');
    if (!code || (act !== 'allow' && act !== 'deny')) return writeJson(res, 400, { error: 'code 与 act(allow|deny) 必填' });
    try {
      const mod = await import('./dist/features/qq-approval.js');
      const r = typeof mod.decideByWebAny === 'function' ? mod.decideByWebAny(code, act) : { ok: false, msg: '审批模块不可用' };
      writeJson(res, r.ok ? 200 : 404, r);
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });

  // ── 提问双通道: Web 浮层同源路由(读待办问题 / 点选项结算) ──
  route(ctx, 'GET', '/api/qqbot-settings/questions/pending', async (_req, res) => {
    try {
      const mod = await import('./dist/features/qq-user-questions.js');
      const list = typeof mod.listAllPendingQuestionsWeb === 'function' ? mod.listAllPendingQuestionsWeb() : [];
      writeJson(res, 200, { ok: true, pending: list });
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });
  // {key, optIdx}
  route(ctx, 'POST', '/api/qqbot-settings/questions/decide', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
    const key = String(body.key || '');
    const optIdx = Number(body.optIdx);
    if (!key || !Number.isInteger(optIdx) || optIdx < 0) return writeJson(res, 400, { error: 'key 与 optIdx 必填' });
    try {
      const mod = await import('./dist/features/qq-user-questions.js');
      const r = typeof mod.decideQuestionByWebAny === 'function' ? mod.decideQuestionByWebAny(key, optIdx) : { ok: false, msg: '提问模块不可用' };
      writeJson(res, r.ok ? 200 : 404, r);
    } catch (e) { writeJson(res, 500, { error: String((e && e.message) || e) }); }
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // 「QQ机器人扩展」面板数据源（2026-10-24 主人定）
  //
  // 两类扩展来源：
  //   ① 内置目录  {dataRoot}/.qqbot-extensions/{tools,commands,botplay,hooks,inbound,outbound}/
  //   ② 扩展包    {dataRoot}/extension-packs/{包名}/{同样六个子目录}/
  //      包名目录里可放 qqbot-pack.json：{ name, author, desc, version, homepage }
  //      没有清单也能用，只是面板里显示为「未命名扩展包」
  //
  // 为什么要扩展包：插件作者的扩展不该被迫塞进 .qqbot-extensions（那是用户自己的目录），
  // 放独立目录既能整包分发/更新，也能在面板里按作者分组显示。
  // ═══════════════════════════════════════════════════════════════════════════
  const EXT_KINDS = ['tools', 'commands', 'botplay', 'hooks', 'inbound', 'outbound'];

  const _extScanMetaCache = new Map();
  /** 扫一个 kind 目录，返回文件清单（只扫根下直接子文件，与宿主扫描口径一致；按 mtime:size 缓存设置页探测） */
  function scanExtKind(dir, dataRoot) {
    const out = [];
    let names = [];
    try { names = readdirSync(dir); } catch { return out; }
    for (const name of names) {
      if (!/\.(mjs|js|cjs)$/i.test(name)) continue;
      const full = join(dir, name);
      let st = null;
      try { st = statSync(full); } catch { continue; }
      if (!st.isFile()) continue;
      const sig = `${st.mtimeMs}:${st.size}`;
      const cached = _extScanMetaCache.get(full);
      let hasSettings = false;
      let title = '';
      if (cached && cached.sig === sig) {
        hasSettings = cached.hasSettings;
        title = cached.title;
      } else {
        try {
          const text = readFileSync(full, 'utf8');
          hasSettings = /qqbotSettingsPage|export\s+const\s+settingsPage/.test(text);
          const m = /qqbotSettingsPage[\s\S]{0,200}?title\s*:\s*['"]([^'"]+)['"]/.exec(text);
          if (m) title = m[1];
          // 仅在源码读取成功后写入缓存；EACCES 等瞬时读取失败不缓存，确保下次扫描可恢复
          _extScanMetaCache.set(full, { sig, hasSettings, title });
          if (_extScanMetaCache.size > 256) {
            const oldest = _extScanMetaCache.keys().next().value;
            if (oldest !== undefined) _extScanMetaCache.delete(oldest);
          }
        } catch { /* 读不了就当没有，不缓存失败状态 */ }
      }
      out.push({
        __abs: full,   // 真实绝对路径，供 extensions 接口标 disabled
        name,
        id: name.replace(/\.(mjs|js|cjs)$/i, ''),
        size: st.size,
        mtime: st.mtimeMs,
        hasSettings,
        settingsTitle: title,
        disabled: false,   // 启停状态在 extensions 路由里统一补（scanExtKind 是顶层函数，拿不到闭包）
      });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  /**
   * 把工作区路径归一成**绝对路径**（与 src/util/abs-path.ts 的 absCwdOf 同一套规则）。
   * 绝对路径原样返回，只给相对路径补前导 `/`。
   */
  function absCwd(p) {
    const raw = String(p == null ? '' : p).trim();
    if (!raw) return '';
    if (/^[A-Za-z]:[\\/]/.test(raw)) return raw;
    if (raw.startsWith('\\\\') || raw.startsWith('//')) return raw;
    if (raw.startsWith('/')) return raw;
    const s = raw.replace(/\\/g, '/');
    if (process.platform !== 'win32') return '/' + s;
    return raw;
  }

  /** 扫一个扩展根（含六个 kind 子目录），返回 { kinds:{tools:[...]}, total } */
  function scanExtRoot(root, dataRoot) {
    const kinds = {};
    let total = 0;
    for (const k of EXT_KINDS) {
      const list = scanExtKind(join(root, k));
      kinds[k] = list;
      total += list.length;
    }
    return { root, kinds, total };
  }

  /**
   * 某个工作区真实对应的 dataRoot（2026-10-24 补：尊重 bot 配置里的 dataRoot）
   *
   * 优先级（主人指出必须先看配置）：
   *   ① 该工作区 bot 显式配置的 cfg.dataRoot
   *   ② 该工作区 bot 配置的 cfg.cwd + 'dshqqbot'
   *   ③ 传入的 cwd + 'dshqqbot'
   *   ④ 首个未禁用 bot 的 dataRoot / cwd（= 老的 resolveContextlessDataRoot 行为）
   *
   * 返回 { dataRoot, source }，source 说明是哪一级命中的，便于面板上排查。
   */
  function resolveDataRootForWorkspace(cwdHint) {
    const hint = String(cwdHint || '').trim();
    const norm = (p) => String(p || '').replace(/[\\/]+$/, '').toLowerCase();
    let bots = [];
    try { const parsed = parsePatch(); bots = (parsed && Array.isArray(parsed.bots)) ? parsed.bots : []; } catch { bots = []; }

    const mergedBotMeta = (b) => {
      const cfg = (b && b.cfg) || {};
      const key = yamlScalar(cfg.settingsNs) || yamlScalar(b && b.id) || '';
      let own = {};
      try { const o = key ? readOwnSettings(key) : null; if (o && typeof o === 'object') own = o; } catch { own = {}; }
      const ownHas = (k) => Object.prototype.hasOwnProperty.call(own, k);
      const cw = ownHas('cwd') ? String(own.cwd ?? '').trim() : yamlScalar(cfg.cwd);
      const disabled = Boolean((b && b.disabled) || own.disabled === true);
      const explicitDr = ownHas('dataRoot') ? String(own.dataRoot ?? '').trim() : yamlScalar(cfg.dataRoot);
      return { cw, disabled, explicitDr };
    };

    // ①/② 找「属于这个工作区」的 bot（按合并自有存储后的 cwd 精确匹配，启用实例优先，统一复用 effectiveRootOf 兼容 official-im 隔离目录）
    if (hint) {
      const target = norm(hint);
      const ordered = [
        ...bots.filter((b) => !mergedBotMeta(b).disabled),
        ...bots.filter((b) => mergedBotMeta(b).disabled),
      ];
      for (const b of ordered) {
        const meta = mergedBotMeta(b);
        const bcwd = norm(meta.cw);
        if (!bcwd || bcwd !== target) continue;
        const dr = effectiveRootOf(b);
        if (dr) return { dataRoot: dr, source: meta.explicitDr ? 'bot.dataRoot' : 'bot.cwd' };
      }
    }

    // ③ 传入的 cwd（该工作区没绑 bot 时，扩展目录仍在它自己的 dshqqbot 下）
    if (hint) return { dataRoot: join(absCwd(hint) || hint, 'dshqqbot'), source: 'workspace' };

    // ④ 兜底：首个未禁用 bot 的有效数据根
    for (const b of bots) {
      if (mergedBotMeta(b).disabled) continue;
      const dr = effectiveRootOf(b);
      if (dr) return { dataRoot: dr, source: 'default.bot' };
    }
    return { dataRoot: resolveContextlessDataRoot(), source: 'default' };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 扩展自定义设置面板（2026-10-24）
  //
  // 契约：扩展文件里 export 一个 qqbotSettingsPage：
  //   export const qqbotSettingsPage = {
  //     title: '我的设置',
  //     schema: [
  //       { key: 'enabled', type: 'bool',   label: '启用' },
  //       { key: 'dirs',    type: 'list',   label: '目录列表' },
  //       { key: 'apiKey',  type: 'string', label: 'API Key', secret: true },
  //       { key: 'mode',    type: 'select', label: '模式', options: ['a','b'] },
  //     ],
  //   }
  //
  // 配置落盘：{dataRoot}/.qqbot-extensions/.state/ext-config/{扩展id}.json
  // 扩展自己在代码里可用 readExtConfig 的方式拿到（暂未内置 API，先读那个 json 即可）。
  // ═══════════════════════════════════════════════════════════════════════════

  // ══ 扩展 UI 卡片（2026-10-26）：给扩展一个声明式 UI 入口 ══════════════════
  //   扩展在 {dataRoot}/.qqbot-extensions/ui/<id>/card.html（或扩展包内 ui/<id>/）放静态文件，
  //   面板从这两条路由取。详见 src/features/ext-ui.ts 与 docs/extension-contract.md。
  //
  //   GET …/ext-ui/list?cwd=…            → { ok, items:[{extId,slot,title,order,files,from}] }
  //   GET …/ext-ui/file?cwd=&id=&f=      → { ok, text } | { ok:false, reason }
  //
  //   安全：extId 白名单正则 + 必须是扫描结果里真实存在的；f 只允许 card.html/card.css/card.js；
  //        路径 resolve 后还要校验仍在扩展目录内（防 .. 穿越）—— 全在 ext-ui.ts 里做。
  route(ctx, 'GET', '/api/qqbot-settings/ext-ui/list', async (req, res) => {
    let cwd = '';
    let explicitRoot = '';
    try {
      const sp = new URL(req.url ?? '/', 'http://x').searchParams;
      cwd = String(sp.get('cwd') || '').trim();
      explicitRoot = String(sp.get('dataRoot') || '').trim();
    } catch { cwd = ''; }
    try {
      // ★ 2026-10-27 修（主人实测：切到 im-qqbot-3 仍显示 im-qqbot-2 的扩展卡片）：
      //   面板是「按机器人实例」看的，各实例 dataRoot 不同（im-qqbot-3 甚至没配 dataRoot、
      //   只配了 cwd）。原来这里只按 cwd 推、前端又没传 → 永远落到宿主默认那份。
      //   现在前端把当前实例的 dataDir 直接传上来（dataRoot 参数），优先用它。
      const dataRoot = explicitRoot || (resolveDataRootForWorkspace(cwd) || {}).dataRoot;
      if (!dataRoot) return writeJson(res, 200, { ok: false, items: [], error: '推不出 dataRoot' });
      const mod = await import('./dist/features/ext-ui.js');
      const items = mod.listExtUi(dataRoot, PROFILE_ROOT).map((x) => ({
        extId: x.extId, slot: x.slot, title: x.title, order: x.order, files: x.files, from: x.from,
      }));
      return writeJson(res, 200, { ok: true, items, dataRoot });
    } catch (e) {
      return writeJson(res, 200, { ok: false, items: [], error: e instanceof Error ? e.message : String(e) });
    }
  });

  route(ctx, 'GET', '/api/qqbot-settings/ext-ui/file', async (req, res) => {
    let q = null;
    try { q = new URL(req.url ?? '/', 'http://x').searchParams; } catch { q = null; }
    const cwd = String(q?.get('cwd') || '').trim();
    const explicitRoot = String(q?.get('dataRoot') || '').trim();
    const extId = String(q?.get('id') || '').trim();
    const fileName = String(q?.get('f') || '').trim();
    try {
      const dataRoot = explicitRoot || (resolveDataRootForWorkspace(cwd) || {}).dataRoot;
      if (!dataRoot) return writeJson(res, 200, { ok: false, reason: '推不出 dataRoot' });
      const mod = await import('./dist/features/ext-ui.js');
      const r = mod.readExtUiFile(dataRoot, PROFILE_ROOT, extId, fileName, String(q?.get("slot") || "").trim());
      return writeJson(res, 200, r.ok ? { ok: true, text: r.text } : { ok: false, reason: r.reason });
    } catch (e) {
      return writeJson(res, 200, { ok: false, reason: e instanceof Error ? e.message : String(e) });
    }
  });

  // ══ 扩展示例自动更新名单 & 手动覆盖铺设（2026-12-08）═══════════════════════
  //   GET  …/example-sync?ns=…       → 扫描当前插件包 examples/ 与目标机器人扩展目录对比 + 返回已勾选名单
  //   POST …/example-sync/save       → { ns, items: string[] } 保存该机器人的自动更新名单（默认全不开）
  //   POST …/example-sync/apply      → { ns, items: string[], save?: boolean } 立即将所选示例覆盖铺到该机器人扩展目录
  function resolveExampleSyncRoot(ns) {
    const nsClean = String(ns || '').trim();
    if (nsClean && !isKnownNs(nsClean)) {
      return { error: '实例 ' + nsClean + ' 不存在（可能已被删除），请刷新面板重选实例', status: 404 };
    }
    const dataRoot = resolveContextlessDataRoot(nsClean);
    if (!dataRoot) {
      return {
        error: nsClean ? ('实例 ' + nsClean + ' 尚未配置数据目录，无法定位扩展目录') : '当前没有可用的机器人数据目录',
        status: 400,
      };
    }
    return { dataRoot };
  }
  function readPkgVersion() {
    try {
      const p = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
      return String(p?.version || '');
    } catch { return ''; }
  }
  function publicExampleItems(items) {
    return (items || []).map((x) => ({
      id: x.id,
      category: x.category,
      relPath: x.relPath,
      summary: x.summary,
      status: x.status,
      ...(x.packed ? { packed: true } : {}),
    }));
  }
  route(ctx, 'GET', '/api/qqbot-settings/example-sync', async (req, res) => {
    let ns = '';
    try { ns = String(new URL(req.url ?? '/', 'http://x').searchParams.get('ns') || '').trim(); } catch { ns = ''; }
    const resolved = resolveExampleSyncRoot(ns);
    if (resolved.error) return writeJson(res, resolved.status || 400, { ok: false, error: resolved.error });
    try {
      const mod = await import('./dist/features/extension-store.js');
      const cat = mod.listExampleCatalog(resolved.dataRoot);
      const selected = mod.readExampleAutoUpdateList(resolved.dataRoot);
      return writeJson(res, 200, {
        ok: true,
        pkgVersion: readPkgVersion(),
        dataRoot: resolved.dataRoot,
        extDir: join(resolved.dataRoot, '.qqbot-extensions'),
        categories: cat.categories,
        items: publicExampleItems(cat.items),
        selected,
      });
    } catch (e) {
      return writeJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  });
  route(ctx, 'POST', '/api/qqbot-settings/example-sync/save', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || !Array.isArray(body.items)) return writeJson(res, 400, { ok: false, error: 'items 数组必填' });
    const resolved = resolveExampleSyncRoot(body.ns);
    if (resolved.error) return writeJson(res, resolved.status || 400, { ok: false, error: resolved.error });
    try {
      const mod = await import('./dist/features/extension-store.js');
      const selected = mod.writeExampleAutoUpdateList(resolved.dataRoot, body.items);
      return writeJson(res, 200, { ok: true, dataRoot: resolved.dataRoot, selected });
    } catch (e) {
      return writeJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  });
  route(ctx, 'POST', '/api/qqbot-settings/example-sync/apply', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || !Array.isArray(body.items)) return writeJson(res, 400, { ok: false, error: 'items 数组必填' });
    const resolved = resolveExampleSyncRoot(body.ns);
    if (resolved.error) return writeJson(res, resolved.status || 400, { ok: false, error: resolved.error });
    try {
      const mod = await import('./dist/features/extension-store.js');
      let selected = mod.readExampleAutoUpdateList(resolved.dataRoot);
      if (body.save === true) selected = mod.writeExampleAutoUpdateList(resolved.dataRoot, body.items);
      const r = mod.applyExampleOverrides(resolved.dataRoot, body.items);
      const cat = mod.listExampleCatalog(resolved.dataRoot);
      return writeJson(res, 200, {
        ok: true,
        pkgVersion: readPkgVersion(),
        dataRoot: resolved.dataRoot,
        extDir: join(resolved.dataRoot, '.qqbot-extensions'),
        updated: r.updated,
        unchanged: r.unchanged,
        skipped: r.skipped,
        errors: r.errors,
        categories: cat.categories,
        items: publicExampleItems(cat.items),
        selected,
      });
    } catch (e) {
      return writeJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  });

  // ══ 扩展自己的配置（2026-10-26）：profile 级 / 数据根 双源 ══════════════════
  //   为什么要两套：
  //     scope=profile → {PROFILE_ROOT}/.qqbot-extensions/.state/ext-config/<id>.json
  //                     全局一份，影响**所有机器人实例**（扩展在设置页里改的走这个）
  //     scope=data    → {dataRoot}/.qqbot-extensions/.state/ext-config/<id>.json
  //                     每个实例一份（扩展在 dock 球里改的走这个）
  //   前端卡片用 qqbotExt.getConfig(scope) / setConfig(scope, patch) 调用。
  function extCfgSafeId(extId) {
    return String(extId || '').trim().replace(/[^a-zA-Z0-9_\-]/g, '');
  }
  const EXT_SECRET_KEY_RE = /secret|token|password|apikey|api_key|_key$/i;
  const isPlainCfgObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const SAFE_CFG_KEY = (k) => k !== '__proto__' && k !== 'constructor' && k !== 'prototype';
  const MAX_CFG_DEPTH = 32;

  function redactExtConfigObj(rawObj, secKeys) {
    const isSensitiveKey = (keyName, dotPath) => (
      (keyName && ((secKeys && secKeys.has(keyName)) || EXT_SECRET_KEY_RE.test(keyName)))
      || (dotPath && secKeys && secKeys.has(dotPath))
    );
    const walk = (val, keyName, dotPath, parentSensitive, depth) => {
      const curSec = parentSensitive || isSensitiveKey(keyName, dotPath);
      if (typeof val === 'string') {
        return (val.length > 0 && curSec) ? SECRET_MASK : val;
      }
      if (val === null || typeof val !== 'object') return val;
      if (depth >= MAX_CFG_DEPTH) return SECRET_MASK;
      if (Array.isArray(val)) {
        return val.map((item) => {
          if (typeof item === 'string') return (item.length > 0 && curSec) ? SECRET_MASK : item;
          if (item && typeof item === 'object') return walk(item, '', dotPath, curSec, depth + 1);
          return item;
        });
      }
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (!SAFE_CFG_KEY(k)) continue;
        const nextDot = dotPath ? `${dotPath}.${k}` : k;
        out[k] = walk(v, k, nextDot, curSec, depth + 1);
      }
      return out;
    };
    if (!isPlainCfgObj(rawObj)) return {};
    return walk(rawObj, '', '', false, 0);
  }

  function prepareSecretPreservingWrite(cfgPath, submittedObj, isPatch) {
    let prev = null;
    let prevReadOk = true;
    if (existsSync(cfgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
        if (isPlainCfgObj(parsed)) prev = parsed;
        else prevReadOk = false;
      } catch {
        prevReadOk = false;
      }
    }
    const ERR_UNREADABLE = { ok: false, status: 409, error: '原配置文件不可读，拒绝覆盖已保存的密钥，请检查配置或刷新后重试' };
    const ERR_MISSING = { ok: false, status: 409, error: '原配置中找不到该密钥，拒绝写入掩码，请刷新后重新填写' };

    const resolveValue = (prevVal, hasPrevKey, subVal, mergeObjWithPrev, depth) => {
      if (subVal === SECRET_MASK) {
        if (!prevReadOk) return ERR_UNREADABLE;
        if (!hasPrevKey) return ERR_MISSING;
        return { ok: true, value: prevVal };
      }
      if (depth >= MAX_CFG_DEPTH || subVal === null || typeof subVal !== 'object') {
        return { ok: true, value: subVal };
      }
      if (Array.isArray(subVal)) {
        const prevArr = Array.isArray(prevVal) ? prevVal : null;
        const nextArr = [];
        for (let idx = 0; idx < subVal.length; idx++) {
          const hasPrevItem = Boolean(prevArr && idx < prevArr.length);
          const r = resolveValue(hasPrevItem ? prevArr[idx] : undefined, hasPrevItem, subVal[idx], false, depth + 1);
          if (!r.ok) return r;
          nextArr.push(r.value);
        }
        return { ok: true, value: nextArr };
      }
      if (isPlainCfgObj(subVal)) {
        const prevObj = isPlainCfgObj(prevVal) ? prevVal : null;
        const nextObj = {};
        if (mergeObjWithPrev && prevObj) {
          for (const [pk, pv] of Object.entries(prevObj)) {
            if (!SAFE_CFG_KEY(pk)) continue;
            nextObj[pk] = pv;
          }
        }
        for (const [k, v] of Object.entries(subVal)) {
          if (!SAFE_CFG_KEY(k)) continue;
          const hasPrev = Boolean(prevObj && Object.prototype.hasOwnProperty.call(prevObj, k));
          const r = resolveValue(hasPrev ? prevObj[k] : undefined, hasPrev, v, false, depth + 1);
          if (!r.ok) return r;
          nextObj[k] = r.value;
        }
        return { ok: true, value: nextObj };
      }
      return { ok: true, value: subVal };
    };

    const res = resolveValue(prev, Boolean(prev), isPlainCfgObj(submittedObj) ? submittedObj : {}, isPatch, 0);
    if (!res.ok) return res;
    return { ok: true, data: res.value };
  }
  function extCfgPathOf(scope, cwd, extId, explicitRoot) {
    const safe = extCfgSafeId(extId);
    if (!safe) return '';
    if (scope === 'profile') {
      return join(PROFILE_ROOT, '.qqbot-extensions', '.state', 'ext-config', safe + '.json');
    }
    const dataRoot = String(explicitRoot || '').trim() || (resolveDataRootForWorkspace(cwd) || {}).dataRoot;
    if (!dataRoot) return '';
    return join(dataRoot, '.qqbot-extensions', '.state', 'ext-config', safe + '.json');
  }

  route(ctx, 'GET', '/api/qqbot-settings/ext-config', async (req, res) => {
    let q = null;
    try { q = new URL(req.url ?? '/', 'http://x').searchParams; } catch { q = null; }
    const id = String(q?.get('id') || '').trim();
    const scope = String(q?.get('scope') || 'data').trim() === 'profile' ? 'profile' : 'data';
    const cwd = String(q?.get('cwd') || '').trim();
    const explicitRoot = String(q?.get('dataRoot') || '').trim();
    try {
      const p = extCfgPathOf(scope, cwd, id, explicitRoot);
      if (!p) return writeJson(res, 200, { ok: false, reason: '推不出路径（id 非法或缺 dataRoot）' });
      let config = {};
      try { if (existsSync(p)) config = JSON.parse(readFileSync(p, 'utf8')) || {}; } catch { config = {}; }
      return writeJson(res, 200, { ok: true, id, scope, path: p, config: redactExtConfigObj(config) });
    } catch (e) {
      return writeJson(res, 200, { ok: false, reason: e instanceof Error ? e.message : String(e) });
    }
  });

  route(ctx, 'POST', '/api/qqbot-settings/ext-config', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object') return writeJson(res, 400, { ok: false, reason: 'body 必须是 JSON' });
    const id = String(body.id || '').trim();
    const scope = String(body.scope || 'data').trim() === 'profile' ? 'profile' : 'data';
    const cwd = String(body.cwd || '').trim();
    const explicitRoot = String(body.dataRoot || '').trim();
    const patch = body.patch && typeof body.patch === 'object' ? body.patch : {};
    try {
      const p = extCfgPathOf(scope, cwd, id, explicitRoot);
      if (!p) return writeJson(res, 200, { ok: false, reason: '推不出路径（id 非法或缺 dataRoot）' });
      const prep = prepareSecretPreservingWrite(p, patch, true);
      if (!prep.ok) return writeJson(res, prep.status || 409, { ok: false, reason: prep.error, error: prep.error });
      const next = prep.data;
      mkdirSync(dirname(p), { recursive: true });
      // 写前备份一份，出问题能捞回来
      try { if (existsSync(p)) writeFileSync(p + '.bak-' + Date.now(), readFileSync(p)); } catch { /* ignore */ }
      writeFileSync(p, JSON.stringify(next, null, 2), 'utf8');
      return writeJson(res, 200, { ok: true, id, scope, path: p, config: redactExtConfigObj(next) });
    } catch (e) {
      return writeJson(res, 200, { ok: false, reason: e instanceof Error ? e.message : String(e) });
    }
  });

  // ══ dock 卡片的数据源（2026-10-26）══════════════════════════════════════════
  //   dock 卡片的独特价值就是「能看到当前实例和会话的真实数据」。这里给四种：
  //     what=context   当前实例 + 会话信息（ns/appId/dataRoot/peer/群名/几条统计）
  //     what=sessions  这个机器人管过哪些会话（本实例）
  //     what=history   当前会话最近 N 条消息（读 .qqbot/msg-history 的 jsonl）
  //     what=members   群友台账（谁说过话、印象分）
  //   数据范围天然按 dataRoot 隔离 —— 每个机器人实例看到的是自己那份。
  route(ctx, 'GET', '/api/qqbot-settings/dock-data', async (req, res) => {
    let q = null;
    try { q = new URL(req.url ?? '/', 'http://x').searchParams; } catch { q = null; }
    const what = String(q?.get('what') || 'context').trim();
    const ns = String(q?.get('ns') || '').trim() || NS;
    const peerId = String(q?.get('peer') || '').trim();
    const scope = String(q?.get('scope') || 'group').trim() === 'c2c' ? 'c2c' : 'group';
    const limit = Math.max(1, Math.min(200, Number(q?.get('limit') || 20) || 20));
    // ★ 2026-10-27 修（主人实测：切到 im-qqbot-3 读到的还是鲸鱼娘的 dataRoot）：
    //   前端原来只传 ns，没传 dataRoot → 这里 resolveDataRootForWorkspace('') 落到宿主默认。
    //   现在前端把当前实例的 dataRoot 直接传上来，优先用它。
    const explicitRoot = String(q?.get('dataRoot') || '').trim();
    const explicitCwd = String(q?.get('cwd') || '').trim();
    try {
      const dataRoot = explicitRoot || (resolveDataRootForWorkspace(explicitCwd) || {}).dataRoot;
      if (!dataRoot) return writeJson(res, 200, { ok: false, reason: '推不出 dataRoot' });

      if (what === 'context') {
        const view = viewOf(ctx.settings, ns) || {};
        const own = readOwnSettings(ns);
        const v = own ? mergeDeepOne(view.value || {}, own) : (view.value || {});
        // ★ 2026-10-27 修（主人实测数据错）：
        //   · ns 传空时原来直接用模块级 NS 默认值（im-qqbot），读到的是**别的实例**的配置，
        //     于是 appId 显示出 "1111" 这种假值。现在把 ns 原样回显，前端能对照发现没传对。
        //   · cwd 原来取 process.cwd()（宿主进程目录，如 C:\Users\作早饭），那是错的；
        //     应取**该实例配置里的工作区**，没配就退回数据根。
        return writeJson(res, 200, {
          ok: true,
          context: {
            ns,
            appId: String(v.appId || ''),
            dataRoot,
            cwd: String(v.cwd || dataRoot || ''),
            processCwd: process.cwd(),
            peer: peerId ? { scope, peerId } : null,
            // 顺手给几个统计，卡片可以直接显示
            counts: {
              extensions: (() => { try { return readdirSync(join(dataRoot, '.qqbot-extensions')).length; } catch { return 0; } })(),
              packs: (() => { try { return readdirSync(join(dataRoot, 'extension-packs')).length; } catch { return 0; } })(),
            },
          },
        });
      }

      if (what === 'sessions') {
        let out = [];
        try {
          const reg = join(dataRoot, '.qqbot', 'session-registry.json');
          if (existsSync(reg)) out = JSON.parse(readFileSync(reg, 'utf8')) || [];
        } catch { out = []; }
        return writeJson(res, 200, { ok: true, sessions: Array.isArray(out) ? out.slice(0, 100) : [] });
      }

      if (what === 'history') {
        if (!peerId) return writeJson(res, 200, { ok: false, reason: '需要 peer 参数', messages: [] });
        try {
          // 现行消息历史落在 {dataRoot}/.qqbot/msg-history/<scope>_<safeId(peerId)>/*.jsonl
          const base = join(dataRoot, '.qqbot', 'msg-history');
          const baseAbs = resolve(base);
          const histMod = await import('./dist/features/msg-history.js');
          if (typeof histMod.historyPeerDirName !== 'function' || typeof histMod.readMsgHistory !== 'function') {
            return writeJson(res, 200, { ok: false, reason: '历史模块接口不可用', messages: [] });
          }
          const sanitizeRow = (r) => {
            if (!r || typeof r !== 'object') return null;
            const out = {};
            for (const [k, v] of Object.entries(r)) {
              if (k === '_nx') continue;
              out[k] = v;
            }
            return out;
          };
          const primaryDir = join(base, histMod.historyPeerDirName(scope, peerId));
          if (existsSync(primaryDir)) {
            // 原生 readMsgHistory 返回新→旧，且按 KEEP_DAYS（默认 7 天）窗口读取；先截取再反转为旧→新
            // strict: true 确保真实读盘失败（非 ENOENT）向上抛到 catch 返回 ok:false，且不污染热缓存
            const raw = histMod.readMsgHistory(scope, peerId, { limit, strict: true }, dataRoot);
            const rows = (Array.isArray(raw) ? raw.slice(0, limit).reverse() : [])
              .map(sanitizeRow)
              .filter(Boolean);
            return writeJson(res, 200, { ok: true, messages: rows });
          }
          // 仅在现行目录不存在时按原隔离规则兼容旧结构（scope/peerId → peerId），不跨实例、不混拼
          const keepDays = Math.max(1, Number(histMod.KEEP_DAYS) || 7);
          const safeLegacyPeer = !/[\\/]/u.test(peerId) && peerId !== '.' && peerId !== '..';
          const legacyDirs = safeLegacyPeer ? [join(base, scope, peerId), join(base, peerId)] : [];
          let rows = [];
          for (const d of legacyDirs) {
            const dAbs = resolve(d);
            if (!dAbs.startsWith(baseAbs + sep)) continue;
            if (!existsSync(dAbs)) continue;
            const files = readdirSync(dAbs).filter((f) => f.endsWith('.jsonl')).sort();
            for (const f of files.slice(-keepDays)) {
              const txt = readFileSync(join(dAbs, f), 'utf8');
              for (const line of txt.split('\n')) {
                if (!line.trim()) continue;
                try {
                  const parsed = sanitizeRow(JSON.parse(line));
                  if (parsed) rows.push(parsed);
                } catch { /* 坏行跳过 */ }
              }
            }
            if (rows.length > 0) break;
          }
          rows = rows.slice(-limit);
          return writeJson(res, 200, { ok: true, messages: rows });
        } catch (e) {
          return writeJson(res, 200, { ok: false, reason: e instanceof Error ? e.message : String(e), messages: [] });
        }
      }

      // ★ 2026-10-27（主人要求）：取当前会话「AI 最后一个正文块」。
      //   原来卡片读的是 .qqbot/msg-history（QQ 消息流水），跟 AI 的正文不是一回事。
      //   实现抄 examples/ext-tools/lib/session_watch_lib.mjs 的 lastAssistantText()：
      //   宿主 kernel.get('sessions').get(sid).deriveMessages() 从后往前找 assistant 角色。
      //   （那条路还支持 turn/end 事件累积，但这里只要"最后一次的正文"，直接取更省事。）
      if (what === 'lastAssistantText') {
        const sid = String(q?.get('sid') || '').trim();
        if (!sid) return writeJson(res, 200, { ok: false, reason: '缺 sid（当前会话 id）', text: '' });
        let text = '';
        let via = '';
        try {
          const sessions = ctx.get?.('sessions');
          const sess = sessions && typeof sessions.get === 'function' ? sessions.get(sid) : null;
          if (sess && typeof sess.deriveMessages === 'function') {
            const msgs = sess.deriveMessages() || [];
            for (let i = msgs.length - 1; i >= 0; i--) {
              const m = msgs[i];
              const role = String(m?.role ?? m?.type ?? '');
              if (!role.includes('assistant')) continue;
              // content 可能是字符串、数组（每项带 text）、或对象
              const c = m?.content;
              let t = '';
              if (typeof c === 'string') t = c;
              else if (Array.isArray(c)) t = c.map((x) => (typeof x === 'string' ? x : String(x?.text ?? ''))).join('');
              else if (c && typeof c === 'object') t = String(c.text ?? '');
              t = t.trim();
              if (t) { text = t; via = 'deriveMessages'; break; }
            }
          } else {
            via = 'sessions.get 拿不到会话';
          }
        } catch (e) {
          via = '异常: ' + (e instanceof Error ? e.message : String(e));
        }
        return writeJson(res, 200, { ok: !!text, text, via, sid });
      }

      if (what === 'members') {
        // 群友台账（people-memo 落的那份）
        let out = {};
        try {
          for (const p of [join(dataRoot, '.qqbot', 'people-memo.json'), join(dataRoot, '.qqbot-extensions', '.state', 'people-memo.json')]) {
            if (existsSync(p)) { out = JSON.parse(readFileSync(p, 'utf8')) || {}; break; }
          }
        } catch { out = {}; }
        return writeJson(res, 200, { ok: true, members: out });
      }

      return writeJson(res, 200, { ok: false, reason: '不认识的 what: ' + what });
    } catch (e) {
      return writeJson(res, 200, { ok: false, reason: e instanceof Error ? e.message : String(e) });
    }
  });

  // ══ 扩展自有路由的出口（2026-10-26）══════════════════════════════════════
  //   为什么要有：扩展想用自己的存储（SQLite / 自有 json / 任意目录），就得有办法把数据
  //   通过 HTTP 交给自己的 UI 卡片。以前没出口，只能写 patch 改这个文件。
  //
  //   约定：
  //     扩展在 hooks/tools 里调 env.registerRoute('GET', '/rows', handler) 注册；
  //     卡片里写 qqbotExt.api('/rows')，前端请求：
  //        /api/ext/dispatch?id=<extId>&p=/rows
  //     本路由查 globalThis.__qqbotExtRoutes 派发。
  //
  //   handler 签名：async ({ req, path, query, body }) => 任意 JSON 可序列化值
  //     返回 {ok:false,...} 原样透传；其他值包成 {ok:true, data}
  // ══ 扩展 UI 卡片的「能力调用」通道（2026-10-27 主人要求）════════════════════
  //   目标：让自定义 UI 卡片能用上**和其余扩展（tools/commands/hooks）同一套能力**
  //   （store / api / markdown / kernel / owners / log …），以及 DSH 宿主的全能力。
  //
  //   为什么不能在浏览器直接用：卡片跑在浏览器里，能力都在服务端。
  //   所以走 RPC：卡片 → /api/ext/dispatch?p=/__cap&fn=<名字> → 这里执行 → 返回 JSON。
  //
  //   安全：**只允许白名单里的功能**，绝不把整个 caps 对象丢给前端（里面有 sender、
  //   kernel 的子对象等，序列化会炸、语义也不对）。
  const EXT_CAP_ALLOW = {
    // store：数据根下的 KV（扩展自己的持久化）
    'store.load': (c) => (c.store && typeof c.store.load === 'function' ? c.store.load() : null),
    'store.save': (c, a) => (c.store && typeof c.store.save === 'function' ? c.store.save(a[0]) : false),
    // 元信息
    'appId': (c) => c.appId || '',
    'owners': (c) => (Array.isArray(c.owners) ? c.owners : []),
    // 宿主能力（DSH cordis Context）：只暴露「读服务」和「注入」两件事
    'kernel.get': (c, a) => {
      const k = c.kernel;
      if (!k || typeof k.get !== 'function') return { ok: false, reason: '宿主不支持 kernel.get' };
      try {
        const v = k.get(String(a[0]));
        // 只回能序列化的东西；函数/复杂对象回描述
        if (v === undefined || v === null) return null;
        try { return JSON.parse(JSON.stringify(v)); } catch { return { __type: typeof v, __note: '不可序列化' }; }
      } catch (e) {
        return { ok: false, reason: e instanceof Error ? e.message : String(e) };
      }
    },
    'kernel.has': (c, a) => {
      const k = c.kernel;
      if (!k || typeof k.get !== 'function') return false;
      try { return k.get(String(a[0])) !== undefined; } catch { return false; }
    },
    // 日志（进宿主控制台，便于扩展自诊断）
    'log': (c, a) => {
      try { (c.log || console.log)('[ext-ui] ' + String(a[0])); return true; } catch { return false; }
    },
    // 往当前会话发消息（需要请求里带 peer）
    'text': async (c, a) => (typeof c.text === 'function' ? await c.text(String(a[0])) : false),
    // ★ 任意文本文件读写（2026-10-27 主人要求：卡片能选电脑上任意 txt 展示并修改）
    //   只放行文本类扩展名，避免被当成二进制搬运工。
    'fs.read': async (_c, a) => {
      const p = String(a[0] || '').trim();
      if (!p) return { ok: false, reason: '缺路径' };
      if (!/\.(txt|md|json|log|yml|yaml|csv|ini|conf|js|ts|mjs|cjs|html|css)$/i.test(p)) {
        return { ok: false, reason: '只允许文本文件（txt/md/json/log/yml/csv/ini/js/ts/html/css）' };
      }
      try {
        if (!existsSync(p)) return { ok: false, reason: '文件不存在' };
        const st = statSync(p);
        if (!st.isFile()) return { ok: false, reason: '不是文件' };
        if (st.size > 2 * 1024 * 1024) return { ok: false, reason: '文件太大（>2MB）' };
        return { ok: true, path: p, text: readFileSync(p, 'utf8'), size: st.size, mtime: st.mtimeMs };
      } catch (e) {
        return { ok: false, reason: e instanceof Error ? e.message : String(e) };
      }
    },
    'fs.write': async (_c, a) => {
      const p = String(a[0] || '').trim();
      const txt = String(a[1] == null ? '' : a[1]);
      if (!p) return { ok: false, reason: '缺路径' };
      if (!/\.(txt|md|json|log|yml|yaml|csv|ini|conf|js|ts|mjs|cjs|html|css)$/i.test(p)) {
        return { ok: false, reason: '只允许文本文件' };
      }
      try {
        // 写前备份一份（原地 .bak-时间戳），出问题能捞回来
        if (existsSync(p)) {
          try { writeFileSync(p + '.bak-' + Date.now(), readFileSync(p)); } catch { /* ignore */ }
        } else {
          mkdirSync(dirname(p), { recursive: true });
        }
        writeFileSync(p, txt, 'utf8');
        return { ok: true, path: p, size: Buffer.byteLength(txt, 'utf8') };
      } catch (e) {
        return { ok: false, reason: e instanceof Error ? e.message : String(e) };
      }
    },
    'markdown': async (c, a) => (typeof c.markdown === 'function' ? await c.markdown(String(a[0])) : false),
    // 静默注入 / 唤醒（需要 agent，UI 侧一般不可用，可用性探测见 __caps）
    'appendSilent': async (c, a) => {
      if (typeof c.appendSilent !== 'function') return { ok: false, reason: '能力包没有 appendSilent' };
      const r = await c.appendSilent(String(a[0]));
      if (r === true) return true;
      // ★ 2026-10-27：失败不再只回 false —— 把"为什么失败"带出去，否则没法排查。
      const d = c.__diag || {};
      return {
        ok: false,
        reason: !d.hasAgent
          ? '拿不到当前会话的 agent（manager 里 findByPeer 没命中）'
          : 'appendSilent 被拒（可能该会话人设还没落盘，见 canSilentlyAppend 的注释）',
        diag: d,
      };
    },
  };

  route(ctx, ['GET', 'POST', 'PATCH', 'DELETE'], '/api/ext/dispatch', async (req, res) => {
    let q = null;
    try { q = new URL(req.url ?? '/', 'http://x').searchParams; } catch { q = null; }
    const id = extCfgSafeId(String(q?.get('id') || ''));
    const sub = String(q?.get('p') || '/').trim() || '/';
    if (!id) return writeJson(res, 400, { ok: false, reason: '缺 id' });

    // ★ 能力调用通道（2026-10-27）：p=/__cap&fn=<名字>&args=<JSON数组>
    //   给 UI 卡片用，能力和其余扩展对齐（store / kernel / log / text …）。
    if (sub === '/__cap') {
      // ⚠️ 2026-10-27 修：这个分支是独立作用域，`ns` 必须自己算 ——
      //   原来直接用了 dock-data 路由里的局部变量 ns，运行时报 "ns is not defined"，
      //   导致 store/kernel/fs/appendSilent 全部返回 {ok:false}。
      const capNs = String(q?.get('ns') || '').trim() || NS;
      const fn = String(q?.get('fn') || '').trim();
      let args = [];
      try { args = JSON.parse(String(q?.get('args') || '[]')); } catch { args = []; }
      if (!Array.isArray(args)) args = [args];
      const impl = EXT_CAP_ALLOW[fn];
      if (typeof impl !== 'function') {
        return writeJson(res, 200, { ok: false, reason: '不在能力白名单里: ' + fn, allow: Object.keys(EXT_CAP_ALLOW) });
      }
      try {
        // 按请求的数据根构造一份能力包（UI 卡片没有"加载时机"，只能即时构造）
        const { dataRoot } = resolveDataRootForWorkspace(String(q?.get('cwd') || '').trim());
        const explicit = String(q?.get('dataRoot') || '').trim();
        const dr = explicit || dataRoot || '';
        // ── 按 peer 找当前会话的 agent（appendSilent 等需要）──
        //   ★ 2026-10-27：改用插件现成的 findManagerByPeer()，别自己造轮子。
        //   它本身带三层兜底（活跃会话表 → 群注册表归属 → 任意已注册），
        //   比我原来在 globalThis.__qqbotManagers 上遍历要准得多。
        const __capSid = String(q?.get('sid') || '').trim();
        const __capPeer = String(q?.get('peer') || '').trim();
        const __capScope = String(q?.get('scope') || 'group').trim() === 'c2c' ? 'c2c' : 'group';
        let __agentForCap = undefined;
        const __diagFind = { peer: __capPeer, scope: __capScope, sid: __capSid, found: false, hasRec: false, err: '' };
        try {
          // ★★ 2026-10-27（主人点明）：**只要当前会话 id 就够了** —— 最短最准的一条路。
          //   宿主自己就是按 sessionId 索引 agent 的，findManagerBySessionId 一步定位。
          //   不用猜 scope/peer、不用查群注册表、不用建会话。
          if (__capSid) {
            const reg0 = await import('./dist/features/session-registry.js');
            const mgrS = typeof reg0.findManagerBySessionId === 'function'
              ? reg0.findManagerBySessionId(__capSid)
              : undefined;
            __diagFind.sidFound = !!mgrS;
            if (mgrS) {
              const recS = typeof mgrS.findBySessionId === 'function' ? mgrS.findBySessionId(__capSid) : undefined;
              __diagFind.sidHasRec = !!recS;
              if (recS && recS.agent) { __agentForCap = recS.agent; __diagFind.via = 'sid'; }
              // 宿主全局 agent 表兜底（web / hub 这类非 QQ 会话也在这里）
              if (!__agentForCap && typeof mgrS.findHostAgent === 'function') {
                const ha = mgrS.findHostAgent(__capSid);
                if (ha && ha.agent) { __agentForCap = ha.agent; __diagFind.via = 'sid-hostAgent'; }
              }
            }
          }
          if (!__agentForCap && __capPeer) {
            // ⚠️ 不能用 '@zaofan/dsh-qqbot/session-registry' —— package.json 的 exports
            //    里没暴露这个子路径（只有 channel-tools / sticker-store / schedule-store / client）。
            //    settings-host.js 就在包根，直接用相对路径最稳。
            const reg = await import('./dist/features/session-registry.js');
            const mgr = typeof reg.findManagerByPeer === 'function'
              ? reg.findManagerByPeer(__capScope, __capPeer)
              : undefined;
            __diagFind.found = !!mgr;
            if (mgr && typeof mgr.findByPeer === 'function') {
              let rec = mgr.findByPeer(__capScope, __capPeer);
              __diagFind.hasRec = !!rec;
              if (rec && rec.agent) __agentForCap = rec.agent;
              // ★ 2026-10-27（主人指出）：不该要求"必须是活跃会话" ——
              //   这是面板行为，凭什么非得先在 QQ 里发条消息把会话跑起来？
              //   直接用插件早就有的 getOrCreateByPeerWeb()（与入群申请通知/定时任务
              //   同一条路：活跃表 miss 就恢复/重建会话，**不开回合**）。
              if (!__agentForCap && typeof reg.getOrCreateByPeerWeb === 'function') {
                try {
                  const w = await reg.getOrCreateByPeerWeb(capNs, __capScope, __capPeer, 'master');
                  if (w && w.agent) {
                    __agentForCap = w.agent;
                    __diagFind.created = true;
                  } else {
                    __diagFind.createErr = 'getOrCreateByPeerWeb 没返回 agent';
                  }
                } catch (e2) {
                  __diagFind.createErr = e2 instanceof Error ? e2.message : String(e2);
                }
              }
            }
          }
        } catch (e) {
          __diagFind.err = e instanceof Error ? e.message : String(e);
        }
        const capsMod = await import('./dist/features/ext-capabilities.js');
        const caps = capsMod.makeExtCaps({
          dataRoot: dr,
          logger: console,
          selfName: id,
          // ★ 2026-10-27：kind 不能传 'ui' —— store 会落到 .qqbot-extensions/ui/data/，
          //   而 listExtUi 正是扫 ui/ 下每个子目录找 card.html，会把 data/ 当成一个扩展目录。
          //   用点开头：路径变成 .qqbot-extensions/.ui-data/data/<extId>.json，
          //   既不在 ui/ 下，也不会被 EXT_ID_RE（不允许 '.'）当成扩展 id。
          kind: '.ui-data',
          appId: String(viewOf(ctx.settings, capNs)?.value?.appId || ''),
          owners: (() => {
            try {
              const v = viewOf(ctx.settings, capNs)?.value || {};
              const g = v.groupAdmin || {};
              return Array.isArray(g.owners) ? g.owners.map(String) : [];
            } catch { return []; }
          })(),
          scope: String(q?.get('scope') || 'group').trim() === 'c2c' ? 'c2c' : 'group',
          peerId: String(q?.get('peer') || '').trim(),
          // ★ 2026-10-27：按 peer 找当前会话的 agent —— appendSilent/appendWake 靠它
          agent: __agentForCap,
        });
        // 诊断信息挂到 caps 上，白名单里的实现可以读它来解释"为什么失败"
        try {
          const gm = globalThis.__qqbotManagers;
          caps.__diag = {
            managers: gm && typeof gm.keys === 'function' ? Array.from(gm.keys()) : null,
            managersSize: gm && typeof gm.size === 'number' ? gm.size : -1,
            dr,
            peer: String(q?.get('peer') || ''),
            scope: String(q?.get('scope') || 'group'),
            hasAgent: !!__agentForCap,
            find: __diagFind,
            peer: __capPeer,
            scope: __capScope,
          };
        } catch { /* ignore */ }
        const out = await impl(caps, args);
        return writeJson(res, 200, { ok: true, data: out });
      } catch (e) {
        return writeJson(res, 200, { ok: false, reason: e instanceof Error ? e.message : String(e) });
      }
    }

    const table = globalThis.__qqbotExtRoutes;
    if (!table || typeof table.get !== 'function') {
      return writeJson(res, 200, { ok: false, reason: '还没有任何扩展注册路由' });
    }
    const method = String(req.method || 'GET').toUpperCase();
    const h = table.get(id + '|' + method + '|' + sub) || table.get(id + '|*|' + sub);
    if (typeof h !== 'function') {
      return writeJson(res, 200, { ok: false, reason: '扩展没注册这个路由: ' + sub + ' (' + method + ')' });
    }
    try {
      const body = method === 'GET' ? undefined : await readJsonBody(req);
      const out = await h({ req, path: sub, query: Object.fromEntries(q || []), body });
      if (out && typeof out === 'object' && 'ok' in out) return writeJson(res, 200, out);
      return writeJson(res, 200, { ok: true, data: out });
    } catch (e) {
      return writeJson(res, 200, { ok: false, reason: e instanceof Error ? e.message : String(e) });
    }
  });

  /** 扩展配置文件路径（ext-panel 与 ext-outbound.ts sanitizeExtConfigId 同口径：保留中文，其余非安全字符转下划线） */
  function extConfigPath(dataRoot, extId) {
    const safe = String(extId || '').replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_');
    if (!safe) return '';
    return join(dataRoot, '.qqbot-extensions', '.state', 'ext-config', safe + '.json');
  }

  /** 读某个扩展的 qqbotSettingsPage 声明（动态 import 扩展文件，失败返回 null） */
  /**
   * 从扩展**源码**里解析 qqbotSettingsPage（2026-10-24，绕开宿主里 import 拿不到导出的问题）
   *
   * 为什么不 import：
   *   同一个 file:// URL 在 Node CLI 里 import 能拿到导出，但在 dsh 宿主进程里
   *   （插件模块内部再 await import 另一个 .mjs）拿不到 —— 机制不明，实测踩到。
   *   而 qqbotSettingsPage 只是个纯数据对象 { title, desc, schema:[...] }，
   *   完全没必要执行整个模块；直接抠源码更稳，也顺带避免执行第三方代码。
   *
   * 做法：定位 "export const qqbotSettingsPage = {" 然后做**括号配对**截取对象字面量，
   *       再用 new Function 求值（只执行这个字面量，不跑模块其余部分）。
   *       求值失败一律返回 null，绝不抛。
   */
  /**
   * 扫出源码里所有**非代码区间** `[start, end)` —— 注释 + 字符串/模板字面量。
   *
   * 为什么需要（2026-11-30）：面板找 `qqbotSettingsPage` 是靠正则匹配"声明串"的，
   * 而**注释和字符串里也可能出现同样的字**（最自然的写法就是文档里举个例），
   * 于是"定位到哪个"成了问题。这个函数给出"哪些位置不是真代码"，定位时排除掉。
   *
   * ## 设计取舍（很重要，别"顺手加强"）
   *
   * **注释只在行首认**（允许前面有空格/制表符）。原因：
   *   · 行内 `/*` 可能是**正则字面量**的一部分（比如想匹配"斜杠加星号"的那个正则），
   *     误认它会让"未闭合注释"一路吃到文件尾 ⇒ **真实代码整段被排除** ⇒ 设置页凭空消失
   *     （2026-11-30 真踩到，旧版正常、新版 null）。
   *   · 反过来，"行内块注释漏认"的代价只是**退回加固前的行为**，不会更糟。
   *   ⇒ 通则是：**注释扫描宁可漏认，不可误认** —— 漏认=少一层保护，误认=把代码吃掉。
   *
   * ⚠️ 本段注释里**故意不写字面量**：正则里含"星号 + 斜杠"会提前闭合本注释
   *    （2026-11-30 就因为这个，`node --check` 直接报语法错 —— 同一类错误的第 4 次）。
   *
   * ## 性能（现实足够，极端会慢）
   *
   * `hitOf()` 是线性 `find`、`softs.includes` 也是线性 ⇒ 整体 O(匹配数 × 区间数)。
   * 实测（2026-11-30）：100 条字符串假声明 1ms / 500 条 9ms / 2000 条 **155ms**。
   * 现实扩展里 `qqbotSettingsPage` 只出现 1~3 次、区间 <100 个 ⇒ **1ms 级**，无需优化。
   *
   * ## 已知边界（低概率，未修，遇到再处理）
   *
   *   · **模板字符串里的嵌套**（模板里再套模板）：第二个反引号会提前结束区间，后半段漏认。
   */
  function scanNonCodeRanges(src) {
    const ranges = [];
    /** 这个位置往前（跳过空格/制表符）是不是行首 */
    const atLineStart = (p) => {
      let j = p - 1;
      while (j >= 0 && (src[j] === ' ' || src[j] === '\t')) j -= 1;
      return j < 0 || src[j] === '\n' || src[j] === '\r';
    };
    /**
     * 这个位置的 `/` 是**正则字面量开头**吗？（2026-11-30 CodeRabbit #104 Major 修）
     *
     * 为什么要认：`const re = /['"]/g;` 里那个引号曾被当成字符串开头，导致引号一路错乱、
     * 把**真声明**划进"字符串区间" ⇒ 设置页消失（旧版能解析，所以是回归）。
     *
     * 用经典启发式（与大多数 JS 高亮器同款）——看前一个**非空白**字符：
     *   · `( , = : [ ! & | ? { } ;` 之一，或行首 ⇒ 只能是正则（这些位置除法不成立）
     *   · 关键字 `return/typeof/case/in/of/new/delete/void/do/else/yield/await` 之后 ⇒ 正则
     *   · 标识符/数字/`)`/`]` 之后 ⇒ **除法**（不是正则）
     */
    const isRegexStart = (p) => {
      let j = p - 1;
      while (j >= 0 && (src[j] === ' ' || src[j] === '\t')) j -= 1;
      if (j < 0) return true;
      const c = src[j];
      if (c === '\n' || c === '\r') return true;
      if ('(,=:[!&|?{};+-*%~^<>'.includes(c)) return true;
      // 往回看一个标识符：是关键字 ⇒ 正则；是变量名 ⇒ 除法
      let k = j;
      while (k >= 0 && /[A-Za-z0-9_$]/.test(src[k])) k -= 1;
      const word = src.slice(k + 1, j + 1);
      if (!word) return false;                       // 前一个是 `)` `]` 数字等 ⇒ 除法
      return /^(?:return|typeof|case|in|of|new|delete|void|do|else|yield|await)$/.test(word);
    };
    let i = 0;
    let inStr = '';
    let strStart = -1;
    let inLine = false;
    let lineStart = -1;
    let inBlock = false;
    let blockStart = -1;
    while (i < src.length) {
      const ch = src[i];
      const nxt = src[i + 1];
      if (inLine) {
        if (ch === '\n') { ranges.push({ s: lineStart, e: i, k: 'comment' }); inLine = false; }
        i += 1; continue;
      }
      if (inBlock) {
        if (ch === '*' && nxt === '/') { ranges.push({ s: blockStart, e: i + 2, k: 'comment' }); inBlock = false; i += 2; continue; }
        i += 1; continue;
      }
      if (inStr) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === inStr) { ranges.push({ s: strStart, e: i + 1, k: 'string' }); inStr = ''; strStart = -1; }
        i += 1; continue;
      }
      // ★ 注释：`//` 与 `/*` 这两个序列在 JS 里是**确定的注释起点**（正则里出现它们必须转义成
      //    `\/\*` / `\/\/`，那时序列是 `\`+`*` 而不是 `/`+`*`）⇒ **不需要"只在行首认"**。
      //    2026-11-30 第五版：去掉行首限制后，行内块注释（`const x = 1; /* … */`）也能被正确识别，
      //    顺带修掉"行内注释里的假声明会劫持"那条已知边界。
      if (ch === '/' && (nxt === '/' || nxt === '*')) {
        if (nxt === '/') { inLine = true; lineStart = i; i += 2; continue; }
        inBlock = true; blockStart = i; i += 2; continue;
      }
      // ★ 正则字面量：`/` 不是注释起点时，按上下文判是正则还是除法（见 isRegexStart）
      if (ch === '/' && isRegexStart(i)) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < src.length) {
          const c = src[j];
          if (c === '\\') { j += 2; continue; }
          if (c === '\n' || c === '\r') break;        // 正则不跨行 ⇒ 没闭合，当除法处理
          if (c === '[') { inClass = true; j += 1; continue; }
          if (c === ']' && inClass) { inClass = false; j += 1; continue; }
          if (c === '/' && !inClass) { closed = true; break; }
          j += 1;
        }
        if (closed) {
          ranges.push({ s: i, e: j + 1, k: 'regex' });
          i = j + 1;
          continue;
        }
      }
      if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; strStart = i; i += 1; continue; }
      i += 1;
    }
    // 未闭合（坏文件）⇒ 一律吃到文件尾，定位逻辑不会崩
    if (inLine) ranges.push({ s: lineStart, e: src.length, k: 'comment' });
    if (inBlock && blockStart >= 0) ranges.push({ s: blockStart, e: src.length, k: 'comment' });
    if (inStr && strStart >= 0) ranges.push({ s: strStart, e: src.length, k: 'string' });
    return ranges;
  }

  function parseSettingsPageFromSource(absFile, onMiss) {
    let src = '';
    try { src = readFileSync(absFile, 'utf8'); } catch (e) {
      onMiss?.(`读取失败: ${(e && e.message) || e}`);
      return null;
    }

    // 找起点：**行首锚定** + 失败继续找下一个（2026-11-30 修，两个真事故）
    //
    // 旧写法是 `re.exec(src)` 只取**第一个匹配**，然后 `if (src[start] !== '{') return null`。
    // 于是只要有人在**注释/文档**里写一句 `export const qqbotSettingsPage = {...}`（最自然的写法，
    // README 就这么教），解析器就先命中注释里那行：
    //   · 注释里那行后面是反引号 ⇒ `src[start] !== '{'` ⇒ 直接放弃 ⇒ **设置页凭空消失**；
    //   · 注释里那行恰好是 `= { title, desc, schema: [...] }` 这种示意写法 ⇒ 括号配对围住它
    //     ⇒ `new Function` 求值抛 `Unexpected token ']'` ⇒ 同样消失。
    // 两个事故都是本轮真踩到的（turn-once 是主人正在用的扩展！）。
    //
    // 找起点：**宽松正则 + 排除非代码区间 + 值必须是对象字面量**（2026-11-30，第四版）
    //
    // 演进（每版都是被真事故推着改的，别退回去）：
    //   v1 `re.exec(src)` 只取第一个匹配、`src[start] !== '{'` 就放弃
    //      ⇒ 注释里写一句声明串就让设置页**凭空消失**（turn-once 是主人正在用的扩展）
    //   v2 加行首锚 `^[ \t]*` + `m`
    //      ⇒ 挡住了注释里的匹配，但 **`/* 说明 *\/ export const …` 同行排版直接 null**（回归）
    //   v3 加"注释区间排除"（只记注释）
    //      ⇒ 正则字面量 `= /\/*/` 里的 `/*` 被当注释开头 ⇒ 未闭合吃到底 ⇒ **整份文件失效**（回归）
    //   v4 **注释只在行首认** + 字符串区间一起记 + 去掉行首锚
    //      ⇒ 不误认代码（正则、行内 `/*`）、也不漏挡注释/字符串里的假声明
    //   v5（当前）字符串区间**软跳过** —— 见下
    let start = -1;
    {
      const nonCode = scanNonCodeRanges(src);
      const hitOf = (pos) => nonCode.find((r) => pos >= r.s && pos < r.e);
      const patterns = [
        /export\s+(?:const|let|var)\s+qqbotSettingsPage\s*=\s*/g,
        /(?:const|let|var)\s+qqbotSettingsPage\s*=\s*/g,
      ];
      /** 落在「字符串区间」里的候选：可能是正则里的引号把区间划错了，先都记着兜底 */
      const softs = [];
      // 诊断计数**按位置去重**（两个 pattern 会命中同一处，否则日志里的数字会翻倍、徒增困惑）
      const skippedCommentAt = new Set();
      const skippedStringAt = new Set();
      const notObjectAt = new Set();
      for (const re of patterns) {
        let m;
        while ((m = re.exec(src)) !== null) {
          const r1 = hitOf(m.index);
          // ① 注释里 / 正则字面量里的声明**一定是假的** ⇒ 硬跳过
          //    （正则是 2026-11-30 CodeRabbit #104 补的：`const re = /['"]/` 里的引号
          //      曾让真声明被划进"字符串区间"，旧版能解析 ⇒ 回归）
          if (r1 && (r1.k === 'comment' || r1.k === 'regex')) { skippedCommentAt.add(m.index); continue; }
          // ② 值必须是**对象字面量**：跳过 `=` 后面的空白再看
          let p = m.index + m[0].length;
          while (p < src.length) {
            const c = src[p];
            if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { p += 1; continue; }
            break;
          }
          if (src[p] !== '{') { notObjectAt.add(m.index); continue; }
          const r2 = hitOf(p);
          if (r2 && r2.k === 'comment') { skippedCommentAt.add(m.index); continue; }
          // ③ 字符串区间里 ⇒ **软跳过**：正则字面量的引号（`/['"]/`）会把区间划错，
          //    而"有人真把声明写进字符串字面量"的概率低得多。
          //    所以先记为兜底候选，等不到干净候选再用它（v5 修：曾因此整份 null）。
          if ((r1 && r1.k === 'string') || (r2 && r2.k === 'string')) {
            skippedStringAt.add(m.index);
            if (!softs.includes(p)) softs.push(p);   // ★ 去重（两个 pattern 会命中同一处）
            continue;
          }
          start = p;
          break;
        }
        if (start >= 0) break;
      }
      // 兜底：**只在唯一软候选时采用**（v6 修，2026-11-30）。
      //   多个候选都被判成"在字符串区间里" ⇒ 说明扫描器对引号的判断**不可信**
      //   ⇒ 宁可 null（用户看到"没有设置页"）也**不能给出假的那份** ——
      //     假表单比 null 糟：用户会去填，存进 json 而扩展读的是真配置，数据对不上还察觉不到。
      if (start < 0 && softs.length === 1) start = softs[0];
      if (start < 0 && onMiss) {
        // ★ 留痕（2026-11-30 审查 B2）：原来只 `return null`，面板那句"文件里没有 qqbotSettingsPage"
        //   对"被注释/字符串区间排除"这种情况**完全误导**，排查得从头走一遍。
        //   这里把真实原因回传给调用方（它写进 `qqbot-extpanel-diag.log`）。
        // ⚠️ 数字是「**被跳过的正则匹配次数**」，不是"声明处数"：
        //    两个 pattern（`export const …` 与 `const …`）会命中同一处声明各一次。
        //    这么写免得看日志的人以为"注释里有 2 份声明"。
        onMiss(`没找到可用声明（注释里跳过 ${skippedCommentAt.size} 次匹配，字符串区间里跳过 ${skippedStringAt.size} 次，`
          + `值不是对象字面量 ${notObjectAt.size} 次；同一处声明会被两个正则各计一次）`);
      }
    }
    if (start < 0) return null;

    // 括号配对（跳过字符串/模板/注释里的括号）
    let depth = 0;
    let i = start;
    let inStr = '';
    let inLineComment = false;
    let inBlockComment = false;
    let end = -1;
    while (i < src.length) {
      const ch = src[i];
      const nxt = src[i + 1];

      if (inLineComment) { if (ch === '\n') inLineComment = false; i++; continue; }
      if (inBlockComment) { if (ch === '*' && nxt === '/') { inBlockComment = false; i += 2; continue; } i++; continue; }
      if (inStr) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === inStr) inStr = '';
        i++; continue;
      }
      if (ch === '/' && nxt === '/') { inLineComment = true; i += 2; continue; }
      if (ch === '/' && nxt === '*') { inBlockComment = true; i += 2; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; i++; continue; }

      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) { end = i + 1; break; }
      }
      i++;
    }
    if (end < 0) {
      onMiss?.('括号不配对（声明可能跨了几百行，或语法有误）');
      return null;
    }

    const literal = src.slice(start, end);
    let page = null;
    try {
      // 只求值这个对象字面量；扩展本来就允许执行任意代码（handler），这里不引入新风险
      page = new Function('return (' + literal + ')')();
    } catch (e) {
      onMiss?.(`求值失败: ${(e && e.message) || e}`);
      return null;
    }
    if (!page || typeof page !== 'object') {
      onMiss?.('求值结果不是对象');
      return null;
    }
    return {
      title: String(page.title || ''),
      desc: String(page.desc || ''),
      schema: Array.isArray(page.schema) ? page.schema : [],
      _src: true,
    };
  }

  async function readExtSettingsPage(absFile) {
    // 诊断落盘（宿主进程里 import 扩展拿不到导出时用）
    const diag = (msg) => {
      try {
        const p = join(process.env.USERPROFILE || process.env.HOME || homedir(), 'qqbot-extpanel-diag.log');
        appendFileSync(p, new Date().toISOString() + ' ' + msg + '\n');
      } catch { /* ignore */ }
    };
    // ① 先走源码解析（最稳，不依赖宿主 import 行为）
    try {
      let missWhy = '';
      const parsed = parseSettingsPageFromSource(absFile, (why) => { missWhy = why; });
      diag('source-parse ' + (parsed ? ('ok schemaLen=' + parsed.schema.length) : ('miss: ' + missWhy)));
      if (parsed && parsed.schema.length > 0) return parsed;
    } catch (e) {
      diag('source-parse ERROR ' + String((e && e.message) || e));
    }

    // ② 源码里没有 schema，再退回执行模块
    try {
      const url = pathToFileURL(absFile).href + '?v=' + Date.now();
      diag('import start abs=' + absFile + ' url=' + url.slice(0, 160));
      const mod = await import(url);
      const keys = mod && typeof mod === 'object' ? Object.keys(mod) : [];
      diag('import ok keys=[' + keys.join(',') + '] typeofDefault=' + typeof (mod && mod.default));
      const page = mod && (mod.qqbotSettingsPage || (mod.default && mod.default.qqbotSettingsPage));
      diag('page=' + (page ? ('object schemaLen=' + (Array.isArray(page.schema) ? page.schema.length : 'notArray')) : String(page)));
      if (!page || typeof page !== 'object') {
        // 文件里没有 qqbotSettingsPage：把实际导出键回传，前端能直接看出问题
        const keys = mod && typeof mod === 'object' ? Object.keys(mod) : [];
        return { title: '', desc: '', schema: [], _miss: true, _keys: keys };
      }
      return {
        title: String(page.title || ''),
        desc: String(page.desc || ''),
        schema: Array.isArray(page.schema) ? page.schema : [],
      };
    } catch (e) {
      diag('import ERROR: ' + String((e && e.stack) || e).slice(0, 500));
      return { title: '', desc: '', schema: [], _err: String((e && e.message) || e) };
    }
  }

  /**
   * GET /api/qqbot-settings/ext-panel?kind=&file=&cwd=
   *   读某个扩展的设置声明 + 当前值
   * POST /api/qqbot-settings/ext-panel
   *   body: { kind, file, cwd, values }
   *   写回配置
   */
  /**
   * 在「内置目录 + 所有扩展包」里找某个扩展文件（2026-10-24 修）
   *
   * 原实现只 join(dataRoot, '.qqbot-extensions', kind, file) —— 扩展包里的扩展根本找不到，
   * 面板点开会显示「没有声明配置项」（主人实测发现）。
   */
  function findExtFileInAnyRoot(dataRoot, kind, file) {
    const name = basename(String(file || ''));
    if (!name) return '';
    const roots = [join(dataRoot, '.qqbot-extensions', kind)];
    const packsRoot = join(dataRoot, 'extension-packs');
    let packs = [];
    try { packs = readdirSync(packsRoot); } catch { packs = []; }
    for (const p of packs) {
      const d = join(packsRoot, p, kind);
      try { if (statSync(d).isDirectory()) roots.push(d); } catch { /* 没这个 kind */ }
    }
    for (const dir of roots) {
      const abs = join(dir, name);
      try { if (statSync(abs).isFile()) return abs; } catch { /* 继续找 */ }
    }
    return '';
  }

  /**
   * 递归查找（兜底）：有些扩展可能放在更深层（如 tools/lib/ 下的辅助模块）
   */
  function findExtFileDeep(dataRoot, kind, file) {
    const name = basename(String(file || ''));
    if (!name) return '';
    const bases = [join(dataRoot, '.qqbot-extensions', kind), join(dataRoot, 'extension-packs')];
    function walk(dir, depth) {
      if (depth > 4) return '';
      let entries = [];
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return ''; }
      for (const e of entries) {
        const full = join(dir, e.name);
        if (e.isFile() && e.name === name) return full;
      }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const r = walk(join(dir, e.name), depth + 1);
        if (r) return r;
      }
      return '';
    }
    for (const b of bases) {
      const r = walk(b, 0);
      if (r) return r;
    }
    return '';
  }

  route(ctx, ['GET', 'POST'], '/api/qqbot-settings/ext-panel', async (req, res) => {
    try {
      const q = new URL(req.url, 'http://localhost').searchParams;
      let kind = '';
      let file = '';
      let cwdParam = '';
      let values = null;

      if (req.method === 'GET') {
        kind = String(q.get('kind') || '').trim();
        file = String(q.get('file') || '').trim();
        cwdParam = String(q.get('cwd') || '').trim();
      } else {
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
        kind = String(body.kind || '').trim();
        file = String(body.file || '').trim();
        cwdParam = String(body.cwd || '').trim();
        values = body.values && typeof body.values === 'object' ? body.values : {};
      }

      if (!kind || !file) return writeJson(res, 400, { error: 'kind 与 file 必填' });

      // 定位文件（只允许 EXT_KINDS 内的六类，防路径逃逸）
      const { dataRoot } = resolveDataRootForWorkspace(cwdParam);
      if (!dataRoot) return writeJson(res, 500, { error: '推不出 dataRoot' });
      // 内置目录 + 所有扩展包里找（扩展包的扩展不在 .qqbot-extensions 下）
      let abs = findExtFileInAnyRoot(dataRoot, kind, file);
      if (!abs) abs = findExtFileDeep(dataRoot, kind, file);
      if (!abs) {
        return writeJson(res, 404, { error: '扩展文件不存在：' + file + '（已在内置目录与 extension-packs 下查找）' });
      }

      const extId = String(file).replace(/\.(mjs|js|cjs)$/i, '');
      const secretKeysOf = (pg) => new Set(
        (Array.isArray(pg?.schema) ? pg.schema : [])
          .filter((f) => f && f.secret === true && typeof f.key === 'string' && f.key)
          .map((f) => f.key),
      );

      if (req.method === 'GET') {
        const page = await readExtSettingsPage(abs);
        const pageValid = Boolean(page && !page._err && !page._miss && Array.isArray(page.schema) && page.schema.length > 0);
        // 当前值
        let current = {};
        const cfgPath = extConfigPath(dataRoot, extId);
        try { if (cfgPath && existsSync(cfgPath)) current = JSON.parse(readFileSync(cfgPath, 'utf8')); } catch { current = {}; }
        // ★ 2026-12-19（fail-closed）：
        //   · 正常解析出 schema → 仅对 secret:true 及敏感键名回显掩码；
        //   · schema 解析失败/缺失 → 绝不下发明文值，直接返回空对象 values: {}（前端也不会渲染表单）。
        const secKeys = secretKeysOf(page);
        const respValues = pageValid ? redactExtConfigObj(current, secKeys) : {};
        return writeJson(res, 200, {
          ok: true,
          extId,
          foundAt: abs,
          file: abs,
          page: page || { title: '', desc: '', schema: [] },
          values: respValues,
          configPath: cfgPath,
        });
      }

      // POST：写回（不依赖重新解析/import 扩展源码；遇到 SECRET_MASK 必须能在磁盘原配置中核验并保留原值，否则 fail-closed 拒写）
      const cfgPath = extConfigPath(dataRoot, extId);
      if (!cfgPath) return writeJson(res, 400, { error: 'extId 不合法' });
      const prep = prepareSecretPreservingWrite(cfgPath, values, false);
      if (!prep.ok) return writeJson(res, prep.status || 409, { ok: false, error: prep.error });
      try {
        mkdirSync(dirname(cfgPath), { recursive: true });
        writeFileSync(cfgPath, JSON.stringify(prep.data, null, 2), 'utf8');
      } catch (e) {
        return writeJson(res, 500, { error: '写入失败: ' + String((e && e.message) || e) });
      }
      return writeJson(res, 200, { ok: true, configPath: cfgPath });
    } catch (e) {
      writeJson(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  });

  /**
   * 工作区转义目录名 → 真实路径（与扩展 commands/会话列表.mjs 的 wsPath 同款规则）
   *   --D-newwenjianjia-aiwork-~9CB8~9C7C~5A18--  ⇒  D:\newwenjianjia\aiwork\鲸鱼娘
   *   '-' = 分隔符；'~XXXX' = 一个 UTF-16 码元；首段单字母 = 盘符
   */
  /**
   * `~/.dsh/sessions/{转义目录名}` → 工作区真实路径。
   *
   * 2026-10-24 修 issue #19：这里原来自己写了一遍解码（和 decodeSessionDirName 重复），
   * 而且有三个叠加缺陷：
   *   ① `segs.join(String.fromCharCode(92, 92))` —— 拼出了**两个**反斜杠字符；
   *   ② 分隔符写死反斜杠，POSIX 上直接坏；
   *   ③ 目录名转义时根部的 `/` 就丢了，还原后也没补。
   * 结果 Android/Linux 上还原成 `storage\\emulated\\0\\大肥鱼` —— 相对路径，
   * 扩展面板拿它去 readdirSync 必然落空，三块计数全 0。
   *
   * 现在直接复用 decodeSessionDirName（那边已经按盘符/POSIX 分支处理过）。
   */
  function wsPathFromDir(dir) {
    return decodeSessionDirName(String(dir || ''));
  }

  /**
   * 用 sessionId 反查它属于哪个工作区（DSH 把会话存在 ~/.dsh/sessions/{工作区转义}/{会话id}/）
   * 返回工作区真实路径；找不到返回 ''。
   */
  function resolveWorkspaceBySid(sid) {
    const id = String(sid || '').trim();
    if (!id) return '';
    const home = process.env.USERPROFILE || process.env.HOME || homedir();
    const root = join(home, '.dsh', 'sessions');
    let wsDirs = [];
    try { wsDirs = readdirSync(root); } catch { return ''; }
    // 会话目录名可能是纯 uuid，也可能带 'session-' 前缀，两种都认
    const candidates = [id, 'session-' + id];
    for (const ws of wsDirs) {
      if (!ws.startsWith('--') || ws.includes('~deleting-')) continue;
      const wsDir = join(root, ws);
      let subs = [];
      try { subs = readdirSync(wsDir); } catch { continue; }
      for (const sub of subs) {
        if (candidates.includes(sub)) return wsPathFromDir(ws);
      }
    }
    return '';
  }

  /**
   * 扩展启停开关（2026-10-24）
   * POST /api/qqbot-settings/ext-toggle
   *   body: { cwd?, kind, file, enabled }
   *   写 {dataRoot}/.qqbot-extensions/.state/ext-disabled.json
   */
  route(ctx, 'POST', '/api/qqbot-settings/ext-toggle', async (req, res) => {
    try {
      const body = await readJsonBody(req);
      if (!body || typeof body !== 'object') return writeJson(res, 400, { error: 'bad body' });
      const kind = String(body.kind || '').trim();
      const file = String(body.file || '').trim();
      const enabled = body.enabled !== false;
      const cwdParam = String(body.cwd || '').trim();
      if (!kind || !file) return writeJson(res, 400, { error: 'kind 与 file 必填' });

      const { dataRoot } = resolveDataRootForWorkspace(cwdParam);
      if (!dataRoot) return writeJson(res, 500, { error: '推不出 dataRoot' });

      let abs = findExtFileInAnyRoot(dataRoot, kind, file);
      if (!abs) abs = findExtFileDeep(dataRoot, kind, file);
      if (!abs) return writeJson(res, 404, { error: '扩展文件不存在：' + file });

      const { readDisabledKeys, writeDisabledKeys, extDisabledKey } = await import('./dist/features/ext-packs.js');
      const key = extDisabledKey(dataRoot, abs);
      const set = readDisabledKeys(dataRoot);
      if (enabled) set.delete(key); else set.add(key);
      writeDisabledKeys(dataRoot, [...set]);

      // ★ 2026-10-24：立刻热重载，不用重启宿主
      //   ext-reload.ts 是项目里现成的重载注册表（middleware-setup 启动时注册了各 reloader），
      //   走它就不用自己碰 manager/闭包。工具（tools/）由 SessionManager.reloadAllChannelTools 负责。
      // ★ 2026-12-18（PR #154 复审）：
      //   ① 注册表的 key 是运行时 `dataRootOf()` 解析出的**绝对路径**，这里必须先 `resolve()`，
      //      否则配置里写相对 dataRoot 时命令/入站重载按原样查找必然失败；
      //   ② 找到本实例的整体重载器时**只调它一次**（它内部已按本实例 dataRoot 依次重载命令/入站/出站 + 工具），
      //      不再先单刷三套再整体刷一遍（每次点开关都重复热加载两次）；找不到时才回落单独刷三套。
      const absRoot = resolve(String(dataRoot));
      const reloaded = { commands: '', inbound: '', outbound: '', tools: '' };
      const normRoot = (p) => {
        const s = resolve(String(p || ''));
        if (process.platform !== 'win32') return s.replace(/\/+$/, '');
        return s.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
      };
      let toolReloader;
      try {
        const reg = globalThis.__qqbotReloaders;
        if (reg instanceof Map) {
          const want = normRoot(absRoot);
          for (const [k, v] of reg.entries()) {
            if (typeof v === 'function' && k && normRoot(k) === want) { toolReloader = v; break; }
          }
          // 单实例兼容回退：**仅限请求没有显式指定账号（cwd）时**。
          //   多账号部署里只启了 A、在设置页切到已停用的 B 点开关时，绝不能把 A 的重载器捞出来串刷、还把 B 误报成「已重载」。
          if (typeof toolReloader !== 'function' && reg.size === 1 && !cwdParam) {
            const only = [...reg.values()][0];
            if (typeof only === 'function') toolReloader = only;
          }
        }
      } catch { /* ignore */ }

      if (typeof toolReloader === 'function') {
        try {
          const summary = String((await toolReloader()) || '');
          const pick = (prefix) => {
            const line = summary.split(/\r?\n/).find((l) => l.startsWith(prefix));
            if (!line) return 'ok';
            const body = line.slice(prefix.length).trim();
            return /尚未注册|失败/.test(body) ? ('失败: ' + body) : body;
          };
          reloaded.commands = pick('扩展命令:');
          reloaded.inbound = pick('入站扩展:');
          reloaded.outbound = pick('出站扩展:');
          reloaded.tools = '已重载';
          reloaded.toolsSummary = summary.slice(0, 300);
        } catch (e) {
          reloaded.tools = '失败: ' + String((e && e.message) || e);
        }
      } else {
        try {
          const mod = await import('./dist/features/ext-reload.js');
          if (typeof mod.reloadExtCommands === 'function') {
            const r = await mod.reloadExtCommands(absRoot);
            reloaded.commands = (r && r.error) ? ('失败: ' + r.error) : ((r && r.names) ? r.names.length + ' 个' : 'ok');
          }
          if (typeof mod.reloadExtInbound === 'function') {
            const r = await mod.reloadExtInbound(absRoot);
            reloaded.inbound = (r && r.error) ? ('失败: ' + r.error) : 'ok';
          }
          if (typeof mod.reloadExtOutbound === 'function') {
            const r = await mod.reloadExtOutbound(absRoot);
            reloaded.outbound = (r && r.error) ? ('失败: ' + r.error) : 'ok';
          }
        } catch (e) {
          reloaded.error = String((e && e.message) || e);
        }
        reloaded.tools = '需 /tools-reload（没找到对应实例的 reloader）';
      }

      writeJson(res, 200, { ok: true, key, enabled, disabled: [...set], reloaded });
    } catch (e) {
      writeJson(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // 插件市场（2026-10-24）
  //
  // 索引仓库：zaofan-make/dsh-qqbot-plugins，根目录 index.json：
  //   {
  //     "version": 1,
  //     "updated": "2026-10-24",
  //     "plugins": [
  //       { "id":"demo-author", "name":"示例扩展包", "author":"做早饭", "version":"1.0.0",
  //         "description":"…", "homepage":"…", "repo":"zaofan-make/dsh-qqbot-plugins",
  //         "path":"packs/demo-author", "tags":["示例"], "kinds":["tools","commands"] }
  //     ]
  //   }
  //
  // 安装 = 用 GitHub API 递归拉 path 下所有文件，落到 {dataRoot}/extension-packs/{id}/
  //   （不用 zip：Node 没内置解压，tar 不认 zip；API 递归最稳，还能挑文件）
  // 卸载 = 删目录（先确认它在 extension-packs 下，防误删）
  // ═══════════════════════════════════════════════════════════════════════════

  // 索引地址：国内直连 raw.githubusercontent.com 常年不通（主人实测 fetch failed），
  // 所以按顺序试多个源，第一个成功的就用；回执里会带上用的是哪个。
  const MARKET_REPO = 'zaofan-make/dsh-qqbot-plugins';
  const MARKET_BRANCH = 'main';
  // 索引源顺序（2026-10-24 改）：**实时源优先**
  //   jsDelivr 对 @main 有缓存，刚合并的提交在它那儿看不到（实测面板一直只有 1 个插件，
  //   而 raw 上已经是 3 个）。所以索引不能把 jsDelivr 放第一位 ——
  //   它只留作最后的兜底（CDN 稳，但内容可能滞后）。
  //   注意：**插件文件**下载仍然用 jsDelivr（文件内容不变，缓存无害，且墙内稳定）。
  const MARKET_SOURCES = [
    'https://gh-proxy.com/https://raw.githubusercontent.com/' + MARKET_REPO + '/' + MARKET_BRANCH + '/index.json',
    'https://raw.githubusercontent.com/' + MARKET_REPO + '/' + MARKET_BRANCH + '/index.json',
    'https://ghproxy.net/https://raw.githubusercontent.com/' + MARKET_REPO + '/' + MARKET_BRANCH + '/index.json',
    'https://cdn.jsdelivr.net/gh/' + MARKET_REPO + '@' + MARKET_BRANCH + '/index.json',
  ];
  const MARKET_INDEX_URL = MARKET_SOURCES[0];   // 兼容旧引用（展示用）

  /** 依次试多个索引源，返回 { json, source } */
  async function fetchMarketIndex() {
    const errs = [];
    for (const url of MARKET_SOURCES) {
      try {
        // 2026-10-25 修：jsDelivr 对 @main 有 CDN 缓存（实测删了目录它还返回旧的 4 个包）。
        //   前三个源拿到的就是最新内容，但都超时时会走到 jsdelivr 拿到陈旧索引 ——
        //   所以每个源都拼一个 __cb 时间戳：GitHub raw 忽略它，jsDelivr 当新 URL 绕开缓存。
        const bust = url + (url.indexOf("?") >= 0 ? "&" : "?") + "__cb=" + Date.now();
        const txt = await fetchText(bust, 8000);
        const j = JSON.parse(txt);
        if (!Array.isArray(j.plugins)) j.plugins = [];
        return { json: j, source: url };
      } catch (e) {
        errs.push(url.split('/')[2] + ': ' + String((e && e.message) || e));
      }
    }
    throw new Error('所有索引源都失败 → ' + errs.join(' | '));
  }

  /**
   * jsDelivr 文件地址（2026-10-24）
   * 墙内 raw.githubusercontent.com / api.github.com / data.jsdelivr.com 都连不上，
   * 实测只有 cdn.jsdelivr.net 通 —— 文件内容也走它。
   */
  /**
   * 插件文件的多源候选（2026-10-25 修）
   *
   * 旧实现只用 cdn.jsdelivr.net，注释写"文件内容不变，缓存无害"——
   * 但作者发新版后 jsDelivr 的 @main 缓存还停在旧内容，于是：
   *   index.json 走 raw 拿到 version 1.0.5（新）
   *   文件走 jsDelivr 拿到 handler/parameters（旧，v1.0.4 之前的）
   * → 装出来的包"元数据是新的、代码是旧的"，工具直接不加载。
   *
   * 现在文件和索引用同一套顺序：实时源优先，jsDelivr 只做最后兜底。
   */
  function fileUrlCandidates(repo, branch, relPath) {
    const segs = String(relPath).replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/');
    const b = branch || 'main';
    const raw = repo + '/' + b + '/' + segs;
    return [
      'https://gh-proxy.com/https://raw.githubusercontent.com/' + raw,
      'https://raw.githubusercontent.com/' + raw,
      'https://ghproxy.net/https://raw.githubusercontent.com/' + raw,
      'https://cdn.jsdelivr.net/gh/' + repo + '@' + b + '/' + segs,
    ];
  }

  /** 兼容旧引用：取候选里的 jsDelivr 那条 */
  function jsdelivrFileUrl(repo, branch, relPath) {
    const segs = String(relPath).replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/');
    return 'https://cdn.jsdelivr.net/gh/' + repo + '@' + (branch || 'main') + '/' + segs;
  }

  /** 把 GitHub raw / API 下载链换成可用镜像（封面图等前端直接用） */
  function mirrorUrl(url) {
    if (!url) return url;
    const s = String(url);
    if (s.indexOf('raw.githubusercontent.com/') >= 0) {
      const tail = s.split('raw.githubusercontent.com/')[1];     // owner/repo/branch/path
      return 'https://cdn.jsdelivr.net/gh/' + tail;
    }
    return s;
  }

  /**
   * 市场代理配置（2026-10-24 主人要求）
   *
   * 背景：墙内 raw.githubusercontent.com / api.github.com / data.jsdelivr.com 全连不上，
   *   而 Node 原生 fetch **不读 HTTP_PROXY 环境变量**（Node 18+ 就这么设计的），
   *   面板里点了安装就是一句干巴巴的 "fetch failed"。
   *   这里给一个手动填代理的口子，填了就所有市场请求都走它。
   *
   * 落盘：{dataRoot}/.qqbot-extensions/.state/market-config.json
   *   { "proxy": "http://127.0.0.1:29290" }
   *
   * 实现：用 curl 子进程（Windows 10+ 自带 curl.exe；比手写 CONNECT 稳）。
   *   没配代理时仍走原生 fetch（大陆 CDN 如 cdn.jsdelivr.net 通常直连没问题）。
   */
  function marketConfigPath(dataRoot) {
    return join(dataRoot, '.qqbot-extensions', '.state', 'market-config.json');
  }

  function readMarketConfig(dataRoot) {
    try {
      const p = marketConfigPath(dataRoot);
      if (!existsSync(p)) return {};
      const j = JSON.parse(readFileSync(p, 'utf8'));
      return j && typeof j === 'object' ? j : {};
    } catch { return {}; }
  }

  function writeMarketConfig(dataRoot, cfg) {
    try {
      const p = marketConfigPath(dataRoot);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, JSON.stringify(cfg, null, 2), 'utf8');
      return true;
    } catch { return false; }
  }

  /**
   * 用 curl 走代理取文本（**异步**，Batch 3.5）。
   *
   * 原来 `execFileSync` 会**同步阻塞事件循环**最多 15~20 秒 —— 这期间面板所有请求
   * （心跳、群列表、聊天页）全部挂起。改成 `execFile` 回调式 Promise 后，等待期间照样响应。
   * ⚠️ 调用点必须 `await`（两处，都在 async 函数里）。
   */
  function curlText(url, proxy, timeoutMs) {
    const args = ['-sS', '--max-time', String(Math.ceil((timeoutMs || 15000) / 1000)), '-L'];
    if (proxy) args.push('-x', proxy);
    args.push('-H', 'User-Agent: dsh-qqbot-plugin-market', url);
    return new Promise((resolve, reject) => {
      execFile(
        'curl',
        args,
        { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, timeout: (timeoutMs || 15000) + 5000 },
        (err, stdout) => {
          if (err) { reject(err); return; }
          resolve(Buffer.from(stdout).toString('utf8'));
        },
      );
    });
  }

  /** 取 GitHub raw 文本（带超时与 UA，GitHub 要 UA） */
  async function fetchText(url, timeoutMs) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs || 12000);
    try {
      const r = await fetch(url, {
        signal: ac.signal,
        headers: { 'User-Agent': 'dsh-qqbot-plugin-market', 'Accept': 'application/vnd.github+json' },
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } finally {
      clearTimeout(t);
    }
  }

  /**
   * GET /api/qqbot-settings/market?cwd=
   *   → { ok, index:{plugins:[…]}, installed:['demo-author'…], packsRoot, indexUrl }
   */
  route(ctx, 'GET', '/api/qqbot-settings/market', async (req, res) => {
    try {
      const q = new URL(req.url, 'http://localhost').searchParams;
      const cwdParam = String(q.get('cwd') || '').trim();
      let { dataRoot } = resolveDataRootForWorkspace(cwdParam);
      // ★ 2026-10-29（issue #29）：从**设置页**进「扩展 → 市场」时，前端 curWorkspaceCwd()
      //   拿不到当前会话（既没有 sessions 快照、localStorage 也没有），于是请求**不带 cwd** ⇒
      //   原来直接 500「推不出 dataRoot」，页面就显示 "0 / 0 个插件"。
      //   这里加兜底：任意已配置实例的数据根 → 该工作区的 dshqqbot → process.cwd()。
      if (!dataRoot) {
        try {
          const { bots } = parsePatch();
          for (const b of (bots || [])) {
            const cfg = (b && b.cfg) || {};
            const dr = String(cfg.dataRoot || '').trim()
              || (cfg.cwd ? join(absCwd(cfg.cwd) || String(cfg.cwd), 'dshqqbot') : '');
            if (dr) { dataRoot = dr; break; }
          }
        } catch { /* ignore */ }
      }
      if (!dataRoot) dataRoot = join(process.cwd(), 'dshqqbot');
      if (!dataRoot) return writeJson(res, 500, { error: '推不出 dataRoot' });
      const packsRoot = join(dataRoot, 'extension-packs');
      const mcfg = readMarketConfig(dataRoot);
      const curProxy = String(mcfg.proxy || '');

      let index = { plugins: [] };
      let indexErr = '';
      let indexSource = '';
      try {
        const r = curProxy
          ? { json: JSON.parse(await curlText(MARKET_SOURCES[0], curProxy, 15000)), source: MARKET_SOURCES[0] + '（走代理 ' + curProxy + '）' }
          : await fetchMarketIndex();
        index = r.json;
        indexSource = r.source;
        // 封面等图片地址换成镜像，否则前端在墙内显示不出来
        for (const p of index.plugins) if (p && p.cover) p.cover = mirrorUrl(p.cover);
      } catch (e) {
        indexErr = String((e && e.message) || e);
      }

      // installed 带上本地版本，前端才能判断「有没有新版可升」
      let installed = [];
      try {
        installed = readdirSync(packsRoot)
          .filter((n) => statSync(join(packsRoot, n)).isDirectory())
          .map((n) => {
            let version = '';
            try {
              const mf = join(packsRoot, n, 'qqbot-pack.json');
              if (existsSync(mf)) version = String(JSON.parse(readFileSync(mf, 'utf8')).version || '');
            } catch {}
            return { id: n, version };
          });
      } catch { installed = []; }

      // 2026-10-25：带上当前插件版本，市场卡片据此对照扩展包声明的 minPluginVersion
      writeJson(res, 200, { ok: true, index, indexErr, indexSource, proxy: curProxy, installed, packsRoot, pluginVersion: PLUGIN_VERSION, indexUrl: MARKET_INDEX_URL + '（多源，实际用: ' + (indexSource || '无') + '）' });
    } catch (e) {
      writeJson(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  });

  /**
   * POST /api/qqbot-settings/market/install
   *   body: { cwd?, id }
   *   按索引里的 repo/path 拉全部文件，写到 extension-packs/{id}/
   */
  /**
   * POST /api/qqbot-settings/market/config
   *   body: { cwd?, proxy }
   *   存市场配置（目前只有 proxy）
   */
  route(ctx, 'POST', '/api/qqbot-settings/market/config', async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const cwdParam = String((body && body.cwd) || '').trim();
      const { dataRoot } = resolveDataRootForWorkspace(cwdParam);
      if (!dataRoot) return writeJson(res, 500, { error: '推不出 dataRoot' });
      const cfg = readMarketConfig(dataRoot);
      if (body && typeof body.proxy === 'string') cfg.proxy = body.proxy.trim();
      const ok = writeMarketConfig(dataRoot, cfg);
      writeJson(res, ok ? 200 : 500, { ok, config: cfg, path: marketConfigPath(dataRoot) });
    } catch (e) {
      writeJson(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  });

  route(ctx, 'POST', '/api/qqbot-settings/market/install', async (req, res) => {
    try {
      const rawType = String((req.headers && req.headers['content-type']) || '');
      const body = await readJsonBody(req);
      const id = String((body && body.id) || '').trim();
      const cwdParam = String((body && body.cwd) || '').trim();
      if (!body || typeof body !== 'object') {
        return writeJson(res, 400, { stage: 'parse', error: '请求体解析失败（body 为空或不是 JSON）', contentType: rawType });
      }
      if (!id) {
        return writeJson(res, 400, { stage: 'id', error: 'id 必填', got: body });
      }
      if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
        return writeJson(res, 400, { stage: 'id-format', error: 'id 只允许字母数字-_', got: id });
      }

      const { dataRoot } = resolveDataRootForWorkspace(cwdParam);
      if (!dataRoot) return writeJson(res, 500, { error: '推不出 dataRoot' });

      // 拉索引找到这一条
      const idxR = await fetchMarketIndex();
      const idx = idxR.json;
      const item = (idx.plugins || []).find((p) => p && p.id === id);
      if (!item) return writeJson(res, 404, { error: '索引里没有这个插件: ' + id, indexSource: idxR.source, ids: (idx.plugins || []).map((x) => x && x.id) });
      if (!item.repo || !item.path) return writeJson(res, 400, { stage: 'repo-path', error: '索引条目缺 repo/path', item });

      // 文件清单来自索引的 files 字段 —— 不走 GitHub 目录 API（墙内连不上）。
      const list = Array.isArray(item.files) ? item.files : [];
      if (!list.length) {
        return writeJson(res, 400, {
          stage: 'files',
          error: '索引条目缺 files 清单',
          indexSource: idxR.source,
          itemKeys: Object.keys(item),
          item,
        });
      }

      const dest = join(dataRoot, 'extension-packs', id);
      mkdirSync(dest, { recursive: true });
      const branch = item.branch || 'main';
      const destNorm = dest.replace(/\\/g, '/');

      // ★ 评审 Minor：**先生成任务函数、再按固定并发池执行** ——
      //   原来 `list.map(async ...)` + `Promise.all` 会一次性起 200 个 curl 子进程
      //   （每个 32MiB 输出上限只限单进程，不限总量）。
      const MARKET_CONC = 5;
      const mcfg2 = readMarketConfig(dataRoot);
      const px = String(mcfg2.proxy || '');
      const tasks = list.map((rel) => async () => {
        const relPath = String(rel).replace(/^\.?\/+/, '');
        if (!relPath) return { ok: false, rel, err: '空路径' };
        const abs = join(dest, relPath);
        if (!abs.replace(/\\/g, '/').startsWith(destNorm + '/')) return { ok: false, rel, err: '路径越界' };
        try {
          mkdirSync(dirname(abs), { recursive: true });
          const urls = fileUrlCandidates(item.repo, branch, String(item.path) + '/' + relPath);
          let content = null;
          let lastErr = '';
          for (const u of urls) {
            try {
              content = px ? await curlText(u, px, 20000) : await fetchText(u, 20000);
              break;
            } catch (e) {
              lastErr = String((e && e.message) || e);
            }
          }
          if (content == null) throw new Error('所有源都失败 → ' + lastErr);
          writeFileSync(abs, content, 'utf8');
          return { ok: true, rel };
        } catch (e) {
          return { ok: false, rel, err: String((e && e.message) || e) };
        }
      });
      // ★ 固定并发池：每批最多 MARKET_CONC 个 curl（不再一次性拉起上百个进程）
      const results = [];
      for (let i = 0; i < tasks.length; i += MARKET_CONC) {
        results.push(...(await Promise.all(tasks.slice(i, i + MARKET_CONC).map((f) => f()))));
      }
      let written = 0; const failed = [];
      for (const r of results) {
        if (r.ok) written++;
        else failed.push(r.rel + ': ' + (r.err || '未知'));
      }

      // ★ 2026-10-27（主人问：市场装完包能自动铺 UI 吗）：
      //   能，但原来只在**插件启动时**铺（installExtUi 在 apply 里跑），
      //   装完包不重启就看不到那张卡。这里装完立刻铺一次 —— 扩展包里的
      //   slot=settings 卡片会自动归位到 {PROFILE_ROOT}/.qqbot-extensions/ui/。
      let uiSeeded = null;
      try {
        const seedMod = await import('./dist/features/ext-ui-seed.js');
        const profileRoot = String(process.env.DSH_PROFILE_DIR || process.env.DSH_PROFILE_ROOT || '').trim();
        const r = seedMod.installExtUi({ dataRoot, profileRoot });
        uiSeeded = { installed: r.installed.length, skipped: r.skipped.length, errors: r.errors };
      } catch (e) {
        uiSeeded = { error: e instanceof Error ? e.message : String(e) };
      }
      // 2026-10-30 修 issue #32：这里原本写 files.length，但作用域里只有 list（files 根本不存在）
      //   ⇒ ReferenceError 被外层 catch 成 500 ⇒「文件已写入却提示安装失败、卡片也不变已安装」。
      writeJson(res, 200, { ok: written > 0, written, total: list.length, failed, dest, uiSeeded });
    } catch (e) {
      writeJson(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  });

  /**
   * POST /api/qqbot-settings/market/remove
   *   body: { cwd?, id }
   */
  route(ctx, 'POST', '/api/qqbot-settings/market/remove', async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const id = String((body && body.id) || '').trim();
      const cwdParam = String((body && body.cwd) || '').trim();
      if (!id) return writeJson(res, 400, { error: 'id 必填' });
      if (!/^[a-zA-Z0-9_-]+$/.test(id)) return writeJson(res, 400, { error: 'id 只允许字母数字-_' });

      const { dataRoot } = resolveDataRootForWorkspace(cwdParam);
      if (!dataRoot) return writeJson(res, 500, { error: '推不出 dataRoot' });
      const packsRoot = join(dataRoot, 'extension-packs');
      const target = join(packsRoot, id);
      const norm = (p) => p.replace(/\\/g, '/');
      if (!norm(target).startsWith(norm(packsRoot) + '/')) return writeJson(res, 400, { error: '路径越界' });
      if (!existsSync(target)) return writeJson(res, 404, { error: '没装: ' + id });

      rmSync(target, { recursive: true, force: true });
      writeJson(res, 200, { ok: true, removed: target });
    } catch (e) {
      writeJson(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  });

  route(ctx, 'GET', '/api/qqbot-settings/extensions', async (req, res) => {
    try {
      // ★ 2026-10-24 修：优先用 ?cwd=（当前会话的工作区），扩展目录跟着工作区走
      //   原先只用 resolveContextlessDataRoot()（=首个 bot 实例的 dataRoot），
      //   切换会话到别的工作区后面板还指向老工作区，主人实测发现。
      // 工作区来源优先级：?cwd= ＞ ?sid= 反查 ＞ 默认 dataRoot
      let cwdParam = '';
      let sidParam = '';
      try {
        const q = new URL(req.url, 'http://localhost').searchParams;
        cwdParam = String(q.get('cwd') || '').trim();
        sidParam = String(q.get('sid') || '').trim();
      } catch { /* ignore */ }
      let wsResolvedBy = cwdParam ? 'cwd' : '';
      if (!cwdParam && sidParam) {
        const bySid = resolveWorkspaceBySid(sidParam);
        if (bySid) { cwdParam = bySid; wsResolvedBy = 'sid'; }
      }
      // ★ 尊重 bot 配置里的 dataRoot（主人 2026-10-24 指出）
      const _dr = resolveDataRootForWorkspace(cwdParam);
      const dataRoot = _dr.dataRoot;
      if (!dataRoot) return writeJson(res, 200, { ok: false, error: '推不出 dataRoot（还没绑过机器人？）' });

      const builtinRoot = join(dataRoot, '.qqbot-extensions');
      const builtin = scanExtRoot(builtinRoot, dataRoot);

      // ① 内置目录
      const result = {
        ok: true,
        dataRoot,
        workspaceCwd: cwdParam || '',
        workspaceFrom: wsResolvedBy || 'default',
        dataRootFrom: _dr.source,
        builtinRoot,
        builtin,
        // 2026-10-25：当前插件版本（面板直观显示；扩展包可比对它声明最低要求）
        pluginVersion: PLUGIN_VERSION,
        packsRoot: join(dataRoot, 'extension-packs'),
        packs: [],
      };

      // ② 扩展包：扫 packsRoot 下每个子目录
      const packsRoot = result.packsRoot;
      let packNames = [];
      try { packNames = readdirSync(packsRoot); } catch { packNames = []; }
      for (const name of packNames) {
        const dir = join(packsRoot, name);
        let st = null;
        try { st = statSync(dir); } catch { continue; }
        if (!st.isDirectory()) continue;

        // 清单文件（可选）
        let meta = {};
        for (const f of ['qqbot-pack.json', 'pack.json', 'package.json']) {
          const mf = join(dir, f);
          if (!existsSync(mf)) continue;
          try {
            const j = JSON.parse(readFileSync(mf, 'utf8'));
            meta = {
              name: j.name || j.displayName || '',
              author: j.author || (j.author && j.author.name) || '',
              desc: j.description || j.desc || '',
              version: j.version || '',
              homepage: j.homepage || j.repository || '',
              // 2026-10-25：扩展包可声明「需要的最低插件版本」（qqbot-pack.json 的 minPluginVersion）
              minPluginVersion: String(j.minPluginVersion || j.minPlugin || ''),
            };
            break;
          } catch { /* 清单坏了就当没有 */ }
        }

        const scanned = scanExtRoot(dir, dataRoot);
        if (scanned.total === 0) continue;   // 空目录不显示
        result.packs.push({
          dirName: name,
          dir,
          meta,
          kinds: scanned.kinds,
          total: scanned.total,
          // 2026-10-25：版本兼容性（面板据此标红提示"需要插件 ≥ x.y.z"）
          minPluginVersion: meta.minPluginVersion || '',
          versionOk: !meta.minPluginVersion || !PLUGIN_VERSION
            ? true
            : cmpVer(PLUGIN_VERSION, meta.minPluginVersion) >= 0,
        });
      }
      result.packs.sort((a, b) => a.dirName.localeCompare(b.dirName));

      // ③ 汇总：哪几个扩展声明了设置页
      const settingsPages = [];
      const collect = (list, from) => {
        for (const it of list) {
          if (it.hasSettings) settingsPages.push({ from, id: it.id, title: it.settingsTitle || it.id });
        }
      };
      for (const k of EXT_KINDS) collect(builtin.kinds[k], 'builtin');
      for (const p of result.packs) {
        for (const k of EXT_KINDS) collect(p.kinds[k], p.meta.name || p.dirName);
      }
      result.settingsPages = settingsPages;

      // ★ 2026-10-24：统一补启停状态（scanExtKind 是顶层函数，拿不到路由里的 disabledSet）
      let _ds = new Set();
      try {
        const m = await import('./dist/features/ext-packs.js');
        _ds = m.readDisabledKeys(dataRoot);
      } catch { /* 拿不到就当全启用 */ }
      const _root = String(dataRoot).split('\\').join('/').split('/').join('/');
      const _mark = (list) => {
        for (const it of list) {
          const abs = it.__abs || '';
          const rel = abs.split('\\').join('/').split('/').join('/');
          const key = rel.indexOf(_root + '/') === 0 ? rel.slice(_root.length + 1) : abs;
          it.disabled = _ds.has(key);
        }
      };
      for (const k of EXT_KINDS) _mark(builtin.kinds[k] || []);
      for (const pk of result.packs) for (const k of EXT_KINDS) _mark((pk.kinds && pk.kinds[k]) || []);


      writeJson(res, 200, result);
    } catch (e) {
      writeJson(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  });

  // ── 🚀 群发任务「后台自动推进」(2026-09-10 修: 原设计靠 client 每次 list 驱动, 页面不动就永久卡 queued) ──
  // 每隔 BC_TICK_MS 扫全部实例, 有 queued/sending 任务就推进一步(串行 → 天然限频); 单实例失败不影响其他实例。
  // 节流依据(**官方文档已核对**, 群发走的是"主动消息"):
  //   · 群聊: Bot 维度(发送方) 企业认证 60/qpm、未认证 30/qpm；单关系(同一个群) 20/qpm；每群每天最多接收 1000 条；接口 100 QPS
  //   · 单聊: Bot 维度 认证 10/qps、未认证 5/qps 且 30/qpm；单关系 20/qpm
  //   1500ms/条 ≈ 40 条/分钟 —— 跑满认证额度的 2/3, 给"被动回复/定时推送/其它主动消息"留余量。
  //   (原为 5000ms ≈ 12 条/分钟, 仅用掉 1/5 额度, 主人实测嫌慢)
  try {
    const BC_TICK_MS = 1500;
    /** 空载退避：连续 2 轮没活就退到 15s；有活立刻回 1.5s */
    const BC_IDLE_TICK_MS = 15000;
    /**
     * ★★ 评审 Minor：**整段状态与定时器都放进 ctx.effect 内部**。
     *   原来 `bcDisposed` / `bcTimer` / `globalThis.__qqbotWakeBcTick` 在 effect 外面 ——
     *   Cordis 重跑该 effect 时 `bcDisposed` 会永久卡 true、全局钩子也挂不回来。
     *   现在每次 effect 执行都是全新一套局部状态，清理只动自己的 `ctrl.stopped`。
     */
    ctx.effect(() => {
      const ctrl = {
        stopped: false,
        timer: null,
        running: false,
        wakePending: false,
        idleStreak: 0,
        /** 下一条任务允许推进的最早时刻（守住 1.5s 发送间隔） */
        nextAllowedAt: 0,
      };
      const scheduleBc = (ms) => {
        if (ctrl.stopped) return;
        if (ctrl.timer) clearTimeout(ctrl.timer);
        ctrl.timer = setTimeout(() => { bcTick().catch(() => {}); }, ms);
        ctrl.timer.unref?.();
      };
      /** 外部（面板 confirm / AI 群发）唤醒 —— 空闲立即，刚发完则等够间隔 */
      const wakeBcTick = () => {
        if (ctrl.stopped) return;
        ctrl.idleStreak = 0;
        if (ctrl.running) { ctrl.wakePending = true; return; }
        scheduleBc(Math.max(0, ctrl.nextAllowedAt - performance.now()));
      };
      try { globalThis.__qqbotWakeBcTick = wakeBcTick; } catch { /* ignore */ }
      const bcTick = async () => {
        if (ctrl.running) return;
        if (ctrl.stopped) return;   // ★ Major：effect 已清理，别再开新一轮
        ctrl.running = true;
        let foundActive = false;
        try {
          let bots = [];
          try { bots = parsePatch().bots || []; } catch { return; }
          for (const b of bots) {
            // ★ Major：遍历多个账号之间也要看停止标记 —— 已开始的发送让它跑完，别继续下一个
            if (ctrl.stopped) return;
            try {
              if (b.disabled) continue;
              const bot = nsBot(b.id);
              if (!bot || !bot.cwd) continue;
              const bm = await broadcastMod();
              const tasks = bm.listTasks(bot.cwd);
              const active = tasks.find((t) => t.state === 'queued' || t.state === 'sending');
              if (!active) continue;
              foundActive = true;
              const gc = await groupClientOf(b.id);
              if (!gc) continue;
              // ★ Major：拿到 client 之后、真正发送之前再查一次（这中间可能被清理）
              if (ctrl.stopped) return;
              await bm.advanceTask(bot.cwd, active.task_id, gc.client);
              ctrl.nextAllowedAt = performance.now() + BC_TICK_MS;
              audit(bot.cwd, { ev: 'group.broadcast.auto-advance', ns: b.id, task_id: active.task_id });
            } catch (e) {
              try {
                const bot2 = nsBot(b.id);
                if (bot2 && bot2.cwd) audit(bot2.cwd, { ev: 'group.broadcast.auto-advance-failed', ns: b.id, error: String((e && e.message) || e) });
              } catch { /* ignore */ }
            }
          }
        } finally {
          ctrl.running = false;
          if (ctrl.stopped) return;
          if (ctrl.wakePending) {
            ctrl.wakePending = false;
            ctrl.idleStreak = 0;
            scheduleBc(Math.max(0, ctrl.nextAllowedAt - performance.now()));
          } else if (foundActive) {
            ctrl.idleStreak = 0;
            scheduleBc(BC_TICK_MS);
          } else {
            ctrl.idleStreak += 1;
            scheduleBc(ctrl.idleStreak >= 2 ? BC_IDLE_TICK_MS : BC_TICK_MS);
          }
        }
      };
      scheduleBc(BC_TICK_MS);
      return () => {
        ctrl.stopped = true;
        if (ctrl.timer) { clearTimeout(ctrl.timer); ctrl.timer = null; }
        try {
          if (globalThis.__qqbotWakeBcTick === wakeBcTick) delete globalThis.__qqbotWakeBcTick;
        } catch { /* ignore */ }
      };
    }, 'qqbot-settings: 群发任务后台自动推进');
  } catch { /* 定时器失败不影响插件 */ }

}
