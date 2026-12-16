import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendGroupMember } from './chat-ledger.js';
import { loadBotSelf, saveBotSelf } from './bot-avatar.js';
import { closeFileAsync } from '../shared/async-append.js';
import {
  handleGroupBotPermissionChangeEvent,
  handleGroupBotRecvScopeChangeEvent,
  handleGroupMemberRoleChangeEvent,
} from './group-hub.js';

describe('2026-12-11 群身份/权限/收消息范围事件处理', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) {
      await closeFileAsync(join(d, 'group-members.jsonl'));
      try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('GROUP_MEMBER_ROLE_CHANGE（机器人自身）：失效双端缓存 + 静默注入「【你的身份变化】」+ 记住 bot-self.json 且不唤醒 LLM', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-role-ev-'));
    dirs.push(dir);
    appendGroupMember(dir, { ts: Date.now(), gid: 'G_ROLE', mid: 'M_OP', name: '做早饭' });
    await closeFileAsync(join(dir, 'group-members.jsonl'));

    const appended: unknown[] = [];
    const followup = vi.fn();
    const fakeAgent = {
      whenIdle: async () => undefined,
      followup,
      session: {
        log: [{ type: 'system/message', data: {} }],
        append: (_type: string, data: unknown) => { appended.push(data); },
      },
    };
    const invGaBot = vi.fn();
    const invGaDev = vi.fn();
    const invMediaBot = vi.fn();
    const invMediaDev = vi.fn();

    const manager = {
      groupAdmin: { invalidateBotState: invGaBot, invalidateDeveloperHighQuota: invGaDev },
      mediaApi: { invalidateBotState: invMediaBot, invalidateDeveloperHighQuota: invMediaDev },
      findByPeer: (sc: string, pid: string) => (sc === 'group' && pid === 'G_ROLE' ? { agent: fakeAgent } : undefined),
      findBySessionId: () => undefined,
      findHostAgent: () => undefined,
      resumeHostAgent: async () => undefined,
      sessionIdFor: () => 'sid-other',
    } as never;

    const cfg = {
      appId: '190001',
      cwd: dir,
      dataRoot: dir,
      sticker: { dataDir: dir },
      groupAdmin: { hubNotify: false },
    } as never;
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    const ok = await handleGroupMemberRoleChangeEvent(
      {
        group_openid: 'G_ROLE',
        member_openid: 'BOT_SELF_01',
        op_member_openid: 'M_OP',
        previous_member_role: 'member',
        member_role: 'admin',
        admin_permissions: [
          { permission: 'remove_member', group_authorized: true },
          { permission: 'at_all_members', group_authorized: false },
        ],
      },
      { config: cfg, logger, manager },
    );
    expect(ok).toBe(true);
    expect(invGaBot).toHaveBeenCalledWith('G_ROLE');
    expect(invGaDev).toHaveBeenCalledWith('G_ROLE');
    expect(invMediaBot).toHaveBeenCalledWith('G_ROLE');
    expect(invMediaDev).toHaveBeenCalledWith('G_ROLE');
    expect(followup).not.toHaveBeenCalled();
    expect(appended).toHaveLength(1);
    const text = JSON.stringify(appended[0]);
    expect(text).toContain('【你的身份变化】你在本群的身份由 普通成员 变为 管理员（操作者: 做早饭(M_OP)）');
    expect(text).toContain('移除群成员=开');
    expect(text).toContain('@全体成员=关');
    // 已顺手把自身 openid 记入 bot-self.json
    expect(loadBotSelf(dir).openid).toBe('BOT_SELF_01');
  });

  it('GROUP_MEMBER_ROLE_CHANGE（兼容其他群友）：已知机器人 openid 且与事件不同时，写群友名字', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-role-other-'));
    dirs.push(dir);
    saveBotSelf(dir, { openid: 'BOT_SELF_99', appId: '190002' });
    appendGroupMember(dir, { ts: Date.now(), gid: 'G_OTHER', mid: 'M_FRIEND', name: '哈基米' });
    appendGroupMember(dir, { ts: Date.now(), gid: 'G_OTHER', mid: 'M_OP', name: '做早饭' });
    await closeFileAsync(join(dir, 'group-members.jsonl'));

    const appended: unknown[] = [];
    const fakeAgent = {
      whenIdle: async () => undefined,
      session: {
        log: [{ type: 'system/message', data: {} }],
        append: (_type: string, data: unknown) => { appended.push(data); },
      },
    };
    const manager = {
      groupAdmin: { invalidateBotState: vi.fn(), invalidateDeveloperHighQuota: vi.fn() },
      mediaApi: undefined,
      findByPeer: (sc: string, pid: string) => (sc === 'group' && pid === 'G_OTHER' ? { agent: fakeAgent } : undefined),
      findBySessionId: () => undefined,
      sessionIdFor: () => 'sid-other',
    } as never;
    const cfg = { appId: '190002', cwd: dir, dataRoot: dir, sticker: { dataDir: dir }, groupAdmin: { hubNotify: false } } as never;
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    expect(await handleGroupMemberRoleChangeEvent(
      {
        group_openid: 'G_OTHER',
        member_openid: 'M_FRIEND',
        op_member_openid: 'M_OP',
        previous_member_role: 'member',
        member_role: 'admin',
      },
      { config: cfg, logger, manager },
    )).toBe(true);
    expect(appended).toHaveLength(1);
    expect(JSON.stringify(appended[0])).toContain('【群成员身份变更】哈基米(M_FRIEND) 由 普通成员 变为 管理员（操作者: 做早饭(M_OP)）');
  });

  it('无缓存且撤管理时按需拉一次 getBotState 识别机器人自身 openid 并落盘，写「【你的身份变化】」', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-role-demote-'));
    dirs.push(dir);
    appendGroupMember(dir, { ts: Date.now(), gid: 'G_D', mid: 'M_OP', name: '做早饭' });
    await closeFileAsync(join(dir, 'group-members.jsonl'));

    const appended: unknown[] = [];
    const fakeAgent = {
      whenIdle: async () => undefined,
      session: {
        log: [{ type: 'system/message', data: {} }],
        append: (_type: string, data: unknown) => { appended.push(data); },
      },
    };
    const getBotState = vi.fn(async () => ({
      ok: true as const,
      data: { member_openid: '49C7A1D43E0018DF6F5E9DAB9C823E28', member_role: 'member' },
    }));
    const manager = {
      groupAdmin: {
        peekBotState: () => undefined,
        getBotState,
        invalidateBotState: vi.fn(),
        invalidateDeveloperHighQuota: vi.fn(),
      },
      mediaApi: undefined,
      findByPeer: (sc: string, pid: string) => (sc === 'group' && pid === 'G_D' ? { agent: fakeAgent } : undefined),
      findBySessionId: () => undefined,
      sessionIdFor: () => 'sid-other',
    } as never;
    const cfg = { appId: '190003', cwd: dir, dataRoot: dir, sticker: { dataDir: dir }, groupAdmin: { hubNotify: false } } as never;
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    expect(await handleGroupMemberRoleChangeEvent(
      {
        group_openid: 'G_D',
        member_openid: '49C7A1D43E0018DF6F5E9DAB9C823E28',
        op_member_openid: 'M_OP',
        previous_member_role: 'admin',
        member_role: 'member',
      },
      { config: cfg, logger, manager },
    )).toBe(true);
    expect(getBotState).toHaveBeenCalledWith('G_D');
    expect(loadBotSelf(dir).openid).toBe('49C7A1D43E0018DF6F5E9DAB9C823E28');
    expect(appended).toHaveLength(1);
    expect(JSON.stringify(appended[0])).toContain(
      '【你的身份变化】你在本群的身份由 管理员 变为 普通成员（操作者: 做早饭(M_OP)）',
    );
  });

  it('GROUP_BOT_PERMISSION_CHANGE & GROUP_BOT_RECV_SCOPE_CHANGE：失效缓存、记住 bot_openid 并静默注入上下文', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-perm-ev-'));
    dirs.push(dir);
    const injected: unknown[] = [];
    const fakeAgent = {
      inject: (msg: unknown) => { injected.push(msg); },
    };
    const invBot = vi.fn();
    const manager = {
      groupAdmin: undefined,
      mediaApi: { invalidateBotState: invBot, invalidateDeveloperHighQuota: vi.fn() },
      findByPeer: (sc: string, pid: string) => (sc === 'group' && pid === 'G_PERM' ? { agent: fakeAgent } : undefined),
      findBySessionId: () => undefined,
      sessionIdFor: () => 'sid-other',
    } as never;
    const cfg = { appId: '190004', cwd: dir, dataRoot: dir, sticker: { dataDir: dir }, groupAdmin: { hubNotify: false } } as never;
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    expect(await handleGroupBotPermissionChangeEvent(
      {
        group_openid: 'G_PERM',
        bot_openid: 'BOT_PERM_ID',
        op_member_openid: 'OP1',
        changes: [{ permission: 'recall_others_message', enabled: true }],
      },
      { config: cfg, logger, manager },
    )).toBe(true);
    expect(loadBotSelf(dir).openid).toBe('BOT_PERM_ID');

    expect(await handleGroupBotRecvScopeChangeEvent(
      {
        group_openid: 'G_PERM',
        bot_openid: 'BOT_PERM_ID',
        op_member_openid: 'OP1',
        previous_recv_msg_setting: 'only_mention',
        recv_msg_setting: 'all',
      },
      { config: cfg, logger, manager },
    )).toBe(true);

    expect(invBot).toHaveBeenCalledTimes(2);
    expect(injected).toHaveLength(2);
    expect(JSON.stringify(injected[0])).toContain('撤回他人消息=开启');
    expect(JSON.stringify(injected[1])).toContain('由 仅 @ 机器人 变为 全部消息');
  });

  it('Hub 群活跃会话已被回收时仍走 notifyGroupHub 恢复投递', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-role-hub-'));
    dirs.push(dir);

    const resumedInjected: unknown[] = [];
    const resumedAgent = {
      inject: (msg: unknown) => { resumedInjected.push(msg); },
    };
    const resumeHostAgent = vi.fn(async () => ({ agent: resumedAgent }));

    const manager = {
      groupAdmin: {
        peekBotState: () => ({ member_openid: 'BOT_SELF_ID', member_role: 'member' }),
        invalidateBotState: vi.fn(),
        invalidateDeveloperHighQuota: vi.fn(),
      },
      mediaApi: undefined,
      findByPeer: () => undefined,
      findBySessionId: () => undefined,
      findHostAgent: () => undefined,
      resumeHostAgent,
      sessionIdFor: (sc: string, pid: string) => (sc === 'group' && pid === 'G_HUB' ? 'hub-sid-1' : 'other'),
    } as never;

    const cfg = {
      appId: '190005',
      cwd: dir,
      dataRoot: dir,
      sticker: { dataDir: dir },
      groupAdmin: { hubNotify: true, hubSessionId: 'hub-sid-1' },
    } as never;
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    const ok = await handleGroupMemberRoleChangeEvent(
      {
        group_openid: 'G_HUB',
        member_openid: 'BOT_SELF_ID',
        op_member_openid: 'OWNER_1',
        previous_member_role: 'member',
        member_role: 'admin',
      },
      { config: cfg, logger, manager },
    );
    expect(ok).toBe(true);
    expect(resumeHostAgent).toHaveBeenCalledWith('hub-sid-1');
    expect(resumedInjected).toHaveLength(1);
    expect(JSON.stringify(resumedInjected[0])).toContain('【你的身份变化】你在本群的身份由 普通成员 变为 管理员');
  });
});
