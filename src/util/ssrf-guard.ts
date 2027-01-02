/**
 * ssrf-guard.ts — 远程媒体 URL 安全校验（防 SSRF 访问内网/元数据服务）
 *
 * 参考腾讯官方 openclaw-qqbot（utils/ssrf-guard），补充 IPv4-mapped IPv6（::ffff:x.x.x.x）与 CGNAT（100.64.0.0/10）覆盖：
 * 1. 仅放行 http:// 与 https://；
 * 2. QQ 官方媒体/API 域名白名单直接放行（免 DNS 查询开销）；
 * 3. IP 字面量直接判定，域名经 `dns.lookup(host, { all: true })` 解析后逐条检查；
 * 4. 命中内网/回环/链路本地/云元数据网段即抛出 Error 拦截。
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

function isReservedIPv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true;                            // 0.0.0.0/8
  if (a === 10) return true;                           // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true;   // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true;                          // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true;             // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;    // 172.16.0.0/12
  if (a === 192 && b === 168) return true;             // 192.168.0.0/16
  if (a >= 224) return true;                           // multicast & reserved
  return false;
}

/** 判断 IPv4 / IPv6 地址是否属于内网、回环、链路本地或保留网段 */
export function isReservedAddr(ip: string): boolean {
  const raw = String(ip ?? '').trim().toLowerCase();
  if (!raw) return true;

  if (net.isIPv4(raw)) {
    return isReservedIPv4(raw);
  }

  // IPv4-mapped IPv6（如 ::ffff:127.0.0.1 或 ::ffff:7f00:1）
  const v4MappedDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(raw);
  if (v4MappedDotted?.[1]) {
    return isReservedIPv4(v4MappedDotted[1]);
  }
  const v4MappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(raw);
  if (v4MappedHex?.[1] && v4MappedHex[2]) {
    const hi = Number.parseInt(v4MappedHex[1], 16);
    const lo = Number.parseInt(v4MappedHex[2], 16);
    const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isReservedIPv4(dotted);
  }

  if (raw === '::' || raw === '::1') return true;
  if (raw.startsWith('fe80:') || raw.startsWith('fe9') || raw.startsWith('fea') || raw.startsWith('feb')) {
    return true; // fe80::/10 link-local
  }
  if (raw.startsWith('fc') || raw.startsWith('fd')) return true; // fc00::/7 ULA
  if (raw.startsWith('ff')) return true; // multicast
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

  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) {
    throw new Error(`远程媒体 URL 缺少主机名: ${rawUrl}`);
  }
  if (host === 'localhost' || host.endsWith('.localhost')) {
    throw new Error(`禁止访问本机地址 "${host}"，已拦截潜在 SSRF 远程媒体请求`);
  }

  if (isQQTrustedDomain(host)) return;

  if (net.isIP(host)) {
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
