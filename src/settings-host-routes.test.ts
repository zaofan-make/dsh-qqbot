import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

describe('QQBot settings host routes', () => {
  const routes = new Map<string, any>();
  const disposers: (() => void)[] = [];
  let root: string;

  beforeAll(async () => {
    mkdirSync(resolve('.tmp'), { recursive: true });
    root = mkdtempSync(resolve('.tmp/settings-routes-'));
    const profile = join(root, 'profiles', 'web');
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, 'cordis.patch.yml'), '[]\n');
    vi.stubEnv('DSH_HOME', root);
    vi.stubEnv('DSH_PROFILE_DIR', profile);
    vi.stubEnv('DSH_PROFILE', 'web');
    const { apply } = await import('../settings-host.js');
    apply({
      settings: { describe: () => [{ ns: 'im-qqbot', value: { requireMention: true }, revision: 1 }] },
      webServer: {
        register: (route: any) => { routes.set(route.path, route.handler); return () => routes.delete(route.path); },
      },
      effect: (callback: () => (() => void) | undefined) => {
        const dispose = callback();
        if (typeof dispose === 'function') disposers.push(dispose);
      },
      on: () => () => {}, emit: vi.fn(),
    });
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
    let contentType: string | undefined;
    let text = '';
    await handler(req, {
      writeHead: (code: number, headers: Record<string, string>) => {
        status = code; contentType = headers['content-type'];
      },
      end: (value: string) => { text = value; },
    });
    expect(contentType).toContain('application/json');
    return { status, body: JSON.parse(text) };
  }

  it('reads and saves configuration without depending on a UI Settings package', async () => {
    expect(await request('GET', '/api/qqbot-settings/read')).toMatchObject({
      status: 200, body: { value: { requireMention: true } },
    });
    expect(await request('POST', '/api/qqbot-settings/update', {
      patch: { requireMention: false },
    })).toMatchObject({ status: 200, body: { value: { requireMention: false }, mode: 'own' } });
    expect(await request('GET', '/api/qqbot-settings/read')).toMatchObject({
      status: 200, body: { value: { requireMention: false }, source: 'own' },
    });
  });

  it('registers the preset endpoints and returns JSON for missing presets', async () => {
    expect(await request('GET', '/api/qqbot-settings/presets')).toMatchObject({
      status: 200, body: { presets: [] },
    });
    expect(await request('GET', '/api/qqbot-settings/presets/files?id=missing')).toMatchObject({ status: 404 });
    expect(await request('GET', '/api/qqbot-settings/presets/file?id=missing&name=agent.cordis.yml')).toMatchObject({ status: 400 });
  });

  /**
   * 2026-11-30 回归：`/_debug` 曾把处理器形参写成 `(_req, res)`，
   * 函数体里却读 `req.headers` / `req.url` ⇒ **必然 ReferenceError ⇒ 500**。
   * 而它恰恰是「远程访问被 403 时该看哪里」的诊断入口，坏了等于自断排障路。
   * 这条断言只关心「不因缺参而 500」，不关心具体字段值。
   */
  it('serves the debug endpoint without a missing-parameter crash', async () => {
    const res = await request('GET', '/api/qqbot-settings/_debug');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('hostHeader');
    expect(res.body).toHaveProperty('hostTrusted');
  });

  it('rejects unknown explicit ns on timer routes instead of falling back to primary store', async () => {
    expect(await request('GET', '/api/qqbot-settings/timers?ns=ghost-instance')).toMatchObject({ status: 404 });
    expect(await request('POST', '/api/qqbot-settings/timers/delete', { id: 'j1', ns: 'ghost-instance' })).toMatchObject({ status: 404 });
    expect(await request('POST', '/api/qqbot-settings/timers/toggle', { id: 'j1', enabled: false, ns: 'ghost-instance' })).toMatchObject({ status: 404 });
  });

  it('uses own-settings dataRoot for disabled explicit instance instead of stale patch dataRoot', async () => {
    const profile = join(root, 'profiles', 'web');
    const oldRoot = join(root, 'old-b');
    const newRoot = join(root, 'new-b');
    mkdirSync(join(oldRoot, '.qqbot'), { recursive: true });
    mkdirSync(join(newRoot, '.qqbot'), { recursive: true });
    writeFileSync(join(oldRoot, '.qqbot', 'timers.json'), JSON.stringify({
      jobs: [{ id: 'old-job', kind: 'daily', scope: 'private', peerId: 'u1', atTime: '09:00', prompt: 'old', createdAt: 1, enabled: true }],
    }));
    writeFileSync(join(newRoot, '.qqbot', 'timers.json'), JSON.stringify({
      jobs: [{ id: 'new-job', kind: 'daily', scope: 'private', peerId: 'u1', atTime: '10:00', prompt: 'new', createdAt: 1, enabled: true }],
    }));
    writeFileSync(join(profile, 'cordis.patch.yml'), [
      '- insert:',
      "    - id: 'im-qqbot-2'",
      "      name: '@zaofan/dsh-qqbot'",
      '      disabled: true',
      '      config:',
      "        settingsNs: 'reminders-b'",
      `        dataRoot: '${oldRoot.replace(/'/g, "''")}'`,
      '',
    ].join('\n'));
    // Case 1: own settings only sets cwd (no dataRoot) while patch still sets dataRoot -> patch dataRoot wins
    expect(await request('POST', '/api/qqbot-settings/update', {
      ns: 'reminders-b',
      patch: { cwd: join(root, 'work-b') },
    })).toMatchObject({ status: 200 });
    const resKeepPatchDataRoot = await request('GET', '/api/qqbot-settings/timers?ns=im-qqbot-2');
    expect(resKeepPatchDataRoot.status).toBe(200);
    expect(resKeepPatchDataRoot.body.jobs.map((j: { id: string }) => j.id)).toEqual(['old-job']);

    // Case 2: own settings explicitly overrides dataRoot to newRoot -> own dataRoot wins
    expect(await request('POST', '/api/qqbot-settings/update', {
      ns: 'reminders-b',
      patch: { dataRoot: newRoot },
    })).toMatchObject({ status: 200 });

    const res = await request('GET', '/api/qqbot-settings/timers?ns=im-qqbot-2');
    expect(res.status).toBe(200);
    expect(res.body.jobs.map((j: { id: string }) => j.id)).toEqual(['new-job']);

    // Restore empty patch for any subsequent tests
    writeFileSync(join(profile, 'cordis.patch.yml'), '[]\n');
  });

  it('serves example-sync list/save/apply for a target bot and rejects unknown ns', async () => {
    const profile = join(root, 'profiles', 'web');
    const botRoot = join(root, 'bot-ex');
    mkdirSync(join(botRoot, '.qqbot-extensions', 'tools'), { recursive: true });
    writeFileSync(join(botRoot, '.qqbot-extensions', 'tools', 'vote.mjs'), '// stale-vote', 'utf8');
    writeFileSync(join(profile, 'cordis.patch.yml'), [
      '- insert:',
      "    - id: 'im-qqbot-ex'",
      "      name: '@zaofan/dsh-qqbot'",
      '      config:',
      "        settingsNs: 'im-qqbot-ex'",
      `        dataRoot: '${botRoot.replace(/'/g, "''")}'`,
      '',
    ].join('\n'));

    // Unknown ns rejected with 404
    expect(await request('GET', '/api/qqbot-settings/example-sync?ns=unknown-bot')).toMatchObject({ status: 404 });
    expect(await request('POST', '/api/qqbot-settings/example-sync/apply', { ns: 'unknown-bot', items: ['tools/vote.mjs'] })).toMatchObject({ status: 404 });

    // GET detects outdated vote.mjs and default empty selection
    const g0 = await request('GET', '/api/qqbot-settings/example-sync?ns=im-qqbot-ex');
    expect(g0.status).toBe(200);
    expect(g0.body.ok).toBe(true);
    expect(g0.body.selected).toEqual([]);
    expect(g0.body.items.find((x: { id: string }) => x.id === 'tools/vote.mjs')?.status).toBe('outdated');

    // POST save stores opt-in auto-update list
    const s1 = await request('POST', '/api/qqbot-settings/example-sync/save', {
      ns: 'im-qqbot-ex',
      items: ['tools/vote.mjs'],
    });
    expect(s1.status).toBe(200);
    expect(s1.body.selected).toEqual(['tools/vote.mjs']);

    // POST apply overwrites vote.mjs and reports synced
    const a1 = await request('POST', '/api/qqbot-settings/example-sync/apply', {
      ns: 'im-qqbot-ex',
      items: ['tools/vote.mjs'],
    });
    expect(a1.status).toBe(200);
    expect(a1.body.updated).toEqual(['tools/vote.mjs']);
    expect(a1.body.items.find((x: { id: string }) => x.id === 'tools/vote.mjs')?.status).toBe('synced');

    writeFileSync(join(profile, 'cordis.patch.yml'), '[]\n');
  });

  it('masks secret:true fields (including quoted keys) on ext-config & ext-panel and fails closed with 409 on broken/missing mask writeback', async () => {
    const workDir = join(root, 'bot-secret-ws');
    const botRoot = join(workDir, 'dshqqbot');
    const outDir = join(botRoot, '.qqbot-extensions', 'outbound');
    const cfgDir = join(botRoot, '.qqbot-extensions', '.state', 'ext-config');
    mkdirSync(outDir, { recursive: true });
    mkdirSync(cfgDir, { recursive: true });

    // 声明两种写法的 secret:true 字段：普通标识键 + 带引号键（JSON 风格对象字面量），以及一个非敏感字段
    writeFileSync(join(outDir, 'secret_demo.mjs'), [
      'export const qqbotSettingsPage = {',
      '  title: "Secret Demo",',
      '  schema: [',
      '    { key: "plainCred", label: "A", type: "text", secret: true },',
      '    { "key": "quotedCred", "label": "B", "type": "text", "secret": true },',
      '    { "secret": true, "key": "reverseCred", "label": "C", "type": "text" },',
      '    { key: "normalLabel", label: "D", type: "text" },',
      '  ],',
      '};',
      'export default async function () {}',
    ].join('\n'), 'utf8');

    const cfgPath = join(cfgDir, 'secret_demo.json');
    writeFileSync(cfgPath, JSON.stringify({
      plainCred: 'sk-alpha-111',
      quotedCred: 'sk-beta-222',
      reverseCred: 'sk-gamma-333',
      normalLabel: 'hello-world',
    }, null, 2), 'utf8');

    // 1. GET /ext-config 应遮蔽全部 secret:true（含带引号键与倒序键），普通字段明文返回
    const ecGet = await request(
      'GET',
      `/api/qqbot-settings/ext-config?id=secret_demo&scope=data&dataRoot=${encodeURIComponent(botRoot)}`,
    );
    expect(ecGet.status).toBe(200);
    expect(ecGet.body.ok).toBe(true);
    expect(ecGet.body.config).toEqual({
      plainCred: '********',
      quotedCred: '********',
      reverseCred: '********',
      normalLabel: 'hello-world',
    });

    // 2. POST /ext-config 传回掩码时应保留磁盘真值并只更新普通字段
    const ecPost = await request('POST', '/api/qqbot-settings/ext-config', {
      id: 'secret_demo',
      scope: 'data',
      dataRoot: botRoot,
      patch: { quotedCred: '********', normalLabel: 'updated-label' },
    });
    expect(ecPost.status).toBe(200);
    expect(ecPost.body.ok).toBe(true);
    expect(ecPost.body.config.quotedCred).toBe('********');
    expect(ecPost.body.config.normalLabel).toBe('updated-label');
    const saved1 = JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(cfgPath, 'utf8')));
    expect(saved1.quotedCred).toBe('sk-beta-222');
    expect(saved1.normalLabel).toBe('updated-label');

    // 3. GET /ext-panel 同样遮蔽 secret:true 字段，POST 传回掩码保留磁盘真值
    const epGet = await request(
      'GET',
      `/api/qqbot-settings/ext-panel?kind=outbound&file=secret_demo.mjs&cwd=${encodeURIComponent(workDir)}`,
    );
    expect(epGet.status).toBe(200);
    expect(epGet.body.ok).toBe(true);
    expect(epGet.body.values).toEqual({
      plainCred: '********',
      quotedCred: '********',
      reverseCred: '********',
      normalLabel: 'updated-label',
    });

    const epPost = await request('POST', '/api/qqbot-settings/ext-panel', {
      kind: 'outbound',
      file: 'secret_demo.mjs',
      cwd: workDir,
      values: {
        plainCred: '********',
        quotedCred: '********',
        reverseCred: '********',
        normalLabel: 'panel-label',
      },
    });
    expect(epPost.status).toBe(200);
    const saved2 = JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(cfgPath, 'utf8')));
    expect(saved2).toEqual({
      plainCred: 'sk-alpha-111',
      quotedCred: 'sk-beta-222',
      reverseCred: 'sk-gamma-333',
      normalLabel: 'panel-label',
    });

    // 4. fail-closed 409：对磁盘中不存在的键或损坏的 JSON 文件提交掩码时拒绝写入
    const missingMask = await request('POST', '/api/qqbot-settings/ext-config', {
      id: 'secret_demo',
      scope: 'data',
      dataRoot: botRoot,
      patch: { neverExistedSecret: '********' },
    });
    expect(missingMask.status).toBe(409);

    writeFileSync(cfgPath, '{not-valid-json', 'utf8');
    const corruptMask = await request('POST', '/api/qqbot-settings/ext-panel', {
      kind: 'outbound',
      file: 'secret_demo.mjs',
      cwd: workDir,
      values: { quotedCred: '********', normalLabel: 'x' },
    });
    expect(corruptMask.status).toBe(409);
  });

  it('handles braces inside labels, long spacing, nested secrets, and conservative fallback on dynamic schema', async () => {
    const workDir = join(root, 'bot-secret-nested-ws');
    const botRoot = join(workDir, 'dshqqbot');
    const outDir = join(botRoot, '.qqbot-extensions', 'outbound');
    const cfgDir = join(botRoot, '.qqbot-extensions', '.state', 'ext-config');
    mkdirSync(outDir, { recursive: true });
    mkdirSync(cfgDir, { recursive: true });

    // 1. label 内含花括号 + >300 字符间距 + 特殊字符键名
    const longDesc = '说'.repeat(360);
    writeFileSync(join(outDir, 'brace_demo.mjs'), [
      'export const qqbotSettingsPage = {',
      '  title: "Brace Demo",',
      '  schema: [',
      `    { key: "credential", label: "凭据 {可选}", desc: "${longDesc}", type: "string", secret: true },`,
      '    { "key": "llm.api/cred:1", "label": "嵌套{测试}", "secret": true },',
      '    { key: "normalNote", label: "说明", type: "string" },',
      '  ],',
      '};',
      'export default async function () {}',
    ].join('\n'), 'utf8');

    const braceCfg = join(cfgDir, 'brace_demo.json');
    writeFileSync(braceCfg, JSON.stringify({
      credential: 'real-cred-value',
      'llm.api/cred:1': 'special-key-val',
      normalNote: 'plain-ok',
      llm: { apiKey: 'sk-nested-999', model: 'deepseek-chat' },
      providers: [{ name: 'p1', token: 'tk-arr-777' }],
    }, null, 2), 'utf8');

    // GET /ext-config 必须识别含 {} label 的 secret 字段，并递归脱敏嵌套对象与数组中的敏感字段
    const g1 = await request(
      'GET',
      `/api/qqbot-settings/ext-config?id=brace_demo&scope=data&dataRoot=${encodeURIComponent(botRoot)}`,
    );
    expect(g1.status).toBe(200);
    expect(g1.body.config).toEqual({
      credential: '********',
      'llm.api/cred:1': '********',
      normalNote: 'plain-ok',
      llm: { apiKey: '********', model: 'deepseek-chat' },
      providers: [{ name: 'p1', token: '********' }],
    });

    // POST /ext-config 递归保留嵌套与数组掩码真值，并正常更新普通字段
    const p1 = await request('POST', '/api/qqbot-settings/ext-config', {
      id: 'brace_demo',
      scope: 'data',
      dataRoot: botRoot,
      patch: {
        credential: '********',
        normalNote: 'updated-note',
        llm: { apiKey: '********', model: 'deepseek-reasoner' },
        providers: [{ name: 'p1-new', token: '********' }],
      },
    });
    expect(p1.status).toBe(200);
    expect(p1.body.config.credential).toBe('********');
    expect(p1.body.config.llm).toEqual({ apiKey: '********', model: 'deepseek-reasoner' });
    expect(p1.body.config.providers).toEqual([{ name: 'p1-new', token: '********' }]);
    const savedBrace = JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(braceCfg, 'utf8')));
    expect(savedBrace).toEqual({
      credential: 'real-cred-value',
      'llm.api/cred:1': 'special-key-val',
      normalNote: 'updated-note',
      llm: { apiKey: 'sk-nested-999', model: 'deepseek-reasoner' },
      providers: [{ name: 'p1-new', token: 'tk-arr-777' }],
    });

    // 嵌套缺键回传掩码必须返回 409 fail-closed
    const badNested = await request('POST', '/api/qqbot-settings/ext-config', {
      id: 'brace_demo',
      scope: 'data',
      dataRoot: botRoot,
      patch: { llm: { nonexistent: '********', model: 'x' } },
    });
    expect(badNested.status).toBe(409);

    // 2. 动态构造的 qqbotSettingsPage 且含 secret 关键字 → 保守脱敏全部非空字符串，同时保留普通布尔/数字更新与掩码保真
    writeFileSync(join(outDir, 'dyn_schema.mjs'), [
      'const build = () => ({ schema: [{ key: "opaque", secret: true }] });',
      'export const qqbotSettingsPage = build();',
      'export default async function () {}',
    ].join('\n'), 'utf8');
    const dynCfg = join(cfgDir, 'dyn_schema.json');
    writeFileSync(dynCfg, JSON.stringify({ opaque: 'real-opaque', enabled: true }, null, 2), 'utf8');

    const gd = await request(
      'GET',
      `/api/qqbot-settings/ext-config?id=dyn_schema&scope=data&dataRoot=${encodeURIComponent(botRoot)}`,
    );
    expect(gd.status).toBe(200);
    expect(gd.body.config).toEqual({ opaque: '********', enabled: true });

    const pd = await request('POST', '/api/qqbot-settings/ext-config', {
      id: 'dyn_schema',
      scope: 'data',
      dataRoot: botRoot,
      patch: { opaque: '********', enabled: false },
    });
    expect(pd.status).toBe(200);
    expect(pd.body.config).toEqual({ opaque: '********', enabled: false });
    const savedDyn = JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(dynCfg, 'utf8')));
    expect(savedDyn).toEqual({ opaque: 'real-opaque', enabled: false });
  });

  it('handles computed secret properties, sensitive parent propagation, and deep-object redaction fallback', async () => {
    const workDir = join(root, 'bot-secret-computed-ws');
    const botRoot = join(workDir, 'dshqqbot');
    const outDir = join(botRoot, '.qqbot-extensions', 'outbound');
    const cfgDir = join(botRoot, '.qqbot-extensions', '.state', 'ext-config');
    mkdirSync(outDir, { recursive: true });
    mkdirSync(cfgDir, { recursive: true });

    // 1. 静态字符串计算属性 `["secret"]: true` + 敏感父键对象/数组传播 + 超深对象（>32 层）安全回退
    writeFileSync(join(outDir, 'computed_demo.mjs'), [
      'export const qqbotSettingsPage = {',
      '  title: "Computed Demo",',
      '  schema: [',
      '    { key: "credential", ["secret"]: true },',
      '    { key: "label", type: "string" },',
      '  ],',
      '};',
      'export default async function () {}',
    ].join('\n'), 'utf8');

    // 构造 36 层嵌套对象，叶子含明文
    let deep: Record<string, unknown> = { leaf: 'ultra-deep-plaintext' };
    for (let i = 0; i < 36; i++) deep = { nested: deep };

    const compCfg = join(cfgDir, 'computed_demo.json');
    writeFileSync(compCfg, JSON.stringify({
      credential: 'sk-computed-1',
      label: 'keep-plain',
      token: { value: 'raw-token-obj', items: ['raw-token-arr', { inner: 'raw-token-inner' }] },
      deepWrap: deep,
    }, null, 2), 'utf8');

    const gc = await request(
      'GET',
      `/api/qqbot-settings/ext-config?id=computed_demo&scope=data&dataRoot=${encodeURIComponent(botRoot)}`,
    );
    expect(gc.status).toBe(200);
    expect(gc.body.config.credential).toBe('********');
    expect(gc.body.config.label).toBe('keep-plain');
    expect(gc.body.config.token).toEqual({
      value: '********',
      items: ['********', { inner: '********' }],
    });
    // 超深子树绝不泄露明文
    expect(JSON.stringify(gc.body.config.deepWrap)).not.toContain('ultra-deep-plaintext');
    expect(JSON.stringify(gc.body.config.deepWrap)).toContain('********');

    // 回传敏感父键内部掩码与普通字段修改：真值全部保留
    const pc = await request('POST', '/api/qqbot-settings/ext-config', {
      id: 'computed_demo',
      scope: 'data',
      dataRoot: botRoot,
      patch: {
        credential: '********',
        label: 'updated-plain',
        token: { value: '********', items: ['********', { inner: '********' }] },
        deepWrap: gc.body.config.deepWrap,
      },
    });
    expect(pc.status).toBe(200);
    expect(pc.body.config.credential).toBe('********');
    expect(pc.body.config.token).toEqual({
      value: '********',
      items: ['********', { inner: '********' }],
    });
    const savedComp = JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(compCfg, 'utf8')));
    expect(savedComp.credential).toBe('sk-computed-1');
    expect(savedComp.label).toBe('updated-plain');
    expect(savedComp.token).toEqual({
      value: 'raw-token-obj',
      items: ['raw-token-arr', { inner: 'raw-token-inner' }],
    });
    expect(JSON.stringify(savedComp.deepWrap)).toContain('ultra-deep-plaintext');

    // 2. 动态计算属性名 `[K]: true` 触发保守脱敏（GET/POST 均不泄明文）
    writeFileSync(join(outDir, 'dyn_comp.mjs'), [
      'const K = "secret";',
      'export const qqbotSettingsPage = { schema: [{ key: "hiddenVal", [K]: true }] };',
      'export default async function () {}',
    ].join('\n'), 'utf8');
    const dcCfg = join(cfgDir, 'dyn_comp.json');
    writeFileSync(dcCfg, JSON.stringify({ hiddenVal: 'top-secret', flag: true }, null, 2), 'utf8');
    const gdc = await request(
      'GET',
      `/api/qqbot-settings/ext-config?id=dyn_comp&scope=data&dataRoot=${encodeURIComponent(botRoot)}`,
    );
    expect(gdc.status).toBe(200);
    expect(gdc.body.config).toEqual({ hiddenVal: '********', flag: true });
  });
});
