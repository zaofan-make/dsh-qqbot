/**
 * embed-bench.mjs — 实测 bge-small-zh 的推理开销（F 派：用数字说话）
 * 用法: node embed-bench.mjs
 */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';

const MODEL_DIR = process.env.DSH_HOME
  ? join(process.env.DSH_HOME, 'models', 'bge-small-zh')
  : join(homedir(), '.dsh', 'models', 'bge-small-zh');

const mod = await import('@huggingface/transformers');
mod.env.allowRemoteModels = false;
mod.env.localModelPath = dirname(MODEL_DIR);

const t0 = Date.now();
const extractor = await mod.pipeline('feature-extraction', 'bge-small-zh', { dtype: 'q8' });
const loadMs = Date.now() - t0;
console.log(`[load] 模型加载 ${loadMs} ms`);

const QUERY_PREFIX = '为这个句子生成表示以用于检索相关文章：';
const tok = (texts, isQuery) => extractor(texts.map((t) => (isQuery ? QUERY_PREFIX + t : t)), { pooling: 'cls', normalize: true });

// 真实语料：评测集 + 线上 recent 的文本代表
const here = fileURLToPath(new URL('.', import.meta.url));
const evalDir = join(here, 'src', 'features', 'eval-data');
const texts = [];
for (const f of readdirSync(evalDir)) {
  for (const line of readFileSync(join(evalDir, f), 'utf8').split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try { texts.push(JSON.parse(s).text); } catch {}
  }
}
// 长思考文本（判倾向的真实输入是整段 reasoning，可达 800 字）
const longText = '主人说链接被吞了，没看到，密码也发一下。主人点名我了。我需要重新发链接和密码，还要把解压密码一起发。'.repeat(6).slice(0, 800);
const cases = [...texts, longText];

// 预热 3 次（排除首次 allocation 抖动）
for (let i = 0; i < 3; i++) await tok([texts[i] ?? '你好'], true);

async function bench(label, inputs, isQuery, rounds = 5) {
  const all = [];
  for (let r = 0; r < rounds; r++) {
    for (const t of inputs) {
      const s = process.hrtime.bigint();
      await tok([t], isQuery);
      all.push(Number(process.hrtime.bigint() - s) / 1e6);
    }
  }
  all.sort((a, b) => a - b);
  const p = (q) => all[Math.min(all.length - 1, Math.floor(all.length * q))].toFixed(2);
  const avg = all.reduce((a, b) => a + b, 0) / all.length;
  console.log(`[${label}] n=${all.length} avg=${avg.toFixed(2)}ms p50=${p(0.5)}ms p90=${p(0.9)}ms min=${all[0].toFixed(2)}ms max=${all[all.length - 1].toFixed(2)}ms`);
  return avg;
}

console.log(`样本数: 短文本 ${texts.length} 条, 长文本 1 条(800字)`);
const shortAvg = await bench('短文本 embedQuery', texts, true, 3);
const longAvg = await bench('长文本 embedQuery(800字)', [longText], true, 5);

// 批量嵌例句（质心/样例向量，只发生一次，但首次会阻塞）
const sampleBatch = texts.slice(0, 60);
const s = process.hrtime.bigint();
await tok(sampleBatch, false);
console.log(`[passages] 批量 ${sampleBatch.length} 条耗时 ${(Number(process.hrtime.bigint() - s) / 1e6).toFixed(0)} ms（一次性，带缓存）`);

// 结论推算：一条消息进来 + 她回一轮 = 5 次 embedQuery
console.log('');
console.log(`>> 每回合 5 次 embedQuery(短)估算: ${(shortAvg * 5).toFixed(1)} ms`);
console.log(`>> 若摘掉 attitude 的 2 次(1长+1短): 省 ${(longAvg + shortAvg).toFixed(1)} ms`);
console.log(`>> 若连入站 emo 也换掉(共 3 次): 省 ${(longAvg + shortAvg * 2).toFixed(1)} ms`);
