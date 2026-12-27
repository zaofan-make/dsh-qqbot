/**
 * telegram-proxy.ts — 零外部依赖的 Telegram MTProto 单实例代理隧道（HTTP CONNECT / SOCKS5）
 *
 * 设计要点（对齐 @deepseek-ai/cordis-plugin-im-adapter-telegram + @fuman/node + @mtcute/core）：
 * 1. 完全无状态：每次 `transport.connect(dc, signal)` 独立新建 `net.Socket` 与握手状态机，
 *    支持 @mtcute/core 跨 DC（媒体上传/下载、DC 迁移、断线重连）的高并发连接；
 * 2. IPv6 完备支持：HTTP CONNECT 请求行与 Host 头自动对 IPv6 补方括号 `[ipv6]:port`，
 *    SOCKS5 按 `net.isIP()` 分发 IPv4 (0x01) / 展开 16 字节 IPv6 (0x04) / 域名 (0x03) 并精确解析变长 BND.ADDR；
 * 3. 粘包与句柄零泄漏：握手期设独立超时并监听 AbortSignal（异常立即 `socket.destroy()`）；
 *    握手成功后清零 `setTimeout(0)`、彻底移除所有握手期监听器、在 `pause()` 下将多余字节 `socket.unshift(rest)`，
 *    最后用 `@fuman/node` 的 `new TcpConnection(socket)` 包装并开启 NoDelay / KeepAlive；
 * 4. 凭据与安全边界：`decodeURIComponent` 还原密码特殊字符；日志与报错一律经 `sanitizeProxyUrl()` 剥离账密；
 *    连通性测试写死官方 Telegram DC2 (`149.154.167.50:443`)，绝不接收前端任意目标防 SSRF。
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

export type SupportedProxyProtocol = 'http' | 'socks5';

export interface ParsedProxyUrl {
  readonly protocol: SupportedProxyProtocol;
  readonly rawProtocol: string;
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly password: string;
  /** 不含账密的脱敏显示地址（`http://127.0.0.1:29290` / `socks5://[::1]:1080`） */
  readonly safeDisplay: string;
}

export interface MtprotoDcTarget {
  readonly ipAddress: string;
  readonly port: number;
}

export interface TcpConnectionLike {
  setNoDelay(noDelay: boolean): void;
  setKeepAlive(keepAlive: boolean): void;
  close?: () => void;
}

export interface ProxyTransportDeps {
  readonly TcpConnection: new (socket: net.Socket) => TcpConnectionLike;
  readonly IntermediatePacketCodec: new () => unknown;
  /** 握手超时（毫秒，默认 12000） */
  readonly handshakeTimeoutMs?: number;
}

export interface TelegramTransportLike {
  connect(dc: MtprotoDcTarget, signal?: AbortSignal): Promise<TcpConnectionLike>;
  packetCodec(): unknown;
}

/** 官方 Telegram 正式 DC2 地址（仅用于代理连通性测活，写死防 SSRF） */
export const TELEGRAM_PROBE_DC2: Readonly<MtprotoDcTarget> = Object.freeze({
  ipAddress: '149.154.167.50',
  port: 443,
});

const MAX_HTTP_HEADER_BYTES = 16 * 1024;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 12_000;

/** 脱敏代理地址（剥离 user:pass，仅保留 protocol://host:port，安全可写入日志/报错） */
export function sanitizeProxyUrl(raw: string | undefined): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    const proto = u.protocol.toLowerCase();
    const host = u.hostname.includes(':') && !u.hostname.startsWith('[') ? `[${u.hostname}]` : u.hostname;
    const port = u.port ? `:${u.port}` : '';
    return `${proto}//${host}${port}`;
  } catch {
    // 非法 URL 也绝不回显包含 @ 的原始串，避免泄露密码
    return s.includes('@') ? '<invalid-proxy-url-redacted>' : s.slice(0, 64);
  }
}

/** 校验并解析单实例代理 URL（仅支持 http:// 与 socks5:// / socks5h:// / socks://） */
export function parseProxyUrl(raw: string | undefined): ParsedProxyUrl {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    throw new Error('代理地址不能为空');
  }
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new Error(`代理地址格式无效: ${sanitizeProxyUrl(trimmed)}`);
  }
  const rawProtocol = u.protocol.toLowerCase();
  let protocol: SupportedProxyProtocol;
  let defaultPort: number;
  if (rawProtocol === 'http:') {
    protocol = 'http';
    defaultPort = 80;
  } else if (rawProtocol === 'socks5:' || rawProtocol === 'socks5h:' || rawProtocol === 'socks:') {
    protocol = 'socks5';
    defaultPort = 1080;
  } else {
    throw new Error(`不支持的代理协议 "${rawProtocol}"（仅支持 http:// 或 socks5://）`);
  }

  // URL.hostname 对 IPv6 会保留方括号，net.connect 需要裸地址
  const host = u.hostname.replace(/^\[|\]$/g, '').trim();
  if (!host) {
    throw new Error(`代理地址缺少主机名: ${sanitizeProxyUrl(trimmed)}`);
  }
  const portNum = u.port ? Number(u.port) : defaultPort;
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error(`代理端口无效: ${u.port || defaultPort}`);
  }

  let username = '';
  let password = '';
  try {
    username = u.username ? decodeURIComponent(u.username) : '';
    password = u.password ? decodeURIComponent(u.password) : '';
  } catch {
    username = u.username;
    password = u.password;
  }

  const displayHost = host.includes(':') ? `[${host}]` : host;
  return {
    protocol,
    rawProtocol,
    host,
    port: portNum,
    username,
    password,
    safeDisplay: `${rawProtocol}//${displayHost}:${portNum}`,
  };
}

/** 规范化 HTTP CONNECT 目标 authority（IPv6 自动补方括号） */
export function formatAuthorityHostPort(host: string, port: number): string {
  const bare = String(host ?? '').trim().replace(/^\[|\]$/g, '');
  if (!bare) throw new Error('目标主机不能为空');
  const safeHost = bare.includes(':') ? `[${bare}]` : bare;
  return `${safeHost}:${port}`;
}

/** 将 IPv4 字符串转为 4 字节 Uint8Array */
function encodeIPv4(ip: string): Uint8Array {
  const parts = ip.split('.');
  if (parts.length !== 4) throw new Error(`无效 IPv4 地址: ${ip}`);
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i += 1) {
    const n = Number(parts[i]);
    if (!Number.isInteger(n) || n < 0 || n > 255) throw new Error(`无效 IPv4 地址: ${ip}`);
    out[i] = n;
  }
  return out;
}

/** 将 IPv6 字符串（含 :: 缩写与末尾 IPv4 映射）展开为 16 字节 Uint8Array */
export function encodeIPv6(raw: string): Uint8Array {
  let ip = raw.trim().replace(/^\[|\]$/g, '');
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);

  // 处理 IPv4-mapped 尾段（如 ::ffff:149.154.167.50）
  const lastColon = ip.lastIndexOf(':');
  if (lastColon >= 0 && ip.slice(lastColon + 1).includes('.')) {
    const v4 = encodeIPv4(ip.slice(lastColon + 1));
    const hi = ((v4[0]! << 8) | v4[1]!).toString(16);
    const lo = ((v4[2]! << 8) | v4[3]!).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = ip.split('::');
  if (halves.length > 2) throw new Error(`无效 IPv6 地址: ${raw}`);

  const parseGroups = (seg: string): number[] => {
    if (!seg) return [];
    return seg.split(':').map((g) => {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) throw new Error(`无效 IPv6 地址: ${raw}`);
      return parseInt(g, 16);
    });
  };

  let groups: number[];
  if (halves.length === 2) {
    const left = parseGroups(halves[0]!);
    const right = parseGroups(halves[1]!);
    const missing = 8 - (left.length + right.length);
    if (missing < 1) throw new Error(`无效 IPv6 地址: ${raw}`);
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    groups = parseGroups(halves[0]!);
    if (groups.length !== 8) throw new Error(`无效 IPv6 地址: ${raw}`);
  }

  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    out[i * 2] = (groups[i]! >> 8) & 0xff;
    out[i * 2 + 1] = groups[i]! & 0xff;
  }
  return out;
}

/** 从 socket 精确读取至少 n 字节，保留超出部分在共享缓冲区中 */
class SocketReader {
  private buf: Buffer = Buffer.alloc(0);
  private ended = false;
  private err: Error | null = null;
  private waiter: { need: number; resolve: () => void; reject: (e: Error) => void } | null = null;

  private readonly onData = (chunk: Buffer): void => {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    if (this.waiter && this.buf.length >= this.waiter.need) {
      const w = this.waiter;
      this.waiter = null;
      w.resolve();
    }
  };

  private readonly onError = (e: Error): void => {
    this.err = e;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.reject(e);
    }
  };

  private readonly onClose = (): void => {
    this.ended = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.reject(this.err ?? new Error('代理连接在握手完成前意外关闭'));
    }
  };

  constructor(private readonly socket: net.Socket) {
    this.socket.on('data', this.onData);
    this.socket.on('error', this.onError);
    this.socket.on('close', this.onClose);
  }

  async readExact(n: number): Promise<Buffer> {
    while (this.buf.length < n) {
      if (this.err) throw this.err;
      if (this.ended) throw new Error('代理连接在握手完成前意外关闭');
      await new Promise<void>((resolve, reject) => {
        this.waiter = { need: n, resolve, reject };
      });
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  async readUntil(delimiter: Buffer, maxBytes: number): Promise<Buffer> {
    for (;;) {
      const idx = this.buf.indexOf(delimiter);
      if (idx >= 0) {
        const end = idx + delimiter.length;
        if (end > maxBytes) {
          throw new Error(`代理响应头超过上限 (${maxBytes}B)`);
        }
        const out = this.buf.subarray(0, end);
        this.buf = this.buf.subarray(end);
        return out;
      }
      if (this.buf.length > maxBytes) {
        throw new Error(`代理响应头超过上限 (${maxBytes}B)`);
      }
      if (this.err) throw this.err;
      if (this.ended) throw new Error('代理连接在返回完整响应头前关闭');
      await new Promise<void>((resolve, reject) => {
        this.waiter = { need: this.buf.length + 1, resolve, reject };
      });
    }
  }

  /** 拆掉全部握手期监听，暂停 socket 并把多余首包字节 unshift 回流给上层协议 */
  detachAndRestore(): void {
    this.socket.pause();
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('close', this.onClose);
    if (this.buf.length > 0) {
      const rest = this.buf;
      this.buf = Buffer.alloc(0);
      this.socket.unshift(rest);
    }
  }
}

function writeAll(socket: net.Socket, data: Buffer | Uint8Array): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    socket.write(data, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

async function performHttpConnectHandshake(
  socket: net.Socket,
  reader: SocketReader,
  proxy: ParsedProxyUrl,
  target: MtprotoDcTarget,
): Promise<void> {
  const authority = formatAuthorityHostPort(target.ipAddress, target.port);
  const headers = [
    `CONNECT ${authority} HTTP/1.1`,
    `Host: ${authority}`,
    'Proxy-Connection: Keep-Alive',
  ];
  if (proxy.username || proxy.password) {
    const basic = Buffer.from(`${proxy.username}:${proxy.password}`, 'utf8').toString('base64');
    headers.push(`Proxy-Authorization: Basic ${basic}`);
  }
  const reqStr = `${headers.join('\r\n')}\r\n\r\n`;
  await writeAll(socket, Buffer.from(reqStr, 'ascii'));

  const headerBuf = await reader.readUntil(Buffer.from('\r\n\r\n', 'ascii'), MAX_HTTP_HEADER_BYTES);
  const firstLine = headerBuf.toString('latin1').split('\r\n', 1)[0] ?? '';
  const m = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/i.exec(firstLine);
  if (!m) {
    throw new Error(`HTTP 代理 (${proxy.safeDisplay}) 返回了非法的响应行`);
  }
  const code = Number(m[1]);
  if (code < 200 || code >= 300) {
    const reason = (m[2] ?? '').trim();
    throw new Error(`HTTP 代理 (${proxy.safeDisplay}) 拒绝建立隧道: HTTP ${code}${reason ? ` ${reason}` : ''}`);
  }
}

const SOCKS5_REPLY_NAMES: Readonly<Record<number, string>> = {
  0x01: 'general SOCKS server failure',
  0x02: 'connection not allowed by ruleset',
  0x03: 'network unreachable',
  0x04: 'host unreachable',
  0x05: 'connection refused',
  0x06: 'TTL expired',
  0x07: 'command not supported',
  0x08: 'address type not supported',
};

async function performSocks5Handshake(
  socket: net.Socket,
  reader: SocketReader,
  proxy: ParsedProxyUrl,
  target: MtprotoDcTarget,
): Promise<void> {
  const hasAuth = Boolean(proxy.username || proxy.password);
  const methods = hasAuth ? [0x00, 0x02] : [0x00];
  await writeAll(socket, Buffer.from([0x05, methods.length, ...methods]));

  const greeting = await reader.readExact(2);
  if (greeting[0] !== 0x05) {
    throw new Error(`SOCKS5 代理 (${proxy.safeDisplay}) 版本不匹配: ${greeting[0]}`);
  }
  const method = greeting[1];
  if (method === 0xff) {
    throw new Error(`SOCKS5 代理 (${proxy.safeDisplay}) 拒绝所有认证方式`);
  }

  if (method === 0x02) {
    if (!hasAuth) {
      throw new Error(`SOCKS5 代理 (${proxy.safeDisplay}) 要求用户名/密码认证`);
    }
    const uBytes = Buffer.from(proxy.username, 'utf8');
    const pBytes = Buffer.from(proxy.password, 'utf8');
    if (uBytes.length > 255 || pBytes.length > 255) {
      throw new Error('SOCKS5 代理用户名或密码超过 255 字节上限');
    }
    await writeAll(socket, Buffer.concat([
      Buffer.from([0x01, uBytes.length]),
      uBytes,
      Buffer.from([pBytes.length]),
      pBytes,
    ]));
    const authRep = await reader.readExact(2);
    if (authRep[0] !== 0x01 || authRep[1] !== 0x00) {
      throw new Error(`SOCKS5 代理 (${proxy.safeDisplay}) 账密认证失败 (ver=${authRep[0]}, code=${authRep[1]})`);
    }
  } else if (method !== 0x00) {
    throw new Error(`SOCKS5 代理 (${proxy.safeDisplay}) 返回不支持的认证方式: ${method}`);
  }

  const bareTarget = String(target.ipAddress ?? '').trim().replace(/^\[|\]$/g, '');
  const ipVer = net.isIP(bareTarget);
  let addrHeader: Buffer;
  if (ipVer === 4) {
    addrHeader = Buffer.concat([Buffer.from([0x01]), Buffer.from(encodeIPv4(bareTarget))]);
  } else if (ipVer === 6) {
    addrHeader = Buffer.concat([Buffer.from([0x04]), Buffer.from(encodeIPv6(bareTarget))]);
  } else {
    const domBytes = Buffer.from(bareTarget, 'utf8');
    if (domBytes.length === 0 || domBytes.length > 255) {
      throw new Error(`SOCKS5 目标域名长度无效: ${bareTarget}`);
    }
    addrHeader = Buffer.concat([Buffer.from([0x03, domBytes.length]), domBytes]);
  }
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(target.port, 0);
  await writeAll(socket, Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrHeader, portBuf]));

  // 解析变长响应：VER REP RSV ATYP BND.ADDR BND.PORT
  const head = await reader.readExact(4);
  if (head[0] !== 0x05) {
    throw new Error(`SOCKS5 代理 (${proxy.safeDisplay}) 响应版本无效: ${head[0]}`);
  }
  const rep = head[1]!;
  if (rep !== 0x00) {
    const reason = SOCKS5_REPLY_NAMES[rep] ?? `error 0x${rep.toString(16)}`;
    throw new Error(`SOCKS5 代理 (${proxy.safeDisplay}) 建连失败: ${reason}`);
  }
  const atyp = head[3]!;
  if (atyp === 0x01) {
    await reader.readExact(4 + 2);
  } else if (atyp === 0x04) {
    await reader.readExact(16 + 2);
  } else if (atyp === 0x03) {
    const lenBuf = await reader.readExact(1);
    await reader.readExact(lenBuf[0]! + 2);
  } else {
    throw new Error(`SOCKS5 代理 (${proxy.safeDisplay}) 返回未知地址类型: ${atyp}`);
  }
}

/** 通过 HTTP CONNECT 或 SOCKS5 代理建立直达目标 TCP 端口的原始 `net.Socket` */
export async function connectSocketViaProxy(
  proxy: ParsedProxyUrl,
  target: MtprotoDcTarget,
  opts?: { signal?: AbortSignal; handshakeTimeoutMs?: number },
): Promise<net.Socket> {
  const signal = opts?.signal;
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('代理连接已取消');
  }
  const timeoutMs = Math.max(1000, Math.min(60_000, Number(opts?.handshakeTimeoutMs) || DEFAULT_HANDSHAKE_TIMEOUT_MS));
  const socket = new net.Socket();
  let reader: SocketReader | undefined;
  let settled = false;

  const onAbort = (): void => {
    if (!settled) socket.destroy(new Error('代理握手已中止'));
  };
  const onTimeout = (): void => {
    if (!settled) socket.destroy(new Error(`代理 (${proxy.safeDisplay}) 握手超时 (${timeoutMs}ms)`));
  };
  // 独立的总握手截止计时器（防慢速代理每几秒吐 1 字节绕过 socket 空闲超时）
  const deadlineTimer = setTimeout(onTimeout, timeoutMs);
  deadlineTimer.unref?.();

  signal?.addEventListener('abort', onAbort, { once: true });
  socket.setTimeout(timeoutMs, onTimeout);

  try {
    // 1. 建立到代理服务器的 TCP 连接
    await new Promise<void>((resolve, reject) => {
      const onConnect = (): void => {
        socket.off('error', onErr);
        socket.off('close', onClose);
        resolve();
      };
      const onErr = (err: Error): void => {
        socket.off('connect', onConnect);
        socket.off('close', onClose);
        reject(new Error(`无法连接代理服务器 ${proxy.safeDisplay}: ${err.message}`));
      };
      const onClose = (): void => {
        socket.off('connect', onConnect);
        socket.off('error', onErr);
        reject(new Error(`代理服务器 ${proxy.safeDisplay} 在 TCP 握手期间关闭连接`));
      };
      socket.once('connect', onConnect);
      socket.once('error', onErr);
      socket.once('close', onClose);
      // 避开 Node.js 20+ 默认 autoSelectFamilyAttemptTimeout=250ms 在双栈代理域名上的级联超时陷阱；
      // 若 proxy.host 为域名（如 localhost 或双栈代理域名），放宽至 1000ms，既兼容 localhost(IPv4-only) 回退又不误杀高延迟双栈节点
      const connectOpts: net.TcpSocketConnectOpts = net.isIP(proxy.host) !== 0
        ? { host: proxy.host, port: proxy.port }
        : { host: proxy.host, port: proxy.port, autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 1000 };
      socket.connect(connectOpts);
    });

    // 2. 执行代理协议隧道握手
    reader = new SocketReader(socket);
    if (proxy.protocol === 'http') {
      await performHttpConnectHandshake(socket, reader, proxy, target);
    } else {
      await performSocks5Handshake(socket, reader, proxy, target);
    }

    // 3. 握手成功：清理所有握手期定时器与监听器，把粘包首帧 unshift 回流
    settled = true;
    clearTimeout(deadlineTimer);
    signal?.removeEventListener('abort', onAbort);
    socket.setTimeout(0);
    socket.off('timeout', onTimeout);
    reader.detachAndRestore();
    socket.setNoDelay(true);
    socket.setKeepAlive(true);
    return socket;
  } catch (err) {
    settled = true;
    clearTimeout(deadlineTimer);
    signal?.removeEventListener('abort', onAbort);
    socket.setTimeout(0);
    socket.off('timeout', onTimeout);
    // 先挂空 error 监听再拆 SocketReader + destroy，防止 detach 与 destroy 之间竞态抛出 Unhandled 'error' event
    socket.on('error', () => {});
    try { reader?.detachAndRestore(); } catch { /* ignore */ }
    if (!socket.destroyed) socket.destroy();
    throw err;
  }
}

/** 构造可供 `@mtcute/core` `BaseTelegramClient` 使用的无状态代理传输层 */
export function createTelegramProxyTransport(
  proxyUrl: string,
  deps: ProxyTransportDeps,
): TelegramTransportLike {
  const parsed = parseProxyUrl(proxyUrl);
  const handshakeTimeoutMs = deps.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  return {
    async connect(dc: MtprotoDcTarget, signal?: AbortSignal): Promise<TcpConnectionLike> {
      const socket = await connectSocketViaProxy(parsed, dc, { signal, handshakeTimeoutMs });
      const connection = new deps.TcpConnection(socket);
      connection.setNoDelay(true);
      connection.setKeepAlive(true);
      return connection;
    },
    packetCodec: () => new deps.IntermediatePacketCodec(),
  };
}

/** 测试连通性写死的 Telegram 官方 Bot API 端点（防 SSRF） */
export const TELEGRAM_PROBE_BOT_API: Readonly<MtprotoDcTarget> = Object.freeze({
  ipAddress: 'api.telegram.org',
  port: 443,
});

/** 从日志或报错文案中剥离 Telegram Bot Token（如 /bot12345:AA.../ → /bot<REDACTED>/） */
export function sanitizeTelegramSecretText(raw: unknown): string {
  const s = raw instanceof Error ? raw.message : String(raw ?? '');
  return s.replace(/\bbot\d{5,20}:[A-Za-z0-9_-]{10,}/g, 'bot<REDACTED>');
}

export interface ProxiedHttpsRequestOptions {
  readonly url: string;
  readonly method?: 'GET' | 'POST';
  readonly headers?: Record<string, string>;
  readonly body?: Buffer | string;
  readonly proxyUrl?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly signal?: AbortSignal;
  /** 仅用于本地单元测试自定义自签 CA 或跳过校验；生产默认 true */
  readonly rejectUnauthorized?: boolean;
}

export interface ProxiedHttpsResponse {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Buffer;
}

/**
 * 零外部依赖的 HTTPS/HTTP 请求封装，原生复用单实例 HTTP CONNECT / SOCKS5 代理隧道。
 * - 走代理访问 HTTPS 时先经 `connectSocketViaProxy` 打通隧道，再用 `tls.connect({ socket, servername })` 升级 TLS；
 * - 响应体严格限制 `maxResponseBytes`（默认 4MB，下载媒体最高 20MB），全程响应 `AbortSignal` 与总超时；
 * - 报错信息自动经 `sanitizeTelegramSecretText` 剥离 Bot Token。
 */
export async function httpsRequestViaProxy(
  opts: ProxiedHttpsRequestOptions,
): Promise<ProxiedHttpsResponse> {
  const parsedUrl = new URL(opts.url);
  const isHttps = parsedUrl.protocol === 'https:';
  if (!isHttps && parsedUrl.protocol !== 'http:') {
    throw new Error(`不支持的请求协议: ${parsedUrl.protocol}`);
  }
  const targetHost = parsedUrl.hostname.replace(/^\[|\]$/g, '');
  const targetPort = parsedUrl.port ? Number(parsedUrl.port) : (isHttps ? 443 : 80);
  const timeoutMs = Math.max(1000, Math.min(120_000, Number(opts.timeoutMs) || 30_000));
  const maxBytes = Math.max(1024, Math.min(50 * 1024 * 1024, Number(opts.maxResponseBytes) || 4 * 1024 * 1024));
  const signal = opts.signal;
  if (signal?.aborted) {
    throw new Error('请求已取消');
  }

  const rawProxy = String(opts.proxyUrl ?? '').trim();
  const parsedProxy = rawProxy ? parseProxyUrl(rawProxy) : undefined;
  const bodyBuf = opts.body === undefined
    ? undefined
    : (Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, 'utf8'));

  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
    headers['Content-Length'] = String(bodyBuf.length);
  }

  // 先建立连接（走代理则经隧道 + TLS 升级），再交给 Node http/https 客户端收发报文
  let prebuiltSocket: net.Socket | tls.TLSSocket | undefined;
  const ac = new AbortController();
  const onOuterAbort = (): void => ac.abort(signal?.reason ?? new Error('请求已取消'));
  signal?.addEventListener('abort', onOuterAbort, { once: true });

  let timedOut = false;
  const deadlineTimer = setTimeout(() => {
    timedOut = true;
    ac.abort(new Error(`请求超时 (${timeoutMs}ms)`));
  }, timeoutMs);
  deadlineTimer.unref?.();

  const markBeforeRequestSent = (e: unknown): Error => {
    const err = e instanceof Error ? e : new Error(String(e));
    (err as Error & { beforeRequestSent?: boolean }).beforeRequestSent = true;
    return err;
  };

  try {
    if (parsedProxy) {
      let tunnelSocket: net.Socket;
      try {
        tunnelSocket = await connectSocketViaProxy(
          parsedProxy,
          { ipAddress: targetHost, port: targetPort },
          { signal: ac.signal, handshakeTimeoutMs: Math.min(timeoutMs, 15_000) },
        );
      } catch (tunnelErr) {
        throw markBeforeRequestSent(tunnelErr);
      }
      if (isHttps) {
        prebuiltSocket = await new Promise<tls.TLSSocket>((resolve, reject) => {
          let done = false;
          const tlsSock = tls.connect({
            socket: tunnelSocket,
            servername: net.isIP(targetHost) === 0 ? targetHost : undefined,
            ALPNProtocols: ['http/1.1'],
            rejectUnauthorized: opts.rejectUnauthorized !== false,
          });
          // connectSocketViaProxy 返回的是 paused 态，立即恢复让 TLS 握手推进
          tunnelSocket.resume();
          const onAbortTls = (): void => {
            if (done) return;
            done = true;
            tlsSock.destroy();
            reject(markBeforeRequestSent(ac.signal.reason instanceof Error ? ac.signal.reason : new Error('TLS 握手已取消')));
          };
          ac.signal.addEventListener('abort', onAbortTls, { once: true });
          const cleanupTls = (): void => {
            ac.signal.removeEventListener('abort', onAbortTls);
            tlsSock.off('secureConnect', onSecure);
            tlsSock.off('error', onErr);
            tlsSock.off('close', onClose);
          };
          const onSecure = (): void => {
            if (done) return;
            done = true;
            cleanupTls();
            resolve(tlsSock);
          };
          const onErr = (err: Error): void => {
            if (done) return;
            done = true;
            cleanupTls();
            tlsSock.destroy();
            reject(markBeforeRequestSent(new Error(`经代理 (${parsedProxy.safeDisplay}) 与 ${targetHost} TLS 握手失败: ${err.message}`)));
          };
          const onClose = (): void => {
            if (done) return;
            done = true;
            cleanupTls();
            reject(markBeforeRequestSent(new Error(`经代理 (${parsedProxy.safeDisplay}) 与 ${targetHost} TLS 握手期间连接关闭`)));
          };
          tlsSock.once('secureConnect', onSecure);
          tlsSock.once('error', onErr);
          tlsSock.once('close', onClose);
        });
      } else {
        tunnelSocket.resume();
        prebuiltSocket = tunnelSocket;
      }
    }

    const reqAgent = prebuiltSocket
      ? new (isHttps ? https.Agent : http.Agent)({ keepAlive: false })
      : undefined;
    if (reqAgent && prebuiltSocket) {
      const sock = prebuiltSocket;
      (reqAgent as unknown as { createConnection: () => net.Socket }).createConnection = () => sock;
    }

    return await new Promise<ProxiedHttpsResponse>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        ac.signal.removeEventListener('abort', onReqAbort);
        fn();
      };
      const reqOpts: https.RequestOptions = {
        protocol: parsedUrl.protocol,
        hostname: targetHost,
        port: targetPort,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: opts.method ?? (bodyBuf ? 'POST' : 'GET'),
        headers,
        agent: reqAgent ?? false,
        ...(isHttps ? { rejectUnauthorized: opts.rejectUnauthorized !== false } : {}),
        ...(!prebuiltSocket && net.isIP(targetHost) === 0
          ? { autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 1000 }
          : {}),
      };

      const req = (isHttps ? https.request : http.request)(reqOpts, (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            req.destroy();
            finish(() => reject(new Error(`响应体超过上限 (${maxBytes}B)`)));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (err) => {
          finish(() => reject(new Error(sanitizeTelegramSecretText(err))));
        });
        res.on('end', () => {
          finish(() => resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks, total),
          }));
        });
      });

      const onReqAbort = (): void => {
        req.destroy();
        if (prebuiltSocket && !prebuiltSocket.destroyed) prebuiltSocket.destroy();
        const reason = timedOut
          ? new Error(`请求超时 (${timeoutMs}ms)`)
          : (ac.signal.reason instanceof Error ? ac.signal.reason : new Error('请求已取消'));
        finish(() => reject(reason));
      };
      ac.signal.addEventListener('abort', onReqAbort, { once: true });

      req.on('error', (err) => {
        finish(() => reject(new Error(sanitizeTelegramSecretText(err))));
      });
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  } catch (err) {
    if (prebuiltSocket && !prebuiltSocket.destroyed) prebuiltSocket.destroy();
    const wrapped = new Error(sanitizeTelegramSecretText(err));
    // 仅在原错误确属请求发送前的建连/TLS 握手失败时保留可安全重试标记
    if ((err as { beforeRequestSent?: boolean })?.beforeRequestSent === true) {
      (wrapped as Error & { beforeRequestSent?: boolean }).beforeRequestSent = true;
    }
    throw wrapped;
  } finally {
    clearTimeout(deadlineTimer);
    signal?.removeEventListener('abort', onOuterAbort);
  }
}

/** 测试单实例代理到 Telegram 官方 DC2 (149.154.167.50:443) 或 Bot API (api.telegram.org:443) 的连通性与 RTT（目标写死防 SSRF） */
export async function testTelegramProxy(
  proxyUrl: string | undefined,
  opts?: { timeoutMs?: number; target?: MtprotoDcTarget; mode?: 'bot-api' | 'mtproto' },
): Promise<{ ok: boolean; latencyMs?: number; proxyDisplay: string; target: string; error?: string }> {
  const target = opts?.target ?? (opts?.mode === 'bot-api' ? TELEGRAM_PROBE_BOT_API : TELEGRAM_PROBE_DC2);
  const targetStr = formatAuthorityHostPort(target.ipAddress, target.port);
  const trimmed = String(proxyUrl ?? '').trim();
  const timeoutMs = Math.max(1000, Math.min(15_000, Number(opts?.timeoutMs) || 6000));
  const t0 = Date.now();
  const deadline = t0 + timeoutMs;
  const needTls = opts?.mode === 'bot-api' && !opts?.target;

  const verifyTlsOnSocket = (socket: net.Socket, display: string): Promise<void> => {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      socket.destroy();
      return Promise.reject(new Error(`经 ${display} 与 ${targetStr} TLS 握手超时 (${timeoutMs}ms)`));
    }
    return new Promise<void>((resolve, reject) => {
      let done = false;
      const tlsSock = tls.connect({
        socket,
        servername: target.ipAddress,
        ALPNProtocols: ['http/1.1'],
      });
      socket.resume();
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        tlsSock.destroy();
        reject(new Error(`经 ${display} 与 ${targetStr} TLS 握手超时 (${timeoutMs}ms)`));
      }, remainingMs);
      timer.unref?.();
      tlsSock.once('secureConnect', () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        tlsSock.destroy();
        resolve();
      });
      tlsSock.once('error', (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        tlsSock.destroy();
        reject(err);
      });
    });
  };

  if (!trimmed) {
    // 留空表示直连/TUN 测活（Bot API 模式同步验证端到端 TLS 握手，共用统一截止时间）
    const socket = new net.Socket();
    try {
      await new Promise<void>((resolve, reject) => {
        let done = false;
        const timer = setTimeout(() => {
          if (done) return;
          done = true;
          socket.destroy();
          reject(new Error(`直连超时 (${timeoutMs}ms)，若在国内网络请配置 HTTP/SOCKS5 代理或开启 TUN`));
        }, timeoutMs);
        timer.unref?.();
        socket.once('connect', () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        });
        socket.once('error', (err) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          reject(err);
        });
        socket.connect({
          host: target.ipAddress,
          port: target.port,
          ...(net.isIP(target.ipAddress) === 0 ? { autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 1000 } : {}),
        });
      });
      if (needTls) {
        await verifyTlsOnSocket(socket, '直连 (Direct / TUN)');
      }
      const latencyMs = Date.now() - t0;
      if (!socket.destroyed) socket.destroy();
      return { ok: true, latencyMs, proxyDisplay: '直连 (Direct / TUN)', target: targetStr };
    } catch (err) {
      if (!socket.destroyed) socket.destroy();
      return {
        ok: false,
        proxyDisplay: '直连 (Direct / TUN)',
        target: targetStr,
        error: sanitizeTelegramSecretText(err),
      };
    }
  }

  let parsed: ParsedProxyUrl;
  try {
    parsed = parseProxyUrl(trimmed);
  } catch (err) {
    return {
      ok: false,
      proxyDisplay: sanitizeProxyUrl(trimmed),
      target: targetStr,
      error: sanitizeTelegramSecretText(err),
    };
  }

  try {
    const socket = await connectSocketViaProxy(parsed, target, { handshakeTimeoutMs: timeoutMs });
    try {
      if (needTls) {
        await verifyTlsOnSocket(socket, parsed.safeDisplay);
      }
    } finally {
      if (!socket.destroyed) socket.destroy();
    }
    const latencyMs = Date.now() - t0;
    return { ok: true, latencyMs, proxyDisplay: parsed.safeDisplay, target: targetStr };
  } catch (err) {
    return {
      ok: false,
      proxyDisplay: parsed.safeDisplay,
      target: targetStr,
      error: sanitizeTelegramSecretText(err),
    };
  }
}
