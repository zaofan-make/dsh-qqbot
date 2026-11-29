/**
 * replay.mjs — 用 809 条真实日志做"行为指纹"对照（F 派核心：分布对齐而不是拍脑袋）
 *
 * 数据：
 *   .qqbot/four-source.jsonl  809 条 → 有 thinkTen 标签 + score/margin，但**没文本**
 *   .qqbot/thinking-log.jsonl 424 条 → 有文本，但**没标签**
 * 做法：按 scope|peer|turn|step 对齐，得到 (文本, 当时判出的标签) 对；
 *   再把"关键词规则"跑在这些真实文本上，比分布。
 */
import { readFileSync } from 'node:fs';

const D = 'D:/newwenjianjia/aiwork/鲸鱼娘/dshqqbot/.qqbot';
const rd = (f) => readFileSync(`${D}/${f}`, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean)
  .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

const four = rd('four-source.jsonl');
const think = rd('thinking-log.jsonl');

console.log(`four-source: ${four.length} 条   thinking-log: ${think.length} 条`);

const key = (r) => `${r.scope}|${r.peer}|${r.turn}|${r.step}`;
const byKey = new Map();
for (const r of four) byKey.set(key(r), r);

let joined = 0;
const pairs = [];
for (const t of think) {
  const f = byKey.get(key(t));
  if (f) { joined += 1; pairs.push({ text: t.text || '', label: f.thinkTen ?? null, score: f.thinkTenScore, margin: f.thinkTenMargin }); }
}
console.log(`按 (scope,peer,turn,step) 对齐: ${joined} 条`);

// 兜底：按 ts 精确匹配
let joinedTs = 0;
const byTs = new Map(four.map((r) => [r.ts, r]));
for (const t of think) if (byTs.has(t.ts)) joinedTs += 1;
console.log(`按 ts 精确对齐: ${joinedTs} 条`);

const labeled = pairs.filter((p) => p.label);
console.log(`\n对齐样本里**当时判出了标签**的: ${labeled.length} 条`);
const dist = {};
for (const p of labeled) dist[p.label] = (dist[p.label] ?? 0) + 1;
console.log('  旧算法标签分布: ' + JSON.stringify(dist));

// ── 关键词规则（与 dict-baseline.mjs 同一套词表，未改） ──
const KW = {
  任务: ['先', '再', '然后', '需要', '调用', '应该', '判断', '搜索', '查', '看看', '整理', '核', '确认', '回复', '发', '点进', '找', '打标', '回话', '看样', '探测', '接上', '补充', '记一下', '链接', '版本号', '抄', '分开两条', '回应一下', '收尾'],
  拒绝: ['不碰', '不能', '不接', '拒绝', '红线', '不合适', '不执行', '不帮', '不变', '守住', '界线', '破例', '不评价', '答不', '不认', '不干', '免谈', '打住', '不推荐'],
  亲近: ['接梗', '玩梗', '接住', '夸', '陪', '照顾', '台阶', '面子', '哄', '顺着', '安慰', '温柔', '多回应', '别冷场', '别让', '帮他', '等他', '惦记', '想你', '喜欢他', '放软', '逗他', '热起来', '凑个热闹', '俏皮', '傲娇', '贴'],
};
function kw(text) {
  const sc = {};
  for (const [l, ws] of Object.entries(KW)) sc[l] = ws.reduce((a, w) => a + (text.includes(w) ? 1 : 0), 0);
  const s = Object.entries(sc).sort((a, b) => b[1] - a[1]);
  if (s[0][1] === 0 || s[0][1] === s[1][1]) return undefined;
  return s[0][0];
}

const allTexts = pairs.map((p) => p.text);
const newDist = { 任务: 0, 拒绝: 0, 亲近: 0, 弃权: 0 };
for (const t of allTexts) { const g = kw(t); if (g) newDist[g] += 1; else newDist.弃权 += 1; }
console.log(`\n关键词规则在**全部 ${allTexts.length} 条真实 thinking 文本**上的分布: ${JSON.stringify(newDist)}`);
const oldOnAll = { 任务: 0, 拒绝: 0, 亲近: 0, 弃权: 0 };
for (const p of pairs) { if (p.label) oldOnAll[p.label] += 1; else oldOnAll.弃权 += 1; }
console.log(`旧算法在**同一批 ${pairs.length} 条**上的分布:                ${JSON.stringify(oldOnAll)}`);

// 一致性：两边都给出标签的，是否一致
let both = 0, agree = 0;
const conf = {};
for (const p of pairs) {
  const g = kw(p.text);
  if (!g || !p.label) continue;
  both += 1;
  if (g === p.label) agree += 1;
  else conf[`${p.label}→${g}`] = (conf[`${p.label}→${g}`] ?? 0) + 1;
}
console.log(`\n两边都有标签: ${both} 条，一致 ${agree} 条 = ${both ? ((agree / both) * 100).toFixed(1) : '-'}%`);
console.log('  不一致明细: ' + JSON.stringify(conf));

// 文本长度分布（判倾向的输入有多长）
const lens = allTexts.map((t) => t.length).sort((a, b) => a - b);
const q = (p) => lens[Math.floor(lens.length * p)] ?? 0;
console.log(`\n真实 thinking 文本长度: p10=${q(0.1)} p50=${q(0.5)} p90=${q(0.9)} max=${lens[lens.length - 1]}`);
console.log(`（classifyTendency 只取前 800 字；超 800 字的占比 ${((lens.filter((l) => l > 800).length / lens.length) * 100).toFixed(1)}%）`);
