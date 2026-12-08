/**
 * PR #130（Batch 2 & context_compact summary）核心回归测试：
 *   1. normalizeKeep：null / '' / false / undefined 回落默认值 3，0 保持为 0；
 *   2. 摘要存储全生命周期：独立随机交付 ID（避免 Af/FA 碰撞）、sessionId 强隔离、
 *      同会话未交付 ready 合并、clearSessionCompactArtifacts 清理；
 *   3. contextless-trim keep:0：首节点 + 1 条消息可裁，但不自压唯一 compact-checkpoint；
 *   4. local-embed：resetAllEmbedders 清资产缓存、setLexicalFallback(false) 立即停报 lexical；
 *   5. vote.mjs：到期并发点击只结算一次、action=end 对到期未结算投票不误报「此前已结束」。
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  normalizeKeep,
  writeContextSummary,
  promoteContextSummary,
  readReadySummary,
  dropReadySummary,
  clearUnpromotedSummary,
  clearSessionCompactArtifacts,
  summaryFingerprint,
} from '../channel-tools.js';
import { trimHistoryForContextless } from './contextless-trim.js';
import {
  checkModelAssets,
  createLocalEmbedder,
  resetAllEmbedders,
  setLexicalFallback,
} from './local-embed.js';

describe('PR #130 · normalizeKeep 与上下文摘要生命周期', () => {
  it('normalizeKeep：null / 空串 / false / undefined 回落默认值，0 原样保留', () => {
    expect(normalizeKeep(undefined, 3)).toBe(3);
    expect(normalizeKeep(null, 3)).toBe(3);
    expect(normalizeKeep('', 3)).toBe(3);
    expect(normalizeKeep('   ', 3)).toBe(3);
    expect(normalizeKeep(false, 3)).toBe(3);
    expect(normalizeKeep(true, 3)).toBe(3);
    expect(normalizeKeep(NaN, 3)).toBe(3);
    expect(normalizeKeep(0, 3)).toBe(0);
    expect(normalizeKeep('0', 3)).toBe(0);
    expect(normalizeKeep(5.9, 3)).toBe(5);
    expect(normalizeKeep(-2, 3)).toBe(0);
  });

  it('摘要带独立随机交付 ID（Af 与 FA 不碰撞）且严格按 sessionId 隔离', () => {
    // 确认 DJB2 指纹确实会碰撞，说明必须用独立随机 ID
    expect(summaryFingerprint('Af')).toBe(summaryFingerprint('FA'));

    const root = mkdtempSync(join(tmpdir(), 'qbsum-'));
    const key = 'group:g1';

    expect(writeContextSummary(root, key, 'Af', 'sess-A')).toBe(true);
    // 别的会话不能提升 sess-A 的摘要
    expect(promoteContextSummary(root, key, 'sess-B')).toBe(false);
    expect(promoteContextSummary(root, key, 'sess-A')).toBe(true);

    const rA = readReadySummary(root, key, 'sess-A');
    expect(rA?.text).toBe('Af');
    expect(rA?.id).toBeTruthy();

    // 历史会话 / 新会话 sess-B 读不到也不允许删 sess-A 的 ready 摘要
    expect(readReadySummary(root, key, 'sess-B')).toBeUndefined();
    dropReadySummary(root, key, 'sess-B');
    expect(readReadySummary(root, key, 'sess-A')?.id).toBe(rA?.id);

    // 同会话再次写入 FA 并提升（S1 尚未确认落库）→ 合并两份正文并换新交付 ID，S1 不丢失
    expect(writeContextSummary(root, key, 'FA', 'sess-A')).toBe(true);
    expect(promoteContextSummary(root, key, 'sess-A')).toBe(true);
    const merged = readReadySummary(root, key, 'sess-A');
    expect(merged?.text).toContain('Af');
    expect(merged?.text).toContain('FA');
    expect(merged?.id).not.toBe(rA?.id);

    // 确认交付后删除
    dropReadySummary(root, key, 'sess-A');
    expect(readReadySummary(root, key, 'sess-A')).toBeUndefined();
  });

  it('clearUnpromotedSummary 与 clearSessionCompactArtifacts 隔离不同会话', () => {
    const root = mkdtempSync(join(tmpdir(), 'qbsum-clr-'));
    const key = 'group:g2';
    expect(writeContextSummary(root, key, 'old-topic', 'sess-1')).toBe(true);
    // sess-2 不能误清 sess-1 的未提升摘要
    clearUnpromotedSummary(root, key, 'sess-2');
    expect(promoteContextSummary(root, key, 'sess-1')).toBe(true);
    expect(readReadySummary(root, key, 'sess-1')?.text).toBe('old-topic');

    // sess-1 换代清理只删 sess-1 的文件
    clearSessionCompactArtifacts(root, key, 'sess-1');
    expect(readReadySummary(root, key, 'sess-1')).toBeUndefined();
  });

  it('inlineSummary 原子提交单元与读失败/损坏文件不误删', () => {
    const root = mkdtempSync(join(tmpdir(), 'qbsum-inline-'));
    const key = 'group:g3';

    // inlineSummary = null 时明确不提升残留 .summary.txt
    expect(writeContextSummary(root, key, 'stale-legacy', 'sess-1')).toBe(true);
    expect(promoteContextSummary(root, key, 'sess-1', null)).toBe(false);
    expect(readReadySummary(root, key, 'sess-1')).toBeUndefined();

    // inlineSummary 有值时直接提升到 ready（无需独立 .summary.txt）
    expect(promoteContextSummary(root, key, 'sess-1', {
      id: 'id123456', sessionId: 'sess-1', text: 'inline-summary-A', at: Date.now(),
    })).toBe(true);
    expect(readReadySummary(root, key, 'sess-1')?.text).toBe('inline-summary-A');
    expect(readReadySummary(root, key, 'sess-1')?.id).toBe('id123456');

    // 文件损坏（无法确认 sessionId）时，带 expectSessionId 的 dropReadySummary 不允许误删
    const readyPath = join(root, '.qqbot', 'pending-compact', 'group_g3.summary.ready.txt');
    writeFileSync(readyPath, '{broken-json', 'utf8');
    dropReadySummary(root, key, 'sess-1');
    // 文件仍保留在盘上（未被当成"不存在/已匹配"删掉）
    expect(() => writeFileSync(readyPath, '{broken-json', { flag: 'r+' })).not.toThrow();
  });
});

describe('PR #130 · contextless-trim keep:0 边界（M2）', () => {
  function makeMockAgent(events: Array<{ type: string; data?: Record<string, unknown> }>) {
    const appended: Array<{ type: string; data: unknown }> = [];
    const nodes = events.map((_, i) => i);
    const session = {
      surface: { nodes },
      eventAt: (seq: number) => events[seq],
      append: (type: string, data: unknown) => {
        appended.push({ type, data });
        return events.length + appended.length;
      },
    };
    return { agent: { session }, appended };
  }

  it('首节点 + 正好 1 条普通消息在 keep=0 时可正常裁剪', async () => {
    const { agent, appended } = makeMockAgent([
      { type: 'user/message', data: { content: [{ type: 'text', text: 'node0' }] } },
      { type: 'user/message', data: { content: [{ type: 'text', text: 'hello' }] } },
    ]);
    const done = await trimHistoryForContextless(agent as never, 0);
    expect(done).toBe(true);
    expect(appended.some((e) => e.type === 'compaction/end')).toBe(true);
  });

  it('首节点 + 唯一 compact-checkpoint 在 keep=0 时不再自我重复压缩', async () => {
    const { agent, appended } = makeMockAgent([
      { type: 'user/message', data: { content: [{ type: 'text', text: 'node0' }] } },
      { type: 'user/message', data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '〔已省略 15 条〕' }] } },
    ]);
    const done = await trimHistoryForContextless(agent as never, 0);
    expect(done).toBe(false);
    expect(appended).toHaveLength(0);
  });
});

describe('PR #130 · local-embed 资产缓存与 lexicalFallback 状态切换（M7）', () => {
  it('resetAllEmbedders 同步清空 30s 资产负缓存，且关掉 lexicalFallback 后立即可见', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qbemb-'));
    // 首次检查：缺文件（写入 30s 负缓存）
    expect(checkModelAssets(dir).ok).toBe(false);

    // 补齐 3 个模型占位文件，不 reset 前 30s 缓存仍为 false
    mkdirSync(join(dir, 'onnx'), { recursive: true });
    writeFileSync(join(dir, 'onnx', 'model_quantized.onnx'), 'x');
    writeFileSync(join(dir, 'tokenizer.json'), '{}');
    writeFileSync(join(dir, 'config.json'), '{}');
    expect(checkModelAssets(dir).ok).toBe(false);

    // resetAllEmbedders 清空 assetsCache 后立刻检出齐全
    resetAllEmbedders();
    expect(checkModelAssets(dir).ok).toBe(true);

    // lexicalFallback 开启 → 降级到 lexical；关闭后 currentMode / status 不再误报 lexical
    const badDir = mkdtempSync(join(tmpdir(), 'qbemb-bad-'));
    setLexicalFallback(true);
    const emb = createLocalEmbedder({ modelDir: badDir });
    const v = await emb.embedQuery('你好');
    expect(Array.isArray(v)).toBe(true);
    expect(emb.currentMode()).toBe('lexical');

    setLexicalFallback(false);
    expect(emb.currentMode()).toBe('pending');
    expect(emb.status().mode).not.toBe('lexical');
    resetAllEmbedders();
  });
});

describe('PR #130 · vote.mjs 并发到点结算与 action=end 首次判定（M17）', () => {
  it('并发点击过期投票只播报/唤醒一次，且 action=end 对到期未结算不误报「此前已结束」', async () => {
    const modUrl = pathToFileURL(join(process.cwd(), 'examples', 'ext-tools', 'vote.mjs')).href;
    const voteTool = (await import(modUrl)).default;

    let stored: Record<string, unknown> = {
      seq: 1,
      votes: {
        V1: {
          id: 'V1',
          topic: '晚饭吃啥',
          options: ['面', '饭'],
          votes: {},
          createdAt: Date.now() - 60_000,
          endsAt: Date.now() - 1_000,
        },
        V2: {
          id: 'V2',
          topic: '明天干嘛',
          options: ['写代码', '摸鱼'],
          votes: {},
          createdAt: Date.now() - 60_000,
          endsAt: Date.now() - 1_000,
        },
      },
    };
    let mdCount = 0;
    let wakeCount = 0;
    const makeCtx = (openid: string) => ({
      performer: { openid },
      store: {
        load: () => JSON.parse(JSON.stringify(stored)),
        save: (d: Record<string, unknown>) => { stored = JSON.parse(JSON.stringify(d)); },
      },
      markdown: async () => {
        await new Promise((r) => setTimeout(r, 25));
        mdCount += 1;
        return true;
      },
      appendWake: async () => {
        await new Promise((r) => setTimeout(r, 25));
        wakeCount += 1;
        return true;
      },
    });

    // 两用户同时点过期投票 V1 → 只能结算播报 1 次
    await Promise.all([
      voteTool.onInteraction(makeCtx('u1'), { cardId: 'V1', buttonId: '0' }),
      voteTool.onInteraction(makeCtx('u2'), { cardId: 'V1', buttonId: '1' }),
    ]);
    expect(mdCount).toBe(1);
    expect(wakeCount).toBe(1);

    // action=end 对到期但尚未结算的 V2 → 应报告「已结束并结算」而非「此前已结束」
    const resEnd = await voteTool.run({ action: 'end', voteId: 'V2' }, makeCtx('owner'));
    expect(resEnd.ok).toBe(true);
    expect(resEnd.msg).toContain('已结束并结算');
    expect(resEnd.msg).not.toContain('此前已结束');
  });
});
