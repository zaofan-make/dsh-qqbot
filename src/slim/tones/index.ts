/**
 * 6 档性格包汇总 + 文案解析（缺项一律回落 minimal）。
 */
import type { SlimTone, SlimToneScope, TonePack, ToolCopy } from '../types.js'
import { TONE_MINIMAL } from './minimal.js'
import { TONE_CUTE } from './cute.js'
import { TONE_TSUNDERE } from './tsundere.js'
import { TONE_BUTLER } from './butler.js'
import { TONE_LAZY } from './lazy.js'
import { TONE_QUEEN } from './queen.js'

export const TONE_PACKS: Readonly<Record<SlimTone, TonePack>> = {
  minimal: TONE_MINIMAL,
  cute: TONE_CUTE,
  tsundere: TONE_TSUNDERE,
  butler: TONE_BUTLER,
  lazy: TONE_LAZY,
  queen: TONE_QUEEN,
}

export const SLIM_TONE_IDS: readonly SlimTone[] = ['minimal', 'cute', 'tsundere', 'butler', 'lazy', 'queen']

export function isSlimTone(v: unknown): v is SlimTone {
  return typeof v === 'string' && (SLIM_TONE_IDS as readonly string[]).includes(v)
}

function packOf(tone: SlimTone): TonePack {
  return Object.hasOwn(TONE_PACKS, tone) ? TONE_PACKS[tone] : TONE_MINIMAL
}

/**
 * 取某工具的文案。
 * - `toneScope === 'guidance'`：params 固定取 minimal（最高调用精度），description / guidance 取所选性格
 * - `toneScope === 'full'`：description / params / guidance 全套取所选性格
 * - 缺项一律回落 minimal
 */
export function resolveToolCopy(tone: SlimTone, toneScope: SlimToneScope, name: string): ToolCopy | undefined {
  const pack = packOf(tone)
  const own = Object.hasOwn(pack.tools, name) ? pack.tools[name] : undefined
  const base = Object.hasOwn(TONE_MINIMAL.tools, name) ? TONE_MINIMAL.tools[name] : undefined
  if (!own && !base) return undefined
  const description = own?.description ?? base!.description
  const guidance = own?.guidance ?? base?.guidance
  // ★ 复审修：full 模式按**字段**合并（{...minimal.params, ...own.params}）——
  //   原来整对象覆盖：某性格包少写一个参数键 ⇒ 那个参数就漏回宿主英文，而不是回落 minimal。
  const params = toneScope === 'full' ? mergeParamDocs(base?.params, own?.params) : (base?.params ?? own?.params)
  return {
    description,
    ...(params ? { params } : {}),
    ...(guidance !== undefined ? { guidance } : {}),
  }
}

/**
 * full 模式：参数说明按**字段**合并（own 优先，缺的回落 minimal）。
 * 单独导出便于用受控夹具验证「缺键回落」（避免退回整对象覆盖时测试仍绿）。
 */
export function mergeParamDocs(
  base?: Readonly<Record<string, string>>,
  own?: Readonly<Record<string, string>>,
): Record<string, string> | undefined {
  if (!base && !own) return undefined
  return { ...(base ?? {}), ...(own ?? {}) }
}

/** L2 独立 section 文案（缺项回落 minimal） */
export function resolveSectionText(tone: SlimTone, sectionName: string): string | undefined {
  const pack = packOf(tone)
  const own = pack.sections && Object.hasOwn(pack.sections, sectionName) ? pack.sections[sectionName]?.text : undefined
  if (own !== undefined) return own
  const base = TONE_MINIMAL.sections && Object.hasOwn(TONE_MINIMAL.sections, sectionName) ? TONE_MINIMAL.sections[sectionName]?.text : undefined
  return base
}

/** L3 性格底色段（minimal 不注入） */
export function resolveBaseSection(tone: SlimTone): string | undefined {
  if (tone === 'minimal') return undefined
  const p = packOf(tone)
  return p.baseSection && p.baseSection.trim() ? p.baseSection : undefined
}