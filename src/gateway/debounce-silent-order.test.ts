/**
 * debounce-silent-order.test.ts — 静默文件批次重排队复用已下载结果 + interject 不越过静默批次回归测试（2026-12-18）
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dlMock = vi.fn();
vi.mock('../transport/attachment.js', () => ({
  downloadFileAttachments: (...args: unknown[]) => dlMock(...args),
}));

import { debounceLayer } from './debounce.js';

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'qqbot-debounce-silent-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  dlMock.mockReset();
  vi.useRealTimers();
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('debounce 静默文件重排队与插话顺序守卫', () => {
  it('首次下载成功期间回合变忙触发重排队：复用首次已落盘文件（不再重下），且同 peer 的 interject 不越过静默文件批次', async () => {
    vi.useFakeTimers();
    const dataRoot = makeTmpDir();
    const savedFile = join(dataRoot, 'report.pdf');
    writeFileSync(savedFile, 'pdf-bytes', 'utf8');

    const appendedTexts: string[] = [];
    const injectCalls: unknown[] = [];
    const followupTexts: string[] = [];
    const rec: Record<string, unknown> = {
      sessionKey: 'qqbot:appOrd:c2c:U_ORD',
      sessionId: 'sid-ord-1',
      scope: 'c2c',
      peerId: 'U_ORD',
      turnActive: false,
      turnActiveAt: 0,
      turnDispatched: false,
      agent: {
        whenIdle: vi.fn(async () => {}),
        inject: vi.fn((m: unknown) => { injectCalls.push(m); }),
        followup: vi.fn((m: { content?: Array<{ text?: string }> }) => {
          followupTexts.push(String(m?.content?.[0]?.text ?? ''));
        }),
        session: {
          log: [{ type: 'system/message' }],
          append: vi.fn((_t: string, m: { content?: Array<{ text?: string }> }) => {
            appendedTexts.push(String(m?.content?.[0]?.text ?? ''));
            return { seq: 1 };
          }),
        },
      },
    };
    const mgr = {
      findByPeer: vi.fn(() => rec),
      getOrCreate: vi.fn(async () => rec),
      ensureChannelTools: vi.fn(async () => {}),
      ensureChannelContext: vi.fn(async () => {}),
      ensureGroupRules: vi.fn(async () => {}),
    } as never;
    const cfg = {
      appId: 'appOrd',
      dataRoot,
      behavior: { debounce: { enabled: true, silenceSec: 1, maxMsgs: 10, busySendMode: 'interject' } },
    } as never;
    const log = { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} };

    // 首次下载挂起，模拟下载期间 Web 回合启动；若被二次调用则故意失败，证明必须复用首次缓存
    let releaseFirstDownload!: () => void;
    const firstDlGate = new Promise<void>((r) => { releaseFirstDownload = r; });
    dlMock
      .mockImplementationOnce(async () => {
        await firstDlGate;
        return [{
          filename: 'report.pdf',
          url: 'https://cdn.example.com/report.pdf',
          localPath: savedFile,
          displayPath: savedFile,
          downloaded: true,
        }];
      })
      .mockImplementation(async () => {
        throw new Error('第二次下载故意失败：应当复用首次落盘结果');
      });

    let dispose: (() => void) | undefined;
    const mw = debounceLayer(cfg, mgr, log, new Map(), (fn) => { dispose = fn; });
    try {
      // 1. 发送带文件的静默消息
      await mw({
        message: {
          kind: 'c2c',
          senderId: 'U_ORD',
          senderName: '主人',
          content: '先发份报告',
          messageId: 'm-file-1',
          timestamp: new Date(Date.now()).toISOString(),
          attachments: [{ content_type: 'file', filename: 'report.pdf', url: 'https://cdn.example.com/report.pdf', size: 12 }],
        },
        state: { qqInboundSilentOnly: true, qqInboundSilentOnlyReason: '不唤醒AI' },
      } as never, async () => {});

      // 触发静默窗口 flush → 进入下载等待
      await vi.advanceTimersByTimeAsync(1100);
      expect(dlMock).toHaveBeenCalledTimes(1);

      // 2. 下载期间回合变忙（模拟 Web 直发回合启动），并且用户又发来一条普通消息（模式为 interject）
      rec.turnActive = true;
      rec.turnActiveAt = Date.now();
      rec.turnDispatched = true;

      await mw({
        message: {
          kind: 'c2c',
          senderId: 'U_ORD',
          senderName: '主人',
          content: '帮我看下上面那份报告',
          messageId: 'm-wake-2',
          timestamp: new Date(Date.now() + 200).toISOString(),
        },
        state: {},
      } as never, async () => {});

      // 推进普通窗口计时器：因为同 peer 有在途静默文件 flush，绝不能走 interjectBatch 越过静默文件！
      await vi.advanceTimersByTimeAsync(1100);
      expect(injectCalls).toHaveLength(0);

      // 3. 首次下载完成 → 发现回合仍忙 → 静默批次连同 preDownloadedByUrl 一起重排队
      releaseFirstDownload();
      await vi.advanceTimersByTimeAsync(50);
      expect(injectCalls).toHaveLength(0);
      expect(followupTexts).toHaveLength(0);

      // 4. 回合结束 → 合并后的窗口按序一次派发，复用首次已落盘文件路径（不触发失败的第二次下载）
      rec.turnActive = false;
      rec.turnDispatched = false;
      await vi.advanceTimersByTimeAsync(1500);
      vi.useRealTimers();
      await vi.waitFor(() => {
        expect(followupTexts).toHaveLength(1);
      }, { timeout: 5000 });

      expect(dlMock).toHaveBeenCalledTimes(1);
      expect(followupTexts[0]).toContain(savedFile);
      expect(followupTexts[0]).toContain('先发份报告');
      expect(followupTexts[0]).toContain('帮我看下上面那份报告');
      expect(followupTexts[0].indexOf('先发份报告')).toBeLessThan(followupTexts[0].indexOf('帮我看下上面那份报告'));
    } finally {
      dispose?.();
    }
  });

  it('同批次含已缓存文件 A 与新文件 B：B 下载抛错时保留 A 的已落盘路径、B 降级回原 URL', async () => {
    vi.useFakeTimers();
    const dataRoot = makeTmpDir();
    const savedA = join(dataRoot, 'cached-a.pdf');
    writeFileSync(savedA, 'pdf-a', 'utf8');

    const followupTexts: string[] = [];
    const rec: Record<string, unknown> = {
      sessionKey: 'qqbot:appOrd2:c2c:U_MIX',
      sessionId: 'sid-mix-1',
      scope: 'c2c',
      peerId: 'U_MIX',
      turnActive: false,
      turnActiveAt: 0,
      turnDispatched: false,
      agent: {
        whenIdle: vi.fn(async () => {}),
        inject: vi.fn(),
        followup: vi.fn((m: { content?: Array<{ text?: string }> }) => {
          followupTexts.push(String(m?.content?.[0]?.text ?? ''));
        }),
        session: { log: [{ type: 'system/message' }], append: vi.fn(() => ({ seq: 1 })) },
      },
    };
    const mgr = {
      findByPeer: vi.fn(() => rec),
      getOrCreate: vi.fn(async () => rec),
      ensureChannelTools: vi.fn(async () => {}),
      ensureChannelContext: vi.fn(async () => {}),
      ensureGroupRules: vi.fn(async () => {}),
    } as never;
    const cfg = {
      appId: 'appOrd2',
      dataRoot,
      behavior: { debounce: { enabled: true, silenceSec: 1, maxMsgs: 10, busySendMode: 'queue' } },
    } as never;
    const log = { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} };

    let releaseFirstDownload!: () => void;
    const firstDlGate = new Promise<void>((r) => { releaseFirstDownload = r; });
    dlMock
      .mockImplementationOnce(async () => {
        await firstDlGate;
        return [{
          filename: 'cached-a.pdf',
          url: 'https://cdn.example.com/a.pdf',
          localPath: savedA,
          displayPath: savedA,
          downloaded: true,
        }];
      })
      .mockImplementationOnce(async () => {
        throw new Error('EACCES: mkdir failed for file B');
      });

    let dispose: (() => void) | undefined;
    const mw = debounceLayer(cfg, mgr, log, new Map(), (fn) => { dispose = fn; });
    try {
      // 1. 先发静默文件 A
      await mw({
        message: {
          kind: 'c2c',
          senderId: 'U_MIX',
          senderName: '主人',
          content: '文件A',
          messageId: 'm-a-1',
          timestamp: new Date(Date.now()).toISOString(),
          attachments: [{ content_type: 'file', filename: 'cached-a.pdf', url: 'https://cdn.example.com/a.pdf', size: 10 }],
        },
        state: { qqInboundSilentOnly: true, qqInboundSilentOnlyReason: '不唤醒AI' },
      } as never, async () => {});

      await vi.advanceTimersByTimeAsync(1100);
      expect(dlMock).toHaveBeenCalledTimes(1);

      // 2. A 下载期间回合变忙，用户又发来带新文件 B 的普通唤醒消息
      rec.turnActive = true;
      rec.turnActiveAt = Date.now();
      rec.turnDispatched = true;

      await mw({
        message: {
          kind: 'c2c',
          senderId: 'U_MIX',
          senderName: '主人',
          content: '顺便看文件B',
          messageId: 'm-b-2',
          timestamp: new Date(Date.now() + 200).toISOString(),
          attachments: [{ content_type: 'file', filename: 'new-b.pdf', url: 'https://cdn.example.com/b.pdf', size: 20 }],
        },
        state: {},
      } as never, async () => {});

      // A 下载完成并因忙回合与 B 合并重排队
      releaseFirstDownload();
      await vi.advanceTimersByTimeAsync(50);

      // 3. 回合结束 → 重派发同一合并批次：A 命中缓存，仅对 B 调用 downloadFileAttachments 且抛错
      rec.turnActive = false;
      rec.turnDispatched = false;
      await vi.advanceTimersByTimeAsync(1500);
      vi.useRealTimers();
      await vi.waitFor(() => {
        expect(followupTexts).toHaveLength(1);
      }, { timeout: 5000 });

      expect(dlMock).toHaveBeenCalledTimes(2);
      // 第二次仅请求未缓存的新文件 B
      const secondCallAtts = dlMock.mock.calls[1][0] as Array<{ url?: string }>;
      expect(secondCallAtts).toHaveLength(1);
      expect(secondCallAtts[0].url).toBe('https://cdn.example.com/b.pdf');
      // 最终消息必须保留 A 的本地落盘路径，且 B 降级为原 URL（不丢失 A）
      expect(followupTexts[0]).toContain(savedA);
      expect(followupTexts[0]).toContain('https://cdn.example.com/b.pdf');
      expect(followupTexts[0].indexOf('文件A')).toBeLessThan(followupTexts[0].indexOf('顺便看文件B'));
    } finally {
      dispose?.();
    }
  });
});
