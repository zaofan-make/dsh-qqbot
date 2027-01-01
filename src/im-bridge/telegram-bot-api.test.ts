import { describe, expect, it, afterEach, vi } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import {
  BotApiCallbackStore,
  buildMultipartBody,
  createBotApiTelegramAdapterClass,
  splitFormattedEntities,
  TelegramBotApiClient,
  sanitizeTelegramSecretText,
  resolveTelegramHostMode,
  type BotApiEntity,
  type LoadedImCoreModule,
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

  it('passes (kind, src, meta) to ctx.resource and sends uploaded image via sendPhoto multipart (regression for Invalid URL: image)', async () => {
    let receivedMultipart = Buffer.alloc(0);
    const { port } = await startMockHttpApi((req, body, res) => {
      if ((req.url || '').endsWith('/sendPhoto')) {
        receivedMultipart = body;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { message_id: 108, date: 1700000100 } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    class FakeElementRegistry {
      handlers = new Map<string, (el: unknown, ctx: unknown) => unknown>();
      register(tag: string, fn: (el: unknown, ctx: unknown) => unknown) {
        this.handlers.set(tag, fn);
        return this;
      }
      fallback() { return this; }
    }
    class FakeAdapter {
      id: string;
      platform: string;
      selfId = '';
      status = 0;
      user: unknown;
      constructor(public ctx: unknown, public config: unknown, init: { id: string; platform: string }) {
        this.id = init.id;
        this.platform = init.platform;
      }
      defineInternalRoute() {}
      online() { this.status = 1; }
      offline() { this.status = 0; }
    }
    class FakePlatformError extends Error {
      constructor(public kind: string, msg: string) { super(msg); }
    }
    const fakeImCore = {
      Adapter: FakeAdapter,
      PlatformError: FakePlatformError,
      StreamLimitError: class extends Error {},
      Status: { OFFLINE: 0, ONLINE: 1, CONNECT: 2, DISCONNECT: 3, RECONNECT: 4 },
      ElementRegistry: FakeElementRegistry,
      defineMode: () => (spec: unknown) => spec,
      coreFallbacks: {},
      createEditDriver: () => ({}),
      createThreadChat: () => ({}),
      parentChatOf: (c: unknown) => c,
      isThreadChat: () => false,
      h: () => ({}),
      normalize: () => [],
      isPhrasingContainer: () => false,
    } as unknown as LoadedImCoreModule;

    const AdapterCtor = createBotApiTelegramAdapterClass(fakeImCore, {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    });
    const bot = new AdapterCtor({} as never, {
      token: ['1234567890', 'FAKE_TEST_SECRET_VALUE_00001'].join(':'),
      botId: '1234567890',
      apiBase: `http://127.0.0.1:${port}`,
    });

    const textMode = bot.modes.text as {
      elements: FakeElementRegistry;
      assemble: (nodes: unknown[]) => unknown[];
      serialize: (msg: { draft: unknown; resolved: Map<unknown, unknown> }) => unknown;
    };
    const imgHandler = textMode.elements.handlers.get('img')!;
    const resourceCalls: Array<[unknown, unknown, unknown]> = [];
    const dropped: unknown[] = [];
    const renderCtx = {
      resource: (kind: unknown, src: unknown, meta: unknown) => {
        resourceCalls.push([kind, src, meta]);
        return { kind, src, meta };
      },
      stableId: () => 'p0',
      ancestors: [],
      report: { dropped, moved: [] },
    };

    const dataSrc = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
    const nodes = imgHandler(
      { type: 'img', attrs: { src: dataSrc, name: 'sticker.jpg', mime: 'image/jpeg', width: 320 } },
      renderCtx,
    ) as Array<{ kind: string; mediaKind: string; ref: { kind: string; src: string; meta: Record<string, unknown> } }>;

    expect(resourceCalls).toEqual([
      ['image', dataSrc, { name: 'sticker.jpg', mime: 'image/jpeg', width: 320 }],
    ]);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]!.ref.src).toBe(dataSrc);

    // Missing src is dropped cleanly instead of passing empty/wrong args to ctx.resource
    expect(imgHandler({ type: 'img', attrs: { src: '   ' } }, renderCtx)).toEqual([]);
    expect(dropped).toHaveLength(1);

    // Empty-string fallback (src='' falls back to url, name='' falls back to title) & non-positive numeric attrs are omitted
    resourceCalls.length = 0;
    const fallbackNodes = imgHandler(
      {
        type: 'img',
        attrs: { src: '', url: 'https://example.com/a.jpg', name: '  ', title: 'fallback.jpg', mime: '', type: 'image/jpeg', width: '', height: null, duration: -5 },
      },
      renderCtx,
    ) as Array<{ ref: { kind: string; src: string; meta: unknown } }>;
    expect(fallbackNodes).toHaveLength(1);
    expect(resourceCalls).toEqual([
      ['image', 'https://example.com/a.jpg', { name: 'fallback.jpg', mime: 'image/jpeg' }],
    ]);

    // Full upload -> serialize -> sendPayload multipart flow
    const fetchSpy = vi.fn(async (src: string) => {
      expect(src).toBe(dataSrc);
      return { data: new Uint8Array(Buffer.from('JPEG-STICKER-BYTES')), name: 'sticker.jpg', mime: 'image/jpeg' };
    });
    const uploaded = await bot.upload(nodes[0]!.ref, 'account', { fetch: fetchSpy });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(uploaded.cacheable).toBe(false);

    const drafts = textMode.assemble(nodes);
    const resolved = new Map<unknown, unknown>([[nodes[0]!.ref, uploaded]]);
    const payload = textMode.serialize({ draft: drafts[0]!, resolved });
    const sent = await bot.sendPayload(
      payload,
      { chat: { id: '8142351508', type: 'private' } },
      { index: 0, options: {} },
    );
    expect(sent.id).toBe('108');
    const mpStr = receivedMultipart.toString('utf8');
    expect(mpStr).toContain('name="photo"; filename="sticker.jpg"');
    expect(mpStr).toContain('JPEG-STICKER-BYTES');
  });

  it('connect() returns within connectWaitMs when cold-start getMe is slow and auto-recovers to ONLINE in background', async () => {
    let getMeCount = 0;
    let releaseGetMe!: () => void;
    const getMeGate = new Promise<void>((resolve) => { releaseGetMe = resolve; });
    const { port } = await startMockHttpApi((req, _body, res) => {
      if ((req.url || '').endsWith('/getMe')) {
        getMeCount += 1;
        void getMeGate.then(() => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: { id: 1234567890, is_bot: true, username: 'cold_start_bot' } }));
        });
        return;
      }
      if ((req.url || '').endsWith('/getWebhookInfo')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { url: '' } }));
        return;
      }
      if ((req.url || '').endsWith('/getUpdates')) {
        const t = setTimeout(() => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: [] }));
        }, 500);
        res.once('close', () => clearTimeout(t));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    class FakeElementRegistry {
      register() { return this; }
      fallback() { return this; }
    }
    class FakeAdapter {
      id: string;
      platform: string;
      selfId = '';
      status = 2; // Status.CONNECT
      user: unknown;
      constructor(public ctx: unknown, public config: unknown, init: { id: string; platform: string }) {
        this.id = init.id;
        this.platform = init.platform;
      }
      defineInternalRoute() {}
      online() { this.status = 1; }
      offline() { this.status = 0; }
    }
    const fakeImCore = {
      Adapter: FakeAdapter,
      PlatformError: class extends Error {},
      StreamLimitError: class extends Error {},
      Status: { OFFLINE: 0, ONLINE: 1, CONNECT: 2, DISCONNECT: 3, RECONNECT: 4 },
      ElementRegistry: FakeElementRegistry,
      defineMode: () => (spec: unknown) => spec,
      coreFallbacks: {},
      createEditDriver: () => ({}),
      createThreadChat: () => ({}),
      parentChatOf: (c: unknown) => c,
      isThreadChat: () => false,
      h: () => ({}),
      normalize: () => [],
      isPhrasingContainer: () => false,
    } as unknown as LoadedImCoreModule;

    const AdapterCtor = createBotApiTelegramAdapterClass(fakeImCore, {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    });
    const bot = new AdapterCtor({} as never, {
      token: ['1234567890', 'FAKE_TEST_SECRET_VALUE_00001'].join(':'),
      botId: '1234567890',
      apiBase: `http://127.0.0.1:${port}`,
      connectWaitMs: 30,
    });

    try {
      await bot.connect();
      // Deterministic gate: connect() returned BEFORE getMe resolved (still CONNECT, not ONLINE)
      expect(bot.status).toBe(2);
      releaseGetMe();

      // Background pollLoop finishes getMe and transitions bot to ONLINE automatically
      await vi.waitFor(() => {
        expect(bot.status).toBe(1);
        expect(bot.username).toBe('cold_start_bot');
      }, { timeout: 2000 });
      expect(getMeCount).toBe(1);
    } finally {
      releaseGetMe();
      await bot.disconnect();
      expect(bot.status).toBe(0);
    }
  });

  it('does not flap back to ONLINE on 409 conflicts, handles 401 fast-offline, and serializes repeated connect()', async () => {
    let mode: '409' | '401' | 'ok' = '409';
    let getMeCount = 0;
    let getUpdatesCount = 0;
    let okUpdatesResponses = 0;
    const { port } = await startMockHttpApi((req, _body, res) => {
      if ((req.url || '').endsWith('/getMe')) {
        getMeCount += 1;
        if (mode === '401') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { id: 1234567890, is_bot: true, username: 'stable_bot' } }));
        return;
      }
      if ((req.url || '').endsWith('/getWebhookInfo')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { url: '' } }));
        return;
      }
      if ((req.url || '').endsWith('/getUpdates')) {
        getUpdatesCount += 1;
        if (mode === '409') {
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates' }));
          return;
        }
        const t = setTimeout(() => {
          if (res.writableEnded || res.destroyed) return;
          okUpdatesResponses += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: [] }));
        }, 60);
        res.once('close', () => clearTimeout(t));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    class FakeElementRegistry {
      register() { return this; }
      fallback() { return this; }
    }
    const statusHistory: number[] = [];
    class FakeAdapter {
      id: string;
      platform: string;
      selfId = '';
      _status = 2;
      user: unknown;
      constructor(public ctx: unknown, public config: unknown, init: { id: string; platform: string }) {
        this.id = init.id;
        this.platform = init.platform;
      }
      get status() { return this._status; }
      set status(v: number) {
        if (v !== this._status) {
          this._status = v;
          statusHistory.push(v);
        }
      }
      defineInternalRoute() {}
      online() { this.status = 1; }
      offline() { this.status = 0; }
    }
    const fakeImCore = {
      Adapter: FakeAdapter,
      PlatformError: class extends Error {},
      StreamLimitError: class extends Error {},
      Status: { OFFLINE: 0, ONLINE: 1, CONNECT: 2, DISCONNECT: 3, RECONNECT: 4 },
      ElementRegistry: FakeElementRegistry,
      defineMode: () => (spec: unknown) => spec,
      coreFallbacks: {},
      createEditDriver: () => ({}),
      createThreadChat: () => ({}),
      parentChatOf: (c: unknown) => c,
      isThreadChat: () => false,
      h: () => ({}),
      normalize: () => [],
      isPhrasingContainer: () => false,
    } as unknown as LoadedImCoreModule;

    const AdapterCtor = createBotApiTelegramAdapterClass(fakeImCore, {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    });
    const bot = new AdapterCtor({} as never, {
      token: ['1234567890', 'FAKE_TEST_SECRET_VALUE_00001'].join(':'),
      botId: '1234567890',
      apiBase: `http://127.0.0.1:${port}`,
      connectWaitMs: 1000,
    });

    try {
      // 1. Online via getMe -> 409 switches to RECONNECT and stays [1, 4] across the retry cycle (getUpdatesCount >= 2)
      await bot.connect();
      await vi.waitFor(() => expect(getUpdatesCount).toBeGreaterThanOrEqual(2), { timeout: 8000 });
      expect(bot.status).toBe(4);
      expect(statusHistory).toEqual([1, 4]);

      // 2. Repeated connect() with 401 token invalidates immediately to OFFLINE without stale ONLINE stomp
      mode = '401';
      await bot.connect();
      expect(bot.status).toBe(0);

      // 3. Reconnect with valid mode recovers cleanly via fresh getMe and completes at least one getUpdates poll
      mode = 'ok';
      const beforeMe = getMeCount;
      await bot.connect();
      expect(bot.status).toBe(1);
      expect(getMeCount).toBeGreaterThan(beforeMe);
      await vi.waitFor(() => expect(okUpdatesResponses).toBeGreaterThanOrEqual(1), { timeout: 2000 });
    } finally {
      await bot.disconnect();
      expect(bot.status).toBe(0);
    }
  }, 15_000);
});
