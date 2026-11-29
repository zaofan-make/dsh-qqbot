/**
 * eval-run.mjs — 复刻 classify-accuracy.test.ts 的口径，并**按 src 分组**统计。
 * 关键：把 `src=lib`（= 样本库自身，训练泄漏）单独切出来，看"非泄漏"真实准确率。
 * 用法: node eval-run.mjs
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const { classifyEmo, classifyTendency } = await import('./dist/features/local-signals.js');
const { confidentEmo, tendencyLabel, EMO_MIN_BEST, TENDENCY_MIN_BEST } = await import('./dist/features/four-source.js');

console.log('门槛: EMO_MIN_BEST=' + EMO_MIN_BEST + ' TENDENCY_MIN_BEST=' + TENDENCY_MIN_BEST);

function load(kind) {
  return readFileSync(join(here, 'src', 'features', 'eval-data', `${kind}.jsonl`), 'utf8')
    .split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
}

async function run(kind) {
  const rows = load(kind);
  const out = [];
  for (const row of rows) {
    const r = kind === 'emo' ? await classifyEmo(row.text) : await classifyTendency(row.text);
    const got = kind === 'emo' ? confidentEmo(r) : tendencyLabel(r, row.text);
    out.push({ id: row.id, label: row.label, src: row.src ?? '(空)', got, best: r?.best, margin: r?.margin, scores: r?.scores });
  }
  return out;
}

function report(name, rows) {
  console.log(`\n===== ${name} =====`);
  const bySrc = {};
  for (const r of rows) {
    const s = r.src;
    bySrc[s] ??= { total: 0, judged: 0, correct: 0 };
    bySrc[s].total += 1;
    if (r.got) { bySrc[s].judged += 1; if (r.got === r.label) bySrc[s].correct += 1; }
  }
  const fmt = (t) => t.judged ? `${((t.correct / t.judged) * 100).toFixed(1)}%` : '-';
  console.log('src      total judged correct  acc');
  for (const [s, t] of Object.entries(bySrc)) {
    console.log(`${s.padEnd(8)} ${String(t.total).padStart(5)} ${String(t.judged).padStart(6)} ${String(t.correct).padStart(7)}  ${fmt(t)}`);
  }
  const all = rows.reduce((a, r) => ({ total: a.total + 1, judged: a.judged + (r.got ? 1 : 0), correct: a.correct + (r.got && r.got === r.label ? 1 : 0) }), { total: 0, judged: 0, correct: 0 });
  console.log(`合计     ${String(all.total).padStart(5)} ${String(all.judged).padStart(6)} ${String(all.correct).padStart(7)}  ${fmt(all)}`);
  const nl = rows.filter((r) => r.src !== 'lib');
  const n = nl.reduce((a, r) => ({ total: a.total + 1, judged: a.judged + (r.got ? 1 : 0), correct: a.correct + (r.got && r.got === r.label ? 1 : 0) }), { total: 0, judged: 0, correct: 0 });
  console.log(`剔 lib   ${String(n.total).padStart(5)} ${String(n.judged).padStart(6)} ${String(n.correct).padStart(7)}  ${fmt(n)}  ← 无训练泄漏`);
  // 混淆
  console.log('混淆(非lib, 仅已判定):');
  for (const r of nl.filter((x) => x.got)) console.log(`  ${r.id} 期望=${r.label} 实得=${r.got} best=${r.best?.toFixed(3)} margin=${r.margin?.toFixed(3)}`);
  // 弃权
  const abst = nl.filter((x) => !x.got);
  console.log(`弃权(非lib) ${abst.length} 条: ${abst.map((x) => `${x.id}(${x.label},best=${x.best?.toFixed(3) ?? 'n/a'})`).join(' ')}`);
  return { all, noLib: n };
}

const ten = await run('tendency');
const emo = await run('emo');
report('倾向 tendency', ten);
report('情绪 emo', emo);
