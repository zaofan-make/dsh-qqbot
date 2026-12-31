import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { buildInterjectText } from '../gateway/debounce.js';
import { makeExtCaps } from './ext-capabilities.js';
import {
  buildGatewayEventScope,
  clearGatewayEventListeners,
  dispatchGatewayEvent,
  setActiveGatewayOwner,
} from './ext-gateway-events.js';
import { runEarlyInboundExtensions, runInboundExtensions, type InboundExtension } from './ext-inbound.js';
import { setupMiddlewares } from '../gateway/middleware-setup.js';
import type { ImQQBotConfig } from '../config.js';
import type { Logger } from '../types.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const silentLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('buildInterjectText @bot 清洗（不再截成 @前6位）', () => {
  const BOT_ID = '253100AABBCCDD112233445566778899';
  const OTHER_ID = '998877FFEEDDCCBBAA00112233445566';

  it('带 mentions.is_you 时把 @机器人 清洗为 @bot，而不是 @253100', () => {
    const out = buildInterjectText(
      [{
        msg: {
          kind: 'group',
          groupOpenid: 'G_SYNTH_1',
          senderId: 'U_SYNTH_1',
          senderName: '明眸',
          content: `<@${BOT_ID}> 八分钱是什么梗`,
          mentions: [{ id: BOT_ID, is_you: true }],
        },
        ts: 1700000000000,
        wasMentioned: true,
      }],
      '(插话)',
      undefined,
      '',
    );
    expect(out).toContain('[明眸] @bot 八分钱是什么梗 (@you)');
    expect(out).not.toContain('@253100');
  });

  it('无 mentions 元数据且仅 1 个 @ 标记时，按 wasMentioned 兜底清洗为 @bot', () => {
    const out = buildInterjectText(
      [{
        msg: {
          kind: 'group',
          groupOpenid: 'G_SYNTH_1',
          senderId: 'U_SYNTH_2',
          senderName: '板栗',
          content: `<@49C7A100112233445566778899AABBCC> 怎么评价`,
        },
        ts: 1700000000001,
        wasMentioned: true,
      }],
      '(插话)',
      undefined,
      '',
    );
    expect(out).toContain('[板栗] @bot 怎么评价 (@you)');
    expect(out).not.toContain('@49C7A1');
  });

  it('同时 @机器人 和 @群友 时，分别清洗为 @bot 和 @群友昵称', () => {
    const out = buildInterjectText(
      [{
        msg: {
          kind: 'group',
          groupOpenid: 'G_SYNTH_1',
          senderId: 'U_SYNTH_3',
          senderName: '小明',
          content: `<@${BOT_ID}> <@${OTHER_ID}> 一起看`,
          mentions: [
            { id: BOT_ID, is_you: true },
            { id: OTHER_ID, is_you: false },
          ],
        },
        ts: 1700000000002,
        wasMentioned: true,
      }],
      '(插话)',
      undefined,
      '',
      undefined,
      (id) => (id === OTHER_ID ? '小红' : undefined),
    );
    expect(out).toContain('[小明] @bot @小红 一起看 (@you)');
    expect(out).not.toContain('@253100');
  });

  it('CR#10: mentions 明确标记 is_you:false 且扩展强置 wasMentioned 时，不把群友误替换成 @bot', () => {
    const out = buildInterjectText(
      [{
        msg: {
          kind: 'group',
          groupOpenid: 'G_SYNTH_1',
          senderId: 'U_SYNTH_4',
          senderName: '小华',
          content: `<@${OTHER_ID}> hello`,
          mentions: [{ id: OTHER_ID, is_you: false }],
        },
        ts: 1700000000003,
        wasMentioned: true, // 例如晚挂点 decide({ mention: 'force' })
      }],
      '(插话)',
      undefined,
      '',
      undefined,
      (id) => (id === OTHER_ID ? '小红' : undefined),
    );
    expect(out).toContain('[小华] @小红 hello (@you)');
    expect(out).not.toContain('@bot');
  });
});

describe('入站扩展异步回调 selfName / caps / store / kv / reply 归属隔离', () => {
  it('下游扩展保存 ctx 后异步调用 caps.file / store / kv / reply 仍归属自己，不串台到上游扩展', async () => {
    const dataRoot = makeTempDir('qqbot-ext-bound-');
    const sendMedia = vi.fn(async () => ({ id: 'm-file-1' }));
    const sendMarkdown = vi.fn(async () => ({ id: 'm-md-1' }));
    let savedCtx: Record<string, unknown> | undefined;

    const extA: InboundExtension = {
      file: '01-bili.mjs',
      name: 'bili-card-url',
      path: join(dataRoot, '.qqbot-extensions', 'inbound', '01-bili.mjs'),
      middleware: async (_c, next) => { await next(); },
      onInbound: async (c, next) => {
        (c.state as Record<string, unknown>).seenByA = true;
        await next();
      },
    };
    const extB: InboundExtension = {
      file: '02-nai.mjs',
      name: 'nai-image',
      path: join(dataRoot, '.qqbot-extensions', 'inbound', '02-nai.mjs'),
      middleware: async (_c, next) => { await next(); },
      onInbound: async (c) => {
        (c.state as Record<string, unknown>).seenByB = true;
        savedCtx = c as unknown as Record<string, unknown>;
        // 不调 next()，命中即接管
      },
    };

    const rawCtx = {
      message: {
        kind: 'group',
        groupOpenid: 'G_SYNTH_ASYNC',
        senderId: 'U_SYNTH_USER',
        senderName: '测试群友',
        content: '/生图 测试',
      },
      replyTarget: { scope: 'group', targetId: 'G_SYNTH_ASYNC', msgId: 'MSG_1' },
      state: {} as Record<string, unknown>,
    } as unknown as MiddlewareContext;

    await runEarlyInboundExtensions(
      [extA, extB],
      rawCtx,
      async () => {},
      silentLogger,
      {
        dataRoot,
        owners: [],
        sender: { sendMedia, sendMarkdown },
        replyTarget: rawCtx.replyTarget,
      },
    );

    expect(rawCtx.state).toMatchObject({ seenByA: true, seenByB: true });
    expect(savedCtx).toBeDefined();

    // 此时洋葱链已退出 extA，s.current 已切回 bili-card-url；异步回调仍必须归属 nai-image
    expect(savedCtx!.selfName).toBe('nai-image');
    const caps = savedCtx!.caps as {
      selfName: string;
      file: (src: { localPath: string; fileName?: string }) => Promise<boolean>;
      store: { save: (v: unknown) => boolean; load: () => unknown; path: string };
    };
    expect(caps.selfName).toBe('nai-image');
    expect(caps.store.path).toContain('nai-image.json');
    expect(caps.store.save({ seed: 42 })).toBe(true);
    expect(caps.store.load()).toEqual({ seed: 42 });

    const kv = savedCtx!.kv as { set: (k: string, v: unknown) => boolean; get: (k: string) => unknown };
    expect(kv.set('lastJob', 'ok')).toBe(true);
    expect(kv.get('lastJob')).toBe('ok');

    const fileOk = await caps.file({ localPath: '/tmp/out.zip', fileName: '作品_01.zip' });
    expect(fileOk).toBe(true);
    expect(sendMedia).toHaveBeenCalledWith(
      rawCtx.replyTarget,
      'file',
      { localPath: '/tmp/out.zip', fileName: '作品_01.zip' },
    );

    // 模拟一次失败投递：确认 ext-deliver.log 署名也是 nai-image，不再误署为上游的 bili-card-url
    sendMedia.mockRejectedValueOnce(new Error('mock upload error'));
    expect(await caps.file({ localPath: '/tmp/fail.zip' })).toBe(false);
    const deliverLog = readFileSync(join(dataRoot, '.qqbot', 'ext-deliver.log'), 'utf8');
    expect(deliverLog).toContain('nai-image file ok=false');
    expect(deliverLog).not.toContain('bili-card-url file');

    const replyFn = savedCtx!.reply as (text: string) => Promise<boolean>;
    expect(await replyFn('完成')).toBe(true);

    // CR#7: caps.inbound.kv 与 caps.inbound.reply 异步归属同样固定在 nai-image
    const inbCaps = (savedCtx!.caps as {
      inbound: {
        kv: { set: (k: string, v: unknown) => boolean; get: (k: string) => unknown };
        reply: (t: string) => Promise<boolean>;
      };
    }).inbound;
    expect(inbCaps.kv.set('nsKey', 'nsVal')).toBe(true);
    expect(inbCaps.kv.get('nsKey')).toBe('nsVal');
    expect(await inbCaps.reply('命名空间回复')).toBe(true);

    const auditLog = readFileSync(join(dataRoot, '.qqbot-extensions', 'inbound', '.state', 'audit.jsonl'), 'utf8');
    expect(auditLog).toContain('"name":"nai-image"');
    expect(auditLog).not.toContain('"name":"bili-card-url"');
    // 确认 bili-card-url 的 kv 状态文件没有被误写
    expect(() => readFileSync(join(dataRoot, '.qqbot-extensions', 'inbound', '.state', '01-bili.mjs.json'), 'utf8')).toThrow();
  });

  it('CR#8 & CR#2: 同一扩展在早/晚挂点共享 boundCaps 状态，且官方 IM 私聊 ctx.peer.peerId 优先取会话 peerId', async () => {
    const dataRoot = makeTempDir('qqbot-ext-reuse-');
    const bindCardAlias = vi.fn(() => true);
    const sendMarkdownWithKeyboard = vi.fn(async () => ({ cardHandle: 'handle-1', messageId: 'msg-1' }));
    let seenPeer: { scope: string; peerId: string } | undefined;

    const ext: InboundExtension = {
      file: '01-card.mjs',
      name: 'card-ext',
      path: join(dataRoot, '.qqbot-extensions', 'inbound', '01-card.mjs'),
      onInbound: async (c, next) => {
        const caps = (c as unknown as {
          caps: {
            peer: { scope: string; peerId: string };
            registerInteractionCard: (i: { cardId: string; buttonIds: string[] }) => boolean;
          };
        }).caps;
        seenPeer = caps.peer;
        caps.registerInteractionCard({ cardId: 'card-abc', buttonIds: ['ok'] });
        await next();
      },
      middleware: async (c, next) => {
        const caps = (c as unknown as {
          caps: { markdownCard: (s: string, kb?: unknown) => Promise<boolean> };
        }).caps;
        await caps.markdownCard('hello card', { content: { rows: [] } });
        await next();
      },
    };

    const rawCtx = {
      message: {
        kind: 'c2c',
        peerId: 'oc_chat_dm_1',
        senderId: 'ou_sender_1',
        content: 'dm test',
      },
      replyTarget: { scope: 'c2c', targetId: 'oc_chat_dm_1' },
      state: {},
    } as unknown as MiddlewareContext;

    const envOpts = {
      dataRoot,
      owners: [],
      sender: { sendMarkdownWithKeyboard, bindCardAlias },
      replyTarget: rawCtx.replyTarget,
    };

    await runEarlyInboundExtensions([ext], rawCtx, async () => {}, silentLogger, envOpts);
    await runInboundExtensions([ext], rawCtx, async () => {}, silentLogger, envOpts);

    expect(seenPeer).toEqual({ scope: 'c2c', peerId: 'oc_chat_dm_1' });
    expect(bindCardAlias).toHaveBeenCalledWith('card-abc', 'handle-1', rawCtx.replyTarget);
  });

  it('CR#9: 网关热重建后，旧扩展上下文惰性首次读取 ctx.caps 仍沿用旧代次，无法向新网关订阅事件', async () => {
    const dataRoot = makeTempDir('qqbot-ext-gw-gen-');
    const settingsNs = 'im-qqbot-gw-test';
    const appId = '1000000099';
    const gwScope = buildGatewayEventScope({ settingsNs, appId, dataRoot });
    const owner1 = Symbol('gw-owner-1');
    const owner2 = Symbol('gw-owner-2');
    setActiveGatewayOwner(gwScope, owner1);
    let savedCtx: Record<string, unknown> | undefined;

    const ext: InboundExtension = {
      file: '01-lazy.mjs',
      name: 'lazy-ext',
      path: join(dataRoot, '.qqbot-extensions', 'inbound', '01-lazy.mjs'),
      middleware: async (_c, next) => { await next(); },
      onInbound: async (c, next) => {
        // 故意不提前访问 c.caps，留待网关重建后首次惰性读取
        savedCtx = c as unknown as Record<string, unknown>;
        await next();
      },
    };

    const rawCtx = {
      message: { kind: 'group', groupOpenid: 'G_GW_1', senderId: 'U_GW_1', content: 'hi' },
      state: {},
    } as unknown as MiddlewareContext;

    try {
      await runEarlyInboundExtensions([ext], rawCtx, async () => {}, silentLogger, {
        dataRoot,
        owners: [],
        appId,
        settingsNs,
      });

      // 模拟网关热重建：卸载旧 owner1，切换到新 owner2
      clearGatewayEventListeners(gwScope, owner1);
      setActiveGatewayOwner(gwScope, owner2);
      try {
        const received: unknown[] = [];
        const caps = savedCtx!.caps as {
          onGatewayEvent: (t: string, h: (ev: string, d: unknown) => void) => () => void;
        };
        caps.onGatewayEvent('TEST_EVENT', (_t, d) => received.push(d));
        dispatchGatewayEvent(gwScope, 'TEST_EVENT', { ping: 1 });
        expect(received).toHaveLength(0);
      } finally {
        clearGatewayEventListeners(gwScope, owner2);
      }
    } finally {
      clearGatewayEventListeners(gwScope, owner1);
    }
  });

  it('晚挂点 onDecide 同样为每个扩展隔离异步 selfName 与 store', async () => {
    const dataRoot = makeTempDir('qqbot-ext-decide-');
    let savedB: Record<string, unknown> | undefined;

    const extA: InboundExtension = {
      file: '01-first.mjs',
      name: 'first-ext',
      path: join(dataRoot, '.qqbot-extensions', 'inbound', '01-first.mjs'),
      middleware: async (_c, next) => { await next(); },
    };
    const extB: InboundExtension = {
      file: '02-second.mjs',
      name: 'second-ext',
      path: join(dataRoot, '.qqbot-extensions', 'inbound', '02-second.mjs'),
      middleware: async (c, next) => {
        savedB = c as unknown as Record<string, unknown>;
        await next();
      },
    };
    const rawCtx = {
      message: { kind: 'group', groupOpenid: 'G_2', senderId: 'U_2', content: 'hi' },
      state: {},
    } as unknown as MiddlewareContext;

    await runInboundExtensions([extA, extB], rawCtx, async () => {}, silentLogger, { dataRoot, owners: [] });
    expect(savedB!.selfName).toBe('second-ext');
    expect((savedB!.caps as { selfName: string }).selfName).toBe('second-ext');
  });
});

describe('caps.importFresh 与 caps.file({ fileName })', () => {
  it('importFresh 按 mtime+size 动态刷新 ESM 与 CJS 子模块，并拒绝非法协议/扩展名', async () => {
    const dataRoot = makeTempDir('qqbot-import-fresh-');
    const inbDir = join(dataRoot, '.qqbot-extensions', 'inbound');
    const libDir = join(dataRoot, '.qqbot-extensions', 'tools', 'lib');
    mkdirSync(inbDir, { recursive: true });
    mkdirSync(libDir, { recursive: true });

    const entryFile = join(inbDir, 'demo.mjs');
    const esmLib = join(libDir, 'worker_helper.mjs');
    const cjsLib = join(libDir, 'worker_helper.cjs');
    const txtFile = join(libDir, 'readme.txt');

    writeFileSync(entryFile, '// entry\n', 'utf8');
    writeFileSync(esmLib, 'export const ver = 1;\n', 'utf8');
    writeFileSync(cjsLib, 'module.exports = { ver: 10 };\n', 'utf8');
    writeFileSync(txtFile, 'not js\n', 'utf8');

    const caps = makeExtCaps({
      dataRoot,
      logger: silentLogger,
      selfName: 'demo',
      extFilePath: entryFile,
    });

    const m1 = await caps.importFresh<{ ver: number }>('../tools/lib/worker_helper.mjs');
    expect(m1.ver).toBe(1);

    // 改写内容并推进 mtime，验证绕过 Node ESM 缓存拿到新版
    writeFileSync(esmLib, 'export const ver = 2; // updated\n', 'utf8');
    const future = new Date(Date.now() + 5000);
    utimesSync(esmLib, future, future);

    const m2 = await caps.importFresh<{ ver: number }>('../tools/lib/worker_helper.mjs');
    expect(m2.ver).toBe(2);

    // CJS 子模块清 require.cache 热刷新
    const c1 = await caps.importFresh<{ ver: number }>('../tools/lib/worker_helper.cjs');
    expect(c1.ver).toBe(10);
    writeFileSync(cjsLib, 'module.exports = { ver: 20 };\n', 'utf8');
    const c2 = await caps.importFresh<{ ver: number }>('../tools/lib/worker_helper.cjs');
    expect(c2.ver).toBe(20);

    // 安全边界校验 + CR#3 失败留痕到 ext-deliver.log
    await expect(caps.importFresh('https://example.com/a.mjs')).rejects.toThrow(/仅支持本地文件路径/);
    await expect(caps.importFresh('../tools/lib/readme.txt')).rejects.toThrow(/仅支持 \.mjs \/ \.js \/ \.cjs/);

    // CR#5: .cjs 初始化抛错只执行一次，不二次触发副作用
    const g = globalThis as Record<string, unknown>;
    g.__cjsFailCount = 0;
    const failCjs = join(libDir, 'fail_once.cjs');
    writeFileSync(failCjs, 'globalThis.__cjsFailCount = (globalThis.__cjsFailCount || 0) + 1; throw new Error("boom-cjs");\n', 'utf8');
    await expect(caps.importFresh('../tools/lib/fail_once.cjs')).rejects.toThrow('boom-cjs');
    expect(g.__cjsFailCount).toBe(1);
    delete g.__cjsFailCount;

    // CR#6: CommonJS 目录下的 .js 同样清除 require.cache 并拿到更新后的导出
    const cjsPkgDir = join(libDir, 'cjs-pkg');
    mkdirSync(cjsPkgDir, { recursive: true });
    writeFileSync(join(cjsPkgDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
    const cjsJs = join(cjsPkgDir, 'mod.js');
    writeFileSync(cjsJs, 'module.exports = { ver: 100 };\n', 'utf8');
    const j1 = await caps.importFresh<{ default?: { ver: number }; ver?: number }>('../tools/lib/cjs-pkg/mod.js');
    expect(j1.ver ?? j1.default?.ver).toBe(100);
    writeFileSync(cjsJs, 'module.exports = { ver: 200 };\n', 'utf8');
    utimesSync(cjsJs, new Date(Date.now() + 8000), new Date(Date.now() + 8000));
    const j2 = await caps.importFresh<{ default?: { ver: number }; ver?: number }>('../tools/lib/cjs-pkg/mod.js');
    expect(j2.ver ?? j2.default?.ver).toBe(200);

    // 原生 Node 子进程实测 CommonJS .js 缓存刷新（避免被 Vitest 转译层掩盖）
    const distCapsPath = fileURLToPath(new URL('../../dist/features/ext-capabilities.js', import.meta.url));
    if (existsSync(distCapsPath)) {
      const probeJs = join(cjsPkgDir, 'native_probe.js');
      writeFileSync(probeJs, 'module.exports = { ver: 100 };\n', 'utf8');
      const script = [
        `import { writeFileSync, utimesSync } from 'node:fs';`,
        `import { makeExtCaps } from ${JSON.stringify(pathToFileURL(distCapsPath).href)};`,
        `const caps = makeExtCaps({ dataRoot: ${JSON.stringify(dataRoot)}, extFilePath: ${JSON.stringify(entryFile)} });`,
        `const a = await caps.importFresh('../tools/lib/cjs-pkg/native_probe.js');`,
        `writeFileSync(${JSON.stringify(probeJs)}, 'module.exports = { ver: 200 };\\n', 'utf8');`,
        `const t = new Date(Date.now() + 10000); utimesSync(${JSON.stringify(probeJs)}, t, t);`,
        `const b = await caps.importFresh('../tools/lib/cjs-pkg/native_probe.js');`,
        `console.log(JSON.stringify({ first: a.ver ?? a.default?.ver, second: b.ver ?? b.default?.ver }));`,
      ].join('\n');
      const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }).trim();
      expect(JSON.parse(stdout)).toEqual({ first: 100, second: 200 });
    }

    // CR#3: 失败路径写入 ext-deliver.log
    const deliverLog = readFileSync(join(dataRoot, '.qqbot', 'ext-deliver.log'), 'utf8');
    expect(deliverLog).toContain('demo importFresh ok=false');
  });

  it('caps.file 透传自定义 fileName 与裸字符串路径', async () => {
    const sendMedia = vi.fn(async () => ({ id: 'm1' }));
    const target = { scope: 'group', targetId: 'G1' };
    const caps = makeExtCaps({
      logger: silentLogger,
      sender: { sendMedia },
      replyTarget: target,
    });

    expect(await caps.file({ localPath: '/tmp/a.zip', fileName: '自定义.zip' })).toBe(true);
    expect(sendMedia).toHaveBeenLastCalledWith(target, 'file', { localPath: '/tmp/a.zip', fileName: '自定义.zip' });

    expect(await caps.file('/tmp/b.zip')).toBe(true);
    expect(sendMedia).toHaveBeenLastCalledWith(target, 'file', { localPath: '/tmp/b.zip' });
  });
});

describe('middleware-setup: 多行斜杠命令、命令 ctx.peer、入站 sender wiring', () => {
  it('QQ 斜杠命令支持多行参数且 ctx.peer 带真实 scope/peerId；入站扩展拿到 manager.sender 支持 caps.file', async () => {
    const dataRoot = makeTempDir('qqbot-mw-setup-');
    const cmdDir = join(dataRoot, '.qqbot-extensions', 'commands');
    const inbDir = join(dataRoot, '.qqbot-extensions', 'inbound');
    const libDir = join(dataRoot, '.qqbot-extensions', 'tools', 'lib');
    mkdirSync(cmdDir, { recursive: true });
    mkdirSync(inbDir, { recursive: true });
    mkdirSync(libDir, { recursive: true });

    writeFileSync(join(libDir, 'tag.mjs'), 'export const tag = "from-lib";\n', 'utf8');
    writeFileSync(
      join(cmdDir, 'mltest.mjs'),
      [
        'export default {',
        '  name: "mltest",',
        '  handler: async (ctx) => {',
        '    const mod = await ctx.caps.importFresh("../tools/lib/tag.mjs");',
        '    globalThis.__mlTestCapture = {',
        '      raw: ctx.command?.raw,',
        '      rawArgs: ctx.rawArgs,',
        '      args: ctx.command?.args,',
        '      peer: ctx.peer,',
        '      tag: mod.tag,',
        '    };',
        '    return "ok";',
        '  },',
        '};',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(inbDir, 'inbfile.mjs'),
      [
        'export const name = "inbfile";',
        'export async function onInbound(ctx, next) {',
        '  if (String(ctx.text || "").startsWith("TEST_INB_FILE")) {',
        '    const ok = await ctx.caps.file({ localPath: "/tmp/inb.zip", fileName: "inb.zip" });',
        '    globalThis.__inbFileCapture = { ok, peer: ctx.peer };',
        '    return;',
        '  }',
        '  await next();',
        '}',
      ].join('\n'),
      'utf8',
    );

    const middlewares: Array<(ctx: MiddlewareContext, next: () => Promise<void>) => Promise<void>> = [];
    const rawBotSendMedia = vi.fn(async () => {
      throw new Error('uploadMedia: one of url/fileData/buffer/localPath is required');
    });
    const fakeBot = {
      use: (mw: (ctx: MiddlewareContext, next: () => Promise<void>) => Promise<void>) => {
        middlewares.push(mw);
      },
      sendText: vi.fn(async () => ({})),
      sendMarkdown: vi.fn(async () => ({})),
      sendMedia: rawBotSendMedia,
    };
    const managerSenderSendMedia = vi.fn(async () => ({ id: 'mgr-file-1' }));
    const managerSenderSendMarkdown = vi.fn(async () => ({ id: 'mgr-md-1' }));
    const fakeManager = {
      sender: {
        sendMedia: managerSenderSendMedia,
        sendMarkdown: managerSenderSendMarkdown,
        sendText: vi.fn(async () => ({})),
      },
      findByPeer: () => undefined,
      sessionIdFor: () => 'sess-1',
      dataRoot,
    };

    const config = {
      appId: '1000000001',
      appSecret: 'secret-placeholder',
      cwd: dataRoot,
      dataRoot,
      settingsNs: 'im-qqbot-test',
      requireMention: false,
      historyLimit: 20,
      textChunkLimit: 1500,
      maxConcurrentPerPeer: 1,
      access: {
        c2cMode: 'open',
        c2cAllow: [],
        groupMode: 'open',
        groupAllow: [],
      },
      sticker: { enabled: false, dataDir: join(dataRoot, 'stickers') },
      groupAdmin: { enabled: false, owners: [] },
      behavior: { debounce: { enabled: false }, freeIntervalSec: 0, mentionIntervalSec: 0 },
    } as unknown as ImQQBotConfig;

    await setupMiddlewares(fakeBot as never, config, fakeManager as never, silentLogger);

    const runChain = async (ctx: Record<string, unknown>) => {
      const dispatch = async (idx: number): Promise<void> => {
        const mw = middlewares[idx];
        if (!mw) return;
        await mw(ctx as unknown as MiddlewareContext, () => dispatch(idx + 1));
      };
      await dispatch(0);
    };

    // 1. 测试多行斜杠命令 + ctx.peer + caps.importFresh
    const g = globalThis as Record<string, unknown>;
    delete g.__mlTestCapture;
    delete g.__inbFileCapture;

    await runChain({
      bot: fakeBot,
      message: {
        kind: 'group',
        groupOpenid: 'G_MULTILINE_1',
        senderId: 'U_SENDER_1',
        senderName: '测试用户',
        author: { member_openid: 'U_SENDER_1', username: '测试用户' },
        content: '/mltest\n第一行提示词\n第二行提示词',
        messageId: 'MSG_ML_1',
      },
      replyTarget: { scope: 'group', targetId: 'G_MULTILINE_1', msgId: 'MSG_ML_1' },
      state: {},
      stop: () => {},
    });

    expect(g.__mlTestCapture).toEqual({
      raw: '第一行提示词\n第二行提示词',
      rawArgs: '第一行提示词\n第二行提示词',
      args: ['第一行提示词', '第二行提示词'],
      peer: { scope: 'group', peerId: 'G_MULTILINE_1' },
      tag: 'from-lib',
    });

    // 2. 测试入站扩展 caps.file 走 manager.sender（3 参 sendMedia），不误调底层 fakeBot.sendMedia
    await runChain({
      bot: fakeBot,
      message: {
        kind: 'group',
        groupOpenid: 'G_INB_1',
        senderId: 'U_SENDER_2',
        senderName: '测试用户2',
        content: 'TEST_INB_FILE',
        messageId: 'MSG_INB_1',
      },
      replyTarget: { scope: 'group', targetId: 'G_INB_1', msgId: 'MSG_INB_1' },
      state: {},
      stop: () => {},
    });

    expect(g.__inbFileCapture).toEqual({
      ok: true,
      peer: { scope: 'group', peerId: 'G_INB_1' },
    });
    expect(managerSenderSendMedia).toHaveBeenCalledWith(
      { scope: 'group', targetId: 'G_INB_1', msgId: 'MSG_INB_1' },
      'file',
      { localPath: '/tmp/inb.zip', fileName: 'inb.zip' },
    );
    expect(rawBotSendMedia).not.toHaveBeenCalled();

    delete g.__mlTestCapture;
    delete g.__inbFileCapture;
  });

  it('caps.text() 严格走 sender.sendText 纯文本发送，缺失 sendText 或空正文时返回 false 并记入 ext-deliver.log', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-cap-text-'));
    try {
      const sendText = vi.fn(async () => ({ id: 't1' }));
      const sendMarkdown = vi.fn(async () => ({ id: 'm1' }));
      const target = { scope: 'group', targetId: 'G_TEXT_PLAIN' };
      const capsWithText = makeExtCaps({
        dataRoot: dir,
        appId: 'APP_TEST',
        appSecret: 'SECRET_TEST',
        scope: 'group',
        peerId: 'G_TEXT_PLAIN',
        sender: { sendText, sendMarkdown } as any,
        replyTarget: target,
      });

      expect(await capsWithText.text('出图完成：seed=12345 **raw**')).toBe(true);
      expect(sendText).toHaveBeenCalledTimes(1);
      expect(sendText).toHaveBeenCalledWith(target, '出图完成：seed=12345 **raw**');
      expect(sendMarkdown).not.toHaveBeenCalled();

      // 空文本返回 false 且留痕
      expect(await capsWithText.text('   ')).toBe(false);

      // 仅有 sendMarkdown 无 sendText 时绝不隐式降级为 Markdown，返回 false 且留痕
      const capsNoText = makeExtCaps({
        dataRoot: dir,
        appId: 'APP_TEST',
        appSecret: 'SECRET_TEST',
        scope: 'group',
        peerId: 'G_TEXT_PLAIN',
        sender: { sendMarkdown } as any,
        replyTarget: target,
      });
      expect(await capsNoText.text('纯文本')).toBe(false);
      expect(sendMarkdown).not.toHaveBeenCalled();

      const logPath = join(dir, '.qqbot', 'ext-deliver.log');
      expect(existsSync(logPath)).toBe(true);
      const logContent = readFileSync(logPath, 'utf8');
      expect(logContent).toContain('text');
      expect(logContent).toContain('missing sender.sendText');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
