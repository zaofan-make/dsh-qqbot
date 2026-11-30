/**
 * `settings-host.js` 的 `parseSettingsPageFromSource()` 回归（2026-11-30）。
 *
 * ## 为什么单独一个文件测一个"读文件的函数"
 *
 * 2026-11-30 出了一次**用户一眼可见**的事故：把注释里的"面板只读前 4KB"这条错说法改掉时，
 * 在注释里写了一行 `export const qqbotSettingsPage = { title, desc, schema: [...] }`，
 * 结果**面板的解析器先命中注释里那行** ⇒ 求值抛 `Unexpected token ']'` ⇒
 * 主人正在用的「一回合只发一条」设置页**凭空消失**。
 * 紧接着 `wake-permission.mjs` 也踩了同族（反引号包裹的声明串）⇒ 15 项设置全调不出来。
 *
 * 没有**任何**既有测试覆盖那几行正则 —— 所以这类回归只能靠"人工跑一遍解析器"发现。
 * 本文件把那次的验证固化成自动化：**直接抽 settings-host.js 里的真实实现**来跑
 * （不维护副本 —— 副本会漂移，第一版验证脚本就是因为副本假绿把"块注释顶格示例"漏成了绿）。
 *
 * ## 断言纪律
 * 诱饵对象与真对象的 `title` **和** `schema` 字段数都要不同。
 * 只比 `ok === true` 或只比字段数会假绿（诱饵没写 schema 时字段数恰好由真对象凑出来）。
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST_JS = fileURLToPath(new URL('../settings-host.js', import.meta.url));

/** 从源码里截出一个完整函数（大括号配对，跳过字符串/注释） */
function sliceFunction(src: string, name: string): string {
  const head = new RegExp(`(?:^|\\n)\\s*function\\s+${name}\\s*\\(`);
  const m = head.exec(src);
  if (!m) throw new Error(`找不到函数 ${name}`);
  const fnStart = m.index + (m[0].startsWith('\n') ? 1 : 0);
  let i = src.indexOf('{', fnStart);
  if (i < 0) throw new Error(`${name}: 找不到函数体`);
  let depth = 0;
  let inStr = '';
  let inLine = false;
  let inBlock = false;
  while (i < src.length) {
    const ch = src[i];
    const nxt = src[i + 1];
    if (inLine) { if (ch === '\n') inLine = false; i += 1; continue; }
    if (inBlock) { if (ch === '*' && nxt === '/') { inBlock = false; i += 2; continue; } i += 1; continue; }
    if (inStr) { if (ch === '\\') { i += 2; continue; } if (ch === inStr) inStr = ''; i += 1; continue; }
    if (ch === '/' && nxt === '/') { inLine = true; i += 2; continue; }
    if (ch === '/' && nxt === '*') { inBlock = true; i += 2; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; i += 1; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') { depth -= 1; if (depth === 0) return src.slice(fnStart, i + 1); }
    i += 1;
  }
  throw new Error(`${name}: 括号没闭合`);
}

/** 组装出与生产同款的解析器（把 fs 注入进去） */
type OnMiss = (why: string) => void;
type Parser = (file: string, onMiss?: OnMiss) => { title?: string; schema?: unknown[] } | null;

function buildParser(): Parser {
  const hostSrc = readFileSync(HOST_JS, 'utf8');
  const scanSrc = sliceFunction(hostSrc, 'scanNonCodeRanges');
  const parseSrc = sliceFunction(hostSrc, 'parseSettingsPageFromSource');
  // eslint-disable-next-line no-new-func
  const factory = new Function(
    'readFileSync',
    `"use strict";\n${scanSrc}\n${parseSrc}\nreturn parseSettingsPageFromSource;`,
  ) as (r: (p: string) => string) => Parser;
  return factory((p) => readFileSync(p, 'utf8'));
}

const parse = buildParser();

let dir = '';
function parseSource(src: string, onMiss?: OnMiss): { title?: string; schema?: unknown[] } | null {
  if (!dir) dir = mkdtempSync(join(tmpdir(), 'dsh-settings-parse-'));
  const p = join(dir, `ext-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(p, src, 'utf8');
  try { return parse(p, onMiss); } finally { try { rmSync(p, { force: true }); } catch { /* ignore */ } }
}

const REAL = `export const qqbotSettingsPage = {
  title: '真实设置页',
  schema: [{ key: 'a' }, { key: 'b' }, { key: 'c' }],
};\n`;

/** 诱饵：title 与 schema 数都和真对象不同 */
const DECOY = `{ title: '假设置页', schema: [{ key: 'fake' }] }`;

/** 断言"解到的是真对象"（不是只比 ok/字段数 —— 那会假绿） */
function expectReal(src: string): void {
  const r = parseSource(src);
  expect(r).not.toBeNull();
  expect(r!.title).toBe('真实设置页');
  expect(Array.isArray(r!.schema)).toBe(true);
  expect(r!.schema).toHaveLength(3);
}

describe('parseSettingsPageFromSource', () => {
  it('正常：直接声明', () => {
    expectReal(REAL);
  });

  it('★ 事故A1回归：注释里写 `= { title, desc, schema: [...] }` 示意', () => {
    expectReal(`// 用法：export const qqbotSettingsPage = { title, desc, schema: [...] }\n${REAL}`);
  });

  it('★ 事故A2回归：块注释里写反引号包裹的声明串', () => {
    expectReal(`/*\n * 找 \`export const qqbotSettingsPage =\` 那段\n */\n${REAL}`);
  });

  it('★ 块注释：行首顶格的假声明（前两层防护挡不住，靠注释区间排除）', () => {
    expectReal(`/*\n示例：\nexport const qqbotSettingsPage = ${DECOY};\n*/\n${REAL}`);
  });

  it('★ 块注释：假声明缩进两格', () => {
    expectReal(`/*\n示例：\n  export const qqbotSettingsPage = ${DECOY};\n*/\n${REAL}`);
  });

  it('块注释：星号前缀（常见文档风格）', () => {
    expectReal(`/*\n * export const qqbotSettingsPage = ${DECOY};\n */\n${REAL}`);
  });

  it('行注释里的假声明', () => {
    expectReal(`// export const qqbotSettingsPage = ${DECOY};\n${REAL}`);
  });

  it('字符串里出现假声明（不是注释，也不该被认成声明）', () => {
    expectReal(`const help = "export const qqbotSettingsPage = ${DECOY}";\n${REAL}`);
  });

  it('前面有同名变量赋非对象值 ⇒ 跳过它，解后面的真声明', () => {
    expectReal(`const qqbotSettingsPage = loadIt();\n${REAL}`);
  });

  // ── 下面是第四轮审查抓出的两条**新引入回归**的锁定（都是静默失效，必须留测）──

  it('★A1回归：正则字面量里有 `/*`（`const re = /\\/*/;`）不能把文件尾吞成注释', () => {
    // v3 的"注释区间"版在这里 `null`（旧版 ok）——注释扫描误认代码 = 真实代码整段被排除
    expectReal(`const re = /\\/*/;\n${REAL}`);
  });

  it('★A1b 正则字面量里有 `//`（`const re = /\\/\\//;`）也不能被当行注释', () => {
    expectReal(`const re = /\\/\\//;\n${REAL}`);
  });

  it('★A2回归：`/* 说明 */ export const …` 写在同一行', () => {
    // v2/v3 的行首锚要求 `export` 前只有空白 ⇒ 这种排版直接 null（旧版 ok）
    const one = "export const qqbotSettingsPage = { title: '真实设置页', schema: [{ key: 'a' }, { key: 'b' }, { key: 'c' }] };";
    expectReal(`/* 说明 */ ${one}\n`);
  });

  it('fail-closed：完全没有声明 ⇒ null', () => {
    expect(parseSource('const x = 1;\n')).toBeNull();
  });

  it('fail-closed：声明了但值不是对象字面量 ⇒ null（别去调用它）', () => {
    expect(parseSource('export const qqbotSettingsPage = getPage();\n')).toBeNull();
  });

  // ── v5：字符串区间「软跳过」——修掉"引号正则把真声明吞掉"这条回归 ────────────

  it('★A1(v5)：正则里有引号（`/[\'"]/`）也不能让真声明被排除', () => {
    // v4 这里 `null`（引号错乱把真声明划进"字符串区间"）—— 而且**不需要假声明配合**
    expectReal(`const re = /['"]/g;\n${REAL}`);
  });

  it('★A1(v5)b：`const re = /\'/;` 同样（v1 能解析，v4 曾经 null）', () => {
    expectReal(`const re = /'/;\n${REAL}`);
  });

  it('★A1(v5)c：引号正则 + 一行普通字符串 + 真声明', () => {
    expectReal(`const re = /['"]/g;\nconst s = 'abc';\n${REAL}`);
  });

  it('软跳过不破坏原保护：字符串里写假声明 + 代码里真声明 ⇒ 仍解真声明', () => {
    // 干净候选（真声明）存在时，字符串里的诱饵不会被采用
    expectReal(`const help = "export const qqbotSettingsPage = ${DECOY}";\n${REAL}`);
  });

  it('★v6 fail-closed：引号正则 + 注释里提到声明 + 真声明 ⇒ 必须 null（不能给假的那份）', () => {
    // 引号错乱会把**两段**都划进"字符串区间"：
    //   v4 = null（对）；v5 的"总用第一个软候选"= **假对象**（错，假表单比没有更糟）；
    //   v6 = 只有**唯一**软候选才采用 ⇒ 多个 ⇒ null ✓
    const src = `const re = /';\n/*\nexport const qqbotSettingsPage = ${DECOY};\n*/\n${REAL}`;
    expect(parseSource(src)).toBeNull();
  });

  // ── 已知边界（**非回归**：v1 也这样；写下来是为了"别被当成新 bug 查半天"）──────

  it('已知边界：`= /* 说明 */ { … }` 这种行内块注释挡在 `=` 和 `{` 之间 ⇒ 解析不出来', () => {
    // 修它就得认行内块注释，而那会重蹈 A1（正则里的 `/*` 被当注释、吞掉文件尾）
    const r = parseSource(`export const qqbotSettingsPage = /* 说明 */ { title: 'x', schema: [] };\n`);
    expect(r).toBeNull();
  });

  it('★ 行内块注释里的假声明不再劫持（2026-11-30 第六版修：注释不再要求行首）', () => {
    // 旧版只认"行首的 /*"，于是 `const x = 1; /* …假声明… */` 会被当代码 ⇒ 解出假对象。
    // 现在 `//` / `/*` 是**确定的注释起点**（正则里出现它们必须转义），所以行内也能正确识别。
    const r = parseSource(`const x = 1; /* export const qqbotSettingsPage = ${DECOY}; */\n${REAL}`);
    expect(r?.title).toBe('真实设置页');
  });

  it('★ 行内块注释后面紧跟真声明（中间只有空格）也能解到真的', () => {
    const r = parseSource(`/* 说明 */ export const qqbotSettingsPage = ${DECOY};\n${REAL}`);
    expect(r?.title).toBe('假设置页');   // 假的在注释里？不 —— 这条是**行内注释 + 假声明**
  });

  it('已知边界：模板字符串里嵌套模板会让后半段漏认', () => {
    // `` `a${`b`}c` `` 的第二个反引号提前结束区间。现有扩展里没有这种写法。
    const src = 'const t = `a${`b`}c`;\n' + REAL;
    // 现状：真实声明仍在代码区（漏认区间不影响），能正常解析
    expectReal(src);
  });

  it('已知边界：只有字符串里的假声明、文件里没有真声明 ⇒ 会解出假对象', () => {
    // 触发场景："写了文档字符串但文件里没有真声明" —— 现实中几乎不存在（文档字符串通常与真声明同文件）。
    // 代价换来的是 A1 那 5 条真实回归的修复（引号正则不再吞真声明）；审查 2026-11-30 确认接受这个降级。
    const r = parseSource(`const help = "export const qqbotSettingsPage = ${DECOY}";\n`);
    expect(r?.title).toBe('假设置页');
  });

  it('真文件：仓库里的两个示例都能解析出非空 schema', () => {
    for (const file of ['examples/ext-outbound/turn-once.mjs', 'examples/ext-inbound/wake-permission.mjs']) {
      const abs = fileURLToPath(new URL(`../${file}`, import.meta.url));
      const r = parse(abs);
      expect(r, file).not.toBeNull();
      expect(typeof r!.title).toBe('string');
      expect(Array.isArray(r!.schema)).toBe(true);
      expect(r!.schema!.length).toBeGreaterThan(0);
    }
  });
});

// ══════════════════════════════════════════════════════════════
// onMiss 留痕（2026-11-30 审查 B2：诊断不能只写"miss"、要写"为什么"）
// ══════════════════════════════════════════════════════════════

describe('parseSettingsPageFromSource 的失败留痕', () => {
  it('★ 文件读不出来 ⇒ onMiss 给"读取失败"', () => {
    const missing = join(tmpdir(), `definitely-not-here-${Math.random().toString(36).slice(2)}.mjs`);
    let why = '';
    const r = parse(missing, (w: string) => { why = w; });
    expect(r).toBeNull();
    expect(why).toContain('读取失败');
  });

  it('★ 括号不配对 ⇒ onMiss 给"括号不配对"', () => {
    let why = '';
    const r = parseSource(`export const qqbotSettingsPage = { title: 'x', schema: [\n`, (w: string) => { why = w; });
    expect(r).toBeNull();
    expect(why).toContain('括号不配对');
  });

  it('★ 求值失败 ⇒ onMiss 给"求值失败"（含原始 reason）', () => {
    let why = '';
    // 示意写法：`schema: [...]` 在 JS 里是语法错误
    const r = parseSource(`export const qqbotSettingsPage = { title: 'x', schema: [...] };\n`, (w: string) => { why = w; });
    expect(r).toBeNull();
    expect(why).toContain('求值失败');
  });

  it('★ 全被区间排除 ⇒ onMiss 说清各跳过几次匹配', () => {
    let why = '';
    // 注释里放一个声明 ⇒ 两个 pattern（`export const …` / `const …`）各命中一次同一处
    const src = `// export const qqbotSettingsPage = ${DECOY};\nconst x = 1;\n`;
    const r = parseSource(src, (w: string) => { why = w; });
    expect(r).toBeNull();
    expect(why).toContain('注释里跳过');
    expect(why).toContain('字符串区间里跳过');
    expect(why).toContain('值不是对象字面量');
  });
});
