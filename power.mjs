/**
 * power.mjs — 统计功效：39/46/30 条样本能测出多大的差异？
 * 这是"用数字说话"的最后一块：即使准确率真的掉 5%，现有评测集也测不出来。
 */
function wilson(k, n, z = 1.96) {
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [(c - m) / d, (c + m) / d];
}
const pct = (x) => (x * 100).toFixed(1) + '%';

console.log('=== 现有评测的置信区间（Wilson 95%） ===');
const cases = [
  ['tendency 全 46 条 / 判 40 对 40（弃权口径）', 40, 40],
  ['tendency 剔lib 24 条 / 判 18 对 18（弃权口径）', 18, 18],
  ['tendency 端到端（对/全部 23 条子集…）', 18, 24],
  ['emo 30 条 / 判 26 对 25（弃权口径）', 25, 26],
  ['emo 端到端（对/全部）', 25, 30],
];
for (const [name, k, n] of cases) {
  const [lo, hi] = wilson(k, n);
  console.log(`  ${name}: ${pct(k / n)}  95%CI=[${pct(lo)}, ${pct(hi)}]  半宽=±${(((hi - lo) / 2) * 100).toFixed(1)}pt`);
}

console.log('\n=== 要测出"掉 5 / 10 pt"，每组需要多少样本（两比例检验, α=0.05 双侧, power=0.8）===');
function nPerGroup(p1, p2) {
  const zA = 1.96, zB = 0.8416;
  const pbar = (p1 + p2) / 2;
  return Math.ceil(((zA * Math.sqrt(2 * pbar * (1 - pbar)) + zB * Math.sqrt(p1 * (1 - p1) + p2 * (1 - p2))) ** 2) / ((p1 - p2) ** 2));
}
for (const delta of [0.03, 0.05, 0.1, 0.15]) {
  const n = nPerGroup(0.96, 0.96 - delta);
  console.log(`  从 96% 掉 ${(delta * 100).toFixed(0)}pt → 每组 ${n} 条`);
}
for (const delta of [0.05, 0.1]) {
  const n = nPerGroup(0.75, 0.75 - delta);
  console.log(`  端到端 75% 掉 ${(delta * 100).toFixed(0)}pt → 每组 ${n} 条`);
}

console.log('\n=== 一致率的 kappa（97.7% 有多虚） ===');
// 341 条交集：旧任务 333 / 旧亲近 8；新任务 333 / 新亲近 8；一致 333
const n = 341, a = 333 / n, b = 8 / n;
const po = a * a + b * b;              // 若两者独立
const kappa = (1 - po) / (1 - po) === 1 ? NaN : 0;
const pObs = 333 / n;
const pExp = a * a + b * b;
console.log(`  观测一致 ${(pObs * 100).toFixed(1)}%  随机期望 ${(pExp * 100).toFixed(1)}%  kappa=${((pObs - pExp) / (1 - pExp)).toFixed(3)}`);
console.log('  → 表面 97.7% 一致，扣掉"都判任务"的基线后只有中等一致（kappa≈0.5）');
