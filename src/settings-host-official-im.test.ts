import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

describe('QQBot official-im discovery and claim routes', () => {
  const routes = new Map<string, any>();
  const disposers: (() => void)[] = [];
  let root: string;
  let sharedCwd: string;

  beforeAll(async () => {
    mkdirSync(resolve('.tmp'), { recursive: true });
    root = mkdtempSync(resolve('.tmp/settings-official-im-'));
    sharedCwd = join(root, 'shared-ws');
    mkdirSync(sharedCwd, { recursive: true });
    const profile = join(root, 'profiles', 'web');
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, 'cordis.patch.yml'), [
      '- insert:',
      "    - id: 'im-qqbot-2'",
      "      name: '@zaofan/dsh-qqbot'",
      '      config:',
      "        appId: '1905515836'",
      "        appSecret: 'sec-qq-1'",
      `        cwd: '${sharedCwd.replace(/\\/g, '\\\\')}'`,
      "        settingsNs: 'im-qqbot-2'",
      '- insert:',
      "    - id: 'im-qqbot-env'",
      "      name: '@zaofan/dsh-qqbot'",
      '      config:',
      "        appId: '__FROM_ENV__'",
      "        appSecret: '__FROM_ENV__'",
      "        settingsNs: 'im-qqbot-env'",
      '',
    ].join('\n'));
    vi.stubEnv('DSH_HOME', root);
    vi.stubEnv('DSH_PROFILE_DIR', profile);
    vi.stubEnv('DSH_PROFILE', 'web');
    vi.stubEnv('QQBOT_APPID', '1909998888');

    const mockConnector = {
      list: () => [
        {
          id: 'bot-lark',
          platform: 'lark',
          label: '肥鱼',
          appId: 'cli_abab8382cb381bcd',
          satoriId: 'lark:cli_abab8382cb381bcd',
          enabled: true,
          access: { chats: [], users: [], writable: true, dispatch: { cwd: sharedCwd, agentPreset: 'whale-girl' } },
        },
        {
          id: 'bot-tg',
          platform: 'telegram',
          label: '海豚TG',
          appId: '77889900',
          satoriId: 'telegram:77889900',
          enabled: true,
          access: { chats: [], users: [], writable: true, dispatch: { cwd: sharedCwd } },
        },
        {
          id: 'bot-dc-nocwd',
          platform: 'discord',
          label: '无工作区DC',
          appId: '112233445566',
          satoriId: 'discord:112233445566',
          enabled: true,
          access: { chats: [], users: [], writable: true },
        },
        {
          id: 'bot-qq-dup',
          platform: 'qq',
          label: 'QQ官方撞号',
          appId: '1905515836',
          satoriId: 'qq:1905515836',
          enabled: true,
          access: { chats: [], users: [], writable: true },
        },
        {
          id: 'bot-qq-env-dup',
          platform: 'qq',
          label: 'QQ环境变量撞号',
          appId: '1909998888',
          satoriId: 'qq:1909998888',
          enabled: true,
          access: { chats: [], users: [], writable: true },
        },
      ],
      state: (id: string) => (id === 'bot-lark' || id === 'bot-tg' ? { kind: 'running', status: 1 } : { kind: 'stopped' }),
    };

    const { apply } = await import('../settings-host.js');
    const mockCtx: any = {
      get: (name: string) => (name === 'imConnector' ? mockConnector : undefined),
      settings: { describe: () => [] },
      webServer: {
        register: (route: any) => { routes.set(route.path, route.handler); return () => routes.delete(route.path); },
      },
      effect: (callback: () => (() => void) | undefined) => {
        const dispose = callback();
        if (typeof dispose === 'function') disposers.push(dispose);
      },
      on: () => () => {},
      emit: vi.fn(),
    };
    mockCtx.root = mockCtx;
    apply(mockCtx);
  });

  afterAll(() => {
    for (const dispose of disposers.reverse()) dispose();
    vi.unstubAllEnvs();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function request(method: string, url: string, body?: unknown) {
    const handler = routes.get(new URL(url, 'http://localhost').pathname);
    expect(handler, `route must be registered: ${url}`).toBeTypeOf('function');
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      method, url, headers: { host: 'localhost' },
    });
    let status: number | undefined;
    let text = '';
    await handler(req, {
      writeHead: (code: number) => { status = code; },
      end: (value: string) => { text = value; },
    });
    return { status, body: JSON.parse(text) };
  }

  it('discovers multi-platform bots, flags literal & __FROM_ENV__ QQ collisions, isolates dataRoot on shared cwd, and guards accounts/save', async () => {
    // 1. GET /official-im/list：发现飞书 + Telegram + 标红显式/环境变量撞号 QQ
    const list1 = await request('GET', '/api/qqbot-settings/official-im/list');
    expect(list1.status).toBe(200);
    expect(list1.body.ok).toBe(true);
    expect(list1.body.hasImConnector).toBe(true);
    expect(list1.body.bots).toHaveLength(5);
    const lark = list1.body.bots.find((b: any) => b.satoriId === 'lark:cli_abab8382cb381bcd');
    const tg = list1.body.bots.find((b: any) => b.satoriId === 'telegram:77889900');
    const qqDup = list1.body.bots.find((b: any) => b.satoriId === 'qq:1905515836');
    const qqEnvDup = list1.body.bots.find((b: any) => b.satoriId === 'qq:1909998888');
    expect(lark.claimedByNs).toBe('');
    expect(lark.qqCollisionNs).toBe('');
    expect(tg.claimedByNs).toBe('');
    expect(qqDup.qqCollisionNs).toBe('im-qqbot-2');
    expect(qqEnvDup.qqCollisionNs).toBe('im-qqbot-env');

    // 2. POST /official-im/claim 拒绝显式与 __FROM_ENV__ 撞号官方 QQ
    const badQq = await request('POST', '/api/qqbot-settings/official-im/claim', { satoriId: 'qq:1905515836' });
    expect(badQq.status).toBe(409);
    const badEnvQq = await request('POST', '/api/qqbot-settings/official-im/claim', { satoriId: 'qq:1909998888' });
    expect(badEnvQq.status).toBe(409);

    // 3. POST /official-im/claim 成功认领飞书，并与共享 cwd 的 QQ 实例严格隔离 dataRoot + 实例 ID 绑定 bot 指纹
    const expectedLarkId = 'im-qqbot-lark-381bcd';
    const expectedLarkDataRoot = join(sharedCwd, 'dshqqbot-im', 'lark-cli_abab8382cb381bcd');
    const claimed = await request('POST', '/api/qqbot-settings/official-im/claim', { satoriId: 'lark:cli_abab8382cb381bcd' });
    expect(claimed.status).toBe(200);
    expect(claimed.body).toMatchObject({
      ok: true,
      id: expectedLarkId,
      ns: expectedLarkId,
      satoriId: 'lark:cli_abab8382cb381bcd',
      platform: 'lark',
      selfId: 'cli_abab8382cb381bcd',
      label: '肥鱼',
      cwd: sharedCwd,
      dataRoot: expectedLarkDataRoot,
      preset: 'whale-girl',
      needRestart: true,
    });
    expect(claimed.body.dataDir).toContain('dshqqbot-im');
    expect(claimed.body.schedDir).toContain('dshqqbot-im');

    // 4. POST /official-im/claim 同步支持未来扩展平台（如 Telegram），各自隔离 ID 与 dataRoot
    const claimedTg = await request('POST', '/api/qqbot-settings/official-im/claim', { satoriId: 'telegram:77889900' });
    expect(claimedTg.status).toBe(200);
    expect(claimedTg.body).toMatchObject({
      ok: true,
      id: 'im-qqbot-telegram-889900',
      platform: 'telegram',
      satoriId: 'telegram:77889900',
      dataRoot: join(sharedCwd, 'dshqqbot-im', 'telegram-77889900'),
    });

    // 5. GET /accounts 回显多平台官方 IM 账号，原 QQ 账号保持完好
    const accts = await request('GET', '/api/qqbot-settings/accounts');
    expect(accts.status).toBe(200);
    const larkAcct = accts.body.instances.find((x: any) => x.id === expectedLarkId);
    const tgAcct = accts.body.instances.find((x: any) => x.id === 'im-qqbot-telegram-889900');
    const qqAcct = accts.body.instances.find((x: any) => x.id === 'im-qqbot-2');
    expect(qqAcct).toMatchObject({ id: 'im-qqbot-2', appId: '1905515836', transport: 'qq' });
    expect(larkAcct).toMatchObject({
      id: expectedLarkId,
      transport: 'official-im',
      platform: 'lark',
      officialSatoriId: 'lark:cli_abab8382cb381bcd',
      officialLabel: '肥鱼',
      appId: 'cli_abab8382cb381bcd',
      cwd: sharedCwd,
      dataRoot: expectedLarkDataRoot,
      preset: 'whale-girl',
      disabled: false,
    });
    expect(tgAcct).toMatchObject({
      id: 'im-qqbot-telegram-889900',
      transport: 'official-im',
      platform: 'telegram',
      appId: '77889900',
    });

    // 6. 再次 GET /official-im/list 显示 claimedByNs，且重复 POST /claim 返回 409
    const list2 = await request('GET', '/api/qqbot-settings/official-im/list');
    expect(list2.body.bots.find((b: any) => b.satoriId === 'lark:cli_abab8382cb381bcd').claimedByNs).toBe(expectedLarkId);
    const dupClaim = await request('POST', '/api/qqbot-settings/official-im/claim', { satoriId: 'lark:cli_abab8382cb381bcd' });
    expect(dupClaim.status).toBe(409);

    // 7. POST /accounts/save 拦截「自研 QQ 与官方 QQ 同号同时启用」（返回 409）
    const saveConflict = await request('POST', '/api/qqbot-settings/accounts/save', {
      instances: [
        ...accts.body.instances,
        {
          id: 'im-qqbot-qq-515836',
          transport: 'official-im',
          platform: 'qq',
          officialSatoriId: 'qq:1905515836',
          appId: '1905515836',
          disabled: false,
        },
      ],
    });
    expect(saveConflict.status).toBe(409);

    // 8. POST /accounts/save 允许把 officialLabel 清空为 ''（不会被旧值回填）
    const clearedList = accts.body.instances.map((x: any) => (x.id === expectedLarkId ? { ...x, officialLabel: '' } : x));
    const saveClear = await request('POST', '/api/qqbot-settings/accounts/save', { instances: clearedList });
    expect(saveClear.status).toBe(200);
    const acctsAfterClear = await request('GET', '/api/qqbot-settings/accounts');
    expect(acctsAfterClear.body.instances.find((x: any) => x.id === expectedLarkId).officialLabel).toBe('');

    // 9. 槽位磁盘残留无 officialSatoriId 的旧 ownSettings → 必须顺延到 -2 且绝不继承旧 silent；
    //    无 cwd 认领后在账号页补填共享 cwd，GET /accounts 仍推导隔离路径 dshqqbot-im/discord-112233445566
    const ownDir = join(root, 'qqbot-settings');
    mkdirSync(ownDir, { recursive: true });
    writeFileSync(join(ownDir, 'im-qqbot-discord-445566.json'), JSON.stringify({ outboundMode: 'silent', requireMention: false }));
    const claimedDc = await request('POST', '/api/qqbot-settings/official-im/claim', { satoriId: 'discord:112233445566' });
    expect(claimedDc.status).toBe(200);
    expect(claimedDc.body.id).toBe('im-qqbot-discord-445566-2');
    expect(claimedDc.body.cwd).toBe('');
    expect(claimedDc.body.dataRoot).toBe('');
    const acctsPreCwd = await request('GET', '/api/qqbot-settings/accounts');
    const dcWithCwd = acctsPreCwd.body.instances.map((x: any) => (
      x.id === 'im-qqbot-discord-445566-2' ? { ...x, cwd: sharedCwd } : x
    ));
    const saveDcCwd = await request('POST', '/api/qqbot-settings/accounts/save', { instances: dcWithCwd });
    expect(saveDcCwd.status).toBe(200);
    const acctsPostCwd = await request('GET', '/api/qqbot-settings/accounts');
    const dcAcctAfter = acctsPostCwd.body.instances.find((x: any) => x.id === 'im-qqbot-discord-445566-2');
    expect(dcAcctAfter.dataRoot).toBe(join(sharedCwd, 'dshqqbot-im', 'discord-112233445566'));
  }, 15000);
});
