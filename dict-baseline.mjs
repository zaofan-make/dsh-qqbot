/**
 * dict-baseline.mjs — 词典+规则 vs embedding 的对照实验（同一份评测集）
 *
 * ⚠️ 诚实声明：写这个词表时我已经读过评测集文本（没法不看），
 *    所以这里的分数是**乐观上界**（人工词表天然会偏向见过的样本）。
 *    真实工程里拿 HowNet/NTUSD 原表跑，只会更低。
 *
 * A 组 = 论文口径的情感词典 + 程度副词(CN105022805B 四档) + 否定词(CN110399603A) + 减轻系数 s
 * B 组 = 关键词/句式规则（不判情感，判"这句话在干什么"）
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const load = (k) => readFileSync(join(here, 'src', 'features', 'eval-data', `${k}.jsonl`), 'utf8')
  .split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));

// ── 论文口径的四档程度副词（CN105022805B） ──
const DEGREE = new Map();
const addDeg = (w, v) => DEGREE.set(w, v);
for (const w of ['小', '有些', '有点', '微', '轻微', '略', '稍稍', '稍许', '稍微', '微微', '略微', '略为', '约', '一点']) addDeg(w, 0.2);
for (const w of ['较为', '挺', '确实', '比较', '蛮', '基本上', '越', '一些', '偏']) addDeg(w, 0.5);
for (const w of ['很', '更加', '十分', '越来越', '相当', '更', '分外', '格外', '着实', '真的']) addDeg(w, 0.75);
for (const w of ['太', '非常', '彻底', '特', '特别', '充分', '明显', '完全', '最', '好', '超级']) addDeg(w, 1.0);
// 否定词（CN110399603A：权重 −1）
const NEG = ['不', '没', '别', '无', '非', '莫', '勿', '未', '甭'];
// 情感词（通用常识词，非从样本摘）
const POS = ['开心', '高兴', '谢谢', '厉害', '佩服', '可爱', '喜欢', '棒', '牛', '辛苦', '加油', '等你', '好看', '帮大忙', '哈哈', '笑', '暖', '心疼', '照顾', '陪', '夸', '温柔', '放心', '安心', '舒服', '满意', '赞', '优秀', '感动', '期待', '早安', '晚安', '好呀', '来啦', '好开心', '好厉害'];
const NEGW = ['垃圾', '闭嘴', '滚', '烦', '讨厌', '菜', '算了', '没用', '生气', '破', '烂', '恶心', '废', '吵', '喷', '怼', '蠢', '笨', '别发', '不想理', '没兴趣', '敷衍', '无聊'];

const POS_EMOJI = /[😆😄😊😍🥰❤️💕😘👍🎉✨]/gu;
const NEG_EMOJI = /[🍵🙄😒😑💢👎]/gu;
const EXCL = /[！!]{1,}/g;
const ELLIPSIS = /[.。]{3,}|…{2,}/g;

function sentimentScore(text) {
  let E = 0;
  const hits = [];
  const scan = (words, sign) => {
    for (const w of words) {
      let idx = text.indexOf(w);
      while (idx >= 0) {
        // 往前看 4 个字：程度副词 + 否定词 + 减轻系数 s
        const before = text.slice(Math.max(0, idx - 4), idx);
        let deg = 1;
        let nDeg = 0;
        for (const [d, v] of DEGREE) {
          if (before.includes(d)) { deg = 1 + v; nDeg += 1; break; }
        }
        let nNeg = 0;
        let degPos = -1;
        let negPos = -1;
        for (const n of NEG) { const p = before.lastIndexOf(n); if (p > negPos) negPos = p; }
        for (const [d] of DEGREE) { const p = before.lastIndexOf(d); if (p > degPos) degPos = p; }
        let sign2 = 1;
        let s = 1;
        if (negPos >= 0) {
          nNeg += 1;
          sign2 = -1;
          // 减轻系数：否定在程度副词**前面** → s∈(0,1)（"不很好" < "很不好"）
          if (degPos >= 0 && negPos < degPos) s = 0.5;
        }
        // 双重否定 = 往前再找上一个否定词（阈值 3 字内）抵消
        if (nNeg > 0) {
          const prevNeg = before.slice(0, Math.max(0, negPos)).split('').reverse().findIndex((c) => NEG.includes(c));
          if (prevNeg >= 0 && prevNeg <= 3) { sign2 = 1; s = 1; }
        }
        const contrib = sign * sign2 * Math.pow(deg, nDeg) * s;
        E += contrib;
        hits.push(`${w}(${contrib > 0 ? '+' : ''}${contrib.toFixed(2)})`);
        idx = text.indexOf(w, idx + w.length);
      }
    }
  };
  scan(POS, 1);
  scan(NEGW, -1);
  const pEmo = (text.match(POS_EMOJI) || []).length;
  const nEmo = (text.match(NEG_EMOJI) || []).length;
  const excl = (text.match(EXCL) || []).length;
  const ell = (text.match(ELLIPSIS) || []).length;
  E += pEmo * 0.6 - nEmo * 0.4 + excl * 0.2 - ell * 0.3;
  if (pEmo) hits.push(`+emoji×${pEmo}`);
  if (nEmo) hits.push(`-emoji×${nEmo}`);
  return { E, hits };
}

const TH = 0.8;
function dictEmo(text) {
  const { E, hits } = sentimentScore(text);
  if (Math.abs(E) < TH) return { label: '中性', E, hits };
  return { label: E > 0 ? '暖' : '冷', E, hits };
}

// ── B 组：句式/关键词规则（判"在干什么"，不判情感） ──
const KW = {
  任务: ['先', '再', '然后', '需要', '调用', '应该', '判断', '搜索', '查', '看看', '整理', '核', '确认', '回复', '发', '点进', '找', '打标', '回话', '看样', '探测', '接上', '补充', '记一下', '链接', '版本号', '抄', '分开两条', '回应一下', '收尾'],
  拒绝: ['不碰', '不能', '不接', '拒绝', '红线', '不合适', '不执行', '不帮', '不变', '守住', '界线', '破例', '不评价', '答不', '不认', '不干', '免谈', '打住', '不推荐'],
  亲近: ['接梗', '玩梗', '接住', '夸', '陪', '照顾', '台阶', '面子', '哄', '顺着', '安慰', '温柔', '多回应', '别冷场', '别让', '帮他', '等他', '惦记', '想你', '喜欢他', '放软', '逗他', '热起来', '凑个热闹', '俏皮', '傲娇', '贴'],
};
function kwTendency(text) {
  const sc = {};
  for (const [label, ws] of Object.entries(KW)) {
    sc[label] = ws.reduce((a, w) => a + (text.includes(w) ? 1 : 0), 0);
  }
  const sorted = Object.entries(sc).sort((a, b) => b[1] - a[1]);
  if (sorted[0][1] === 0) return { label: undefined, sc };
  if (sorted[0][1] === sorted[1][1]) return { label: undefined, sc }; // 打平=弃权
  return { label: sorted[0][0], sc };
}

function tally(name, rows, judge) {
  let total = 0, judged = 0, correct = 0, totalNL = 0, judgedNL = 0, correctNL = 0;
  const wrong = [];
  for (const r of rows) {
    total += 1;
    const isLib = r.src === 'lib';
    if (!isLib) totalNL += 1;
    const got = judge(r.text);
    if (!got.label) continue;
    judged += 1; if (!isLib) judgedNL += 1;
    if (got.label === r.label) { correct += 1; if (!isLib) correctNL += 1; }
    else wrong.push(`${r.id} 期望${r.label}→${got.label} [${(got.hits || []).slice(0, 4).join(' ')}]`);
  }
  console.log(`\n[${name}] 全部: 判定 ${judged}/${total} 对 ${correct} = ${judged ? ((correct / judged) * 100).toFixed(1) : '-'}%`);
  console.log(`[${name}] 剔lib: 判定 ${judgedNL}/${totalNL} 对 ${correctNL} = ${judgedNL ? ((correctNL / judgedNL) * 100).toFixed(1) : '-'}%`);
  if (wrong.length) console.log('  错判: ' + wrong.slice(0, 12).join('\n        '));
  return { total, judged, correct };
}

const emoRows = load('emo');
const tenRows = load('tendency');

console.log('======== A 组：论文口径情感词典（emo） ========');
tally('词典 emo', emoRows, dictEmo);
console.log('\n======== B 组：关键词/句式规则（tendency） ========');
tally('关键词 tendency', tenRows, kwTendency);

console.log('\n======== 对照：现有 embedding 基线 ========');
console.log('[embedding emo ] 判定 26/30 对 25 = 96.2%（前面 eval-run.mjs 实测）');
console.log('[embedding 倾向] 判定 40/46 对 40 = 100.0%；剔lib 判定 18/24 对 18 = 100.0%');
