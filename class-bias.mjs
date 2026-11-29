/**
 * class-bias.mjs — 质疑"质心偏了"：用向量统计看三类的可比性。
 * 关键机制：centroidScores 里 vec = 平均(单位向量)，再 cosine(q, vec)。
 *   若某类样本越分散，平均向量模长越小 → 与**任何** q 的余弦都趋近 0；
 *   若某类样本高度同质，模长接近 1 → 余弦更容易高。
 *   ⇒ "判得最多"的类，可能只是"向量最集中"的类，与语义无关。
 */
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';

const MODEL_DIR = process.env.DSH_HOME
  ? join(process.env.DSH_HOME, 'models', 'bge-small-zh')
  : join(homedir(), '.dsh', 'models', 'bge-small-zh');

const { TENDENCY_SAMPLES } = await import('./dist/features/tendency-samples.js');
const { EMO_SAMPLES } = await import('./dist/features/emo-samples.js');

const mod = await import('@huggingface/transformers');
mod.env.allowRemoteModels = false;
mod.env.localModelPath = dirname(MODEL_DIR);
const extractor = await mod.pipeline('feature-extraction', 'bge-small-zh', { dtype: 'q8' });
const PASS = (t) => extractor(t, { pooling: 'cls', normalize: true }).then((o) => o.tolist());

const cos = (a, b) => a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0);
const norm = (a) => Math.sqrt(a.reduce((s, x) => s + x * x, 0));

console.log('=== 样本条数 ===');
for (const [label, g] of Object.entries(TENDENCY_SAMPLES)) {
  console.log(`  倾向 ${label}: zh=${g.zh.length} en=${g.en.length}`);
}
for (const [label, arr] of Object.entries(EMO_SAMPLES)) console.log(`  情绪 ${label}: ${arr.length}`);

async function analyze(name, groups) {
  console.log(`\n=== ${name} 质心几何 ===`);
  const cents = {};
  for (const [label, samples] of Object.entries(groups)) {
    const vs = await PASS([...samples]);
    const dim = vs[0].length;
    const c = new Array(dim).fill(0);
    for (const v of vs) for (let i = 0; i < dim; i++) c[i] += v[i] / vs.length;
    // 类内平均相似度（衡量同质性）
    let simSum = 0, simN = 0;
    for (let i = 0; i < vs.length; i++) for (let j = i + 1; j < vs.length; j++) { simSum += cos(vs[i], vs[j]); simN++; }
    cents[label] = c;
    console.log(`  ${label.padEnd(6)} n=${String(vs.length).padStart(3)} 质心模长=${norm(c).toFixed(4)}  类内平均cos=${(simSum / simN).toFixed(4)}`);
  }
  const labels = Object.keys(cents);
  console.log('  质心两两余弦:');
  for (let i = 0; i < labels.length; i++) for (let j = i + 1; j < labels.length; j++) {
    const a = cents[labels[i]], b = cents[labels[j]];
    console.log(`    ${labels[i]} × ${labels[j]} = ${(cos(a, b) / (norm(a) * norm(b))).toFixed(4)}`);
  }
  return cents;
}

await analyze('倾向 zh', Object.fromEntries(Object.entries(TENDENCY_SAMPLES).map(([k, v]) => [k, v.zh])));
await analyze('情绪', EMO_SAMPLES);

// 用一个"与三类都无关"的中性句试探，看谁会赢
const probeTexts = [
  '好的，人家知道了。',
  '今天天气还不错。',
  '这个文件放在桌面。',
];
console.log('\n=== 中性试探句的打分（谁会赢） ===');
for (const t of probeTexts) {
  const [q] = await PASS([t]);
  const scores = {};
  for (const [label, g] of Object.entries(TENDENCY_SAMPLES)) {
    const vs = await PASS([...g.zh]);
    const dim = vs[0].length;
    const c = new Array(dim).fill(0);
    for (const v of vs) for (let i = 0; i < dim; i++) c[i] += v[i] / vs.length;
    scores[label] = cos(q, c);
  }
  const sorted = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  console.log(`  "${t}" → 胜=${sorted[0][0]} (${sorted[0][1].toFixed(3)}) 次=${sorted[1][0]} (${sorted[1][1].toFixed(3)}) margin=${(sorted[0][1] - sorted[1][1]).toFixed(3)}`);
}
