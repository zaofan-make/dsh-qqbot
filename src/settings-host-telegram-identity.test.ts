import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * CodeRabbit 复审回归：
 *  - Telegram 托管改 Token 后，official-im 列表/认领/账号页都要按 Token 派生出的新 satoriId 判身份
 *  - insert 块里第二个账号的 disabled 改动只写回它自己的块（headLine，而不是共享的 insert 起始行）
 */
describe('Telegram host effective identity and block-scoped updates', () => {
  const routes = new Map<string, any>();
  const disposers: (() => void)[] = [];
  const TOKEN = '123456789:' + 'A'.repeat(30);
  let root: string;
  let profile: string;

  beforeAll(async () => {
    mkdirSync(resolve('.tmp'), { recursive: true });
    root = mkdtempSync(resolve('.tmp/settings-tg-identity-'));
    profile = join(root, 'profiles', 'web');
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, 'cordis.patch.yml'), [
      '- insert:',
      "    - id: 'im-qqbot-tga'",
      "      name: '@zaofan/dsh-qqbot'",
      '      config:',
      "        transport: 'official-im'",
      "        platform: 'telegram'",
      "        officialSatoriId: 'telegram:111111'",
      "        appId: '111111'",
      "        settingsNs: 'im-qqbot-tga'",
      '      disabled: false',
      "    - id: 'im-qqbot-tgb'",
      "      name: '@zaofan/dsh-qqbot'",
      '      config:',
      "        transport: 'official-im'",
      "        platform: 'telegram'",
      "        officialSatoriId: 'telegram:222222'",
      "        appId: '222222'",
      "        settingsNs: 'im-qqbot-tgb'",
      '      disabled: false',
      '      requireMention: true',
      '',
    ].join('\n'));
    vi.stubEnv('DSH_HOME', root);
    vi.stubEnv('DSH_PROFILE_DIR', profile);
    vi.stubEnv('DSH_PROFILE', 'web');

    const mockConnector = {
      list: () => [
        {
          id: 'tg-new',
          platform: 'telegram',
          label: '新TG',
          appId: '123456789',
          satoriId: 'telegram:123456789',
          enabled: true,
          access: { chats: [], users: [], writable: true },
        },
        {
          id: 'tg-old',
          platform: 'telegram',
          label: '旧TG',
          appId: '111111',
          satoriId: 'telegram:111111',
          enabled: true,
          access: { chats: [], users: [], writable: true },
        },
      ],
      state: () => ({ kind: 'running', status: 1 }),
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

    // a 账号：托管 token 指向 123456789，但 officialSatoriId 还停在旧 bot (111111)
    const ownDir = join(root, 'qqbot-settings');
    mkdirSync(ownDir, { recursive: true });
    writeFileSync(join(ownDir, 'im-qqbot-tga.json'), JSON.stringify({
      transport: 'official-im',
      platform: 'telegram',
      telegramHost: { enabled: true, mode: 'bot-api', botToken: TOKEN },
      officialSatoriId: 'telegram:111111',
      appId: '111111',
    }));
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

  it('official-im list / claim / accounts use token-derived satoriId when token changed', async () => {
    const list = await request('GET', '/api/qqbot-settings/official-im/list');
    expect(list.status).toBe(200);
    const newBot = list.body.bots.find((b: any) => b.satoriId === 'telegram:123456789');
    const oldBot = list.body.bots.find((b: any) => b.satoriId === 'telegram:111111');
    expect(newBot.claimedByNs).toBe('im-qqbot-tga');
    expect(oldBot.claimedByNs).toBe('');

    const claimNew = await request('POST', '/api/qqbot-settings/official-im/claim', { satoriId: 'telegram:123456789' });
    expect(claimNew.status).toBe(409);

    const accts = await request('GET', '/api/qqbot-settings/accounts');
    const tga = accts.body.instances.find((x: any) => x.id === 'im-qqbot-tga');
    expect(tga.officialSatoriId).toBe('telegram:123456789');
  }, 15000);

  it('accounts/save only flips disabled on the second bot in the shared insert block', async () => {
    const accts = await request('GET', '/api/qqbot-settings/accounts');
    const list = accts.body.instances.map((x: any) => ({
      ...x,
      ...(x.id === 'im-qqbot-tgb' ? { disabled: true } : {}),
    }));
    const saved = await request('POST', '/api/qqbot-settings/accounts/save', { instances: list });
    expect(saved.status).toBe(200);
    const patch = readFileSync(join(profile, 'cordis.patch.yml'), 'utf8').split('\n');
    const idxA = patch.findIndex((l) => l.includes("'im-qqbot-tga'") || l.includes('im-qqbot-tga'));
    const idxB = patch.findIndex((l) => l.includes("'im-qqbot-tgb'") || l.includes('im-qqbot-tgb'));
    expect(idxA).toBeGreaterThanOrEqual(0);
    expect(idxB).toBeGreaterThan(idxA);
    const blockA = patch.slice(idxA, idxB).join('\n');
    const blockB = patch.slice(idxB).join('\n');
    expect(blockA).not.toMatch(/disabled:\s*true/);
    expect(blockB).toMatch(/disabled:\s*true/);
  });
});
