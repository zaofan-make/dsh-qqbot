/**
 * 附件下载 — 将 QQ 文件附件安全下载到本地
 *
 * 下载后仅通过 @路径 提示模型，由模型通过 tool-bash / tool-fs 自行读取，
 * 不内联内容（避免 token 浪费与上下文污染）。
 */
import { mkdirSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import * as dns from 'node:dns';
import type { Logger, RawAttachment } from '../types.js';

/** 下载大小上限（超过则跳过下载，仅保留路径提示） */
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
/** 下载超时（毫秒） */
const DOWNLOAD_TIMEOUT_MS = 15_000;

/** 下载结果 */
export interface DownloadedFile {
  /** 原始文件名（用于与消息附件关联） */
  filename: string;
  /** 原始附件 URL（用于同名文件精确一对一关联，避免两个同名附件互相串路径） */
  url?: string;
  /** 本地绝对路径 */
  localPath: string;
  /** 相对 cwd 的显示路径（@提及 / 工具访问用） */
  displayPath: string;
  /** 是否确实已下载落盘；因超大小限制跳过时为 false（调用方应保留原 URL 而不替换为不存在路径） */
  downloaded?: boolean;
}

/** 文件名净化：去路径、过滤危险字符，防止路径穿越 */
function sanitizeFilename(name: string): string {
  const base = basename(name.replace(/\\/g, '/'));
  const safe = base.replace(/[^a-zA-Z0-9._-]/g, '_');
  return safe || 'attachment';
}

/**
 * 按 **UTF-8 字节**截断（评审 Minor）。
 * 不能只用 `.slice()` 按字符数截 —— 中文 1 字 = 3 字节，85 个汉字就超 255 字节。
 */
function truncateByBytes(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let out = '';
  let len = 0;
  for (const ch of s) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (len + b > maxBytes) break;
    out += ch;
    len += b;
  }
  return out;
}

/** 字节数格式化 */
function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${bytes}B`;
}

// ── SSRF 防护：阻断解析到私有/保留地址的下载 ──

const PRIVATE_RANGES: Array<[netmask: bigint, prefix: number]> = [
  [0x0A000000n, 8], // 10.0.0.0/8
  [0xAC100000n, 12], // 172.16.0.0/12
  [0xC0A80000n, 16], // 192.168.0.0/16
  [0x7F000000n, 8], // 127.0.0.0/8
  [0xA9FE0000n, 16], // 169.254.0.0/16
  [0xE0000000n, 4], // 224.0.0.0/4 (multicast)
];

function ipToBigInt(ip: string): bigint {
  return ip.split('.').reduce((acc, octet) => (acc << 8n) | BigInt(Number(octet)), 0n);
}

function isPrivateIP(ip: string): boolean {
  const val = ipToBigInt(ip);
  return PRIVATE_RANGES.some(
    ([mask, prefix]) => (val >> (32n - BigInt(prefix))) === (mask >> (32n - BigInt(prefix))),
  );
}

/** 解析 hostname 并阻断指向私有/内网地址的 URL（SSRF 防护） */
async function assertSafeHostname(hostname: string): Promise<void> {
  const addresses = await dns.promises.resolve4(hostname).catch(() => []);
  if (addresses.length === 0) throw new Error(`DNS resolution failed: ${hostname}`);
  for (const addr of addresses) {
    if (isPrivateIP(addr)) throw new Error(`SSRF blocked: ${hostname} resolves to private IP ${addr}`);
  }
}

/**
 * 安全下载：仅 HTTPS + SSRF 防护 + 大小上限 + 超时，返回下载字节数。
 * (2026-09-13 起 export: 图片预检要复用它下载后算内容哈希 —— QQ 的 fileid/rkey 都会变, 只有字节哈希恒定)
 *
 * ★ Batch 3.3：**流式 + 累计上限 + 异步写盘**。
 *   原来 `resp.arrayBuffer()` 会把整个文件先塞进内存（只有拿到后才判 maxBytes ——
 *   一个伪造/超大的附件能在判之前就把堆吃满），而且 `writeFileSync` 阻塞事件循环。
 *   现在：Content-Length 预检 → 流式读 → 每块累计超限立刻 cancel → `fs.promises.writeFile`。
 */
export async function download(url: string, destPath: string, maxBytes: number): Promise<number> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') {
    throw new Error(`Only HTTPS allowed: ${parsed.protocol}`);
  }
  await assertSafeHostname(parsed.hostname);

  const resp = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);

  // ① Content-Length 预检（有就用，没有就靠 ②）
  const declared = Number(resp.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    // ★ 评审 Minor：抛错前先释放连接（不然这条被拒的响应会白占着 socket）
    try { await resp.body?.cancel(); } catch { /* ignore */ }
    throw new Error(`Download exceeds ${Math.floor(maxBytes / 1024 / 1024)}MB (content-length ${declared})`);
  }
  const body = resp.body;
  if (!body) throw new Error('Download has no body');

  // ② 流式累计（防 gzip 膨胀 / 伪造 Content-Length）
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        throw new Error(`Download exceeds ${Math.floor(maxBytes / 1024 / 1024)}MB (streamed ${total})`);
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }

  const buf = Buffer.concat(chunks, total);
  // ★★ 评审 Major：写唯一临时文件再 rename —— 跨群并发下同一目标路径也不会交错写。
  //   ★ 评审 Minor：临时文件用**同目录短名**，别拼 destPath（长文件名会顶穿 MAX_PATH）。
  const tmp = join(dirname(destPath), `.dl-${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    await writeFile(tmp, buf);
    await rename(tmp, destPath);
  } finally {
    try { await unlink(tmp); } catch { /* rename 成功后已不存在 */ }
  }
  return buf.length;
}

/**
 * 下载消息中的 file 附件到本地
 *
 * 下载目录为 {cwd}/.qqbot/{messageId}，用 messageId 隔离跨消息重名。
 * 下载失败不返回（由调用方回退描述），下载成功仅保留路径供模型用工具读取。
 */
export async function downloadFileAttachments(
  attachments: RawAttachment[] | undefined,
  cwd: string,
  _messageId: string,   // 保留形参(调用方按位置传): 2026-09-13 起目录名不再用 msg_id(会堆空目录)
  logger: Logger,
): Promise<DownloadedFile[]> {
  const files = (attachments ?? []).filter(a => a.content_type === 'file' && a.url);
  if (files.length === 0) return [];

  // ⚠️ 2026-09-13 修(主人发现 `.qqbot/` 下一堆空的 ROBOT1.0_* 目录):
  //   原来 `dir = {cwd}/.qqbot/{messageId}` 且**无条件 mkdir** —— 每条带附件的消息就建一个以 msg_id 命名的
  //   目录, 文件太大/下载失败时目录还留着 → 无限堆空目录。改为: ①按天分目录 attachments/YYYY-MM-DD
  //   ②**懒创建**(真要下载时才 mkdir)。
  const day = new Date().toISOString().slice(0, 10);
  const dir = join(cwd, '.qqbot', 'attachments', day);
  let dirReady = false;

  const results: DownloadedFile[] = [];
  for (const file of files) {
    const safeName = sanitizeFilename(file.filename);
    // ★ 评审 Minor：给唯一后缀 + 临时文件后缀**预留长度**。
    //   按 **UTF-8 字节**截断主体（中文 1 字 3 字节），扩展名也封顶 16 字节 ⇒ 最终 ≤ ~200 字节。
    const shortId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const dot = safeName.lastIndexOf('.');
    const stemRaw = dot > 0 ? safeName.slice(0, dot) : safeName;
    const ext = dot > 0 ? safeName.slice(dot) : '';
    const stem = truncateByBytes(stemRaw, 160);
    const extSafe = truncateByBytes(ext, 16);
    const uniqueName = `${stem}-${shortId}${extSafe}`;
    const localPath = join(dir, uniqueName);
    // 展示/供 AI 读取统一用绝对路径(数据根可能≠agent cwd, 相对路径会读错)
    const displayPath = localPath;

    if (file.size > MAX_DOWNLOAD_BYTES) {
      logger.debug(`im-qqbot: skip download (${file.size}B too large): ${file.filename}`);
      results.push({ filename: file.filename, url: file.url, localPath, displayPath, downloaded: false });
      continue;
    }

    if (!dirReady) {
      mkdirSync(dir, { recursive: true });
      dirReady = true;
    }

    let bytes: number;
    try {
      bytes = await download(file.url, localPath, MAX_DOWNLOAD_BYTES);
    } catch (err) {
      logger.warn(`im-qqbot: download failed: ${file.filename} — ${err instanceof Error ? err.message : String(err)}`);
      continue; // 下载失败不加入结果，由 buildDynamicCtx 回退为描述
    }
    logger.debug(`im-qqbot: attachment downloaded: ${file.filename} (${formatSize(bytes)}) → ${displayPath}`);

    results.push({ filename: file.filename, url: file.url, localPath, displayPath, downloaded: true });
  }

  return results;
}
