/**
 * preset-patch-editor.ts — DSH 声明式 Agent 预设精确解析与行级保真编辑器
 *
 * 设计目标：
 * 1. 100% 保留 `cordis.patch.yml` 的原始缩进、换行符（CRLF/LF）、注释与 Cordis `!!js` 表达式
 *    （严禁用通用 YAML 序列化重排整个文件，避免破坏 `!!js` 节点与其他插件配置）。
 * 2. 精确感知 YAML 块标量（`|` / `|-` / `>` / `>-`），避免 `persona` 提示词正文里以 `- ` 开头的
 *    Markdown 列表被误判为插件条目。
 * 3. 支持：
 *    - 解析宿主 `agentPresets.list().broken` 诊断与 `compositionInventory()` 实时纤维状态；
 *    - 单条工具/分组的「停用 / 启用」与「精确删除」（删空分组自动连带清理外壳，保护 `persona` 防误删）；
 *    - 从官方内置模式（`agentPresets.readDocument(sourceId)`）按需挑选单个/多个工具补入目标预设；
 *    - 一键同步官方指定模式的最新工具集（支持 `dryRun` Diff 预览、100% 保留原 `persona` 人设正文、
 *      可选保留非 `@deepseek-ai/*` 自定义第三方插件）；
 *    - 安全删除自定义预设（精确定界，若外层 `- insert:` 仅剩本条目则一并清理空容器，绝不误删相邻条目）。
 */

import yaml from 'js-yaml';

/**
 * 只读 YAML 校验 Schema：兼容 Cordis `!!js`（含 `!!js/function`、`!!js/regexp`、`!!js/undefined`），
 * 绝不执行任何 JS 代码，仅用于写盘前做完整的 YAML 语法与锚点/别名引用（`&anchor` / `*alias`）校验。
 */
const CORDIS_VERIFY_SCHEMA = yaml.DEFAULT_SCHEMA.extend([
  ...(['scalar', 'sequence', 'mapping'] as const).flatMap((kind) =>
    ['tag:yaml.org,2002:js', 'tag:yaml.org,2002:js/function', 'tag:yaml.org,2002:js/regexp', 'tag:yaml.org,2002:js/undefined'].map(
      (tag) => new yaml.Type(tag, { kind, construct: (data: unknown) => data }),
    ),
  ),
]);

export interface BrokenDiagnosticItem {
  readonly entryId: string;
  readonly moduleName: string;
  readonly reason: string;
  readonly raw: string;
}

export interface InventoryRowLike {
  readonly entryId: string | null;
  readonly moduleName: string;
  readonly enabled: boolean | 'conditional';
  readonly condition?: string;
  readonly fiberState?: number;
}

export interface PresetPluginEntry {
  readonly id: string;
  readonly name: string;
  readonly group: boolean;
  readonly disabledRaw?: string;
  readonly disabledLine?: number;
  /** `disabled:` 属性的结束行（exclusive，支持多行 `!!js |` 块标量或续行值） */
  readonly disabledEndLine?: number;
  readonly disabledState: 'enabled' | 'disabled' | 'conditional';
  readonly condition?: string;
  readonly parentGroupId?: string;
  /** 唯一定位路径（顶层为 `id` 或 `#i`，分组内为 `groupId/id`） */
  readonly path: string;
  readonly indent: number;
  /** 条目首行（含 `- `） */
  readonly startLine: number;
  /** 条目紧凑结束行（不含下一兄弟条目前的空行与同级注释，exclusive） */
  readonly endLine: number;
  /** 条目紧邻下一兄弟条目/容器边界之前的原始结束行（exclusive） */
  readonly rawEndLine: number;
  /** `group: true` 时的 `config:` 行号、紧凑结束边界（不含后续兄弟属性如 `isolate:`）、行内空/非空标记与子列表缩进 */
  readonly configLine?: number;
  readonly configEnd?: number;
  readonly configInlineEmpty?: boolean;
  readonly configInlineNonEmpty?: boolean;
  readonly childListIndent?: number;
  readonly children: readonly PresetPluginEntry[];
}

export interface LocatedPresetBlock {
  readonly presetId: string;
  readonly outerId: string;
  readonly head: number;
  readonly headIndent: number;
  /** 本预设块紧凑结束行（exclusive，不含后续兄弟条目及注释） */
  readonly end: number;
  /** 若外层位于 `- insert:` 内，记录该 `- insert:` 容器边界与子列表边界（不含同级 `after:`/`before:`） */
  readonly insertHead?: number;
  readonly insertIndent?: number;
  readonly insertEnd?: number;
  readonly insertListEnd?: number;
  readonly configIndent: number;
  readonly pluginsLine: number;
  readonly pluginsIndent: number;
  readonly pluginsInlineEmpty?: boolean;
  readonly listIndent: number;
  readonly pluginsEnd: number;
}

export type PluginLiveStatus =
  | 'active'
  | 'failed'
  | 'disabled'
  | 'conditional'
  | 'pending'
  | 'unknown';

export interface InspectedPluginRow {
  readonly path: string;
  readonly id: string;
  readonly moduleName: string;
  readonly group: boolean;
  readonly parentGroupId?: string;
  readonly depth: number;
  readonly isPersona: boolean;
  readonly disabledState: 'enabled' | 'disabled' | 'conditional';
  readonly condition?: string;
  readonly status: PluginLiveStatus;
  readonly error?: string;
  readonly fiberState?: number;
  readonly canToggle: boolean;
  readonly canDelete: boolean;
}

export interface PresetInspectionResult {
  readonly presetId: string;
  readonly name: string;
  readonly description: string;
  readonly isDefault: boolean;
  readonly builtIn: boolean;
  readonly inPatch: boolean;
  readonly editable: boolean;
  readonly broken?: string;
  readonly unmatchedDiagnostics: readonly string[];
  readonly rows: readonly InspectedPluginRow[];
  readonly stats: {
    readonly total: number;
    readonly active: number;
    readonly failed: number;
    readonly disabled: number;
    readonly conditional: number;
    readonly pending: number;
  };
}

export interface PatchEditResult {
  readonly ok: boolean;
  readonly nextText?: string;
  readonly error?: string;
  readonly changed?: boolean;
  readonly removedPaths?: readonly string[];
  readonly addedPaths?: readonly string[];
  readonly skippedPaths?: readonly string[];
}

export interface SyncOfficialDiff {
  readonly added: readonly { path: string; id: string; moduleName: string }[];
  readonly removed: readonly { path: string; id: string; moduleName: string }[];
  readonly kept: readonly { path: string; id: string; moduleName: string }[];
  readonly keptCustom: readonly { path: string; id: string; moduleName: string }[];
  readonly personaPreserved: boolean;
}

export interface SyncOfficialResult extends PatchEditResult {
  readonly diff?: SyncOfficialDiff;
}

// Cordis FiberState enum values (vendor/cordis/src/fiber.ts)
const FIBER_STATE_PENDING = 0;
const FIBER_STATE_LOADING = 1;
const FIBER_STATE_ACTIVE = 2;
const FIBER_STATE_FAILED = 3;
const FIBER_STATE_DISPOSED = 4;

/** 拆分行与原始行尾（逐行保真 CRLF/LF） */
export function splitLinesWithEol(raw: string): { lines: string[]; eols: string[]; defaultEol: string } {
  const parts = String(raw ?? '').split(/(\r\n|\n)/);
  const lines: string[] = [];
  const eols: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    if (i % 2 === 0) lines.push(parts[i]!);
    else eols.push(parts[i]!);
  }
  const defaultEol = eols.find((e) => e === '\r\n' || e === '\n') ?? '\n';
  return { lines, eols, defaultEol };
}

/** 还原文本并逐行保真原始换行符 */
export function joinLinesWithEol(lines: readonly string[], eols: readonly string[]): string {
  let out = '';
  for (let i = 0; i < lines.length; i += 1) {
    out += lines[i]!;
    if (i < eols.length) out += eols[i]!;
  }
  return out;
}

function indentOf(line: string): number {
  const m = /^(\s*)/.exec(line);
  return m ? m[1]!.length : 0;
}

function isBlankOrComment(line: string): boolean {
  const t = line.trim();
  return t === '' || t.startsWith('#');
}

/** 解析单行 YAML 标量（去引号与引号外行尾 `# 注释`） */
export function parseYamlScalar(raw: string): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (s.startsWith("'")) {
    let out = '';
    for (let i = 1; i < s.length; i += 1) {
      if (s[i] === "'" && s[i + 1] === "'") {
        out += "'";
        i += 1;
      } else if (s[i] === "'") {
        return out;
      } else {
        out += s[i];
      }
    }
    return out;
  }
  if (s.startsWith('"')) {
    let out = '';
    for (let i = 1; i < s.length; i += 1) {
      if (s[i] === '\\' && i + 1 < s.length) {
        out += s[i + 1];
        i += 1;
      } else if (s[i] === '"') {
        return out;
      } else {
        out += s[i];
      }
    }
    return out;
  }
  // 无引号标量：剥除空白后紧跟的 `#` 注释
  const commentIdx = s.search(/\s+#/);
  return (commentIdx >= 0 ? s.slice(0, commentIdx) : s).trim();
}

/** 检测当前行是否开启了一个 YAML 块标量（`|`、`|-`、`>|+`、`|2-`、`!!js |`、`- |-` 等），返回块标量基准缩进或 -1 */
function blockScalarKeyIndent(line: string): number {
  if (isBlankOrComment(line)) return -1;
  // `- key: [!!tag] |-`：基准缩进为 key 本身（含 `- ` 前缀长度），避免吞掉同条目兄弟属性（ind = headIndent + 2）
  const mListKey = /^(\s*)(-\s+)[A-Za-z0-9_.-]+:\s*(?:![^\s]+\s+)?[|>](?:[+-][1-9]?|[1-9][+-]?)?(?:\s+#.*)?$/.exec(line);
  if (mListKey) return mListKey[1]!.length + mListKey[2]!.length;
  // `key: [!!tag] |-` 或裸列表块标量 `- [!!tag] |-`：基准缩进为行首缩进
  const mPlain = /^(\s*)(?:[A-Za-z0-9_.-]+:|-\s+)\s*(?:![^\s]+\s+)?[|>](?:[+-][1-9]?|[1-9][+-]?)?(?:\s+#.*)?$/.exec(line);
  if (mPlain) return mPlain[1]!.length;
  return -1;
}

/** 判断 `config:` / `plugins:` 行尾是否属于合法的块序列头（空、仅注释、或 YAML 锚点 `&a` / 标签 `!!seq` + 可选注释） */
function isBlockSeqHeaderTail(valRawTrimmed: string): boolean {
  if (!valRawTrimmed) return true;
  return /^(?:(?:&[^\s,[\]{}#]+|!(?:<[^>]+>|[^\s,[\]{}#]*))(?:\s+(?:&[^\s,[\]{}#]+|!(?:<[^>]+>|[^\s,[\]{}#]*)))*)?(?:\s*#.*)?$/.test(valRawTrimmed);
}

/** 递归检测分组条目或其子孙分组是否存在无法在线展开的非块序列 `config`（普通非分组插件的 `config: {}` 不算） */
function hasOpaqueGroupConfig(entry: PresetPluginEntry): boolean {
  if (entry.group && entry.configInlineNonEmpty) return true;
  return entry.children.some((c) => hasOpaqueGroupConfig(c));
}

/** 将行内空数组 `plugins: []` / `config: &a []` 剥离为块序列头 `plugins:` / `config: &a`（保留缩进、锚点/标签与尾注释） */
function stripInlineEmptyArray(line: string): string {
  return line.replace(
    /^(\s*(?:-\s+)?[A-Za-z0-9_.-]+:(?:\s+(?:&[^\s,[\]{}#]+|!(?:<[^>]+>|[^\s,[\]{}#]*)))*)\s*\[\s*\](\s*(?:#.*)?)$/,
    '$1$2',
  );
}

/** 将空序列头 `plugins:` / `plugins: &tools` 改写为合法空数组 `plugins: []` / `plugins: &tools []`（保留缩进、锚点/标签与尾注释） */
function setInlineEmptyArray(line: string): string {
  if (/^\s*(?:-\s+)?[A-Za-z0-9_.-]+:(?:\s+(?:&[^\s,[\]{}#]+|!(?:<[^>]+>|[^\s,[\]{}#]*)))*\s*\[\s*\](?:\s*#.*)?$/.test(line)) {
    return line;
  }
  return line.replace(
    /^(\s*(?:-\s+)?[A-Za-z0-9_.-]+:(?:\s+(?:&[^\s,[\]{}#]+|!(?:<[^>]+>|[^\s,[\]{}#]*)))*)(\s*(?:#.*)?)$/,
    '$1 []$2',
  );
}

/**
 * 解析官方 `agentPresets.list()` 返回的 `broken` 多行诊断文本。
 * 官方格式（packages/preset/agent-preset-registry/src/mount.ts）：
 *   `tool-executor-ptc (@deepseek-ai/dsh-tool-executor-ptc): never started`
 *   `foo (@pkg/foo): waiting for bar, baz`
 *   AggregateError 子行以缩进或 `- ` 续接在后。
 */
export function parseBrokenDiagnostics(brokenText: string | undefined): {
  items: BrokenDiagnosticItem[];
  general: string[];
} {
  const items: BrokenDiagnosticItem[] = [];
  const general: string[] = [];
  if (!brokenText || !String(brokenText).trim()) return { items, general };

  const rawLines = String(brokenText).split(/\r\n|\n/);
  let current: { entryId: string; moduleName: string; reasonLines: string[]; rawLines: string[] } | null = null;
  const flush = (): void => {
    if (!current) return;
    items.push({
      entryId: current.entryId,
      moduleName: current.moduleName,
      reason: current.reasonLines.join('\n').trim(),
      raw: current.rawLines.join('\n'),
    });
    current = null;
  };

  for (const line of rawLines) {
    if (!line.trim()) continue;
    const m = /^([^\s:(]+)\s+\(([^)]+)\):\s*(.*)$/.exec(line);
    if (m) {
      flush();
      current = {
        entryId: m[1]!.trim(),
        moduleName: m[2]!.trim(),
        reasonLines: [m[3]!.trim()],
        rawLines: [line],
      };
    } else if (current && (/^\s+/.test(line) || /^-\s+/.test(line))) {
      current.reasonLines.push(line.trim());
      current.rawLines.push(line);
    } else {
      flush();
      general.push(line.trim());
    }
  }
  flush();
  return { items, general };
}

/** 回退去除属于下一兄弟条目的空行和同级 `#` 注释 */
function trimTrailingSiblingComments(lines: readonly string[], startLine: number, rawEndLine: number, itemIndent: number): number {
  let end = rawEndLine;
  while (end > startLine + 1) {
    const prev = lines[end - 1]!;
    if (prev.trim() === '') {
      end -= 1;
      continue;
    }
    if (/^\s*#/.test(prev) && indentOf(prev) <= itemIndent) {
      end -= 1;
      continue;
    }
    break;
  }
  return end;
}

/** 扫描范围 `[startLine, endLine)` 中位于 `listIndent` 缩进的插件列表条目（支持 `group: true` 嵌套子项） */
export function parsePluginEntriesFromLines(
  lines: readonly string[],
  startLine: number,
  endLine: number,
  listIndent: number,
  parentGroupId?: string,
): PresetPluginEntry[] {
  const heads: number[] = [];
  let scalarIndent = -1;

  for (let i = startLine; i < endLine; i += 1) {
    const line = lines[i]!;
    if (scalarIndent >= 0) {
      if (line.trim() === '' || indentOf(line) > scalarIndent) continue;
      scalarIndent = -1;
    }
    if (isBlankOrComment(line)) continue;
    const ind = indentOf(line);
    if (ind < listIndent) break;
    if (ind === listIndent && /^\s*-\s+/.test(line)) {
      heads.push(i);
    }
    const bsi = blockScalarKeyIndent(line);
    if (bsi >= 0) scalarIndent = bsi;
  }

  const out: PresetPluginEntry[] = [];
  for (let idx = 0; idx < heads.length; idx += 1) {
    const head = heads[idx]!;
    const rawEnd = idx + 1 < heads.length ? heads[idx + 1]! : endLine;
    const end = trimTrailingSiblingComments(lines, head, rawEnd, listIndent);

    let id = '';
    let name = '';
    let group = false;
    let disabledRaw: string | undefined;
    let disabledLine: number | undefined;
    let disabledEndLine: number | undefined;
    let configLine: number | undefined;
    let configKeyIndent = -1;
    let configInlineEmpty = false;
    let configInlineNonEmpty = false;
    let innerScalarIndent = -1;

    for (let i = head; i < end; i += 1) {
      const line = lines[i]!;
      if (innerScalarIndent >= 0) {
        if (line.trim() === '' || indentOf(line) > innerScalarIndent) continue;
        innerScalarIndent = -1;
      }
      if (isBlankOrComment(line)) continue;

      const ind = indentOf(line);
      // 首行 `- key: val` 或同条目直接属性（缩进 = listIndent + 2）
      let kvMatch: RegExpExecArray | null = null;
      if (i === head) {
        kvMatch = /^\s*-\s+([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line);
      } else if (ind === listIndent + 2 && !/^\s*-\s+/.test(line)) {
        kvMatch = /^\s*([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line);
      }

      if (kvMatch) {
        const key = kvMatch[1]!;
        const valRaw = kvMatch[2] ?? '';
        if (key === 'id') id = parseYamlScalar(valRaw);
        else if (key === 'name') name = parseYamlScalar(valRaw);
        else if (key === 'group') group = parseYamlScalar(valRaw).toLowerCase() === 'true';
        else if (key === 'disabled') {
          disabledRaw = valRaw.trim();
          disabledLine = i;
          // 精确记录多行 disabled 值范围（如 `disabled: !!js |\n  expr` 或跨行标量）
          const propIndent = i === head ? listIndent + 2 : ind;
          const isBlockScalarDisabled = blockScalarKeyIndent(line) >= 0;
          let lastValLine = i;
          for (let j = i + 1; j < end; j += 1) {
            const jl = lines[j]!;
            if (jl.trim() === '') continue;
            if (!isBlockScalarDisabled && /^\s*#/.test(jl)) break;
            if (indentOf(jl) > propIndent) {
              lastValLine = j;
              continue;
            }
            break;
          }
          disabledEndLine = lastValLine + 1;
        } else if (key === 'config') {
          configLine = i;
          configKeyIndent = i === head ? listIndent + 2 : ind;
          const vt = valRaw.trim();
          configInlineEmpty = /^(?:(?:&[^\s,[\]{}#]+|!(?:<[^>]+>|[^\s,[\]{}#]*))\s+)*\[\s*\](?:\s*#.*)?$/.test(vt);
          // 仅含 YAML 锚点（&tools）或标签（!!seq）的 config 仍属于块序列头，必须继续解析子项
          configInlineNonEmpty = Boolean(vt && !isBlockSeqHeaderTail(vt) && !configInlineEmpty);
        }
      }

      const bsi = blockScalarKeyIndent(line);
      if (bsi >= 0) innerScalarIndent = bsi;
    }

    let disabledState: 'enabled' | 'disabled' | 'conditional' = 'enabled';
    let condition: string | undefined;
    if (disabledLine !== undefined) {
      const multiBody = disabledEndLine !== undefined && disabledEndLine > disabledLine + 1
        ? lines.slice(disabledLine + 1, disabledEndLine).map((l) => l.trim()).filter(Boolean).join(' ')
        : '';
      const rawVal = disabledRaw ?? '';
      if (rawVal === '!!js' || /^!!js\s+[|>](?:[+-][1-9]?|[1-9][+-]?)?(?:\s+#.*)?$/.test(rawVal)) {
        disabledState = 'conditional';
        condition = multiBody || rawVal;
      } else if (/^!!js\s+(.+)$/.test(rawVal)) {
        disabledState = 'conditional';
        const firstPart = /^!!js\s+(.+)$/.exec(rawVal)![1]!.trim();
        condition = multiBody ? `${firstPart} ${multiBody}` : firstPart;
      } else if (rawVal !== '' || multiBody !== '') {
        const clean = parseYamlScalar(multiBody ? `${rawVal} ${multiBody}`.trim() : rawVal).toLowerCase();
        if (clean === 'true') disabledState = 'disabled';
        else if (clean === 'false') disabledState = 'enabled';
        else disabledState = 'conditional';
      }
    }

    const segId = id || `#${idx}`;
    const path = parentGroupId ? `${parentGroupId}/${segId}` : segId;

    let children: PresetPluginEntry[] = [];
    let childListIndent: number | undefined;
    let configEnd: number | undefined;
    let opaqueGroupConfig = group && configInlineNonEmpty;
    if (group && configLine !== undefined) {
      if (configInlineEmpty || opaqueGroupConfig) {
        configEnd = configLine + 1;
      } else {
        // 查找 config: 块结束边界与第一个子 `- ` 项缩进（支持 0 缩进序列 `config:\n- id:` 并检测多行 flow 数组等非块序列）
        let cfgEnd = end;
        let cfgScalar = -1;
        for (let i = configLine + 1; i < end; i += 1) {
          const l = lines[i]!;
          if (cfgScalar >= 0) {
            if (l.trim() === '' || indentOf(l) > cfgScalar) continue;
            cfgScalar = -1;
          }
          if (isBlankOrComment(l)) continue;
          const ci = indentOf(l);
          if (ci < configKeyIndent || (ci === configKeyIndent && !/^\s*-\s+/.test(l))) {
            cfgEnd = i;
            break;
          }
          if (childListIndent === undefined) {
            if (/^\s*-\s+/.test(l)) {
              childListIndent = ci;
            } else {
              // 首条有效内容不是块列表项（如跨行 flow 数组 `[{ ... }]`、映射或别名）→ 标记为不透明配置拒绝编辑
              opaqueGroupConfig = true;
              break;
            }
          }
          const bsi = blockScalarKeyIndent(l);
          if (bsi >= 0) cfgScalar = bsi;
        }
        configEnd = trimTrailingSiblingComments(lines, configLine, cfgEnd, configKeyIndent);
        if (!opaqueGroupConfig && childListIndent !== undefined) {
          children = parsePluginEntriesFromLines(lines, configLine + 1, cfgEnd, childListIndent, path);
        }
      }
    }

    out.push({
      id,
      name,
      group,
      ...(disabledLine !== undefined ? { disabledRaw: disabledRaw ?? '', disabledLine, disabledEndLine } : {}),
      disabledState,
      ...(condition !== undefined ? { condition } : {}),
      ...(parentGroupId !== undefined ? { parentGroupId } : {}),
      path,
      indent: listIndent,
      startLine: head,
      endLine: end,
      rawEndLine: rawEnd,
      ...(configLine !== undefined
        ? {
            configLine,
            configEnd,
            ...(group && configInlineEmpty ? { configInlineEmpty: true } : {}),
            ...(opaqueGroupConfig ? { configInlineNonEmpty: true } : {}),
          }
        : {}),
      ...(childListIndent !== undefined ? { childListIndent } : {}),
      children,
    });
  }

  return out;
}

/** 解析 `agentPresets.readDocument(id).content` 返回的插件列表 YAML */
export function parsePresetDocumentEntries(docYaml: string): {
  lines: string[];
  listIndent: number;
  entries: PresetPluginEntry[];
} {
  const { lines } = splitLinesWithEol(docYaml);
  let listIndent = -1;
  let firstListLine = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i]!;
    if (isBlankOrComment(l)) continue;
    if (/^\s*-\s+/.test(l)) {
      listIndent = indentOf(l);
      firstListLine = i;
      break;
    }
  }
  if (listIndent < 0) return { lines, listIndent: 0, entries: [] };
  const entries = parsePluginEntriesFromLines(lines, firstListLine, lines.length, listIndent);
  return { lines, listIndent, entries };
}

/** 在 `cordis.patch.yml` 行数组中精确定位某个自定义预设声明块 */
export function locatePresetBlockInPatch(lines: readonly string[], presetId: string): LocatedPresetBlock | null {
  const targetId = String(presetId ?? '').trim();
  if (!targetId) return null;

  // 第一步：找出所有顶层块（`- id:` 或 `- insert:`）
  const topBlocks: Array<{ head: number; end: number; isInsert: boolean }> = [];
  let scalarIndent = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (scalarIndent >= 0) {
      if (line.trim() === '' || indentOf(line) > scalarIndent) continue;
      scalarIndent = -1;
    }
    if (isBlankOrComment(line)) continue;
    if (/^-\s+/.test(line)) {
      if (topBlocks.length > 0) topBlocks[topBlocks.length - 1]!.end = i;
      topBlocks.push({
        head: i,
        end: lines.length,
        isInsert: /^-\s+insert:\s*(?:#.*)?$/.test(line),
      });
    }
    const bsi = blockScalarKeyIndent(line);
    if (bsi >= 0) scalarIndent = bsi;
  }

  // 辅助：检查单个候选条目块 `[head, rawEnd)` 是否对应 `targetId`（不依赖首行必须是 `- id:`）
  const inspectCandidate = (
    head: number,
    rawEnd: number,
    headIndent: number,
    insertMeta?: { head: number; indent: number; end: number; listEnd: number },
  ): LocatedPresetBlock | null => {
    const end = trimTrailingSiblingComments(lines, head, rawEnd, headIndent);
    let outerId = '';
    let entryName = '';
    let cfgIndent = -1;
    let cfgId = '';
    let pluginsLine = -1;
    let pluginsIndent = -1;
    let pluginsInlineEmpty = false;
    let innerScalar = -1;

    for (let i = head; i < end; i += 1) {
      const line = lines[i]!;
      if (innerScalar >= 0) {
        if (line.trim() === '' || indentOf(line) > innerScalar) continue;
        innerScalar = -1;
      }
      if (isBlankOrComment(line)) continue;
      const ind = indentOf(line);

      if (i === head) {
        const hm = /^\s*-\s+([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line);
        if (hm) {
          const hk = hm[1]!;
          const hv = hm[2] ?? '';
          if (hk === 'id') outerId = parseYamlScalar(hv);
          else if (hk === 'name') entryName = parseYamlScalar(hv);
          else if (hk === 'config' && /^\s*(?:#.*)?$/.test(hv)) cfgIndent = headIndent + 2;
        }
      } else if (ind === headIndent + 2 && !/^\s*-\s+/.test(line)) {
        const idm = /^\s*id:\s*(.*)$/.exec(line);
        if (idm && !outerId) outerId = parseYamlScalar(idm[1]!);
        const nm = /^\s*name:\s*(.*)$/.exec(line);
        if (nm) entryName = parseYamlScalar(nm[1]!);
        const cm = /^(\s*)config:\s*(?:#.*)?$/.exec(line);
        if (cm) cfgIndent = cm[1]!.length;
        else if (cfgIndent >= 0 && !/^\s*config:/.test(line)) cfgIndent = -1;
      } else if (cfgIndent >= 0 && ind === cfgIndent + 2 && !/^\s*-\s+/.test(line)) {
        const idm = /^\s*id:\s*(.*)$/.exec(line);
        if (idm) cfgId = parseYamlScalar(idm[1]!);
        const pm = /^(\s*)plugins:\s*(.*)$/.exec(line);
        if (pm) {
          const pTail = (pm[2] ?? '').trim();
          const pInlineEmpty = /^(?:(?:&[^\s,[\]{}#]+|!(?:<[^>]+>|[^\s,[\]{}#]*))\s+)*\[\s*\](?:\s*#.*)?$/.test(pTail);
          if (pInlineEmpty || isBlockSeqHeaderTail(pTail)) {
            pluginsLine = i;
            pluginsIndent = pm[1]!.length;
            pluginsInlineEmpty = pInlineEmpty;
          }
        }
      }

      const bsi = blockScalarKeyIndent(line);
      if (bsi >= 0) innerScalar = bsi;
    }

    const isPresetPlugin = entryName === '@deepseek-ai/dsh-agent-preset';
    const matched = (isPresetPlugin && cfgId === targetId)
      || (outerId === `preset-${targetId}` && (isPresetPlugin || pluginsLine >= 0));
    if (!matched) return null;

    let pluginsEnd = end;
    let listIndent = pluginsIndent >= 0 ? pluginsIndent + 2 : headIndent + 6;
    if (pluginsLine >= 0) {
      if (pluginsInlineEmpty) {
        pluginsEnd = pluginsLine + 1;
      } else {
        let foundListIndent = -1;
        let pScalar = -1;
        for (let i = pluginsLine + 1; i < end; i += 1) {
          const l = lines[i]!;
          if (pScalar >= 0) {
            if (l.trim() === '' || indentOf(l) > pScalar) continue;
            pScalar = -1;
          }
          if (isBlankOrComment(l)) continue;
          const ci = indentOf(l);
          // 允许与 plugins: 同缩进的 0 缩进合法 YAML 序列（plugins:\n- id:）
          if (ci < pluginsIndent || (ci === pluginsIndent && !/^\s*-\s+/.test(l))) {
            pluginsEnd = i;
            break;
          }
          if (foundListIndent < 0) {
            if (/^\s*-\s+/.test(l)) {
              foundListIndent = ci;
            } else {
              // plugins: 下的实际值不是块列表（如跨行 flow 数组 `[{ ... }]`），视为不可编辑
              pluginsLine = -1;
              break;
            }
          }
          const bsi = blockScalarKeyIndent(l);
          if (bsi >= 0) pScalar = bsi;
        }
        pluginsEnd = trimTrailingSiblingComments(lines, pluginsLine, pluginsEnd, pluginsIndent);
        if (foundListIndent >= 0) listIndent = foundListIndent;
      }
    }

    return {
      presetId: targetId,
      outerId,
      head,
      headIndent,
      end,
      ...(insertMeta
        ? {
            insertHead: insertMeta.head,
            insertIndent: insertMeta.indent,
            insertEnd: insertMeta.end,
            insertListEnd: insertMeta.listEnd,
          }
        : {}),
      configIndent: cfgIndent >= 0 ? cfgIndent : headIndent + 2,
      pluginsLine,
      pluginsIndent,
      ...(pluginsInlineEmpty ? { pluginsInlineEmpty: true } : {}),
      listIndent,
      pluginsEnd,
    };
  };

  for (const tb of topBlocks) {
    if (!tb.isInsert) {
      const hit = inspectCandidate(tb.head, tb.end, indentOf(lines[tb.head]!));
      if (hit) return hit;
    } else {
      // 扫描 `- insert:` 内部所有直接子条目；遇到同级兄弟键（如 `after:`/`before:`）即结束子列表范围
      const insertIndent = indentOf(lines[tb.head]!);
      let childIndent = -1;
      let insertListEnd = tb.end;
      const childHeads: number[] = [];
      let sInd = -1;
      for (let i = tb.head + 1; i < tb.end; i += 1) {
        const line = lines[i]!;
        if (sInd >= 0) {
          if (line.trim() === '' || indentOf(line) > sInd) continue;
          sInd = -1;
        }
        if (isBlankOrComment(line)) continue;
        const ind = indentOf(line);
        if (ind <= insertIndent + 2 && !/^\s*-\s+/.test(line)) {
          insertListEnd = i;
          break;
        }
        if (childIndent < 0 && /^\s*-\s+/.test(line)) childIndent = ind;
        if (childIndent >= 0 && ind === childIndent && /^\s*-\s+/.test(line)) {
          childHeads.push(i);
        }
        const bsi = blockScalarKeyIndent(line);
        if (bsi >= 0) sInd = bsi;
      }
      for (let ci = 0; ci < childHeads.length; ci += 1) {
        const ch = childHeads[ci]!;
        const cEnd = ci + 1 < childHeads.length ? childHeads[ci + 1]! : insertListEnd;
        const hit = inspectCandidate(ch, cEnd, childIndent, {
          head: tb.head,
          indent: insertIndent,
          end: tb.end,
          listEnd: insertListEnd,
        });
        if (hit) return hit;
      }
    }
  }
  return null;
}

/** 列出 `cordis.patch.yml` 中所有自定义预设的 `config.id` 集合（不依赖 YAML 键顺序） */
export function listPatchPresetIds(rawPatch: string): Set<string> {
  const out = new Set<string>();
  if (!rawPatch) return out;
  const { lines } = splitLinesWithEol(rawPatch);
  let scalarIndent = -1;
  let itemHeadIndent = -1;
  let itemName = '';
  let cfgIndent = -1;
  let cfgId = '';

  const flush = (): void => {
    if (itemName === '@deepseek-ai/dsh-agent-preset' && cfgId) {
      out.add(cfgId);
    }
    itemHeadIndent = -1;
    itemName = '';
    cfgIndent = -1;
    cfgId = '';
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (scalarIndent >= 0) {
      if (line.trim() === '' || indentOf(line) > scalarIndent) continue;
      scalarIndent = -1;
    }
    if (isBlankOrComment(line)) continue;
    const ind = indentOf(line);

    if (itemHeadIndent >= 0 && ind <= itemHeadIndent) {
      flush();
    }
    if (ind <= 4 && /^\s*-\s+(?!insert:\s*(?:#.*)?$)/.test(line)) {
      if (itemHeadIndent >= 0) flush();
      itemHeadIndent = ind;
      // 兼容首行直接写 `- name: '@deepseek-ai/dsh-agent-preset'` 或 `- config:`
      const headNm = /^\s*-\s+name:\s*(.*)$/.exec(line);
      if (headNm) itemName = parseYamlScalar(headNm[1]!);
      const headCm = /^(\s*)-\s+config:\s*(?:#.*)?$/.exec(line);
      if (headCm) cfgIndent = headCm[1]!.length + 2;
    } else if (itemHeadIndent >= 0 && ind === itemHeadIndent + 2 && !/^\s*-\s+/.test(line)) {
      const nm = /^\s*name:\s*(.*)$/.exec(line);
      if (nm) itemName = parseYamlScalar(nm[1]!);
      const cm = /^(\s*)config:\s*(?:#.*)?$/.exec(line);
      if (cm) cfgIndent = cm[1]!.length;
      else cfgIndent = -1;
    } else if (itemHeadIndent >= 0 && cfgIndent >= 0 && ind === cfgIndent + 2 && !/^\s*-\s+/.test(line)) {
      const idm = /^\s*id:\s*(.*)$/.exec(line);
      if (idm) cfgId = parseYamlScalar(idm[1]!);
    }

    const bsi = blockScalarKeyIndent(line);
    if (bsi >= 0) scalarIndent = bsi;
  }
  flush();
  return out;
}

/** 校验 patch 写盘前后结构完整性：
 *  1. 除 `allowedRemovedOuterIds` 外不得丢失任何既有外层条目（兼容任意键顺序）；
 *  2. 经 `js-yaml`（含 Cordis `!!js` 只读 Schema）完整校验语法、顶层数组结构以及 YAML 锚点/别名引用完整性，
 *     严禁写入含未定义别名（如删除 `&shared` 后残留 `*shared`）或非法缩进的损坏配置。 */
export function validatePatchIntegrity(
  before: string,
  after: string,
  allowedRemovedOuterIds: ReadonlySet<string> = new Set(),
): { ok: true } | { ok: false; reason: string } {
  const collectOuterIds = (txt: string): Set<string> => {
    const ids = new Set<string>();
    const { lines } = splitLinesWithEol(txt);
    let scalarIndent = -1;
    let itemHeadIndent = -1;
    for (const line of lines) {
      if (scalarIndent >= 0) {
        if (line.trim() === '' || indentOf(line) > scalarIndent) continue;
        scalarIndent = -1;
      }
      if (isBlankOrComment(line)) continue;
      const ind = indentOf(line);
      if (itemHeadIndent >= 0 && ind <= itemHeadIndent) {
        itemHeadIndent = -1;
      }
      if (ind <= 4 && /^\s*-\s+(?!insert:\s*(?:#.*)?$)/.test(line)) {
        itemHeadIndent = ind;
        const m = /^\s*-\s+id:\s*(.*)$/.exec(line);
        if (m) {
          const id = parseYamlScalar(m[1]!);
          if (id) ids.add(id);
        }
      } else if (itemHeadIndent >= 0 && ind === itemHeadIndent + 2 && !/^\s*-\s+/.test(line)) {
        const m = /^\s*id:\s*(.*)$/.exec(line);
        if (m) {
          const id = parseYamlScalar(m[1]!);
          if (id) ids.add(id);
        }
      }
      const bsi = blockScalarKeyIndent(line);
      if (bsi >= 0) scalarIndent = bsi;
    }
    return ids;
  };

  const a = String(after ?? '');
  if (!a.trim() && allowedRemovedOuterIds.size === 0) {
    return { ok: false, reason: '新内容为空' };
  }
  const beforeIds = collectOuterIds(before);
  const afterIds = collectOuterIds(a);
  if (afterIds.size > 0 && !/^\s*-\s+/m.test(a)) {
    return { ok: false, reason: '新内容不是合法的顶层 YAML 数组' };
  }
  const lost = [...beforeIds].filter((id) => !afterIds.has(id) && !allowedRemovedOuterIds.has(id));
  if (lost.length > 0) {
    return { ok: false, reason: `意外丢失 ${lost.length} 个既有条目（${lost.slice(0, 3).join(', ')}）` };
  }

  // 真实 YAML 语法 + 锚点/别名引用校验（动态容忍原文件已有的自定义 !tag 与历史重复键，绝不放过任何未定义别名或语法错误）
  if (a.trim()) {
    const tryParse = (
      txt: string,
      schema: yaml.Schema,
      allowDupKeys: boolean,
    ): { ok: true; value: unknown } | { ok: false; reason: string } => {
      try {
        const value = yaml.load(txt, { schema, json: allowDupKeys });
        return { ok: true, value };
      } catch (err) {
        const e = err as { reason?: string; message?: string };
        return { ok: false, reason: String(e?.reason || e?.message || err) };
      }
    };

    let verifySchema = CORDIS_VERIFY_SCHEMA;
    let allowDupKeys = false;
    const extraTags = new Set<string>();
    for (let step = 0; step < 8; step += 1) {
      const probe = tryParse(before, verifySchema, allowDupKeys);
      if (probe.ok) break;
      if (!allowDupKeys && /duplicated mapping key/i.test(probe.reason)) {
        allowDupKeys = true;
        continue;
      }
      const tagMatch = /^unknown tag !<([^>]+)>$/i.exec(probe.reason.trim());
      if (tagMatch && !extraTags.has(tagMatch[1]!)) {
        const tagName = tagMatch[1]!;
        extraTags.add(tagName);
        verifySchema = verifySchema.extend(
          (['scalar', 'sequence', 'mapping'] as const).map(
            (kind) => new yaml.Type(tagName, { kind, construct: (data: unknown) => data }),
          ),
        );
        continue;
      }
      break;
    }

    const afterCheck = tryParse(a, verifySchema, allowDupKeys);
    if (!afterCheck.ok) {
      return { ok: false, reason: `YAML 语法或锚点引用校验失败：${afterCheck.reason}` };
    }
    if (afterCheck.value !== undefined && afterCheck.value !== null && !Array.isArray(afterCheck.value)) {
      return { ok: false, reason: '新内容顶层不是合法 YAML 数组' };
    }
  }

  return { ok: true };
}

/** 将源 YAML 片段整体重缩进到 `targetIndent` */
function reindentLines(rawLines: readonly string[], fromIndent: number, targetIndent: number): string[] {
  const delta = targetIndent - fromIndent;
  return rawLines.map((l) => {
    if (l.trim() === '') return '';
    if (delta >= 0) return ' '.repeat(delta) + l;
    const cur = indentOf(l);
    const cut = Math.min(cur, -delta);
    return l.slice(cut);
  });
}

/** 判断单条条目是否为 persona 人设条目 */
function isPersonaEntry(entry: PresetPluginEntry): boolean {
  return !entry.group && (entry.id === 'persona' || entry.name === '@deepseek-ai/dsh-persona');
}

/** 递归判断条目自身或其子孙是否包含 persona（保护整棵人设子树不被误删/误停用） */
function containsPersonaEntry(entry: PresetPluginEntry): boolean {
  if (isPersonaEntry(entry)) return true;
  return entry.children.some((c) => containsPersonaEntry(c));
}

/** 递归收集所有条目（含任意层嵌套分组外壳及其子项） */
function flattenEntries(entries: readonly PresetPluginEntry[]): PresetPluginEntry[] {
  const out: PresetPluginEntry[] = [];
  const walk = (list: readonly PresetPluginEntry[]): void => {
    for (const e of list) {
      out.push(e);
      if (e.children.length > 0) walk(e.children);
    }
  };
  walk(entries);
  return out;
}

/**
 * 综合 `cordis.patch.yml` 源码、宿主 `readDocument(id)`、`compositionInventory()` 与 `broken` 诊断，
 * 构建「精确预设编辑器」的逐条工具状态视图。
 */
export function buildPresetInspectionView(params: {
  presetId: string;
  name?: string;
  description?: string;
  broken?: string;
  isDefault?: boolean;
  builtIn?: boolean;
  patchRaw?: string;
  docYaml?: string;
  inventoryRows?: readonly InventoryRowLike[];
}): PresetInspectionResult {
  const { presetId, broken, isDefault = false, builtIn = false, patchRaw = '', docYaml = '', inventoryRows = [] } = params;
  const diag = parseBrokenDiagnostics(broken);

  let inPatch = false;
  let sourceEntries: PresetPluginEntry[] = [];

  if (patchRaw) {
    const { lines } = splitLinesWithEol(patchRaw);
    const blk = locatePresetBlockInPatch(lines, presetId);
    if (blk) {
      inPatch = true;
      if (blk.pluginsLine >= 0) {
        sourceEntries = parsePluginEntriesFromLines(lines, blk.pluginsLine + 1, blk.pluginsEnd, blk.listIndent);
      }
    }
  }
  if (!inPatch && docYaml) {
    sourceEntries = parsePresetDocumentEntries(docYaml).entries;
  }

  const editable = inPatch && !builtIn;

  // 构建诊断匹配索引：优先完整 path + 模块名；裸 ID 回退仅在唯一且无明确模块名冲突时启用
  const allEntries = flattenEntries(sourceEntries);
  const idCountMap = new Map<string, number>();
  for (const e of allEntries) {
    if (e.id) idCountMap.set(e.id, (idCountMap.get(e.id) ?? 0) + 1);
  }
  const hasModuleConflict = (d: BrokenDiagnosticItem, entry: PresetPluginEntry): boolean => (
    Boolean(entry.name && d.moduleName && d.moduleName !== entry.name)
  );
  const usedDiagIdx = new Set<number>();
  const findDiagFor = (entry: PresetPluginEntry): BrokenDiagnosticItem | undefined => {
    // 1. 精确完整路径 + 模块名
    for (let i = 0; i < diag.items.length; i += 1) {
      const d = diag.items[i]!;
      if (d.entryId === entry.path && entry.name && d.moduleName === entry.name) {
        usedDiagIdx.add(i);
        return d;
      }
    }
    // 2. 精确完整路径（不得存在明确模块名冲突）
    for (let i = 0; i < diag.items.length; i += 1) {
      const d = diag.items[i]!;
      if (d.entryId === entry.path && !hasModuleConflict(d, entry)) {
        usedDiagIdx.add(i);
        return d;
      }
    }
    // 3. 裸 ID + 模块名一致（仅当不存在另一个以该 entryId 为精确路径且模块兼容的条目）
    if (entry.id) {
      for (let i = 0; i < diag.items.length; i += 1) {
        const d = diag.items[i]!;
        if (d.entryId === entry.id && entry.name && d.moduleName === entry.name) {
          const betterExactOwner = d.entryId !== entry.path
            && allEntries.some((o) => o !== entry && o.path === d.entryId && !hasModuleConflict(d, o));
          if (betterExactOwner) continue;
          usedDiagIdx.add(i);
          return d;
        }
      }
      // 4. 唯一裸 ID 回退（同预设内无重名 id 且不存在明确模块名冲突）
      if (idCountMap.get(entry.id) === 1) {
        for (let i = 0; i < diag.items.length; i += 1) {
          const d = diag.items[i]!;
          if (d.entryId === entry.id && !hasModuleConflict(d, entry)) {
            usedDiagIdx.add(i);
            return d;
          }
        }
      }
    }
    // 5. 仅按模块名兜底（要求诊断未指向其他明确条目，且尚未被消费）
    if (entry.name) {
      for (let i = 0; i < diag.items.length; i += 1) {
        if (usedDiagIdx.has(i)) continue;
        const d = diag.items[i]!;
        if (d.moduleName !== entry.name) continue;
        const belongsToOther = Boolean(
          d.entryId && allEntries.some((o) => o !== entry && (o.path === d.entryId || o.id === d.entryId)),
        );
        if (belongsToOther) continue;
        if (!entry.id || !d.entryId || d.entryId === entry.id || d.entryId === entry.path) {
          usedDiagIdx.add(i);
          return d;
        }
      }
    }
    return undefined;
  };

  // 构建 inventoryRows 索引（用于实时 FiberState）
  const findInvFor = (entry: PresetPluginEntry): InventoryRowLike | undefined => {
    return inventoryRows.find((r) => {
      if (r.entryId && (r.entryId === entry.path || (entry.id && r.entryId === entry.id))) {
        return !entry.name || r.moduleName === entry.name;
      }
      return false;
    }) ?? inventoryRows.find((r) => entry.name && r.moduleName === entry.name && (!entry.id || !r.entryId));
  };

  const rows: InspectedPluginRow[] = [];
  const pushRow = (entry: PresetPluginEntry, depth: number, parentDisabled: boolean): void => {
    const isPersona = !entry.group && (entry.id === 'persona' || entry.name === '@deepseek-ai/dsh-persona');
    const dItem = findDiagFor(entry);
    const inv = findInvFor(entry);

    let status: PluginLiveStatus = 'unknown';
    let error: string | undefined;

    if (dItem) {
      status = /waiting for /i.test(dItem.reason) ? 'pending' : 'failed';
      error = dItem.reason;
    } else if (parentDisabled || entry.disabledState === 'disabled') {
      status = 'disabled';
    } else if (entry.disabledState === 'conditional') {
      if (inv && inv.enabled === false) status = 'disabled';
      else if (inv && inv.fiberState === FIBER_STATE_ACTIVE) status = 'active';
      else if (inv && inv.fiberState === FIBER_STATE_FAILED) status = 'failed';
      else status = 'conditional';
    } else if (inv) {
      if (inv.enabled === false) status = 'disabled';
      else if (inv.fiberState === FIBER_STATE_ACTIVE) status = 'active';
      else if (inv.fiberState === FIBER_STATE_FAILED) status = 'failed';
      else if (inv.fiberState === FIBER_STATE_PENDING || inv.fiberState === FIBER_STATE_LOADING) status = 'pending';
      else if (inv.fiberState === FIBER_STATE_DISPOSED) status = 'disabled';
      else if (!broken) status = 'active';
    } else if (entry.group) {
      status = 'active';
    } else if (!broken) {
      status = 'active';
    }

    const protectsPersona = containsPersonaEntry(entry);
    const opaqueGroup = hasOpaqueGroupConfig(entry);
    rows.push({
      path: entry.path,
      id: entry.id || entry.path,
      moduleName: entry.name || (entry.group ? 'cordis:group' : ''),
      group: entry.group,
      ...(entry.parentGroupId ? { parentGroupId: entry.parentGroupId } : {}),
      depth,
      isPersona,
      disabledState: entry.disabledState,
      ...(entry.condition ? { condition: entry.condition } : {}),
      status,
      ...(error ? { error } : {}),
      ...(inv?.fiberState !== undefined ? { fiberState: inv.fiberState } : {}),
      canToggle: editable && !protectsPersona && !opaqueGroup,
      canDelete: editable && !protectsPersona && !opaqueGroup,
    });

    const childParentDisabled = parentDisabled || entry.disabledState === 'disabled';
    for (const child of entry.children) {
      pushRow(child, depth + 1, childParentDisabled);
    }
  };

  for (const e of sourceEntries) {
    pushRow(e, 0, false);
  }

  // 若某个分组下存在失败子项而自身没有报错，同步汇总状态便于视觉识别（不重复计入 failed 统计）
  const unmatchedDiagnostics: string[] = [...diag.general];
  for (let i = 0; i < diag.items.length; i += 1) {
    if (!usedDiagIdx.has(i)) unmatchedDiagnostics.push(diag.items[i]!.raw);
  }

  const leafRows = rows.filter((r) => !r.group);
  const stats = {
    total: leafRows.length,
    active: leafRows.filter((r) => r.status === 'active').length,
    failed: leafRows.filter((r) => r.status === 'failed').length,
    disabled: leafRows.filter((r) => r.status === 'disabled').length,
    conditional: leafRows.filter((r) => r.status === 'conditional').length,
    pending: leafRows.filter((r) => r.status === 'pending').length,
  };

  return {
    presetId,
    name: params.name || presetId,
    description: params.description || '',
    isDefault,
    builtIn,
    inPatch,
    editable,
    ...(broken ? { broken } : {}),
    unmatchedDiagnostics,
    rows,
    stats,
  };
}

/** 精确 path 优先查找目标条目；仅当目标不含 `/` 且未命中任何精确 path 时回退按 id 匹配 */
function resolveTargetEntries(flat: readonly PresetPluginEntry[], target: string): PresetPluginEntry[] {
  const exact = flat.filter((e) => e.path === target);
  if (exact.length > 0) return exact;
  if (target.includes('/')) return [];
  return flat.filter((e) => Boolean(e.id) && e.id === target);
}

/** 精确切换指定工具/分组的 `disabled` 状态（`disable=true` 写入 `disabled: true`；`disable=false` 移除 `disabled:` 行） */
export function togglePresetPluginInPatch(
  rawPatch: string,
  presetId: string,
  targetPath: string,
  disable: boolean,
): PatchEditResult {
  const { lines, eols, defaultEol } = splitLinesWithEol(rawPatch);
  const blk = locatePresetBlockInPatch(lines, presetId);
  if (!blk) return { ok: false, error: `在 cordis.patch.yml 中找不到自定义预设 ${presetId}` };
  if (blk.pluginsLine < 0) return { ok: false, error: `预设 ${presetId} 缺少 plugins 段落` };

  const entries = parsePluginEntriesFromLines(lines, blk.pluginsLine + 1, blk.pluginsEnd, blk.listIndent);
  const target = resolveTargetEntries(flattenEntries(entries), targetPath)[0];
  if (!target) return { ok: false, error: `在预设 ${presetId} 中找不到条目 ${targetPath}` };
  if (containsPersonaEntry(target)) {
    return { ok: false, error: '为保护人设正文，不允许停用 persona 条目或其所在分组' };
  }
  if (hasOpaqueGroupConfig(target)) {
    return { ok: false, error: `分组 ${target.path} 的 config 使用了暂不支持在线展开的行内格式，拒绝切换停用状态（防止影响内含人设）` };
  }

  const nextLines = lines.slice();
  const nextEols = eols.slice();
  const itemPad = ' '.repeat(target.indent);
  const propPad = ' '.repeat(target.indent + 2);

  if (disable) {
    if (target.disabledLine !== undefined) {
      if (target.disabledState === 'disabled') {
        return { ok: true, nextText: rawPatch, changed: false };
      }
      // 整体替换 disabled 的完整多行值范围（如 `disabled: !!js |\n  expr`），首行保留 `- ` 列表标记
      const dStart = target.disabledLine;
      const dCount = Math.max(1, (target.disabledEndLine ?? (dStart + 1)) - dStart);
      const repLine = dStart === target.startLine ? `${itemPad}- disabled: true` : `${propPad}disabled: true`;
      const repEol = nextEols[dStart] ?? defaultEol;
      nextLines.splice(dStart, dCount, repLine);
      nextEols.splice(dStart, dCount, repEol);
    } else {
      // 插在 name: 行之后（跳过块标量正文；若首行开启块标量则插在块标量结束之后）
      let insertAfter = target.startLine;
      let scalarInd = -1;
      for (let i = target.startLine; i < target.endLine; i += 1) {
        const l = nextLines[i]!;
        if (scalarInd >= 0) {
          if (l.trim() === '' || indentOf(l) > scalarInd) continue;
          scalarInd = -1;
        }
        if (i === target.startLine && /^\s*-\s+name:/.test(l)) {
          insertAfter = i;
          break;
        }
        if (i > target.startLine && indentOf(l) === target.indent + 2 && /^\s*name:/.test(l)) {
          insertAfter = i;
          break;
        }
        const bsi = blockScalarKeyIndent(l);
        if (bsi >= 0) scalarInd = bsi;
      }
      const afterBsi = blockScalarKeyIndent(nextLines[insertAfter]!);
      if (afterBsi >= 0) {
        for (let j = insertAfter + 1; j < target.endLine; j += 1) {
          const jl = nextLines[j]!;
          if (jl.trim() === '' || indentOf(jl) > afterBsi) insertAfter = j;
          else break;
        }
      }
      const lineEol = nextEols[insertAfter] ?? defaultEol;
      nextLines.splice(insertAfter + 1, 0, `${propPad}disabled: true`);
      nextEols.splice(insertAfter + 1, 0, lineEol);
    }
  } else {
    if (target.disabledLine === undefined) {
      return { ok: true, nextText: rawPatch, changed: false };
    }
    const dStart = target.disabledLine;
    const dEnd = Math.max(dStart + 1, target.disabledEndLine ?? (dStart + 1));
    const dCount = dEnd - dStart;
    if (dStart === target.startLine) {
      // 首行是 `- disabled: ...`（可能跨多行）：找到其后的下一条直接属性行继承 `- ` 列表标记
      let nextPropIdx = -1;
      for (let i = dEnd; i < target.endLine; i += 1) {
        const l = nextLines[i]!;
        if (isBlankOrComment(l)) continue;
        if (indentOf(l) === target.indent + 2) {
          nextPropIdx = i;
          break;
        }
      }
      if (nextPropIdx >= 0) {
        nextLines[nextPropIdx] = `${itemPad}- ${nextLines[nextPropIdx]!.trimStart()}`;
        nextLines.splice(dStart, dCount);
        nextEols.splice(dStart, dCount);
      } else {
        // 极端单键条目 `- disabled: ...`：整体改写为 `- disabled: false` 保持数组合法
        const repEol = nextEols[dStart] ?? defaultEol;
        nextLines.splice(dStart, dCount, `${itemPad}- disabled: false`);
        nextEols.splice(dStart, dCount, repEol);
      }
    } else {
      nextLines.splice(dStart, dCount);
      nextEols.splice(dStart, dCount);
    }
  }

  const nextText = joinLinesWithEol(nextLines, nextEols);
  const guard = validatePatchIntegrity(rawPatch, nextText);
  if (!guard.ok) return { ok: false, error: `写盘守卫拒绝：${guard.reason}` };
  return { ok: true, nextText, changed: nextText !== rawPatch };
}

/** 精确删除一个或多个工具/分组（如删空某个 `group: true` 的全部子项，则自动一并移除空分组外壳） */
export function deletePresetPluginsInPatch(
  rawPatch: string,
  presetId: string,
  targetPaths: readonly string[],
  opts?: { allowPersona?: boolean },
): PatchEditResult {
  const wantList = targetPaths.map((s) => String(s ?? '').trim()).filter(Boolean);
  if (wantList.length === 0) return { ok: false, error: '未指定要删除的工具条目' };

  const { lines, eols } = splitLinesWithEol(rawPatch);
  const blk = locatePresetBlockInPatch(lines, presetId);
  if (!blk) return { ok: false, error: `在 cordis.patch.yml 中找不到自定义预设 ${presetId}` };
  if (blk.pluginsLine < 0) return { ok: false, error: `预设 ${presetId} 缺少 plugins 段落` };

  const entries = parsePluginEntriesFromLines(lines, blk.pluginsLine + 1, blk.pluginsEnd, blk.listIndent);
  const flatEntries = flattenEntries(entries);
  // 精确 path 优先解析目标集合，防止顶层 `foo` 与分组内 `g1/foo` 同名时误删子项
  const matchedPaths = new Set<string>();
  for (const t of wantList) {
    for (const hit of resolveTargetEntries(flatEntries, t)) {
      matchedPaths.add(hit.path);
    }
  }
  const allowPersona = opts?.allowPersona === true;

  const toDelete: PresetPluginEntry[] = [];
  const removedPaths: string[] = [];

  const collectDeletes = (list: readonly PresetPluginEntry[]): { blocked?: string; allRemoved: boolean } => {
    let removedHere = 0;
    for (const e of list) {
      if (matchedPaths.has(e.path)) {
        if (!allowPersona && containsPersonaEntry(e)) {
          return { blocked: '为保护人设正文，默认禁止删除 persona 条目或包含 persona 的分组', allRemoved: false };
        }
        if (hasOpaqueGroupConfig(e)) {
          return {
            blocked: `分组 ${e.path} 的 config 使用了暂不支持在线展开的行内格式，拒绝删除（防止误删内含人设或插件）`,
            allRemoved: false,
          };
        }
        toDelete.push(e);
        removedPaths.push(e.path);
        removedHere += 1;
        continue;
      }
      if (e.group && e.children.length > 0) {
        const beforeLen = toDelete.length;
        const sub = collectDeletes(e.children);
        if (sub.blocked) return sub;
        if (sub.allRemoved) {
          // 组内全部子项均被删除 → 撤回零散子项并连同空分组外壳一并清理
          toDelete.splice(beforeLen);
          toDelete.push(e);
          removedHere += 1;
        }
      }
    }
    return { allRemoved: list.length > 0 && removedHere === list.length };
  };

  const scan = collectDeletes(entries);
  if (scan.blocked) return { ok: false, error: scan.blocked };
  if (toDelete.length === 0) {
    return { ok: false, error: '在预设中未匹配到要删除的工具条目' };
  }

  // 按 startLine 倒序删除，避免行号偏移
  toDelete.sort((a, b) => b.startLine - a.startLine);
  const nextLines = lines.slice();
  const nextEols = eols.slice();
  for (const item of toDelete) {
    const count = item.endLine - item.startLine;
    nextLines.splice(item.startLine, count);
    nextEols.splice(item.startLine, count);
  }
  // 若顶层插件已全部删空，将 `plugins:` 改写为合法空数组 `plugins: []`（避免 YAML 解析为 null）
  if (scan.allRemoved && blk.pluginsLine >= 0 && blk.pluginsLine < nextLines.length) {
    nextLines[blk.pluginsLine] = setInlineEmptyArray(nextLines[blk.pluginsLine]!);
  }

  const nextText = joinLinesWithEol(nextLines, nextEols);
  const guard = validatePatchIntegrity(rawPatch, nextText);
  if (!guard.ok) return { ok: false, error: `写盘守卫拒绝：${guard.reason}` };
  return { ok: true, nextText, changed: nextText !== rawPatch, removedPaths };
}

/** 用原始分组外壳包裹已重缩进的子行（保留分组属性与 config 后的尾随属性如 isolate，并剥离行内 `config: []`） */
function wrapGroupShellWithChildLines(
  srcLines: readonly string[],
  groupEntry: PresetPluginEntry,
  childLines: readonly string[],
  targetGroupIndent: number,
): string[] {
  if (groupEntry.configLine === undefined) {
    return reindentLines(srcLines.slice(groupEntry.startLine, groupEntry.endLine), groupEntry.indent, targetGroupIndent);
  }
  const header = reindentLines(
    srcLines.slice(groupEntry.startLine, groupEntry.configLine + 1),
    groupEntry.indent,
    targetGroupIndent,
  );
  if (childLines.length > 0 && header.length > 0) {
    header[header.length - 1] = stripInlineEmptyArray(header[header.length - 1]!);
  }
  const out = [...header, ...childLines];
  if (groupEntry.configEnd !== undefined && groupEntry.configEnd < groupEntry.endLine) {
    out.push(...reindentLines(
      srcLines.slice(groupEntry.configEnd, groupEntry.endLine),
      groupEntry.indent,
      targetGroupIndent,
    ));
  }
  return out;
}

/**
 * 从官方预设文档（`readDocument(sourceId).content`）按条目路径精确挑出工具，追加到目标自定义预设。
 * - 自动跳过目标预设已存在的同 path / 同 id 条目；
 * - 若挑选的是任意深度嵌套分组子项，沿来源祖先链构造缺失的最小分组外壳（保留各层 `disabled` / `isolate`），
 *   并接回到目标中最近的既有祖先分组下；同位置插入严格按深度从深到浅、顶层最后排列，确保产出合法 YAML。
 */
export function addPresetPluginsFromDocInPatch(
  rawPatch: string,
  targetPresetId: string,
  sourceDocYaml: string,
  targetPaths: readonly string[],
): PatchEditResult {
  const wantList = targetPaths.map((s) => String(s ?? '').trim()).filter(Boolean);
  if (wantList.length === 0) return { ok: false, error: '未选择要添加的工具条目' };

  const { lines, eols, defaultEol } = splitLinesWithEol(rawPatch);
  const blk = locatePresetBlockInPatch(lines, targetPresetId);
  if (!blk) return { ok: false, error: `在 cordis.patch.yml 中找不到自定义预设 ${targetPresetId}` };
  if (blk.pluginsLine < 0) return { ok: false, error: `预设 ${targetPresetId} 缺少 plugins 段落` };

  const targetEntries = parsePluginEntriesFromLines(lines, blk.pluginsLine + 1, blk.pluginsEnd, blk.listIndent);
  const targetAll = flattenEntries(targetEntries);
  const hasPositionalSeg = (p: string): boolean => /(?:^|\/)#\d+(?:$|\/)/.test(p);
  // 为无 id 分组生成基于子项内容的稳定签名（避免把两个不同内容的无 id cordis:group 误合并）
  const anonGroupSig = (e: PresetPluginEntry): string => {
    if (e.children.length === 0) return '';
    const childSigs = e.children
      .map((c) => (c.group ? (c.id || anonGroupSig(c) || c.name) : (c.id || c.name)))
      .filter(Boolean)
      .sort();
    return childSigs.length > 0 ? `group:${e.name || 'cordis:group'}[${childSigs.join(',')}]` : '';
  };
  const existingPaths = new Set<string>();
  const existingIds = new Set<string>();
  const existingAnonLeafModules = new Set<string>();
  const existingAnonGroupSigs = new Set<string>();
  const targetGroupsByPath = new Map<string, PresetPluginEntry>();
  for (const e of targetAll) {
    if (!hasPositionalSeg(e.path)) existingPaths.add(e.path);
    if (e.id) {
      existingIds.add(e.id);
    } else if (e.group) {
      const sig = anonGroupSig(e);
      if (sig) existingAnonGroupSigs.add(sig);
    } else if (e.name) {
      existingAnonLeafModules.add(e.name);
    }
    if (e.group && !hasPositionalSeg(e.path)) {
      targetGroupsByPath.set(e.path, e);
    }
  }
  const alreadyExistsInTarget = (e: PresetPluginEntry): boolean => {
    if (e.id) return existingIds.has(e.id) || (!hasPositionalSeg(e.path) && existingPaths.has(e.path));
    if (e.group) {
      const sig = anonGroupSig(e);
      return Boolean(sig && existingAnonGroupSigs.has(sig));
    }
    return Boolean(e.name && existingAnonLeafModules.has(e.name));
  };
  const markAddedInTarget = (e: PresetPluginEntry): void => {
    if (!hasPositionalSeg(e.path)) existingPaths.add(e.path);
    if (e.id) {
      existingIds.add(e.id);
    } else if (e.group) {
      const sig = anonGroupSig(e);
      if (sig) existingAnonGroupSigs.add(sig);
    } else if (e.name) {
      existingAnonLeafModules.add(e.name);
    }
  };

  const src = parsePresetDocumentEntries(sourceDocYaml);
  const srcAll = flattenEntries(src.entries);
  const srcGroupByPath = new Map<string, PresetPluginEntry>();
  for (const e of srcAll) {
    if (e.group) {
      srcGroupByPath.set(e.path, e);
    }
  }

  const addedPaths: string[] = [];
  const skippedPaths: string[] = [];

  // 预判定哪些父分组「本次实际会被整体添加」（目标已存在的父分组不会拦截其新子项）
  const willAddGroupPaths = new Set<string>();
  for (const p of wantList) {
    const found = resolveTargetEntries(srcAll, p)[0];
    if (found && found.group && !alreadyExistsInTarget(found)) {
      willAddGroupPaths.add(found.path);
    }
  }

  const hasAddedAncestor = (entry: PresetPluginEntry): boolean => {
    let cur = entry.parentGroupId;
    while (cur) {
      if (willAddGroupPaths.has(cur)) return true;
      cur = srcGroupByPath.get(cur)?.parentGroupId;
    }
    return false;
  };

  interface MissingShellNode {
    readonly srcGroup: PresetPluginEntry;
    readonly directEntries: PresetPluginEntry[];
    readonly childShells: Map<string, MissingShellNode>;
  }
  interface AnchorBucket {
    readonly anchorGroup: PresetPluginEntry | null; // null = 顶层 plugins:
    readonly directEntries: PresetPluginEntry[];
    readonly missingShells: Map<string, MissingShellNode>;
  }

  const ROOT_KEY = Symbol('root');
  const buckets = new Map<string | symbol, AnchorBucket>();
  const ensureBucket = (anchorGroup: PresetPluginEntry | null): AnchorBucket => {
    const key: string | symbol = anchorGroup ? anchorGroup.path : ROOT_KEY;
    let b = buckets.get(key);
    if (!b) {
      b = { anchorGroup, directEntries: [], missingShells: new Map() };
      buckets.set(key, b);
    }
    return b;
  };

  for (const p of wantList) {
    const found = resolveTargetEntries(srcAll, p)[0];
    if (!found) {
      skippedPaths.push(p);
      continue;
    }
    if (alreadyExistsInTarget(found)) {
      skippedPaths.push(found.path);
      continue;
    }
    // 若任意祖先分组本次已被整体添加，跳过重复子项
    if (hasAddedAncestor(found)) {
      continue;
    }

    // 沿来源祖先链向上寻找目标中最近的既有祖先分组（必须是可追加的块列表或空 `config: []`）
    let anchorGroup: PresetPluginEntry | null = null;
    const missingChain: PresetPluginEntry[] = []; // 由浅到深（不含 anchorGroup）
    let brokenChain = false;
    let ancPath = found.parentGroupId;
    while (ancPath) {
      const tGrp = targetGroupsByPath.get(ancPath);
      if (tGrp) {
        if (tGrp.configInlineNonEmpty) {
          return {
            ok: false,
            error: `分组 ${tGrp.path} 的 config 使用了暂不支持在线追加的非空行内数组格式，请先展开为块列表再添加工具`,
          };
        }
        if (tGrp.configLine !== undefined) {
          anchorGroup = tGrp;
          break;
        }
        // 目标已有同路径分组但缺少 config: 段，拒绝重复创建同名分组
        brokenChain = true;
        break;
      }
      const sGrp = srcGroupByPath.get(ancPath);
      if (!sGrp || sGrp.configLine === undefined || sGrp.configInlineNonEmpty) {
        brokenChain = true;
        break;
      }
      missingChain.unshift(sGrp);
      ancPath = sGrp.parentGroupId;
    }
    if (brokenChain) {
      skippedPaths.push(found.path);
      continue;
    }

    const bucket = ensureBucket(anchorGroup);
    if (missingChain.length === 0) {
      bucket.directEntries.push(found);
    } else {
      let shellMap = bucket.missingShells;
      let node!: MissingShellNode;
      for (const sGrp of missingChain) {
        let next = shellMap.get(sGrp.path);
        if (!next) {
          next = { srcGroup: sGrp, directEntries: [], childShells: new Map() };
          shellMap.set(sGrp.path, next);
        }
        node = next;
        shellMap = next.childShells;
      }
      node.directEntries.push(found);
    }

    addedPaths.push(found.path);
    markAddedInTarget(found);
    for (const c of flattenEntries(found.children)) {
      markAddedInTarget(c);
    }
  }

  if (addedPaths.length === 0) {
    return { ok: true, nextText: rawPatch, changed: false, addedPaths, skippedPaths };
  }

  const renderMissingShell = (node: MissingShellNode, targetIndent: number): string[] => {
    const childIndent = targetIndent + 4;
    const childLines: string[] = [];
    for (const e of node.directEntries) {
      childLines.push(...reindentLines(src.lines.slice(e.startLine, e.endLine), e.indent, childIndent));
    }
    for (const sub of node.childShells.values()) {
      childLines.push(...renderMissingShell(sub, childIndent));
    }
    return wrapGroupShellWithChildLines(src.lines, node.srcGroup, childLines, targetIndent);
  };

  // 为每个锚点生成带目标深度的插入块；同位置严格按 depth 从深到浅、顶层（depth=0）最后排列
  interface PlannedChunk {
    readonly at: number;
    readonly depth: number;
    readonly seq: number;
    readonly lines: string[];
  }
  const planned: PlannedChunk[] = [];
  let seq = 0;
  let hasRootInsert = false;
  const inlineEmptyConfigLinesToStrip = new Set<number>();

  for (const bucket of buckets.values()) {
    const dstIndent = bucket.anchorGroup
      ? (bucket.anchorGroup.childListIndent ?? (bucket.anchorGroup.indent + 4))
      : blk.listIndent;
    const chunkLines: string[] = [];
    for (const e of bucket.directEntries) {
      chunkLines.push(...reindentLines(src.lines.slice(e.startLine, e.endLine), e.indent, dstIndent));
    }
    for (const sh of bucket.missingShells.values()) {
      chunkLines.push(...renderMissingShell(sh, dstIndent));
    }
    if (chunkLines.length === 0) continue;

    if (bucket.anchorGroup) {
      if (bucket.anchorGroup.configInlineEmpty && bucket.anchorGroup.configLine !== undefined) {
        inlineEmptyConfigLinesToStrip.add(bucket.anchorGroup.configLine);
      }
      const at = bucket.anchorGroup.configEnd ?? bucket.anchorGroup.endLine;
      const depth = bucket.anchorGroup.path.split('/').length;
      planned.push({ at, depth, seq: seq++, lines: chunkLines });
    } else {
      hasRootInsert = true;
      const at = targetEntries.length > 0
        ? targetEntries[targetEntries.length - 1]!.endLine
        : blk.pluginsLine + 1;
      planned.push({ at, depth: 0, seq: seq++, lines: chunkLines });
    }
  }

  const byPos = new Map<number, PlannedChunk[]>();
  for (const ch of planned) {
    const arr = byPos.get(ch.at) ?? [];
    arr.push(ch);
    byPos.set(ch.at, arr);
  }

  const nextLines = lines.slice();
  const nextEols = eols.slice();
  // 在插入子项前剥离行内空数组 `[]`，确保生成合法块序列 YAML
  if (blk.pluginsInlineEmpty && hasRootInsert) {
    nextLines[blk.pluginsLine] = stripInlineEmptyArray(nextLines[blk.pluginsLine]!);
  }
  for (const cfgLine of inlineEmptyConfigLinesToStrip) {
    nextLines[cfgLine] = stripInlineEmptyArray(nextLines[cfgLine]!);
  }

  const insertions = [...byPos.entries()]
    .map(([at, chunks]) => {
      // 同位置先输出深层分组子项，再输出浅层分组子项，最后输出顶层条目（depth=0）
      chunks.sort((a, b) => (b.depth - a.depth) || (a.seq - b.seq));
      return { at, lines: chunks.flatMap((c) => c.lines) };
    })
    .sort((a, b) => b.at - a.at);

  for (const ins of insertions) {
    while (nextEols.length < ins.at) nextEols.push(defaultEol);
    const eol = nextEols[Math.max(0, ins.at - 1)] ?? defaultEol;
    const addEols = ins.lines.map(() => eol);
    nextLines.splice(ins.at, 0, ...ins.lines);
    nextEols.splice(ins.at, 0, ...addEols);
  }

  const nextText = joinLinesWithEol(nextLines, nextEols);
  const guard = validatePatchIntegrity(rawPatch, nextText);
  if (!guard.ok) return { ok: false, error: `写盘守卫拒绝：${guard.reason}` };
  return { ok: true, nextText, changed: nextText !== rawPatch, addedPaths, skippedPaths };
}

/** 判断单个叶子条目是否为非官方第三方自定义插件（用于同步官方工具集时按叶子条目精确保留） */
function isCustomThirdPartyLeaf(entry: PresetPluginEntry): boolean {
  if (entry.group) return false;
  if (isPersonaEntry(entry)) return false;
  if (!entry.name) return false;
  return !entry.name.startsWith('@deepseek-ai/') && entry.name !== 'cordis:group';
}

/**
 * 一键将目标自定义预设的工具集同步为当前 DSH 版本某个官方模式的工具集：
 * - 100% 保留目标预设的 `id` / `name` / `description` 与原有 `persona` 人设正文块（支持顶层及任意嵌套分组内 persona）；
 * - 可选 `keepCustomPlugins`（默认 `true`）按叶子条目递归裁剪并完整保留任意深度祖先分组链（及其 `disabled`/`isolate` 配置）；
 * - 支持 `dryRun: true` 复用正式生成结果计算精确 `changed` 与 Diff 预览，仅跳过写盘。
 */
export function syncPresetToolsWithDocInPatch(
  rawPatch: string,
  targetPresetId: string,
  officialDocYaml: string,
  opts?: { keepCustomPlugins?: boolean; dryRun?: boolean },
): SyncOfficialResult {
  const keepCustomPlugins = opts?.keepCustomPlugins !== false;
  const dryRun = opts?.dryRun === true;

  const { lines, eols, defaultEol } = splitLinesWithEol(rawPatch);
  const blk = locatePresetBlockInPatch(lines, targetPresetId);
  if (!blk) return { ok: false, error: `在 cordis.patch.yml 中找不到自定义预设 ${targetPresetId}` };
  if (blk.pluginsLine < 0) return { ok: false, error: `预设 ${targetPresetId} 缺少 plugins 段落` };

  const curEntries = parsePluginEntriesFromLines(lines, blk.pluginsLine + 1, blk.pluginsEnd, blk.listIndent);
  const opaqueInCur = curEntries.find((e) => hasOpaqueGroupConfig(e));
  if (opaqueInCur) {
    return {
      ok: false,
      error: `分组 ${opaqueInCur.path} 的 config 使用了暂不支持在线展开的行内格式，为防止同步丢失内含人设或自定义插件，请先展开为块列表再同步`,
    };
  }
  const off = parsePresetDocumentEntries(officialDocYaml);
  if (off.entries.length === 0) return { ok: false, error: '官方预设文档中未解析到任何插件条目' };

  const curFlat = flattenEntries(curEntries);
  const curFlatLeaf = curFlat.filter((e) => !e.group);
  const offFlat = flattenEntries(off.entries);
  const offFlatLeaf = offFlat.filter((e) => !e.group);

  // 跨文档稳定身份索引：绝不把无 id 条目的位置路径（#0/#1）当作跨文档身份
  const hasPositionalSegment = (p: string): boolean => /(?:^|\/)#\d+(?:$|\/)/.test(p);

  const curGroupsByPath = new Map<string, PresetPluginEntry>();
  for (const e of curFlat) {
    if (e.group && !hasPositionalSegment(e.path)) curGroupsByPath.set(e.path, e);
  }
  const offGroupsByPath = new Map<string, PresetPluginEntry>();
  for (const e of offFlat) {
    if (e.group && !hasPositionalSegment(e.path)) offGroupsByPath.set(e.path, e);
  }

  // 递归查找原预设中的 persona（支持顶层或任意深度分组内）
  const curPersona = curFlatLeaf.find((e) => isPersonaEntry(e));
  const offHasPersona = offFlatLeaf.some((e) => isPersonaEntry(e));

  const buildCrossDocIndex = (leaves: readonly PresetPluginEntry[]) => {
    const namedPaths = new Set<string>();
    const namedIds = new Set<string>();
    const anonymousModules = new Set<string>();
    for (const e of leaves) {
      if (e.id) {
        namedIds.add(e.id);
        if (!hasPositionalSegment(e.path)) namedPaths.add(e.path);
      } else if (e.name) {
        anonymousModules.add(e.name);
      }
    }
    return { namedPaths, namedIds, anonymousModules };
  };
  const matchesCrossDocIndex = (
    e: PresetPluginEntry,
    idx: { namedPaths: ReadonlySet<string>; namedIds: ReadonlySet<string>; anonymousModules: ReadonlySet<string> },
  ): boolean => {
    if (e.id) {
      return idx.namedIds.has(e.id) || (!hasPositionalSegment(e.path) && idx.namedPaths.has(e.path));
    }
    // 无 id 条目仅按模块名匹配，无法确定相同时返回 false（保证第三方条目不被位置号误吞）
    return Boolean(e.name && idx.anonymousModules.has(e.name));
  };

  const offIdx = buildCrossDocIndex(offFlatLeaf);
  const curIdx = buildCrossDocIndex(curFlatLeaf);

  // 按叶子条目筛选需要保留的第三方插件（保留完整嵌套祖先链，不展平）
  const keptCustomLeafPaths = new Set<string>();
  const keptCustomList: PresetPluginEntry[] = [];
  if (keepCustomPlugins) {
    for (const leaf of curFlatLeaf) {
      if (isCustomThirdPartyLeaf(leaf) && !matchesCrossDocIndex(leaf, offIdx)) {
        keptCustomLeafPaths.add(leaf.path);
        keptCustomList.push(leaf);
      }
    }
  }

  const added = offFlatLeaf
    .filter((e) => !isPersonaEntry(e))
    .filter((e) => !matchesCrossDocIndex(e, curIdx))
    .map((e) => ({ path: e.path, id: e.id || e.path, moduleName: e.name }));

  const removed = curFlatLeaf
    .filter((e) => !isPersonaEntry(e))
    .filter((e) => !keptCustomLeafPaths.has(e.path) && !matchesCrossDocIndex(e, offIdx))
    .map((e) => ({ path: e.path, id: e.id || e.path, moduleName: e.name }));

  const kept = offFlatLeaf
    .filter((e) => !isPersonaEntry(e))
    .filter((e) => matchesCrossDocIndex(e, curIdx))
    .map((e) => ({ path: e.path, id: e.id || e.path, moduleName: e.name }));

  const keptCustom = keptCustomList.map((e) => ({ path: e.path, id: e.id || e.path, moduleName: e.name }));

  const diff: SyncOfficialDiff = {
    added,
    removed,
    kept,
    keptCustom,
    personaPreserved: Boolean(curPersona),
  };

  // 递归裁剪原预设子树：只保留 allowedLeafPaths 中的叶子，同时完整保留所有仍含目标叶子的祖先分组及其属性
  const emittedLeafPaths = new Set<string>();
  const renderPrunedSubtree = (
    curEntry: PresetPluginEntry,
    allowedLeafPaths: ReadonlySet<string>,
    targetIndent: number,
  ): string[] => {
    if (!curEntry.group) {
      if (!allowedLeafPaths.has(curEntry.path) || emittedLeafPaths.has(curEntry.path)) return [];
      emittedLeafPaths.add(curEntry.path);
      return reindentLines(lines.slice(curEntry.startLine, curEntry.endLine), curEntry.indent, targetIndent);
    }
    const childIndent = targetIndent + 4;
    const childLines: string[] = [];
    for (const c of curEntry.children) {
      childLines.push(...renderPrunedSubtree(c, allowedLeafPaths, childIndent));
    }
    if (childLines.length === 0) return [];
    return wrapGroupShellWithChildLines(lines, curEntry, childLines, targetIndent);
  };

  // 递归渲染官方条目树：在任意深度替换 persona，并将同路径既有分组下未在官方出现的新分支（第三方叶子/人设分支）原样并入
  let personaPlaced = false;
  const renderOfficialNode = (oe: PresetPluginEntry, targetIndent: number): { lines: string[]; modified: boolean } => {
    if (isPersonaEntry(oe) && curPersona) {
      personaPlaced = true;
      emittedLeafPaths.add(curPersona.path);
      return {
        lines: reindentLines(lines.slice(curPersona.startLine, curPersona.endLine), curPersona.indent, targetIndent),
        modified: true,
      };
    }
    if (!oe.group || oe.configLine === undefined || oe.configInlineNonEmpty) {
      return {
        lines: reindentLines(off.lines.slice(oe.startLine, oe.endLine), oe.indent, targetIndent),
        modified: false,
      };
    }

    const childIndent = targetIndent + 4;
    let modified = false;
    const childLines: string[] = [];
    const curMatchGroup = curGroupsByPath.get(oe.path);

    for (const oc of oe.children) {
      const sub = renderOfficialNode(oc, childIndent);
      childLines.push(...sub.lines);
      if (sub.modified) modified = true;
    }

    if (curMatchGroup) {
      const extraAllowed = new Set<string>(keptCustomLeafPaths);
      const canInjectPersonaHere = !offHasPersona && !personaPlaced && Boolean(curPersona);
      if (canInjectPersonaHere && curPersona) extraAllowed.add(curPersona.path);

      if (extraAllowed.size > 0) {
        const extraPersonaFirst: string[] = [];
        const extraRest: string[] = [];
        for (const cc of curMatchGroup.children) {
          // 同路径子分组已由上面递归的 renderOfficialNode 处理
          if (cc.group && offGroupsByPath.has(cc.path)) continue;
          const hadPersonaBefore = Boolean(curPersona && emittedLeafPaths.has(curPersona.path));
          const extra = renderPrunedSubtree(cc, extraAllowed, childIndent);
          if (extra.length > 0) {
            const emittedPersonaNow = Boolean(curPersona && !hadPersonaBefore && emittedLeafPaths.has(curPersona.path));
            if (emittedPersonaNow) {
              personaPlaced = true;
              extraPersonaFirst.push(...extra);
            } else {
              extraRest.push(...extra);
            }
            modified = true;
          }
        }
        if (extraPersonaFirst.length > 0) childLines.unshift(...extraPersonaFirst);
        if (extraRest.length > 0) childLines.push(...extraRest);
      }
    }

    if (!modified) {
      return {
        lines: reindentLines(off.lines.slice(oe.startLine, oe.endLine), oe.indent, targetIndent),
        modified: false,
      };
    }
    return {
      lines: wrapGroupShellWithChildLines(off.lines, oe, childLines, targetIndent),
      modified: true,
    };
  };

  // 组装新的 plugins 块正文（无论 dryRun 与否都走同一套生成逻辑，确保 changed 100% 精确一致）
  const newBodyLines: string[] = [];
  for (const oe of off.entries) {
    newBodyLines.push(...renderOfficialNode(oe, blk.listIndent).lines);
  }

  // 若所选官方模式（如 chat）不含 persona，且未并入已有官方分组，则前置保留原预设人设（含完整祖先分组链与同组未并入第三方插件）
  if (curPersona && !personaPlaced) {
    const personaAllow = new Set<string>([curPersona.path, ...keptCustomLeafPaths]);
    const curPersonaTop = curEntries.find((e) => containsPersonaEntry(e));
    if (curPersonaTop) {
      // 仅对包含 persona 的顶层分支，如果该分支本身不在官方分组中，连同其祖先链一起前置保留
      const allowHere = offGroupsByPath.has(curPersonaTop.path) ? new Set<string>([curPersona.path]) : personaAllow;
      const pLines = renderPrunedSubtree(curPersonaTop, allowHere, blk.listIndent);
      if (pLines.length > 0) {
        newBodyLines.unshift(...pLines);
        personaPlaced = true;
      }
    }
    if (!personaPlaced) {
      emittedLeafPaths.add(curPersona.path);
      newBodyLines.unshift(...reindentLines(lines.slice(curPersona.startLine, curPersona.endLine), curPersona.indent, blk.listIndent));
    }
  }

  // 追加尚未并入任何官方分组的第三方插件（按完整递归祖先分组链保留每一层的 disabled/isolate 配置）
  if (keptCustomLeafPaths.size > 0) {
    for (const ce of curEntries) {
      const extra = renderPrunedSubtree(ce, keptCustomLeafPaths, blk.listIndent);
      if (extra.length > 0) newBodyLines.push(...extra);
    }
  }

  const replaceStart = blk.pluginsLine + 1;
  const replaceEnd = blk.pluginsEnd;
  const eol = eols[blk.pluginsLine] ?? defaultEol;

  const nextLines = lines.slice();
  const nextEols = eols.slice();
  if (blk.pluginsInlineEmpty && newBodyLines.length > 0) {
    nextLines[blk.pluginsLine] = stripInlineEmptyArray(nextLines[blk.pluginsLine]!);
  }
  while (nextEols.length < replaceStart) nextEols.push(eol);
  nextLines.splice(replaceStart, replaceEnd - replaceStart, ...newBodyLines);
  nextEols.splice(replaceStart, replaceEnd - replaceStart, ...newBodyLines.map(() => eol));

  const nextText = joinLinesWithEol(nextLines, nextEols);
  const guard = validatePatchIntegrity(rawPatch, nextText);
  if (!guard.ok) return { ok: false, error: `写盘守卫拒绝：${guard.reason}`, diff };
  const changed = nextText !== rawPatch;
  if (dryRun) {
    return { ok: true, changed, diff };
  }
  return { ok: true, nextText, changed, diff };
}

/**
 * 安全删除 `cordis.patch.yml` 中的一个自定义预设声明块：
 * - 绝不跨越当前预设块边界误删同 `- insert:` 内相邻其他插件/预设；
 * - 若外层 `- insert:` 容器删完后不再有任何剩余条目，则连同空的 `- insert:` 头（及紧贴的自动注释行）一并清理；
 * - 仅允许删除目标 `outerId` 一项，其余全部外层条目必须 100% 通过 `validatePatchIntegrity` 核验。
 */
export function deleteCustomPresetInPatch(rawPatch: string, presetId: string): PatchEditResult {
  const { lines, eols } = splitLinesWithEol(rawPatch);
  const blk = locatePresetBlockInPatch(lines, presetId);
  if (!blk) return { ok: false, error: `在 cordis.patch.yml 中找不到自定义预设 ${presetId}` };

  let delStart = blk.head;
  let delEnd = blk.end;

  if (blk.insertHead !== undefined && blk.insertEnd !== undefined) {
    // 仅扫描 `- insert:` 列表区间（排除同级 `after:`/`before:`），检查除本预设外是否还有其他条目
    const listScanEnd = blk.insertListEnd ?? blk.insertEnd;
    let hasOtherEntries = false;
    for (let i = blk.insertHead + 1; i < listScanEnd; i += 1) {
      if (i >= blk.head && i < blk.end) continue;
      if (!isBlankOrComment(lines[i]!)) {
        hasOtherEntries = true;
        break;
      }
    }
    if (!hasOtherEntries) {
      delStart = blk.insertHead;
      // 回退保留紧贴下一个顶层块的注释（绝不吞掉下一个顶层块的 `# ── ...` 分隔注释）
      delEnd = trimTrailingSiblingComments(lines, blk.insertHead, blk.insertEnd, blk.insertIndent ?? 0);
      // 如果紧贴 `- insert:` 上一行是自动生成的 `# ── ... ──` 分隔注释，顺手清理避免孤儿注释
      if (delStart > 0 && /^#\s*──/.test(lines[delStart - 1]!)) {
        delStart -= 1;
      }
    }
  }

  // 合并删后可能残留的连续多余空行（最多吞掉 1 个紧邻空行）
  if (delEnd < lines.length && lines[delEnd]!.trim() === '' && (delStart === 0 || lines[delStart - 1]!.trim() === '')) {
    delEnd += 1;
  }

  const nextLines = lines.slice();
  const nextEols = eols.slice();
  const count = delEnd - delStart;
  nextLines.splice(delStart, count);
  nextEols.splice(delStart, count);

  const nextText = joinLinesWithEol(nextLines, nextEols);
  const allowedRemoved = new Set<string>(blk.outerId ? [blk.outerId] : []);
  const guard = validatePatchIntegrity(rawPatch, nextText, allowedRemoved);
  if (!guard.ok) return { ok: false, error: `写盘守卫拒绝：${guard.reason}` };
  return { ok: true, nextText, changed: nextText !== rawPatch };
}
