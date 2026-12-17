// Headless smoke test for qqbot-settings.js settings page (v2 + v1 rollback).
// usage: node smoke.cjs <bundle> [v1]
const fs = require('fs')
const { JSDOM } = require('jsdom')
const bundle = process.argv[2]
const wantV1 = process.argv[3] === 'v1'
const src = fs.readFileSync(bundle, 'utf8')

const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true, runScripts: 'outside-only' })
const w = dom.window
global.window = w; global.document = w.document; global.navigator = w.navigator
global.HTMLElement = w.HTMLElement; global.Node = w.Node; global.Event = w.Event
global.IS_REACT_ACT_ENVIRONMENT = true
if (wantV1) w.localStorage.setItem('qqs-ui-v2', '0')
w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
w.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} }
w.HTMLElement.prototype.scrollIntoView = function () {}
w.WebSocket = class { constructor() { setTimeout(() => this.onerror && this.onerror(new Error('x')), 0) } close() {} send() {} }

const CFG = { groupPrompt: 'test prompt', outboundMode: 'adaptive', questionsMode: 'async' }
let updates = []
const resp = (o) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(o), text: () => Promise.resolve(JSON.stringify(o)) })
w.fetch = function (url, opts) {
  url = String(url)
  if (url.includes('qqbot-settings/read')) return resp({ value: JSON.parse(JSON.stringify(CFG)), revision: 1 })
  if (url.includes('qqbot-settings/update')) { const b = JSON.parse(opts.body); updates.push(b); return resp({ value: Object.assign({}, CFG, b.patch), revision: 2 }) }
  if (url.includes('qqbot-settings/accounts')) return resp({ instances: [{ id: 'im-qqbot-2', appId: '1905554998', ns: 'im-qqbot-2', dataDir: '/storage/emulated/0/大肥鱼/dshqqbot/表情包' }] })
  if (url.includes('stickers')) return resp({ total: 494 })
  if (url.includes('timers')) return resp({ jobs: [{ id: 'job-1', enabled: true, at: '08:30', prompt: 'test' }] })
  if (url.includes('ext-ui/list')) return resp({ ok: true, items: [] })
  if (url.includes('commands/list')) return resp({ ok: true, live: true, commands: [{ name: 'help', aliases: [], description: '帮助', usage: '/help', source: 'builtin', ownerOnly: false }] })
  if (url.includes('panels/overview')) return resp({ ok: true, panels: [], total: 0, maxPanels: 20, menu: { version: 0, menu: { items: [] } } })
  return resp({})
}
global.fetch = w.fetch
global.localStorage = w.localStorage

const React = require('react')
const { createRoot } = require('react-dom/client')
const { act } = require('react-dom/test-utils')
let def = null
w.__ModuleLoader__ = { load: (d) => { def = d } }
try { w.eval(src) } catch (e) { console.log('[tail eval error ignored]', e.message) }
if (!def) throw new Error('module not captured')
const mod = def.factory((n) => n === 'react' ? React : {})
let Home = null
mod.apply({ slots: { inject: (n, cb) => { try { cb() } catch (e) {} return () => {} }, register: (meta, comp) => { if (meta.name === 'settings.section') Home = comp; return () => {} } }, sessions: null, get: () => null })
if (!Home) throw new Error('settings.section not registered')

const errors = []
const origErr = console.error
console.error = (...a) => { errors.push(a.map(String).join(' ').slice(0, 300)) }
const tick = () => new Promise((r) => setTimeout(r, 20))
const $ = (s) => document.querySelectorAll(s)
const ok = (cond, label) => { console.log((cond ? 'PASS ' : 'FAIL ') + label); if (!cond) process.exitCode = 1 }

;(async () => {
  const el = document.createElement('div'); document.body.appendChild(el)
  const root = createRoot(el)
  await act(async () => { root.render(React.createElement(Home, {})) })
  for (let i = 0; i < 10; i++) await act(async () => { await tick() })
  const v2css = !!document.getElementById('qqs-ui-v2-css')
  if (!wantV1) {
    ok(v2css, 'v2 stylesheet injected')
    ok($('.qqs-acct').length === 1, 'account card rendered')
    ok($('.qqs-htab').length === 7, 'segmented home tabs = 7 (got ' + $('.qqs-htab').length + ')')
    ok(/494/.test(($('.qqs-htab-badge')[0] || {}).textContent || ''), 'gallery badge 494 → ' + Array.from($('.qqs-htab-badge')).map((x) => x.textContent))
    ok($('.qqs-gcard').length >= 8, 'group cards = ' + $('.qqs-gcard').length)
    ok($('.qqs-gcard.open').length === 0, 'all groups collapsed by default')
    ok($('.qqs-search').length === 1 && $('.qqs-search-inp').length === 1, 'single search bar')
    ok(!document.querySelector('h2'), 'no legacy h2')
    console.log('  groups:', Array.from($('.qqs-gcard')).map((g) => g.querySelector('.qqs-gico').textContent + g.querySelector('.qqs-gtitle').textContent + '｜' + g.querySelector('.qqs-gsub').textContent).join(' / '))
    // expand every group → no crash
    for (const hd of Array.from($('.qqs-ghead'))) await act(async () => { hd.click() })
    ok($('.qqs-gcard.open').length === $('.qqs-gcard').length, 'all groups expand without crash')
    console.log('  rows: frow=' + $('.qqs-frow').length + ' fstack=' + $('.qqs-fstack').length + ' switch=' + $('.qqs-switch').length + ' seg=' + $('.qqs-seg').length + ' hint=' + $('.qqs-fhint').length)
    ok($('.qqs-switch').length > 0, 'bool fields render as switches')
    // toggle a switch → savebar dirty
    const sw = $('.qqs-switch')[0]
    await act(async () => { sw.click() })
    ok(!!document.querySelector('.qqs-savebar.dirty'), 'savebar appears after change')
    ok(/1 项未保存/.test(document.querySelector('.qqs-phead .qqs-pill').textContent), 'header pill shows 1 unsaved')
    // click hint → must not disturb the field's control
    // ⚠️ 测试前提必须与真实 schema 一致（评审意见）：
    //    当前设置页里**只有 radio 字段带 hint**（outboundMode / busySendMode），
    //    bool 字段一个 hint 都没有 ⇒ 不存在「.qqs-frow-click 里有 .qqs-fhint」这种组合。
    //    radio 走 FieldRowV2 的 `.qqs-fstack` 分支（label / hint / ctl 上下排），
    //    所以这里改用 `.qqs-fstack .qqs-fhint` 做展开检查，并断言它不改变 radio 的选中值。
    const before = Object.keys(updates).length
    const hintInStack = Array.from($('.qqs-fstack .qqs-fhint'))[0]
    // 元素缺失本身就要判失败：否则误删 HintBlock 后这个断言被整个跳过，脚本仍然全绿
    ok(!!hintInStack, 'hint element exists (radio field renders .qqs-fhint inside .qqs-fstack)')
    if (hintInStack) {
      const stack = hintInStack.closest('.qqs-fstack')
      const checkedBefore = Array.from(stack.querySelectorAll('input[type=radio]')).map((r) => r.checked).join(',')
      const clampedBefore = hintInStack.classList.contains('qqs-clamp1')
      await act(async () => { hintInStack.click() })
      const checkedAfter = Array.from(stack.querySelectorAll('input[type=radio]')).map((r) => r.checked).join(',')
      ok(
        hintInStack.classList.contains('qqs-clamp1') !== clampedBefore && checkedBefore === checkedAfter,
        'tapping hint toggles expand and does not change the radio selection',
      )
    }
    // save
    await act(async () => { document.querySelector('.qqs-btn-primary').click() })
    for (let i = 0; i < 5; i++) await act(async () => { await tick() })
    ok(updates.length === 1 && Object.keys(updates[0].patch).length === 1, 'save posts exactly 1 patched field ' + JSON.stringify(updates[0] && updates[0].patch))
    ok(!document.querySelector('.qqs-savebar.dirty'), 'savebar no longer sticky after save')
    // search: semantic mode
    await act(async () => { Array.from($('.qqs-seg-opt')).find((x) => x.textContent === '语义' && x.closest('.qqs-search')).click() })
    const inp = document.querySelector('.qqs-search-inp')
    const setter = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, 'value').set
    await act(async () => { setter.call(inp, '回复太慢'); inp.dispatchEvent(new w.Event('input', { bubbles: true })) })
    ok($('.qqs-sembadge').length > 0, 'semantic search shows match badges (' + $('.qqs-sembadge').length + ')')
    await act(async () => { setter.call(inp, '鑫鑫鑫鑫'); inp.dispatchEvent(new w.Event('input', { bubbles: true })) })
    ok($('.qqs-gcard').length === 0, 'no-hit search shows empty state')
    // switch home tab
    await act(async () => { $('.qqs-htab')[2].click() })
    for (let i = 0; i < 5; i++) await act(async () => { await tick() })
    ok($('.qqs-htab.on')[0] === $('.qqs-htab')[2], 'home tab switch works (timers)')
    await act(async () => { $('.qqs-htab')[5].click() })
    for (let i = 0; i < 6; i++) await act(async () => { await tick() })
    ok(document.body.textContent.includes('指令面板（QQ 官方 /v2/panels）'), 'panels tab renders PanelsPage')
    await act(async () => { $('.qqs-htab')[6].click() })
    for (let i = 0; i < 8; i++) await act(async () => { await tick() })
    const xp = document.querySelector('.qqs-extpanel-host')
    ok(!!xp && xp.textContent.length > 0, 'entry A: 扩展 tab renders ExtPanel (' + (xp ? xp.textContent.replace(/\s+/g, ' ').slice(0, 60) : 'none') + ')')
    ok(w.localStorage.getItem('qqs-home-tab') === 'extpanel', 'entry A: tab persisted (dock button relies on this)')
  } else {
    ok(!v2css, 'v1: v2 stylesheet NOT injected')
    ok($('.qqs-gcard').length === 0 && $('.qqs-htab').length === 0, 'v1: no v2 classes')
    ok(!!document.querySelector('h2'), 'v1: legacy h2 title present')
    ok($('input[type=checkbox].qqs-switch').length === 0, 'v1: checkboxes stay plain')
  }
  // ★ 只过滤**测试工具自身**的已知警告。
  //   不要按组件名（如 TimersPage）过滤 —— 组件名会出现在诊断堆栈里，
  //   按名字过滤等于把这个组件的真实报错（NaN、key 缺失等）一起吞掉。
  const real = errors.filter((e) => !/act\(|not wrapped|ReactDOMTestUtils/.test(e))
  ok(real.length === 0, 'no React console errors' + (real.length ? ':\n   ' + real.slice(0, 5).join('\n   ') : ''))
  await act(async () => { root.unmount() })
  console.error = origErr
  setTimeout(() => process.exit(process.exitCode || 0), 50)
})().catch((e) => { console.log('FAIL exception', e && e.stack); process.exit(1) })
