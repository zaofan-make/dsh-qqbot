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
  /** `group: true` 时的 `config:` 行号与子列表缩进 */
  readonly configLine?: number;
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
  /** 若外层位于 `- insert:` 内，记录该 `- insert:` 容器边界 */
  readonly insertHead?: number;
  readonly insertIndent?: number;
  readonly insertEnd?: number;
  readonly configIndent: number;
  readonly pluginsLine: number;
  readonly pluginsIndent: number;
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

/** 检测当前行是否开启了一个 YAML 块标量（`|`、`|-`、`>|+` 等），返回该键的缩进值或 -1 */
function blockScalarKeyIndent(line: string): number {
  if (isBlankOrComment(line)) return -1;
  // 匹配 `key: |-` 或 `- key: |`（排除引号内或普通行内值）
  const m = /^(\s*)(?:-\s+)?[A-Za-z0-9_.-]+:\s*[|>][+-]?\d*(?:\s+#.*)?$/.exec(line);
  if (!m) return -1;
  return m[1]!.length;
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
    let configLine: number | undefined;
    let configKeyIndent = -1;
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
        } else if (key === 'config') {
          configLine = i;
          configKeyIndent = ind;
        }
      }

      const bsi = blockScalarKeyIndent(line);
      if (bsi >= 0) innerScalarIndent = bsi;
    }

    let disabledState: 'enabled' | 'disabled' | 'conditional' = 'enabled';
    let condition: string | undefined;
    if (disabledRaw !== undefined && disabledRaw !== '') {
      const jsMatch = /^!!js\s+(.+)$/.exec(disabledRaw);
      if (jsMatch) {
        disabledState = 'conditional';
        condition = jsMatch[1]!.trim();
      } else {
        const clean = parseYamlScalar(disabledRaw).toLowerCase();
        if (clean === 'true') disabledState = 'disabled';
        else if (clean === 'false') disabledState = 'enabled';
        else disabledState = 'conditional';
      }
    }

    const segId = id || `#${idx}`;
    const path = parentGroupId ? `${parentGroupId}/${segId}` : segId;

    let children: PresetPluginEntry[] = [];
    let childListIndent: number | undefined;
    if (group && configLine !== undefined) {
      // 查找 config: 块结束边界与第一个子 `- ` 项缩进
      let cfgEnd = end;
      for (let i = configLine + 1; i < end; i += 1) {
        const l = lines[i]!;
        if (isBlankOrComment(l)) continue;
        const ci = indentOf(l);
        if (ci <= configKeyIndent) {
          cfgEnd = i;
          break;
        }
        if (childListIndent === undefined && /^\s*-\s+/.test(l)) {
          childListIndent = ci;
        }
      }
      if (childListIndent !== undefined) {
        children = parsePluginEntriesFromLines(lines, configLine + 1, cfgEnd, childListIndent, segId);
      }
    }

    out.push({
      id,
      name,
      group,
      ...(disabledRaw !== undefined ? { disabledRaw, disabledLine } : {}),
      disabledState,
      ...(condition !== undefined ? { condition } : {}),
      ...(parentGroupId !== undefined ? { parentGroupId } : {}),
      path,
      indent: listIndent,
      startLine: head,
      endLine: end,
      rawEndLine: rawEnd,
      ...(configLine !== undefined ? { configLine } : {}),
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
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i]!;
    if (isBlankOrComment(l)) continue;
    if (/^\s*-\s+/.test(l)) {
      listIndent = indentOf(l);
      break;
    }
  }
  if (listIndent < 0) return { lines, listIndent: 0, entries: [] };
  const entries = parsePluginEntriesFromLines(lines, 0, lines.length, listIndent);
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

  // 辅助：检查单个候选条目块 `[head, rawEnd)` 是否对应 `targetId`
  const inspectCandidate = (
    head: number,
    rawEnd: number,
    headIndent: number,
    insertMeta?: { head: number; indent: number; end: number },
  ): LocatedPresetBlock | null => {
    const end = trimTrailingSiblingComments(lines, head, rawEnd, headIndent);
    const headIdMatch = /^\s*-\s+id:\s*(.*)$/.exec(lines[head]!);
    const outerId = headIdMatch ? parseYamlScalar(headIdMatch[1]!) : '';
    let entryName = '';
    let cfgIndent = -1;
    let cfgId = '';
    let pluginsLine = -1;
    let pluginsIndent = -1;
    let innerScalar = -1;

    for (let i = head + 1; i < end; i += 1) {
      const line = lines[i]!;
      if (innerScalar >= 0) {
        if (line.trim() === '' || indentOf(line) > innerScalar) continue;
        innerScalar = -1;
      }
      if (isBlankOrComment(line)) continue;
      const ind = indentOf(line);

      if (ind === headIndent + 2 && !/^\s*-\s+/.test(line)) {
        const nm = /^\s*name:\s*(.*)$/.exec(line);
        if (nm) entryName = parseYamlScalar(nm[1]!);
        const cm = /^(\s*)config:\s*(?:#.*)?$/.exec(line);
        if (cm) cfgIndent = cm[1]!.length;
        else if (cfgIndent >= 0 && !/^\s*config:/.test(line)) cfgIndent = -1;
      } else if (cfgIndent >= 0 && ind === cfgIndent + 2 && !/^\s*-\s+/.test(line)) {
        const idm = /^\s*id:\s*(.*)$/.exec(line);
        if (idm) cfgId = parseYamlScalar(idm[1]!);
        const pm = /^(\s*)plugins:\s*(?:#.*)?$/.exec(line);
        if (pm) {
          pluginsLine = i;
          pluginsIndent = pm[1]!.length;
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
        if (ci <= pluginsIndent) {
          pluginsEnd = i;
          break;
        }
        if (foundListIndent < 0 && /^\s*-\s+/.test(l)) {
          foundListIndent = ci;
        }
        const bsi = blockScalarKeyIndent(l);
        if (bsi >= 0) pScalar = bsi;
      }
      if (foundListIndent >= 0) listIndent = foundListIndent;
    }

    return {
      presetId: targetId,
      outerId,
      head,
      headIndent,
      end,
      ...(insertMeta ? { insertHead: insertMeta.head, insertIndent: insertMeta.indent, insertEnd: insertMeta.end } : {}),
      configIndent: cfgIndent >= 0 ? cfgIndent : headIndent + 2,
      pluginsLine,
      pluginsIndent,
      listIndent,
      pluginsEnd,
    };
  };

  for (const tb of topBlocks) {
    if (!tb.isInsert) {
      const hit = inspectCandidate(tb.head, tb.end, indentOf(lines[tb.head]!));
      if (hit) return hit;
    } else {
      // 扫描 `- insert:` 内部所有直接子条目
      let childIndent = -1;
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
        if (childIndent < 0 && /^\s*-\s+/.test(line)) childIndent = ind;
        if (childIndent >= 0 && ind === childIndent && /^\s*-\s+/.test(line)) {
          childHeads.push(i);
        }
        const bsi = blockScalarKeyIndent(line);
        if (bsi >= 0) sInd = bsi;
      }
      for (let ci = 0; ci < childHeads.length; ci += 1) {
        const ch = childHeads[ci]!;
        const cEnd = ci + 1 < childHeads.length ? childHeads[ci + 1]! : tb.end;
        const hit = inspectCandidate(ch, cEnd, childIndent, {
          head: tb.head,
          indent: indentOf(lines[tb.head]!),
          end: tb.end,
        });
        if (hit) return hit;
      }
    }
  }
  return null;
}

/** 列出 `cordis.patch.yml` 中所有自定义预设的 `config.id` 集合 */
export function listPatchPresetIds(rawPatch: string): Set<string> {
  const out = new Set<string>();
  if (!rawPatch) return out;
  const { lines } = splitLinesWithEol(rawPatch);
  let scalarIndent = -1;
  let inPreset = false;
  let presetHeadIndent = -1;
  let cfgIndent = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (scalarIndent >= 0) {
      if (line.trim() === '' || indentOf(line) > scalarIndent) continue;
      scalarIndent = -1;
    }
    if (isBlankOrComment(line)) continue;
    const ind = indentOf(line);
    if (inPreset && ind <= presetHeadIndent) {
      inPreset = false;
      presetHeadIndent = -1;
      cfgIndent = -1;
    }
    if (/^\s*-\s+id:\s*/.test(line) && ind <= 4) {
      inPreset = false;
      presetHeadIndent = ind;
      cfgIndent = -1;
    } else if (presetHeadIndent >= 0 && ind === presetHeadIndent + 2) {
      const nm = /^\s*name:\s*(.*)$/.exec(line);
      if (nm && parseYamlScalar(nm[1]!) === '@deepseek-ai/dsh-agent-preset') {
        inPreset = true;
      }
      const cm = /^(\s*)config:\s*(?:#.*)?$/.exec(line);
      if (cm && inPreset) cfgIndent = cm[1]!.length;
    } else if (inPreset && cfgIndent >= 0 && ind === cfgIndent + 2) {
      const idm = /^\s*id:\s*(.*)$/.exec(line);
      if (idm) {
        const pid = parseYamlScalar(idm[1]!);
        if (pid) out.add(pid);
      }
    }
    const bsi = blockScalarKeyIndent(line);
    if (bsi >= 0) scalarIndent = bsi;
  }
  return out;
}

/** 校验 patch 写盘前后结构完整性：确保除 `allowedRemovedOuterIds` 外没有丢失任何既有外层 `- id:` 条目 */
export function validatePatchIntegrity(
  before: string,
  after: string,
  allowedRemovedOuterIds: ReadonlySet<string> = new Set(),
): { ok: true } | { ok: false; reason: string } {
  const collectOuterIds = (txt: string): Set<string> => {
    const ids = new Set<string>();
    const { lines } = splitLinesWithEol(txt);
    let scalarIndent = -1;
    for (const line of lines) {
      if (scalarIndent >= 0) {
        if (line.trim() === '' || indentOf(line) > scalarIndent) continue;
        scalarIndent = -1;
      }
      if (isBlankOrComment(line)) continue;
      const ind = indentOf(line);
      if (ind <= 4) {
        const m = /^\s*-\s+id:\s*(.*)$/.exec(line);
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
  if (afterIds.size > 0 && !/^\s*-\s*(?:id:|insert:)/m.test(a)) {
    return { ok: false, reason: '新内容不是合法的顶层 YAML 数组' };
  }
  const lost = [...beforeIds].filter((id) => !afterIds.has(id) && !allowedRemovedOuterIds.has(id));
  if (lost.length > 0) {
    return { ok: false, reason: `意外丢失 ${lost.length} 个既有条目（${lost.slice(0, 3).join(', ')}）` };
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

/** 将 `PresetPluginEntry[]` 拍平（含分组外壳及其子项） */
function flattenEntries(entries: readonly PresetPluginEntry[]): PresetPluginEntry[] {
  const out: PresetPluginEntry[] = [];
  for (const e of entries) {
    out.push(e);
    for (const c of e.children) out.push(c);
  }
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

  // 构建诊断匹配索引（支持 entryId、group/child、entryId+moduleName、moduleName 兜底）
  const usedDiagIdx = new Set<number>();
  const findDiagFor = (entry: PresetPluginEntry): BrokenDiagnosticItem | undefined => {
    for (let i = 0; i < diag.items.length; i += 1) {
      const d = diag.items[i]!;
      const idHit = d.entryId === entry.path || (entry.id && d.entryId === entry.id);
      const modHit = entry.name && d.moduleName === entry.name;
      if (idHit && modHit) {
        usedDiagIdx.add(i);
        return d;
      }
    }
    for (let i = 0; i < diag.items.length; i += 1) {
      const d = diag.items[i]!;
      if (d.entryId === entry.path || (entry.id && d.entryId === entry.id)) {
        usedDiagIdx.add(i);
        return d;
      }
    }
    if (entry.name) {
      for (let i = 0; i < diag.items.length; i += 1) {
        if (usedDiagIdx.has(i)) continue;
        const d = diag.items[i]!;
        if (d.moduleName === entry.name) {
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
      canToggle: editable && !isPersona,
      canDelete: editable && !isPersona,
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
  const target = flattenEntries(entries).find((e) => e.path === targetPath || e.id === targetPath);
  if (!target) return { ok: false, error: `在预设 ${presetId} 中找不到条目 ${targetPath}` };
  if (!target.group && (target.id === 'persona' || target.name === '@deepseek-ai/dsh-persona')) {
    return { ok: false, error: '为保护人设正文，不允许停用 persona 条目' };
  }

  const nextLines = lines.slice();
  const nextEols = eols.slice();
  const propPad = ' '.repeat(target.indent + 2);

  if (disable) {
    if (target.disabledLine !== undefined) {
      if (target.disabledState === 'disabled') {
        return { ok: true, nextText: rawPatch, changed: false };
      }
      nextLines[target.disabledLine] = `${propPad}disabled: true`;
    } else {
      // 插在 name: 行之后（找不到则插在条目首行之后）
      let insertAfter = target.startLine;
      for (let i = target.startLine; i < target.endLine; i += 1) {
        if (i === target.startLine && /^\s*-\s+name:/.test(nextLines[i]!)) {
          insertAfter = i;
          break;
        }
        if (i > target.startLine && indentOf(nextLines[i]!) === target.indent + 2 && /^\s*name:/.test(nextLines[i]!)) {
          insertAfter = i;
          break;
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
    nextLines.splice(target.disabledLine, 1);
    nextEols.splice(target.disabledLine, 1);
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
  const want = new Set(targetPaths.map((s) => String(s ?? '').trim()).filter(Boolean));
  if (want.size === 0) return { ok: false, error: '未指定要删除的工具条目' };

  const { lines, eols } = splitLinesWithEol(rawPatch);
  const blk = locatePresetBlockInPatch(lines, presetId);
  if (!blk) return { ok: false, error: `在 cordis.patch.yml 中找不到自定义预设 ${presetId}` };
  if (blk.pluginsLine < 0) return { ok: false, error: `预设 ${presetId} 缺少 plugins 段落` };

  const entries = parsePluginEntriesFromLines(lines, blk.pluginsLine + 1, blk.pluginsEnd, blk.listIndent);
  const allowPersona = opts?.allowPersona === true;

  const toDelete: PresetPluginEntry[] = [];
  const removedPaths: string[] = [];

  for (const e of entries) {
    const matchTop = want.has(e.path) || (e.id && want.has(e.id));
    if (matchTop) {
      const isPersona = !e.group && (e.id === 'persona' || e.name === '@deepseek-ai/dsh-persona');
      if (isPersona && !allowPersona) {
        return { ok: false, error: '为保护人设正文，默认禁止删除 persona 条目' };
      }
      toDelete.push(e);
      removedPaths.push(e.path);
      continue;
    }
    if (e.group && e.children.length > 0) {
      const matchedChildren = e.children.filter((c) => want.has(c.path) || (c.id && want.has(c.id)));
      if (matchedChildren.length > 0) {
        if (matchedChildren.length === e.children.length) {
          // 组内全部子项均被删除 → 连同空分组外壳一并清理
          toDelete.push(e);
          removedPaths.push(...matchedChildren.map((c) => c.path));
        } else {
          for (const c of matchedChildren) {
            toDelete.push(c);
            removedPaths.push(c.path);
          }
        }
      }
    }
  }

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

  const nextText = joinLinesWithEol(nextLines, nextEols);
  const guard = validatePatchIntegrity(rawPatch, nextText);
  if (!guard.ok) return { ok: false, error: `写盘守卫拒绝：${guard.reason}` };
  return { ok: true, nextText, changed: nextText !== rawPatch, removedPaths };
}

/**
 * 从官方预设文档（`readDocument(sourceId).content`）按条目路径精确挑出工具，追加到目标自定义预设。
 * - 自动跳过目标预设已存在的同 path / 同 id 条目；
 * - 若挑选的是分组内子项，目标已有同名分组时插入该分组内，否则自动带上最小分组外壳（保留 `isolate`）。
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
  const existingPaths = new Set<string>();
  const existingIds = new Set<string>();
  const targetGroupsById = new Map<string, PresetPluginEntry>();
  for (const e of targetEntries) {
    existingPaths.add(e.path);
    if (e.id) existingIds.add(e.id);
    if (e.group && e.id) targetGroupsById.set(e.id, e);
    for (const c of e.children) {
      existingPaths.add(c.path);
      if (c.id) existingIds.add(c.id);
    }
  }

  const src = parsePresetDocumentEntries(sourceDocYaml);
  const srcAll = flattenEntries(src.entries);
  const srcGroupById = new Map<string, PresetPluginEntry>();
  for (const e of src.entries) {
    if (e.group && e.id) srcGroupById.set(e.id, e);
  }

  const addedPaths: string[] = [];
  const skippedPaths: string[] = [];
  const topBlocksToAppend: string[][] = [];
  const groupInserts = new Map<string, string[][]>(); // targetGroupId -> child line blocks
  const newGroupShells = new Map<string, PresetPluginEntry[]>(); // srcGroupId -> selected children

  const wantSet = new Set(wantList);
  for (const p of wantList) {
    const found = srcAll.find((e) => e.path === p || (e.id && e.id === p));
    if (!found) {
      skippedPaths.push(p);
      continue;
    }
    if (existingPaths.has(found.path) || (found.id && existingIds.has(found.id))) {
      skippedPaths.push(found.path);
      continue;
    }
    // 若用户同时勾选了父分组和其子项，以父分组整体为准避免重复
    if (found.parentGroupId && wantSet.has(found.parentGroupId)) {
      continue;
    }

    if (!found.parentGroupId) {
      const slice = src.lines.slice(found.startLine, found.endLine);
      topBlocksToAppend.push(reindentLines(slice, found.indent, blk.listIndent));
      addedPaths.push(found.path);
      existingPaths.add(found.path);
      if (found.id) existingIds.add(found.id);
      for (const c of found.children) {
        existingPaths.add(c.path);
        if (c.id) existingIds.add(c.id);
      }
    } else {
      const tGroup = targetGroupsById.get(found.parentGroupId);
      if (tGroup && tGroup.configLine !== undefined) {
        const dstIndent = tGroup.childListIndent ?? (tGroup.indent + 4);
        const slice = src.lines.slice(found.startLine, found.endLine);
        const arr = groupInserts.get(found.parentGroupId) ?? [];
        arr.push(reindentLines(slice, found.indent, dstIndent));
        groupInserts.set(found.parentGroupId, arr);
      } else {
        const arr = newGroupShells.get(found.parentGroupId) ?? [];
        arr.push(found);
        newGroupShells.set(found.parentGroupId, arr);
      }
      addedPaths.push(found.path);
      existingPaths.add(found.path);
      if (found.id) existingIds.add(found.id);
    }
  }

  // 为目标不存在的分组构造最小分组外壳（保留原分组的 isolate / group / name）
  for (const [gid, children] of newGroupShells.entries()) {
    const srcGroup = srcGroupById.get(gid);
    if (!srcGroup || srcGroup.configLine === undefined) continue;
    const headerLines = src.lines.slice(srcGroup.startLine, srcGroup.configLine + 1);
    const reindentedHeader = reindentLines(headerLines, srcGroup.indent, blk.listIndent);
    const childDstIndent = blk.listIndent + 4;
    const combined = [...reindentedHeader];
    for (const c of children) {
      const cSlice = src.lines.slice(c.startLine, c.endLine);
      combined.push(...reindentLines(cSlice, c.indent, childDstIndent));
    }
    topBlocksToAppend.push(combined);
  }

  if (addedPaths.length === 0) {
    return { ok: true, nextText: rawPatch, changed: false, addedPaths, skippedPaths };
  }

  // 构造按行号倒序的插入操作，避免索引偏移
  const insertions: Array<{ at: number; lines: string[] }> = [];
  for (const [gid, childBlocks] of groupInserts.entries()) {
    const tGroup = targetGroupsById.get(gid)!;
    const flat: string[] = [];
    for (const b of childBlocks) flat.push(...b);
    insertions.push({ at: tGroup.endLine, lines: flat });
  }
  if (topBlocksToAppend.length > 0) {
    // 插在 plugins 块最后一个条目之后（紧跟紧凑末尾）
    const insertAt = targetEntries.length > 0
      ? targetEntries[targetEntries.length - 1]!.endLine
      : blk.pluginsLine + 1;
    const flat: string[] = [];
    for (const b of topBlocksToAppend) flat.push(...b);
    insertions.push({ at: insertAt, lines: flat });
  }

  insertions.sort((a, b) => b.at - a.at);
  const nextLines = lines.slice();
  const nextEols = eols.slice();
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
  return { ok: true, nextText, changed: true, addedPaths, skippedPaths };
}

/** 判断条目是否为非官方第三方自定义插件（用于同步官方工具集时可选保留） */
function isCustomThirdPartyEntry(entry: PresetPluginEntry): boolean {
  if (entry.group) {
    return entry.children.length > 0 && entry.children.every((c) => isCustomThirdPartyEntry(c));
  }
  if (entry.id === 'persona' || entry.name === '@deepseek-ai/dsh-persona') return false;
  if (!entry.name) return false;
  return !entry.name.startsWith('@deepseek-ai/') && entry.name !== 'cordis:group';
}

/**
 * 一键将目标自定义预设的工具集同步为当前 DSH 版本某个官方模式的工具集：
 * - 100% 保留目标预设的 `id` / `name` / `description` 与原有 `persona` 人设正文块；
 * - 可选 `keepCustomPlugins`（默认 `true`）保留非 `@deepseek-ai/*` 第三方自定义插件；
 * - 支持 `dryRun: true` 仅返回精确 Diff 预览不写盘。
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
  const off = parsePresetDocumentEntries(officialDocYaml);
  if (off.entries.length === 0) return { ok: false, error: '官方预设文档中未解析到任何插件条目' };

  const curPersona = curEntries.find((e) => !e.group && (e.id === 'persona' || e.name === '@deepseek-ai/dsh-persona'));
  const offFlatLeaf = flattenEntries(off.entries).filter((e) => !e.group);
  const curFlatLeaf = flattenEntries(curEntries).filter((e) => !e.group);

  const offIds = new Set(offFlatLeaf.map((e) => e.id).filter(Boolean));
  const offPaths = new Set(offFlatLeaf.map((e) => e.path));
  const curIds = new Set(curFlatLeaf.map((e) => e.id).filter(Boolean));
  const curPaths = new Set(curFlatLeaf.map((e) => e.path));

  const customToKeep: PresetPluginEntry[] = keepCustomPlugins
    ? curEntries.filter((e) => isCustomThirdPartyEntry(e) && !offPaths.has(e.path) && !(e.id && offIds.has(e.id)))
    : [];
  const customKeptPaths = new Set(flattenEntries(customToKeep).map((e) => e.path));

  const added = offFlatLeaf
    .filter((e) => e.id !== 'persona' && e.name !== '@deepseek-ai/dsh-persona')
    .filter((e) => !curPaths.has(e.path) && !(e.id && curIds.has(e.id)))
    .map((e) => ({ path: e.path, id: e.id || e.path, moduleName: e.name }));

  const removed = curFlatLeaf
    .filter((e) => e.id !== 'persona' && e.name !== '@deepseek-ai/dsh-persona')
    .filter((e) => !customKeptPaths.has(e.path) && !offPaths.has(e.path) && !(e.id && offIds.has(e.id)))
    .map((e) => ({ path: e.path, id: e.id || e.path, moduleName: e.name }));

  const kept = offFlatLeaf
    .filter((e) => e.id !== 'persona' && e.name !== '@deepseek-ai/dsh-persona')
    .filter((e) => curPaths.has(e.path) || (e.id && curIds.has(e.id)))
    .map((e) => ({ path: e.path, id: e.id || e.path, moduleName: e.name }));

  const keptCustom = flattenEntries(customToKeep)
    .filter((e) => !e.group)
    .map((e) => ({ path: e.path, id: e.id || e.path, moduleName: e.name }));

  const diff: SyncOfficialDiff = {
    added,
    removed,
    kept,
    keptCustom,
    personaPreserved: Boolean(curPersona),
  };

  if (dryRun) {
    return { ok: true, changed: added.length > 0 || removed.length > 0, diff };
  }

  // 组装新的 plugins 块正文（精确保留原 persona 行与自定义插件行）
  const newBodyLines: string[] = [];
  let personaPlaced = false;

  for (const oe of off.entries) {
    const isOffPersona = !oe.group && (oe.id === 'persona' || oe.name === '@deepseek-ai/dsh-persona');
    if (isOffPersona && curPersona) {
      newBodyLines.push(...lines.slice(curPersona.startLine, curPersona.endLine));
      personaPlaced = true;
    } else {
      const slice = off.lines.slice(oe.startLine, oe.endLine);
      newBodyLines.push(...reindentLines(slice, oe.indent, blk.listIndent));
    }
  }

  // 若所选官方模式（如 chat）本身不含 persona，则把原预设人设前置保留在最前面
  if (curPersona && !personaPlaced) {
    newBodyLines.unshift(...lines.slice(curPersona.startLine, curPersona.endLine));
  }

  for (const ce of customToKeep) {
    newBodyLines.push(...lines.slice(ce.startLine, ce.endLine));
  }

  const replaceStart = blk.pluginsLine + 1;
  const replaceEnd = blk.pluginsEnd;
  const eol = eols[blk.pluginsLine] ?? defaultEol;

  const nextLines = lines.slice();
  const nextEols = eols.slice();
  while (nextEols.length < replaceStart) nextEols.push(eol);
  nextLines.splice(replaceStart, replaceEnd - replaceStart, ...newBodyLines);
  nextEols.splice(replaceStart, replaceEnd - replaceStart, ...newBodyLines.map(() => eol));

  const nextText = joinLinesWithEol(nextLines, nextEols);
  const guard = validatePatchIntegrity(rawPatch, nextText);
  if (!guard.ok) return { ok: false, error: `写盘守卫拒绝：${guard.reason}`, diff };
  return { ok: true, nextText, changed: nextText !== rawPatch, diff };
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
    // 检查该 `- insert:` 内除了本预设块之外是否还有其他实际内容
    let hasOtherEntries = false;
    for (let i = blk.insertHead + 1; i < blk.insertEnd; i += 1) {
      if (i >= blk.head && i < blk.end) continue;
      if (!isBlankOrComment(lines[i]!)) {
        hasOtherEntries = true;
        break;
      }
    }
    if (!hasOtherEntries) {
      delStart = blk.insertHead;
      delEnd = blk.insertEnd;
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
