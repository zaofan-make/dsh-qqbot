import { describe, expect, it } from 'vitest';
import yaml from 'js-yaml';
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

  // ── PR #184 CodeRabbit R1 回归测试（全部 8 处 core 边界场景） ──

  it('向 config 后带有 isolate 的分组添加子项时，精准插入到 config 块内、isolate 之前', () => {
    const patchWithTrailingIsolate = [
      '- insert:',
      '    - id: preset-g1',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: g1',
      '        name: G1',
      '        plugins:',
      '          - id: persona',
      "            name: '@deepseek-ai/dsh-persona'",
      '            config:',
      '              prefix: hi',
      '          - id: delegation',
      '            name: cordis:group',
      '            group: true',
      '            config:',
      '              - id: tool-subagent',
      "                name: '@deepseek-ai/dsh-tool-subagent'",
      '            isolate:',
      '              subagent: true',
      '',
    ].join('\n');

    const res = addPresetPluginsFromDocInPatch(patchWithTrailingIsolate, 'g1', OFFICIAL_PTC_DOC, [
      'delegation/tool-subagent-v2',
    ]);
    expect(res.ok).toBe(true);
    expect(res.addedPaths).toEqual(['delegation/tool-subagent-v2']);
    const text = res.nextText!;
    // 新子项必须出现在 isolate: 之前，且缩进归属 delegation/config 下
    expect(text.indexOf('tool-subagent-v2')).toBeGreaterThan(-1);
    expect(text.indexOf('tool-subagent-v2')).toBeLessThan(text.indexOf('isolate:'));
    const view = buildPresetInspectionView({ presetId: 'g1', patchRaw: text });
    expect(view.rows.some((r) => r.path === 'delegation/tool-subagent-v2' && r.parentGroupId === 'delegation')).toBe(true);
  });

  it('末项恰好是分组且同时添加该分组子项和顶层工具时，子项先入组、顶层工具跟在分组后', () => {
    const patchEndingWithGroup = [
      '- insert:',
      '    - id: preset-g2',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: g2',
      '        name: G2',
      '        plugins:',
      '          - id: persona',
      "            name: '@deepseek-ai/dsh-persona'",
      '          - id: delegation',
      '            name: cordis:group',
      '            group: true',
      '            config:',
      '              - id: tool-subagent',
      "                name: '@deepseek-ai/dsh-tool-subagent'",
      '',
    ].join('\n');

    const res = addPresetPluginsFromDocInPatch(patchEndingWithGroup, 'g2', OFFICIAL_PTC_DOC, [
      'tool-computer-use',
      'delegation/tool-subagent-v2',
    ]);
    expect(res.ok).toBe(true);
    const view = buildPresetInspectionView({ presetId: 'g2', patchRaw: res.nextText! });
    // tool-subagent-v2 在 delegation 组内，tool-computer-use 是顶层条目（depth=0）
    expect(view.rows.find((r) => r.id === 'tool-subagent-v2')).toMatchObject({
      parentGroupId: 'delegation',
      depth: 1,
    });
    expect(view.rows.find((r) => r.id === 'tool-computer-use')).toMatchObject({
      depth: 0,
    });
    expect(view.rows.find((r) => r.id === 'tool-computer-use')?.parentGroupId).toBeUndefined();
  });

  it('包含 persona 的分组禁止被直接删除或停用（UI 标志与写盘函数双重保护）', () => {
    const patchWithGroupedPersona = [
      '- insert:',
      '    - id: preset-gp',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: gp',
      '        name: GP',
      '        plugins:',
      '          - id: core-group',
      '            name: cordis:group',
      '            group: true',
      '            config:',
      '              - id: persona',
      "                name: '@deepseek-ai/dsh-persona'",
      '                config:',
      '                  prefix: 组内人设',
      '              - id: tool-web',
      "                name: '@deepseek-ai/dsh-tool-web'",
      '',
    ].join('\n');

    const view = buildPresetInspectionView({ presetId: 'gp', patchRaw: patchWithGroupedPersona });
    expect(view.rows.find((r) => r.id === 'core-group')).toMatchObject({
      canDelete: false,
      canToggle: false,
    });
    expect(deletePresetPluginsInPatch(patchWithGroupedPersona, 'gp', ['core-group']).ok).toBe(false);
    expect(deletePresetPluginsInPatch(patchWithGroupedPersona, 'gp', ['core-group/persona']).ok).toBe(false);
    expect(togglePresetPluginInPatch(patchWithGroupedPersona, 'gp', 'core-group', true).ok).toBe(false);
    // 同组内普通工具仍可正常删除
    const delOther = deletePresetPluginsInPatch(patchWithGroupedPersona, 'gp', ['core-group/tool-web']);
    expect(delOther.ok).toBe(true);
    expect(delOther.nextText).toContain('组内人设');
    expect(delOther.nextText).not.toContain('tool-web');
  });

  it('disabled 位于列表项首行（- disabled: ...）时，启停均保留合法的 YAML 列表项标记', () => {
    const patchFirstLineDisabled = [
      '- insert:',
      '    - id: preset-d1',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: d1',
      '        name: D1',
      '        plugins:',
      '          - id: persona',
      "            name: '@deepseek-ai/dsh-persona'",
      '          - disabled: false',
      '            id: tool-a',
      "            name: '@deepseek-ai/dsh-tool-a'",
      '',
    ].join('\n');

    const rDisable = togglePresetPluginInPatch(patchFirstLineDisabled, 'd1', 'tool-a', true);
    expect(rDisable.ok).toBe(true);
    expect(rDisable.nextText).toContain('          - disabled: true\n            id: tool-a\n');

    const rEnable = togglePresetPluginInPatch(rDisable.nextText!, 'd1', 'tool-a', false);
    expect(rEnable.ok).toBe(true);
    expect(rEnable.nextText).toContain("          - id: tool-a\n            name: '@deepseek-ai/dsh-tool-a'\n");
    const view = buildPresetInspectionView({ presetId: 'd1', patchRaw: rEnable.nextText! });
    expect(view.rows.find((r) => r.id === 'tool-a')?.disabledState).toBe('enabled');
  });

  it('同步官方工具集时：分组内 persona、混合分组第三方插件均精准保留，且 dryRun 精确反映 disabled 差异', () => {
    const patchMixed = [
      '- insert:',
      '    - id: preset-mix',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: mix',
      '        name: Mix',
      '        plugins:',
      '          - id: persona-wrap',
      '            name: cordis:group',
      '            group: true',
      '            config:',
      '              - id: persona',
      "                name: '@deepseek-ai/dsh-persona'",
      '                config:',
      '                  prefix: 嵌套猫猫人设',
      '          - id: delegation',
      '            name: cordis:group',
      '            group: true',
      '            config:',
      '              - id: tool-subagent',
      "                name: '@deepseek-ai/dsh-tool-subagent'",
      '                disabled: true',
      '              - id: my-sub-custom',
      "                name: '@acme/sub-helper'",
      '          - id: custom-mix-group',
      '            name: cordis:group',
      '            group: true',
      '            config:',
      '              - id: old-official',
      "                name: '@deepseek-ai/dsh-old-tool'",
      '              - id: my-grp-plugin',
      "                name: '@acme/grp-plugin'",
      '            isolate:',
      '              customRealm: true',
      '',
    ].join('\n');

    const res = syncPresetToolsWithDocInPatch(patchMixed, 'mix', OFFICIAL_PTC_DOC, {
      keepCustomPlugins: true,
      dryRun: false,
    });
    expect(res.ok).toBe(true);
    expect(res.diff?.personaPreserved).toBe(true);
    expect(res.diff?.keptCustom.map((x) => x.id)).toEqual(['my-sub-custom', 'my-grp-plugin']);
    // 嵌套人设被完整保留，官方人设未覆盖
    expect(res.nextText).toContain('嵌套猫猫人设');
    expect(res.nextText).not.toContain('Official Agent');
    // delegation 里的第三方叶子并入官方 delegation 分组，非官方分组只留第三方叶子+isolate，踢掉旧官方插件
    expect(res.nextText).toContain('@acme/sub-helper');
    expect(res.nextText).toContain('@acme/grp-plugin');
    expect(res.nextText).toContain('customRealm: true');
    expect(res.nextText).not.toContain('@deepseek-ai/dsh-old-tool');

    // dryRun 精度测试：当仅有一个同名工具的 disabled: true 被同步恢复，added/removed 都为空但 changed 必须为 true
    const sameToolsDisabledPatch = [
      '- insert:',
      '    - id: preset-same',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: same',
      '        name: Same',
      '        plugins:',
      '          - id: tool-web',
      "            name: '@deepseek-ai/dsh-tool-web'",
      '            disabled: true',
      '',
    ].join('\n');
    const simpleOfficial = "- id: tool-web\n  name: '@deepseek-ai/dsh-tool-web'\n";
    const dry = syncPresetToolsWithDocInPatch(sameToolsDisabledPatch, 'same', simpleOfficial, { dryRun: true });
    expect(dry.ok).toBe(true);
    expect(dry.diff?.added).toHaveLength(0);
    expect(dry.diff?.removed).toHaveLength(0);
    expect(dry.changed).toBe(true);
  });

  it('listPatchPresetIds 不受 YAML 键顺序（name 在 config 之后）影响', () => {
    const patchReversedKeys = [
      '- insert:',
      '    - id: preset-rev',
      '      config:',
      '        id: rev-order',
      '        name: 反序键预设',
      '        plugins:',
      '          - id: persona',
      "            name: '@deepseek-ai/dsh-persona'",
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '',
    ].join('\n');
    expect([...listPatchPresetIds(patchReversedKeys)]).toEqual(['rev-order']);
  });

  // ── Gemini 独立复审 6 处边界回归测试 ──

  it('首行不是 - id:（如 - name: 开头）的预设可正常定位、编辑与删除，validatePatchIntegrity 兼容任意键序', () => {
    const patchNameFirst = [
      '- insert:',
      "    - name: '@deepseek-ai/dsh-agent-preset'",
      '      id: preset-nf',
      '      config:',
      '        id: nf',
      '        name: NameFirst',
      '        plugins:',
      '          - id: persona',
      "            name: '@deepseek-ai/dsh-persona'",
      '          - id: tool-x',
      "            name: '@deepseek-ai/dsh-tool-x'",
      '',
    ].join('\n');
    expect([...listPatchPresetIds(patchNameFirst)]).toEqual(['nf']);
    const toggled = togglePresetPluginInPatch(patchNameFirst, 'nf', 'tool-x', true);
    expect(toggled.ok).toBe(true);
    expect(toggled.nextText).toContain('disabled: true');
    const deleted = deleteCustomPresetInPatch(toggled.nextText!, 'nf');
    expect(deleted.ok).toBe(true);
    expect(deleted.nextText).not.toContain('preset-nf');
  });

  it('行内空数组 plugins: [] 与 config: [] 添加/同步时剥离 []，删光顶层插件时写回 plugins: []', () => {
    const patchEmptyArrays = [
      '- insert:',
      '    - id: preset-empty',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: empty-p',
      '        name: EmptyP',
      '        plugins: []',
      '',
    ].join('\n');
    const added = addPresetPluginsFromDocInPatch(patchEmptyArrays, 'empty-p', OFFICIAL_PTC_DOC, ['tool-fs']);
    expect(added.ok).toBe(true);
    expect(added.nextText).not.toContain('plugins: []');
    expect(added.nextText).toContain('        plugins:\n          - id: tool-fs');
    const emptied = deletePresetPluginsInPatch(added.nextText!, 'empty-p', ['tool-fs']);
    expect(emptied.ok).toBe(true);
    expect(emptied.nextText).toContain('plugins: []');

    const patchEmptyGroupCfg = [
      '- insert:',
      '    - id: preset-eg',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: eg',
      '        name: EG',
      '        plugins:',
      '          - id: delegation',
      '            name: cordis:group',
      '            group: true',
      '            config: []',
      '            isolate:',
      '              sub: true',
      '',
    ].join('\n');
    const addedChild = addPresetPluginsFromDocInPatch(patchEmptyGroupCfg, 'eg', OFFICIAL_PTC_DOC, ['delegation/tool-subagent-v2']);
    expect(addedChild.ok).toBe(true);
    expect(addedChild.nextText).not.toContain('config: []');
    expect(addedChild.nextText!.indexOf('tool-subagent-v2')).toBeLessThan(addedChild.nextText!.indexOf('isolate:'));
  });

  it('首行块标量 - note: |- 不吞掉同条目兄弟属性，且 0 缩进 YAML 序列正常解析', () => {
    const patchZeroIndentAndDashScalar = [
      '- insert:',
      '    - id: preset-z',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: zero-p',
      '        name: ZeroP',
      '        plugins:',
      '        - note: |-',
      '            多行备注',
      '          id: tool-note',
      "          name: '@deepseek-ai/dsh-tool-note'",
      '        - id: grp0',
      '          name: cordis:group',
      '          group: true',
      '          config:',
      '          - id: child0',
      "            name: '@deepseek-ai/dsh-child0'",
      '',
    ].join('\n');
    const view = buildPresetInspectionView({ presetId: 'zero-p', patchRaw: patchZeroIndentAndDashScalar });
    expect(view.rows.some((r) => r.id === 'tool-note')).toBe(true);
    expect(view.rows.some((r) => r.path === 'grp0/child0')).toBe(true);
    // 给首行是块标量的条目停用时，disabled: true 不得插进块标量正文里
    const t = togglePresetPluginInPatch(patchZeroIndentAndDashScalar, 'zero-p', 'tool-note', true);
    expect(t.ok).toBe(true);
    expect(t.nextText).toContain("          name: '@deepseek-ai/dsh-tool-note'\n          disabled: true\n");
  });

  it('删除带 after: 属性的 - insert: 预设时绝不误伤 after: 或下一个顶层块的注释', () => {
    const patchWithAfterAndComment = [
      '# ── 预设 A ──',
      '- insert:',
      '    - id: preset-solo-after',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: solo-after',
      '        name: SoloAfter',
      '        plugins:',
      '          - id: tool-a',
      "            name: '@deepseek-ai/dsh-tool-a'",
      '  after: base-slot',
      '',
      '# ── 下一个顶层账号（注释必须保留）──',
      '- id: im-qqbot-keep',
      '  name: "@zaofan/dsh-qqbot"',
      '',
    ].join('\n');
    const delSolo = deleteCustomPresetInPatch(patchWithAfterAndComment, 'solo-after');
    expect(delSolo.ok).toBe(true);
    expect(delSolo.nextText).not.toContain('preset-solo-after');
    expect(delSolo.nextText).not.toContain('after: base-slot');
    expect(delSolo.nextText).toContain('# ── 下一个顶层账号（注释必须保留）──');
    expect(delSolo.nextText).toContain('- id: im-qqbot-keep');

    const patchMultiWithAfter = [
      '- insert:',
      '    - id: other-first',
      "      name: '@example/first'",
      '    - id: preset-tail-after',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: tail-after',
      '        name: TailAfter',
      '        plugins:',
      '          - id: tool-a',
      "            name: '@deepseek-ai/dsh-tool-a'",
      '  after: base-slot',
      '',
    ].join('\n');
    const delTail = deleteCustomPresetInPatch(patchMultiWithAfter, 'tail-after');
    expect(delTail.ok).toBe(true);
    expect(delTail.nextText).not.toContain('preset-tail-after');
    expect(delTail.nextText).toContain('- id: other-first');
    expect(delTail.nextText).toContain('  after: base-slot');
  });

  it('跨分组同名 id 精确 path 优先（删/切顶层 foo 绝不误伤 g1/foo），且同时传已存在分组和其新子项不会丢子项', () => {
    const patchSameId = [
      '- insert:',
      '    - id: preset-dup',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: dup',
      '        name: Dup',
      '        plugins:',
      '          - id: g1',
      '            name: cordis:group',
      '            group: true',
      '            config:',
      '              - id: foo',
      "                name: '@deepseek-ai/dsh-foo-in-g1'",
      '          - id: foo',
      "            name: '@deepseek-ai/dsh-foo-top'",
      '',
    ].join('\n');
    const t = togglePresetPluginInPatch(patchSameId, 'dup', 'foo', true);
    expect(t.ok).toBe(true);
    const vAfterToggle = buildPresetInspectionView({ presetId: 'dup', patchRaw: t.nextText! });
    expect(vAfterToggle.rows.find((r) => r.path === 'foo')?.disabledState).toBe('disabled');
    expect(vAfterToggle.rows.find((r) => r.path === 'g1/foo')?.disabledState).toBe('enabled');

    const d = deletePresetPluginsInPatch(patchSameId, 'dup', ['foo']);
    expect(d.ok).toBe(true);
    expect(d.removedPaths).toEqual(['foo']);
    expect(d.nextText).toContain('@deepseek-ai/dsh-foo-in-g1');
    expect(d.nextText).not.toContain('@deepseek-ai/dsh-foo-top');

    // 目标已有 delegation 分组时，同时传 ['delegation', 'delegation/tool-subagent-v2'] 仍应成功加入子项
    const addBoth = addPresetPluginsFromDocInPatch(SAMPLE_PATCH, 'myptcwhale', OFFICIAL_PTC_DOC, [
      'delegation',
      'delegation/tool-subagent-v2',
    ]);
    expect(addBoth.ok).toBe(true);
    expect(addBoth.addedPaths).toEqual(['delegation/tool-subagent-v2']);
    expect(addBoth.nextText).toContain('tool-subagent-v2');
  });

  // ── CodeRabbit R2 嵌套分组（深度 >= 2）专项回归测试（含真实 js-yaml 解析校验） ──

  it('同位置同时添加浅层 g/outer-new 与深层 g/h/inner-new（任意选择顺序）均产出合法 YAML', () => {
    const targetPatch = [
      '- insert:',
      '    - id: preset-nest1',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: nest1',
      '        name: Nest1',
      '        plugins:',
      '          - id: g',
      '            name: cordis:group',
      '            group: true',
      '            config:',
      '              - id: h',
      '                name: cordis:group',
      '                group: true',
      '                config:',
      '                  - id: old',
      "                    name: '@deepseek-ai/dsh-old'",
      '',
    ].join('\n');

    const srcDoc = [
      '- id: g',
      '  name: cordis:group',
      '  group: true',
      '  config:',
      '    - id: outer-new',
      "      name: '@deepseek-ai/dsh-outer-new'",
      '    - id: h',
      '      name: cordis:group',
      '      group: true',
      '      config:',
      '        - id: inner-new',
      "          name: '@deepseek-ai/dsh-inner-new'",
      '- id: top-new',
      "  name: '@deepseek-ai/dsh-top-new'",
      '',
    ].join('\n');

    // 先选浅层/顶层、再选深层（最容易触发同位置深度倒序 bug 的顺序）
    const res = addPresetPluginsFromDocInPatch(targetPatch, 'nest1', srcDoc, [
      'top-new',
      'g/outer-new',
      'g/h/inner-new',
    ]);
    expect(res.ok).toBe(true);
    expect(res.addedPaths).toEqual(['top-new', 'g/outer-new', 'g/h/inner-new']);
    // 必须被真实 js-yaml 完整解析无报错
    const parsed = yaml.load(res.nextText!) as any[];
    const plugins = parsed[0].insert[0].config.plugins;
    expect(plugins.map((x: any) => x.id)).toEqual(['g', 'top-new']);
    expect(plugins[0].config.map((x: any) => x.id)).toEqual(['h', 'outer-new']);
    expect(plugins[0].config[0].config.map((x: any) => x.id)).toEqual(['old', 'inner-new']);
  });

  it('缺失中间嵌套分组外壳时，沿来源祖先链接回目标最近的既有祖先分组并继承停用/隔离配置', () => {
    const targetPatch = [
      '- insert:',
      '    - id: preset-nest2',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: nest2',
      '        name: Nest2',
      '        plugins:',
      '          - id: g',
      '            name: cordis:group',
      '            group: true',
      '            disabled: true',
      '            config: []',
      '            isolate:',
      '              gRealm: true',
      '',
    ].join('\n');

    const srcDoc = [
      '- id: g',
      '  name: cordis:group',
      '  group: true',
      '  config:',
      '    - id: h',
      '      name: cordis:group',
      '      group: true',
      '      isolate:',
      '        hRealm: true',
      '      config:',
      '        - id: new-a',
      "          name: '@deepseek-ai/dsh-new-a'",
      '        - id: new-b',
      "          name: '@deepseek-ai/dsh-new-b'",
      '',
    ].join('\n');

    const res = addPresetPluginsFromDocInPatch(targetPatch, 'nest2', srcDoc, ['g/h/new-a', 'g/h/new-b']);
    expect(res.ok).toBe(true);
    const parsed = yaml.load(res.nextText!) as any[];
    const plugins = parsed[0].insert[0].config.plugins;
    // 顶层只有 g（h 接回了 g 下，绝未逃逸到顶层）
    expect(plugins).toHaveLength(1);
    expect(plugins[0].id).toBe('g');
    expect(plugins[0].disabled).toBe(true);
    expect(plugins[0].isolate).toEqual({ gRealm: true });
    // g 下只有一个合并后的 h 外壳，内含 new-a 与 new-b 且保留 hRealm
    expect(plugins[0].config).toHaveLength(1);
    expect(plugins[0].config[0].id).toBe('h');
    expect(plugins[0].config[0].isolate).toEqual({ hRealm: true });
    expect(plugins[0].config[0].config.map((x: any) => x.id)).toEqual(['new-a', 'new-b']);
    // 视图中 g/h/new-a 继承父级 g 的 disabled 状态
    const view = buildPresetInspectionView({ presetId: 'nest2', patchRaw: res.nextText! });
    expect(view.rows.find((r) => r.path === 'g/h/new-a')?.status).toBe('disabled');
  });

  it('同步官方工具集保留多层嵌套第三方叶子（outer/inner/custom）时，完整保留中间分组的 disabled 与 isolate', () => {
    const targetPatch = [
      '- insert:',
      '    - id: preset-nest3',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: nest3',
      '        name: Nest3',
      '        plugins:',
      '          - id: persona',
      "            name: '@deepseek-ai/dsh-persona'",
      '            config:',
      '              prefix: 嵌套同步人设',
      '          - id: outer',
      '            name: cordis:group',
      '            group: true',
      '            isolate:',
      '              outerRealm: true',
      '            config:',
      '              - id: old-drop',
      "                name: '@deepseek-ai/dsh-old-drop'",
      '              - id: inner',
      '                name: cordis:group',
      '                group: true',
      '                disabled: true',
      '                isolate:',
      '                  innerRealm: true',
      '                config:',
      '                  - id: custom',
      "                    name: '@acme/tool'",
      '                  - id: inner-old-drop',
      "                    name: '@deepseek-ai/dsh-inner-drop'",
      '',
    ].join('\n');

    const officialDoc = [
      '- id: persona',
      "  name: '@deepseek-ai/dsh-persona'",
      '  config:',
      '    prefix: Official',
      '- id: tool-web',
      "  name: '@deepseek-ai/dsh-tool-web'",
      '',
    ].join('\n');

    const res = syncPresetToolsWithDocInPatch(targetPatch, 'nest3', officialDoc, {
      keepCustomPlugins: true,
      dryRun: false,
    });
    expect(res.ok).toBe(true);
    expect(res.diff?.keptCustom.map((x) => x.path)).toEqual(['outer/inner/custom']);

    const parsed = yaml.load(res.nextText!) as any[];
    const plugins = parsed[0].insert[0].config.plugins;
    const outer = plugins.find((x: any) => x.id === 'outer');
    expect(outer).toBeDefined();
    expect(outer.isolate).toEqual({ outerRealm: true });
    expect(outer.config).toHaveLength(1);
    const inner = outer.config[0];
    expect(inner.id).toBe('inner');
    expect(inner.disabled).toBe(true);
    expect(inner.isolate).toEqual({ innerRealm: true });
    expect(inner.config.map((x: any) => x.id)).toEqual(['custom']);
    // 同步后检查视图中 outer/inner/custom 仍继承 inner 的 disabled 状态且路径一致
    const view = buildPresetInspectionView({ presetId: 'nest3', patchRaw: res.nextText! });
    expect(view.rows.find((r) => r.path === 'outer/inner/custom')?.status).toBe('disabled');
  });

  // ── CodeRabbit R3 5 处边界回归测试（含真实 js-yaml 解析校验） ──

  it('诊断匹配不忽略模块名冲突：健康 g1/foo 与失效顶层 foo 模块名不同时绝不误标 g1/foo', () => {
    const patch = [
      '- insert:',
      '    - id: preset-diag',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: diag-dup',
      '        name: DiagDup',
      '        plugins:',
      '          - id: g1',
      '            name: cordis:group',
      '            group: true',
      '            config:',
      '              - id: foo',
      "                name: '@deepseek-ai/dsh-foo-in-g1'",
      '          - id: foo',
      "            name: '@deepseek-ai/dsh-foo-top'",
      '',
    ].join('\n');
    const view = buildPresetInspectionView({
      presetId: 'diag-dup',
      broken: 'foo (@deepseek-ai/dsh-foo-top): never started',
      patchRaw: patch,
      inventoryRows: [
        { entryId: 'g1/foo', moduleName: '@deepseek-ai/dsh-foo-in-g1', enabled: true, fiberState: 2 },
      ],
    });
    expect(view.rows.find((r) => r.path === 'foo')?.status).toBe('failed');
    expect(view.rows.find((r) => r.path === 'g1/foo')?.status).toBe('active');
    expect(view.rows.find((r) => r.path === 'g1/foo')?.error).toBeUndefined();
    expect(view.stats.failed).toBe(1);
  });

  it('切换多行 disabled: !!js | 时整体替换和删除多行值并产出合法 YAML', () => {
    const patch = [
      '- insert:',
      '    - id: preset-mld',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: mld',
      '        name: MultiLineDisabled',
      '        plugins:',
      '          - id: tool-cond',
      "            name: '@deepseek-ai/dsh-tool-cond'",
      '            disabled: !!js |',
      "              process.platform === 'win32'",
      '          - disabled: !!js |',
      "              process.platform !== 'win32'",
      '            id: tool-cond-head',
      "            name: '@deepseek-ai/dsh-tool-cond-head'",
      '',
    ].join('\n');

    // 1. 普通属性位多行 disabled → 强制停用 → 再启用
    const d1 = togglePresetPluginInPatch(patch, 'mld', 'tool-cond', true);
    expect(d1.ok).toBe(true);
    const d1WithoutHeadJs = d1.nextText!.replace(/!!js \|/g, '|');
    const parsedD1 = yaml.load(d1WithoutHeadJs) as any[];
    expect(parsedD1[0].insert[0].config.plugins[0].disabled).toBe(true);

    const e1 = togglePresetPluginInPatch(d1.nextText!, 'mld', 'tool-cond', false);
    expect(e1.ok).toBe(true);
    const parsedE1 = yaml.load(e1.nextText!.replace(/!!js \|/g, '|')) as any[];
    expect(parsedE1[0].insert[0].config.plugins[0].disabled).toBeUndefined();

    // 2. 直接对原始多行 !!js | 执行启用（删除整段多行 disabled）
    const eDirect = togglePresetPluginInPatch(patch, 'mld', 'tool-cond', false);
    expect(eDirect.ok).toBe(true);
    const parsedED = yaml.load(eDirect.nextText!.replace(/!!js \|/g, '|')) as any[];
    expect(parsedED[0].insert[0].config.plugins[0].disabled).toBeUndefined();

    // 3. 首行 `- disabled: !!js |` → 强制停用 → 再启用（继承 `- ` 列表标记）
    const d2 = togglePresetPluginInPatch(eDirect.nextText!, 'mld', 'tool-cond-head', true);
    expect(d2.ok).toBe(true);
    const parsedD2 = yaml.load(d2.nextText!) as any[];
    expect(parsedD2[0].insert[0].config.plugins[1].disabled).toBe(true);
    const e2 = togglePresetPluginInPatch(d2.nextText!, 'mld', 'tool-cond-head', false);
    expect(e2.ok).toBe(true);
    const parsedE2 = yaml.load(e2.nextText!) as any[];
    expect(parsedE2[0].insert[0].config.plugins[1].id).toBe('tool-cond-head');
    expect(parsedE2[0].insert[0].config.plugins[1].disabled).toBeUndefined();
  });

  it('目标分组 config 为非空行内数组时明确拒绝追加，防止破坏 YAML', () => {
    const patchInlineArr = [
      '- insert:',
      '    - id: preset-inline',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: inline-g',
      '        name: InlineG',
      '        plugins:',
      '          - id: g',
      '            name: cordis:group',
      '            group: true',
      "            config: [{ id: old, name: '@deepseek-ai/old' }]",
      '',
    ].join('\n');
    const srcDoc = [
      '- id: g',
      '  name: cordis:group',
      '  group: true',
      '  config:',
      '    - id: added',
      "      name: '@deepseek-ai/added'",
      '',
    ].join('\n');
    const res = addPresetPluginsFromDocInPatch(patchInlineArr, 'inline-g', srcDoc, ['g/added']);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('非空行内数组');
  });

  it('顶层哨兵不与名为 __ROOT__ 的合法分组碰撞', () => {
    const patchRootGrp = [
      '- insert:',
      '    - id: preset-rootgrp',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: rootgrp',
      '        name: RootGrp',
      '        plugins:',
      '          - id: __ROOT__',
      '            name: cordis:group',
      '            group: true',
      '            config:',
      '              - id: old',
      "                name: '@deepseek-ai/old'",
      '',
    ].join('\n');
    const srcDoc = [
      '- id: top',
      "  name: '@deepseek-ai/top'",
      '- id: __ROOT__',
      '  name: cordis:group',
      '  group: true',
      '  config:',
      '    - id: child',
      "      name: '@deepseek-ai/child'",
      '',
    ].join('\n');
    const res = addPresetPluginsFromDocInPatch(patchRootGrp, 'rootgrp', srcDoc, ['top', '__ROOT__/child']);
    expect(res.ok).toBe(true);
    const parsed = yaml.load(res.nextText!) as any[];
    const plugins = parsed[0].insert[0].config.plugins;
    expect(plugins.map((x: any) => x.id)).toEqual(['__ROOT__', 'top']);
    expect(plugins[0].config.map((x: any) => x.id)).toEqual(['old', 'child']);
  });

  it('同步官方工具集时，无 id 的第三方插件不因位置路径 #1 碰撞而被静默删除', () => {
    const targetPatch = [
      '- insert:',
      '    - id: preset-anon',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: anon-p',
      '        name: AnonP',
      '        plugins:',
      '          - id: persona',
      "            name: '@deepseek-ai/dsh-persona'",
      '          - name: my-third',
      '',
    ].join('\n');
    const sourceDoc = [
      '- id: persona',
      "  name: '@deepseek-ai/dsh-persona'",
      "- name: '@deepseek-ai/other'",
      '',
    ].join('\n');

    const keep = syncPresetToolsWithDocInPatch(targetPatch, 'anon-p', sourceDoc, { keepCustomPlugins: true });
    expect(keep.ok).toBe(true);
    expect(keep.diff?.keptCustom.map((x) => x.moduleName)).toEqual(['my-third']);
    expect(keep.nextText).toContain('my-third');
    expect(keep.nextText).toContain('@deepseek-ai/other');

    const drop = syncPresetToolsWithDocInPatch(targetPatch, 'anon-p', sourceDoc, { keepCustomPlugins: false });
    expect(drop.ok).toBe(true);
    expect(drop.diff?.removed.map((x) => x.moduleName)).toEqual(['my-third']);
    expect(drop.nextText).not.toContain('my-third');
  });

  // ── CodeRabbit R4 回归测试：锚点/标签块序列、非空行内 config 一致拒绝、无 ID 分组不误合并 ──

  it('config 带 YAML 锚点（&tools）或标签（!!seq）的块序列正常解析子项：保护 persona 并同步保留第三方插件', () => {
    const makePatch = (cfgHeader: string) => [
      '- insert:',
      '    - id: preset-anch',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: anch-p',
      '        name: AnchP',
      '        plugins:',
      '          - id: g',
      '            name: cordis:group',
      '            group: true',
      `            config: ${cfgHeader}`,
      '              - id: persona',
      "                name: '@deepseek-ai/dsh-persona'",
      '                config:',
      '                  prefix: 锚点组内人设',
      '              - id: my-custom',
      "                name: '@acme/tool'",
      '              - id: old-tool',
      "                name: '@deepseek-ai/dsh-old'",
      '',
    ].join('\n');

    const offDoc = "- id: tool-web\n  name: '@deepseek-ai/dsh-tool-web'\n";

    for (const hdr of ['&tools', '!!seq', '&tools !!seq # 带注释']) {
      const patch = makePatch(hdr);
      // 1. 删除含 persona 的分组必须被拒绝
      const del = deletePresetPluginsInPatch(patch, 'anch-p', ['g']);
      expect(del.ok).toBe(false);
      // 2. 停用含 persona 的分组也必须被拒绝
      const tog = togglePresetPluginInPatch(patch, 'anch-p', 'g', true);
      expect(tog.ok).toBe(false);
      // 3. 同步官方工具集必须完整保留 persona 和第三方 @acme/tool，并移除旧官方 old-tool
      const synced = syncPresetToolsWithDocInPatch(patch, 'anch-p', offDoc, { keepCustomPlugins: true });
      expect(synced.ok).toBe(true);
      expect(synced.diff?.personaPreserved).toBe(true);
      expect(synced.diff?.keptCustom.map((x) => x.id)).toEqual(['my-custom']);
      expect(synced.nextText).toContain('锚点组内人设');
      expect(synced.nextText).toContain('@acme/tool');
      expect(synced.nextText).not.toContain('@deepseek-ai/dsh-old');
    }
  });

  it('非空行内数组 config 分组的删除、停用、同步与添加全部一致拒绝，不绕过 persona 保护', () => {
    const patch = [
      '- insert:',
      '    - id: preset-opq',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: opq-p',
      '        name: OpqP',
      '        plugins:',
      '          - id: g',
      '            name: cordis:group',
      '            group: true',
      "            config: [{ id: persona, name: '@deepseek-ai/dsh-persona' }, { id: c1, name: '@acme/tool' }]",
      '',
    ].join('\n');
    const offDoc = "- id: tool-web\n  name: '@deepseek-ai/dsh-tool-web'\n";

    const view = buildPresetInspectionView({ presetId: 'opq-p', patchRaw: patch });
    expect(view.rows.find((r) => r.id === 'g')).toMatchObject({ canToggle: false, canDelete: false });
    expect(deletePresetPluginsInPatch(patch, 'opq-p', ['g']).ok).toBe(false);
    expect(togglePresetPluginInPatch(patch, 'opq-p', 'g', true).ok).toBe(false);
    expect(syncPresetToolsWithDocInPatch(patch, 'opq-p', offDoc).ok).toBe(false);
  });

  it('同时添加两个内容不同的无 ID 分组（#0 与 #1）时绝不因 cordis:group 模块名相同而跳过第二个', () => {
    const emptyTarget = [
      '- insert:',
      '    - id: preset-ag',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: ag-p',
      '        name: AgP',
      '        plugins: []',
      '',
    ].join('\n');
    const srcDoc = [
      '- name: cordis:group',
      '  group: true',
      '  config:',
      '    - id: tool-a',
      "      name: '@deepseek-ai/dsh-a'",
      '- name: cordis:group',
      '  group: true',
      '  config:',
      '    - id: tool-b',
      "      name: '@deepseek-ai/dsh-b'",
      '',
    ].join('\n');

    const res = addPresetPluginsFromDocInPatch(emptyTarget, 'ag-p', srcDoc, ['#0', '#1']);
    expect(res.ok).toBe(true);
    expect(res.addedPaths).toEqual(['#0', '#1']);
    expect(res.skippedPaths).toEqual([]);
    const parsed = yaml.load(res.nextText!) as any[];
    const plugins = parsed[0].insert[0].config.plugins;
    expect(plugins).toHaveLength(2);
    expect(plugins[0].config[0].id).toBe('tool-a');
    expect(plugins[1].config[0].id).toBe('tool-b');

    // 重复添加相同内容的无 ID 分组仍会被精准跳重
    const dup = addPresetPluginsFromDocInPatch(res.nextText!, 'ag-p', srcDoc, ['#0']);
    expect(dup.ok).toBe(true);
    expect(dup.changed).toBe(false);
    expect(dup.skippedPaths).toEqual(['#0']);
  });

  // ── CodeRabbit R5 回归测试：普通插件行内 config 可编辑、多行 flow 数组分组拒编、带锚点 plugins 删空保留锚点 ──

  it('普通非分组插件含行内 config: {} 或 config: { timeout: 5000 } 时仍可正常启停、删除与同步', () => {
    const patch = [
      '- insert:',
      '    - id: preset-leafcfg',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: leafcfg',
      '        name: LeafCfg',
      '        plugins:',
      '          - id: persona',
      "            name: '@deepseek-ai/dsh-persona'",
      '            config: { prefix: hi }',
      '          - id: tool-a',
      "            name: '@deepseek-ai/dsh-tool-a'",
      '            config: { timeout: 5000 }',
      '          - id: custom-b',
      "            name: '@acme/custom-b'",
      '            config: {}',
      '',
    ].join('\n');
    const offDoc = "- id: tool-web\n  name: '@deepseek-ai/dsh-tool-web'\n";

    const view = buildPresetInspectionView({ presetId: 'leafcfg', patchRaw: patch });
    expect(view.rows.find((r) => r.id === 'tool-a')).toMatchObject({ canToggle: true, canDelete: true });
    expect(view.rows.find((r) => r.id === 'custom-b')).toMatchObject({ canToggle: true, canDelete: true });

    const tog = togglePresetPluginInPatch(patch, 'leafcfg', 'tool-a', true);
    expect(tog.ok).toBe(true);
    const del = deletePresetPluginsInPatch(patch, 'leafcfg', ['tool-a']);
    expect(del.ok).toBe(true);
    const synced = syncPresetToolsWithDocInPatch(patch, 'leafcfg', offDoc, { keepCustomPlugins: true });
    expect(synced.ok).toBe(true);
    expect(synced.nextText).toContain('prefix: hi');
    expect(synced.nextText).toContain('@acme/custom-b');
  });

  it('分组 config: &tools 后接跨行 flow 数组时被判为不透明并一致拒绝添加、删除、停用与同步', () => {
    const patch = [
      '- insert:',
      '    - id: preset-mflow',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: mflow',
      '        name: MultiFlow',
      '        plugins:',
      '          - id: g',
      '            name: cordis:group',
      '            group: true',
      '            config: &tools',
      "              [{ id: persona, name: '@deepseek-ai/dsh-persona', config: { prefix: keep-me } },",
      "               { id: custom, name: '@acme/tool' }]",
      '',
    ].join('\n');
    const srcDoc = [
      '- id: g',
      '  name: cordis:group',
      '  group: true',
      '  config:',
      '    - id: added',
      "      name: '@deepseek-ai/added'",
      '',
    ].join('\n');

    expect(addPresetPluginsFromDocInPatch(patch, 'mflow', srcDoc, ['g/added']).ok).toBe(false);
    expect(deletePresetPluginsInPatch(patch, 'mflow', ['g']).ok).toBe(false);
    expect(togglePresetPluginInPatch(patch, 'mflow', 'g', true).ok).toBe(false);
    expect(syncPresetToolsWithDocInPatch(patch, 'mflow', srcDoc).ok).toBe(false);
  });

  it('带锚点的 plugins: &tools 删空全部插件后保留锚点并写回合法空数组 []', () => {
    const patch = [
      '- insert:',
      '    - id: preset-panch',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: panch',
      '        name: PAnch',
      '        plugins: &tools',
      '          - id: tool-only',
      "            name: '@deepseek-ai/dsh-tool-only'",
      '',
    ].join('\n');
    const res = deletePresetPluginsInPatch(patch, 'panch', ['tool-only']);
    expect(res.ok).toBe(true);
    expect(res.nextText).toContain('        plugins: &tools []');
    const parsed = yaml.load(res.nextText!) as any[];
    expect(parsed[0].insert[0].config.plugins).toEqual([]);
  });

  // ── CodeRabbit R6 回归测试：YAML 锚点/别名引用完整性守卫（&shared / *shared） ──

  it('删除或同步会破坏共享 YAML 锚点引用（留下未定义别名 *shared）时，写盘守卫明确拒绝', () => {
    const patchWithSharedAnchor = [
      '- insert:',
      '    - id: preset-anchor-ref',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: anchor-ref',
      '        name: AnchorRef',
      '        plugins:',
      '          - id: a',
      "            name: '@deepseek-ai/a'",
      '            config: &shared {}',
      '          - id: b',
      "            name: '@acme/b'",
      '            config: *shared',
      '',
    ].join('\n');
    const offDoc = "- id: tool-web\n  name: '@deepseek-ai/dsh-tool-web'\n";

    // 1. 删除定义 &shared 的 a，会留下悬空 *shared → 必须拒绝
    const delA = deletePresetPluginsInPatch(patchWithSharedAnchor, 'anchor-ref', ['a']);
    expect(delA.ok).toBe(false);
    expect(delA.error).toContain('unidentified alias');

    // 2. 同步到不含 a 的官方模式且保留第三方 b（带 *shared）→ 必须拒绝（dryRun 与正式写盘一致）
    const syncKeepDry = syncPresetToolsWithDocInPatch(patchWithSharedAnchor, 'anchor-ref', offDoc, {
      keepCustomPlugins: true,
      dryRun: true,
    });
    expect(syncKeepDry.ok).toBe(false);
    expect(syncKeepDry.error).toContain('unidentified alias');

    const syncKeep = syncPresetToolsWithDocInPatch(patchWithSharedAnchor, 'anchor-ref', offDoc, {
      keepCustomPlugins: true,
      dryRun: false,
    });
    expect(syncKeep.ok).toBe(false);

    // 3. 若改为不保留第三方（b 与 a 一并移除）或 b 不再引用 *shared → 均应成功且产出合法 YAML
    const syncDrop = syncPresetToolsWithDocInPatch(patchWithSharedAnchor, 'anchor-ref', offDoc, {
      keepCustomPlugins: false,
    });
    expect(syncDrop.ok).toBe(true);
    expect(syncDrop.nextText).toContain('tool-web');

    const patchNoAlias = patchWithSharedAnchor.replace('config: *shared', 'config: {}');
    expect(deletePresetPluginsInPatch(patchNoAlias, 'anchor-ref', ['a']).ok).toBe(true);
    expect(syncPresetToolsWithDocInPatch(patchNoAlias, 'anchor-ref', offDoc, { keepCustomPlugins: true }).ok).toBe(true);
  });
});
