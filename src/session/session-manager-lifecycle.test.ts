import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionManager } from './session-manager.js';

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

it('releases the eviction timer across repeated SessionManager initialization and shutdown', async () => {
  vi.useFakeTimers();
  mkdirSync('.tmp', { recursive: true });
  const root = mkdtempSync(resolve('.tmp/session-manager-lifecycle-'));
  type Args = ConstructorParameters<typeof SessionManager>;
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  try {
    for (let i = 0; i < 10; i++) {
      const manager = new SessionManager(
        {} as Args[0], {} as Args[1],
        { sessionIdleTimeout: 30 * 60_000, dataRoot: root } as Args[2], logger,
      );
      try {
        expect(vi.getTimerCount()).toBe(1);
      } finally {
        await manager.disposeAll();
      }
      await manager.disposeAll();
      expect(vi.getTimerCount()).toBe(0);
      expect(manager.size).toBe(0);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('findBySessionId / findByAgent prefer the record with highest lastActivity when multiple peers share a sessionId', async () => {
  mkdirSync('.tmp', { recursive: true });
  const root = mkdtempSync(resolve('.tmp/session-manager-freshest-'));
  type Args = ConstructorParameters<typeof SessionManager>;
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const manager = new SessionManager(
    {} as Args[0], {} as Args[1],
    { sessionIdleTimeout: 30 * 60_000, dataRoot: root } as Args[2], logger,
  );
  try {
    const sharedAgent = { id: 'agent-shared', cancel: vi.fn() } as never;
    const oldRec = {
      sessionKey: 'qqbot:app1:group:OLD_GROUP',
      sessionId: 'sid-shared',
      agent: sharedAgent,
      handle: { dispose: vi.fn(async () => {}) },
      scope: 'group',
      peerId: 'OLD_GROUP',
      lastActivity: 1000,
    };
    const newRec = {
      sessionKey: 'qqbot:app1:group:NEW_GROUP',
      sessionId: 'sid-shared',
      agent: sharedAgent,
      handle: { dispose: vi.fn(async () => {}) },
      scope: 'group',
      peerId: 'NEW_GROUP',
      lastActivity: 5000,
    };
    const sessions = (manager as unknown as { sessions: Map<string, unknown> }).sessions;
    // 旧群排在前面（模拟 warm-sessions 按文件顺序先加载旧群）
    sessions.set(oldRec.sessionKey, oldRec);
    sessions.set(newRec.sessionKey, newRec);

    expect(manager.findBySessionId('sid-shared')?.peerId).toBe('NEW_GROUP');
    expect(manager.findByAgent(sharedAgent)?.peerId).toBe('NEW_GROUP');

    // 当 OLD_GROUP 正处于活跃回合中，即使 NEW_GROUP 因非回合预热刷新了更高的 lastActivity，也必须锁定活跃回合
    (oldRec as { turnDispatched?: boolean }).turnDispatched = true;
    newRec.lastActivity = 9999;
    expect(manager.findBySessionId('sid-shared')?.peerId).toBe('OLD_GROUP');
    expect(manager.findByAgent(sharedAgent)?.peerId).toBe('OLD_GROUP');
  } finally {
    await manager.disposeAll();
    rmSync(root, { recursive: true, force: true });
  }
});
