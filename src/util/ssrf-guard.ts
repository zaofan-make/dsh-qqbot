/**
 * ssrf-guard.ts — 远程媒体 URL 安全校验（防 SSRF 访问内网/元数据服务）
 *
 * 1. 仅放行 http:// 与 https://；
 * 2. QQ 官方媒体/API 域名白名单直接放行（免 DNS 查询开销）；
 * 3. 剥离主机名末尾点号，拦截 localhost / *.localhost；
 * 4. 完整解析 IPv4 与 16 字节 IPv6（支持压缩 `::`、内嵌 IPv4 与 `%zone`），按位掩码拦截所有内网/保留/隧道私网段；
 * 5. 域名经 `dns.lookup(host, { all: true })` 解析后逐条检查。
 */
import net from 'node:net';
import dns from 'node:dns/promises';

const ALLOWED_SCHEMES = new Set(['http:', 'https:']);

const QQ_TRUSTED_DOMAINS = new Set([
  'api.sgroup.qq.com',
  'sandbox.api.sgroup.qq.com',
  'api.bot.qq.com',
  'bots.qq.com',
  'multimedia.nt.qq.com.cn',
  'multimedia.nt.qq.com',
  'grouppro.grouppro.qq.com',
]);

function isQQTrustedDomain(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (QQ_TRUSTED_DOMAINS.has(h)) return true;
  const dot = h.indexOf('.');
  if (dot > 0) {
    return QQ_TRUSTED_DOMAINS.has(h.slice(dot + 1));
  }
  return false;
}

function isReservedIPv4Octets(a: number, b: number): boolean {
  if (a === 0) return true;                            // 0.0.0.0/8
  if (a === 10) return true;                           // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true;   // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true;                          // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true;             // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;    // 172.16.0.0/12
  if (a === 192 && b === 168) return true;             // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a >= 224) return true;                           // multicast & reserved
  return false;
}

function parseIPv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number.parseInt(p, 10);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums as [number, number, number, number];
}

/** 将任意合法 IPv6 文本（支持 `%zone`、`::` 缩写与尾部点分 IPv4）解析为 16 字节数组 */
function parseIPv6Bytes(rawIp: string): Uint8Array | null {
  const withoutZone = rawIp.split('%')[0] ?? '';
  if (!withoutZone || !withoutZone.includes(':')) return null;

  let text = withoutZone.toLowerCase();
  // 尾部点分 IPv4（如 ::ffff:127.0.0.1 或 ::127.0.0.1 或 64:ff9b::127.0.0.1）转换为最后两个 hextet
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = parseIPv4Octets(tail);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblIdx = text.indexOf('::');
  if (dblIdx >= 0 && text.indexOf('::', dblIdx + 2) >= 0) return null; // 最多一个 ::

  let groups: string[];
  if (dblIdx >= 0) {
    const leftRaw = text.slice(0, dblIdx);
    const rightRaw = text.slice(dblIdx + 2);
    const left = leftRaw ? leftRaw.split(':') : [];
    const right = rightRaw ? rightRaw.split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<string>(missing).fill('0'), ...right];
  } else {
    groups = text.split(':');
    if (groups.length !== 8) return null;
  }

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    const g = groups[i] ?? '';
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const v = Number.parseInt(g, 16);
    bytes[i * 2] = (v >> 8) & 0xff;
    bytes[i * 2 + 1] = v & 0xff;
  }
  return bytes;
}

/** 判断 IPv4 / IPv6 地址是否属于内网、回环、链路本地或保留网段 */
export function isReservedAddr(ip: string): boolean {
  const raw = String(ip ?? '').trim().toLowerCase();
  if (!raw) return true;

  if (net.isIPv4(raw)) {
    const octets = parseIPv4Octets(raw);
    return !octets || isReservedIPv4Octets(octets[0], octets[1]);
  }

  const b = parseIPv6Bytes(raw);
  if (!b) return true;

  // ::/128 (unspecified) 与 ::1/128 (loopback) 及 ::/96 (IPv4-compatible IPv6，如 ::7f00:1)
  const first12Zero = b.slice(0, 12).every((x) => x === 0);
  if (first12Zero) {
    if (b[12] === 0 && b[13] === 0 && b[14] === 0 && (b[15] === 0 || b[15] === 1)) return true;
    return isReservedIPv4Octets(b[12]!, b[13]!);
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (b.slice(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff) {
    return isReservedIPv4Octets(b[12]!, b[13]!);
  }

  // 64:ff9b::/96 与 64:ff9b:1::/48 (NAT64 well-known / local-use prefix)
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
    if (b.slice(4, 12).every((x) => x === 0)) return true;
    if (b[4] === 0x00 && b[5] === 0x01) return true;
  }

  // fe80::/10 (链路本地：fe80..febf，严格不含 fec0)
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0x80) return true;

  // fc00::/7 (ULA 唯一本地地址：fc00..fdff)
  if ((b[0]! & 0xfe) === 0xfc) return true;

  // ff00::/8 (组播)
  if (b[0] === 0xff) return true;

  // 2001:db8::/32 (文档示例保留段)
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true;

  // 2002::/16 (6to4，前 32 位地址嵌入在 bytes[2..5])
  if (b[0] === 0x20 && b[1] === 0x02) {
    return isReservedIPv4Octets(b[2]!, b[3]!);
  }

  return false;
}

function assertPublicAddr(ip: string, originalUrl: string, domain?: string): void {
  if (!isReservedAddr(ip)) return;
  const target = domain ? `域名 "${domain}" 解析到内网/保留地址 "${ip}"` : `内网/保留地址 "${ip}"`;
  throw new Error(`禁止访问${target}，已拦截潜在 SSRF 远程媒体请求（URL: ${originalUrl}）`);
}

export interface ValidateRemoteMediaUrlOptions {
  /** 可选自定义解析器（便于单元测试离线注入） */
  lookupAll?: (hostname: string) => Promise<Array<{ address: string }>>;
}

/**
 * 校验出站远程媒体 URL 是否安全可访问。
 * 命中非 http(s) 协议或解析到内网/保留 IP 时直接抛错。
 */
export async function validateRemoteMediaUrl(
  rawUrl: string,
  opts?: ValidateRemoteMediaUrlOptions,
): Promise<void> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`无效的远程媒体 URL: ${rawUrl}`);
  }

  if (!ALLOWED_SCHEMES.has(url.protocol)) {
    throw new Error(`不支持的远程媒体协议 "${url.protocol}"，仅允许 http/https`);
  }

  // 剥离 IPv6 方括号与末尾 DNS 根点号（拦截 http://localhost./ 等绕过）
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!host) {
    throw new Error(`远程媒体 URL 缺少主机名: ${rawUrl}`);
  }
  if (host === 'localhost' || host.endsWith('.localhost')) {
    throw new Error(`禁止访问本机地址 "${host}"，已拦截潜在 SSRF 远程媒体请求`);
  }

  if (isQQTrustedDomain(host)) return;

  if (net.isIP(host) || host.includes(':')) {
    assertPublicAddr(host, rawUrl);
    return;
  }

  const lookupFn = opts?.lookupAll
    ?? ((h: string) => dns.lookup(h, { all: true, verbatim: true }));

  try {
    const records = await lookupFn(host);
    for (const rec of records) {
      assertPublicAddr(rec.address, rawUrl, host);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('SSRF')) throw err;
    // DNS 查询失败不强阻断，交由下游上传逻辑报实际网络错
  }
}
