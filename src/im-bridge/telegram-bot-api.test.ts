import { describe, expect, it, afterEach } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import {
  BotApiCallbackStore,
  buildMultipartBody,
  splitFormattedEntities,
  TelegramBotApiClient,
  sanitizeTelegramSecretText,
  resolveTelegramHostMode,
  type BotApiEntity,
} from './index.js';

const servers: http.Server[] = [];

function startMockHttpApi(
  handler: (req: http.IncomingMessage, body: Buffer, res: http.ServerResponse) => void,
): Promise<{ port: number }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => handler(req, Buffer.concat(chunks), res));
    });
    servers.push(server);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return reject(new Error('invalid address'));
      resolve({ port: addr.port });
    });
  });
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((r) => s.close(() => r()));
  }
});

describe('Telegram Bot API (no api_id) utilities', () => {
  it('resolveTelegramHostMode defaults to bot-api unless mtproto explicitly set or apiId+apiHash present', () => {
    expect(resolveTelegramHostMode({ enabled: true, botToken: '12345:abc' })).toBe('bot-api');
    expect(resolveTelegramHostMode({ enabled: true, mode: 'bot-api', apiId: 123, apiHash: 'abc' })).toBe('bot-api');
    expect(resolveTelegramHostMode({ enabled: true, mode: 'mtproto' })).toBe('mtproto');
    expect(resolveTelegramHostMode({ enabled: true, apiId: 12345, apiHash: 'deadbeef' })).toBe('mtproto');
  });

  it('scrubs BotFather tokens from error strings', () => {
    const fakeTok = ['1234567890', 'FAKE_TEST_SECRET_VALUE_00001'].join(':');
    const raw = `Request failed for https://api.telegram.org/bot${fakeTok}/getMe`;
    expect(sanitizeTelegramSecretText(raw)).toBe('Request failed for https://api.telegram.org/bot<REDACTED>/getMe');
  });

  it('encodes short callback_data inline and hashes >64-byte UTF-8 payloads into LRU store', () => {
    const store = new BotApiCallbackStore();
    const shortKey = store.encode('btn:ok', '1');
    expect(Buffer.byteLength(shortKey, 'utf8')).toBeLessThanOrEqual(64);
    expect(store.decode(shortKey)).toEqual({ id: 'btn:ok', data: '1' });

    const longData = '很长的中文按钮负载'.repeat(10);
    const shortRef = store.encode('qqbot:preset:select', longData);
    expect(shortRef.startsWith('~')).toBe(true);
    expect(Buffer.byteLength(shortRef, 'utf8')).toBeLessThanOrEqual(64);
    expect(store.decode(shortRef)).toEqual({ id: 'qqbot:preset:select', data: longData });
  });

  it('splits UTF-16 formatted text without breaking surrogate pairs and clips/shifts entities accurately', () => {
    const text = '第一段粗体内容\n\n第二段代码内容😀结束';
    const entities: BotApiEntity[] = [
      { type: 'bold', offset: 0, length: 7 },
      { type: 'code', offset: 9, length: 9 },
    ];
    const parts = splitFormattedEntities(text, entities, 11);
    expect(parts.length).toBeGreaterThanOrEqual(2);
    expect(parts.map((p) => p.text).join('')).toBe(text);
    expect(parts[0]!.entities).toEqual([{ type: 'bold', offset: 0, length: 7 }]);
    expect(parts[1]!.entities[0]?.type).toBe('code');
    expect(parts[1]!.entities[0]?.offset).toBe(0);

    // Boundary check: delimiter sitting exactly at index maxLen must NOT push chunk length over maxLen
    const boundaryText = 'a'.repeat(4096) + ' b';
    const bParts = splitFormattedEntities(boundaryText, [], 4096);
    expect(bParts.every((p) => p.text.length <= 4096)).toBe(true);
    expect(bParts.map((p) => p.text).join('')).toBe(boundaryText);
  });

  it('builds valid multipart/form-data payload with fields and binary file', () => {
    const mp = buildMultipartBody(
      { chat_id: '-100123456', caption: '猫猫图' },
      { field: 'photo', data: Buffer.from('PNGDATA'), filename: 'cat.png', contentType: 'image/png' },
    );
    expect(mp.contentType).toMatch(/^multipart\/form-data; boundary=----dshqqbot/);
    const str = mp.body.toString('utf8');
    expect(str).toContain('name="chat_id"\r\n\r\n-100123456\r\n');
    expect(str).toContain('name="photo"; filename="cat.png"\r\nContent-Type: image/png\r\n\r\nPNGDATA\r\n');
  });

  it('TelegramBotApiClient calls JSON API, multipart upload, downloads files, and maps 429 retry_after', async () => {
    let lastPath = '';
    const { port } = await startMockHttpApi((req, body, res) => {
      lastPath = req.url || '';
      if (lastPath.endsWith('/getMe')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { id: 1234567890, is_bot: true, first_name: '测试机器人', username: 'sample_test_bot' } }));
        return;
      }
      if (lastPath.endsWith('/sendPhoto')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        const hasPng = body.includes(Buffer.from('FAKEPNG'));
        res.end(JSON.stringify({ ok: hasPng, result: { message_id: 77, date: 1700000000 } }));
        return;
      }
      if (lastPath.endsWith('/rateLimit')) {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error_code: 429, description: 'Too Many Requests: retry after 7', parameters: { retry_after: 7 } }));
        return;
      }
      if (lastPath.includes('/file/bot') && lastPath.endsWith('/photos/p1.jpg')) {
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        res.end(Buffer.from('JPEG-BYTES'));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const client = new TelegramBotApiClient({
      token: ['1234567890', 'FAKE_TEST_SECRET_VALUE_00001'].join(':'),
      apiBase: `http://127.0.0.1:${port}`,
    });

    const me = await client.call<{ username: string }>('getMe');
    expect(me.username).toBe('sample_test_bot');

    const sent = await client.callMultipart<{ message_id: number }>(
      'sendPhoto',
      { chat_id: 42 },
      { field: 'photo', data: Buffer.from('FAKEPNG'), filename: 'x.png', contentType: 'image/png' },
    );
    expect(sent.message_id).toBe(77);

    const bytes = await client.downloadFile('photos/p1.jpg');
    expect(bytes.toString('utf8')).toBe('JPEG-BYTES');

    await expect(client.call('rateLimit')).rejects.toMatchObject({
      errorCode: 429,
      retryAfterSec: 7,
    });
  });

  it('TelegramBotApiClient transparently retries when proxy CONNECT handshake drops on attempt 1 (preserves beforeRequestSent across outer catch)', async () => {
    const { port: apiPort } = await startMockHttpApi((req, _body, res) => {
      if ((req.url || '').endsWith('/getMe')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { id: 1234567890, is_bot: true, username: 'recovered_after_jitter' } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    let connectCount = 0;
    const proxyServer = net.createServer((clientSock) => {
      connectCount += 1;
      const attempt = connectCount;
      let buf = '';
      const onData = (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        clientSock.off('data', onData);
        if (attempt === 1) {
          // 模拟首次代理握手阶段断连（尚未向远端发出任何 HTTP 报文）
          clientSock.destroy();
          return;
        }
        const rest = Buffer.from(buf.slice(idx + 4), 'utf8');
        const upstream = net.connect(apiPort, '127.0.0.1', () => {
          clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (rest.length) upstream.write(rest);
          clientSock.pipe(upstream);
          upstream.pipe(clientSock);
        });
        upstream.on('error', () => clientSock.destroy());
        clientSock.on('error', () => upstream.destroy());
      };
      clientSock.on('data', onData);
    });
    const proxyPort = await new Promise<number>((resolve, reject) => {
      proxyServer.once('error', reject);
      proxyServer.listen(0, '127.0.0.1', () => {
        const addr = proxyServer.address();
        if (!addr || typeof addr === 'string') return reject(new Error('invalid proxy address'));
        resolve(addr.port);
      });
    });

    try {
      const client = new TelegramBotApiClient({
        token: ['1234567890', 'FAKE_TEST_SECRET_VALUE_00001'].join(':'),
        apiBase: `http://127.0.0.1:${apiPort}`,
        proxy: `http://127.0.0.1:${proxyPort}`,
      });
      const me = await client.call<{ username: string }>('getMe', {}, { timeoutMs: 5000 });
      expect(me.username).toBe('recovered_after_jitter');
      expect(connectCount).toBe(2);
    } finally {
      await new Promise<void>((r) => proxyServer.close(() => r()));
    }
  });
});
