import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

describe('QQBot official-im discovery and claim routes', () => {
  const routes = new Map<string, any>();
  const disposers: (() => void)[] = [];
  let root: string;
  let larkCwd: string;

  beforeAll(async () => {
    mkdirSync(resolve('.tmp'), { recursive: true });
    root = mkdtempSync(resolve('.tmp/settings-official-im-'));
    larkCwd = join(root, 'feishu-ws');
    mkdirSync(larkCwd, { recursive: true });
    const profile = join(root, 'profiles', 'web');
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, 'cordis.patch.yml'), [
      '- insert:',
      "    - id: 'im-qqbot-2'",
      "      name: '@zaofan/dsh-qqbot'",
      '      config:',
      "        appId: '1905515836'",
      "        appSecret: 'sec-qq-1'",
      "        settingsNs: 'im-qqbot-2'",
      '',
    ].join('\n'));
    vi.stubEnv('DSH_HOME', root);
    vi.stubEnv('DSH_PROFILE_DIR', profile);
    vi.stubEnv('DSH_PROFILE', 'web');

    const mockConnector = {
      list: () => [
        {
          id: 'bot-lark',
          platform: 'lark',
          label: '肥鱼',
          appId: 'cli_abab8382cb381bcd',
          satoriId: 'lark:cli_abab8382cb381bcd',
          enabled: true,
          access: { chats: [], users: [], writable: true, dispatch: { cwd: larkCwd, agentPreset: 'whale-girl' } },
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
      ],
      state: (id: string) => (id === 'bot-lark' ? { kind: 'running', status: 1 } : { kind: 'stopped' }),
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

  it('discovers official IM bots, flags QQ appId collision, claims Lark bot into patch + accounts, and blocks duplicate claim', async () => {
    // 1. GET /official-im/list：发现飞书 + 标红撞号 QQ
    const list1 = await request('GET', '/api/qqbot-settings/official-im/list');
    expect(list1.status).toBe(200);
    expect(list1.body.ok).toBe(true);
    expect(list1.body.hasImConnector).toBe(true);
    expect(list1.body.bots).toHaveLength(2);
    const lark = list1.body.bots.find((b: any) => b.satoriId === 'lark:cli_abab8382cb381bcd');
    const qqDup = list1.body.bots.find((b: any) => b.satoriId === 'qq:1905515836');
    expect(lark.claimedByNs).toBe('');
    expect(lark.qqCollisionNs).toBe('');
    expect(qqDup.qqCollisionNs).toBe('im-qqbot-2');

    // 2. POST /official-im/claim 拒绝与已启用自研 QQ 同号的官方 QQ
    const badQq = await request('POST', '/api/qqbot-settings/official-im/claim', { satoriId: 'qq:1905515836' });
    expect(badQq.status).toBe(409);

    // 3. POST /official-im/claim 成功认领飞书机器人并创建一等账号 im-qqbot-lark-1
    const claimed = await request('POST', '/api/qqbot-settings/official-im/claim', { satoriId: 'lark:cli_abab8382cb381bcd' });
    expect(claimed.status).toBe(200);
    expect(claimed.body).toMatchObject({
      ok: true,
      id: 'im-qqbot-lark-1',
      ns: 'im-qqbot-lark-1',
      satoriId: 'lark:cli_abab8382cb381bcd',
      platform: 'lark',
      selfId: 'cli_abab8382cb381bcd',
      label: '肥鱼',
      cwd: larkCwd,
      preset: 'whale-girl',
      needRestart: true,
    });

    // 4. GET /accounts 回显新的一等官方 IM 账号，且原 QQ 账号 im-qqbot-2 完整保留
    const accts = await request('GET', '/api/qqbot-settings/accounts');
    expect(accts.status).toBe(200);
    const larkAcct = accts.body.instances.find((x: any) => x.id === 'im-qqbot-lark-1');
    const qqAcct = accts.body.instances.find((x: any) => x.id === 'im-qqbot-2');
    expect(qqAcct).toMatchObject({ id: 'im-qqbot-2', appId: '1905515836', transport: 'qq' });
    expect(larkAcct).toMatchObject({
      id: 'im-qqbot-lark-1',
      transport: 'official-im',
      platform: 'lark',
      officialSatoriId: 'lark:cli_abab8382cb381bcd',
      officialLabel: '肥鱼',
      appId: 'cli_abab8382cb381bcd',
      cwd: larkCwd,
      preset: 'whale-girl',
      disabled: false,
    });

    // 5. 再次 GET /official-im/list 显示 claimedByNs，且重复 POST /claim 返回 409
    const list2 = await request('GET', '/api/qqbot-settings/official-im/list');
    expect(list2.body.bots.find((b: any) => b.satoriId === 'lark:cli_abab8382cb381bcd').claimedByNs).toBe('im-qqbot-lark-1');
    const dupClaim = await request('POST', '/api/qqbot-settings/official-im/claim', { satoriId: 'lark:cli_abab8382cb381bcd' });
    expect(dupClaim.status).toBe(409);
  }, 15000);
});
