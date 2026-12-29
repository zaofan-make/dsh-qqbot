/**
 * people-memo.ts — 「群友小传」（文字版好感度本体, 2026-09-13 主人定）
 *
 * 设计要点（详见 参考文档/dsh-qqbot-好感度系统设计_20260913.md §4.3）:
 *   · 一人一个本地 Markdown: `{dataRoot}/.qqbot/people/<uid>.md`（人可读、可手改、可删）
 *   · 八栏: 身份 / 本事 / 经历 / 成就 / 喜好与雷区 / 价值观 / 与该 AI 的关系 / 对该 AI 的期望
 *   · **只写旁人也复述得出来的事实** + 一句"她当时怎么接的"; 不写评价、不猜测
 *   · 原文留档: 摘要之上不动, 摘要改味了能对回来
 *   · 写入节流: 同一人**一天最多 3 条**(她顺手记, 不是台账)
 *   · 遗忘: 不删原文; 30 天没有新事件就沉底归档(归档不影响行为, 可按名字翻出)
 *   · 删除入口: 一句"别记人家" → 删整段 + 回执
 *   · 跨 appId 续接（2026-12-29）：QQ 开放平台换 appId 后所有用户 openid 会整体变化，
 *     通过 `_aliases.json` 持久化映射 + `# 标题` / 历史台账（group-members / known-chats /
 *     affinity / attitude）唯一昵称回查自动续接老小传，不改旧文件名、不分裂重复文件。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { writeTextAtomic } from '../shared/debounced-json.js';

/** 归档阈值(天): 小传最后修改超过这么久 → 沉底(仍在文件里, 只是不再优先召回) */
export const MEMO_ARCHIVE_DAYS = 30;

const ALIAS_FILE_NAME = '_aliases.json';
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
/** 历史台账重建最小冷却（避免活跃群每条消息同步重扫整份 group-members.jsonl） */
const LEDGER_CACHE_TTL_MS = 30_000;

/**
 * 看起来像平台用户 ID（QQ 32位 hex、飞书 ou_/on_/oc_、TG/DC 8~24位数字 ID、Slack U/C 开头 ID 等），
 * 不当作人类昵称去跨文件匹配。纯 5~7 位短数字（如昵称 `37927`）不误判为平台 ID。
 */
export const USER_ID_LIKE_RE = /^(?:[0-9A-Fa-f]{16,}|(?:ou|on|oc|u|c|tg|dc)_[0-9A-Za-z_-]{4,}|[UC](?=[0-9A-Z]*\d)[0-9A-Z]{8,}|\d{8,24})$/;

export interface MemoResolveOptions {
  /** 发言人当前昵称或查询名（用于跨 appId 回查老小传） */
  name?: string;
  /** 表情包/台账目录（默认 `{dataRoot}/表情包`） */
  stickerDir?: string;
  /** 当前所在群的 group_openid（用于防同群同名撞人：同一 gid 下不同 openid 必为不同真人） */
  groupId?: string;
  /** 唯一命中老小传且当前 key 是平台用户 ID 时，是否自动写入 `_aliases.json` 持久化绑定 */
  autoBind?: boolean;
  /**
   * 精确 ID 与别名均未命中时，是否允许回退按昵称/主人标记跨 ID 匹配老小传（默认 true）。
   * 非 QQ 官方 IM（如飞书/TG/Matrix）传入平台主体 ID 时必须显式传 false，禁止跨平台读写同名 QQ 小传；
   * 独立于 autoBind，确保 QQ 侧 deleteMemo 仍可按昵称回查未绑定的旧小传。
   */
  allowNameFallback?: boolean;
  /** 当前主体是否为主人（多候选或查"主人"时优先匹配带`（主人）`标记的小传） */
  isOwner?: boolean;
}

export interface MemoResolveResult {
  /** 解析出的主文件 key（不含 `.md`） */
  resolvedKey: string;
  /** 命中来源 */
  matchedBy: 'exact' | 'alias' | 'name' | 'owner' | 'none';
  /** 是否命中已有小传文件 */
  exists: boolean;
  /** 仅在多个非 unknown 老小传同名冲突时返回，供工具层提示人工/AI 绑定 */
  ambiguous?: Array<{ key: string; title?: string }>;
}

export function peopleDirOf(dataRoot: string): string {
  return join(dataRoot, '.qqbot', 'people');
}

export function aliasFileOf(dataRoot: string): string {
  return join(peopleDirOf(dataRoot), ALIAS_FILE_NAME);
}

/**
 * 文件名安全化：保留 ASCII ID 与中文/常见 Unicode 昵称，禁止路径穿越、Windows 保留名（含 `con.1`）与半个代理对截断。
 * 同时按 UTF-8 字节预算截断（<= 120 字节），为 `.md` 及 `writeTextAtomic` 临时后缀预留空间，避免多字节/emoji 触发 `ENAMETOOLONG`。
 * （2026-12-29 修：旧版 `/[^0-9A-Za-z_-]/g` 会把纯中文昵称整段清空成 `unknown`，导致多人撞进 `unknown.md`）
 */
const MAX_SAFE_KEY_UTF8_BYTES = 120;
function safeKey(key: string): string {
  const base = String(key || '')
    .trim()
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, '')
    .replace(/\s+/g, '_');
  let sliced = '';
  let byteLen = 0;
  let cpCount = 0;
  for (const ch of base) {
    if (cpCount >= 64) break;
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (byteLen + chBytes > MAX_SAFE_KEY_UTF8_BYTES) break;
    sliced += ch;
    byteLen += chBytes;
    cpCount += 1;
  }
  const cleaned = sliced.replace(/^\.+|\.+$/g, '');
  if (!cleaned || cleaned.toLowerCase() === '_aliases' || WIN_RESERVED_RE.test(cleaned)) return 'unknown';
  return cleaned;
}

function stripMdExt(key: string): string {
  return String(key || '').trim().replace(/\.md$/i, '');
}

function keysEqual(a: string, b: string): boolean {
  return CASE_INSENSITIVE_FS ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function memoPathOf(dataRoot: string, key: string): string {
  return join(peopleDirOf(dataRoot), `${safeKey(key)}.md`);
}

/** 在大小写不敏感文件系统上把 key 对齐到磁盘实际文件名大小写，避免别名残留与计数分裂 */
function canonicalizeDiskKey(dataRoot: string, key: string): string {
  const sk = safeKey(key);
  if (!CASE_INSENSITIVE_FS || !sk || sk === 'unknown') return sk;
  const dir = peopleDirOf(dataRoot);
  try {
    const targetLower = `${sk.toLowerCase()}.md`;
    for (const f of readdirSync(dir)) {
      if (f.toLowerCase() === targetLower) return f.slice(0, -3);
    }
  } catch { /* ignore */ }
  return sk;
}

function isUserIdLike(s: string): boolean {
  return USER_ID_LIKE_RE.test(String(s || '').trim());
}

function normalizeName(s: string): string {
  return String(s || '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function stripParenNote(s: string): string {
  return String(s || '').replace(/[（(][^）()]{1,24}[）)]\s*$/, '').trim();
}

function hasOwnerMark(s: string): boolean {
  return /[（(]\s*主人\s*[）)]/.test(String(s || ''));
}

function extractHeaderTitle(text: string): string | undefined {
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('# ')) {
      const t = line.slice(2).trim();
      return t || undefined;
    }
    break;
  }
  return undefined;
}

function statSig(p: string): string {
  try {
    const st = statSync(p);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '0:0';
  }
}

// ─────────── 别名映射 `_aliases.json`（独立轻缓存，热路径零扫盘） ───────────

interface AliasFileData {
  version: number;
  aliases: Record<string, string>;
}

interface AliasCacheEntry {
  sig: string;
  aliases: Record<string, string>;
}

const aliasCache = new Map<string, AliasCacheEntry>();

function createEmptyAliasMap(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

function hasOwn(obj: Record<string, string>, k: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, k);
}

function lookupAliasDirect(aliases: Record<string, string>, key: string): string | undefined {
  if (hasOwn(aliases, key)) {
    const v = aliases[key];
    return typeof v === 'string' ? v : undefined;
  }
  if (CASE_INSENSITIVE_FS) {
    const lower = key.toLowerCase();
    for (const k of Object.keys(aliases)) {
      if (k.toLowerCase() === lower) {
        const v = aliases[k];
        return typeof v === 'string' ? v : undefined;
      }
    }
  }
  return undefined;
}

export function readMemoAliases(dataRoot: string): Record<string, string> {
  const p = aliasFileOf(dataRoot);
  const out = createEmptyAliasMap();
  try {
    if (!existsSync(p)) return out;
    const raw = JSON.parse(readFileSync(p, 'utf8')) as Partial<AliasFileData> | Record<string, unknown>;
    const src = (raw && typeof raw === 'object' && 'aliases' in raw && raw.aliases && typeof raw.aliases === 'object')
      ? (raw.aliases as Record<string, unknown>)
      : (raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {});
    for (const [k, v] of Object.entries(src)) {
      if (k === 'version') continue;
      if (typeof v !== 'string') continue;
      const sk = safeKey(stripMdExt(k));
      const sv = safeKey(stripMdExt(v));
      if (sk && sv && sk !== 'unknown' && sv !== 'unknown' && !keysEqual(sk, sv)) {
        out[sk] = sv;
      }
    }
    return out;
  } catch {
    return out;
  }
}

function readMemoAliasesCached(dataRoot: string): Record<string, string> {
  const p = aliasFileOf(dataRoot);
  const sig = statSig(p);
  const cached = aliasCache.get(dataRoot);
  if (cached && cached.sig === sig) return cached.aliases;
  const aliases = readMemoAliases(dataRoot);
  aliasCache.set(dataRoot, { sig, aliases });
  if (aliasCache.size > 32) {
    const oldest = aliasCache.keys().next().value;
    if (oldest) aliasCache.delete(oldest);
  }
  return aliases;
}

function writeMemoAliases(dataRoot: string, aliases: Record<string, string>): void {
  const dir = peopleDirOf(dataRoot);
  mkdirSync(dir, { recursive: true });
  const plain = createEmptyAliasMap();
  for (const k of Object.keys(aliases)) {
    const v = aliases[k];
    if (typeof v === 'string' && v) plain[k] = v;
  }
  const payload: AliasFileData = { version: 1, aliases: plain };
  writeTextAtomic(aliasFileOf(dataRoot), `${JSON.stringify(payload, null, 2)}\n`);
  aliasCache.delete(dataRoot);
}

function followAlias(aliases: Record<string, string>, startKey: string): string | undefined {
  let cur = startKey;
  const visited = new Set<string>([CASE_INSENSITIVE_FS ? cur.toLowerCase() : cur]);
  for (let hop = 0; hop < 16; hop += 1) {
    const next = lookupAliasDirect(aliases, cur);
    if (!next) break;
    const norm = CASE_INSENSITIVE_FS ? next.toLowerCase() : next;
    if (visited.has(norm)) break;
    visited.add(norm);
    cur = next;
  }
  return keysEqual(cur, startKey) ? undefined : cur;
}

/**
 * 将源小传里的全部有效内容无损合并进目标小传（仅在手动 bind 且 `<src>.md` 已存在时调用）：
 *   - 单行 `- ` 条目去重后插入目标「## 原始自述」前（或末尾）；
 *   - 多行列表续行、普通段落与「## 原始自述」等非列表正文完整保留并幂等去重，绝不丢原文；
 *   - 读/写失败时抛出异常，确保调用方绝不删除源文件。
 */
function mergeMemoFileInto(srcPath: string, dstPath: string): number {
  const srcText = readFileSync(srcPath, 'utf8');
  const dstText = readFileSync(dstPath, 'utf8');
  const rawLines = srcText.split(/\r?\n/);

  // 仅剥离首部 `# 标题` 行（与其紧随空行），保留其余全部正文
  let idx = 0;
  while (idx < rawLines.length && rawLines[idx]!.trim() === '') idx += 1;
  if (idx < rawLines.length && rawLines[idx]!.trim().startsWith('# ')) {
    idx += 1;
    while (idx < rawLines.length && rawLines[idx]!.trim() === '') idx += 1;
  }

  const singleBullets: string[] = [];
  const extraBlocks: string[] = [];
  let inSelfIntro = false;
  let extraBuf: string[] = [];
  const flushExtra = (): void => {
    const block = extraBuf.join('\n').trim();
    extraBuf = [];
    if (block && block !== '## 记事') extraBlocks.push(block);
  };

  for (let i = idx; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    const trimmed = line.trim();
    if (!inSelfIntro && /^##\s*原始自述/.test(trimmed)) {
      flushExtra();
      inSelfIntro = true;
      extraBuf.push(line);
      continue;
    }
    if (inSelfIntro) {
      extraBuf.push(line);
      continue;
    }
    if (trimmed === '## 记事') {
      flushExtra();
      continue;
    }
    // 统一按空行切分非「原始自述」正文块，与 dstBlocks 的 \n{2,} 边界完全一致（保证写别名失败后重试幂等不重复追加）
    if (trimmed === '') {
      flushExtra();
      continue;
    }
    if (trimmed.startsWith('- ') && !/^>\s/.test(trimmed)) {
      // 检查是否紧跟缩进续行（如多行列表项）
      let end = i;
      while (end + 1 < rawLines.length && /^[ \t]+\S/.test(rawLines[end + 1]!)) {
        end += 1;
      }
      if (end === i) {
        flushExtra();
        singleBullets.push(trimmed);
      } else {
        flushExtra();
        extraBlocks.push(rawLines.slice(i, end + 1).join('\n').trimEnd());
        i = end;
      }
      continue;
    }
    extraBuf.push(line);
  }
  flushExtra();

  const dstNorm = dstText.replace(/\r\n/g, '\n');
  const existingSet = new Set(dstNorm.split('\n').map((l) => l.trim()));
  const dstBlocks = new Set(dstNorm.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean));
  const dstSelfIntroIdx = dstNorm.search(/^##\s*原始自述/m);
  if (dstSelfIntroIdx >= 0) {
    dstBlocks.add(dstNorm.slice(dstSelfIntroIdx).trim());
  }
  const freshBullets = singleBullets.filter((b) => !existingSet.has(b));
  // 按完整正文块（块级边界）去重，绝不用 dstText.includes(blk) 子串去重（防"我喜欢猫"被"我喜欢猫头鹰"吞掉）
  const freshExtras = extraBlocks.filter((blk) => {
    const normBlk = blk.replace(/\r\n/g, '\n').trim();
    if (!normBlk) return false;
    if (dstBlocks.has(normBlk)) return false;
    if (!normBlk.includes('\n') && existingSet.has(normBlk)) return false;
    return true;
  });
  if (freshBullets.length === 0 && freshExtras.length === 0) return 0;

  let next = dstText;
  if (freshBullets.length > 0) {
    const anchor = next.indexOf('\n## 原始自述');
    const block = freshBullets.join('\n');
    if (anchor > 0) {
      next = `${next.slice(0, anchor)}\n${block}${next.slice(anchor)}`;
    } else {
      next = `${next.replace(/\s*$/, '')}\n${block}\n`;
    }
  }
  if (freshExtras.length > 0) {
    next = `${next.replace(/\s*$/, '')}\n\n${freshExtras.join('\n\n')}\n`;
  }
  writeTextAtomic(dstPath, next);
  return freshBullets.length + freshExtras.length;
}

/**
 * 将新平台 ID（如换 appId 后的新 openid）绑定到已有老小传的主 key。
 * 自动剥离 `.md` 后缀、穿透别名链、防自环；若 `<src>.md` 已存在，先无损合并其正文到目标小传、
 * 再原子提交 `_aliases.json`，最后才清理源文件，确保提交失败时源文件完好且重试幂等。
 */
export function bindMemoAlias(
  dataRoot: string,
  aliasKey: string,
  targetKey: string,
): { ok: boolean; msg: string; target?: string; mergedLines?: number } {
  const src = safeKey(stripMdExt(aliasKey));
  const rawTarget = safeKey(stripMdExt(targetKey));
  if (!src || src === 'unknown') return { ok: false, msg: '源 ID 无效，无法绑定' };
  if (!rawTarget || rawTarget === 'unknown') return { ok: false, msg: '目标小传 key 无效，无法绑定' };
  const aliases = readMemoAliases(dataRoot);
  const resolvedTarget = followAlias(aliases, rawTarget) ?? rawTarget;
  const targetPath = memoPathOf(dataRoot, resolvedTarget);
  if (!existsSync(targetPath)) {
    return { ok: false, msg: `目标小传 ${resolvedTarget} 不存在` };
  }
  const canonicalTarget = canonicalizeDiskKey(dataRoot, resolvedTarget);
  if (keysEqual(src, canonicalTarget)) {
    return { ok: true, msg: '已经是同一份小传，无需绑定', target: canonicalTarget };
  }

  try {
    let mergedLines = 0;
    const srcPath = memoPathOf(dataRoot, src);
    const hasSrcFile = existsSync(srcPath);
    if (hasSrcFile) {
      mergedLines = mergeMemoFileInto(srcPath, memoPathOf(dataRoot, canonicalTarget));
    }

    // 清理同 key 的旧大小写变体，并折叠所有指向 src 的上游别名到 canonicalTarget
    for (const k of Object.keys(aliases)) {
      const v = aliases[k];
      if (keysEqual(k, src) || keysEqual(k, canonicalTarget)) {
        delete aliases[k];
      } else if (typeof v === 'string' && (keysEqual(v, src) || keysEqual(v, canonicalTarget))) {
        aliases[k] = canonicalTarget;
      }
    }
    aliases[src] = canonicalTarget;
    // 必须先原子落盘别名表；成功后再清理源文件，防止写入失败导致源文件丢失
    writeMemoAliases(dataRoot, aliases);
    if (hasSrcFile) {
      try { rmSync(srcPath, { force: true }); } catch { /* 别名已生效，残余源文件下次重试仍幂等 */ }
    }
    invalidateMdCache(dataRoot);
    const mergeNote = mergedLines > 0 ? `（已合并原有 ${mergedLines} 条内容）` : '';
    return { ok: true, msg: `已将 ${src} 续接到小传 ${canonicalTarget}${mergeNote}`, target: canonicalTarget, mergedLines };
  } catch (e) {
    return { ok: false, msg: `写入别名表失败: ${e instanceof Error ? e.message : String(e)}` };
  }
}

// ─────────── 分层缓存：.md 标题缓存 + 冷却节流的历史台账缓存 ───────────

interface RawMdMeta {
  key: string;
  rawTitle?: string;
  ownerMarked: boolean;
  mtime: number;
  bytes: number;
}

interface MdMetaCacheEntry {
  fingerprint: string;
  entries: RawMdMeta[];
}

interface LedgerCacheEntry {
  sig: string;
  loadedAt: number;
  ledgerNamesByKey: Map<string, string[]>;
  groupsByKey: Map<string, Set<string>>;
}

interface MemoMetaEntry {
  key: string;
  title?: string;
  /** 归一化后的全部已知名称（来自 `# 标题` 与历史台账） */
  normNames: Set<string>;
  ownerMarked: boolean;
  mtime: number;
  bytes: number;
}

interface DataRootNameIndex {
  memos: MemoMetaEntry[];
  /** 历史台账中任意 openid → 全部曾用名（按时间正序，末尾为最新昵称） */
  ledgerNamesByKey: Map<string, string[]>;
  /** 折叠别名后的有效群集合：target → target 与所有已绑 alias 出现过的 group_openid 并集 */
  effectiveGroupsByKey: Map<string, Set<string>>;
}

const mdMetaCache = new Map<string, MdMetaCacheEntry & { dirSig: string; checkedAt: number }>();
const ledgerCache = new Map<string, LedgerCacheEntry>();
const derivedIndexCache = new Map<string, {
  mdRef: RawMdMeta[];
  ledgerRef: LedgerCacheEntry;
  aliasRef: Record<string, string>;
  index: DataRootNameIndex;
}>();
const memoPassageVecCache = new Map<string, number[][]>();
const MD_DIR_CHECK_TTL_MS = 5_000;
const PASSAGE_VEC_CACHE_MAX = 64;

function invalidateMdCache(dataRoot: string): void {
  mdMetaCache.delete(dataRoot);
  const prefix = `${dataRoot}\0`;
  for (const k of derivedIndexCache.keys()) {
    if (k.startsWith(prefix)) derivedIndexCache.delete(k);
  }
}

/** 仅供测试在同毫秒内篡改台账后强制刷新台账缓存 */
export function resetMemoCachesForTest(dataRoot?: string): void {
  if (!dataRoot) {
    aliasCache.clear();
    mdMetaCache.clear();
    ledgerCache.clear();
    derivedIndexCache.clear();
    memoPassageVecCache.clear();
    return;
  }
  aliasCache.delete(dataRoot);
  mdMetaCache.delete(dataRoot);
  const prefix = `${dataRoot}\0`;
  for (const k of ledgerCache.keys()) {
    if (k.startsWith(prefix)) ledgerCache.delete(k);
  }
  for (const k of derivedIndexCache.keys()) {
    if (k.startsWith(prefix)) derivedIndexCache.delete(k);
  }
}

function addLedgerName(map: Map<string, Set<string>>, rawId: unknown, rawName: unknown): void {
  const id = safeKey(String(rawId ?? ''));
  const name = String(rawName ?? '').trim();
  if (!id || id === 'unknown' || !name || keysEqual(name, id) || isUserIdLike(name)) return;
  let set = map.get(id);
  if (!set) {
    set = new Set<string>();
    map.set(id, set);
  }
  // 先删后加，保持插入顺序末尾为最新昵称
  set.delete(name);
  set.add(name);
}

function loadMdMetaList(dataRoot: string): RawMdMeta[] {
  const pDir = peopleDirOf(dataRoot);
  const now = Date.now();
  const dirSig = statSig(pDir);
  const cached = mdMetaCache.get(dataRoot);
  // 若目录本身 mtime 未变且在 5s 短冷却内，直接复用（避免无小传群友每条消息 statSync 全目录）
  if (cached && cached.dirSig === dirSig && now - cached.checkedAt < MD_DIR_CHECK_TTL_MS) {
    return cached.entries;
  }
  let mdFiles: string[] = [];
  try {
    mdFiles = readdirSync(pDir).filter((f) => f.endsWith('.md')).sort();
  } catch {
    return [];
  }
  if (mdFiles.length === 0) {
    mdMetaCache.set(dataRoot, { fingerprint: '', entries: [], dirSig, checkedAt: now });
    return [];
  }

  // 每个 .md 只 statSync 一次，复用结果同时生成指纹与元信息
  const stats: Array<{ file: string; key: string; path: string; mtime: number; bytes: number }> = [];
  const sigParts: string[] = [];
  for (const f of mdFiles) {
    const p = join(pDir, f);
    try {
      const st = statSync(p);
      stats.push({ file: f, key: f.slice(0, -3), path: p, mtime: st.mtimeMs, bytes: st.size });
      sigParts.push(`${f}=${st.mtimeMs}:${st.size}`);
    } catch { /* skip disappeared */ }
  }
  const fingerprint = sigParts.join('|');
  if (cached && cached.fingerprint === fingerprint) {
    cached.dirSig = dirSig;
    cached.checkedAt = now;
    return cached.entries;
  }

  const entries: RawMdMeta[] = [];
  for (const item of stats) {
    try {
      const text = readFileSync(item.path, 'utf8');
      const rawTitle = extractHeaderTitle(text);
      entries.push({
        key: item.key,
        rawTitle,
        ownerMarked: hasOwnerMark(rawTitle ?? ''),
        mtime: item.mtime,
        bytes: item.bytes,
      });
    } catch { /* skip unreadable */ }
  }
  entries.sort((a, b) => b.mtime - a.mtime);

  mdMetaCache.set(dataRoot, { fingerprint, entries, dirSig, checkedAt: now });
  if (mdMetaCache.size > 16) {
    const oldest = mdMetaCache.keys().next().value;
    if (oldest) mdMetaCache.delete(oldest);
  }
  return entries;
}

const EMPTY_LEDGER_SIG = '0:0#0:0#0:0#0:0';
/** 实时记录本次进程内已自动绑定过的「目标小传 → 已占用群集合」，确保 30s 台账冷却期内同群第二位同名新人立刻被拦截 */
const boundGroupsOverlay = new Map<string, Map<string, Set<string>>>();

function recordBoundGroup(dataRoot: string, targetKey: string, groupId?: string): void {
  const gid = String(groupId || '').trim();
  if (!gid || !targetKey) return;
  let rootMap = boundGroupsOverlay.get(dataRoot);
  if (!rootMap) {
    rootMap = new Map();
    boundGroupsOverlay.set(dataRoot, rootMap);
    if (boundGroupsOverlay.size > 32) {
      const oldest = boundGroupsOverlay.keys().next().value;
      if (oldest !== undefined) boundGroupsOverlay.delete(oldest);
    }
  }
  let gs = getLedgerEntry(rootMap, targetKey);
  if (!gs) {
    gs = new Set<string>();
    rootMap.set(targetKey, gs);
  }
  gs.add(gid);
  // 立即作废该 dataRoot 的派生索引，让后续同群消息立刻感知新占用
  const prefix = `${dataRoot}\0`;
  for (const k of [...derivedIndexCache.keys()]) {
    if (k.startsWith(prefix)) derivedIndexCache.delete(k);
  }
}

function loadLedgerCache(dataRoot: string, stickerDir?: string, bypassTtl = false): LedgerCacheEntry {
  const sDir = stickerDir || join(dataRoot, '表情包');
  const cacheKey = `${dataRoot}\0${sDir}`;
  const now = Date.now();
  const cached = ledgerCache.get(cacheKey);
  // 冷却期内直接复用已有非空台账，避免活跃群每条消息触发同步读盘与全量 JSONL 解析；
  // 若此前台账文件尚不存在（空指纹）或调用方要求实时核验（自动绑定前），则绕过冷却重读。
  if (!bypassTtl && cached && cached.sig !== EMPTY_LEDGER_SIG && now - cached.loadedAt < LEDGER_CACHE_TTL_MS) return cached;

  const gmPath = join(sDir, 'group-members.jsonl');
  const kcPath = join(sDir, 'known-chats.jsonl');
  const affPath = join(dataRoot, '.qqbot', 'affinity.json');
  const attPath = join(dataRoot, '.qqbot', 'attitude.json');
  const sig = [statSig(gmPath), statSig(kcPath), statSig(affPath), statSig(attPath)].join('#');
  if (cached && cached.sig === sig) {
    cached.loadedAt = now;
    return cached;
  }

  const ledgerSets = new Map<string, Set<string>>();
  const groupsByKey = new Map<string, Set<string>>();

  // 1) group-members.jsonl: { gid, mid, name }
  try {
    if (existsSync(gmPath)) {
      for (const line of readFileSync(gmPath, 'utf8').split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        try {
          const o = JSON.parse(t) as { gid?: unknown; mid?: unknown; name?: unknown };
          addLedgerName(ledgerSets, o.mid, o.name);
          const mid = safeKey(String(o.mid ?? ''));
          const gid = String(o.gid ?? '').trim();
          if (mid && mid !== 'unknown' && gid) {
            let gs = groupsByKey.get(mid);
            if (!gs) {
              gs = new Set<string>();
              groupsByKey.set(mid, gs);
            }
            gs.add(gid);
          }
        } catch { /* skip bad line */ }
      }
    }
  } catch { /* ignore */ }

  // 2) known-chats.jsonl: { scope: 'c2c', id, name }
  try {
    if (existsSync(kcPath)) {
      for (const line of readFileSync(kcPath, 'utf8').split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        try {
          const o = JSON.parse(t) as { scope?: unknown; id?: unknown; name?: unknown };
          if (o.scope === 'c2c') addLedgerName(ledgerSets, o.id, o.name);
        } catch { /* skip bad line */ }
      }
    }
  } catch { /* ignore */ }

  // 3) affinity.json & attitude.json: map['person:<id>'].name
  for (const fp of [affPath, attPath]) {
    try {
      if (!existsSync(fp)) continue;
      const j = JSON.parse(readFileSync(fp, 'utf8')) as { map?: Record<string, { name?: unknown }> };
      const m = j?.map;
      if (!m || typeof m !== 'object') continue;
      for (const [k, v] of Object.entries(m)) {
        if (k.startsWith('person:') && v && typeof v === 'object') {
          addLedgerName(ledgerSets, k.slice(7), v.name);
        }
      }
    } catch { /* ignore */ }
  }

  const ledgerNamesByKey = new Map<string, string[]>();
  for (const [k, set] of ledgerSets) ledgerNamesByKey.set(k, [...set]);

  const entry: LedgerCacheEntry = { sig, loadedAt: now, ledgerNamesByKey, groupsByKey };
  ledgerCache.set(cacheKey, entry);
  if (ledgerCache.size > 16) {
    const oldest = ledgerCache.keys().next().value;
    if (oldest) ledgerCache.delete(oldest);
  }
  return entry;
}

function getLedgerEntry<T>(map: Map<string, T>, key: string): T | undefined {
  const direct = map.get(key);
  if (direct !== undefined) return direct;
  if (CASE_INSENSITIVE_FS) {
    const lower = key.toLowerCase();
    for (const [k, v] of map) {
      if (k.toLowerCase() === lower) return v;
    }
  }
  return undefined;
}

function loadNameIndex(dataRoot: string, stickerDir?: string): DataRootNameIndex {
  const mdList = loadMdMetaList(dataRoot);
  // 没有任何 .md 小传时直接短路，完全不读 4 份台账文件
  if (mdList.length === 0) {
    return {
      memos: [],
      ledgerNamesByKey: new Map(),
      effectiveGroupsByKey: new Map(),
    };
  }

  const ledger = loadLedgerCache(dataRoot, stickerDir);
  const aliases = readMemoAliasesCached(dataRoot);
  const derivedKey = `${dataRoot}\0${stickerDir || join(dataRoot, '表情包')}`;
  const dCached = derivedIndexCache.get(derivedKey);
  if (dCached && dCached.mdRef === mdList && dCached.ledgerRef === ledger && dCached.aliasRef === aliases) {
    return dCached.index;
  }

  // 折叠已绑定别名的群集合 + 进程内实时绑定占用集合到目标小传，防止已续接同群内第二位同名新人误绑同一老小传
  const effectiveGroupsByKey = new Map<string, Set<string>>();
  for (const [k, gs] of ledger.groupsByKey) {
    effectiveGroupsByKey.set(k, new Set(gs));
  }
  const overlayMap = boundGroupsOverlay.get(dataRoot);
  if (overlayMap) {
    for (const [k, gs] of overlayMap) {
      let dst = getLedgerEntry(effectiveGroupsByKey, k);
      if (!dst) {
        dst = new Set<string>();
        effectiveGroupsByKey.set(k, dst);
      }
      for (const g of gs) dst.add(g);
    }
  }
  for (const aliasKey of Object.keys(aliases)) {
    const target = followAlias(aliases, aliasKey);
    if (!target) continue;
    const aliasGroups = getLedgerEntry(ledger.groupsByKey, aliasKey);
    if (!aliasGroups || aliasGroups.size === 0) continue;
    let dst = getLedgerEntry(effectiveGroupsByKey, target);
    if (!dst) {
      dst = new Set<string>();
      effectiveGroupsByKey.set(target, dst);
    }
    for (const g of aliasGroups) dst.add(g);
  }

  const memos: MemoMetaEntry[] = mdList.map((m) => {
    const ledgerNames = getLedgerEntry(ledger.ledgerNamesByKey, m.key) ?? [];
    const latestLedgerName = ledgerNames.length > 0 ? ledgerNames[ledgerNames.length - 1] : undefined;
    const humanTitle = (m.rawTitle && !keysEqual(m.rawTitle, m.key) && !isUserIdLike(m.rawTitle))
      ? m.rawTitle
      : latestLedgerName;

    const normNames = new Set<string>();
    const pushName = (n?: string): void => {
      if (!n) return;
      const trimmed = n.trim();
      if (!trimmed || keysEqual(trimmed, m.key) || isUserIdLike(trimmed)) return;
      normNames.add(normalizeName(trimmed));
      const stripped = stripParenNote(trimmed);
      if (stripped && stripped !== trimmed && !isUserIdLike(stripped)) {
        normNames.add(normalizeName(stripped));
      }
    };
    pushName(m.rawTitle);
    for (const ln of ledgerNames) pushName(ln);

    return {
      key: m.key,
      title: humanTitle,
      normNames,
      ownerMarked: m.ownerMarked,
      mtime: m.mtime,
      bytes: m.bytes,
    };
  });

  const builtIndex: DataRootNameIndex = {
    memos,
    ledgerNamesByKey: ledger.ledgerNamesByKey,
    effectiveGroupsByKey,
  };
  derivedIndexCache.set(derivedKey, { mdRef: mdList, ledgerRef: ledger, aliasRef: aliases, index: builtIndex });
  if (derivedIndexCache.size > 16) {
    const oldest = derivedIndexCache.keys().next().value;
    if (oldest) derivedIndexCache.delete(oldest);
  }
  return builtIndex;
}

/** 供工具层查询历史台账里某 ID（如私聊 peerId）的已知昵称 */
export function lookupLedgerNames(dataRoot: string, key: string, stickerDir?: string): string[] {
  const sk = safeKey(key);
  if (!sk || sk === 'unknown') return [];
  const ledger = loadLedgerCache(dataRoot, stickerDir);
  return getLedgerEntry(ledger.ledgerNamesByKey, sk) ?? [];
}

/**
 * 解析目标小传的主文件 key：
 *   1) `_aliases.json`（独立轻缓存，零扫盘）优先命中 → 保证手动 `bind` 立即生效、热路径零台账解析
 *   2) `<safeKey>.md` 精确存在 → 零扫盘直接命中
 *   3) 仅在未命中时，结合 `opts.name` / 非 ID 查询词 / 历史台账反查到的昵称，在现有小传中精确唯一匹配；
 *      若唯一命中非 `unknown` 老小传且 `autoBind=true` 且当前 key 是平台用户 ID，自动持久化到 `_aliases.json`。
 */
export function resolveMemoKey(
  dataRoot: string,
  key: string,
  opts: MemoResolveOptions = {},
): MemoResolveResult {
  const rawInput = stripMdExt(key);
  const sk = safeKey(rawInput);

  // 1) 别名表优先（轻缓存，零目录扫描、零台账解析）
  if (sk && sk !== 'unknown') {
    const aliases = readMemoAliasesCached(dataRoot);
    const aliased = followAlias(aliases, sk);
    if (aliased && existsSync(memoPathOf(dataRoot, aliased))) {
      return { resolvedKey: aliased, matchedBy: 'alias', exists: true };
    }
  }

  // 2) 直接命中（零目录扫描、零台账解析）
  if (sk && sk !== 'unknown' && existsSync(memoPathOf(dataRoot, sk))) {
    return { resolvedKey: sk, matchedBy: 'exact', exists: true };
  }

  // 非 QQ 平台（如飞书/TG/Matrix，调用方显式传 allowNameFallback=false）按平台主体 ID 查询时，
  // 禁止回退按昵称/主人标记跨 ID 续接到其他平台同名小传（不依赖 ID 正则外形，精确 ID 与显式别名仍正常命中）。
  if (opts.allowNameFallback === false) {
    return { resolvedKey: sk, matchedBy: 'none', exists: false };
  }

  const idx = loadNameIndex(dataRoot, opts.stickerDir);

  // 3) 收集候选名字（调用方传入名 > 非 ID 查询词 > 历史台账里该 ID 对应的最新→旧昵称）
  const candidateNames: string[] = [];
  const pushCandidate = (n?: string): void => {
    const t = String(n || '').trim();
    if (!t || isUserIdLike(t)) return;
    if (!candidateNames.includes(t)) candidateNames.push(t);
    const stripped = stripParenNote(t);
    if (stripped && stripped !== t && !isUserIdLike(stripped) && !candidateNames.includes(stripped)) {
      candidateNames.push(stripped);
    }
  };
  pushCandidate(opts.name);
  if (rawInput && !isUserIdLike(rawInput)) pushCandidate(rawInput);
  const myLedgerNames = getLedgerEntry(idx.ledgerNamesByKey, sk) ?? [];
  for (let i = myLedgerNames.length - 1; i >= 0; i -= 1) pushCandidate(myLedgerNames[i]);

  /** 实时复核同群占用（绕过 30s 台账冷却 TTL），杜绝冷却期内新入群成员漏检导致二次串绑 */
  const hasSameGroupConflictFresh = (candidateMemoKey: string): boolean => {
    if (!isUserIdLike(rawInput) || !isUserIdLike(candidateMemoKey)) return false;
    if (keysEqual(sk, candidateMemoKey)) return false;
    const curGid = String(opts.groupId || '').trim();
    const overlayGs = boundGroupsOverlay.get(dataRoot);
    if (curGid && overlayGs && getLedgerEntry(overlayGs, candidateMemoKey)?.has(curGid)) return true;
    const freshLedger = loadLedgerCache(dataRoot, opts.stickerDir, true);
    const freshAliases = readMemoAliasesCached(dataRoot);
    const candGroups = new Set<string>(getLedgerEntry(freshLedger.groupsByKey, candidateMemoKey) ?? []);
    if (overlayGs) {
      const ov = getLedgerEntry(overlayGs, candidateMemoKey);
      if (ov) for (const g of ov) candGroups.add(g);
    }
    for (const ak of Object.keys(freshAliases)) {
      const t = followAlias(freshAliases, ak);
      if (t && keysEqual(t, candidateMemoKey)) {
        const ag = getLedgerEntry(freshLedger.groupsByKey, ak);
        if (ag) for (const g of ag) candGroups.add(g);
      }
    }
    if (candGroups.size === 0) return false;
    if (curGid && candGroups.has(curGid)) return true;
    const myGroups = getLedgerEntry(freshLedger.groupsByKey, sk);
    if (myGroups) {
      for (const g of myGroups) {
        if (candGroups.has(g)) return true;
      }
    }
    return false;
  };

  const maybeAutoBind = (targetKey: string): void => {
    if (!opts.autoBind) return;
    if (!isUserIdLike(rawInput)) return;
    if (!sk || sk === 'unknown' || targetKey === 'unknown' || keysEqual(sk, targetKey)) return;
    try {
      const res = bindMemoAlias(dataRoot, sk, targetKey);
      if (res.ok) recordBoundGroup(dataRoot, res.target ?? targetKey, opts.groupId);
    } catch { /* ignore */ }
  };

  const isSameGroupDifferentPerson = (candidateMemoKey: string): boolean => {
    if (!isUserIdLike(rawInput) || !isUserIdLike(candidateMemoKey)) return false;
    if (keysEqual(sk, candidateMemoKey)) return false;
    const candGroups = getLedgerEntry(idx.effectiveGroupsByKey, candidateMemoKey);
    if (!candGroups || candGroups.size === 0) return false;
    const curGid = String(opts.groupId || '').trim();
    if (curGid && candGroups.has(curGid)) return true;
    const myGroups = getLedgerEntry(idx.effectiveGroupsByKey, sk);
    if (myGroups) {
      for (const g of myGroups) {
        if (candGroups.has(g)) return true;
      }
    }
    return false;
  };

  for (const cand of candidateNames) {
    const qNorm = normalizeName(cand);
    if (!qNorm) continue;
    let hits = idx.memos.filter((m) => m.normNames.has(qNorm) && !isSameGroupDifferentPerson(m.key));
    if (hits.length === 0) continue;
    // 若同时命中了真实 ID 小传与历史遗留 `unknown.md`，优先真实 ID 小传，不被 `unknown.md` 干扰成歧义
    const realHits = hits.filter((m) => m.key !== 'unknown');
    if (realHits.length > 0) hits = realHits;
    if (hits.length > 1 && opts.isOwner) {
      const ownerHits = hits.filter((m) => m.ownerMarked);
      if (ownerHits.length === 1) hits = ownerHits;
    }
    if (hits.length === 1) {
      const target = hits[0]!.key;
      // 实时复核同群冲突与是否持久化别名解耦：即使 autoBind=false（如 deleteMemo），也拒绝同群不同 ID 命中
      if (hasSameGroupConflictFresh(target)) continue;
      maybeAutoBind(target);
      return { resolvedKey: target, matchedBy: 'name', exists: true };
    }
    return {
      resolvedKey: sk,
      matchedBy: 'none',
      exists: false,
      ambiguous: hits.map((m) => ({ key: m.key, title: m.title })),
    };
  }

  // 4) 主人特权兜底（如直接查 "主人" 或单主人配置下只有新 ownerId、老小传带 `（主人）` 标记）
  if (opts.isOwner || rawInput === '主人') {
    const ownerHits = idx.memos.filter((m) => m.ownerMarked && m.key !== 'unknown' && !isSameGroupDifferentPerson(m.key));
    if (ownerHits.length === 1) {
      const target = ownerHits[0]!.key;
      if (!hasSameGroupConflictFresh(target)) {
        maybeAutoBind(target);
        return { resolvedKey: target, matchedBy: 'owner', exists: true };
      }
    }
  }

  // 5) 兼容直接传入 'unknown' 且确实存在 unknown.md
  if (sk === 'unknown' && rawInput === 'unknown' && existsSync(memoPathOf(dataRoot, 'unknown'))) {
    return { resolvedKey: 'unknown', matchedBy: 'exact', exists: true };
  }

  return { resolvedKey: sk, matchedBy: 'none', exists: false };
}

export function readMemo(dataRoot: string, key: string, opts?: MemoResolveOptions): string | undefined {
  const res = resolveMemoKey(dataRoot, key, opts);
  if (!res.exists) return undefined;
  const p = memoPathOf(dataRoot, res.resolvedKey);
  try {
    return existsSync(p) ? readFileSync(p, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

/** 列出全部小传(按最后修改时间新→旧)，附带从 `# 标题` / 历史台账解析出的可读昵称 */
export function listMemos(
  dataRoot: string,
  opts?: { stickerDir?: string },
): Array<{ key: string; title?: string; path: string; bytes: number; mtime: number; archived: boolean }> {
  const dir = peopleDirOf(dataRoot);
  try {
    const idx = loadNameIndex(dataRoot, opts?.stickerDir);
    const now = Date.now();
    return idx.memos.map((m) => ({
      key: m.key,
      title: m.title,
      path: join(dir, `${m.key}.md`),
      bytes: m.bytes,
      mtime: m.mtime,
      archived: now - m.mtime > MEMO_ARCHIVE_DAYS * 86400_000,
    }));
  } catch {
    return [];
  }
}

/** 每人每天最多记几条（2026-09-14 主人："只记一条怎么记得完" → 由 1 条放宽到 3 条） */
const MAX_PER_DAY = 3;

/** 今天的写入计数（内存；重启清零 → 最坏一天多记几条，观察期可接受） */
const writeCount = new Map<string, { day: string; n: number }>();

function countKey(key: string): string {
  const s = String(key || '').trim();
  return CASE_INSENSITIVE_FS ? s.toLowerCase() : s;
}

/** 今天已经记了几条（含栏位条目） */
export function countWroteToday(key: string, now = Date.now()): number {
  const day = new Date(now).toDateString();
  const hit = writeCount.get(countKey(key));
  return hit && hit.day === day ? hit.n : 0;
}

/** 兼容旧签名：今天是否已经记过（旧版按文件 mtime 判断，一天一条） */
export function wroteToday(_dataRoot: string, key: string, now = Date.now()): boolean {
  return countWroteToday(key, now) > 0;
}

function bumpWriteCount(key: string, now = Date.now()): void {
  const day = new Date(now).toDateString();
  const k = countKey(key);
  const hit = writeCount.get(k);
  writeCount.set(k, hit && hit.day === day ? { day, n: hit.n + 1 } : { day, n: 1 });
}

/** 八栏映射：`line` 以栏名开头（"喜好：最近在玩 XX"）→ 归到该栏；否则进「## 记事」 */
const SECTIONS: Array<{ title: string; aliases: string[] }> = [
  { title: '身份', aliases: ['身份', '是谁', '基本信息'] },
  { title: '本事', aliases: ['本事', '擅长', '技能'] },
  { title: '经历', aliases: ['经历', '做过'] },
  { title: '成就', aliases: ['成就', '成绩'] },
  { title: '喜好与雷区', aliases: ['喜好与雷区', '喜好', '雷区', '喜欢', '讨厌', '口味'] },
  { title: '价值观', aliases: ['价值观', '信念', '观念'] },
  { title: '与她的关系', aliases: ['与她的关系', '关系', '跟她的关系'] },
  { title: '对机器人的期望', aliases: ['对机器人的期望', '期望', '要求'] },
];

/** 拆栏目前缀："喜好：最近在玩 XX" → { section:'喜好与雷区', body:'最近在玩 XX' } */
function splitSection(line: string): { section?: string; body: string } {
  const m = /^([^：:]{1,12})[：:]\s*(.+)$/.exec(line.trim());
  if (m) {
    const head = m[1]!.trim();
    const hit = SECTIONS.find((s) => s.aliases.includes(head));
    if (hit) return { section: hit.title, body: m[2]!.trim() };
  }
  return { body: line.trim() };
}

/**
 * 追加一条。两种落法：
 *   · 带栏目前缀（"喜好：…"）→ 归到八栏（该栏已有一行 → 行尾用"；"并进去，保持"每栏一行"的摘要形态）
 *   · 不带前缀 → 进「## 记事」区（带日期，现状不变）
 * 节流：**同一人一天最多 3 条**（2026-09-14 放宽；原为 1 条，"只记一条怎么记得完"）。
 * 跨 appId 防分裂（2026-12-29）：写入前先解析别名/老小传主 key，命中则续写到同一份老小传，落盘走原子替换。
 */
export function appendMemoLine(
  dataRoot: string,
  key: string,
  line: string,
  opts: {
    name?: string;
    force?: boolean;
    stickerDir?: string;
    groupId?: string;
    isOwner?: boolean;
    autoBind?: boolean;
    allowNameFallback?: boolean;
  } = {},
): { ok: boolean; msg: string; resolvedKey?: string } {
  const text = String(line || '').trim().slice(0, 300);
  if (!text) return { ok: false, msg: '内容是空的' };

  const res = resolveMemoKey(dataRoot, key, {
    name: opts.name,
    stickerDir: opts.stickerDir,
    groupId: opts.groupId,
    autoBind: opts.autoBind ?? true,
    allowNameFallback: opts.allowNameFallback,
    isOwner: opts.isOwner,
  });
  if (!res.exists && res.ambiguous && res.ambiguous.length > 1) {
    const desc = res.ambiguous.map((m) => m.title ? `${m.key} (${m.title})` : m.key).join(', ');
    return { ok: false, msg: `找到多份同名小传，请先用具体 key 或 bind 指定要续接哪一份：${desc}` };
  }
  const canonicalKey = res.resolvedKey;

  const n = countWroteToday(canonicalKey);
  if (!opts.force && n >= MAX_PER_DAY) {
    return { ok: false, msg: `这个人今天已经记过 ${n} 条了(一天最多 ${MAX_PER_DAY} 条, 明天再说)` };
  }
  const dir = peopleDirOf(dataRoot);
  const p = memoPathOf(dataRoot, canonicalKey);
  const today = new Date();
  const stamp = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const { section, body } = splitSection(text);

  // 尽量用最新的人类可读昵称作为 `# 标题`，避免新建或留存 `# <32位openid>`
  let displayName = (opts.name && !isUserIdLike(opts.name)) ? opts.name.trim() : '';
  if (!displayName) {
    const names1 = lookupLedgerNames(dataRoot, key, opts.stickerDir);
    const names2 = keysEqual(safeKey(key), canonicalKey) ? [] : lookupLedgerNames(dataRoot, canonicalKey, opts.stickerDir);
    displayName = (names1.length > 0 ? names1[names1.length - 1] : undefined)
      ?? (names2.length > 0 ? names2[names2.length - 1] : undefined)
      ?? '';
  }

  try {
    mkdirSync(dir, { recursive: true });
    let cur = existsSync(p) ? readFileSync(p, 'utf8') : undefined;
    const created = cur === undefined;
    if (cur === undefined) {
      cur = `# ${displayName || opts.name || canonicalKey}\n\n> 小传（八栏：身份/本事/经历/成就/喜好与雷区/价值观/与该 AI 的关系/对该 AI 的期望）\n> 只写旁人也复述得出来的事实 + AI 当时怎么接的；不写评价与猜测。原文留档不动。\n\n## 记事\n`;
    } else if (displayName) {
      // 若老文件标题还是裸 openid（`# <canonicalKey>`），顺手升级为可读昵称
      const lines0 = cur.split('\n');
      const head0 = lines0[0]?.trim() ?? '';
      if (head0.startsWith('# ') && keysEqual(head0.slice(2).trim(), canonicalKey)) {
        lines0[0] = `# ${displayName}`;
        cur = lines0.join('\n');
      }
    }

    if (section) {
      // ① 归栏：该栏已有 → 行尾并进去；没有 → 插到「## 记事」之前（八栏在上、记事在下）
      const prefix = `- ${section}：`;
      const lines = cur.split('\n');
      const idx = lines.findIndex((l) => l.startsWith(prefix));
      if (idx >= 0) {
        // 行尾原有的句号/分号先去干净再并 —— 否则会出现"。；"这种双标点（实测踩到）
        lines[idx] = `${lines[idx]!.replace(/[\s。；;，,、]+$/, '')}；${body}`;
        writeTextAtomic(p, lines.join('\n'));
      } else {
        const insert = `- ${section}：${body}`;
        const anchor = cur.indexOf('\n## 记事');
        if (anchor > 0) writeTextAtomic(p, `${cur.slice(0, anchor)}\n${insert}${cur.slice(anchor)}`);
        else writeTextAtomic(p, `${cur.replace(/\s*$/, '')}\n${insert}\n`);
      }
      bumpWriteCount(canonicalKey);
      if (!keysEqual(canonicalKey, key)) bumpWriteCount(key);
      invalidateMdCache(dataRoot);
      return { ok: true, msg: (created ? '已新建小传，' : '') + `已记进「${section}」栏`, resolvedKey: canonicalKey };
    }

    // ② 无栏目 → 记事区（带日期），插到「## 原始自述」之前
    const bullet = `- ${stamp} ${text}`;
    const idx2 = cur.indexOf('\n## 原始自述');
    if (idx2 > 0) writeTextAtomic(p, `${cur.slice(0, idx2)}\n${bullet}${cur.slice(idx2)}`);
    else writeTextAtomic(p, `${cur.replace(/\s*$/, '')}\n${bullet}\n`);
    bumpWriteCount(canonicalKey);
    if (!keysEqual(canonicalKey, key)) bumpWriteCount(key);
    invalidateMdCache(dataRoot);
    return { ok: true, msg: created ? '已新建小传并记下这条' : '已记下', resolvedKey: canonicalKey };
  } catch (e) {
    return { ok: false, msg: `写入失败: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * 取该小传里最适合注入的 1~2 行: 有嵌入器就按"与当前消息最相关"排, 没有就取最近两条。
 * 若整份小传已归档(30 天没更新) → 不注入(沉底)。
 * 支持通过 `opts`（`name` / `stickerDir` / `groupId` / `autoBind` / `isOwner`）在换 appId 后自动续接老小传。
 */
const embedderIds = new WeakMap<object, number>();
let nextEmbedderId = 1;
function embedderIdentityOf(embed: { modelDir?: string; generation?: () => number }): string {
  let id = embedderIds.get(embed);
  if (id === undefined) {
    id = nextEmbedderId++;
    embedderIds.set(embed, id);
  }
  const gen = typeof embed.generation === 'function' ? embed.generation() : 0;
  return `${id}:${embed.modelDir ?? ''}:${gen}`;
}

export async function recallLines(
  dataRoot: string,
  key: string,
  query: string,
  embed?: {
    modelDir?: string;
    generation?: () => number;
    available(): boolean;
    currentMode?: () => 'model' | 'lexical' | 'pending';
    embedQuery(t: string): Promise<number[] | undefined>;
    embedPassages(t: string[]): Promise<number[][] | undefined>;
  },
  topN = 2,
  opts?: MemoResolveOptions,
): Promise<{ lines: string[]; archived: boolean; resolvedKey?: string }> {
  const res = resolveMemoKey(dataRoot, key, opts);
  if (!res.exists) return { lines: [], archived: false };
  const p = memoPathOf(dataRoot, res.resolvedKey);
  let text: string | undefined;
  let fileSig = '';
  let archived = false;
  try {
    if (existsSync(p)) {
      const st = statSync(p);
      fileSig = `${st.mtimeMs}:${st.size}`;
      archived = Date.now() - st.mtimeMs > MEMO_ARCHIVE_DAYS * 86400_000;
      text = readFileSync(p, 'utf8');
    }
  } catch {
    text = undefined;
  }
  if (!text) return { lines: [], archived: false };
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('- ') && !/^>\s/.test(l) && !/^-\s*\d+\./.test(l));
  if (lines.length === 0) return { lines: [], archived, resolvedKey: res.resolvedKey };
  if (archived) return { lines: [], archived, resolvedKey: res.resolvedKey }; // 沉底: 不参与注入(可按名字显式翻出)
  if (lines.length <= topN || !embed || !embed.available()) {
    return { lines: lines.slice(-topN), archived, resolvedKey: res.resolvedKey };
  }
  try {
    const qv = await embed.embedQuery(String(query || '').slice(0, 200));
    if (!qv) return { lines: lines.slice(-topN), archived, resolvedKey: res.resolvedKey };
    const mode = typeof embed.currentMode === 'function' ? embed.currentMode() : 'unknown';
    const embIdentity = embedderIdentityOf(embed);
    const vecCacheKey = (fileSig && mode !== 'pending') ? `${embIdentity}\0${p}\0${fileSig}\0${mode}` : '';
    let vv = vecCacheKey ? memoPassageVecCache.get(vecCacheKey) : undefined;
    if (vv && vv.length === lines.length) {
      memoPassageVecCache.delete(vecCacheKey);
      memoPassageVecCache.set(vecCacheKey, vv);
    } else {
      vv = await embed.embedPassages(lines.map((l) => l.replace(/^-\s*/, '')));
      if (vv && vecCacheKey) {
        const modeAfter = typeof embed.currentMode === 'function' ? embed.currentMode() : mode;
        const embAfter = embedderIdentityOf(embed);
        if (modeAfter !== 'pending' && embAfter === embIdentity) {
          const finalKey = `${embAfter}\0${p}\0${fileSig}\0${modeAfter}`;
          memoPassageVecCache.delete(finalKey);
          memoPassageVecCache.set(finalKey, vv);
          if (memoPassageVecCache.size > PASSAGE_VEC_CACHE_MAX) {
            const oldest = memoPassageVecCache.keys().next().value;
            if (oldest !== undefined) memoPassageVecCache.delete(oldest);
          }
        }
      }
    }
    if (!vv) return { lines: lines.slice(-topN), archived, resolvedKey: res.resolvedKey };
    const dot = (a: number[], b: number[]): number => {
      let s = 0;
      const n = Math.min(a.length, b.length);
      for (let i = 0; i < n; i += 1) s += a[i]! * b[i]!;
      return s;
    };
    const scored = lines.map((l, i) => ({ l, s: dot(qv, vv[i] ?? []) }));
    scored.sort((a, b) => b.s - a.s);
    return { lines: scored.slice(0, topN).map((x) => x.l), archived, resolvedKey: res.resolvedKey };
  } catch {
    return { lines: lines.slice(-topN), archived, resolvedKey: res.resolvedKey };
  }
}

/** 删掉整段小传(群里一句"别记人家" → 立刻执行 + 回执)，同步清理指向它的单跳/多跳别名条目 */
export function deleteMemo(
  dataRoot: string,
  key: string,
  opts?: Omit<MemoResolveOptions, 'autoBind'>,
): { ok: boolean; deleted?: boolean; msg: string } {
  try {
    const res = resolveMemoKey(dataRoot, key, { ...opts, autoBind: false });
    if (!res.exists) {
      if (res.ambiguous && res.ambiguous.length > 1) {
        const desc = res.ambiguous.map((m) => m.title ? `${m.key} (${m.title})` : m.key).join(', ');
        return { ok: false, deleted: false, msg: `找到多份同名小传，请用具体 key 删除：${desc}` };
      }
      return { ok: true, deleted: false, msg: '本来就没有记过这个人' };
    }
    const target = res.resolvedKey;
    const p = memoPathOf(dataRoot, target);
    if (!existsSync(p)) return { ok: true, deleted: false, msg: '本来就没有记过这个人' };
    rmSync(p);
    invalidateMdCache(dataRoot);
    // 清理指向被删小传的所有单跳及多跳别名（先在未修改映射上算齐待删键，再统一删除）
    const aliases = readMemoAliases(dataRoot);
    const sk = safeKey(stripMdExt(key));
    const toDelete: string[] = [];
    for (const k of Object.keys(aliases)) {
      const v = aliases[k];
      const finalTarget = followAlias(aliases, k);
      if (
        keysEqual(k, sk)
        || keysEqual(k, target)
        || (typeof v === 'string' && keysEqual(v, target))
        || (typeof finalTarget === 'string' && keysEqual(finalTarget, target))
      ) {
        toDelete.push(k);
      }
    }
    if (toDelete.length > 0) {
      for (const k of toDelete) delete aliases[k];
      try { writeMemoAliases(dataRoot, aliases); } catch { /* ignore */ }
    }
    return { ok: true, deleted: true, msg: '已删掉' };
  } catch (e) {
    return { ok: false, deleted: false, msg: `删除失败: ${e instanceof Error ? e.message : String(e)}` };
  }
}

// ─────────── 运行时上下文贡献（2026-09-13 主人定：与 auto-memory 同款姿势） ───────────
const pendingMemoMap = new Map<string, { name: string; lines: string[]; at: number }>();
const PENDING_TTL_MS = 90_000;

export function setPendingMemo(key: string, name: string, lines: string[]): void {
  const k = String(key || '');
  if (!k) return;
  const clean = (Array.isArray(lines) ? lines : [])
    .map((l) => String(l || '').replace(/^-\s*/, '').trim())
    .filter(Boolean)
    .slice(0, 4);
  if (clean.length === 0) return;
  pendingMemoMap.set(k, { name: String(name || '他').slice(0, 40), lines: clean, at: Date.now() });
  if (pendingMemoMap.size > 64) {
    const now = Date.now();
    for (const [kk, v] of pendingMemoMap) if (now - v.at > PENDING_TTL_MS) pendingMemoMap.delete(kk);
  }
}

/** 供 pre-step 调用：只取**本会话**那一份候选；过期/为空返回 undefined */
export function takePendingMemo(key: string): { name: string; lines: string[] } | undefined {
  const k = String(key || '');
  if (!k) return undefined;
  const v = pendingMemoMap.get(k);
  if (!v) return undefined;
  pendingMemoMap.delete(k);
  if (Date.now() - v.at > PENDING_TTL_MS) return undefined;
  return { name: v.name, lines: v.lines };
}

/** 会话重置/换档时清掉尚未被旧回合领取的候选小传，防止新会话误领残留资料 */
export function clearPendingMemo(key: string): void {
  const k = String(key || '');
  if (k) pendingMemoMap.delete(k);
}
