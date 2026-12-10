/**
 * 4.3 验收：`GroupAdminClient` 的网络异常必须**收敛成 ApiResult**，不能往外抛。
 *
 * 回归背景（PR #134 第一版被审查抓到的 Major）：
 *   第一版给 `call()` 加了 `AbortSignal.timeout(15_000)`，但**没包 try/catch** ——
 *   超时/断网时 fetch 会 reject，而方法的契约是
 *   `@returns { ok:false, err:{ code, human } }`，所有调用方都只判 `if (!r.ok)`。
 *   于是网络一抖，整条链路直接炸。
 *
 * 另外盯住第二个坑：读正文用 `res.json().catch(() => ({}))` 会把**超时**吞成 `{}`，
 * 随后 `res.ok` 为真 ⇒ 返回 `ok:true`，而正文里的错误码根本没读到
 * （`broadcast.ts` 会把它当成功、不再重试该目标）。现在改 `text()`，超时直接进 catch。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GroupAdminClient } from './group-admin.js';

function createClient(): GroupAdminClient {
  return new GroupAdminClient({
    appId: 'test-app',
    appSecret: 'test-secret',
    featureOverrides: { apiCall: true },
  } as never);
}

/** 造一个"取 token 成功、但业务请求超时"的 fetch */
function stubTimeoutFetch(): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
    const u = String(url);
    // 取 access_token 的请求正常返回
    if (u.includes('getAppAccessToken')) {
      return new Response(JSON.stringify({ access_token: 'tk', expires_in: 7200 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    // 业务请求：抛超时（等价于 AbortSignal.timeout 触发）
    const err = new Error('The operation was aborted due to timeout');
    (err as Error & { name: string }).name = 'TimeoutError';
    throw err;
  }));
}

describe('4.3 GroupAdminClient 网络异常收敛', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('请求超时 → 返回 ok:false + TIMEOUT，绝不抛异常', async () => {
    stubTimeoutFetch();
    const client = createClient();

    // ★ 核心断言①：不抛（能 await 到就是没抛）
    const r = await client.apiCall('GET', '/v2/groups/g1/members') as unknown as {
      ok: boolean; err?: { code: string };
    };

    // ★ 核心断言②：收敛成 ApiResult
    expect(r.ok).toBe(false);
    expect(r.err?.code).toBe('TIMEOUT');
  });

  it('普通网络错误 → 返回 ok:false + NETWORK_ERROR', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'tk', expires_in: 7200 }), { status: 200 });
      }
      throw new Error('getaddrinfo ENOTFOUND api.sgroup.qq.com');
    }));

    const client = createClient();
    const r = await client.apiCall('GET', '/v2/groups/g1/members') as unknown as {
      ok: boolean; err?: { code: string };
    };
    expect(r.ok).toBe(false);
    expect(r.err?.code).toBe('NETWORK_ERROR');
  });

  it('HTTP 200 但正文超时（读正文失败）→ 不能当成功', async () => {
    // 造一个"响应头已到、读正文时抛超时"的 Response
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'tk', expires_in: 7200 }), { status: 200 });
      }
      return {
        ok: true,
        status: 200,
        // ★ 关键：text() 抛超时（原来 json().catch(() => ({})) 会吞成 {} → 误判成功）
        text: async () => {
          const err = new Error('body read aborted');
          (err as Error & { name: string }).name = 'TimeoutError';
          throw err;
        },
      } as unknown as Response;
    }));

    const client = createClient();
    const r = await client.apiCall('GET', '/v2/groups/g1/members') as unknown as {
      ok: boolean; err?: { code: string };
    };
    // ★ 核心断言：绝不能是 ok:true（否则 broadcast 会记成成功、不再重试）
    expect(r.ok).toBe(false);
    expect(r.err?.code).toBe('TIMEOUT');
  });
});
