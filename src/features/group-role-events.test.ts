import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendGroupMember } from './chat-ledger.js';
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

  it('GROUP_MEMBER_ROLE_CHANGE：失效双端缓存 + 静默注入群会话上下文（带昵称与权限快照）且不唤醒 LLM', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-role-ev-'));
    dirs.push(dir);
    appendGroupMember(dir, { ts: Date.now(), gid: 'G_ROLE', mid: 'M_TARGET', name: '哈基米' });
    appendGroupMember(dir, { ts: Date.now(), gid: 'G_ROLE', mid: 'M_OP', name: '做早饭' });
    await closeFileAsync(join(dir, 'group-members.jsonl'));

    const appended: unknown[] = [];
    const followup = vi.fn();
    const fakeAgent = {
      whenIdle: async () => undefined,
      followup,
      session: {
        // 满足 surface-guard（首节点 system/message）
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
      cwd: dir,
      sticker: { dataDir: dir },
      groupAdmin: { hubNotify: false },
    } as never;
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    const ok = await handleGroupMemberRoleChangeEvent(
      {
        group_openid: 'G_ROLE',
        member_openid: 'M_TARGET',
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
    // 失效两端缓存
    expect(invGaBot).toHaveBeenCalledWith('G_ROLE');
    expect(invGaDev).toHaveBeenCalledWith('G_ROLE');
    expect(invMediaBot).toHaveBeenCalledWith('G_ROLE');
    expect(invMediaDev).toHaveBeenCalledWith('G_ROLE');
    // 静默写入上下文，绝不触发 followup 唤醒；无 botState 缓存时也能明确告知 LLM 是「你（本机器人）」身份变更
    expect(followup).not.toHaveBeenCalled();
    expect(appended).toHaveLength(1);
    const text = JSON.stringify(appended[0]);
    expect(text).toContain('【机器人群内身份变更】你（本机器人，openid: M_TARGET）在本群的身份由 普通成员 变为 管理员（操作者: 做早饭(M_OP)）');
    expect(text).toContain('移除群成员=开');
    expect(text).toContain('@全体成员=关');
  });

  it('GROUP_BOT_PERMISSION_CHANGE & GROUP_BOT_RECV_SCOPE_CHANGE：失效缓存并静默注入上下文', async () => {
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
    const cfg = { cwd: dir, sticker: { dataDir: dir }, groupAdmin: { hubNotify: false } } as never;
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    expect(await handleGroupBotPermissionChangeEvent(
      {
        group_openid: 'G_PERM',
        op_member_openid: 'OP1',
        changes: [{ permission: 'recall_others_message', enabled: true }],
      },
      { config: cfg, logger, manager },
    )).toBe(true);

    expect(await handleGroupBotRecvScopeChangeEvent(
      {
        group_openid: 'G_PERM',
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

  it('机器人自身角色变更标注「本机器人」，且 Hub 群活跃会话已被回收时仍走 notifyGroupHub 恢复投递', async () => {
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
      // 模拟 Hub 群活跃记录已被空闲回收 → silentInjectGroupPeer 返回 'no-session'
      findByPeer: () => undefined,
      findBySessionId: () => undefined,
      findHostAgent: () => undefined,
      resumeHostAgent,
      // isHubPeerOf 通过确定性派生识别该群就是 Hub 群
      sessionIdFor: (sc: string, pid: string) => (sc === 'group' && pid === 'G_HUB' ? 'hub-sid-1' : 'other'),
    } as never;

    const cfg = {
      cwd: dir,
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
    expect(JSON.stringify(resumedInjected[0])).toContain('你（本机器人，openid: BOT_SELF_ID）');
  });

  it('无 botState 缓存且撤管理（无 admin_permissions）时，仍明确标注「你（本机器人）」', async () => {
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
    const manager = {
      groupAdmin: { peekBotState: () => undefined, invalidateBotState: vi.fn(), invalidateDeveloperHighQuota: vi.fn() },
      mediaApi: undefined,
      findByPeer: (sc: string, pid: string) => (sc === 'group' && pid === 'G_D' ? { agent: fakeAgent } : undefined),
      findBySessionId: () => undefined,
      sessionIdFor: () => 'sid-other',
    } as never;
    const cfg = { cwd: dir, sticker: { dataDir: dir }, groupAdmin: { hubNotify: false } } as never;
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
    expect(appended).toHaveLength(1);
    expect(JSON.stringify(appended[0])).toContain(
      '【机器人群内身份变更】你（本机器人，openid: 49C7A1D43E0018DF6F5E9DAB9C823E28）在本群的身份由 管理员 变为 普通成员（操作者: 做早饭(M_OP)）',
    );
  });
});
