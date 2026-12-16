import { afterEach, describe, expect, it, vi } from 'vitest';
import { GroupAdminClient, parseRetryAfterMs, computeRetryBackoffMs } from './group-admin.js';

function createClient(): GroupAdminClient {
  return new GroupAdminClient({
    appId: 'test-app',
    appSecret: 'test-secret',
    featureOverrides: { apiCall: true },
  } as never);
}

describe('parseRetryAfterMs & computeRetryBackoffMs', () => {
  it('解析数字秒数并限制上限 30s', () => {
    expect(parseRetryAfterMs('2')).toBe(2000);
    expect(parseRetryAfterMs('0')).toBe(0);
    expect(parseRetryAfterMs('120')).toBe(30_000);
    expect(parseRetryAfterMs('')).toBeUndefined();
    expect(parseRetryAfterMs(null)).toBeUndefined();
  });

  it('解析 HTTP-date 格式的 Retry-After', () => {
    const now = 1_700_000_000_000;
    const future = new Date(now + 4000).toUTCString();
    expect(parseRetryAfterMs(future, now)).toBe(4000);
  });

  it('Retry-After 优先于指数退避（1s/2s/4s）', () => {
    expect(computeRetryBackoffMs(0, 3000)).toBe(3000);
    expect(computeRetryBackoffMs(0, undefined)).toBe(1000);
    expect(computeRetryBackoffMs(1, undefined)).toBe(2000);
    expect(computeRetryBackoffMs(2, undefined)).toBe(4000);
  });
});

describe('GroupAdminClient 429/5xx 重试与 API v2 新能力', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('GET 遇 429 + Retry-After: 0 后自动重试并成功', async () => {
    let bizCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      if (String(url).includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'tk', expires_in: 7200 }), { status: 200 });
      }
      bizCalls += 1;
      if (bizCalls === 1) {
        return new Response(JSON.stringify({ code: 429, message: 'rate limited' }), {
          status: 429,
          headers: { 'retry-after': '0' },
        });
      }
      return new Response(JSON.stringify({ ok_data: 42 }), { status: 200 });
    }));

    const client = createClient();
    const r = await client.apiCall('GET', '/v2/groups/g1/bot_state');
    expect(r.ok).toBe(true);
    expect(bizCalls).toBe(2);
  });

  it('非幂等 POST（无 msg_seq）遇 503 不重试；带 msg_seq 的 POST 允许重试', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      if (String(url).includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'tk', expires_in: 7200 }), { status: 200 });
      }
      calls += 1;
      return new Response(JSON.stringify({ message: 'unavailable' }), {
        status: 503,
        headers: { 'retry-after': '0' },
      });
    }));

    const client = createClient();
    const r1 = await client.apiCall('POST', '/v2/groups/g1/messages', { content: 'hi' });
    expect(r1.ok).toBe(false);
    expect(calls).toBe(1);

    calls = 0;
    const r2 = await client.apiCall('POST', '/v2/groups/g1/messages', { content: 'hi', msg_seq: 1 });
    expect(r2.ok).toBe(false);
    expect(calls).toBe(4); // 首次 + 3 次重试
  });

  it('TokenCache 遇 503 自动重试取 token', async () => {
    let tkCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      if (String(url).includes('getAppAccessToken')) {
        tkCalls += 1;
        if (tkCalls === 1) {
          return new Response('busy', { status: 503, headers: { 'retry-after': '0' } });
        }
        return new Response(JSON.stringify({ access_token: 'tk2', expires_in: 7200 }), { status: 200 });
      }
      return new Response(JSON.stringify({ member_role: 'admin' }), { status: 200 });
    }));

    const client = createClient();
    const state = await client.getBotState('G_ADMIN');
    expect(tkCalls).toBe(2);
    expect(state.ok).toBe(true);
    if (state.ok) expect(state.data.member_role).toBe('admin');
  });

  it('getBotState 缓存 + peekBotState 命中 + force 刷新', async () => {
    let stateCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      if (String(url).includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'tk', expires_in: 7200 }), { status: 200 });
      }
      stateCalls += 1;
      return new Response(
        JSON.stringify({ member_role: stateCalls === 1 ? 'member' : 'admin', allow_proactive_msg: true }),
        { status: 200 },
      );
    }));

    const client = createClient();
    expect(client.peekBotState('G1')).toBeUndefined();
    const s1 = await client.getBotState('G1');
    expect(s1.ok).toBe(true);
    if (s1.ok) expect(s1.data.member_role).toBe('member');
    expect(client.peekBotState('G1')?.member_role).toBe('member');
    // 命中缓存不再发请求
    await client.getBotState('G1');
    expect(stateCalls).toBe(1);
    // force 刷新
    const s2 = await client.getBotState('G1', { force: true });
    expect(s2.ok).toBe(true);
    if (s2.ok) expect(s2.data.member_role).toBe('admin');
    expect(stateCalls).toBe(2);
  });

  it('ackInteraction 自动剥离 INTERACTION_CREATE: 前缀并发送 PUT + code', async () => {
    let capturedUrl = '';
    let capturedMethod = '';
    let capturedBody = '';
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'tk', expires_in: 7200 }), { status: 200 });
      }
      capturedUrl = String(url);
      capturedMethod = String(init?.method ?? '');
      capturedBody = String(init?.body ?? '');
      return new Response('{}', { status: 200 });
    }));

    const client = createClient();
    const r = await client.ackInteraction('INTERACTION_CREATE:abc_123', 4);
    expect(r.ok).toBe(true);
    expect(capturedMethod).toBe('PUT');
    expect(capturedUrl).toContain('/interactions/abc_123');
    expect(capturedUrl).not.toContain('INTERACTION_CREATE');
    expect(JSON.parse(capturedBody)).toEqual({ code: 4 });
  });

  it('sendC2cInputNotify 发送 msg_type=6 且限制 input_second 在 1..60', async () => {
    let capturedUrl = '';
    let capturedBody: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'tk', expires_in: 7200 }), { status: 200 });
      }
      capturedUrl = String(url);
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response('{}', { status: 200 });
    }));

    const client = createClient();
    const r = await client.sendC2cInputNotify('USER_1', 99, 'MSG_1');
    expect(r.ok).toBe(true);
    expect(capturedUrl).toContain('/v2/users/USER_1/messages');
    expect(capturedBody).toMatchObject({
      msg_type: 6,
      input_notify: { input_type: 1, input_second: 60 },
      msg_id: 'MSG_1',
    });
    expect(typeof capturedBody.msg_seq).toBe('number');
  });

  it('getBotState 失败（如 11253）进入负缓存冷却，不重复请求；force=true 可显式重试', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      if (String(url).includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'tk', expires_in: 7200 }), { status: 200 });
      }
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ code: 11253, message: 'no permission' }), { status: 403 });
      }
      return new Response(JSON.stringify({ member_role: 'member' }), { status: 200 });
    }));

    const client = createClient();
    const r1 = await client.getBotState('G_DENIED');
    expect(r1.ok).toBe(false);
    expect(calls).toBe(1);
    expect(client.peekBotState('G_DENIED')).toBeUndefined();

    // 冷却期内再次调用不发网络请求
    const r2 = await client.getBotState('G_DENIED');
    expect(r2.ok).toBe(false);
    expect(calls).toBe(1);

    // force=true 绕过冷却显式重试
    const r3 = await client.getBotState('G_DENIED', { force: true });
    expect(r3.ok).toBe(true);
    expect(calls).toBe(2);
  });

  it('ackInteraction 遇 503 不做长时间退避重试（仅请求一次）', async () => {
    let ackCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      if (String(url).includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'tk', expires_in: 7200 }), { status: 200 });
      }
      ackCalls += 1;
      return new Response('unavailable', { status: 503, headers: { 'retry-after': '0' } });
    }));

    const client = createClient();
    const r = await client.ackInteraction('INTERACTION_CREATE:ix1', 3);
    expect(r.ok).toBe(false);
    expect(ackCalls).toBe(1);
  });

  it('getBotState 旧请求晚于 force 刷新返回时，不覆盖最新缓存结果', async () => {
    let resolveOld!: (res: Response) => void;
    let callNo = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      if (String(url).includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'tk', expires_in: 7200 }), { status: 200 });
      }
      callNo += 1;
      if (callNo === 1) {
        return await new Promise<Response>((r) => { resolveOld = r; });
      }
      return new Response(JSON.stringify({ member_role: 'admin' }), { status: 200 });
    }));

    const client = createClient();
    const oldReq = client.getBotState('G_RACE');
    // 等待 oldReq 发出业务 fetch
    await vi.waitFor(() => expect(callNo).toBe(1));
    // 并发发起 force 刷新并先成功
    const freshRes = await client.getBotState('G_RACE', { force: true });
    expect(freshRes.ok).toBe(true);
    expect(client.peekBotState('G_RACE')?.member_role).toBe('admin');

    // 旧请求此时才返回 11253 失败 → 不得覆盖最新成功缓存
    resolveOld(new Response(JSON.stringify({ code: 11253, message: 'old error' }), { status: 403 }));
    await oldReq;
    expect(client.peekBotState('G_RACE')?.member_role).toBe('admin');
  });

  it('ackInteraction 2.5s 总预算覆盖令牌重试等待，超时立即返回 TIMEOUT 供兜底', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
        if (String(url).includes('getAppAccessToken')) {
          // 令牌接口返回 503 + Retry-After: 5，超过互动确认期限
          return new Response('busy', { status: 503, headers: { 'retry-after': '5' } });
        }
        return new Response('{}', { status: 200 });
      }));

      const client = createClient();
      const ackPromise = client.ackInteraction('INTERACTION_CREATE:ix_deadline', 4);
      await vi.advanceTimersByTimeAsync(2600);
      const res = await ackPromise;
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.err.code).toBe('TIMEOUT');
    } finally {
      vi.useRealTimers();
    }
  });

  it('probeDeveloperHighQuota：owner_openid 命中群主仅 1 次请求；非群主再查 members 命中 admin；11253 全端点冷却不重复打', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'tk', expires_in: 7200 }), { status: 200 });
      }
      urls.push(u);
      if (u.includes('/v2/groups/G_OWNER/info')) {
        return new Response(JSON.stringify({ owner_openid: 'DEV_OPENID' }), { status: 200 });
      }
      if (u.includes('/v2/groups/G_ADMIN/info')) {
        return new Response(JSON.stringify({ owner_openid: 'OTHER_OWNER' }), { status: 200 });
      }
      if (u.includes('/v2/groups/G_ADMIN/members/DEV_OPENID')) {
        return new Response(JSON.stringify({ member_role: 'admin' }), { status: 200 });
      }
      if (u.includes('/v2/groups/G_DENY1/info') || u.includes('/v2/groups/G_DENY2/info')) {
        return new Response(JSON.stringify({ owner_openid: 'OTHER_OWNER' }), { status: 200 });
      }
      if (u.includes('/members/DEV_OPENID')) {
        return new Response(JSON.stringify({ code: 11253, message: 'no permission' }), { status: 403 });
      }
      return new Response('{}', { status: 200 });
    }));

    const client = createClient();

    // ① 命中 owner_openid：仅请求 /info 一次，不打 /members
    expect(await client.probeDeveloperHighQuota('G_OWNER', 'DEV_OPENID')).toBe(true);
    expect(client.peekDeveloperHighQuota('G_OWNER', 'DEV_OPENID')).toBe(true);
    expect(urls.filter((u) => u.includes('G_OWNER'))).toHaveLength(1);

    // 命中缓存不再请求
    expect(await client.probeDeveloperHighQuota('G_OWNER', 'DEV_OPENID')).toBe(true);
    expect(urls.filter((u) => u.includes('G_OWNER'))).toHaveLength(1);

    // ② 非群主 → 查 /members 命中 admin
    expect(await client.probeDeveloperHighQuota('G_ADMIN', 'DEV_OPENID')).toBe(true);
    expect(client.peekDeveloperHighQuota('G_ADMIN', 'DEV_OPENID')).toBe(true);
    expect(urls.some((u) => u.includes('/v2/groups/G_ADMIN/members/DEV_OPENID'))).toBe(true);

    // ③ /members 返回 11253 → 端点级冷却生效，换另一个群不再打 /members
    expect(await client.probeDeveloperHighQuota('G_DENY1', 'DEV_OPENID')).toBe(false);
    const memberCallsAfterDeny1 = urls.filter((u) => u.includes('/members/')).length;
    expect(await client.probeDeveloperHighQuota('G_DENY2', 'DEV_OPENID')).toBe(false);
    expect(urls.filter((u) => u.includes('/members/')).length).toBe(memberCallsAfterDeny1);
  });

  it('invalidateDeveloperHighQuota 与 invalidateBotState 立即清缓存并拦截在途旧请求写回', async () => {
    let resolveBotState!: (res: Response) => void;
    let resolveDevInfo!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'tk', expires_in: 7200 }), { status: 200 });
      }
      if (u.includes('/bot_state')) {
        return await new Promise<Response>((r) => { resolveBotState = r; });
      }
      if (u.includes('/v2/groups/G_INV/info')) {
        return await new Promise<Response>((r) => { resolveDevInfo = r; });
      }
      return new Response('{}', { status: 200 });
    }));

    const client = createClient();
    const pState = client.getBotState('G_INV');
    const pDev = client.probeDeveloperHighQuota('G_INV', 'DEV_1');
    await vi.waitFor(() => {
      expect(typeof resolveBotState).toBe('function');
      expect(typeof resolveDevInfo).toBe('function');
    });

    // 在途期间角色变化事件触发失效
    client.invalidateBotState('G_INV');
    client.invalidateDeveloperHighQuota('G_INV');

    // 旧响应随后到达 → 不得回写缓存
    resolveBotState(new Response(JSON.stringify({ member_role: 'admin' }), { status: 200 }));
    resolveDevInfo(new Response(JSON.stringify({ owner_openid: 'DEV_1' }), { status: 200 }));
    await Promise.all([pState, pDev]);

    expect(client.peekBotState('G_INV')).toBeUndefined();
    expect(client.peekDeveloperHighQuota('G_INV', 'DEV_1')).toBeUndefined();
  });

  it('invalidate 同步清除 inflight：在途未返回时发起新查询直接发新请求，不复用变更前陈旧请求', async () => {
    let resolveOldInfo!: (res: Response) => void;
    let infoCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'tk', expires_in: 7200 }), { status: 200 });
      }
      if (u.includes('/v2/groups/G_IF/info')) {
        infoCalls += 1;
        if (infoCalls === 1) return await new Promise<Response>((r) => { resolveOldInfo = r; });
        return new Response(JSON.stringify({ owner_openid: 'DEV_IF' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }));

    const client = createClient();
    const pOld = client.probeDeveloperHighQuota('G_IF', 'DEV_IF');
    await vi.waitFor(() => expect(infoCalls).toBe(1));

    // 角色变化事件到达 → 清缓存与 inflight
    client.invalidateDeveloperHighQuota('G_IF');

    // 新查询不应附着在旧 pOld 上，而是立即发出第 2 次请求并写入新缓存
    const fresh = await client.probeDeveloperHighQuota('G_IF', 'DEV_IF');
    expect(infoCalls).toBe(2);
    expect(fresh).toBe(true);
    expect(client.peekDeveloperHighQuota('G_IF', 'DEV_IF')).toBe(true);

    // 旧请求最后才返回 → 不得覆盖新缓存
    resolveOldInfo(new Response(JSON.stringify({ owner_openid: 'OTHER' }), { status: 200 }));
    await pOld;
    expect(client.peekDeveloperHighQuota('G_IF', 'DEV_IF')).toBe(true);
  });

  it('/info 返回他人群主但 /members 瞬时失败时仅缓存 60 秒（非 10 分钟），61 秒后重新探测可恢复', async () => {
    vi.useFakeTimers();
    try {
      let memCalls = 0;
      vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
        const u = String(url);
        if (u.includes('getAppAccessToken')) {
          return new Response(JSON.stringify({ access_token: 'tk', expires_in: 7200 }), { status: 200 });
        }
        if (u.includes('/v2/groups/G_TMP/info')) {
          return new Response(JSON.stringify({ owner_openid: 'OTHER_OWNER' }), { status: 200 });
        }
        if (u.includes('/v2/groups/G_TMP/members/DEV_ADMIN')) {
          memCalls += 1;
          if (memCalls === 1) {
            // 非 11253 的瞬时失败（400/业务错误不走重试直接返回失败）
            return new Response(JSON.stringify({ code: 500001, message: 'temp error' }), { status: 500 });
          }
          return new Response(JSON.stringify({ member_role: 'admin' }), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      }));

      const client = createClient();
      expect(await client.probeDeveloperHighQuota('G_TMP', 'DEV_ADMIN')).toBe(false);
      // 30 秒仍在 60 秒临时负缓存期内
      await vi.advanceTimersByTimeAsync(30_000);
      expect(client.peekDeveloperHighQuota('G_TMP', 'DEV_ADMIN')).toBe(false);

      // 61 秒后临时负缓存过期（绝不是 10 分钟），重探成功拿到 admin → true
      await vi.advanceTimersByTimeAsync(31_000);
      expect(client.peekDeveloperHighQuota('G_TMP', 'DEV_ADMIN')).toBeUndefined();
      expect(await client.probeDeveloperHighQuota('G_TMP', 'DEV_ADMIN')).toBe(true);
      expect(client.peekDeveloperHighQuota('G_TMP', 'DEV_ADMIN')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('markDeveloperHighQuotaRejected 兜底降级：自动放宽被平台拒绝后立刻回落 false 并冷却 30 分钟，且阻止旧探测回写', async () => {
    vi.useFakeTimers();
    try {
      let infoCalls = 0;
      vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
        const u = String(url);
        if (u.includes('getAppAccessToken')) {
          return new Response(JSON.stringify({ access_token: 'tk', expires_in: 7200 }), { status: 200 });
        }
        infoCalls += 1;
        return new Response(JSON.stringify({ owner_openid: 'NOT_DEV_OWNER' }), { status: 200 });
      }));

      const client = createClient();
      expect(await client.probeDeveloperHighQuota('G_FALLBACK', 'NOT_DEV_OWNER')).toBe(true);
      expect(client.peekDeveloperHighQuota('G_FALLBACK', 'NOT_DEV_OWNER')).toBe(true);

      // 模拟第 6 条被动消息被平台以超限拒绝 → 立即降级回落 false
      client.markDeveloperHighQuotaRejected('G_FALLBACK', 'NOT_DEV_OWNER');
      expect(client.peekDeveloperHighQuota('G_FALLBACK', 'NOT_DEV_OWNER')).toBe(false);

      // 冷却 30 分钟内不再重探，始终返回 false
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(await client.probeDeveloperHighQuota('G_FALLBACK', 'NOT_DEV_OWNER')).toBe(false);
      expect(infoCalls).toBe(1);

      // 过 30 分钟后冷却到期，允许重新探测
      await vi.advanceTimersByTimeAsync(16 * 60_000);
      expect(client.peekDeveloperHighQuota('G_FALLBACK', 'NOT_DEV_OWNER')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('/members 返回 40011028（不在群）视为确凿负结果缓存 10 分钟；遇 429 触发 60 秒端点冷却', async () => {
    vi.useFakeTimers();
    try {
      let memCalls = 0;
      vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
        const u = String(url);
        if (u.includes('getAppAccessToken')) {
          return new Response(JSON.stringify({ access_token: 'tk', expires_in: 7200 }), { status: 200 });
        }
        if (u.includes('/info')) {
          return new Response(JSON.stringify({ owner_openid: 'OTHER' }), { status: 200 });
        }
        if (u.includes('/v2/groups/G_NOT_IN/members/')) {
          memCalls += 1;
          return new Response(JSON.stringify({ code: 40011028, message: 'member not found' }), { status: 404 });
        }
        if (u.includes('/members/')) {
          memCalls += 1;
          return new Response(JSON.stringify({ code: 429, message: 'rate limit' }), {
            status: 429,
            headers: { 'retry-after': '0' },
          });
        }
        return new Response('{}', { status: 200 });
      }));

      const client = createClient();
      // ① 40011028 缓存 10 分钟（5 分钟时仍命中 false，不会每 60s 重打）
      expect(await client.probeDeveloperHighQuota('G_NOT_IN', 'DEV_1')).toBe(false);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(client.peekDeveloperHighQuota('G_NOT_IN', 'DEV_1')).toBe(false);
      expect(memCalls).toBe(1);

      // ② /members 触发 429 后进入 60s 端点冷却，其它群不再继续打 /members
      const p429 = client.probeDeveloperHighQuota('G_RL1', 'DEV_1');
      await vi.runAllTimersAsync();
      expect(await p429).toBe(false);
      const callsAfter429 = memCalls;
      expect(await client.probeDeveloperHighQuota('G_RL2', 'DEV_1')).toBe(false);
      expect(memCalls).toBe(callsAfter429);
    } finally {
      vi.useRealTimers();
    }
  });

  it('11253 与 429 严格分离：群 B 不被 429 拖成 30 分钟负缓存，且迟到成功不清除更新的 429 冷却', async () => {
    vi.useFakeTimers();
    try {
      let resolveSlowB!: (res: Response) => void;
      let phase = 1;
      let memCallsG2 = 0;
      vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
        const u = String(url);
        if (u.includes('getAppAccessToken')) {
          return new Response(JSON.stringify({ access_token: 'tk', expires_in: 7200 }), { status: 200 });
        }
        if (u.includes('/v2/groups/G_SLOW_B/info')) {
          return await new Promise<Response>((r) => { resolveSlowB = r; });
        }
        if (u.includes('/v2/groups/G_RL_A/info')) {
          return new Response(JSON.stringify({ code: 429, message: 'rate limit' }), {
            status: 429,
            headers: { 'retry-after': '0' },
          });
        }
        if (u.includes('/v2/groups/G_AFTER_RL/info')) {
          return new Response(JSON.stringify({ owner_openid: 'DEV_OK' }), { status: 200 });
        }
        if (u.includes('/v2/groups/G_MIX1/info') || u.includes('/v2/groups/G_MIX2/info')) {
          return new Response(JSON.stringify({ code: 11253, message: 'no perm' }), { status: 403 });
        }
        if (u.includes('/v2/groups/G_MIX1/members/')) {
          return new Response(JSON.stringify({ code: 429, message: 'rate limit' }), {
            status: 429,
            headers: { 'retry-after': '0' },
          });
        }
        if (u.includes('/v2/groups/G_MIX2/members/')) {
          memCallsG2 += 1;
          return new Response(JSON.stringify({ member_role: phase >= 2 ? 'admin' : 'member' }), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      }));

      // ① 迟到的成功响应不得清除请求期间新增的 429 冷却
      const c1 = createClient();
      const pSlowB = c1.probeDeveloperHighQuota('G_SLOW_B', 'DEV_OK');
      await vi.waitFor(() => expect(typeof resolveSlowB).toBe('function'));
      const pRlA = c1.probeDeveloperHighQuota('G_RL_A', 'DEV_OK');
      await vi.runAllTimersAsync();
      await pRlA;
      // 此时 G_SLOW_B 才成功返回 → 不能清掉 G_RL_A 刚设的 60s 冷却
      resolveSlowB(new Response(JSON.stringify({ owner_openid: 'DEV_OK' }), { status: 200 }));
      expect(await pSlowB).toBe(true);
      // 立即探 G_AFTER_RL：/info 仍处于冷却期内被跳过
      expect(await c1.probeDeveloperHighQuota('G_AFTER_RL', 'DEV_OK')).toBe(false);

      // ② /info=11253 + /members=429 时，G_MIX2 只缓存 60s（非 30 分钟），冷却后能重新探测成功
      const c2 = createClient();
      const pMix1 = c2.probeDeveloperHighQuota('G_MIX1', 'DEV_X');
      await vi.runAllTimersAsync();
      expect(await pMix1).toBe(false);
      // 紧接着探 G_MIX2：/info 命中 11253 冷却，/members 命中 429 冷却 → 只缓 60s
      expect(await c2.probeDeveloperHighQuota('G_MIX2', 'DEV_X')).toBe(false);
      expect(memCallsG2).toBe(0);
      // 61 秒后 /members 冷却和 G_MIX2 负缓存都过期 → 再次探测命中 admin
      phase = 2;
      await vi.advanceTimersByTimeAsync(61_000);
      expect(await c2.probeDeveloperHighQuota('G_MIX2', 'DEV_X')).toBe(true);
      expect(memCallsG2).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
