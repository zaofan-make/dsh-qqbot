import { describe, expect, it, afterEach } from 'vitest';
import { createServer, type Server, type Socket } from 'node:net';
import {
  connectSocketViaProxy,
  createTelegramProxyTransport,
  encodeIPv6,
  formatAuthorityHostPort,
  parseProxyUrl,
  sanitizeProxyUrl,
  parseTelegramBotToken,
} from './index.js';

const servers: Server[] = [];
const openSockets: Set<Socket> = new Set();

function startMockServer(onConn: (socket: Socket) => void): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer((sock) => {
      openSockets.add(sock);
      sock.once('close', () => openSockets.delete(sock));
      onConn(sock);
    });
    servers.push(server);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return reject(new Error('invalid address'));
      resolve({ server, port: addr.port });
    });
  });
}

afterEach(async () => {
  for (const sock of openSockets) {
    try { sock.destroy(); } catch { /* ignore */ }
  }
  openSockets.clear();
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((r) => s.close(() => r()));
  }
});

describe('telegram-proxy helpers', () => {
  it('parses http / socks5 / socks5h / socks URLs and decodes percent-encoded credentials', () => {
    const h = parseProxyUrl('http://alice:p%40ss%3A123@127.0.0.1:29290');
    expect(h).toEqual({
      protocol: 'http',
      rawProtocol: 'http:',
      host: '127.0.0.1',
      port: 29290,
      username: 'alice',
      password: 'p@ss:123',
      safeDisplay: 'http://127.0.0.1:29290',
    });

    const s5h = parseProxyUrl('socks5h://[::1]:1080');
    expect(s5h.protocol).toBe('socks5');
    expect(s5h.host).toBe('::1');
    expect(s5h.port).toBe(1080);
    expect(s5h.safeDisplay).toBe('socks5h://[::1]:1080');

    const sAlias = parseProxyUrl('socks://127.0.0.1');
    expect(sAlias.protocol).toBe('socks5');
    expect(sAlias.port).toBe(1080);
  });

  it('rejects unsupported protocols and sanitizes credentials for logs', () => {
    expect(() => parseProxyUrl('https://127.0.0.1:8443')).toThrow(/不支持的代理协议/);
    expect(() => parseProxyUrl('not a url')).toThrow(/代理地址格式无效/);
    expect(sanitizeProxyUrl('http://user:supersecret@127.0.0.1:7890')).toBe('http://127.0.0.1:7890');
    expect(sanitizeProxyUrl('')).toBe('');
  });

  it('formats IPv6 authority host:port and encodes full / compressed / IPv4-mapped IPv6', () => {
    expect(formatAuthorityHostPort('149.154.167.50', 443)).toBe('149.154.167.50:443');
    expect(formatAuthorityHostPort('2001:b28:f23d:f001::a', 443)).toBe('[2001:b28:f23d:f001::a]:443');
    expect(formatAuthorityHostPort('[2001:db8::1]', 443)).toBe('[2001:db8::1]:443');

    const b1 = encodeIPv6('2001:b28:f23d:f001::a');
    expect(b1.length).toBe(16);
    expect(Buffer.from(b1).toString('hex')).toBe('20010b28f23df001000000000000000a');

    const b2 = encodeIPv6('::ffff:149.154.167.50');
    expect(Buffer.from(b2).toString('hex')).toBe('00000000000000000000ffff959aa732');
  });

  it('validates BotFather token format and derives satoriId', () => {
    const fakeTok = ['1234567890', 'FAKE_TEST_SECRET_VALUE_00001'].join(':');
    expect(parseTelegramBotToken(fakeTok)).toEqual({
      botId: '1234567890',
      satoriId: 'telegram:1234567890',
      token: fakeTok,
    });
    expect(parseTelegramBotToken('********')).toBeUndefined();
    expect(parseTelegramBotToken('not-a-token')).toBeUndefined();
    expect(parseTelegramBotToken('123:short')).toBeUndefined();
  });
});

describe('HTTP CONNECT proxy tunnel', () => {
  it('completes CONNECT with Basic auth, formats IPv6 Host, preserves sticky bytes, and clears handshake timeout', async () => {
    let capturedReq = '';
    const { port } = await startMockServer((sock) => {
      sock.once('data', (chunk) => {
        capturedReq = chunk.toString('utf8');
        // Send HTTP/1.1 200 OK + sticky first frame in the exact same TCP packet
        sock.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: mock\r\n\r\nHELLO-MTPROTO');
      });
    });

    const proxy = parseProxyUrl(`http://bob:p%40ss@127.0.0.1:${port}`);
    const socket = await connectSocketViaProxy(
      proxy,
      { ipAddress: '2001:b28:f23d:f001::a', port: 443 },
      { handshakeTimeoutMs: 3000 },
    );
    try {
      expect(capturedReq).toContain('CONNECT [2001:b28:f23d:f001::a]:443 HTTP/1.1\r\n');
      expect(capturedReq).toContain('Host: [2001:b28:f23d:f001::a]:443\r\n');
      const expectedAuth = Buffer.from('bob:p@ss', 'utf8').toString('base64');
      expect(capturedReq).toContain(`Proxy-Authorization: Basic ${expectedAuth}\r\n`);
      // Handshake timeout must be cleared (0 or undefined) so idle MTProto is never killed
      expect(socket.timeout ?? 0).toBe(0);
      // Handshake listeners must be detached
      expect(socket.listenerCount('data')).toBe(0);
      expect(socket.listenerCount('timeout')).toBe(0);

      // Verify sticky trailing bytes were unshifted cleanly onto the paused socket
      const payload = await new Promise<string>((resolve) => {
        socket.once('data', (buf) => resolve(buf.toString('utf8')));
        socket.resume();
      });
      expect(payload).toBe('HELLO-MTPROTO');
    } finally {
      socket.destroy();
    }
  });

  it('rejects 407 auth failure and >16KB runaway response headers', async () => {
    const m407 = await startMockServer((sock) => {
      sock.once('data', () => {
        sock.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      });
    });
    await expect(
      connectSocketViaProxy(
        parseProxyUrl(`http://127.0.0.1:${m407.port}`),
        { ipAddress: '149.154.167.50', port: 443 },
      ),
    ).rejects.toThrow(/407/);

    const mHuge = await startMockServer((sock) => {
      sock.once('data', () => {
        // Oversized header WITH terminating \r\n\r\n in the same chunk must still be rejected
        sock.write('HTTP/1.1 200 OK\r\nX-Pad: ' + 'A'.repeat(20_000) + '\r\n\r\n');
      });
    });
    await expect(
      connectSocketViaProxy(
        parseProxyUrl(`http://127.0.0.1:${mHuge.port}`),
        { ipAddress: '149.154.167.50', port: 443 },
      ),
    ).rejects.toThrow(/超过上限/);

    // Slow-loris trickle proxy must hit total handshake wall-clock deadline even if bytes keep arriving
    let trickleTimer: ReturnType<typeof setInterval> | undefined;
    const mSlow = await startMockServer((sock) => {
      sock.once('data', () => {
        sock.write('HTTP/1.1 200 OK\r\nX-Slow: ');
        trickleTimer = setInterval(() => {
          if (!sock.destroyed) sock.write('a');
        }, 200);
        sock.once('close', () => { if (trickleTimer) clearInterval(trickleTimer); });
      });
    });
    try {
      await expect(
        connectSocketViaProxy(
          parseProxyUrl(`http://127.0.0.1:${mSlow.port}`),
          { ipAddress: '149.154.167.50', port: 443 },
          { handshakeTimeoutMs: 1000 },
        ),
      ).rejects.toThrow(/握手超时/);
    } finally {
      if (trickleTimer) clearInterval(trickleTimer);
    }
  });

  it('aborts handshake cleanly when AbortSignal fires', async () => {
    const { port } = await startMockServer(() => {
      // Never respond (hang)
    });
    const ac = new AbortController();
    const p = connectSocketViaProxy(
      parseProxyUrl(`http://127.0.0.1:${port}`),
      { ipAddress: '149.154.167.50', port: 443 },
      { handshakeTimeoutMs: 5000, signal: ac.signal },
    );
    setTimeout(() => ac.abort(new Error('cancelled-by-caller')), 30);
    await expect(p).rejects.toThrow(/已中止|cancelled-by-caller|取消/);
  });
});

describe('SOCKS5 proxy tunnel', () => {
  it('completes RFC 1928 + RFC 1929 user/pass handshake for IPv6 target, handles domain BND.ADDR and sticky bytes', async () => {
    let sawTargetAtyp = -1;
    let sawAuthUser = '';
    let sawAuthPass = '';
    const { port } = await startMockServer((sock) => {
      let stage = 0;
      sock.on('data', (chunk) => {
        if (stage === 0) {
          expect(chunk[0]).toBe(0x05);
          stage = 1;
          sock.write(Buffer.from([0x05, 0x02])); // select USER/PASS
        } else if (stage === 1) {
          expect(chunk[0]).toBe(0x01);
          const ulen = chunk[1]!;
          sawAuthUser = chunk.subarray(2, 2 + ulen).toString('utf8');
          const plen = chunk[2 + ulen]!;
          sawAuthPass = chunk.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
          stage = 2;
          sock.write(Buffer.from([0x01, 0x00])); // auth ok
        } else if (stage === 2) {
          expect(chunk[0]).toBe(0x05);
          expect(chunk[1]).toBe(0x01);
          sawTargetAtyp = chunk[3]!;
          stage = 3;
          // Reply with domain-type BND.ADDR (atyp=0x03) + sticky MTProto bytes in one write
          const bndDom = Buffer.from('dc2.tg.local', 'ascii');
          const reply = Buffer.concat([
            Buffer.from([0x05, 0x00, 0x00, 0x03, bndDom.length]),
            bndDom,
            Buffer.from([0x01, 0xbb]), // port 443
            Buffer.from('STICKY-S5'),
          ]);
          sock.write(reply);
        }
      });
    });

    const proxy = parseProxyUrl(`socks5h://u1:s3cr3t@127.0.0.1:${port}`);
    const socket = await connectSocketViaProxy(
      proxy,
      { ipAddress: '2001:b28:f23d:f001::a', port: 443 },
      { handshakeTimeoutMs: 3000 },
    );
    try {
      expect(sawAuthUser).toBe('u1');
      expect(sawAuthPass).toBe('s3cr3t');
      expect(sawTargetAtyp).toBe(0x04); // IPv6 ATYP
      expect(socket.timeout ?? 0).toBe(0);
      const data = await new Promise<string>((resolve) => {
        socket.once('data', (buf) => resolve(buf.toString('utf8')));
        socket.resume();
      });
      expect(data).toBe('STICKY-S5');
    } finally {
      socket.destroy();
    }
  });

  it('rejects non-zero SOCKS5 reply code', async () => {
    const { port } = await startMockServer((sock) => {
      let stage = 0;
      sock.on('data', () => {
        if (stage === 0) {
          stage = 1;
          sock.write(Buffer.from([0x05, 0x00]));
        } else if (stage === 1) {
          stage = 2;
          // REP = 0x05 Connection refused
          sock.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        }
      });
    });
    await expect(
      connectSocketViaProxy(
        parseProxyUrl(`socks5://127.0.0.1:${port}`),
        { ipAddress: '149.154.167.50', port: 443 },
      ),
    ).rejects.toThrow(/connection refused/i);
  });

  it('createTelegramProxyTransport opens independent sockets and packetCodec instances for concurrent multi-DC connects', async () => {
    let connectCount = 0;
    const { port } = await startMockServer((sock) => {
      connectCount++;
      const id = connectCount;
      sock.once('data', () => {
        sock.write(`HTTP/1.1 200 OK\r\n\r\nDC-${id}`);
      });
    });

    class FakeTcpConnection {
      public noDelay = false;
      public keepAlive = false;
      constructor(public readonly socket: Socket) {}
      setNoDelay(enable?: boolean) {
        this.noDelay = enable !== false;
      }
      setKeepAlive(enable?: boolean) {
        this.keepAlive = enable !== false;
      }
      close() {
        this.socket.destroy();
      }
    }
    class FakePacketCodec {}

    const transport = createTelegramProxyTransport(`http://127.0.0.1:${port}`, {
      TcpConnection: FakeTcpConnection,
      IntermediatePacketCodec: FakePacketCodec,
    });

    const [c1, c2] = await Promise.all([
      transport.connect({ ipAddress: '149.154.167.50', port: 443 }) as Promise<FakeTcpConnection>,
      transport.connect({ ipAddress: '149.154.167.91', port: 443 }) as Promise<FakeTcpConnection>,
    ]);
    try {
      expect(c1.socket).not.toBe(c2.socket);
      expect(c1.noDelay).toBe(true);
      expect(c1.keepAlive).toBe(true);
      expect(transport.packetCodec()).not.toBe(transport.packetCodec());
      expect(connectCount).toBe(2);
    } finally {
      c1.close();
      c2.close();
    }
  });
});
