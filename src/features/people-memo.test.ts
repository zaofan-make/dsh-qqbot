/**
 * people-memo.test.ts — 小传写入的两处 2026-09-14 改动
 *   ① 节流放宽：一天一条 → **一天最多 3 条**（判断改内存计数，不再看文件 mtime）
 *   ② 支持**栏目前缀**归栏：「喜好：最近在玩 XX」→ 落到「喜好与雷区」那一栏；
 *      该栏已有一行则用"；"并进去（保持"每栏一行"的摘要形态）；不带前缀仍进「## 记事」
 */
import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appendMemoLine,
  bindMemoAlias,
  countWroteToday,
  deleteMemo,
  listMemos,
  readMemo,
  readMemoAliases,
  recallLines,
  resolveMemoKey,
} from './people-memo.js';

function freshRoot(): string {
  return mkdtempSync(join(tmpdir(), 'people-memo-'));
}

describe('小传：栏目前缀归栏', () => {
  it('带前缀 → 落进对应栏（新建小传也归栏）', () => {
    const root = freshRoot();
    const r = appendMemoLine(root, 'test-sec1', '喜好：最近在玩《时间勇者》', { name: '小明' });
    expect(r.ok).toBe(true);
    const text = readMemo(root, 'test-sec1') ?? '';
    expect(text).toContain('- 喜好与雷区：最近在玩《时间勇者》');
    expect(text).toContain('# 小明');
  });

  it('同栏再记 → 用"；"并进同一行（不新起一行）', () => {
    const root = freshRoot();
    appendMemoLine(root, 'test-sec2', '喜好：喜欢剧情向', { name: '小明', force: true });
    appendMemoLine(root, 'test-sec2', '喜好：不吃虐', { force: true });
    const text = readMemo(root, 'test-sec2') ?? '';
    const hits = text.split('\n').filter((l) => l.startsWith('- 喜好与雷区：'));
    expect(hits).toHaveLength(1);
    expect(hits[0]).toContain('喜欢剧情向；不吃虐');
  });

  it('不带前缀 → 进「## 记事」区（带日期）', () => {
    const root = freshRoot();
    appendMemoLine(root, 'test-sec3', '今天在群里发了张三花猫的图', { name: 'WATCHer' });
    const text = readMemo(root, 'test-sec3') ?? '';
    expect(text).toMatch(/## 记事\n- \d{4}-\d{2}-\d{2} 今天在群里发了张三花猫的图/);
  });

  it('栏名不认识 → 当普通记事处理（不误归栏）', () => {
    const root = freshRoot();
    appendMemoLine(root, 'test-sec4', '乱七八糟：这说明不了什么');
    const text = readMemo(root, 'test-sec4') ?? '';
    expect(text).toContain('乱七八糟：这说明不了什么');
    expect(text).not.toContain('- 乱七八糟：');
  });
});

describe('小传：一天最多 3 条（原为 1 条）', () => {
  it('第 4 条会被拒，且计数正确', () => {
    const root = freshRoot();
    const key = 'test-limit';
    for (let i = 1; i <= 3; i += 1) {
      expect(appendMemoLine(root, key, `第 ${i} 条事实`, { force: true }).ok).toBe(true);
    }
    const fourth = appendMemoLine(root, key, '第 4 条事实');
    expect(fourth.ok).toBe(false);
    expect(fourth.msg).toContain('一天最多 3 条');
    expect(countWroteToday(key)).toBe(3);
    expect(existsSync(join(root, '.qqbot', 'people', 'test-limit.md'))).toBe(true);
  });

  it('force 可越过节流（人工补记用）', () => {
    const root = freshRoot();
    const key = 'test-force';
    for (let i = 1; i <= 3; i += 1) appendMemoLine(root, key, `x${i}`);
    expect(appendMemoLine(root, key, '第 4 条(force)', { force: true }).ok).toBe(true);
    expect(readFileSync(join(root, '.qqbot', 'people', `${key}.md`), 'utf8')).toContain('第 4 条(force)');
  });
});

describe('小传：跨 appId 自动续接、别名表与防分裂', () => {
  it('换 appId 后按 # 标题（含括号备注）唯一匹配老小传，并写入 _aliases.json 持久化续接', async () => {
    const root = freshRoot();
    const oldId = 'E9020753E73AD84C10A79B6006E96C63';
    const newId = 'D73E2B9BFE14741DB259FBDDB9F70240';
    appendMemoLine(root, oldId, '喜好：爱吃早饭和炸鸡', { name: '做早饭（主人）', force: true });

    // 新 appId 下以新 openid + 昵称触发自动注入召回
    const r = await recallLines(root, newId, '今天吃啥', undefined, 2, {
      name: '做早饭',
      autoBind: true,
      isOwner: true,
    });
    expect(r.resolvedKey).toBe(oldId);
    expect(r.lines.some((l) => l.includes('爱吃早饭和炸鸡'))).toBe(true);
    expect(readMemoAliases(root)[newId]).toBe(oldId);

    // 即使后续对方改了昵称、或不传 name，仍可通过 _aliases.json 直接命中同一份老小传
    const r2 = await recallLines(root, newId, '你好', undefined, 2, { name: '换了个新马甲' });
    expect(r2.resolvedKey).toBe(oldId);
    expect(r2.lines.some((l) => l.includes('爱吃早饭和炸鸡'))).toBe(true);

    // 用新 openid 继续写入 → 追加到旧文件，不分裂出新文件
    const w = appendMemoLine(root, newId, '本事：会修插件', { name: '做早饭', force: true });
    expect(w.ok).toBe(true);
    expect(w.resolvedKey).toBe(oldId);
    expect(existsSync(join(root, '.qqbot', 'people', `${newId}.md`))).toBe(false);
    expect(readMemo(root, oldId)).toContain('会修插件');
  });

  it('老小传标题是裸 openid 时，借助历史 group-members.jsonl / affinity.json 也能 100% 续接并顺手修复标题', async () => {
    const root = freshRoot();
    const oldId = '3EF33DE93FBEB5453DDF47A37F67E90E';
    const newId = 'D73E2B9BFE14741DB259FBDDB9F70240';
    // 模拟历史遗留：标题写成了裸 openid，且还有一个 unknown.md 撞名文件
    appendMemoLine(root, oldId, '经历：指导猫猫测试小传', { name: oldId, force: true });
    writeFileSync(join(root, '.qqbot', 'people', 'unknown.md'), '# 做早饭\n\n## 记事\n- 2026-12-16 告白\n', 'utf8');
    // 历史台账记录了旧 ID 和新 ID 都是 做早饭
    const stickerDir = join(root, '表情包');
    mkdirSync(stickerDir, { recursive: true });
    writeFileSync(
      join(stickerDir, 'group-members.jsonl'),
      `${JSON.stringify({ ts: 1, gid: 'g1', mid: oldId, name: '做早饭' })}\n`
        + `${JSON.stringify({ ts: 2, gid: 'g2', mid: newId, name: '做早饭' })}\n`,
      'utf8',
    );

    // 不传 name，仅凭新 openid 经台账反查也能命中 oldId（且不被 unknown.md 干扰成歧义）
    const r = await recallLines(root, newId, '测试', undefined, 2, { stickerDir, autoBind: true });
    expect(r.resolvedKey).toBe(oldId);
    expect(r.lines.some((l) => l.includes('指导猫猫测试小传'))).toBe(true);

    // listMemos 能读出历史台账昵称
    const listed = listMemos(root, { stickerDir });
    const oldEntry = listed.find((x) => x.key === oldId);
    expect(oldEntry?.title).toBe('做早饭');

    // 再写一条时顺手把 `# <裸openid>` 标题升级为 `# 做早饭`
    appendMemoLine(root, newId, '喜好：喜欢猫猫', { name: '做早饭', stickerDir, force: true });
    const content = readMemo(root, oldId) ?? '';
    expect(content.startsWith('# 做早饭\n')).toBe(true);
    expect(content).toContain('喜欢猫猫');
  });

  it('两个不同的真实 ID 小传同名时绝不自动盲绑，返回 ambiguous 供人工/工具确认', () => {
    const root = freshRoot();
    const idA = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const idB = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
    const idC = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
    // 模拟已存在的两份同名老小传（例如两个不同群友后来改成同名）
    const pDir = join(root, '.qqbot', 'people');
    mkdirSync(pDir, { recursive: true });
    writeFileSync(join(pDir, `${idA}.md`), '# 重名君\n\n- 喜好与雷区：猫\n## 记事\n', 'utf8');
    writeFileSync(join(pDir, `${idB}.md`), '# 重名君\n\n- 喜好与雷区：狗\n## 记事\n', 'utf8');

    const res = resolveMemoKey(root, idC, { name: '重名君', autoBind: true });
    expect(res.exists).toBe(false);
    expect(res.ambiguous?.map((x) => x.key).sort()).toEqual([idA, idB]);
    expect(readMemoAliases(root)[idC]).toBeUndefined();

    // 手动 bind 后即可明确续接，删除目标时同步清理别名
    const b = bindMemoAlias(root, idC, idA);
    expect(b.ok).toBe(true);
    expect(readMemo(root, idC)).toContain('猫');

    const del = deleteMemo(root, idC);
    expect(del.ok).toBe(true);
    expect(existsSync(join(root, '.qqbot', 'people', `${idA}.md`))).toBe(false);
    expect(readMemoAliases(root)[idC]).toBeUndefined();
  });

  it('同群（相同 group_openid）内出现同名新人时绝不串绑老群友小传；换 appId 后新 group_openid 则正常续接', () => {
    const root = freshRoot();
    const idOld = '11111111111111111111111111111111';
    const idSameGroupOther = '22222222222222222222222222222222';
    const idNewApp = '33333333333333333333333333333333';
    const stickerDir = join(root, '表情包');
    mkdirSync(stickerDir, { recursive: true });
    writeFileSync(
      join(stickerDir, 'group-members.jsonl'),
      `${JSON.stringify({ ts: 1, gid: 'GID_OLD_APP', mid: idOld, name: '小明' })}\n`
        + `${JSON.stringify({ ts: 2, gid: 'GID_OLD_APP', mid: idSameGroupOther, name: '小明' })}\n`
        + `${JSON.stringify({ ts: 3, gid: 'GID_NEW_APP', mid: idNewApp, name: '小明' })}\n`,
      'utf8',
    );
    appendMemoLine(root, idOld, '喜好：喝咖啡', { name: '小明', stickerDir, groupId: 'GID_OLD_APP', force: true });

    // 同群另一个人也叫小明 → 绝不串绑，应独立建档
    const sameGrp = resolveMemoKey(root, idSameGroupOther, { name: '小明', stickerDir, groupId: 'GID_OLD_APP', autoBind: true });
    expect(sameGrp.exists).toBe(false);
    expect(readMemoAliases(root)[idSameGroupOther]).toBeUndefined();

    // 换了新 appId（新 gid）下的小明 → 正常唯一命中并自动续接
    const diffApp = resolveMemoKey(root, idNewApp, { name: '小明', stickerDir, groupId: 'GID_NEW_APP', autoBind: true });
    expect(diffApp.exists).toBe(true);
    expect(diffApp.resolvedKey).toBe(idOld);
    expect(readMemoAliases(root)[idNewApp]).toBe(idOld);
  });

  it('中文昵称兜底 key 不再被清空成 unknown.md', () => {
    const root = freshRoot();
    const r = appendMemoLine(root, '新来的中文群友', '喜好：喝奶茶', { name: '新来的中文群友', force: true });
    expect(r.ok).toBe(true);
    expect(existsSync(join(root, '.qqbot', 'people', '新来的中文群友.md'))).toBe(true);
    expect(existsSync(join(root, '.qqbot', 'people', 'unknown.md'))).toBe(false);
  });

  it('P0-1: <newId>.md 已先建档后再手动 bind（支持带 .md 后缀），自动合并条目并清理旧新文件', () => {
    const root = freshRoot();
    const oldId = '44444444444444444444444444444444';
    const newId = '55555555555555555555555555555555';
    appendMemoLine(root, oldId, '喜好：原老号爱喝茶', { name: '旧马甲', force: true });
    appendMemoLine(root, newId, '经历：换号且改名后先记了一条', { name: '全新马甲', force: true });
    expect(existsSync(join(root, '.qqbot', 'people', `${newId}.md`))).toBe(true);

    const b = bindMemoAlias(root, `${newId}.md`, `${oldId}.md`);
    expect(b.ok).toBe(true);
    expect(b.target).toBe(oldId);
    expect(b.mergedLines).toBeGreaterThanOrEqual(1);
    expect(existsSync(join(root, '.qqbot', 'people', `${newId}.md`))).toBe(false);

    const res = resolveMemoKey(root, newId);
    expect(res.matchedBy).toBe('alias');
    expect(res.resolvedKey).toBe(oldId);
    const merged = readMemo(root, newId) ?? '';
    expect(merged).toContain('原老号爱喝茶');
    expect(merged).toContain('换号且改名后先记了一条');
  });

  it('P1-3A: 已续接同群再出现第二位同名新人时，因已绑别名群集合已折叠到目标，绝不二次串绑', () => {
    const root = freshRoot();
    const oldId = '66666666666666666666666666666666';
    const newId1 = '77777777777777777777777777777777';
    const newId2 = '88888888888888888888888888888888';
    const stickerDir = join(root, '表情包');
    mkdirSync(stickerDir, { recursive: true });
    writeFileSync(
      join(stickerDir, 'group-members.jsonl'),
      `${JSON.stringify({ ts: 1, gid: 'GID_OLD', mid: oldId, name: '小明' })}\n`
        + `${JSON.stringify({ ts: 2, gid: 'GID_NEW', mid: newId1, name: '小明' })}\n`
        + `${JSON.stringify({ ts: 3, gid: 'GID_NEW', mid: newId2, name: '小明' })}\n`,
      'utf8',
    );
    appendMemoLine(root, oldId, '喜好：原小明爱猫', { name: '小明', stickerDir, groupId: 'GID_OLD', force: true });

    // 第一个新号在 GID_NEW 成功续接
    const r1 = resolveMemoKey(root, newId1, { name: '小明', stickerDir, groupId: 'GID_NEW', autoBind: true });
    expect(r1.exists).toBe(true);
    expect(r1.resolvedKey).toBe(oldId);

    // 同一新群 GID_NEW 里的第二位同名群友 newId2 → 必须被拦截，绝不能再绑到 oldId
    const r2 = resolveMemoKey(root, newId2, { name: '小明', stickerDir, groupId: 'GID_NEW', autoBind: true });
    expect(r2.exists).toBe(false);
    expect(readMemoAliases(root)[newId2]).toBeUndefined();
  });

  it('P1-5 + P2: 原型链键名（constructor/toString）、Windows 保留名（con.1/_ALIASES）及短数字昵称均安全处理', () => {
    const root = freshRoot();
    const oldId = '99999999999999999999999999999999';
    const stickerDir = join(root, '表情包');
    mkdirSync(stickerDir, { recursive: true });
    writeFileSync(
      join(stickerDir, 'group-members.jsonl'),
      `${JSON.stringify({ ts: 1, gid: 'G1', mid: oldId, name: '最早旧名' })}\n`
        + `${JSON.stringify({ ts: 2, gid: 'G1', mid: oldId, name: '37927' })}\n`,
      'utf8',
    );
    appendMemoLine(root, oldId, '喜好：测试短数字与最新昵称', { name: oldId, stickerDir, force: true });

    // 列表应取台账最新昵称 '37927'（而非最旧名，也不会把 5 位数字昵称当 ID 过滤掉）
    const listed = listMemos(root, { stickerDir });
    expect(listed.find((x) => x.key === oldId)?.title).toBe('37927');

    // constructor / toString 不命中 Object.prototype
    expect(resolveMemoKey(root, 'constructor').exists).toBe(false);
    expect(resolveMemoKey(root, 'toString').exists).toBe(false);

    // Windows 保留名（含 con.1）与大小写 _ALIASES 不会写出非法文件名
    expect(resolveMemoKey(root, 'con.1').resolvedKey).toBe('unknown');
    expect(resolveMemoKey(root, '_ALIASES').resolvedKey).toBe('unknown');

    // 英文普通昵称（Chocolate / Cinderella / Community）不被 Slack ID 正则误杀为平台 ID
    const engOld = '50505050505050505050505050505050';
    const engNew = '60606060606060606060606060606060';
    appendMemoLine(root, engOld, '喜好：甜食', { name: 'Chocolate', force: true });
    expect(resolveMemoKey(root, engNew, { name: 'Chocolate', autoBind: true }).resolvedKey).toBe(engOld);
    expect(resolveMemoKey(root, 'Chocolate').resolvedKey).toBe(engOld);
  });

  it('CR 回归：__proto__ 别名持久化、非列表自述无损合并、多跳别名清理、跨平台隔离、30s 冷却内同群实时防串绑与多字节截断', async () => {
    const root = freshRoot();
    const idA = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const idB = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
    const idC = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
    const pDir = join(root, '.qqbot', 'people');
    mkdirSync(pDir, { recursive: true });

    // 1) __proto__ 别名必须真实落盘并可解析
    appendMemoLine(root, idA, '喜好：猫', { name: '阿明', force: true });
    expect(bindMemoAlias(root, '__proto__', idA).ok).toBe(true);
    expect(resolveMemoKey(root, '__proto__').resolvedKey).toBe(idA);

    // 2) 非列表正文（仅 ## 原始自述 + 普通段落）在 bind 合并时无损保留，且按完整块去重（"我喜欢猫" 不被 "我喜欢猫头鹰" 吞掉）
    writeFileSync(join(pDir, `${idA}.md`), '# 阿明\n\n我喜欢猫头鹰\n\n- 喜好与雷区：猫\n', 'utf8');
    writeFileSync(join(pDir, `${idB}.md`), '# 新马甲\n\n我喜欢猫\n\n## 原始自述\n我是原文自述。\n', 'utf8');
    expect(bindMemoAlias(root, idB, idA).ok).toBe(true);
    const mergedA = readMemo(root, idA) ?? '';
    expect(mergedA).toContain('我喜欢猫头鹰');
    expect(mergedA).toContain('\n我喜欢猫\n');
    expect(mergedA).toContain('我是原文自述。');
    expect(existsSync(join(pDir, `${idB}.md`))).toBe(false);

    // 3) 跨平台非 QQ 主体（allowNameFallback=false）无论 ID 外形（ou_xxx / 1234567 / @alice:matrix.org）绝不读写同名 QQ 小传
    for (const foreignId of ['ou_12345678', '1234567', '@alice:matrix.org']) {
      const rForeign = resolveMemoKey(root, foreignId, { name: '阿明', autoBind: false, allowNameFallback: false });
      expect(rForeign.exists).toBe(false);
    }
    const larkWrite = appendMemoLine(root, 'ou_12345678', '经历：飞书用户', {
      name: '阿明',
      autoBind: false,
      allowNameFallback: false,
      force: true,
    });
    expect(larkWrite.resolvedKey).toBe('ou_12345678');
    expect(readMemo(root, idA)).not.toContain('飞书用户');

    // 3b) QQ 侧 deleteMemo（allowNameFallback 默认 true）凭未绑定新 QQ ID + 唯一昵称可命中并真正删除旧小传（deleted=true）
    const qqOldDel = '71717171717171717171717171717171';
    const qqNewDel = '81818181818181818181818181818181';
    appendMemoLine(root, qqOldDel, '喜好：可删测试', { name: '可删君', force: true });
    const delQq = deleteMemo(root, qqNewDel, { name: '可删君', allowNameFallback: true });
    expect(delQq.ok).toBe(true);
    expect(delQq.deleted).toBe(true);
    expect(existsSync(join(pDir, `${qqOldDel}.md`))).toBe(false);
    // 不存在的小传返回 deleted=false，防工具层误报已删除
    const delMiss = deleteMemo(root, qqNewDel, { name: '不存在的人' });
    expect(delMiss.deleted).toBe(false);

    // 4) 多跳别名（先手工构造 C→B→A）删除 A 时 C 和 B 全部清干净
    writeFileSync(join(pDir, '_aliases.json'), JSON.stringify({ version: 1, aliases: { [idB]: idA, [idC]: idB } }), 'utf8');
    expect(deleteMemo(root, idA).ok).toBe(true);
    const afterDel = readMemoAliases(root);
    expect(afterDel[idB]).toBeUndefined();
    expect(afterDel[idC]).toBeUndefined();

    // 5) 30s 冷却期内先缓存旧群，再绑定 B 到新群，紧接着同群同名 C 到达必须被拦截
    const oldId = '10101010101010101010101010101010';
    const newB = '20202020202020202020202020202020';
    const newC = '30303030303030303030303030303030';
    const stickerDir = join(root, '表情包');
    mkdirSync(stickerDir, { recursive: true });
    writeFileSync(join(stickerDir, 'group-members.jsonl'), `${JSON.stringify({ ts: 1, gid: 'G_OLD', mid: oldId, name: '小红' })}\n`, 'utf8');
    appendMemoLine(root, oldId, '喜好：草莓', { name: '小红', stickerDir, groupId: 'G_OLD', force: true });
    // 预热非空台账缓存
    listMemos(root, { stickerDir });
    const rb = resolveMemoKey(root, newB, { name: '小红', stickerDir, groupId: 'G_NEW_TTL', autoBind: true });
    expect(rb.resolvedKey).toBe(oldId);
    const rc = resolveMemoKey(root, newC, { name: '小红', stickerDir, groupId: 'G_NEW_TTL', autoBind: true });
    expect(rc.exists).toBe(false);
    // 即使在 30s 冷却期内走 deleteMemo（autoBind=false），同群不同 ID 也必须实时复核拦截，绝不误删原小传
    const delConflict = deleteMemo(root, newC, { name: '小红', stickerDir, groupId: 'G_NEW_TTL', allowNameFallback: true });
    expect(delConflict.deleted).toBe(false);
    expect(existsSync(join(pDir, `${oldId}.md`))).toBe(true);

    // 6) 60 个 emoji 昵称按 UTF-8 字节预算截断，不会抛 ENAMETOOLONG
    const emojiKey = '🐱'.repeat(60);
    const emojiRes = appendMemoLine(root, emojiKey, '喜好：小鱼干', { name: '猫猫', force: true });
    expect(emojiRes.ok).toBe(true);
    expect(Buffer.byteLength(emojiRes.resolvedKey ?? '', 'utf8')).toBeLessThanOrEqual(120);

    // 7) 段落向量缓存按嵌入器实例隔离
    const embId = '40404040404040404040404040404040';
    appendMemoLine(root, embId, '喜好：猫', { name: '测试员', force: true });
    appendMemoLine(root, embId, '经历：狗', { name: '测试员', force: true });
    appendMemoLine(root, embId, '雷区：雨', { name: '测试员', force: true });
    const emb1 = {
      modelDir: '/m1',
      available: () => true,
      currentMode: () => 'model' as const,
      embedQuery: async () => [1, 0],
      embedPassages: async (ts: string[]) => ts.map((t) => (t.includes('狗') ? [1, 0] : [0, 1])),
    };
    const emb2 = {
      modelDir: '/m2',
      available: () => true,
      currentMode: () => 'model' as const,
      embedQuery: async () => [1, 0],
      embedPassages: async (ts: string[]) => ts.map((t) => (t.includes('猫') ? [1, 0] : [0, 1])),
    };
    const rEmb1 = await recallLines(root, embId, '查', emb1, 1);
    const rEmb2 = await recallLines(root, embId, '查', emb2, 1);
    expect(rEmb1.lines[0]).toContain('狗');
    expect(rEmb2.lines[0]).toContain('猫');
  });
});
