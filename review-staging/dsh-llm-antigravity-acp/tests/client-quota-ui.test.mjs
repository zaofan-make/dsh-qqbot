// UI tests for QuotaPill, Popover dialog, and SettingsCard in src/client.js / lib/client.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const srcClientPath = join(root, 'src', 'client.js')
const libClientPath = join(root, 'lib', 'client.js')

const FIXED_NOW = Date.parse('2026-11-04T12:00:00.000Z')
const isoAfterHours = (hours) => new Date(FIXED_NOW + hours * 3_600_000).toISOString()

function createMiniReact() {
  let active = null

  const flatten = (items, out = []) => {
    for (const item of items) {
      if (Array.isArray(item)) flatten(item, out)
      else if (item !== null && item !== undefined && typeof item !== 'boolean') out.push(item)
    }
    return out
  }

  const depsEqual = (a, b) => {
    if (!a || !b || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false
    }
    return true
  }

  const React = {
    createElement(type, props, ...children) {
      const flat = flatten(children)
      const nextProps = { ...(props || {}) }
      if (flat.length > 0) nextProps.children = flat
      return { __vnode: true, type, props: nextProps, ref: props ? props.ref : undefined }
    },
    useState(initial) {
      const inst = active
      const idx = inst.hookIndex++
      if (!(idx in inst.hooks)) {
        inst.hooks[idx] = { value: typeof initial === 'function' ? initial() : initial }
      }
      const slot = inst.hooks[idx]
      const setState = (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (!Object.is(value, slot.value)) {
          slot.value = value
          inst.root.render()
        }
      }
      return [slot.value, setState]
    },
    useRef(initial) {
      const inst = active
      const idx = inst.hookIndex++
      if (!(idx in inst.hooks)) inst.hooks[idx] = { current: initial }
      return inst.hooks[idx]
    },
    useCallback(fn, deps) {
      const inst = active
      const idx = inst.hookIndex++
      const prev = inst.hooks[idx]
      if (!prev || !depsEqual(prev.deps, deps)) inst.hooks[idx] = { fn, deps }
      return inst.hooks[idx].fn
    },
    useEffect(fn, deps) {
      const inst = active
      const idx = inst.hookIndex++
      const prev = inst.hooks[idx]
      if (!prev || !depsEqual(prev.deps, deps)) {
        const slot = { deps, cleanup: prev ? prev.cleanup : undefined }
        inst.hooks[idx] = slot
        inst.root.pendingEffects.push(() => {
          if (typeof slot.cleanup === 'function') slot.cleanup()
          slot.cleanup = fn()
        })
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      React.useEffect(() => subscribe(() => activeRootRender()), [subscribe])
      const inst = active
      const activeRootRender = () => inst.root.render()
      return getSnapshot()
    },
  }

  function mount(Component, initialProps) {
    const root = {
      props: initialProps,
      instances: new Map(),
      pendingEffects: [],
      tree: null,
      render() {
        const seen = new Set()
        const renderVNode = (vnode, path) => {
          if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return null
          if (typeof vnode === 'string' || typeof vnode === 'number') return String(vnode)
          if (!vnode.__vnode) return null

          if (typeof vnode.type === 'function') {
            seen.add(path)
            let inst = root.instances.get(path)
            if (!inst) {
              inst = { hooks: [], hookIndex: 0, root }
              root.instances.set(path, inst)
            }
            const prev = active
            active = inst
            inst.hookIndex = 0
            const rendered = vnode.type(vnode.props)
            if (inst.hookCount !== undefined) assert.equal(inst.hookIndex, inst.hookCount, `${vnode.type.name} changed hook count`)
            inst.hookCount = inst.hookIndex
            active = prev
            return renderVNode(rendered, `${path}>f`)
          }

          const children = (vnode.props.children || [])
            .map((child, i) => renderVNode(child, `${path}/${i}`))
            .filter((child) => child !== null)
          const host = { tag: vnode.type, props: vnode.props, children }
          if (vnode.ref && typeof vnode.ref === 'object') {
            vnode.ref.current = {
              node: host,
              contains: (target) => Boolean(target && target.__insideRoot === vnode.ref),
            }
          }
          return host
        }

        root.tree = renderVNode(React.createElement(Component, root.props), 'root')
        for (const [key, inst] of root.instances.entries()) {
          if (!seen.has(key)) {
            for (const h of inst.hooks) {
              if (h && typeof h.cleanup === 'function') h.cleanup()
            }
            root.instances.delete(key)
          }
        }
        while (root.pendingEffects.length > 0) {
          const batch = root.pendingEffects.splice(0)
          for (const run of batch) run()
        }
        return root.tree
      },
      rerender(nextProps) {
        root.props = nextProps
        return root.render()
      },
      unmount() {
        for (const inst of root.instances.values()) {
          for (const h of inst.hooks) {
            if (h && typeof h.cleanup === 'function') h.cleanup()
          }
        }
        root.instances.clear()
        root.tree = null
      },
    }
    root.render()
    return root
  }

  return { React, mount }
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  return (node.children || []).map(textOf).join('')
}

function findAll(node, predicate, acc = []) {
  if (!node || typeof node === 'string') return acc
  if (predicate(node)) acc.push(node)
  for (const child of node.children || []) findAll(child, predicate, acc)
  return acc
}

function findOne(node, predicate) {
  return findAll(node, predicate)[0] || null
}

function vnodeText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(vnodeText).join('')
  const children = node.children || (node.props && node.props.children) || []
  return children.map(vnodeText).join('')
}

function findVNodes(node, predicate, acc = []) {
  if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
    return acc
  }
  if (Array.isArray(node)) {
    for (const item of node) findVNodes(item, predicate, acc)
    return acc
  }
  if (predicate(node)) acc.push(node)
  const children = node.children || (node.props && node.props.children) || []
  for (const child of children) findVNodes(child, predicate, acc)
  return acc
}

function assertRichTooltip(row, { maxWidth, boxCount, expectedCmds, requireKv, patterns }) {
  const wrapper = findOne(row, (node) => node.props && node.props['data-tooltip'] !== undefined)
  assert.ok(wrapper, 'row renders Tooltip wrapper')
  assert.equal(wrapper.props['data-tooltip-max-width'], maxWidth)
  assert.equal(typeof row.props['aria-description'], 'string')
  const tip = wrapper.props['data-tooltip']
  assert.equal(findVNodes(tip, (n) => n.props && n.props.className === 'dsh-agy-tip').length, 1)
  assert.equal(findVNodes(tip, (n) => n.props && String(n.props.className || '').includes('dsh-agy-tip-box')).length, boxCount)
  if (expectedCmds !== undefined) {
    assert.deepEqual(
      findVNodes(tip, (n) => n.props && n.props.className === 'dsh-agy-tip-cmd').map(vnodeText),
      expectedCmds,
    )
  }
  if (requireKv) {
    assert.equal(findVNodes(tip, (n) => n.props && n.props.className === 'dsh-agy-tip-kv').length, 1)
  }
  assert.equal(findVNodes(tip, (n) => n.type === 'div' || n.type === 'p' || n.type === 'pre').length, 0)
  const fullText = vnodeText(tip)
  for (const pattern of patterns) {
    assert.match(fullText, pattern)
  }
}

function assertEngineModeTooltip(row, patterns) {
  assertRichTooltip(row, {
    maxWidth: 560,
    boxCount: 2,
    expectedCmds: ['agy acp', 'agy acp --agent dsh-bridge'],
    requireKv: false,
    patterns,
  })
}

function assertOptionTooltip(row, patterns) {
  assertRichTooltip(row, {
    maxWidth: 420,
    boxCount: 1,
    requireKv: true,
    patterns,
  })
}

const flush = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function loadClientPlugin({ language = 'zh-CN', remoteService, remoteServiceKey = 'remote.antigravityAcp', remoteServices, remoteReady = () => true, sessions, uiWorkspace, clipboard, onOpen, parameterSlot = true } = {}) {
  const { React, mount } = createMiniReact()
  const listeners = new Map()
  const document = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      if (listeners.has(type)) listeners.get(type).delete(fn)
    },
    dispatch(type, event) {
      for (const fn of [...(listeners.get(type) || [])]) fn(event)
    },
  }

  let loadedSpec = null
  const window = {
    ...(onOpen === undefined ? {} : { open: onOpen }),
    __ModuleLoader__: {
      load(spec) {
        loadedSpec = spec
      },
    },
  }

  class CustomDate extends Date {
    static now() {
      return FIXED_NOW
    }
  }

  const intervals = new Set()
  const sandbox = {
    window,
    document,
    navigator: { language, ...(clipboard === undefined ? {} : { clipboard }) },
    Date: CustomDate,
    console,
    TypeError,
    Error,
    Promise,
    Object,
    Array,
    Number,
    String,
    Math,
    RegExp,
    setTimeout,
    clearTimeout,
    setInterval(fn) {
      const token = { fn }
      intervals.add(token)
      return token
    },
    clearInterval(token) {
      intervals.delete(token)
    },
  }

  const code = readFileSync(libClientPath, 'utf8')
  vm.runInNewContext(code, sandbox, { filename: libClientPath })
  assert.ok(loadedSpec, 'window.__ModuleLoader__.load should receive module spec')
  assert.equal(loadedSpec.id, 'dsh-llm-antigravity-acp')

  const plugin = loadedSpec.factory((pkg) => {
    if (pkg === 'react') return React
    if (pkg === '@deepseek-ai/dsh-client-ui-primitives') {
      return {
        Modal(props) {
          if (props.open !== true) return null
          const footer = props.footer ? (Array.isArray(props.footer) ? props.footer : [props.footer]) : []
          return React.createElement('div', { 'aria-label': props.title, role: 'dialog' }, props.children, ...footer)
        },
        Button(props) {
          return React.createElement('button', {
            type: 'button',
            disabled: props.disabled,
            onClick: props.onClick,
            title: props.title,
          }, props.children)
        },
        // The real primitive clones its anchor and portals a bubble; the
        // settings tests only need the label and maxWidth to travel with the anchor.
        Tooltip(props) {
          return React.createElement('span', {
            'data-tooltip': props.label,
            'data-tooltip-max-width': props.maxWidth,
          }, props.children)
        },
      }
    }
    throw new Error(`Unexpected require(${pkg})`)
  })

  const registered = new Map()
  let currentModel = { provider: 'antigravity', model: 'gemini-4-argon' }
  const storeSubscribers = new Set()
  const store = {
    getSnapshot: () => ({ current: currentModel }),
    subscribe: (cb) => {
      storeSubscribers.add(cb)
      return () => storeSubscribers.delete(cb)
    },
    setCurrent(next) {
      currentModel = next
      for (const cb of [...storeSubscribers]) cb()
    },
  }

  const defaultService = {
    status: async () => ({
      state: 'ready',
      version: '1.2.3',
      contextWindow: 1_048_576,
      configuredContextWindow: 0,
      defaultEffort: 'high',
      longDecodeContinuations: 3,
      unlock: { status: 'unlocked' },
    }),
    quota: async () => ({ status: 'ok', updatedAt: new Date(FIXED_NOW).toISOString(), groups: [] }),
    warmup: async () => ({ state: 'ready', version: '1.2.3', contextWindow: 1_048_576 }),
    configure: async (patch) => ({ state: 'ready', version: '1.2.3', contextWindow: 1_048_576, ...patch }),
    accounts: async () => [],
  }
  // Overrides merge over the defaults, so a test that only fakes one verb
  // still answers every other call the card makes.
  const service = { ...defaultService, ...(remoteService || {}) }

  const slots = {
    spec(name) {
      if (!parameterSlot && name === 'conversation.input.model.parameters') return undefined
      return { kind: 'list', scope: 'session' }
    },
    inject(name, registerFn) {
      if (!this.spec(name)) return () => {}
      return registerFn()
    },
    register(meta, Component) {
      registered.set(meta.name, { meta, Component })
      return () => registered.delete(meta.name)
    },
  }

  const ctx = {
    remote: { $mount: () => () => undefined, session: { selectModel: async () => undefined } },
    slots,
    modelDirectories: { directoryFor: () => ({ store }) },
    sessions: sessions || {
      binding: () => undefined,
      list: { getSnapshot: () => ({ byId: {} }) },
      create: async () => 'child-session-default',
      fork: async () => 'child-session-forked',
      retain: () => ({ ready: Promise.resolve({ session: { beginSubmission: () => ({ requestId: 'r1', abandon: () => {} }), prompt: async () => ({ ok: true }) } }), release: () => {} }),
    },
    uiWorkspace: uiWorkspace || { openSession: () => {} },
    effect(fn) {
      fn()
    },
    get(key) {
      if (!remoteReady()) return undefined
      if (remoteServices && Object.hasOwn(remoteServices, key)) return remoteServices[key]
      if (key === remoteServiceKey) return service
      return undefined
    },
    inject(_deps, cb) {
      cb(ctx)
    },
  }

  plugin.apply(ctx)
  return { registered, mount, document, store, intervals }
}

test('lib/client.js stays in sync with src/client.js and stays isolated in a multi-plugin combo script', () => {
  const modelSelectionPath = join(root, 'src', 'model-selection.js')
  const composed = existsSync(modelSelectionPath)
    ? `${readFileSync(modelSelectionPath, 'utf8')}\n${readFileSync(srcClientPath, 'utf8')}`
    : readFileSync(srcClientPath, 'utf8')
  const expected = `;(() => {\n${composed}\n})();\n`
  const bundle = readFileSync(libClientPath, 'utf8')
  assert.equal(bundle, expected)
  const loaded = []
  vm.runInNewContext(`${bundle}\n${bundle}`, { window: { __ModuleLoader__: { load(spec) { loaded.push(spec.id) } } } })
  assert.deepEqual(loaded, ['dsh-llm-antigravity-acp', 'dsh-llm-antigravity-acp'])
})

test('QuotaPill (zh-CN) prioritizes weekly bucket over preceding 5h bucket in collapsed pill and tooltip', async () => {
  let resolveQuota
  const quotaPromise = new Promise((resolve) => { resolveQuota = resolve })
  const { registered, mount } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      quota: () => quotaPromise,
    },
  })

  const slot = registered.get('conversation.input.right')
  assert.ok(slot, 'QuotaPill should register on conversation.input.right')
  const props = slot.meta.inject('session-1')
  const view = mount(slot.Component, props)
  await flush() // The Host has identified the provider, but quota is still pending.

  // Loading state before quota resolves
  const loadingBtn = findOne(view.tree, (n) => n.tag === 'button')
  assert.equal(textOf(loadingBtn), '周 …')
  assert.equal(loadingBtn.props.title, 'Antigravity 套餐额度')

  // Resolve with 5h (95%) intentionally placed BEFORE weekly (68%)
  resolveQuota({
    status: 'ok',
    updatedAt: new Date(FIXED_NOW).toISOString(),
    groups: [{
      name: 'Gemini Models',
      description: 'Gemini family',
      buckets: [
        { id: 'five_hour', name: '5-hour', window: '5h', remainingFraction: 0.95, resetTime: isoAfterHours(4) },
        { id: 'weekly', name: 'Weekly', window: 'weekly', remainingFraction: 0.68, resetTime: isoAfterHours(62) },
      ],
    }],
  })
  await flush()

  const btn = findOne(view.tree, (n) => n.tag === 'button')
  assert.equal(textOf(btn), '周 68%')
  assert.ok(!textOf(btn).includes('95%'), 'collapsed pill must not render 5h percentage')
  assert.equal(btn.props.title, 'Gemini 每周额度 68%（2天14小时后重置） · 5 小时 95%')

  // Check progress bar inside collapsed button reflects 68% and green token
  const barTrack = findOne(btn, (n) => n.tag === 'span' && n.props['aria-hidden'] === 'true')
  assert.ok(barTrack)
  const barFill = barTrack.children[0]
  assert.equal(barFill.props.style.width, '68%')
  assert.equal(barFill.props.style.background, 'var(--dsw-alias-state-success-primary)')

  view.unmount()
})

test('QuotaPill (en-US) matches weekly by id/name regex, renders Wk prefix, and orders weekly first in popover', async () => {
  const { registered, mount, document } = loadClientPlugin({
    language: 'en-US',
    remoteService: {
      quota: async () => ({
        status: 'ok',
        updatedAt: new Date(FIXED_NOW).toISOString(),
        groups: [{
          name: 'Gemini',
          description: '',
          buckets: [
            { id: 'short_window', name: '5h limit', window: '5h', remainingFraction: 0.95, resetTime: isoAfterHours(3) },
            { id: 'gemini_weekly_cap', name: 'Pro Limit', window: '', remainingFraction: 0.68, resetTime: isoAfterHours(62) },
          ],
        }],
      }),
    },
  })

  const slot = registered.get('conversation.input.right')
  const view = mount(slot.Component, slot.meta.inject('session-en'))
  await flush()

  const btn = findOne(view.tree, (n) => n.tag === 'button')
  assert.equal(textOf(btn), 'Wk 68%')
  assert.equal(btn.props.title, 'Gemini weekly quota 68% (resets in 2d 14h) · 5h 95%')
  assert.equal(btn.props['aria-expanded'], false)

  // Open popover dialog
  btn.props.onClick()
  await flush()

  const dialog = findOne(view.tree, (n) => n.props && n.props.role === 'dialog')
  assert.ok(dialog, 'clicking QuotaPill should open role="dialog" popover')
  assert.equal(dialog.props['data-menu-material'], 'translucent')
  assert.match(dialog.props.style.background, /var\(--dsw-specific-menu\)/)
  assert.equal(dialog.props.style.border, 0)

  // Verify bucket order: weekly primary card first, 5h secondary row second
  const bucketNodes = findAll(dialog, (n) => n.props && 'data-bucket-role' in n.props)
  assert.equal(bucketNodes.length, 2)
  assert.equal(bucketNodes[0].props['data-bucket-role'], 'primary')
  assert.equal(bucketNodes[0].props['data-bucket-window'], 'gemini_weekly_cap')
  assert.match(textOf(bucketNodes[0]), /Weekly quota/)
  assert.match(textOf(bucketNodes[0]), /68%/)
  assert.match(textOf(bucketNodes[0]), /Resets in 2d 14h/)

  assert.equal(bucketNodes[1].props['data-bucket-role'], 'secondary')
  assert.equal(bucketNodes[1].props['data-bucket-window'], '5h')
  assert.match(textOf(bucketNodes[1]), /5h/)
  assert.match(textOf(bucketNodes[1]), /95%/)

  // Escape closes popover
  document.dispatch('keydown', { key: 'Escape' })
  assert.equal(findOne(view.tree, (n) => n.props && n.props.role === 'dialog'), null)

  // Reopen and close via outside pointerdown
  findOne(view.tree, (n) => n.tag === 'button').props.onClick()
  await flush()
  assert.ok(findOne(view.tree, (n) => n.props && n.props.role === 'dialog'))
  document.dispatch('pointerdown', { target: {} })
  assert.equal(findOne(view.tree, (n) => n.props && n.props.role === 'dialog'), null)

  view.unmount()
})

test('QuotaPill bar color thresholds, error state, non-weekly fallback, and provider visibility', async () => {
  let snapshot = {
    status: 'ok',
    updatedAt: new Date(FIXED_NOW).toISOString(),
    groups: [{
      name: 'Gemini',
      description: '',
      buckets: [
        { id: 'five_hour', name: '5h', window: '5h', remainingFraction: 0.25, resetTime: isoAfterHours(2) },
        { id: 'weekly', name: 'Weekly', window: 'weekly', remainingFraction: 0.1, resetTime: isoAfterHours(12) },
      ],
    }],
  }

  const { registered, mount, store } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      quota: async () => snapshot,
    },
  })

  const slot = registered.get('conversation.input.right')
  const view = mount(slot.Component, slot.meta.inject('session-colors'))
  await flush()

  // Weekly 10% (< 0.15) -> red token; 5h 25% (< 0.35) -> amber token
  const pillBtn = findOne(view.tree, (n) => n.tag === 'button')
  assert.equal(textOf(pillBtn), '周 10%')
  pillBtn.props.onClick()
  await flush()

  const dialog = findOne(view.tree, (n) => n.props && n.props.role === 'dialog')
  const [primaryNode, secondaryNode] = findAll(dialog, (n) => n.props && 'data-bucket-role' in n.props)
  const primaryFill = findOne(primaryNode, (n) => n.tag === 'span' && n.props['aria-hidden'] === 'true').children[0]
  const secondaryFill = findOne(secondaryNode, (n) => n.tag === 'span' && n.props['aria-hidden'] === 'true').children[0]
  assert.equal(primaryFill.props.style.width, '10%')
  assert.equal(primaryFill.props.style.background, 'var(--dsw-alias-state-error-primary)')
  assert.equal(secondaryFill.props.style.width, '25%')
  assert.equal(secondaryFill.props.style.background, 'var(--dsw-alias-state-warn-primary)')

  // Fallback to buckets[0] when plan has no weekly bucket
  snapshot = {
    status: 'ok',
    updatedAt: new Date(FIXED_NOW).toISOString(),
    groups: [{
      name: 'Gemini',
      description: '',
      buckets: [{ id: 'daily', name: '每日', window: '24h', remainingFraction: 0.5, resetTime: isoAfterHours(8) }],
    }],
  }
  const refreshBtn = findAll(dialog, (n) => n.tag === 'button')[0]
  refreshBtn.props.onClick()
  await flush()
  assert.equal(textOf(findOne(view.tree, (n) => n.tag === 'button')), '每日 50%')

  // Error state with empty buckets renders 周 !
  snapshot = { status: 'error', updatedAt: new Date(FIXED_NOW).toISOString(), groups: [], error: 'agy unavailable' }
  const dialogAfterFallback = findOne(view.tree, (n) => n.props && n.props.role === 'dialog')
  findAll(dialogAfterFallback, (n) => n.tag === 'button')[0].props.onClick()
  await flush()
  assert.equal(textOf(findOne(view.tree, (n) => n.tag === 'button')), '周 !')

  // Switching away from antigravity hides QuotaPill completely
  store.setCurrent({ provider: 'deepseek', model: 'deepseek-chat' })
  assert.equal(view.tree, null)

  view.unmount()
})

test('Account quota drawer sorts weekly quota ahead of 5h window and collapses cleanly', async () => {
  const { registered, mount } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      status: async () => ({
        state: 'ready',
        version: '1.2.3',
        contextWindow: 1_048_576,
        configuredContextWindow: 0,
        defaultEffort: 'high',
        longDecodeContinuations: 3,
        unlock: { status: 'unlocked' },
        accounts: [
          { id: 'default', label: 'This Mac', system: true, enabled: true, state: 'ready', sessions: 0, email: 'user@example.com' },
        ],
      }),
      accounts: async () => [
        { id: 'default', label: 'This Mac', system: true, enabled: true, state: 'ready', sessions: 0, email: 'user@example.com' },
      ],
      quota: async () => ({
        status: 'ok',
        updatedAt: new Date(FIXED_NOW).toISOString(),
        groups: [{
          name: 'Gemini',
          description: '',
          buckets: [
            { id: 'five_hour', name: '5-hour', window: '5h', remainingFraction: 0.95, resetTime: isoAfterHours(4) },
            { id: 'weekly', name: 'Weekly', window: 'weekly', remainingFraction: 0.68, resetTime: isoAfterHours(62) },
          ],
        }],
      }),
      warmup: async () => ({ state: 'ready', version: '1.2.3', contextWindow: 1_048_576 }),
      configure: async (patch) => ({ state: 'ready', version: '1.2.3', contextWindow: 1_048_576, ...patch }),
    },
  })

  const settingsSlot = registered.get('settings.section')
  assert.ok(settingsSlot, 'SettingsCard should register on settings.section')
  const view = mount(settingsSlot.Component, settingsSlot.meta.inject())
  await flush()

  // Global top card has no quota buckets; quota lives per account and starts collapsed.
  assert.equal(findAll(view.tree, (n) => n.props && 'data-bucket-window' in n.props).length, 0)

  const quotaToggle = findOne(view.tree, (n) => n.tag === 'button' && textOf(n) === '额度')
  assert.ok(quotaToggle, 'signed-in account exposes an expandable 额度 button')
  quotaToggle.props.onClick()
  await flush()

  const bucketSpans = findAll(view.tree, (n) => n.props && 'data-bucket-window' in n.props)
  assert.deepEqual(bucketSpans.map((n) => n.props['data-bucket-window']), ['weekly', '5h'])
  assert.match(textOf(bucketSpans[0]), /每周.*68%/)
  assert.match(textOf(bucketSpans[1]), /5 小时.*95%/)

  // Clicking 额度 again collapses the drawer.
  findOne(view.tree, (n) => n.tag === 'button' && textOf(n) === '额度').props.onClick()
  await flush()
  assert.equal(findAll(view.tree, (n) => n.props && 'data-bucket-window' in n.props).length, 0)

  view.unmount()
})

test('Account quota drawer shows Claude quota beside Gemini and marks a paused 5h window', async () => {
  const quotaRequests = []
  const { registered, mount } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      status: async () => ({
        state: 'ready',
        version: '1.5.3',
        contextWindow: 900000,
        configuredContextWindow: 900000,
        defaultEffort: 'high',
        longDecodeContinuations: 8,
        unlock: { status: 'unlocked' },
        accounts: [
          { id: 'acc-1', label: '', system: false, enabled: true, state: 'idle', sessions: 0, email: 'later@example.com' },
        ],
      }),
      accounts: async () => [
        { id: 'acc-1', label: '', system: false, enabled: true, state: 'idle', sessions: 0, email: 'later@example.com' },
      ],
      quota: async (req) => {
        quotaRequests.push(req)
        return {
          status: 'ok',
          updatedAt: new Date(FIXED_NOW).toISOString(),
          groups: [
            {
              name: 'Gemini Models',
              description: '',
              buckets: [
                { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.95, resetTime: isoAfterHours(2) },
                { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.86, resetTime: isoAfterHours(140) },
              ],
            },
            {
              name: 'Claude and GPT models',
              description: '',
              buckets: [
                { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 1, resetTime: '' },
                { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0, resetTime: isoAfterHours(44), disabled: false },
              ],
            },
          ],
        }
      },
    },
  })
  const slot = registered.get('settings.section')
  const view = mount(slot.Component, slot.meta.inject())
  await flush()

  findOne(view.tree, (n) => n.tag === 'button' && textOf(n) === '额度').props.onClick()
  await flush()
  assert.equal(quotaRequests[0].accountId, 'acc-1')

  const rowFor = (label) => findOne(view.tree, (node) => {
    if (!node.props || node.props.className !== 'dsh-agy-row') return false
    const name = findOne(node, (child) => child.props && child.props.className === 'dsh-agy-label')
    return textOf(name) === label
  })
  const geminiRow = rowFor('Gemini 额度')
  const claudeRow = rowFor('Claude 额度')
  assert.ok(geminiRow, 'Gemini quota row is present inside the account drawer')
  assert.ok(claudeRow, 'Claude quota row is present inside the account drawer')

  const geminiWindows = findAll(geminiRow, (node) => node.props && 'data-bucket-window' in node.props)
  assert.deepEqual(geminiWindows.map((node) => node.props['data-bucket-window']), ['weekly', '5h'])
  assert.match(textOf(geminiWindows[0]), /每周.*86%/)
  assert.match(textOf(geminiWindows[1]), /5 小时.*95%/)

  const claudeWindows = findAll(claudeRow, (node) => node.props && 'data-bucket-window' in node.props)
  assert.deepEqual(claudeWindows.map((node) => node.props['data-bucket-window']), ['weekly', '5h'])
  assert.match(textOf(claudeWindows[0]), /每周.*0%/)
  assert.match(textOf(claudeWindows[0]), /1天20小时/)
  assert.equal(claudeWindows[1].props['data-bucket-disabled'], 'true')
  assert.match(textOf(claudeWindows[1]), /5 小时.*不适用/)
  assert.equal(textOf(claudeWindows[1]).includes('100%'), false)

  view.unmount()
})

test('QuotaPill follows the selected family: Claude and GPT use their own weekly bucket', async () => {
  const { registered, mount, store } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      quota: async () => ({
        status: 'ok',
        updatedAt: new Date(FIXED_NOW).toISOString(),
        groups: [
          {
            name: 'Gemini Models',
            description: '',
            buckets: [{ id: 'gemini_weekly', name: 'Weekly', window: 'weekly', remainingFraction: 0.62, resetTime: isoAfterHours(50) }],
          },
          {
            name: 'Claude and GPT models',
            description: '',
            buckets: [
              { id: 'claude_weekly', name: 'Weekly', window: 'weekly', remainingFraction: 0.46, resetTime: isoAfterHours(100) },
              { id: 'claude_5h', name: '5h', window: '5h', remainingFraction: 0.99, resetTime: isoAfterHours(2) },
            ],
          },
        ],
      }),
    },
  })
  store.setCurrent({ provider: 'antigravity', model: 'claude-opus-5-5' })
  const slot = registered.get('conversation.input.right')
  const view = mount(slot.Component, slot.meta.inject('session-claude'))
  await flush()
  const btn = findOne(view.tree, (n) => n.tag === 'button')
  assert.equal(textOf(btn), '周 46%')
  assert.equal(btn.props.title, 'Claude 与 GPT 每周额度 46%（4天4小时后重置） · 5 小时 99%')
  view.unmount()
})

function recordingService(windowValue = 0, decodeValue = 3, degradeValue = 'truncation', engineValue = 'native', cloakValue = true, quotaSourceValue = 'cli', quotaSwitchValue = 5) {
  const patches = []
  const service = {
    status: async () => ({
      state: 'ready',
      version: '1.5.1',
      contextWindow: 1_048_576,
      contextSource: 'unlocked',
      contextWindows: { 'gemini-4-argon': windowValue || 1_048_576 },
      configuredContextWindow: windowValue,
      defaultEffort: 'high',
      longDecodeContinuations: decodeValue,
      degradeAction: degradeValue,
      engineMode: engineValue,
      promptCloak: cloakValue,
      quotaSource: quotaSourceValue,
      quotaSwitchThreshold: quotaSwitchValue,
      unlock: { status: 'unlocked' },
    }),
    quota: async () => ({ status: 'ok', updatedAt: new Date(FIXED_NOW).toISOString(), groups: [] }),
    warmup: async () => ({ state: 'ready', version: '1.5.1', contextWindow: 1_048_576 }),
    configure: async (patch) => {
      patches.push(patch)
      if ('contextWindow' in patch) windowValue = patch.contextWindow
      if ('longDecodeContinuations' in patch) decodeValue = patch.longDecodeContinuations
      if ('degradeAction' in patch) degradeValue = patch.degradeAction
      if ('engineMode' in patch) engineValue = patch.engineMode
      if ('promptCloak' in patch) cloakValue = patch.promptCloak
      if ('quotaSource' in patch) quotaSourceValue = patch.quotaSource
      if ('quotaSwitchThreshold' in patch) quotaSwitchValue = patch.quotaSwitchThreshold
      return service.status()
    },
  }
  return { service, patches }
}

test('SettingsCard edits, cancels, resets and saves display aliases without losing offline models or failed drafts', async () => {
  let status = { state: 'ready', displayName: 'Antigravity', modelDisplayNames: { offline: 'Saved offline' }, availableModels: [{ id: 'gemini-4-argon', name: 'Gemini 4 Argon', enabled: true }], accounts: [] }
  let reject = false, resolveSave
  const patches = []
  const { registered, mount } = loadClientPlugin({ remoteService: {
    status: async () => status,
    configure: async (patch) => {
      patches.push(JSON.parse(JSON.stringify(patch)))
      if (reject) throw new Error('profile refused')
      if (resolveSave === null) await new Promise(resolve => { resolveSave = resolve })
      status = { ...status, ...patch }
      return status
    },
  } })
  const slot = registered.get('settings.section')
  const view = mount(slot.Component, slot.meta.inject())
  const button = (text) => findOne(view.tree, n => n.tag === 'button' && textOf(n) === text)
  const field = (label) => findOne(view.tree, n => n.tag === 'input' && n.props['aria-label'] === label)
  await flush()
  button('编辑别名').props.onClick(); await flush()
  field('分组别名').props.onChange({ target: { value: 'My Google' } })
  field('模型别名 gemini-4-argon').props.onChange({ target: { value: 'My Reasoner' } }); await flush()
  button('取消').props.onClick(); await flush()
  assert.equal(patches.length, 0)
  button('编辑别名').props.onClick(); await flush()
  assert.equal(field('分组别名').props.value, 'Antigravity')
  field('分组别名').props.onChange({ target: { value: 'My Google' } })
  field('模型别名 gemini-4-argon').props.onChange({ target: { value: 'My Reasoner' } }); await flush()
  reject = true; button('保存别名').props.onClick(); await flush()
  assert.match(textOf(view.tree), /profile refused/)
  assert.equal(field('模型别名 gemini-4-argon').props.value, 'My Reasoner')
  reject = false; resolveSave = null
  const save = button('保存别名'); save.props.onClick(); save.props.onClick(); await flush()
  assert.equal(patches.length, 2, 'one failed request plus one in-flight request, no double submit')
  assert.ok(findOne(view.tree, n => n.tag === 'fieldset' && n.props.disabled === true))
  resolveSave(); await flush()
  assert.equal(patches[1].modelDisplayNames.offline, 'Saved offline')
  assert.equal(patches[1].modelDisplayNames['gemini-4-argon'], 'My Reasoner')
  button('编辑别名').props.onClick(); await flush()
  button('重置别名').props.onClick(); await flush()
  assert.equal(field('分组别名').props.value, '')
  button('保存别名').props.onClick(); await flush()
  assert.deepEqual(patches[2], { displayName: '', modelDisplayNames: {} })
  view.unmount()
})

test('SettingsCard renders live settings as value rows that apply the chosen option', async () => {
  const { service, patches } = recordingService()
  const { registered, mount } = loadClientPlugin({ language: 'zh-CN', remoteService: service })
  const slot = registered.get('settings.section')
  const view = mount(slot.Component, slot.meta.inject())
  await flush()

  const rows = findAll(view.tree, (node) => node.props && node.props['aria-expanded'] !== undefined)
  assert.deepEqual(rows.map(textOf), [
    '工具执行方Antigravity',
    '上下文窗口自动 (1M)',
    '超长续写3 段',
    '降智处理128K截断重答',
    '额度查询官方 CLI',
    '额度切号≤ 5% 自动切号',
  ])
  assert.equal(rows.some((row) => textOf(row).startsWith('默认思考')), false)
  assert.equal(rows.some((row) => textOf(row).startsWith('提示词混淆')), false)
  assert.equal(rows.every((row) => row.props.disabled === false), true)
  const hint = (row) => findOne(row, (node) => node.props && node.props.className === 'dsh-agy-hint')
  assertEngineModeTooltip(rows[0], [
    /Antigravity 执行/,
    /DSH 执行/,
    /excludeDefaultComponents: true/,
    /read_file \/ edit_file \/ write_file \/ run_command/,
    /切换后从下一条消息起生效/,
  ])
  assert.ok(hint(rows[2]), 'the label carries the hint glyph')
  assertOptionTooltip(rows[2], [/自动继续生成的次数/, /写满上限直接停下/, /最多续写 3 次或 8 次/])
  assertOptionTooltip(rows[3], [/低配线路或截断上下文/, /128K截断重答/, /全量降智拦截重答/, /只在额度胶囊上标记/])
  assertOptionTooltip(rows[4], [/选择插件读取套餐剩余额度的方式/, /官方 CLI/, /额度仍然走本机 agy；套餐档位向官方核对一次后会一直显示/, /Cloud Code 直连/, /同时显示档位和模型权限/])
  assertOptionTooltip(rows[5], [/识别每周与 5 小时窗口额度/, /≤ 5% \/ 10% \/ 20%/, /仅耗尽时切号/])

  // The row opens the choice list inline; the current value carries the check.
  rows[1].props.onClick()
  await flush()
  const options = findAll(view.tree, (node) => node.tag === 'button' && node.props['aria-checked'] !== undefined)
  assert.deepEqual(options.map(textOf), ['自动 (1M)', '900K', '750K', '512K', '256K'])
  assert.equal(options[0].props['aria-checked'], true)

  options[3].props.onClick()
  await flush()
  assert.deepEqual(JSON.parse(JSON.stringify(patches)), [{ contextWindow: 512000 }])
  assert.match(textOf(findAll(view.tree, (node) => node.props && node.props['aria-expanded'] !== undefined)[1]), /上下文窗口512K/)

  // The list collapses after a choice and the next row applies its own patch.
  assert.equal(findAll(view.tree, (node) => node.props['aria-checked'] !== undefined).length, 0)
  findAll(view.tree, (node) => node.props && node.props['aria-expanded'] !== undefined)[2].props.onClick()
  await flush()
  findAll(view.tree, (node) => node.tag === 'button' && node.props['aria-checked'] !== undefined)[2].props.onClick()
  await flush()
  assert.deepEqual(JSON.parse(JSON.stringify(patches)), [{ contextWindow: 512000 }, { longDecodeContinuations: 8 }])
  view.unmount()
})

test('#21: native tool step preference is configurable only for a capable native host', async () => {
  for (const mode of ['native', 'bridge']) {
    const calls = []
    let status = { engineMode: mode, state: 'ready', mirrorNativeSteps: true, contextWindow: 512000, contextSource: 'official' }
    const { registered, mount } = loadClientPlugin({ remoteService: {
      status: async () => status,
      configure: async patch => { calls.push({ ...patch }); return status = { ...status, ...patch } },
    } })
    const slot = registered.get('settings.section')
    const view = mount(slot.Component, slot.meta.inject())
    await flush()
    const row = () => findAll(view.tree, n => n.tag === 'button' && textOf(n).startsWith('原生工具分步显示'))[0]
    if (mode === 'bridge') assert.equal(row(), undefined)
    else {
      assert.equal(textOf(row()), '原生工具分步显示开启')
      row().props.onClick(); await flush()
      findOne(view.tree, n => n.props['aria-checked'] === false && textOf(n) === '关闭').props.onClick()
      await flush()
      assert.deepEqual(calls, [{ mirrorNativeSteps: false }])
      assert.equal(textOf(row()), '原生工具分步显示关闭')
    }
    view.unmount()
  }
})

test('DSH 0.3 exposes Context in the shared model options list', async () => {
  const { service, patches } = recordingService()
  const { registered, mount } = loadClientPlugin({ remoteService: service, parameterSlot: false })
  assert.equal(registered.has('conversation.input.model.parameters'), false)
  const slot = registered.get('conversation.input.model.options')
  const view = mount(slot.Component, { ...slot.meta.inject('session-options'), locked: false })
  await flush()
  const rows = findAll(view.tree, node => node.tag === 'button' && node.props.role === 'menuitem')
  assert.deepEqual(rows.map(textOf), ['上下文自动 (1M)'])
  rows[0].props.onClick()
  await flush()
  const choices = findAll(view.tree, node => node.tag === 'button' && node.props.role === 'menuitemradio')
  choices.find(option => textOf(option) === '512K').props.onClick()
  await flush()
  assert.deepEqual(JSON.parse(JSON.stringify(patches)), [{ contextWindow: 512000 }])
  view.unmount()
})

test('#23: settings and composer distinguish the official window, model caps, and a failed check', async () => {
  let status = {
    state: 'ready', version: '1.5.32', configuredContextWindow: 0, contextWindow: 512000,
    contextSource: 'official', contextWindows: { 'gemini-4-carbon': 512000, 'gemini-helium': 256000 },
  }
  const { registered, mount, store } = loadClientPlugin({ remoteService: {
    status: async () => status,
    configure: async patch => {
      status = { ...status, configuredContextWindow: patch.contextWindow, contextWindow: 786432,
        contextWindows: { 'gemini-4-carbon': 786432, 'gemini-helium': 256000 } }
      return status
    },
  } })
  const select = model => store.setCurrent({ provider: 'antigravity', model })
  select('gemini-4-carbon')
  const card = registered.get('settings.section'), menu = registered.get('conversation.input.model.parameters')
  const settings = mount(card.Component, card.meta.inject())
  const view = mount(menu.Component, { ...menu.meta.inject('window'), locked: false })
  await flush()
  assert.match(textOf(settings.tree), /官方 ACP/)
  assert.match(textOf(settings.tree), /上下文窗口自动 \(512K\)/)
  assert.match(textOf(view.tree), /上下文自动 \(512K\)/)
  select('gemini-helium'); await flush()
  assert.match(textOf(view.tree), /自动 \(256K\).*账号限制/)
  findOne(view.tree, n => n.props.role === 'menuitem').props.onClick(); await flush()
  findOne(view.tree, n => n.props.role === 'menuitemradio' && textOf(n) === '900K（受限）').props.onClick(); await flush()
  assert.match(textOf(view.tree), /900K → 256K/)
  select('gemini-4-carbon'); await flush()
  assert.match(textOf(view.tree), /900K → 786K.*压缩策略/)
  status = { configuredContextWindow: 0, contextSource: 'unknown', contextWindow: 256000,
    contextWindows: { 'gemini-helium': 256000 }, unlock: { status: 'unknown', detail: 'sensitive local path' } }
  select('gemini-helium'); await flush()
  assert.match(textOf(view.tree), /自动 \(256K\).*刷新/)
  assert.doesNotMatch(textOf(view.tree), /1M|sensitive/)
  settings.unmount(); view.unmount()
})

test('composer parameter rows expose only Context for Antigravity', async () => {
  const { service, patches } = recordingService()
  const { registered, mount, store } = loadClientPlugin({ language: 'zh-CN', remoteService: service })
  const slot = registered.get('conversation.input.model.parameters')
  assert.ok(slot, 'the plugin registers the composer parameter slot')
  assert.equal(registered.has('conversation.input.model.options'), false, 'avoid duplicate Context rows')
  const owner = { locked: false, dismiss() {}, reportFailure() {} }
  const view = mount(slot.Component, { ...slot.meta.inject('session-params'), ...owner })
  await flush()

  const rows = findAll(view.tree, (node) => node.props && node.props.role === 'menuitem')
  assert.deepEqual(rows.map(textOf), ['上下文自动 (1M)'])
  assert.equal(rows.some((row) => textOf(row).includes('超长续写')), false)

  rows[0].props.onClick()
  await flush()
  const options = findAll(view.tree, (node) => node.props.role === 'menuitemradio')
  assert.deepEqual(options.map(textOf), ['自动 (1M)', '900K', '750K', '512K', '256K'])
  assert.equal(options[0].props['aria-checked'], true)
  options[1].props.onClick()
  await flush()
  assert.deepEqual(JSON.parse(JSON.stringify(patches)), [{ contextWindow: 900000 }])
  assert.match(textOf(findAll(view.tree, (node) => node.props.role === 'menuitem')[0]), /900K/)

  // Locked rows refuse changes.
  view.unmount()
  const locked = mount(slot.Component, { ...slot.meta.inject('session-params'), ...owner, locked: true })
  await flush()
  const lockedRows = findAll(locked.tree, (node) => node.props && node.props.role === 'menuitem')
  assert.equal(lockedRows.every((row) => row.props.disabled === true), true)
  lockedRows[0].props.onClick()
  await flush()
  assert.equal(patches.length, 1, 'a locked row applies nothing')
  locked.unmount()

  // Another provider renders nothing.
  store.setCurrent({ provider: 'deepseek', model: 'deepseek-chat' })
  const other = mount(slot.Component, { ...slot.meta.inject('session-params'), ...owner })
  await flush()
  assert.equal(other.tree, null)
  other.unmount()
})

test('ModelParameterRows toggles Context expansion and collapses when locked', async () => {
  const { service } = recordingService()
  const { registered, mount } = loadClientPlugin({ language: 'zh-CN', remoteService: service })
  const slot = registered.get('conversation.input.model.parameters')
  const owner = { locked: false, dismiss() {}, reportFailure() {} }
  const view = mount(slot.Component, { ...slot.meta.inject('session-toggle'), ...owner })
  await flush()

  const menuRows = () => findAll(view.tree, (node) => node.props && node.props.role === 'menuitem')
  const radios = () => findAll(view.tree, (node) => node.props && node.props.role === 'menuitemradio')

  assert.deepEqual(menuRows().map(textOf), ['上下文自动 (1M)'])
  menuRows()[0].props.onClick()
  await flush()
  assert.equal(radios().length, 5)
  assert.equal(menuRows()[0].props['aria-expanded'], true)

  menuRows()[0].props.onClick()
  await flush()
  assert.equal(radios().length, 0)
  assert.equal(menuRows()[0].props['aria-expanded'], false)

  menuRows()[0].props.onClick()
  await flush()
  assert.equal(radios().length, 5)
  view.rerender({ ...slot.meta.inject('session-toggle'), ...owner, locked: true })
  await flush()
  assert.equal(radios().length, 0)
  assert.equal(menuRows()[0].props['aria-expanded'], false)

  view.unmount()
})

test('ModelParameterRows collapses on outside pointerdown and on the first Escape', async () => {
  const { service } = recordingService()
  const { registered, mount, document } = loadClientPlugin({ language: 'zh-CN', remoteService: service })
  const slot = registered.get('conversation.input.model.parameters')
  const owner = { locked: false, dismiss() {}, reportFailure() {} }
  const view = mount(slot.Component, { ...slot.meta.inject('session-collapse'), ...owner })
  await flush()

  const menuRows = () => findAll(view.tree, (node) => node.props && node.props.role === 'menuitem')
  const radios = () => findAll(view.tree, (node) => node.props && node.props.role === 'menuitemradio')

  // A pointerdown outside the list closes the expanded panel.
  menuRows()[0].props.onClick()
  await flush()
  assert.equal(radios().length, 5)
  document.dispatch('pointerdown', { target: {} })
  assert.equal(radios().length, 0)
  assert.equal(menuRows()[0].props['aria-expanded'], false)

  // The first Escape collapses the sub-list AND stops propagation so the
  // enclosing model menu stays open (it closes only on a second Escape).
  menuRows()[0].props.onClick()
  await flush()
  assert.equal(radios().length, 5)
  let prevented = 0
  let stopped = 0
  view.tree.props.onKeyDown({
    key: 'Escape',
    preventDefault() { prevented += 1 },
    stopPropagation() { stopped += 1 },
  })
  assert.equal(prevented, 1, 'first Escape calls preventDefault')
  assert.equal(stopped, 1, 'first Escape calls stopPropagation')
  assert.equal(radios().length, 0)
  assert.equal(menuRows()[0].props['aria-expanded'], false)

  // With no sub-list open, a second Escape no longer stops propagation: the
  // event is free to reach the model menu and close it.
  prevented = 0
  stopped = 0
  view.tree.props.onKeyDown({
    key: 'Escape',
    preventDefault() { prevented += 1 },
    stopPropagation() { stopped += 1 },
  })
  assert.equal(prevented, 0)
  assert.equal(stopped, 0)

  // Document-capture Escape also collapses the open sub-list even when focus
  // stayed on the outer ModelSelect trigger button.
  menuRows()[0].props.onClick()
  await flush()
  assert.equal(radios().length, 5)
  document.dispatch('keydown', {
    key: 'Escape',
    preventDefault() { prevented += 1 },
    stopPropagation() { stopped += 1 },
  })
  assert.equal(prevented, 1, 'document Escape calls preventDefault while expanded')
  assert.equal(stopped, 1, 'document Escape calls stopPropagation while expanded')
  assert.equal(radios().length, 0)
  assert.equal(menuRows()[0].props['aria-expanded'], false)

  view.unmount()
})

test('SettingsCard keeps its choice rows mutually exclusive', async () => {
  const { service } = recordingService(0, 3, 'truncation', 'bridge')
  const { registered, mount } = loadClientPlugin({ language: 'zh-CN', remoteService: service })
  const slot = registered.get('settings.section')
  const view = mount(slot.Component, slot.meta.inject())
  await flush()

  const expandedRows = () => findAll(view.tree, (node) => node.props && node.props['aria-expanded'] !== undefined)
  const choices = () => findAll(view.tree, (node) => node.tag === 'button' && node.props['aria-checked'] !== undefined)

  assert.equal(expandedRows().length, 7)
  assertOptionTooltip(expandedRows()[1], [/隐藏提示词里的 DSH 文本特征/, /改写特征句并打散英文长词/, /提示词原样发送，最省 Token/, /切换后从下一条消息起生效/])

  // Open "工具执行方" -> its 2 tool runners are shown with Antigravity first.
  expandedRows()[0].props.onClick()
  await flush()
  assert.equal(choices().length, 2)
  assert.equal(expandedRows()[0].props['aria-expanded'], true)
  assert.deepEqual(choices().map(textOf), ['Antigravity', 'DSH'])

  // Click "提示词混淆" -> the tool runner panel folds away, only the 2 cloak choices show.
  expandedRows()[1].props.onClick()
  await flush()
  assert.equal(expandedRows()[0].props['aria-expanded'], false)
  assert.equal(expandedRows()[1].props['aria-expanded'], true)
  assert.deepEqual(choices().map(textOf), ['开启', '关闭'])

  // Click "上下文窗口" -> the cloak panel folds away, all 5 window choices show.
  expandedRows()[2].props.onClick()
  await flush()
  assert.equal(expandedRows()[1].props['aria-expanded'], false)
  assert.equal(expandedRows()[2].props['aria-expanded'], true)
  assert.equal(choices().length, 5)

  // Click "超长续写" -> the window panel folds away, only the 3 decodes show.
  expandedRows()[3].props.onClick()
  await flush()
  assert.equal(expandedRows()[2].props['aria-expanded'], false)
  assert.equal(expandedRows()[3].props['aria-expanded'], true)
  assert.equal(choices().length, 3)
  assert.deepEqual(choices().map(textOf), ['关闭', '3 段', '8 段'])

  // Click "降智处理" -> the decode panel folds away, only the 3 levels show.
  expandedRows()[4].props.onClick()
  await flush()
  assert.equal(expandedRows()[3].props['aria-expanded'], false)
  assert.equal(expandedRows()[4].props['aria-expanded'], true)
  assert.deepEqual(choices().map(textOf), ['128K截断重答', '全量降智拦截重答', '仅监测提示'])

  // Click "额度查询" -> the degrade panel folds away, only the 2 quota source choices show.
  expandedRows()[5].props.onClick()
  await flush()
  assert.equal(expandedRows()[4].props['aria-expanded'], false)
  assert.equal(expandedRows()[5].props['aria-expanded'], true)
  assert.deepEqual(choices().map(textOf), ['官方 CLI', 'Cloud Code 直连'])

  // Click "额度切号" -> the quota source panel folds away, all 4 rotation threshold choices show.
  expandedRows()[6].props.onClick()
  await flush()
  assert.equal(expandedRows()[5].props['aria-expanded'], false)
  assert.equal(expandedRows()[6].props['aria-expanded'], true)
  assert.deepEqual(choices().map(textOf), ['≤ 5% 自动切号', '≤ 10% 自动切号', '≤ 20% 自动切号', '仅耗尽时切号'])

  view.unmount()
})

test('SettingsCard switches the degraded-route level, engine mode, prompt cloaking, and quota source live through configure', async () => {
  const { service, patches } = recordingService()
  const { registered, mount } = loadClientPlugin({ language: 'en-US', remoteService: service })
  const slot = registered.get('settings.section')
  const view = mount(slot.Component, slot.meta.inject())
  await flush()

  const choiceRows = () => findAll(view.tree, (node) => node.props && node.props['aria-expanded'] !== undefined)
  const engineRow = () => choiceRows()[0]
  const cloakRow = () => choiceRows()[1]
  const degradeRow = () => choiceRows().at(-3)
  const quotaSourceRow = () => choiceRows().at(-2)
  const quotaSwitchRow = () => choiceRows().at(-1)
  assert.equal(choiceRows().length, 6, 'Prompt cloaking row is hidden in default native mode')
  assert.equal(choiceRows().some((node) => textOf(node).startsWith('Default effort')), false)
  assert.equal(choiceRows().some((node) => textOf(node).startsWith('Prompt cloaking')), false)
  assert.equal(textOf(degradeRow()), 'Degraded routeRe-answer on 128K truncation')
  assert.equal(textOf(engineRow()), 'Tools run byAntigravity')
  assertEngineModeTooltip(engineRow(), [
    /Run by Antigravity/,
    /Run by DSH/,
    /excludeDefaultComponents: true/,
    /read_file \/ edit_file \/ write_file \/ run_command/,
    /Takes effect from the next message/,
  ])
  assertOptionTooltip(choiceRows()[2], [/auto-continues when cut off/, /Stops immediately at the output limit/, /up to 3 or 8 times/])
  assertOptionTooltip(degradeRow(), [/suspected downgraded routes/, /128K truncation/, /Any flag/, /Observe only/])
  assertOptionTooltip(quotaSourceRow(), [/reads remaining plan quota/, /Quota stays on local agy/, /including model entitlements/])
  assertOptionTooltip(quotaSwitchRow(), [/Monitors both weekly and 5-hour quota windows/, /≤ 5% \/ 10% \/ 20%/, /Exhausted only/])
  assert.equal(textOf(quotaSourceRow()), 'Quota sourceOfficial CLI')
  assert.equal(textOf(quotaSwitchRow()), 'Quota rotation≤ 5% auto-switch')

  degradeRow().props.onClick()
  await flush()
  const options = findAll(view.tree, (node) => node.tag === 'button' && node.props['aria-checked'] !== undefined)
  assert.deepEqual(options.map(textOf), ['Re-answer on 128K truncation', 'Re-answer on any flag', 'Observe only'])
  assert.equal(options[0].props['aria-checked'], true)
  options[2].props.onClick()
  await flush()
  assert.deepEqual(JSON.parse(JSON.stringify(patches)), [{ degradeAction: 'observe' }])
  assert.equal(textOf(degradeRow()), 'Degraded routeObserve only')

  quotaSourceRow().props.onClick()
  await flush()
  const quotaSourceChoices = findAll(view.tree, (node) => node.tag === 'button' && node.props['aria-checked'] !== undefined)
  assert.deepEqual(quotaSourceChoices.map(textOf), ['Official CLI', 'Cloud Code API'])
  assert.equal(quotaSourceChoices[0].props['aria-checked'], true)
  quotaSourceChoices[1].props.onClick()
  await flush()
  assert.deepEqual(JSON.parse(JSON.stringify(patches)), [{ degradeAction: 'observe' }, { quotaSource: 'cloudcode' }])
  assert.equal(textOf(quotaSourceRow()), 'Quota sourceCloud Code API')

  quotaSwitchRow().props.onClick()
  await flush()
  const quotaSwitchChoices = findAll(view.tree, (node) => node.tag === 'button' && node.props['aria-checked'] !== undefined)
  assert.deepEqual(quotaSwitchChoices.map(textOf), ['≤ 5% auto-switch', '≤ 10% auto-switch', '≤ 20% auto-switch', 'Exhausted only'])
  assert.equal(quotaSwitchChoices[0].props['aria-checked'], true)
  quotaSwitchChoices[2].props.onClick()
  await flush()
  assert.deepEqual(JSON.parse(JSON.stringify(patches)), [{ degradeAction: 'observe' }, { quotaSource: 'cloudcode' }, { quotaSwitchThreshold: 20 }])
  assert.equal(textOf(quotaSwitchRow()), 'Quota rotation≤ 20% auto-switch')

  // Switching to DSH (bridge) reveals the Prompt cloaking row.
  engineRow().props.onClick()
  await flush()
  const engineChoices = findAll(view.tree, (node) => node.tag === 'button' && node.props['aria-checked'] !== undefined)
  assert.deepEqual(engineChoices.map(textOf), ['Antigravity', 'DSH'])
  assert.equal(engineChoices[0].props['aria-checked'], true)
  engineChoices[1].props.onClick()
  await flush()
  assert.deepEqual(JSON.parse(JSON.stringify(patches)), [{ degradeAction: 'observe' }, { quotaSource: 'cloudcode' }, { quotaSwitchThreshold: 20 }, { engineMode: 'bridge' }])
  assert.equal(textOf(engineRow()), 'Tools run byDSH')
  assert.equal(choiceRows().length, 7)
  assert.equal(textOf(cloakRow()), 'Prompt cloakingOn')
  assertOptionTooltip(cloakRow(), [/Hides DSH wording in prompts/, /splits long English words/, /verbatim with no extra token cost/])

  cloakRow().props.onClick()
  await flush()
  const cloakChoices = findAll(view.tree, (node) => node.tag === 'button' && node.props['aria-checked'] !== undefined)
  assert.deepEqual(cloakChoices.map(textOf), ['On', 'Off'])
  assert.equal(cloakChoices[0].props['aria-checked'], true)
  cloakChoices[1].props.onClick()
  await flush()
  assert.deepEqual(JSON.parse(JSON.stringify(patches)), [{ degradeAction: 'observe' }, { quotaSource: 'cloudcode' }, { quotaSwitchThreshold: 20 }, { engineMode: 'bridge' }, { promptCloak: false }])
  assert.equal(textOf(cloakRow()), 'Prompt cloakingOff')

  // Switching back to Antigravity (native) hides the Prompt cloaking row again.
  engineRow().props.onClick()
  await flush()
  findAll(view.tree, (node) => node.tag === 'button' && node.props['aria-checked'] !== undefined)[0].props.onClick()
  await flush()
  assert.equal(choiceRows().length, 6)
  assert.equal(choiceRows().some((node) => textOf(node).startsWith('Prompt cloaking')), false)

  // Switching back to DSH (bridge) restores the Prompt cloaking row with its remembered Off state.
  engineRow().props.onClick()
  await flush()
  findAll(view.tree, (node) => node.tag === 'button' && node.props['aria-checked'] !== undefined)[1].props.onClick()
  await flush()
  assert.equal(choiceRows().length, 7)
  assert.equal(textOf(cloakRow()), 'Prompt cloakingOff')
  view.unmount()
})

test('SettingsCard paints status with interactive choice rows while quota is still pending', async () => {
  let resolveQuota
  const pendingQuota = new Promise((resolve) => { resolveQuota = resolve })
  const { registered, mount } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      status: async () => ({
        state: 'ready',
        version: '1.2.3',
        contextWindow: 1_048_576,
        configuredContextWindow: 0,
        defaultEffort: 'high',
        longDecodeContinuations: 3,
        unlock: { status: 'unlocked' },
      }),
      // A slow / unresolved quota read must NOT hold the status rows hostage.
      quota: () => pendingQuota,
    },
  })

  const settingsSlot = registered.get('settings.section')
  assert.ok(settingsSlot, 'SettingsCard should register on settings.section')
  const view = mount(settingsSlot.Component, settingsSlot.meta.inject())
  await flush()

  // The status half is already on screen ...
  assert.match(textOf(view.tree), /已连接/)
  const rows = findAll(view.tree, (node) => node.props && node.props['aria-expanded'] !== undefined)
  assert.equal(rows.length, 6, 'all six default native choice rows render before quota resolves')
  assert.deepEqual(rows.map(textOf), [
    '工具执行方Antigravity',
    '上下文窗口自动 (1M)',
    '超长续写3 段',
    '降智处理128K截断重答',
    '额度查询官方 CLI',
    '额度切号≤ 5% 自动切号',
  ])
  assert.equal(rows.every((row) => row.props.disabled === false), true,
    'a slow quota read must never disable or fade out the choice rows')
  // ... while the quota chips correctly have not appeared yet.
  assert.equal(findAll(view.tree, (n) => n.props && 'data-bucket-window' in n.props).length, 0)

  resolveQuota({ status: 'ok', updatedAt: new Date(FIXED_NOW).toISOString(), groups: [] })
  await flush()
  view.unmount()
})

test('AccountsPanel renders account cards, forwards SmallButton style, and supports add + sign-in ticket', async () => {
  const accounts = [
    { id: 'system', system: true, label: '', email: 'me@example.com', state: 'ready', sessions: 2, enabled: true, cooldowns: [] },
    { id: 'acc-1', system: false, label: 'Work', email: '', state: 'idle', sessions: 0, enabled: true, cooldowns: [] },
  ]
  let configured = null
  const { registered, mount } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      status: async () => ({
        state: 'ready', version: '1.2.3', contextWindow: 1_048_576,
        configuredContextWindow: 0, defaultEffort: 'high', longDecodeContinuations: 3,
        unlock: { status: 'unlocked' }, accounts,
      }),
      quota: async () => ({ status: 'ok', updatedAt: new Date(FIXED_NOW).toISOString(), groups: [] }),
      configure: async (patch) => {
        configured = patch
        return {
          state: 'ready', version: '1.2.3', contextWindow: 1_048_576,
          configuredContextWindow: 0, defaultEffort: 'high', longDecodeContinuations: 3,
          unlock: { status: 'unlocked' }, accounts: patch.accounts || accounts,
        }
      },
      login: async () => ({ url: 'https://example.com/auth', command: 'agy login --code ABC' }),
    },
  })

  const settingsSlot = registered.get('settings.section')
  const view = mount(settingsSlot.Component, settingsSlot.meta.inject())
  await flush()

  // One card per configured account, with the local-machine and 默认 badges.
  const cards = findAll(view.tree, (n) => n.props && 'data-agy-account' in n.props)
  assert.deepEqual(cards.map((n) => n.props['data-agy-account']), ['system', 'acc-1'])
  assert.equal(cards[0].props.className, 'dsh-agy-account-card')
  assert.match(textOf(cards[0]), /本机/)
  assert.match(textOf(cards[0]), /默认/, 'the system account keeps its 默认 badge')
  assert.doesNotMatch(textOf(cards[0]), /已连接|待命|启动中|异常/, 'no per-account state pill on the system card')
  assert.doesNotMatch(textOf(cards[1]), /已连接|待命|启动中|异常/, 'no per-account state pill on the secondary card')
  assert.match(textOf(view.tree), /已连接/, 'the top-level global status badge is retained')
  assert.match(textOf(cards[0]), /编辑/)
  assert.match(textOf(cards[1]), /Work/)
  assert.match(textOf(cards[1]), /登录/)
  assert.match(textOf(view.tree), /共 2 个/, 'a count pill should label the accounts section')

  // A signed-in account edits its own proxy, context, and models. Sign-in stays
  // on accounts that have no credential yet.
  findOne(cards[0], (n) => n.tag === 'button' && textOf(n) === '编辑').props.onClick()
  await flush()
  assert.ok(findOne(view.tree, (n) => n.tag === 'input' && n.props['aria-label'] === '代理'))
  assert.ok(findOne(view.tree, (n) => n.tag === 'button' && textOf(n) === '保存'))
  assert.ok(findOne(view.tree, (n) => n.tag === 'button' && textOf(n) === '重新登录'))

  // The machine row is always enabled and cannot be disabled, but it can be
  // removed from the list (after a confirmation), so it carries no 停用 switch.
  assert.equal(findOne(cards[0], (n) => n.tag === 'button' && textOf(n) === '停用'), null,
    'the machine row is always enabled')
  const systemRemove = findOne(cards[0], (n) => n.tag === 'button' && textOf(n) === '移除')
  assert.ok(systemRemove, 'the machine row offers removal')
  assert.ok(String(systemRemove.props.className).includes('dsh-agy-btn-danger'))

  // SmallButton must forward props.style: previously padding and the danger red
  // were silently dropped, leaving an unstyled remove button.
  const dangerBtn = findOne(cards[1], (n) => n.tag === 'button'
    && typeof n.props.className === 'string' && n.props.className.includes('dsh-agy-btn-danger'))
  assert.ok(dangerBtn, 'a declared account keeps its delete button')
  assert.equal(textOf(dangerBtn), '删除')
  assert.equal(dangerBtn.props.style.padding, '4px 10px', 'SmallButton must forward props.style')
  assert.equal(dangerBtn.props.style.color, 'var(--dsw-alias-state-error-primary)')

  // The add row is pixel-level equal height (34px) for input and button.
  const remarkInput = findOne(view.tree, (n) => n.tag === 'input' && n.props.placeholder === '备注名称（可选）')
  assert.ok(remarkInput)
  assert.equal(remarkInput.props.style.height, 34)
  const addBtn = findOne(view.tree, (n) => n.tag === 'button' && textOf(n) === '添加账号')
  assert.ok(addBtn)
  assert.equal(addBtn.props.style.height, 34)
  assert.ok(String(addBtn.props.className).includes('dsh-agy-btn-primary'))

  // Adding an account rebuilds the whole list through configure(), and the
  // machine row travels with it instead of being dropped from the save.
  remarkInput.props.onChange({ target: { value: 'New account' } })
  findOne(view.tree, (n) => n.tag === 'button' && textOf(n) === '添加账号').props.onClick()
  await flush()
  assert.ok(configured, 'configure should be called when an account is added')
  assert.equal(configured.accounts.length, 3, 'the machine row stays in the submitted list')
  assert.equal(configured.accounts[0].id, 'system')
  assert.equal(configured.accounts[0].system, true, 'the machine row keeps its system marker')
  assert.equal(configured.accounts[0].displayName, '', 'the machine default label is never stored as a remark')
  assert.equal(configured.accounts[1].id, 'acc-1')
  assert.equal(configured.accounts[2].displayName, 'New account')

  // Clicking 登录 reveals the inline authorization panel.
  const loginBtn = findOne(view.tree, (n) => n.tag === 'button' && textOf(n) === '登录')
  assert.ok(loginBtn)
  loginBtn.props.onClick()
  await flush()
  const authLink = findOne(view.tree, (n) => n.tag === 'a')
  assert.ok(authLink, 'sign-in should reveal the authorization link panel')
  assert.equal(authLink.props.href, 'https://example.com/auth')
  assert.ok(findOne(view.tree, (n) => n.tag === 'input' && n.props['aria-label'] === '授权码'),
    'the authorization code field should be present')
  const submitBtn = findOne(view.tree, (n) => n.tag === 'button' && textOf(n) === '提交')
  assert.ok(submitBtn)
  assert.ok(String(submitBtn.props.className).includes('dsh-agy-btn-primary'))
  assert.equal(submitBtn.props.style.height, 34)

  view.unmount()
})

test('the sign-in ticket copies its link from its own row and omits the terminal command box', async () => {
  const writes = []
  const url = 'https://accounts.google.com/o/oauth2/auth?client_id=abc&code_challenge=xyz'
  const command = 'HOME=/tmp/acc-qih25eai /usr/local/bin/agy acp --login'
  const { registered, mount } = loadClientPlugin({
    language: 'zh-CN',
    clipboard: { writeText: async (text) => { writes.push(String(text)) } },
    remoteService: {
      status: async () => accountsStatus([
        accountRow('acc-1', { state: 'idle', email: undefined }),
      ]),
      quota: async () => ({ status: 'ok', updatedAt: new Date(FIXED_NOW).toISOString(), groups: [] }),
      login: async () => ({ url, command }),
    },
  })

  const slot = registered.get('settings.section')
  const view = mount(slot.Component, slot.meta.inject())
  await flush()
  findOne(view.tree, (n) => n.tag === 'button' && textOf(n) === '登录').props.onClick()
  await flush()

  // The sign-in link keeps its own copyable flex row; the terminal command box is omitted.
  const rows = findAll(view.tree, (n) => n.props && 'data-agy-ticket' in n.props)
  assert.deepEqual(rows.map((n) => n.props['data-agy-ticket']), ['link'])
  assert.equal(rows.every((n) => n.props.className === 'dsh-agy-ticket-row'), true)
  const copyButtons = findAll(view.tree, (n) => n.tag === 'button' && n.props['data-agy-copy'] !== undefined)
  assert.deepEqual(copyButtons.map((n) => n.props['data-agy-copy']), ['link'])
  assert.deepEqual(copyButtons.map((n) => n.props['aria-label']), ['复制授权链接'])
  assert.ok(findOne(rows[0], (n) => n.tag === 'button' && n.props['data-agy-copy'] === 'link'),
    'the link row owns the link copy action')
  assert.equal(findOne(view.tree, (n) => n.props && n.props.className === 'dsh-agy-ticket-command'), null,
    'the terminal command box is not rendered')

  // Copying reports success on the button itself and never disturbs the surrounding card.
  findOne(rows[0], (n) => n.tag === 'button' && n.props['data-agy-copy'] === 'link').props.onClick()
  await flush()
  assert.deepEqual(writes, [url])
  const copied = findOne(view.tree, (n) => n.tag === 'button' && n.props['data-agy-copy'] === 'link')
  assert.equal(copied.props['data-copied'], 'true')
  assert.equal(copied.props['aria-label'], '已复制')
  assert.equal(copied.props.title, '已复制')
  assert.ok(findOne(copied, (n) => n.props && n.props.className === 'dsh-agy-check'),
    'the copied state swaps in the check glyph')
  assert.ok(findOne(view.tree, (n) => n.tag === 'input' && n.props['aria-label'] === '授权码'),
    'the paste field survives the added controls')

  view.unmount()
})

test('AccountsPanel defaults an unnamed signed-in account title to its email instead of 未命名', async () => {
  const { registered, mount } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      status: async () => ({
        state: 'ready',
        version: '1.5.3',
        contextWindow: 1_048_576,
        configuredContextWindow: 0,
        defaultEffort: 'high',
        longDecodeContinuations: 3,
        models: [],
        availableModels: [],
        visibleModels: [],
        accounts: [
          { id: 'acc-1', label: '', system: false, enabled: true, state: 'idle', sessions: 0, email: 'member@example.com', visibleModels: [] },
          { id: 'acc-2', label: '', system: false, enabled: true, state: 'idle', sessions: 0, email: undefined, visibleModels: [] },
        ],
      }),
      accounts: async () => [
        { id: 'acc-1', label: '', system: false, enabled: true, state: 'idle', sessions: 0, email: 'member@example.com', visibleModels: [] },
        { id: 'acc-2', label: '', system: false, enabled: true, state: 'idle', sessions: 0, email: undefined, visibleModels: [] },
      ],
    },
  })
  const slot = registered.get('settings.section')
  const view = mount(slot.Component, slot.meta.inject())
  await flush()
  const cards = findAll(view.tree, (n) => n.props && 'data-agy-account' in n.props)
  const titleOf = (card) => textOf(findOne(card, (n) => n.props && n.props.className === 'dsh-agy-account-title'))
  assert.equal(titleOf(cards[0]), 'member@example.com', 'an unnamed signed-in account defaults its title to email')
  assert.doesNotMatch(textOf(cards[0]), /未命名/)
  assert.doesNotMatch(textOf(cards[0]), /未登录/)
  assert.equal(titleOf(cards[1]), '未命名', 'an unnamed signed-out account still shows 未命名')
  view.unmount()
})

// ── The account list is the whole truth: the machine row travels with it ─────

/** One reported account row, machine or declared. */
const accountRow = (id, extra = {}) => ({
  id,
  label: '',
  system: false,
  enabled: true,
  state: 'idle',
  sessions: 0,
  email: undefined,
  home: '',
  env: {},
  contextWindow: 0,
  visibleModels: [],
  priority: 1,
  weight: 1,
  ...extra,
})

/** This Mac's own row, as the Host reports it while it is in the list. */
const machineRow = (extra = {}) => accountRow('default', {
  label: 'This Mac',
  system: true,
  state: 'ready',
  email: 'me@example.com',
  ...extra,
})

const accountsStatus = (accounts) => ({
  state: 'ready',
  version: '1.2.3',
  contextWindow: 1_048_576,
  configuredContextWindow: 0,
  defaultEffort: 'high',
  longDecodeContinuations: 3,
  unlock: { status: 'unlocked' },
  accounts,
})

/** Mount the Settings card over a fixed account list and record every configure(). */
const mountAccounts = async (accounts) => {
  const patches = []
  const { registered, mount } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      status: async () => accountsStatus(accounts),
      accounts: async () => accounts,
      quota: async () => ({ status: 'ok', updatedAt: new Date(FIXED_NOW).toISOString(), groups: [] }),
      configure: async (patch) => {
        patches.push(patch)
        return accountsStatus(patch.accounts || accounts)
      },
    },
  })
  const slot = registered.get('settings.section')
  const view = mount(slot.Component, slot.meta.inject())
  await flush()
  return { view, patches }
}

const accountCards = (view) => findAll(view.tree, (n) => n.props && 'data-agy-account' in n.props)

test('removing a declared account submits the list with the machine row still in it', async () => {
  const { view, patches } = await mountAccounts([
    machineRow(),
    accountRow('acc-1', { label: 'Work', email: 'work@example.com' }),
  ])
  const cards = accountCards(view)
  assert.equal(cards.length, 2)
  findOne(cards[1], (n) => n.tag === 'button' && textOf(n) === '删除').props.onClick()
  await flush()

  assert.equal(patches.length, 1)
  assert.equal(patches[0].accounts.length, 1, 'only the declared account leaves the list')
  assert.equal(patches[0].accounts[0].id, 'default')
  assert.equal(patches[0].accounts[0].system, true)
  assert.equal(patches[0].accounts[0].displayName, '', 'the machine label is not frozen into a remark')
  view.unmount()
})

test('Windows This PC system row localizes to 本机 in zh-CN and never freezes This PC into displayName', async () => {
  const { view, patches } = await mountAccounts([
    accountRow('default', { label: 'This PC', system: true, state: 'ready', email: 'win@example.com' }),
    accountRow('acc-1', { label: 'Work', email: 'work@example.com' }),
  ])
  const cards = accountCards(view)
  const titleOf = (card) => textOf(findOne(card, (n) => n.props && n.props.className === 'dsh-agy-account-title'))
  assert.equal(titleOf(cards[0]), '本机')
  findOne(cards[1], (n) => n.tag === 'button' && textOf(n) === '删除').props.onClick()
  await flush()
  assert.equal(patches.length, 1)
  assert.equal(patches[0].accounts[0].displayName, '', 'This PC must not be saved as a user remark')
  view.unmount()
})

test('editing the machine account submits the whole list through accounts', async () => {
  const { view, patches } = await mountAccounts([
    machineRow(),
    accountRow('acc-1', { label: 'Work', email: 'work@example.com' }),
  ])
  findOne(accountCards(view)[0], (n) => n.tag === 'button' && textOf(n) === '编辑').props.onClick()
  await flush()

  const modal = findOne(view.tree, (n) => n.props && n.props['data-agy-editor-modal'] === 'default')
  assert.ok(modal, 'the machine row opens the same editor')
  const remark = findOne(modal, (n) => n.tag === 'input' && n.props['aria-label'] === '账号备注')
  assert.ok(remark, 'the machine row remark is editable')
  assert.ok(findOne(modal, (n) => n.tag === 'input' && n.props['aria-label'] === '代理'), 'its proxy stays editable')
  remark.props.onChange({ target: { value: '公司本机' } })
  findOne(view.tree, (n) => n.tag === 'button' && textOf(n) === '保存').props.onClick()
  await flush()

  assert.equal(patches.length, 1)
  assert.equal(Object.hasOwn(patches[0], 'systemProfile'), false, 'the retired field is never sent')
  assert.equal(patches[0].accounts.length, 2, 'the declared account is carried along untouched')
  assert.equal(patches[0].accounts[0].id, 'default')
  assert.equal(patches[0].accounts[0].system, true)
  assert.equal(patches[0].accounts[0].displayName, '公司本机', 'the machine row remark is stored')
  assert.equal(patches[0].accounts[1].id, 'acc-1')
  assert.equal(patches[0].accounts[1].displayName, 'Work')
  view.unmount()
})

test('removing the machine account asks for a second click before it is submitted', async () => {
  const { view, patches } = await mountAccounts([
    machineRow(),
    accountRow('acc-1', { label: 'Work', email: 'work@example.com' }),
  ])
  const machineCard = () => accountCards(view)[0]

  findOne(machineCard(), (n) => n.tag === 'button' && textOf(n) === '移除').props.onClick()
  await flush()
  assert.equal(patches.length, 0, 'the first click only asks')
  assert.ok(findOne(machineCard(), (n) => n.tag === 'button' && textOf(n) === '确认移除'), 'the confirmation is inline')

  findOne(machineCard(), (n) => n.tag === 'button' && textOf(n) === '取消').props.onClick()
  await flush()
  assert.equal(patches.length, 0, 'cancel submits nothing')
  assert.ok(findOne(machineCard(), (n) => n.tag === 'button' && textOf(n) === '移除'), 'cancel puts the button back')

  findOne(machineCard(), (n) => n.tag === 'button' && textOf(n) === '移除').props.onClick()
  await flush()
  findOne(machineCard(), (n) => n.tag === 'button' && textOf(n) === '确认移除').props.onClick()
  await flush()
  assert.equal(patches.length, 1, 'the confirmed removal is the only save')
  assert.equal(patches[0].accounts.length, 1)
  assert.equal(patches[0].accounts[0].id, 'acc-1')
  view.unmount()
})

test("the accounts panel offers Use this Mac's login when the list has no machine row", async () => {
  const { view, patches } = await mountAccounts([accountRow('acc-1', { label: 'Work', email: 'work@example.com' })])
  assert.equal(findOne(view.tree, (n) => n.tag === 'button' && textOf(n) === '移除'), null)
  const useMac = findOne(view.tree, (n) => n.tag === 'button' && textOf(n) === '使用本机登录')
  assert.ok(useMac, 'the machine row can be added back')
  useMac.props.onClick()
  await flush()

  assert.equal(patches.length, 1)
  assert.equal(patches[0].accounts.length, 2)
  const head = patches[0].accounts[0]
  assert.equal(head.id, 'default')
  assert.equal(head.system, true)
  assert.equal(head.displayName, '')
  assert.equal(head.home, '')
  assert.equal(head.enabled, true)
  assert.equal(Object.keys(head.env).length, 0)
  assert.equal(head.contextWindow, 0)
  assert.equal(head.visibleModels.length, 0)
  assert.equal(head.priority, 1)
  assert.equal(head.weight, 1)
  assert.equal(patches[0].accounts[1].id, 'acc-1', 'the declared account keeps its place after it')
  assert.equal(findOne(view.tree, (n) => n.tag === 'button' && textOf(n) === '使用本机登录'), null,
    'the entry point disappears once the list carries the machine row')
  view.unmount()
})

test('an unloaded account list offers no save and never submits an empty list', async () => {
  const patches = []
  const { registered, mount } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      // The Host answered status before it reported any account list.
      status: async () => ({
        state: 'ready',
        version: '1.2.3',
        contextWindow: 1_048_576,
        configuredContextWindow: 0,
        defaultEffort: 'high',
        longDecodeContinuations: 3,
        unlock: { status: 'unlocked' },
      }),
      configure: async (patch) => {
        patches.push(patch)
        return accountsStatus(patch.accounts || [])
      },
    },
  })
  const slot = registered.get('settings.section')
  const view = mount(slot.Component, slot.meta.inject())
  await flush()

  assert.match(textOf(view.tree), /账号列表尚未加载，请稍后重试/, 'the panel says why nothing can be saved yet')
  assert.equal(findAll(view.tree, (n) => n.props && 'data-agy-account' in n.props).length, 0, 'no card is invented')
  assert.equal(findOne(view.tree, (n) => n.tag === 'button' && textOf(n) === '使用本机登录'), null,
    'the machine-row entry point is not offered for an unknown list')

  const addBtn = findOne(view.tree, (n) => n.tag === 'button' && textOf(n) === '添加账号')
  assert.ok(addBtn)
  assert.equal(addBtn.props.disabled, true, 'the add action waits for the list')
  // Even when the click reaches the handler, the save itself is refused: an
  // empty list here would delete this Mac's own login with every other account.
  addBtn.props.onClick()
  await flush()
  assert.equal(patches.length, 0, 'nothing is submitted while the list is unloaded')
  assert.match(textOf(view.tree), /账号列表尚未加载，请稍后重试/)

  view.unmount()
})

// ── Shared model selection: two entry points and the account subset ──────────

const catalogStatus = (visibleModels) => ({
  state: 'ready',
  version: '1.2.3',
  contextWindow: 1_048_576,
  configuredContextWindow: 0,
  defaultEffort: 'high',
  longDecodeContinuations: 3,
  models: [{ id: 'gemini-4-argon', name: 'Gemini 4 Argon' }, { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }],
  availableModels: [
    { id: 'gemini-4-argon', name: 'Gemini 4 Argon', enabled: visibleModels.length === 0 || visibleModels.includes('gemini-4-argon') },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', enabled: visibleModels.length === 0 || visibleModels.includes('claude-opus-5-5') },
  ],
  visibleModels,
  accounts: [
    {
      id: 'acc-1',
      label: 'Work',
      system: false,
      enabled: true,
      root: '/tmp/acc-1',
      home: '',
      env: {},
      homeDir: '/tmp/acc-1/home',
      geminiDir: '/tmp/acc-1/gemini',
      state: 'idle',
      cooldowns: [],
      sessions: 0,
      email: 'work@example.com',
      contextWindow: 0,
      visibleModels: [],
    },
  ],
})

test('the Antigravity card registers on the Models page and summarizes the allowlist', async () => {
  const { registered, mount } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: { status: async () => catalogStatus(['claude-opus-5-5']) },
  })
  const slot = registered.get('settings.models.provider-card')
  assert.ok(slot, 'the selection block registers on settings.models.provider-card')
  assert.equal(slot.meta.key, 'llm-antigravity-acp')
  const view = mount(slot.Component, slot.meta.inject())
  await flush()
  assert.match(textOf(view.tree), /已选 1 \/ 2 个模型/)
  assert.match(textOf(view.tree), /claude-opus-5-5/)
  assert.ok(!textOf(view.tree).includes('gemini-4-argon'), 'a hidden family stays off the selected rows')
  view.unmount()
})

test('fetching the catalog writes the provider allowlist through configure', async () => {
  const patches = []
  const { registered, mount } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      status: async () => catalogStatus([]),
      warmup: async () => catalogStatus([]),
      configure: async (patch) => {
        patches.push(patch)
        return catalogStatus(patch.visibleModels || [])
      },
    },
  })
  const slot = registered.get('settings.models.provider-card')
  const view = mount(slot.Component, slot.meta.inject())
  await flush()
  const fetch = findAll(view.tree, (node) => node.tag === 'button' && textOf(node).includes('获取可用模型'))[0]
  fetch.props.onClick()
  await flush()
  const dialog = findOne(view.tree, (node) => node.props && node.props.role === 'dialog')
  assert.ok(dialog, 'fetch models opens the selection modal')
  const checks = findAll(dialog, (node) => node.props && node.props.type === 'checkbox')
  assert.equal(checks.length, 2)
  checks[1].props.onChange()
  await flush()
  const reopened = findOne(view.tree, (node) => node.props && node.props.role === 'dialog')
  const update = findAll(reopened, (node) => node.tag === 'button' && textOf(node).includes('更新列表'))[0]
  update.props.onClick()
  await flush()
  assert.deepEqual([...patches.at(-1).visibleModels], ['gemini-4-argon'])
  view.unmount()
})

test('the settings tab renders the same provider block as the Models card', async () => {
  const { registered, mount } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: { status: async () => catalogStatus([]) },
  })
  const slot = registered.get('settings.section')
  const view = mount(slot.Component, slot.meta.inject())
  await flush()
  assert.match(textOf(view.tree), /全部 2 个模型/, 'the tab shows the provider allowlist too')
  view.unmount()
})

test('an account block narrows the provider catalog and writes its own subset', async () => {
  const patches = []
  const { registered, mount } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      status: async () => catalogStatus(['claude-opus-5-5']),
      warmup: async () => catalogStatus(['claude-opus-5-5']),
      configure: async (patch) => {
        patches.push(patch)
        return catalogStatus(['claude-opus-5-5'])
      },
    },
  })
  const slot = registered.get('settings.section')
  const view = mount(slot.Component, slot.meta.inject())
  await flush()
  // The account row renders its own block inside the editor; open it first.
  const edit = findAll(view.tree, (node) => node.tag === 'button' && textOf(node) === '编辑')[0]
  if (edit !== undefined) {
    edit.props.onClick()
    await flush()
  }
  const blocks = findAll(view.tree, (node) => String(node.props && node.props['aria-label'] || '').includes('账号调度模型'))
  assert.ok(blocks.length > 0, 'the account editor mounts an account-level routable models block')
  // Account-level model list reuses the exact same row-list + × remove + Fetch models picker UI as provider-level.
  const rowCodes = findAll(blocks[0], (node) => node.tag === 'code' && String(node.props.className || '').includes('dsh-modelselection-id'))
  assert.deepEqual(rowCodes.map(textOf), ['claude-opus-5-5'], 'only globally enabled models appear in the account model list')
  assert.match(textOf(blocks[0]), /全局已关闭.*gemini-4-argon/, 'globally disabled models are explained inline')
  const fetchBtn = findAll(blocks[0], (node) => node.tag === 'button' && textOf(node).includes('获取可用模型'))[0]
  assert.ok(fetchBtn, 'account model block reuses the same Fetch models button')
  const dialogsBefore = findAll(view.tree, (node) => node.props && node.props.role === 'dialog').length
  fetchBtn.props.onClick()
  await flush()
  const dialogsAfter = findAll(view.tree, (node) => node.props && node.props.role === 'dialog').length
  assert.equal(dialogsAfter, dialogsBefore + 1, 'Fetch models opens the unified Select models checkbox dialog')
  view.unmount()
})

test('settings.models.provider-card stays collapsed when open is false and expands when open is true', async () => {
  let statusCalls = 0
  const { registered, mount } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      status: async () => {
        statusCalls += 1
        return catalogStatus([])
      },
    },
  })
  const slot = registered.get('settings.models.provider-card')
  await flush()
  statusCalls = 0
  const collapsed = mount(slot.Component, {
    ...slot.meta.inject(),
    provider: { provider: 'antigravity', displayName: 'Antigravity', settingsNs: 'llm-antigravity-acp', settingsPath: [] },
    configured: true,
    keyConfigured: false,
    open: false,
  })
  await flush()
  assert.equal(collapsed.tree, null, 'collapsed row card renders nothing outside rowHead')
  assert.equal(statusCalls, 0, 'collapsed row card avoids eager status RPCs')
  collapsed.unmount()

  const expanded = mount(slot.Component, {
    ...slot.meta.inject(),
    provider: { provider: 'antigravity', displayName: 'Antigravity', settingsNs: 'llm-antigravity-acp', settingsPath: [] },
    configured: true,
    keyConfigured: false,
    open: true,
  })
  await flush()
  assert.match(textOf(expanded.tree), /全部 2 个模型/)
  assert.equal(statusCalls, 1)
  expanded.unmount()
})

test('AccountsPanel renders ULTRA and PRO badges, per-account entitled models, and Pro independent Argon weekly quota', async () => {
  const mixedStatus = {
    state: 'ready',
    version: '1.5.3',
    contextWindow: 1_048_576,
    configuredContextWindow: 0,
    defaultEffort: 'high',
    longDecodeContinuations: 3,
    models: [
      { id: 'gemini-4-argon', name: 'Gemini 4 Argon' },
      { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      { id: 'claude-opus-4-6-thinking', name: 'Claude Opus 4.6 (Thinking)' },
    ],
    availableModels: [
      { id: 'gemini-4-argon', name: 'Gemini 4 Argon', enabled: true },
      { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', enabled: true },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', enabled: true },
      { id: 'claude-opus-4-6-thinking', name: 'Claude Opus 4.6 (Thinking)', enabled: true },
    ],
    visibleModels: [],
    accounts: [
      {
        id: 'default',
        label: 'This Mac',
        system: true,
        enabled: true,
        state: 'ready',
        sessions: 0,
        email: 'ultra@example.com',
        subscriptionTier: 'ULTRA',
        subscriptionName: 'Google AI Ultra',
        availableModels: [
          { id: 'gemini-4-argon', name: 'Gemini 4 Argon', enabled: true },
          { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', enabled: true },
          { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', enabled: true },
        ],
        visibleModels: [],
      },
      {
        id: 'acc-student',
        label: '',
        system: false,
        enabled: true,
        state: 'idle',
        sessions: 0,
        email: 'student@example.edu',
        subscriptionTier: 'PRO',
        subscriptionName: 'Google AI Pro',
        availableModels: [
          { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', enabled: true },
          { id: 'claude-opus-4-6-thinking', name: 'Claude Opus 4.6 (Thinking)', enabled: true },
        ],
        disabledModels: ['gemini-4-argon'],
        visibleModels: [],
      },
    ],
  }

  const { registered, mount } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      status: async () => mixedStatus,
      accounts: async () => mixedStatus.accounts,
      quota: async (req) => {
        if (req?.accountId === 'acc-student') {
          return {
            status: 'ok',
            subscriptionTier: 'PRO',
            subscriptionName: 'Google AI Pro',
            disabledModels: ['gemini-4-argon'],
            groups: [
              { kind: 'gemini', name: 'Gemini 3.8 Flash', buckets: [{ id: 'gemini-weekly', window: 'weekly', remainingFraction: 1, resetTime: '2026-11-14T00:00:00Z' }] },
              { kind: 'argon', name: 'Gemini 4 Argon', buckets: [{ id: 'gemini-argon-wtu-weekly', window: 'weekly', remainingFraction: 0.42, resetTime: '2026-11-14T00:00:00Z' }] },
              { kind: 'claude', name: 'Claude 4.6 / GPT', buckets: [{ id: '3p-weekly', window: 'weekly', remainingFraction: 1, resetTime: '2026-11-14T00:00:00Z' }] },
            ],
          }
        }
        return {
          status: 'ok',
          subscriptionTier: 'ULTRA',
          subscriptionName: 'Google AI Ultra',
          groups: [
            { kind: 'gemini', name: 'Gemini 4 Argon / 3.8', buckets: [{ id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.82, resetTime: '2026-11-14T00:00:00Z' }] },
          ],
        }
      },
    },
  })

  const slot = registered.get('settings.section')
  const view = mount(slot.Component, slot.meta.inject())
  await flush()

  const cards = findAll(view.tree, (n) => n.props && 'data-agy-account' in n.props)
  assert.equal(findOne(cards[0], (n) => n.props && n.props['data-agy-tier'] === 'ULTRA') !== undefined, true)
  assert.equal(findOne(cards[1], (n) => n.props && n.props['data-agy-tier'] === 'PRO') !== undefined, true)

  // Expand Pro account quota drawer -> sees independent Argon weekly row + Google AI Pro header.
  const proQuotaBtn = findAll(cards[1], (n) => n.tag === 'button' && textOf(n) === '额度')[0]
  proQuotaBtn.props.onClick()
  await flush()
  const updatedCards = findAll(view.tree, (n) => n.props && 'data-agy-account' in n.props)
  const proText = textOf(updatedCards[1])
  assert.match(proText, /Google AI Pro/)
  assert.match(proText, /Gemini 4 Argon（独立周限）/)
  assert.match(proText, /42%/)
  assert.match(proText, /Claude 4\.6 \/ GPT 额度/)

  // Open Pro account editor -> opens in a popup Modal (not inline inside the card!), with Priority/Weight steppers and only its own 2 models!
  const proEditBtn = findAll(updatedCards[1], (n) => n.tag === 'button' && textOf(n) === '编辑')[0]
  proEditBtn.props.onClick()
  await flush()
  const editedCards = findAll(view.tree, (n) => n.props && 'data-agy-account' in n.props)
  assert.equal(findOne(editedCards[1], (n) => n.tag === 'input' && n.props['aria-label'] === '代理'), null, 'editor does not pile inline inside the account card')
  const editorModal = findOne(view.tree, (n) => n.props && n.props['data-agy-editor-modal'] === 'acc-student')
  assert.ok(editorModal, 'clicking 编辑 opens the popup account editor modal')
  assert.ok(findOne(editorModal, (n) => n.props && n.props['aria-label'] === '优先级'))
  assert.ok(findOne(editorModal, (n) => n.props && n.props['aria-label'] === '权重'))
  const subsetBlock = findAll(editorModal, (n) => String(n.props && n.props['aria-label'] || '').includes('账号调度模型'))[0]
  const subsetText = textOf(subsetBlock)
  assert.match(subsetText, /全部 2 个模型/)
  assert.match(subsetText, /获取可用模型/)
  assert.match(subsetText, /gemini-3\.8-flash/)
  assert.match(subsetText, /claude-opus-4-6-thinking/)
  assert.doesNotMatch(subsetText, /claude-opus-5-5/, 'student/Jio Pro account does not list unentitled Claude 5.5')
  assert.doesNotMatch(subsetText, /gemini-4-argon/, 'student/Jio Pro account does not list disabled Argon')

  view.unmount()
})

test('QuotaPill displays session-scoped degraded diagnostic signals and auto-healed gatekeeper notice on Argon only', async () => {
  const statusPayload = () => ({
    state: 'ready',
    version: '1.5.3',
    contextWindow: 1_048_576,
    configuredContextWindow: 0,
    defaultEffort: 'high',
    longDecodeContinuations: 3,
    sessionHealth: {
      'session-degraded': {
        sessionId: 'session-degraded',
        acpSessionId: 'acp-912c34',
        model: 'gemini-4-argon',
        degraded: true,
        score: 9,
        signals: [
          { kind: 'context_truncated', points: 5, detail: '378K→128K', cwmEstTokens: 378421 },
          { kind: 'cache_cliff', points: 4, detail: '-20.7K', droppedTokens: 20735 },
        ],
        streamTps: 420,
        wallTps: 310,
        ttftSeconds: 2.3,
        thoughtTokens: 0,
        contextTokens: 127997,
        consecutiveDegradedTurns: 1,
        interceptedSteps: 0,
        hasHealthyArgonCache: false,
        updatedAt: new Date(FIXED_NOW).toISOString(),
      },
      'session-healed': {
        sessionId: 'session-healed',
        acpSessionId: 'acp-healed',
        model: 'gemini-4-argon',
        degraded: false,
        score: 0,
        signals: [],
        streamTps: 48,
        wallTps: 41,
        ttftSeconds: 11.4,
        thoughtTokens: 920,
        contextTokens: 310000,
        consecutiveDegradedTurns: 0,
        interceptedSteps: 2,
        hasHealthyArgonCache: true,
        updatedAt: new Date(FIXED_NOW).toISOString(),
      },
    },
  })

  const { registered, mount, store } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      status: async () => statusPayload(),
      quota: async () => ({
        status: 'ok',
        updatedAt: new Date(FIXED_NOW).toISOString(),
        groups: [{
          name: 'Gemini Models',
          description: '',
          buckets: [{ id: 'weekly', name: 'Weekly', window: 'weekly', remainingFraction: 0.9, resetTime: isoAfterHours(60) }],
        }],
      }),
    },
  })

  assert.equal(registered.get('conversation.chat.turnTail'), undefined, 'destructive turnTail bloat is gone')
  const slot = registered.get('conversation.input.right')

  // Healthy auto-healed session shows calm pill on top bar and gatekeeper summary inside popover.
  const healedView = mount(slot.Component, slot.meta.inject('session-healed'))
  await flush()
  const healedBtn = findOne(healedView.tree, (n) => n.tag === 'button')
  assert.equal(textOf(healedBtn), '周 90%')
  assert.equal(findOne(healedView.tree, (n) => n.props && n.props['data-agy-degraded'] === 'true'), null)
  healedBtn.props.onClick()
  await flush()
  const healedNote = findOne(healedView.tree, (n) => n.props && n.props['data-agy-gatekeeper-healed'] === '2')
  assert.ok(healedNote)
  assert.match(textOf(healedNote), /本会话已自动重答 2 次/)
  healedView.unmount()

  // Degraded Argon text-only session displays compact 降智 chip and read-only diagnostic card.
  const degradedView = mount(slot.Component, slot.meta.inject('session-degraded'))
  await flush()
  const pillBtn = findOne(degradedView.tree, (n) => n.tag === 'button')
  assert.equal(textOf(pillBtn), '周 90%降智')
  assert.match(pillBtn.props.title, /可能降智/)

  pillBtn.props.onClick()
  await flush()
  const card = findOne(degradedView.tree, (n) => n.props && n.props['data-agy-degrade-card'] === 'true')
  assert.ok(card, 'popover should render the route diagnostic card')
  assert.match(textOf(card), /这条回答可能降智了/)
  assert.doesNotMatch(textOf(card), /指纹 9 分/)
  assert.match(textOf(card), /上下文被截到 128K（原 378K）/)
  assert.match(textOf(card), /上下文少了 20\.7K/)
  assert.doesNotMatch(textOf(card), /已保留热会话避免重放失忆/)

  // Switching away from Argon (e.g. to Claude) hides the Argon route warning immediately.
  store.setCurrent({ provider: 'antigravity', model: 'claude-opus-5-5' })
  await flush()
  assert.equal(findOne(degradedView.tree, (n) => n.props && n.props['data-agy-degraded'] === 'true'), null)
  assert.equal(findOne(degradedView.tree, (n) => n.props && n.props['data-agy-degrade-card'] === 'true'), null)

  degradedView.unmount()
})

test('QuotaPill shows live route health and auto re-answer counts on Gemini 4 Carbon too', async () => {
  const carbonHealth = (extra) => ({
    acpSessionId: 'acp-carbon',
    model: 'gemini-4-carbon',
    streamTps: 410,
    wallTps: 300,
    ttftSeconds: 2.1,
    thoughtTokens: 0,
    contextTokens: 127997,
    consecutiveDegradedTurns: 1,
    hasHealthyArgonCache: false,
    updatedAt: new Date(FIXED_NOW).toISOString(),
    ...extra,
  })
  const { registered, mount, store } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      status: async () => ({
        state: 'ready',
        version: '1.5.5',
        contextWindow: 1_048_576,
        configuredContextWindow: 0,
        defaultEffort: 'high',
        longDecodeContinuations: 3,
        degradeAction: 'truncation',
        sessionHealth: {
          'carbon-degraded': carbonHealth({
            sessionId: 'carbon-degraded',
            degraded: true,
            score: 5,
            signals: [{ kind: 'context_truncated', points: 5, detail: '378K→128K', cwmEstTokens: 378421 }],
            interceptedSteps: 0,
          }),
          'carbon-healed': carbonHealth({
            sessionId: 'carbon-healed',
            degraded: false,
            score: 0,
            signals: [],
            consecutiveDegradedTurns: 0,
            interceptedSteps: 3,
          }),
        },
      }),
      quota: async () => ({
        status: 'ok',
        updatedAt: new Date(FIXED_NOW).toISOString(),
        groups: [{
          name: 'Gemini Models',
          description: '',
          buckets: [{ id: 'weekly', name: 'Weekly', window: 'weekly', remainingFraction: 0.8, resetTime: isoAfterHours(60) }],
        }],
      }),
    },
  })
  store.setCurrent({ provider: 'antigravity', model: 'gemini-4-carbon' })
  const slot = registered.get('conversation.input.right')

  const degradedView = mount(slot.Component, slot.meta.inject('carbon-degraded'))
  await flush()
  const pillBtn = findOne(degradedView.tree, (n) => n.tag === 'button')
  assert.match(textOf(pillBtn), /降智$/, 'a degraded Carbon session carries the warning chip')
  assert.match(pillBtn.props.title, /可能降智/)
  pillBtn.props.onClick()
  await flush()
  const card = findOne(degradedView.tree, (n) => n.props && n.props['data-agy-degrade-card'] === 'true')
  assert.ok(card, 'the Carbon popover renders the route diagnostic card')
  assert.match(textOf(card), /上下文被截到 128K（原 378K）/)
  degradedView.unmount()

  const healedView = mount(slot.Component, slot.meta.inject('carbon-healed'))
  await flush()
  const healedBtn = findOne(healedView.tree, (n) => n.tag === 'button')
  assert.equal(findOne(healedView.tree, (n) => n.props && n.props['data-agy-degraded'] === 'true'), null)
  healedBtn.props.onClick()
  await flush()
  const healedNote = findOne(healedView.tree, (n) => n.props && n.props['data-agy-gatekeeper-healed'] === '3')
  assert.ok(healedNote, 'the Carbon drawer reports its intercepted count')
  assert.match(textOf(healedNote), /本会话已自动重答 3 次/)

  // A non-flagship model hides the route state again.
  store.setCurrent({ provider: 'antigravity', model: 'gemini-3.8-flash' })
  await flush()
  assert.equal(findOne(healedView.tree, (n) => n.props && n.props['data-agy-gatekeeper-healed'] !== undefined), null)
  healedView.unmount()
})

test('QuotaPill reports an unentitled model instead of another family’s 100%', async () => {
  const { registered, mount } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      quota: async () => ({
        status: 'ok',
        model: 'gemini-4-argon',
        accountId: 'acc-pro',
        accountLabel: 'pro@example.com',
        subscriptionTier: 'PRO',
        subscriptionName: 'Google AI Pro',
        disabledModels: ['gemini-4-argon'],
        availableModels: [
          { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
          { id: 'claude-opus-4-6-thinking', name: 'Claude Opus 4.6 (Thinking)' },
        ],
        groups: [
          { kind: 'gemini', name: 'Gemini 3.8 Flash', buckets: [{ id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remainingFraction: 1, resetTime: isoAfterHours(120) }] },
          { kind: 'claude', name: 'Claude 4.6 / GPT', buckets: [{ id: '3p-weekly', name: 'Weekly', window: 'weekly', remainingFraction: 1, resetTime: isoAfterHours(120) }] },
        ],
      }),
    },
  })

  const slot = registered.get('conversation.input.right')
  const view = mount(slot.Component, slot.meta.inject('session-pro'))
  await flush()

  const btn = findOne(view.tree, (n) => n.tag === 'button')
  assert.equal(textOf(btn), 'Argon 未开通')
  assert.equal(btn.props['data-agy-quota-entitled'], 'false')
  assert.equal(btn.props['data-agy-quota-account'], 'pro@example.com')
  assert.doesNotMatch(btn.props.title, /100%/, 'the Pro plan’s untouched Gemini pool is never shown as Argon capacity')
  assert.match(btn.props.title, /未包含在当前账号的订阅中/)
  assert.match(btn.props.title, /pro@example\.com/)

  btn.props.onClick()
  await flush()
  const dialog = findOne(view.tree, (n) => n.props && n.props.role === 'dialog')
  assert.ok(dialog, 'the popover opens on the unentitled state too')
  const text = textOf(dialog)
  assert.match(text, /未包含在此账号的订阅中/)
  assert.match(text, /Google AI Pro/)
  assert.match(text, /pro@example\.com/, 'the number always names the account behind it')
  assert.doesNotMatch(text, /每周额度/, 'no window card is drawn for a model this account cannot spend')
  assert.doesNotMatch(text, /100%/)
  view.unmount()
})

test('QuotaPill asks about the model on screen and drops a late answer for the previous one', async () => {
  const requests = []
  const pending = []
  const { registered, mount, store } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      quota: (request) => {
        requests.push(request)
        return new Promise((resolve) => { pending.push({ request, resolve }) })
      },
    },
  })

  const slot = registered.get('conversation.input.right')
  const view = mount(slot.Component, slot.meta.inject('session-switch'))
  await flush()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].model, 'gemini-4-argon', 'the pill asks by model, never by "whoever ran last"')
  assert.equal(requests[0].force, false)
  assert.equal(textOf(findOne(view.tree, (n) => n.tag === 'button')), '周 …')

  // Switch model before the first answer lands: the old number must be cleared
  // and the read re-issued for the new model.
  store.setCurrent({ provider: 'antigravity', model: 'claude-opus-5-5' })
  await flush()
  assert.equal(requests.length, 2)
  assert.equal(requests[1].model, 'claude-opus-5-5')
  assert.equal(requests[1].force, false)
  assert.equal(textOf(findOne(view.tree, (n) => n.tag === 'button')), '周 …')

  pending[1].resolve({
    status: 'ok',
    model: 'claude-opus-5-5',
    accountId: 'acc-ultra',
    groups: [{ kind: 'claude', name: 'Claude and GPT models', buckets: [{ id: 'claude_weekly', name: 'Weekly', window: 'weekly', remainingFraction: 0.46, resetTime: isoAfterHours(100) }] }],
  })
  await flush()
  assert.equal(textOf(findOne(view.tree, (n) => n.tag === 'button')), '周 46%')

  // The late Argon answer is stale and must never overwrite the Claude pill.
  pending[0].resolve({
    status: 'ok',
    model: 'gemini-4-argon',
    accountId: 'acc-ultra',
    groups: [{ kind: 'gemini', name: 'Gemini 4 Argon / 3.8', buckets: [{ id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remainingFraction: 0.98, resetTime: isoAfterHours(50) }] }],
  })
  await flush()
  assert.equal(textOf(findOne(view.tree, (n) => n.tag === 'button')), '周 46%', 'a stale answer never repaints the current model')
  view.unmount()
})

test('AccountCard surfaces Google verification badge, Verify action, copyable link, and clears on recheck', async () => {
  const verifyUrl = 'https://accounts.google.com/v3/signin/continue?plt=TEST'
  const opened = []
  const copied = []
  let verified = false
  const makeAccounts = () => ([
    accountRow('acc-verify', {
      label: 'Test Account',
      email: 'verify@example.com',
      error: verified ? undefined : 'Verify your account to continue.',
      verificationRequired: !verified,
      verificationUrl: verified ? undefined : verifyUrl,
    }),
  ])

  const { registered, mount } = loadClientPlugin({
    language: 'zh-CN',
    onOpen: (url, target, features) => { opened.push({ url, target, features }) },
    clipboard: { writeText: async (text) => { copied.push(text) } },
    remoteService: {
      status: async () => accountsStatus(makeAccounts()),
      accounts: async () => makeAccounts(),
      quota: async () => verified
        ? { status: 'ok', updatedAt: new Date(FIXED_NOW).toISOString(), groups: [] }
        : {
          status: 'error',
          updatedAt: new Date(FIXED_NOW).toISOString(),
          groups: [],
          error: 'Verify your account to continue.',
          verificationRequired: true,
          verificationUrl: verifyUrl,
        },
    },
  })

  const slot = registered.get('settings.section')
  const view = mount(slot.Component, slot.meta.inject())
  await flush()

  const card = findOne(view.tree, (n) => n.props && n.props['data-agy-account'] === 'acc-verify')
  assert.ok(findOne(card, (n) => n.props && n.props['data-agy-verify'] === 'required' && textOf(n) === '需要验证'))
  assert.equal(findOne(card, (n) => n.props && n.props.className === 'dsh-agy-account-error'), null,
    'duplicate raw verification row.error is suppressed when the verification panel is shown')
  assert.ok(findOne(card, (n) => n.props && n.props['data-agy-verify'] === 'panel'))
  assert.ok(findOne(card, (n) => n.props && n.props['data-agy-ticket'] === 'verify-link'))

  const verifyBtn = findOne(card, (n) => n.tag === 'button' && textOf(n) === '去验证')
  assert.ok(verifyBtn)
  verifyBtn.props.onClick()
  assert.deepEqual(opened, [{ url: verifyUrl, target: '_blank', features: 'noopener,noreferrer' }])

  const copyBtn = findOne(card, (n) => n.tag === 'button' && n.props['aria-label'] === '复制验证链接')
  assert.ok(copyBtn)
  copyBtn.props.onClick()
  await flush()
  assert.deepEqual(copied, [verifyUrl])

  verified = true
  const recheckBtn = findOne(card, (n) => n.tag === 'button' && textOf(n) === '已验证，重新检查')
  assert.ok(recheckBtn)
  recheckBtn.props.onClick()
  await flush()

  const updatedCard = findOne(view.tree, (n) => n.props && n.props['data-agy-account'] === 'acc-verify')
  assert.equal(findOne(updatedCard, (n) => n.props && n.props['data-agy-verify'] === 'required'), null)
  assert.equal(findOne(updatedCard, (n) => n.props && n.props['data-agy-verify'] === 'panel'), null)
  view.unmount()
})

test('QuotaPill and AccountQuotaDrawer render localized sign-in guidance when notSignedIn is true', async () => {
  const { registered, mount, store } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      status: async () => accountsStatus([accountRow('default', { system: true, label: 'This Mac', email: undefined })]),
      accounts: async () => [accountRow('default', { system: true, label: 'This Mac', email: undefined })],
      quota: async () => ({
        status: 'error',
        notSignedIn: true,
        error: 'Account is not signed in to Antigravity.',
        accountId: 'acc-1',
        accountLabel: 'acc-1',
        model: 'gemini-4-neon',
        groups: [],
      }),
    },
  })

  store.setCurrent({ provider: 'antigravity', model: 'gemini-4-neon' })
  const pillSlot = registered.get('conversation.input.right')
  const pillView = mount(pillSlot.Component, pillSlot.meta.inject('session-lost'))
  await flush()

  const btn = findOne(pillView.tree, (n) => n.tag === 'button')
  assert.equal(textOf(btn), '周 !')
  assert.equal(btn.props['data-agy-quota-account'], 'acc-1')
  assert.match(btn.props.title, /当前账号未登录 Antigravity/)
  assert.match(btn.props.title, /请前往设置页重新登录/)

  btn.props.onClick()
  await flush()
  const dialog = findOne(pillView.tree, (n) => n.props && n.props.role === 'dialog')
  assert.ok(dialog)
  const dialogText = textOf(dialog)
  assert.match(dialogText, /当前账号未登录 Antigravity（本地凭据缺失或已被清理），请前往设置页重新登录。/)
  assert.match(dialogText, /acc-1/)
  assert.doesNotMatch(dialogText, /Account is not signed in to Antigravity\./)
  pillView.unmount()

  const settingsSlot = registered.get('settings.section')
  const settingsView = mount(settingsSlot.Component, settingsSlot.meta.inject())
  await flush()
  const quotaBtn = findOne(settingsView.tree, (n) => n.tag === 'button' && textOf(n) === '额度')
  assert.ok(quotaBtn)
  quotaBtn.props.onClick()
  await flush()
  const drawer = findOne(settingsView.tree, (n) => n.props && n.props['data-agy-quota'] === 'default')
  assert.ok(drawer)
  assert.match(textOf(drawer), /当前账号未登录 Antigravity（本地凭据缺失或已被清理），请前往设置页重新登录。/)
  settingsView.unmount()
})

test('QuotaPill surfaces an exhausted or critically low 5-hour bottleneck while keeping weekly primary in the popover', async () => {
  const future5h = new Date(FIXED_NOW + 102 * 60_000).toISOString()
  const futureWeek = new Date(FIXED_NOW + 6 * 86_400_000).toISOString()
  const { registered, mount, store } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      quota: async () => ({
        status: 'ok',
        updatedAt: new Date(FIXED_NOW).toISOString(),
        accountId: 'acc-1',
        accountLabel: 'pro@example.com',
        subscriptionName: 'Google AI Pro',
        model: 'gemini-4-neon',
        groups: [{
          kind: 'gemini',
          name: 'Gemini',
          description: '',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remainingFraction: 0.61, resetTime: futureWeek },
            { id: 'gemini-5h', name: '5h', window: '5h', remainingFraction: 0, resetTime: future5h },
          ],
        }],
      }),
    },
  })

  store.setCurrent({ provider: 'antigravity', model: 'gemini-4-neon' })
  const pillSlot = registered.get('conversation.input.right')
  const view = mount(pillSlot.Component, pillSlot.meta.inject('session-5h-zero'))
  await flush()

  const trigger = findOne(view.tree, (n) => n.tag === 'button')
  assert.equal(textOf(trigger), '5 小时 0%', 'collapsed pill surfaces the exhausted 5h bottleneck instead of green 周 61%')
  const barFill = findAll(trigger, (n) => n.tag === 'span' && n.props?.style?.background === 'var(--dsw-alias-state-error-primary)')
  assert.ok(barFill.length >= 1, 'collapsed pill progress bar uses error tone at 0%')

  // Opening the popover keeps Weekly as the primary card and highlights the 0% 5h secondary row in red.
  trigger.props.onClick()
  await flush()
  const dialog = findOne(view.tree, (n) => n.props && n.props.role === 'dialog')
  assert.ok(dialog)
  const primaryCard = findOne(dialog, (n) => n.props && n.props['data-bucket-role'] === 'primary')
  const shortRow = findOne(dialog, (n) => n.props && n.props['data-bucket-role'] === 'secondary')
  assert.match(textOf(primaryCard), /每周额度.*61%/)
  assert.match(textOf(shortRow), /5 小时.*0%/)
  const redPct = findAll(shortRow, (n) => n.tag === 'span' && textOf(n) === '0%' && n.props?.style?.color === 'var(--dsw-alias-state-error-primary)')
  assert.equal(redPct.length, 1, 'exhausted secondary row percentage uses error color')
  view.unmount()
})

test('QuotaPill and parameter rows follow the provider id the Host reports', async () => {
  // The Host may register this adapter under a non-default `provider` id, for
  // example when another plugin already owns `antigravity`.
  const { registered, mount, store } = loadClientPlugin({
    language: 'en-US',
    remoteService: {
      status: async () => ({
        state: 'ready',
        version: '1.2.3',
        contextWindow: 1_048_576,
        configuredContextWindow: 0,
        defaultEffort: 'high',
        longDecodeContinuations: 3,
        provider: 'antigravity-acp',
      }),
    },
  })
  await flush()
  const pill = registered.get('conversation.input.right')
  const rows = registered.get('conversation.input.model.parameters')
  const owner = { locked: false, dismiss() {}, reportFailure() {} }

  store.setCurrent({ provider: 'antigravity', model: 'gemini-4-argon' })
  const foreignPill = mount(pill.Component, pill.meta.inject('session-foreign'))
  const foreignRows = mount(rows.Component, { ...rows.meta.inject('session-foreign'), ...owner })
  await flush()
  assert.equal(foreignPill.tree, null, 'another provider using the default id is not ours')
  assert.equal(foreignRows.tree, null)
  foreignPill.unmount()
  foreignRows.unmount()

  store.setCurrent({ provider: 'antigravity-acp', model: 'gemini-4-argon' })
  const ownPill = mount(pill.Component, pill.meta.inject('session-own'))
  const ownRows = mount(rows.Component, { ...rows.meta.inject('session-own'), ...owner })
  await flush()
  assert.notEqual(ownPill.tree, null, 'the configured provider id shows the quota pill')
  assert.notEqual(ownRows.tree, null, 'the configured provider id shows the parameter rows')
  ownPill.unmount()
  ownRows.unmount()
})

test('composer waits for provider identity before querying quota and follows late status without remounting', async () => {
  const { promise, resolve } = Promise.withResolvers()
  const requests = []
  const { registered, mount, store, intervals } = loadClientPlugin({
    remoteService: {
      status: () => promise,
      quota: async ({ model }) => { requests.push(model); return { groups: [] } },
    },
  })
  const pill = registered.get('conversation.input.right')
  const rows = registered.get('conversation.input.model.parameters')
  const pillView = mount(pill.Component, pill.meta.inject('session-late'))
  const rowsView = mount(rows.Component, rows.meta.inject('session-late'))
  await flush()
  assert.deepEqual(requests, [], 'the default id may belong to another plugin')
  assert.equal(pillView.tree, null)
  assert.equal(rowsView.tree, null)

  store.setCurrent({ provider: 'custom-acp', model: 'gemini-4-argon' })
  resolve({ provider: 'custom-acp', configuredContextWindow: 512000 })
  await flush()
  assert.deepEqual(requests, ['gemini-4-argon'])
  assert.notEqual(pillView.tree, null)
  assert.match(textOf(rowsView.tree), /512K/)
  store.setCurrent({ provider: 'antigravity', model: 'gemini-4-argon' })
  assert.equal(pillView.tree, null)
  assert.equal(rowsView.tree, null)
  assert.equal(intervals.size, 0)
  pillView.unmount()
  rowsView.unmount()
})

test('a remote mounted after plugin startup identifies a custom provider without opening settings', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let ready = false
  const { registered, mount, store } = loadClientPlugin({
    remoteReady: () => ready,
    remoteService: { status: async () => ({ provider: 'custom-acp' }) },
  })
  store.setCurrent({ provider: 'custom-acp', model: 'gemini-4-argon' })
  const pill = registered.get('conversation.input.right')
  const view = mount(pill.Component, pill.meta.inject('session-late-remote'))
  assert.equal(view.tree, null)
  ready = true
  t.mock.timers.tick(400)
  await new Promise((resolve) => setImmediate(resolve))
  assert.notEqual(view.tree, null)
  view.unmount()
})

test('parameter rows keep their hooks across an empty model selection', async () => {
  const { registered, mount, store } = loadClientPlugin()
  await flush()
  const rows = registered.get('conversation.input.model.parameters')
  store.setCurrent(null)
  const view = mount(rows.Component, rows.meta.inject('session-empty'))
  assert.equal(view.tree, null)
  store.setCurrent({ provider: 'antigravity', model: 'gemini-4-argon' })
  assert.notEqual(view.tree, null)
  store.setCurrent(null)
  assert.equal(view.tree, null)
  view.unmount()
})

test('AccountsPanel and QuotaPill render dedicated Google Business / Teams / Enterprise badges and managed quota descriptions', async () => {
  const accounts = [
    {
      id: 'acc-teams-premium',
      label: '',
      system: false,
      enabled: true,
      state: 'ready',
      sessions: 1,
      email: 'premium@company.example',
      // Deliberately verify stale PRO tier is still corrected to TEAMS PREMIUM via subscriptionName.
      subscriptionTier: 'PRO',
      subscriptionName: 'Gemini Teams Premium',
      availableModels: [
        { id: 'gemini-4-neon', name: 'Gemini Neon', enabled: true },
        { id: 'gemini-4-carbon', name: 'Gemini Carbon', enabled: true },
      ],
      disabledModels: ['claude-opus-5-5'],
      visibleModels: [],
    },
    {
      id: 'acc-teams-standard',
      label: '',
      system: false,
      enabled: true,
      state: 'idle',
      sessions: 0,
      email: 'standard@company.example',
      subscriptionTier: 'ENTERPRISE',
      subscriptionName: 'Gemini Teams Standard',
      visibleModels: [],
    },
    {
      id: 'acc-paygo',
      label: '',
      system: false,
      enabled: true,
      state: 'idle',
      sessions: 0,
      email: 'paygo@company.example',
      subscriptionTier: 'ENTERPRISE',
      subscriptionName: 'Workspace Pay-As-You-Go',
      visibleModels: [],
    },
    {
      id: 'acc-ge-plus',
      label: '',
      system: false,
      enabled: true,
      state: 'idle',
      sessions: 0,
      email: 'entplus@company.example',
      subscriptionTier: 'ENTERPRISE',
      subscriptionName: 'Gemini Enterprise Plus',
      visibleModels: [],
    },
    {
      id: 'acc-ultra-biz',
      label: '',
      system: false,
      enabled: true,
      state: 'idle',
      sessions: 0,
      email: 'ultrabiz@company.example',
      subscriptionTier: 'ENTERPRISE',
      subscriptionName: 'Google AI Ultra for Business',
      visibleModels: [],
    },
    {
      id: 'acc-ws',
      label: '',
      system: false,
      enabled: true,
      state: 'idle',
      sessions: 0,
      email: 'ws@company.example',
      subscriptionTier: 'ENTERPRISE',
      subscriptionName: 'Google Workspace Business Standard',
      visibleModels: [],
    },
  ]

  const teamsQuotaSnapshot = {
    status: 'ok',
    updatedAt: new Date(FIXED_NOW).toISOString(),
    accountId: 'acc-teams-premium',
    accountLabel: 'premium@company.example',
    subscriptionTier: 'ENTERPRISE',
    subscriptionName: 'Gemini Teams Premium',
    model: 'gemini-4-neon',
    availableModels: [
      { id: 'gemini-4-neon', name: 'Gemini Neon' },
      { id: 'gemini-4-carbon', name: 'Gemini Carbon' },
    ],
    disabledModels: ['claude-opus-5-5'],
    groups: [
      {
        kind: 'gemini',
        name: 'Gemini Models',
        description: 'Your Gemini usage draws from your quota, with optional pay-as-you-go overages managed by your administrator. Contact your administrator for usage details.',
        buckets: [],
      },
      {
        kind: 'claude',
        name: 'Third-Party Models',
        description: 'Not included in base quota. Usage is billed pay-as-you-go. Contact your administrator for access.',
        buckets: [],
      },
    ],
  }

  const { registered, mount, store } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      status: async () => ({
        state: 'ready',
        version: '1.5.32',
        contextWindow: 512_000,
        configuredContextWindow: 0,
        defaultEffort: 'high',
        longDecodeContinuations: 3,
        accounts,
      }),
      accounts: async () => accounts,
      quota: async () => teamsQuotaSnapshot,
    },
  })

  const settingsSlot = registered.get('settings.section')
  const settingsView = mount(settingsSlot.Component, settingsSlot.meta.inject())
  await flush()

  const cards = findAll(settingsView.tree, (n) => n.props && 'data-agy-account' in n.props)
  assert.equal(cards.length, 6)

  const badgeSpec = (card) => {
    const badge = findOne(card, (n) => n.props && 'data-agy-tier' in n.props)
    return badge && { tier: badge.props['data-agy-tier'], plan: badge.props['data-agy-plan'], text: textOf(badge), title: badge.props.title }
  }
  assert.deepEqual(badgeSpec(cards[0]), { tier: 'ENTERPRISE', plan: 'teams-premium', text: 'TEAMS PREMIUM', title: 'Gemini Teams Premium' })
  assert.deepEqual(badgeSpec(cards[1]), { tier: 'ENTERPRISE', plan: 'teams-standard', text: 'TEAMS STANDARD', title: 'Gemini Teams Standard' })
  assert.deepEqual(badgeSpec(cards[2]), { tier: 'ENTERPRISE', plan: 'workspace-paygo', text: 'WORKSPACE PAYG', title: 'Workspace Pay-As-You-Go' })
  assert.deepEqual(badgeSpec(cards[3]), { tier: 'ENTERPRISE', plan: 'enterprise-plus', text: 'ENTERPRISE PLUS', title: 'Gemini Enterprise Plus' })
  assert.deepEqual(badgeSpec(cards[4]), { tier: 'ENTERPRISE', plan: 'ultra-business', text: 'ULTRA BUSINESS', title: 'Google AI Ultra for Business' })
  assert.deepEqual(badgeSpec(cards[5]), { tier: 'ENTERPRISE', plan: 'workspace', text: 'WORKSPACE', title: 'Google Workspace Business Standard' })

  // Expanding quota drawer on a bucketless Teams Premium account renders managed quota notes instead of blank rows.
  const quotaBtn = findOne(cards[0], (n) => n.tag === 'button' && textOf(n) === '额度')
  quotaBtn.props.onClick()
  await flush()
  const updatedCard = findAll(settingsView.tree, (n) => n.props && 'data-agy-account' in n.props)[0]
  const drawerText = textOf(updatedCard)
  assert.match(drawerText, /账号额度 · Gemini Teams Premium/)
  assert.match(drawerText, /组织分配配额/)
  assert.match(drawerText, /第三方模型额度/)
  assert.match(drawerText, /需管理员开启按量付费/)
  settingsView.unmount()

  // QuotaPill on a Teams Premium account shows `Teams Premium` (never stuck on `周 …`) and opens a managed-quota card.
  store.setCurrent({ provider: 'antigravity', model: 'gemini-4-neon' })
  const pillSlot = registered.get('conversation.input.right')
  const pillView = mount(pillSlot.Component, pillSlot.meta.inject('session-teams'))
  await flush()

  const trigger = findOne(pillView.tree, (n) => n.tag === 'button')
  assert.equal(textOf(trigger), 'Teams Premium')
  assert.equal(trigger.props['data-agy-quota-managed'], 'true')
  assert.equal(trigger.props['data-agy-quota-entitled'], 'true')

  trigger.props.onClick()
  await flush()
  const dialog = findOne(pillView.tree, (n) => n.props && n.props.role === 'dialog')
  assert.ok(dialog)
  const managedCard = findOne(dialog, (n) => n.props && n.props['data-agy-quota-managed'] === 'true')
  assert.ok(managedCard)
  assert.match(textOf(managedCard), /Gemini Teams Premium/)
  assert.match(textOf(managedCard), /组织配额/)
  assert.doesNotMatch(textOf(dialog), /读取中…/)
  pillView.unmount()
})

test('SettingsCard renders Unified/Legacy/Dual channel badges, Upgrade 2.40+ CTA, Re-login alert, and keeps upgrade ticket open until baseline changes', async () => {
  const loginCalls = []
  let pollAccounts = [
    {
      id: 'acc-legacy',
      label: 'Legacy Account',
      system: false,
      enabled: true,
      state: 'ready',
      sessions: 0,
      email: 'same@example.com',
      authChannel: 'legacy',
    },
    {
      id: 'acc-unified',
      label: 'Unified Account',
      system: false,
      enabled: true,
      state: 'ready',
      sessions: 0,
      email: 'uni@example.com',
      authChannel: 'unified',
    },
    {
      id: 'acc-dual',
      label: 'Dual Account',
      system: false,
      enabled: true,
      state: 'ready',
      sessions: 0,
      email: 'dual@example.com',
      authChannel: 'unified',
      dualChannel: true,
    },
    {
      id: 'acc-relogin',
      label: 'Expired Account',
      system: false,
      enabled: true,
      state: 'error',
      sessions: 0,
      email: 'expired@example.com',
      authChannel: 'legacy',
      reloginRequired: true,
    },
  ]

  const { registered, mount, intervals } = loadClientPlugin({
    language: 'zh-CN',
    remoteService: {
      status: async () => ({
        state: 'ready',
        version: '1.6.3',
        contextWindow: 786_432,
        configuredContextWindow: 0,
        defaultEffort: 'high',
        longDecodeContinuations: 3,
        accounts: pollAccounts,
      }),
      accounts: async () => pollAccounts,
      login: async (req) => {
        loginCalls.push(req)
        return {
          accountId: req.accountId,
          channel: req.channel || 'unified',
          url: `https://accounts.google.com/o/oauth2/auth?channel=${req.channel || 'unified'}`,
          command: req.channel === 'legacy' ? 'AGY_UNIFIED_LOGIN=0 agy login --no-browser' : 'agy login --no-browser',
        }
      },
    },
  })

  const slot = registered.get('settings.section')
  const view = mount(slot.Component, slot.meta.inject())
  await flush()

  const cards = () => findAll(view.tree, (n) => n.props && 'data-agy-account' in n.props)
  assert.equal(cards().length, 4)

  // Verify channel badges
  assert.equal(findOne(cards()[0], (n) => n.props && n.props['data-agy-channel'] === 'legacy')?.children[0], '旧版')
  assert.equal(findOne(cards()[1], (n) => n.props && n.props['data-agy-channel'] === 'unified')?.children[0], 'Unified 2.40+')
  assert.equal(findOne(cards()[2], (n) => n.props && n.props['data-agy-channel'] === 'dual')?.children[0], '双通道')

  // Verify reloginRequired badge + inline alert panel on acc-relogin
  assert.ok(findOne(cards()[3], (n) => n.props && n.props['data-agy-relogin'] === 'required'))
  assert.ok(findOne(cards()[3], (n) => n.props && n.props['data-agy-relogin'] === 'panel'))

  // Click Upgrade 2.40+ on acc-legacy -> opens Unified ticket
  const upgradeBtn = findOne(cards()[0], (n) => n.tag === 'button' && textOf(n) === '升级 2.40+')
  assert.ok(upgradeBtn, 'legacy signed-in account exposes Upgrade 2.40+ button')
  upgradeBtn.props.onClick()
  await flush()
  assert.deepEqual(JSON.parse(JSON.stringify(loginCalls)), [{ accountId: 'acc-legacy', channel: 'unified' }])

  let ticket = findOne(cards()[0], (n) => n.props && n.props['data-agy-ticket-channel'] === 'unified')
  assert.ok(ticket, 'ticket must stay open even though acc-legacy already had an email')

  // Clicking the already-active Unified tab must be a no-op; clicking Legacy switches channel
  const unifiedTab = findOne(ticket, (n) => n.props && n.props['data-agy-channel-tab'] === 'unified')
  const legacyTab = findOne(ticket, (n) => n.props && n.props['data-agy-channel-tab'] === 'legacy')
  unifiedTab.props.onClick()
  await flush()
  assert.equal(loginCalls.length, 1, 'clicking already-active channel tab must not re-spawn login')
  legacyTab.props.onClick()
  await flush()
  assert.deepEqual(JSON.parse(JSON.stringify(loginCalls[1])), { accountId: 'acc-legacy', channel: 'legacy' })
  ticket = findOne(cards()[0], (n) => n.props && n.props['data-agy-ticket-channel'] === 'legacy')
  assert.ok(ticket)

  // Switch back to unified, then run polling interval with UNCHANGED account -> ticket MUST remain open
  findOne(ticket, (n) => n.props && n.props['data-agy-channel-tab'] === 'unified').props.onClick()
  await flush()
  for (const timer of [...intervals]) timer.fn()
  await flush()
  assert.ok(findOne(cards()[0], (n) => n.props && n.props['data-agy-ticket-channel'] === 'unified'), 'polling unchanged same-email account must not auto-close upgrade ticket')

  // Simulate terminal upgrade completing (same email, now unified + dualChannel) -> poll closes ticket with upgrade notice
  pollAccounts = pollAccounts.map((a) => a.id === 'acc-legacy' ? { ...a, authChannel: 'unified', dualChannel: true } : a)
  for (const timer of [...intervals]) timer.fn()
  await flush()
  assert.equal(findOne(cards()[0], (n) => n.props && 'data-agy-ticket-channel' in n.props), null)
  assert.match(textOf(cards()[0]), /已升级 same@example\.com 到 Unified 通道/)

  view.unmount()
})

test('client resolves both DSH 0.4 colon key (remote:antigravityAcp) and legacy dot key, preferring colon key', async () => {
  // 1. DSH 0.4 colon-only key works for both call() and statusNow()
  let colonStatusCalls = 0
  const colonEnv = loadClientPlugin({
    language: 'zh-CN',
    remoteServiceKey: 'remote:antigravityAcp',
    remoteService: {
      status: async () => {
        colonStatusCalls++
        return {
          state: 'ready',
          version: '1.6.3',
          contextWindow: 786_432,
          configuredContextWindow: 0,
          defaultEffort: 'high',
          longDecodeContinuations: 3,
          accounts: [],
        }
      },
      quota: async () => ({ status: 'ok', updatedAt: new Date(FIXED_NOW).toISOString(), groups: [] }),
    },
  })
  const colonSlot = colonEnv.registered.get('settings.section')
  const colonProps = colonSlot.meta.inject()
  const bootCalls = colonStatusCalls
  const statusNowResult = await colonProps.client.statusNow()
  assert.equal(statusNowResult.version, '1.6.3')
  const statusCallResult = await colonProps.client.status()
  assert.equal(statusCallResult.version, '1.6.3')
  assert.equal(colonStatusCalls - bootCalls, 2)

  // 2. When both colon and dot keys exist, colon key takes precedence
  let preferred = ''
  const dualEnv = loadClientPlugin({
    language: 'zh-CN',
    remoteServices: {
      'remote:antigravityAcp': {
        status: async () => {
          preferred = 'colon'
          return { state: 'ready', version: '1.6.3-colon', accounts: [] }
        },
      },
      'remote.antigravityAcp': {
        status: async () => {
          preferred = 'dot'
          return { state: 'ready', version: '1.6.3-dot', accounts: [] }
        },
      },
    },
  })
  const dualProps = dualEnv.registered.get('settings.section').meta.inject()
  const dualRes = await dualProps.client.statusNow()
  assert.equal(preferred, 'colon')
  assert.equal(dualRes.version, '1.6.3-colon')

  // 3. When colon key holds an incomplete placeholder lacking the target method, fall back to dot key
  let fallbackUsed = false
  let quotaFallbackUsed = false
  const partialEnv = loadClientPlugin({
    language: 'zh-CN',
    remoteServices: {
      'remote:antigravityAcp': {},
      'remote.antigravityAcp': {
        status: async () => {
          fallbackUsed = true
          return { state: 'ready', version: '1.6.3-dot-fallback', accounts: [] }
        },
        quota: async () => {
          quotaFallbackUsed = true
          return { status: 'ok', updatedAt: new Date(FIXED_NOW).toISOString(), groups: [] }
        },
      },
    },
  })
  const partialProps = partialEnv.registered.get('settings.section').meta.inject()
  const partialRes = await partialProps.client.statusNow()
  assert.equal(fallbackUsed, true)
  assert.equal(partialRes.version, '1.6.3-dot-fallback')
  const partialQuota = await partialProps.client.quota()
  assert.equal(quotaFallbackUsed, true)
  assert.equal(partialQuota.status, 'ok')
})

test('SettingsCard and AccountsPanel render weekly warmup toggle, group pills, Timer idle badge, and manual warmup actions', async () => {
  const patches = []
  const warmupCalls = []
  let state = {
    state: 'ready',
    version: '1.6.3',
    contextWindow: 512_000,
    configuredContextWindow: 0,
    contextSource: 'official',
    defaultEffort: 'high',
    longDecodeContinuations: 3,
    degradeAction: 'truncation',
    engineMode: 'native',
    promptCloak: true,
    quotaSource: 'cli',
    quotaSwitchThreshold: 5,
    weeklyWarmup: false,
    weeklyWarmupGroups: ['gemini', 'argon', 'claude'],
    quotaWarmupRunning: false,
    models: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }],
    availableModels: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', enabled: true }],
    visibleModels: [],
    efforts: ['low', 'high'],
    liveSessions: 0,
    activeTurns: 0,
    accounts: [
      {
        id: 'acc-1',
        label: 'Primary',
        system: false,
        enabled: true,
        home: '',
        env: {},
        homeDir: '/tmp/acc-1/home',
        geminiDir: '/tmp/acc-1/gemini',
        state: 'idle',
        cooldowns: [],
        sessions: 0,
        email: 'primary@example.com',
        weeklyWarmupPending: ['claude'],
        contextWindow: 0,
        visibleModels: [],
        priority: 1,
        weight: 1,
        proxyUrl: '',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      },
    ],
  }
  const env = loadClientPlugin({
    language: 'zh-CN',
    remoteServiceKey: 'remote:antigravityAcp',
    remoteService: {
      status: async () => JSON.parse(JSON.stringify(state)),
      accounts: async () => JSON.parse(JSON.stringify(state.accounts)),
      quota: async () => ({ status: 'ok', updatedAt: new Date(FIXED_NOW).toISOString(), groups: [] }),
      configure: async (patch) => {
        patches.push(patch)
        state = { ...state, ...patch }
        return JSON.parse(JSON.stringify(state))
      },
      quotaWarmup: async (req) => {
        warmupCalls.push(req)
        state = {
          ...state,
          accounts: state.accounts.map((a) => ({ ...a, weeklyWarmupPending: undefined })),
          lastQuotaWarmup: { triggeredAt: new Date(FIXED_NOW).toISOString(), mode: req?.accountId ? 'manual-account' : 'manual-all', warmed: 1, skipped: 0, failed: 0, items: [] },
        }
        return state.lastQuotaWarmup
      },
    },
  })
  const slot = env.registered.get('settings.section')
  const view = env.mount(slot.Component, slot.meta.inject())
  await flush()

  // Weekly warmup row renders with default Off; group pills hidden until enabled
  const rowBtn = findOne(view.tree, (n) => n.tag === 'button' && n.props?.['data-interactive'] === 'true' && /7天周配额预热/.test(textOf(n)))
  assert.ok(rowBtn, 'weekly warmup choice row renders')
  assert.match(textOf(rowBtn), /关闭/)
  assert.equal(findOne(view.tree, (n) => n.props?.['data-agy-warmup-groups'] === 'true'), null)

  // Account card shows Timer idle badge ("待预热") and per-account Warmup button ("预热")
  assert.ok(findOne(view.tree, (n) => n.props?.['data-agy-warmup-pending'] === 'claude'))
  const accWarmBtn = findOne(view.tree, (n) => n.props?.['data-agy-action'] === 'warmup-account')
  assert.ok(accWarmBtn)

  // Expand weekly warmup choice row and turn On
  rowBtn.props.onClick()
  await flush()
  const onOption = findOne(view.tree, (n) => n.tag === 'button' && n.props?.className?.includes('dsh-agy-option') && /开启/.test(textOf(n)))
  assert.ok(onOption)
  onOption.props.onClick()
  await flush()
  assert.deepEqual(JSON.parse(JSON.stringify(patches[0])), { weeklyWarmup: true })

  // Group pills now appear; unchecking argon updates weeklyWarmupGroups
  const argonPill = findOne(view.tree, (n) => n.props?.['data-agy-warmup-group'] === 'argon')
  assert.ok(argonPill)
  assert.equal(argonPill.props['aria-pressed'], true)
  argonPill.props.onClick()
  await flush()
  assert.deepEqual(JSON.parse(JSON.stringify(patches[1])), { weeklyWarmupGroups: ['gemini', 'claude'] })

  // Pool-wide Warmup all -> inline confirm -> Confirm warmup calls quotaWarmup({})
  const warmupAllBtn = findOne(view.tree, (n) => n.props?.['data-agy-action'] === 'warmup-all')
  assert.ok(warmupAllBtn)
  warmupAllBtn.props.onClick()
  await flush()
  const confirmBtn = findOne(view.tree, (n) => n.props?.['data-agy-action'] === 'confirm-warmup-all')
  assert.ok(confirmBtn, 'inline confirmation bar renders before triggering pool-wide warmup')
  confirmBtn.props.onClick()
  await flush()
  assert.deepEqual(JSON.parse(JSON.stringify(warmupCalls[0])), {})
  assert.match(textOf(findOne(view.tree, (n) => n.props?.['data-agy-warmup-banner'])), /已预热 1 个周配额组/)
  assert.equal(findOne(view.tree, (n) => n.props?.['data-agy-warmup-pending']), null, 'pending badge clears after status refresh')

  // Single-account warmup button calls quotaWarmup({ accountId: 'acc-1' })
  findOne(view.tree, (n) => n.props?.['data-agy-action'] === 'warmup-account').props.onClick()
  await flush()
  assert.deepEqual(JSON.parse(JSON.stringify(warmupCalls[1])), { accountId: 'acc-1' })

  view.unmount()
})
