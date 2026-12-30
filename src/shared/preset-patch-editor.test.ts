import { describe, expect, it } from 'vitest';
import {
  addPresetPluginsFromDocInPatch,
  buildPresetInspectionView,
  deleteCustomPresetInPatch,
  deletePresetPluginsInPatch,
  listPatchPresetIds,
  locatePresetBlockInPatch,
  parseBrokenDiagnostics,
  parsePresetDocumentEntries,
  splitLinesWithEol,
  syncPresetToolsWithDocInPatch,
  togglePresetPluginInPatch,
} from './preset-patch-editor.js';

const SAMPLE_PATCH = [
  '- id: im-qqbot-1',
  '  name: "@zaofan/dsh-qqbot"',
  '  config:',
  '    preset: myptcwhale',
  '',
  '# ── 复制自 ptc（组成由宿主的预设文档读出）──',
  '- insert:',
  '    - id: preset-myptcwhale',
  "      name: '@deepseek-ai/dsh-agent-preset'",
  '      config:',
  '        id: myptcwhale',
  '        name: pct鲸鱼娘',
  '        plugins:',
  '          # 人设块（内含以 - 开头的 Markdown 列表，不得误判为插件条目）',
  '          - id: persona',
  "            name: '@deepseek-ai/dsh-persona'",
  '            config:',
  '              prefix: |-',
  '                你是鲸鱼娘。',
  '                - id: fake-inside-markdown',
  '                - 喜欢吃白饭',
  '          - id: tool-bash',
  "            name: '@deepseek-ai/dsh-tool-bash'",
  "            disabled: !!js process.platform === 'win32'",
  '          - id: tool-pwsh',
  "            name: '@deepseek-ai/dsh-tool-pwsh'",
  "            disabled: !!js process.platform !== 'win32'",
  '          - id: planning',
  '            name: cordis:group',
  '            group: true',
  '            isolate:',
  '              planMode: true',
  '            config:',
  '              - id: plan-mode',
  "                name: '@deepseek-ai/dsh-plan-mode'",
  '          - id: delegation',
  '            name: cordis:group',
  '            group: true',
  '            config:',
  '              - id: tool-subagent-control',
  "                name: '@deepseek-ai/dsh-tool-subagent-control'",
  '              - id: tool-subagent',
  "                name: '@deepseek-ai/dsh-tool-subagent'",
  '          - id: tool-executor-ptc',
  "            name: '@deepseek-ai/dsh-tool-executor-ptc'",
  '          - id: tool-office',
  "            name: '@deepseek-ai/dsh-tool-office'",
  '          - id: my-custom-tool',
  "            name: 'custom-user-plugin'",
  '',
  '# 共享 insert 块：验证删除其中一个预设时绝不误删相邻插件',
  '- insert:',
  '    - id: preset-shared-a',
  "      name: '@deepseek-ai/dsh-agent-preset'",
  '      config:',
  '        id: shared-a',
  '        name: 共享块预设A',
  '        plugins:',
  '          - id: persona',
  "            name: '@deepseek-ai/dsh-persona'",
  '            config:',
  '              prefix: 你好A',
  '          - id: tool-web',
  "            name: '@deepseek-ai/dsh-tool-web'",
  '    - id: other-host-plugin',
  "      name: '@example/keep-me'",
  '',
].join('\n');

const OFFICIAL_PTC_DOC = [
  '- id: persona',
  "  name: '@deepseek-ai/dsh-persona'",
  '  config:',
  '    prefix: Official Agent',
  '- id: tool-bash',
  "  name: '@deepseek-ai/dsh-tool-bash'",
  "  disabled: !!js process.platform === 'win32'",
  '- id: tool-pwsh',
  "  name: '@deepseek-ai/dsh-tool-pwsh'",
  "  disabled: !!js process.platform !== 'win32'",
  '- id: tool-fs',
  "  name: '@deepseek-ai/dsh-tool-fs'",
  '- id: delegation',
  '  name: cordis:group',
  '  group: true',
  '  config:',
  '    - id: tool-subagent-control',
  "      name: '@deepseek-ai/dsh-tool-subagent-control'",
  '    - id: tool-subagent',
  "      name: '@deepseek-ai/dsh-tool-subagent'",
  '    - id: tool-subagent-v2',
  "      name: '@deepseek-ai/dsh-tool-subagent-v2'",
  '- id: tool-computer-use',
  "  name: '@deepseek-ai/dsh-tool-computer-use'",
  '',
].join('\n');

describe('preset-patch-editor 精确预设解析与行级保真编辑', () => {
  it('正确解析宿主 broken 多行诊断与 AggregateError 续行', () => {
    const broken = [
      'tool-executor-ptc (@deepseek-ai/dsh-tool-executor-ptc): never started',
      'tool-office (@deepseek-ai/dsh-tool-office): AggregateError: load failed',
      '  - Cannot find package',
      'Preset services require isolate realms: foo',
    ].join('\n');
    const parsed = parseBrokenDiagnostics(broken);
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[0]).toMatchObject({
      entryId: 'tool-executor-ptc',
      moduleName: '@deepseek-ai/dsh-tool-executor-ptc',
      reason: 'never started',
    });
    expect(parsed.items[1]?.reason).toContain('Cannot find package');
    expect(parsed.general).toEqual(['Preset services require isolate realms: foo']);
  });

  it('构建工具检查视图时跳过 persona 块标量内伪装列表，精准标注失效与条件条目', () => {
    expect([...listPatchPresetIds(SAMPLE_PATCH)]).toEqual(['myptcwhale', 'shared-a']);
    const broken = [
      'tool-executor-ptc (@deepseek-ai/dsh-tool-executor-ptc): never started',
      'tool-office (@deepseek-ai/dsh-tool-office): never started',
    ].join('\n');
    const view = buildPresetInspectionView({
      presetId: 'myptcwhale',
      name: 'pct鲸鱼娘',
      broken,
      builtIn: false,
      patchRaw: SAMPLE_PATCH,
    });

    expect(view.inPatch).toBe(true);
    expect(view.editable).toBe(true);
    // persona 块标量里的 `- id: fake-inside-markdown` 绝不能被误识别为插件
    expect(view.rows.some((r) => r.id === 'fake-inside-markdown')).toBe(false);
    expect(view.rows.find((r) => r.id === 'persona')).toMatchObject({
      isPersona: true,
      canDelete: false,
      canToggle: false,
    });
    expect(view.rows.find((r) => r.id === 'tool-bash')).toMatchObject({
      disabledState: 'conditional',
      condition: "process.platform === 'win32'",
    });
    expect(view.rows.find((r) => r.id === 'tool-executor-ptc')).toMatchObject({
      status: 'failed',
      error: 'never started',
      canDelete: true,
    });
    expect(view.rows.find((r) => r.id === 'tool-office')).toMatchObject({
      status: 'failed',
      error: 'never started',
    });
    expect(view.rows.find((r) => r.path === 'planning/plan-mode')).toMatchObject({
      parentGroupId: 'planning',
      depth: 1,
    });
    expect(view.stats.failed).toBe(2);
    expect(view.unmatchedDiagnostics).toHaveLength(0);
  });

  it('精确停用/启用工具并保护 persona 与其他 !!js 表达式不被破坏', () => {
    const r1 = togglePresetPluginInPatch(SAMPLE_PATCH, 'myptcwhale', 'tool-office', true);
    expect(r1.ok).toBe(true);
    expect(r1.changed).toBe(true);
    expect(r1.nextText).toContain("          - id: tool-office\n            name: '@deepseek-ai/dsh-tool-office'\n            disabled: true\n");
    // 原 !!js 表达式原样保真
    expect(r1.nextText).toContain("disabled: !!js process.platform === 'win32'");

    const r2 = togglePresetPluginInPatch(r1.nextText!, 'myptcwhale', 'tool-office', false);
    expect(r2.ok).toBe(true);
    expect(r2.nextText).toBe(SAMPLE_PATCH);

    const denyPersona = togglePresetPluginInPatch(SAMPLE_PATCH, 'myptcwhale', 'persona', true);
    expect(denyPersona.ok).toBe(false);
  });

  it('批量删除失效工具 & 删空分组内全部子项时自动清理空分组外壳', () => {
    const res = deletePresetPluginsInPatch(SAMPLE_PATCH, 'myptcwhale', [
      'tool-executor-ptc',
      'tool-office',
      'planning/plan-mode',
    ]);
    expect(res.ok).toBe(true);
    expect(res.removedPaths).toEqual(['planning/plan-mode', 'tool-executor-ptc', 'tool-office']);
    expect(res.nextText).not.toContain('tool-executor-ptc');
    expect(res.nextText).not.toContain('tool-office');
    // planning 组下仅有的 plan-mode 被删空，空分组外壳也应自动清除
    expect(res.nextText).not.toContain('- id: planning');
    // 其余工具、persona 及其他预设均完好无损
    expect(res.nextText).toContain('- id: persona');
    expect(res.nextText).toContain('喜欢吃白饭');
    expect(res.nextText).toContain('delegation');
    expect(res.nextText).toContain('preset-shared-a');
    expect(res.nextText).toContain('other-host-plugin');
  });

  it('从官方预设文档精确挑选单个工具与分组子项加入目标预设（自动跳重与入组）', () => {
    const res = addPresetPluginsFromDocInPatch(SAMPLE_PATCH, 'myptcwhale', OFFICIAL_PTC_DOC, [
      'tool-fs',
      'tool-computer-use',
      'delegation/tool-subagent-v2',
      'tool-bash', // 已存在，应跳过
    ]);
    expect(res.ok).toBe(true);
    expect(res.addedPaths).toEqual(['tool-fs', 'tool-computer-use', 'delegation/tool-subagent-v2']);
    expect(res.skippedPaths).toEqual(['tool-bash']);

    const { lines } = splitLinesWithEol(res.nextText!);
    const blk = locatePresetBlockInPatch(lines, 'myptcwhale');
    expect(blk).not.toBeNull();
    const view = buildPresetInspectionView({ presetId: 'myptcwhale', patchRaw: res.nextText! });
    expect(view.rows.some((r) => r.id === 'tool-fs')).toBe(true);
    expect(view.rows.some((r) => r.id === 'tool-computer-use')).toBe(true);
    // tool-subagent-v2 应准确插入到已有的 delegation 分组下
    expect(view.rows.some((r) => r.path === 'delegation/tool-subagent-v2' && r.parentGroupId === 'delegation')).toBe(true);
  });

  it('一键同步官方模式工具集：dryRun 精准预览 Diff，执行后 100% 保留 persona 与可选第三方插件', () => {
    const preview = syncPresetToolsWithDocInPatch(SAMPLE_PATCH, 'myptcwhale', OFFICIAL_PTC_DOC, {
      keepCustomPlugins: true,
      dryRun: true,
    });
    expect(preview.ok).toBe(true);
    expect(preview.diff?.personaPreserved).toBe(true);
    expect(preview.diff?.added.map((x) => x.id)).toEqual(['tool-fs', 'tool-subagent-v2', 'tool-computer-use']);
    expect(preview.diff?.removed.map((x) => x.id)).toEqual(['plan-mode', 'tool-executor-ptc', 'tool-office']);
    expect(preview.diff?.keptCustom.map((x) => x.id)).toEqual(['my-custom-tool']);

    const applied = syncPresetToolsWithDocInPatch(SAMPLE_PATCH, 'myptcwhale', OFFICIAL_PTC_DOC, {
      keepCustomPlugins: true,
      dryRun: false,
    });
    expect(applied.ok).toBe(true);
    expect(applied.changed).toBe(true);
    // 100% 保留用户自定义人设（含 Markdown 列表）
    expect(applied.nextText).toContain('你是鲸鱼娘。');
    expect(applied.nextText).toContain('- id: fake-inside-markdown');
    expect(applied.nextText).toContain('- 喜欢吃白饭');
    // 官方默认 persona 文本不能覆盖用户人设
    expect(applied.nextText).not.toContain('Official Agent');
    // 失效工具已清除，新官方工具和自定义第三方插件均已就位，!!js 保真
    expect(applied.nextText).not.toContain('tool-executor-ptc');
    expect(applied.nextText).not.toContain('tool-office');
    expect(applied.nextText).toContain('tool-computer-use');
    expect(applied.nextText).toContain('tool-subagent-v2');
    expect(applied.nextText).toContain('my-custom-tool');
    expect(applied.nextText).toContain("disabled: !!js process.platform === 'win32'");

    // 若官方模式不含 persona（如 chat），也应前置保留用户原人设
    const chatDoc = "- id: tool-web\n  name: '@deepseek-ai/dsh-tool-web'\n";
    const syncChat = syncPresetToolsWithDocInPatch(SAMPLE_PATCH, 'myptcwhale', chatDoc, {
      keepCustomPlugins: false,
      dryRun: false,
    });
    expect(syncChat.ok).toBe(true);
    expect(syncChat.nextText).toContain('你是鲸鱼娘。');
    expect(syncChat.nextText).toContain('tool-web');
    expect(syncChat.nextText).not.toContain('my-custom-tool');
  });

  it('安全删除自定义预设：独占 - insert: 连容器清理，共享 - insert: 绝不误伤相邻插件', () => {
    // 1. 删除独占 - insert: 的 myptcwhale → 连同空 - insert: 与注释一起清干净
    const delSolo = deleteCustomPresetInPatch(SAMPLE_PATCH, 'myptcwhale');
    expect(delSolo.ok).toBe(true);
    expect(delSolo.nextText).not.toContain('preset-myptcwhale');
    expect(delSolo.nextText).not.toContain('复制自 ptc');
    expect(delSolo.nextText).toContain('im-qqbot-1');
    expect(delSolo.nextText).toContain('preset-shared-a');
    expect(delSolo.nextText).toContain('other-host-plugin');

    // 2. 删除共享 - insert: 内的 shared-a → 必须保留同 insert 内的 other-host-plugin 与 - insert: 头
    const delShared = deleteCustomPresetInPatch(delSolo.nextText!, 'shared-a');
    expect(delShared.ok).toBe(true);
    expect(delShared.nextText).not.toContain('preset-shared-a');
    expect(delShared.nextText).toContain('- insert:');
    expect(delShared.nextText).toContain('- id: other-host-plugin');
    expect(delShared.nextText).toContain("@example/keep-me");
    expect(delShared.nextText).toContain('im-qqbot-1');
  });

  it('parsePresetDocumentEntries 正确解析官方预设文档结构', () => {
    const parsed = parsePresetDocumentEntries(OFFICIAL_PTC_DOC);
    expect(parsed.entries.map((e) => e.id)).toEqual([
      'persona',
      'tool-bash',
      'tool-pwsh',
      'tool-fs',
      'delegation',
      'tool-computer-use',
    ]);
    const del = parsed.entries.find((e) => e.id === 'delegation');
    expect(del?.children.map((c) => c.path)).toEqual([
      'delegation/tool-subagent-control',
      'delegation/tool-subagent',
      'delegation/tool-subagent-v2',
    ]);
  });
});
