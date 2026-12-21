#!/usr/bin/env node
'use strict';
/**
 * P1-0 冒烟测试与 60s 网络请求基准脚本（覆盖 SettingsPage + Dock，支持 v2 / v1）。
 *
 * 用法（需环境中可 require('jsdom') / 'react' / 'react-dom'，或通过 NODE_PATH 指定）：
 *   node docs/ui-polish/dock-smoke.cjs client/qqbot-settings.js        # v2
 *   node docs/ui-polish/dock-smoke.cjs client/qqbot-settings.js v1     # v1 回退
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const { JSDOM } = require('jsdom');
const React = require('react');
const ReactDOMClient = require('react-dom/client');

const bundlePath = path.resolve(process.argv[2] || 'client/qqbot-settings.js');
const mode = process.argv[3] === 'v1' ? 'v1' : 'v2';

function makeMockResponse(url, opts) {
  const pathOnly = String(url || '').split('?')[0].replace(/^\/+/, '');
  const method = (opts && opts.method) || 'GET';
  if (method === 'POST') return { ok: true };
  if (pathOnly.endsWith('/group/accounts')) {
    return { ok: true, groups: [{ gid: 'G1', name: '测试群', from: 'ledger', lastAt: Date.now() }] };
  }
  if (pathOnly.endsWith('/accounts')) {
    return { ok: true, instances: [{ ns: 'im-qqbot-2', appId: '1905515836', disabled: false, name: 'TestBot' }] };
  }
  if (pathOnly.endsWith('/visibility')) {
    return { ok: true, dock: {}, tools: {} };
  }
  if (pathOnly.endsWith('/group/join-summary')) {
    return { ok: true, items: [{ ns: 'im-qqbot-2', pending: 2 }] };
  }
  if (pathOnly.endsWith('/group/join_requests') || pathOnly.endsWith('/group/joins')) {
    return { ok: true, list: [{ member_openid: 'U1', username: 'Alice', apply_source: 'apply' }] };
  }
  if (pathOnly.endsWith('/group/target-groups')) {
    return { ok: true, groups: [{ id: 'tg1', name: '常用群', members: ['group:G1'] }] };
  }
  if (pathOnly.endsWith('/chat/history') || pathOnly.endsWith('/group/chat')) {
    return {
      ok: true,
      items: [
        { seq: 1, ts: Date.now() - 2000, role: 'user', sender: '主人', text: '你好' },
        { seq: 2, ts: Date.now() - 1000, role: 'assistant', sender: '鲸鱼娘', text: '在呢～' },
      ],
      hasMore: false,
    };
  }
  if (pathOnly.endsWith('/group/mute_state')) {
    return { ok: true, data: { members: [] } };
  }
  if (pathOnly.endsWith('/group/members_local') || pathOnly.endsWith('/group/mutes') || pathOnly.endsWith('/group/members')) {
    return { ok: true, members: [{ mid: 'U1', name: '群友A' }] };
  }
  if (pathOnly.endsWith('/known-chats')) {
    return { ok: true, chats: [{ scope: 'c2c', id: 'C1', name: '主人私聊', lastSeen: Date.now(), count: 3 }] };
  }
  if (pathOnly.endsWith('/group/broadcast/list')) {
    return { ok: true, tasks: [] };
  }
  if (pathOnly.endsWith('/panels/overview')) {
    return { ok: true, panels: [], total: 0, maxPanels: 20, menu: { version: 0, menu: { items: [] } } };
  }
  if (pathOnly.endsWith('/commands/list')) {
    return { ok: true, live: true, commands: [{ name: 'help', aliases: [], description: '帮助', usage: '/help', source: 'builtin', ownerOnly: false }] };
  }
  if (pathOnly.endsWith('/group/bot-state')) {
    return { ok: true, state: { member_role: 'admin', recv_msg_setting: 'only_mention', allow_proactive_msg: true, admin_permissions: [] } };
  }
  if (pathOnly.endsWith('/qun/status')) {
    return { ok: true, logged: false };
  }
  if (pathOnly.endsWith('/qun/poll')) {
    return { ok: true, logged: true, uin: '10086' };
  }
  if (pathOnly.endsWith('/approval/pending') || pathOnly.endsWith('/approvals/pending')) {
    return { ok: true, items: [] };
  }
  if (pathOnly.endsWith('/session-lookup') || pathOnly.endsWith('/lookup')) {
    return { ok: true, hits: [{ ns: 'im-qqbot-2', scope: 'group', peerId: 'G1', name: '测试群' }] };
  }
  if (pathOnly.endsWith('/read')) {
    return { ok: true, value: { appId: '1905515836' }, revision: 1 };
  }
  if (pathOnly.endsWith('/stickers')) {
    return { ok: true, items: [], stats: { total: 0 } };
  }
  if (pathOnly.endsWith('/schedules')) {
    return { ok: true, items: [] };
  }
  if (pathOnly.endsWith('/extensions')) {
    return { ok: true, builtin: [], packs: [] };
  }
  return { ok: true, items: [], groups: [], tasks: [] };
}

async function run() {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="settings-root"></div></body></html>', {
    url: 'http://127.0.0.1:3000/',
    pretendToBeVisual: true,
  });
  const win = dom.window;

  // 假定时器（支持主动步进 60s 测网络请求计数，同时自动触发 rAF / 0ms setTimeout）
  let fakeNow = Date.now();
  let nextTimerId = 1;
  const timers = new Map();

  function fakeSetTimeout(fn, delay) {
    const id = nextTimerId++;
    timers.set(id, { id, fn, interval: null, nextAt: fakeNow + Math.max(0, Number(delay) || 0) });
    return id;
  }
  function fakeSetInterval(fn, delay) {
    const id = nextTimerId++;
    const ms = Math.max(10, Number(delay) || 10);
    timers.set(id, { id, fn, interval: ms, nextAt: fakeNow + ms });
    return id;
  }
  function fakeClearTimer(id) {
    timers.delete(id);
  }
  async function flushMicrotasks(rounds = 8) {
    for (let i = 0; i < rounds; i++) {
      await new Promise((r) => setImmediate(r));
    }
  }
  async function advanceFakeTime(ms) {
    const target = fakeNow + ms;
    let guard = 0;
    while (guard++ < 5000) {
      let due = null;
      for (const t of timers.values()) {
        if (t.nextAt <= target && (!due || t.nextAt < due.nextAt)) due = t;
      }
      if (!due) break;
      fakeNow = due.nextAt;
      if (due.interval != null) {
        due.nextAt = fakeNow + due.interval;
      } else {
        timers.delete(due.id);
      }
      try { due.fn(); } catch (err) {
        console.error('[smoke] timer callback threw:', err);
        throw err;
      }
      await flushMicrotasks(3);
    }
    fakeNow = target;
  }

  // 全局环境注入
  const FakeDate = class extends Date {
    constructor(...args) {
      if (args.length === 0) super(fakeNow);
      else super(...args);
    }
    static now() { return fakeNow; }
  };

  win.localStorage.setItem('qqs-debug', '1');
  if (mode === 'v1') win.localStorage.setItem('qqs-ui-v2', '0');
  else win.localStorage.removeItem('qqs-ui-v2');

  let fetchOverride = null;
  win.fetch = function (url, opts) {
    if (fetchOverride) return fetchOverride(url, opts);
    const data = makeMockResponse(url, opts);
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(data),
      text: () => Promise.resolve(JSON.stringify(data)),
    });
  };
  win.matchMedia = (q) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  win.requestAnimationFrame = (fn) => fakeSetTimeout(() => fn(fakeNow), 16);
  win.cancelAnimationFrame = fakeClearTimer;
  win.setTimeout = fakeSetTimeout;
  win.clearTimeout = fakeClearTimer;
  win.setInterval = fakeSetInterval;
  win.clearInterval = fakeClearTimer;
  win.Date = FakeDate;
  win.EventSource = class { close() {} addEventListener() {} };

  let loadedFactory = null;
  win.__ModuleLoader__ = {
    load(def) { loadedFactory = def.factory; },
  };

  const sandbox = {
    window: win,
    document: win.document,
    localStorage: win.localStorage,
    fetch: (...a) => win.fetch(...a),
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimer,
    setInterval: fakeSetInterval,
    clearInterval: fakeClearTimer,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    Date: FakeDate,
    console,
    navigator: win.navigator,
    EventSource: win.EventSource,
    CustomEvent: win.CustomEvent,
    MouseEvent: win.MouseEvent,
    Event: win.Event,
    MutationObserver: win.MutationObserver,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    URL,
    URLSearchParams,
  };
  vm.createContext(sandbox);
  const code = fs.readFileSync(bundlePath, 'utf8');
  vm.runInContext(code, sandbox, { filename: bundlePath });
  assert.ok(typeof loadedFactory === 'function', 'module factory loaded');

  const mod = loadedFactory((id) => {
    if (id === 'react') return React;
    throw new Error('unexpected require: ' + id);
  });
  assert.ok(typeof mod.apply === 'function', 'exports.apply exists');

  const registeredSlots = new Map();
  const fakeCtx = {
    slots: {
      inject(key, cb) {
        const reg = cb();
        registeredSlots.set(key, reg);
        return () => registeredSlots.delete(key);
      },
      register(meta, comp) { return { meta, comp }; },
    },
    sessions: {
      list: {
        getSnapshot() {
          return { current: 'sess-smoke-1', byId: { 'sess-smoke-1': { id: 'sess-smoke-1', cwd: 'D:/work' } } };
        },
        subscribe() { return () => {}; },
      },
    },
    get(name) {
      if (name === 'sessions') return fakeCtx.sessions;
      return null;
    },
  };

  mod.apply(fakeCtx);
  await flushMicrotasks(10);

  // 1. 校验 settings.section slot 已注册，并验证 React 组件挂载无异常（v2 注入 #qqs-ui-v2-css，v1 不注入）
  assert.ok(registeredSlots.has('settings.section'), 'settings.section registered');
  const secReg = registeredSlots.get('settings.section');
  assert.ok(secReg && typeof secReg.comp === 'function', 'settings.section component is a function');
  const prevGlobalWin = global.window, prevGlobalDoc = global.document;
  global.window = win; global.document = win.document;
  const settingsRootEl = win.document.getElementById('settings-root');
  const rRoot = ReactDOMClient.createRoot(settingsRootEl);
  rRoot.render(React.createElement(secReg.comp, {}));
  await flushMicrotasks(12);
  assert.ok(settingsRootEl.innerHTML.trim().length > 0, 'SettingsPage mounted non-empty DOM');
  const v2StyleEl = win.document.getElementById('qqs-ui-v2-css');
  if (mode === 'v2') {
    assert.ok(v2StyleEl && v2StyleEl.textContent.includes('.qqs-dt'), 'v2 style injected with P1-6 .qqs-dt');
    assert.ok(v2StyleEl.textContent.includes('.qqs-sheet'), 'v2 style injected with P1-6 .qqs-sheet');
    assert.ok(v2StyleEl.textContent.includes('.qqs-2col'), 'v2 style injected with P1-6 .qqs-2col');
    assert.ok(v2StyleEl.textContent.includes('.qqs-state'), 'v2 style injected with P1-2 .qqs-state');
    assert.ok(v2StyleEl.textContent.includes('--qqs-kb'), 'v2 style injected with P1-5 --qqs-kb');
    assert.ok(v2StyleEl.textContent.includes('@container (min-width:600px)'), 'v2 style injected with P2-6 container query');
    const hideIdx = v2StyleEl.textContent.indexOf('#qqs-dock-panel .dk-chat-side{display:none}');
    const cqIdx = v2StyleEl.textContent.indexOf('@container (min-width:600px)');
    assert.ok(hideIdx >= 0 && cqIdx > hideIdx, 'P2-6 .dk-chat-side{display:none} exists and precedes @container rule');
    assert.ok(v2StyleEl.textContent.includes('#qqs-dock-panel.dk-full .dk-pane[data-pane="chat"]:not([hidden]){display:grid;'), 'P2-6 fullscreen @container rule explicitly restores display:grid');
    assert.ok(v2StyleEl.textContent.includes('#qqs-dock-panel .dk-vrow>.dk-item{min-height:0;height:100%'), 'P2-1 virtual row .dk-item clamps height to rowH on touch/desktop');
    assert.ok(v2StyleEl.textContent.includes('.qqs-selbar') && v2StyleEl.textContent.includes('.qqs-tip'), 'v2 style injected with P2-5 .qqs-selbar & .qqs-tip');
  } else {
    assert.equal(v2StyleEl, null, 'v1 mode does NOT inject #qqs-ui-v2-css');
  }
  rRoot.unmount();
  await flushMicrotasks(4);
  global.window = prevGlobalWin; global.document = prevGlobalDoc;

  // 2. 校验 __qqsDockTest & __qqsNet 已就绪
  const dock = win.__qqsDockTest;
  const net = win.__qqsNet;
  assert.ok(dock && typeof dock.open === 'function', '__qqsDockTest ready');
  assert.ok(net && typeof net.dump === 'function', '__qqsNet ready');

  // 3. 测「dock 关闭 60 秒」网络计数
  net.reset();
  await advanceFakeTime(60_000);
  const closedNet = net.dump();
  const closedTotal = net.total();

  // 4. 打开 dock，逐页签切换冒烟 + 校验群列表夹具实际生效（G1）+ scrollTop 保留
  net.reset();
  dock.open();
  await advanceFakeTime(50);
  const panel = dock.panel();
  assert.ok(panel, 'dock panel created');
  assert.ok(dock.state().groups.some((g) => g.gid === 'G1'), 'group/accounts fixture loaded G1 into state.groups');

  const tabs = ['chat', 'roster', 'join', 'mute', 'out', 'session', 'send', 'broadcast', 'card', 'bp'];
  const tabResults = [];
  for (const t of tabs) {
    dock.tab(t);
    await advanceFakeTime(30);
    const body = panel.querySelector('.dk-b');
    assert.ok(body && body.innerHTML.trim().length > 0, `tab "${t}" rendered non-empty .dk-b`);
    if (t === 'mute') {
      assert.ok(panel.querySelector('[data-hsub="kick"]'), 'mute tab renders hammer sub-tabs');
      assert.ok(panel.querySelector('#dk-refresh-mute'), 'mute tab renders #dk-refresh-mute');
    }
    // 同页签重绘保留 scrollTop（v2 特性，v1 也不抛错）
    body.scrollTop = 120;
    dock.paint();
    await advanceFakeTime(20);
    const bodyAfter = panel.querySelector('.dk-b');
    const kept = bodyAfter ? bodyAfter.scrollTop : -1;
    tabResults.push(`${t}:PASS(scroll=${kept})`);
  }

  // 4b. 回归校验：锤子「群成员信息(kick)」扫码轮询 dock:qun-poll 实际发出 qun/poll 并自动登录；离开再切回可恢复等待中的扫码轮询
  if (typeof dock.startQunPoll === 'function') {
    const stQ = dock.state();
    stQ.tab = 'mute';
    stQ.hammerSub = 'kick';
    stQ.qunLogged = false;
    stQ.qunQr = true;
    stQ.qunQrNs = stQ.ns || '';
    dock.paint();
    assert.equal(dock.ticker.has('dock:qun-poll'), true, 'entering mute/kick with pending QR starts/resumes dock:qun-poll');
    // 切到禁言再切回 kick → 离开停止，切回自动恢复
    stQ.hammerSub = 'mute';
    dock.paint();
    assert.equal(dock.ticker.has('dock:qun-poll'), false, 'leaving kick stops dock:qun-poll');
    stQ.hammerSub = 'kick';
    dock.paint();
    assert.equal(dock.ticker.has('dock:qun-poll'), true, 'returning to kick resumes dock:qun-poll');
    fetchOverride = (url) => {
      const u = String(url || '');
      if (u.includes('qun/poll') || u.includes('qun/status')) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, logged: true, uin: '10086', groups: [] }) });
      }
      const data = makeMockResponse(url);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    net.reset();
    await advanceFakeTime(3500);
    fetchOverride = null;
    assert.ok((net.dump()['api/qqbot-settings/qun/poll'] || 0) >= 1, 'dock:qun-poll fires qun/poll on mute/kick');
    assert.equal(stQ.qunLogged, true, 'dock:qun-poll transitions to logged=true');
    assert.equal(dock.ticker.has('dock:qun-poll'), false, 'dock:qun-poll self-removes after login');
  }

  // 4c. 回归校验：dock:broadcast 后台推进时在 chat 页签不替换聊天 DOM；在 roster 页签纯 DOM 同步保留草稿文本框与正文；任务完成后自动摘除
  if (typeof dock.startBroadcastAdvance === 'function') {
    const stB = dock.state();
    const bcTid = 'dock:broadcast:' + (stB.ns || 'default');
    stB.bcTasks = [{ task_id: 't1', state: 'sending', targets: [], results: {}, payload: { content: 'hi' } }];
    dock.tab('chat');
    await advanceFakeTime(30);
    const chatBoxBefore = panel.querySelector('#dk-chat-box');
    assert.ok(chatBoxBefore, '#dk-chat-box exists before broadcast advance');
    net.reset();
    dock.startBroadcastAdvance();
    await advanceFakeTime(4500);
    assert.ok((net.dump()['api/qqbot-settings/group/broadcast/list'] || 0) >= 1, 'dock:broadcast advances active task');
    assert.equal(panel.querySelector('#dk-chat-box'), chatBoxBefore, 'dock:broadcast does NOT replace #dk-chat-box DOM');
    assert.equal(net.dump()['api/qqbot-settings/chat/history'] || 0, 0, 'dock:broadcast does NOT trigger chat/history');
    assert.equal(dock.ticker.has(bcTid), false, 'dock:broadcast self-removes once tasks finish');

    // 在 roster 页签开着第二批草稿时，后台推进任务进度只能纯 DOM 更新 #dk-bc-tasks，不得重建 #dk-bc-text
    let bcStep = 0;
    fetchOverride = (url) => {
      if (String(url).includes('group/broadcast/list')) {
        bcStep++;
        const done = !String(url).includes('noadvance=1');
        return Promise.resolve({
          ok: true, status: 200,
          json: () => Promise.resolve({
            ok: true,
            tasks: [{ task_id: 't2', state: done ? 'done' : 'sending', targets: [{ scope: 'group', peerId: 'G1', name: '测试群' }], results: done ? { G1: { ok: true } } : {}, payload: { content: 'batch1' } }],
          }),
        });
      }
      const data = makeMockResponse(url);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    stB.bcDraft = { targets: [{ scope: 'group', peerId: 'G1', name: '测试群' }], text: '' };
    stB.bcTasks = [{ task_id: 't2', state: 'sending', targets: [{ scope: 'group', peerId: 'G1', name: '测试群' }], results: {}, payload: { content: 'batch1' } }];
    dock.tab('roster');
    await advanceFakeTime(30);
    const draftElBefore = panel.querySelector('#dk-bc-text');
    assert.ok(draftElBefore, '#dk-bc-text exists on roster tab');
    draftElBefore.value = '正在输入的第二批草稿';
    dock.startBroadcastAdvance();
    await advanceFakeTime(4500);
    fetchOverride = null;
    assert.ok(bcStep >= 1, 'broadcast advance request fired');
    assert.equal(panel.querySelector('#dk-bc-text'), draftElBefore, 'broadcast progress sync preserves #dk-bc-text DOM node');
    assert.equal(draftElBefore.value, '正在输入的第二批草稿', 'broadcast progress sync preserves typed draft text');
    assert.ok(panel.querySelector('#dk-bc-tasks').textContent.includes('已完成'), 'broadcast task list updated in place');
    // 局部同步后，任务区内的 [data-bcrecall1] 撤回按钮仍可触发 POST group/broadcast/recall
    const recallBtn = panel.querySelector('#dk-bc-tasks [data-bcrecall1]');
    assert.ok(recallBtn, 'recall button rendered inside #dk-bc-tasks after in-place sync');
    net.reset();
    recallBtn.click();
    await flushMicrotasks(8);
    assert.ok((net.dump()['api/qqbot-settings/group/broadcast/recall'] || 0) >= 1, 'delegated [data-bcrecall1] works after syncBroadcastTasksDom');

    // 回归：已有历史 done 任务时确认新一轮广播（先异步 loadBroadcastTasks 再同步 startBroadcastAdvance），
    // 新快照返回 sending 后必须由 loadBroadcastTasks 补启轮询且保持纯 DOM 局部同步（不重绘整块）
    if (typeof dock.loadBroadcastTasks === 'function') {
      stB.bcDraft = null;
      stB.bcTasks = [{ task_id: 'old-done', state: 'done', targets: [{ scope: 'group', peerId: 'G1', name: '测试群' }], results: { G1: { ok: true } }, payload: { content: 'old' } }];
      stB.bcTasksNs = stB.ns || '';
      dock.tab('broadcast');
      await advanceFakeTime(30);
      assert.equal(dock.ticker.has(bcTid), false, 'done-only history keeps broadcast ticker idle');
      const tasksBoxBefore = panel.querySelector('#dk-bc-tasks');
      assert.ok(tasksBoxBefore, '#dk-bc-tasks exists before new broadcast confirmation');
      let resolveNewSnap;
      fetchOverride = (url) => {
        if (String(url).includes('group/broadcast/list')) {
          return new Promise((res) => {
            resolveNewSnap = () => res({
              ok: true, status: 200,
              json: () => Promise.resolve({
                ok: true,
                tasks: [
                  { task_id: 't3', state: 'sending', targets: [{ scope: 'group', peerId: 'G1', name: '测试群' }], results: {}, payload: { content: 'batch2' } },
                  { task_id: 'old-done', state: 'done', targets: [{ scope: 'group', peerId: 'G1', name: '测试群' }], results: { G1: { ok: true } }, payload: { content: 'old' } },
                ],
              }),
            });
          });
        }
        const data = makeMockResponse(url);
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
      };
      const pLoadNew = dock.loadBroadcastTasks(true);
      dock.startBroadcastAdvance();
      assert.equal(dock.ticker.has(bcTid), false, 'sync startBroadcastAdvance skips while snapshot still only has done');
      resolveNewSnap();
      await pLoadNew;
      assert.equal(dock.ticker.has(bcTid), true, 'loadBroadcastTasks starts ticker once active snapshot arrives');
      assert.equal(panel.querySelector('#dk-bc-tasks'), tasksBoxBefore, 'active snapshot syncs #dk-bc-tasks in place without repainting whole body');
      assert.ok(tasksBoxBefore.textContent.includes('batch2'), '#dk-bc-tasks reflects new active batch');
      fetchOverride = null;
      dock.ticker.remove(bcTid);
    }
    stB.bcDraft = null; stB.bcTasks = [];
  }

  // 5. 测「dock 打开停留 60 秒」网络计数
  dock.tab('chat');
  await advanceFakeTime(30);
  net.reset();
  await advanceFakeTime(60_000);
  const openNet = net.dump();
  const openTotal = net.total();

  // 5b. P1-2：请求合并 + 缓存 + POST 失效 + 500/401/network 三类 stateBox 区分
  if (typeof dock.apiR === 'function') {
    dock.apiClearCache();
    net.reset();
    const [a1, a2] = await Promise.all([dock.apiR('accounts'), dock.apiR('accounts')]);
    assert.equal(a1.ok, true, 'apiR accounts #1 ok');
    assert.equal(a2.ok, true, 'apiR accounts #2 ok');
    const a3 = await dock.apiR('accounts');
    assert.equal(a3.ok, true, 'apiR accounts cached ok');
    assert.equal(net.dump()['api/qqbot-settings/accounts'], 1, 'inflight dedup + TTL cache = 1 fetch');
    await dock.apiPost('accounts', { noop: 1 });
    await dock.apiR('accounts');
    assert.equal(net.dump()['api/qqbot-settings/accounts'], 3, 'POST invalidates cache (1 GET + 1 POST + 1 GET)');

    // 回归：apiClearCache() 必须作废未登记在 _epoch 里的首轮在途 GET
    let resolveVis;
    let visCalls = 0;
    fetchOverride = (url) => {
      if (String(url).includes('visibility')) {
        visCalls++;
        if (visCalls === 1) {
          return new Promise((res) => { resolveVis = () => res({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, v: 'old' }) }); });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, v: 'new' }) });
      }
      const data = makeMockResponse(url);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    const pOldVis = dock.apiR('visibility');
    dock.apiClearCache();
    resolveVis();
    await pOldVis;
    const pNewVis = await dock.apiR('visibility');
    assert.equal(visCalls, 2, 'apiClearCache prevents unrecorded-root in-flight GET from poisoning cache');
    assert.equal(pNewVis.data.v, 'new', 'fresh visibility fetched after apiClearCache');

    // 回归：写操作后立刻 GET 不得复用写前在途 Promise；且 HTTP 200 ok:false 不入缓存
    let resolvePreWrite;
    let memCalls = 0;
    fetchOverride = (url, opts) => {
      const u = String(url || '');
      if (opts && opts.method === 'POST') return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
      if (u.includes('group/members_local')) {
        memCalls++;
        if (memCalls === 1) {
          return new Promise((res) => { resolvePreWrite = () => res({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, members: [{ mid: 'OLD' }] }) }); });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, members: [{ mid: 'NEW' }] }) });
      }
      if (u.includes('qun/members')) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: false, error: 'cookie expired' }) });
      }
      const data = makeMockResponse(url);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    const pPre = dock.apiR('group/members_local', 'gid=G1');
    const pPost = dock.apiPost('group/mute', { gid: 'G1' });
    const pAfter = dock.apiR('group/members_local', 'gid=G1', { ttl: 0 });
    assert.notEqual(pPre, pAfter, 'post-write GET must NOT join pre-write in-flight promise');
    resolvePreWrite();
    const [rPre, , rAfter] = await Promise.all([pPre, pPost, pAfter]);
    assert.equal(rPre.data.members[0].mid, 'OLD');
    assert.equal(rAfter.data.members[0].mid, 'NEW');
    net.reset();
    await dock.apiR('qun/members', 'gc=1');
    await dock.apiR('qun/members', 'gc=1');
    assert.equal(net.dump()['api/qqbot-settings/qun/members'], 2, 'HTTP 200 ok:false must NOT be cached');

    // 回归：独立验证 POST 结算后的二次失效 —— POST 未完成期间写入缓存的 OLD，在 POST 结算后必须重新拉取 NEW
    let resolvePendingPost;
    let tgCalls = 0;
    fetchOverride = (url, opts) => {
      const u = String(url || '');
      if (opts && opts.method === 'POST' && u.includes('group/target-groups')) {
        return new Promise((res) => { resolvePendingPost = () => res({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) }); });
      }
      if (u.includes('group/target-groups')) {
        tgCalls++;
        const ver = tgCalls === 1 ? 'OLD' : 'NEW';
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, groups: [{ id: ver, name: ver, members: [] }] }) });
      }
      const data = makeMockResponse(url);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    dock.apiClearCache();
    const pPendingPost = dock.apiPost('group/target-groups', { groups: [] });
    const rDuringPost = await dock.apiR('group/target-groups', 'ns=im-qqbot-2');
    assert.equal(rDuringPost.data.groups[0].id, 'OLD', 'GET during pending POST receives OLD');
    resolvePendingPost();
    await pPendingPost;
    const rAfterPost = await dock.apiR('group/target-groups', 'ns=im-qqbot-2');
    assert.equal(tgCalls, 2, 'POST settle invalidates cache populated during in-flight POST');
    assert.equal(rAfterPost.data.groups[0].id, 'NEW', 'GET after POST settle fetches NEW');
    fetchOverride = null;

    // 回归：HTTP 200 业务失败 { ok: false, error } 显示错误态而非空列表
    const stBiz = dock.state();
    stBiz.ns = 'im-qqbot-2'; stBiz.gid = 'G1';
    dock.tab('join');
    fetchOverride = (url) => {
      if (String(url).includes('group/join_requests')) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: false, error: 'qq api denied' }) });
      }
      const data = makeMockResponse(url);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    dock.loadJoins(true);
    await flushMicrotasks(8);
    assert.ok(stBiz.joinsErrObj && stBiz.joinsErrObj.err === 'server' && stBiz.joinsErrObj.biz === true, 'HTTP 200 ok:false sets biz server joinsErrObj');
    if (mode === 'v2') {
      const boxBiz = panel.querySelector('#dk-join-list .qqs-state[data-kind="server"]');
      assert.ok(boxBiz, 'v2 HTTP 200 ok:false renders server stateBox');
      assert.ok(!boxBiz.textContent.includes('（200）'), 'biz error title does not show misleading (200)');
      assert.ok(boxBiz.textContent.includes('qq api denied'), 'biz error shows server message');
    }
    fetchOverride = null;

    // 回归：loadJoins 切群后旧请求失败不得覆盖新群成功列表
    let resolveJoinA;
    const stJ = dock.state();
    stJ.ns = 'im-qqbot-2';
    dock.tab('join');
    fetchOverride = (url) => {
      const u = String(url || '');
      if (u.includes('gid=GA')) {
        return new Promise((res) => { resolveJoinA = () => res({ ok: false, status: 500, json: () => Promise.resolve({ error: 'old-fail' }) }); });
      }
      if (u.includes('gid=GB')) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, list: [{ member_openid: 'UB', username: 'Bob', apply_source: 'apply' }] }) });
      }
      const data = makeMockResponse(url);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    stJ.gid = 'GA';
    dock.loadJoins(true);
    stJ.gid = 'GB';
    dock.loadJoins(true);
    await flushMicrotasks(8);
    resolveJoinA();
    await flushMicrotasks(8);
    assert.equal(stJ.joinsErrObj, null, 'stale group A error ignored after group B succeeded');
    assert.equal(stJ.joins.length, 1, 'group B joins preserved');
    assert.equal(stJ.joins[0].username, 'Bob');
    fetchOverride = null;

    // 500 → chat server error; 401 → join auth error; reject → mute network error
    const st = dock.state();
    st.ns = 'im-qqbot-2';
    st.gid = 'G1';
    st.sendScope = 'group';
    fetchOverride = (url) => {
      const u = String(url || '');
      if (u.includes('chat/history')) {
        return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ error: 'boom' }) });
      }
      if (u.includes('group/join_requests')) {
        return Promise.resolve({ ok: false, status: 401, json: () => Promise.resolve({ error: 'unauth' }) });
      }
      if (u.includes('group/mute_state')) {
        return Promise.reject(new Error('offline'));
      }
      const data = makeMockResponse(url);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    dock.tab('chat');
    st.chatItems = []; st.chatBusy = '';
    dock.loadChat(true);
    await flushMicrotasks(8);
    const chatBox = panel.querySelector('#dk-chat-box');
    if (mode === 'v2') {
      assert.ok(chatBox && chatBox.querySelector('.qqs-state[data-kind="server"]'), 'v2 chat 500 renders server stateBox');
      assert.ok(chatBox.querySelector('[data-act="copy-err"]'), 'v2 chat 500 has copy-err button');
    } else {
      assert.ok(chatBox && chatBox.querySelector('.dk-empty'), 'v1 chat 500 falls back to .dk-empty');
    }

    dock.tab('join');
    dock.loadJoins(true);
    await flushMicrotasks(8);
    const joinBox = panel.querySelector('#dk-join-list');
    if (mode === 'v2') {
      assert.ok(joinBox && joinBox.querySelector('.qqs-state[data-kind="auth"]'), 'v2 join 401 renders auth stateBox');
      assert.ok(joinBox.querySelector('[data-act="reload"]'), 'v2 join 401 has reload button');
    } else {
      assert.ok(joinBox && joinBox.querySelector('.dk-empty'), 'v1 join 401 falls back to .dk-empty');
    }

    dock.tab('mute');
    st.hammerSub = 'mute';
    dock.loadMutes(true);
    await flushMicrotasks(8);
    const muteBox = panel.querySelector('#dk-mute-list');
    if (mode === 'v2') {
      assert.ok(muteBox && muteBox.querySelector('.qqs-state[data-kind="network"]'), 'v2 mute reject renders network stateBox');
      assert.ok(muteBox.querySelector('[data-act="retry"]'), 'v2 mute reject has retry button');
    } else {
      assert.ok(muteBox && muteBox.querySelector('.dk-empty'), 'v1 mute reject falls back to .dk-empty');
    }
    fetchOverride = null;
  }

  // 5c. P1-4：聊天长列表按 seq 分组裁剪（≤ 500 + 2）、chatOldest 同步更新与图片委托
  if (typeof dock.trimChatBySeq === 'function') {
    // 同 seq 多行不可被拆开
    const grouped = [];
    for (let s = 1; s <= 102; s++) {
      for (let k = 0; k < 5; k++) grouped.push({ seq: s, time: s * 1000 + k, dir: 'in', sender: 'U', text: `m-${s}-${k}` });
    }
    const tNew = dock.trimChatBySeq(grouped, 500, 'newest');
    assert.equal(tNew.trimmed, true, 'trim newest triggered');
    assert.ok(tNew.items.length <= 500, 'trim newest <= 500');
    const lastSeq = tNew.items[tNew.items.length - 1].seq;
    assert.equal(tNew.items.filter((x) => x.seq === lastSeq).length, 5, 'boundary seq group kept intact (newest)');

    const tOld = dock.trimChatBySeq(grouped, 500, 'oldest');
    assert.equal(tOld.trimmed, true, 'trim oldest triggered');
    assert.ok(tOld.items.length <= 500, 'trim oldest <= 500');
    const firstSeq = tOld.items[0].seq;
    assert.equal(tOld.items.filter((x) => x.seq === firstSeq).length, 5, 'boundary seq group kept intact (oldest)');

    // 模拟 2000 条消息分页上翻 + 下滑续拉
    const st = dock.state();
    st.ns = 'im-qqbot-2'; st.gid = 'G1'; st.sendScope = 'group';
    const all2000 = Array.from({ length: 2000 }, (_, i) => ({
      seq: i + 1, time: 1700000000000 + (i + 1) * 1000, dir: i % 2 ? 'out' : 'in', sender: 'U', text: 'msg #' + (i + 1),
    }));
    fetchOverride = (url) => {
      const u = String(url || '');
      if (u.includes('chat/history')) {
        const qs = new URLSearchParams(u.split('?')[1] || '');
        const beforeSeq = Number(qs.get('beforeSeq') || 0);
        const afterSeq = Number(qs.get('afterSeq') || 0);
        let slice;
        let hasMore = false;
        if (beforeSeq > 0) {
          const older = all2000.filter((x) => x.seq < beforeSeq);
          slice = older.slice(-150);
          hasMore = older.length > slice.length;
        } else if (afterSeq > 0) {
          const newer = all2000.filter((x) => x.seq > afterSeq);
          slice = newer.slice(0, 100);
          hasMore = newer.length > slice.length;
        } else {
          slice = all2000.slice(-500);
          hasMore = true;
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, items: slice, hasMore }) });
      }
      const data = makeMockResponse(url);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    dock.tab('chat');
    st.chatItems = []; st.chatBusy = '';
    dock.loadChat(true);
    await flushMicrotasks(8);
    const chatBox2 = panel.querySelector('#dk-chat-box');
    assert.ok(chatBox2 && chatBox2.children.length <= 502, `initial chat DOM children <= 502 (got ${chatBox2 && chatBox2.children.length})`);
    // 连续上翻 3 次
    for (let p = 0; p < 3; p++) {
      dock.loadChat(false);
      await flushMicrotasks(8);
    }
    assert.ok(chatBox2.children.length <= 502, `after paging up, chat DOM children <= 502 (got ${chatBox2.children.length})`);
    assert.equal(st.chatHasNewer, true, 'chatHasNewer set after trimming newest end');
    // 回归：不在底部且 chatHasNewer 已为 true 时，loadChatNewer 不得裁剪或拽回底部
    const oldestBeforeMid = st.chatOldest;
    const lastSeqBeforeMid = st.chatItems[st.chatItems.length - 1].seq;
    Object.defineProperty(chatBox2, 'scrollHeight', { configurable: true, value: 5000 });
    Object.defineProperty(chatBox2, 'clientHeight', { configurable: true, value: 300 });
    chatBox2.scrollTop = 1000;
    dock.loadChatNewer();
    await flushMicrotasks(8);
    assert.equal(st.chatOldest, oldestBeforeMid, 'not-at-bottom loadChatNewer keeps chatOldest intact');
    assert.equal(st.chatItems[st.chatItems.length - 1].seq, lastSeqBeforeMid, 'not-at-bottom loadChatNewer keeps items intact');
    assert.equal(chatBox2.scrollTop, 1000, 'not-at-bottom loadChatNewer preserves scrollTop');
    // 回到顶部→滑到底部再触发 loadChatNewer，验证从最旧端裁剪并推进 chatOldest 和尾部 seq
    chatBox2.scrollTop = 4700;
    dock.loadChatNewer();
    await flushMicrotasks(8);
    assert.ok(st.chatItems.length <= 500, 'chatItems <= 500 after loadChatNewer');
    assert.equal(st.chatOldest, st.chatItems[0].seq, 'chatOldest updated to first retained seq');
    assert.ok(st.chatOldest > oldestBeforeMid, `at-bottom loadChatNewer advances chatOldest (${oldestBeforeMid} -> ${st.chatOldest})`);
    assert.ok(st.chatItems[st.chatItems.length - 1].seq > lastSeqBeforeMid, 'at-bottom loadChatNewer advances tail seq');
    fetchOverride = null;
  }

  // 5d. P1-5：软键盘避让 visualViewport (--qqs-kb) 与抽屉拖拽条 (.dk-grip)
  if (typeof dock.onVV === 'function') {
    const origVV = win.visualViewport;
    win.innerHeight = 800;
    win.visualViewport = { height: 500, offsetTop: 0, scale: 1, addEventListener() {}, removeEventListener() {} };
    dock.onVV();
    assert.equal(panel.style.getPropertyValue('--qqs-kb'), '300px', 'onVV sets --qqs-kb = 300px');
    // 回归：双指缩放（scale !== 1）不得误判为软键盘
    win.visualViewport = { height: 500, offsetTop: 0, scale: 1.8, addEventListener() {}, removeEventListener() {} };
    dock.onVV();
    assert.equal(panel.style.getPropertyValue('--qqs-kb'), '0px', 'onVV ignores pinch-zoom scale > 1');
    win.visualViewport = { height: 800, offsetTop: 0, scale: 1, addEventListener() {}, removeEventListener() {} };
    dock.onVV();
    assert.equal(panel.style.getPropertyValue('--qqs-kb'), '0px', 'onVV resets --qqs-kb = 0px');
    win.visualViewport = origVV;

    const grip = panel.querySelector('.dk-grip');
    if (mode === 'v2') {
      assert.ok(grip, 'v2 dock head has .dk-grip');
      // 模拟下拉 80px → 不关闭且回弹 0px
      const mkEv = (type, y) => { const e = new win.Event(type, { bubbles: true }); e.clientY = y; e.pointerId = 1; e.button = 0; return e; };
      grip.dispatchEvent(mkEv('pointerdown', 100));
      grip.dispatchEvent(mkEv('pointermove', 180));
      assert.equal(panel.style.getPropertyValue('--qqs-sheet-dy'), '80px', 'grip tracks drag dy');
      grip.dispatchEvent(mkEv('pointerup', 180));
      assert.equal(dock.isOpen(), true, 'drag <= 120px keeps dock open');
      assert.equal(panel.style.getPropertyValue('--qqs-sheet-dy'), '0px', 'drag <= 120px snaps back');
      // 模拟下拉 150px → 关闭面板
      grip.dispatchEvent(mkEv('pointerdown', 100));
      grip.dispatchEvent(mkEv('pointermove', 250));
      grip.dispatchEvent(mkEv('pointerup', 250));
      assert.equal(dock.isOpen(), false, 'drag > 120px closes dock');
      dock.open();
      await advanceFakeTime(20);
    } else {
      assert.equal(grip, null, 'v1 dock head has no .dk-grip');
    }
  }

  // 5e. P2 回归测试（P2-2 局部更新 / P2-1 成员窗口化 / P2-6 宽面板聊天双栏 / P2-5 触控长按提示）
  {
    // P2-2 ①：同一事件循环连续调用 10 次 schedulePaint()，paintBodyNow 只执行 1 次
    dock.tab('chat');
    await flushMicrotasks(4);
    const cntBefore = dock.paintCount();
    for (let i = 0; i < 10; i++) dock.schedulePaint();
    await flushMicrotasks(4);
    assert.equal(dock.paintCount() - cntBefore, 1, 'P2-2: 10 synchronous schedulePaint calls coalesce into 1 paintBodyNow');

    // P2-2 ②：独立 pane 切换保留 chat 输入框节点与未发文字，且隐藏 pane 不产生重复 id
    const chatInputBefore = panel.querySelector('#dk-chat-input');
    assert.ok(chatInputBefore, 'P2-2: #dk-chat-input exists on chat pane');
    chatInputBefore.value = '半截未发草稿';
    chatInputBefore.dispatchEvent(new win.Event('input', { bubbles: true }));
    const rosterBtn = panel.querySelector('.dk-tab button[data-t="roster"]');
    assert.ok(rosterBtn, 'P2-2: roster tab button exists');
    rosterBtn.click();
    await flushMicrotasks(4);
    const sendBtn = panel.querySelector('.dk-tab button[data-t="send"]');
    if (sendBtn) { sendBtn.click(); await flushMicrotasks(4); }
    const chatBtn = panel.querySelector('.dk-tab button[data-t="chat"]');
    chatBtn.click();
    await flushMicrotasks(4);
    const chatInputAfter = panel.querySelector('#dk-chat-input');
    assert.equal(chatInputAfter, chatInputBefore, 'P2-2: switching chat -> roster -> send -> chat preserves #dk-chat-input DOM node');
    assert.equal(chatInputAfter.value, '半截未发草稿', 'P2-2: switching tabs preserves typed chat draft');
    // 全文档无重复 id（隐藏 pane 已摘除 id 到 data-stash-id）
    const seenIds = new Set();
    const dupIds = [];
    win.document.querySelectorAll('[id]').forEach((el) => {
      if (seenIds.has(el.id)) dupIds.push(el.id);
      seenIds.add(el.id);
    });
    assert.deepEqual(dupIds, [], 'P2-2: zero duplicate id attributes across mounted panes');

    // P2-2 ③：qqs-dock-pane='0' 回退开关可用
    win.localStorage.setItem('qqs-dock-pane', '0');
    dock.paint();
    assert.equal(panel.querySelector('.dk-panes-host'), null, 'P2-2: qqs-dock-pane=0 falls back to single container');
    win.localStorage.removeItem('qqs-dock-pane');
    dock.paint();
    assert.ok(panel.querySelector('.dk-panes-host'), 'P2-2: pane mode restores cleanly');

    // P2-1：1000 名成员窗口化渲染 <=40 .dk-vrow + 搜索 + 按成员保存禁言时长 + 禁言第 800 名成员
    const stM = dock.state();
    stM.gid = 'G1';
    stM.hammerSub = 'mute';
    stM.memberQ = '';
    stM.muteSecsBy = {};
    stM.members = Array.from({ length: 1000 }, (_, i) => ({ mid: 'M' + i, name: 'Member ' + i }));
    dock.tab('mute');
    await flushMicrotasks(4);
    const vrows = panel.querySelectorAll('#dk-member-list .dk-vrow');
    assert.ok(vrows.length > 0 && vrows.length <= 40, `P2-1: 1000 members windowed to <=40 .dk-vrow (got ${vrows.length})`);

    // morphList 焦点保持：缩到小列表时聚焦第一行输入框并刷新第二行，第一行节点与焦点保留
    stM.members = [{ mid: 'MA', name: 'Alice' }, { mid: 'MB', name: 'Bob' }];
    dock.renderMemberList();
    const inpA = panel.querySelector('#dk-member-list input[data-min="MA"]');
    assert.ok(inpA, 'P2-1/P2-2: small member list renders via morphList');
    const savedDoc = global.document, savedWin = global.window;
    global.window = win; global.document = win.document;
    inpA.focus();
    stM.members = [{ mid: 'MA', name: 'Alice' }, { mid: 'MB', name: 'Bob2' }];
    dock.renderMemberList();
    assert.equal(panel.querySelector('#dk-member-list input[data-min="MA"]'), inpA, 'P2-2: morphList preserves focused row DOM node');
    assert.equal(win.document.activeElement, inpA, 'P2-2: morphList preserves focus on active input');
    inpA.blur();
    await new Promise((r) => setTimeout(r, 20));
    global.window = savedWin; global.document = savedDoc;

    // 切回 1000 人并用搜索框找第 800 名成员，单独改禁言时长为 15 分钟再点禁言
    stM.members = Array.from({ length: 1000 }, (_, i) => ({ mid: 'M' + i, name: 'Member ' + i }));
    dock.renderMemberList();
    const memSearch = panel.querySelector('#dk-member-q');
    assert.ok(memSearch, 'P2-1: #dk-member-q search input exists');
    memSearch.value = 'Member 800';
    memSearch.dispatchEvent(new win.Event('input', { bubbles: true }));
    const inp800 = panel.querySelector('#dk-member-list input[data-min="M800"]');
    const muteBtn800 = panel.querySelector('#dk-member-list button[data-mute="M800"]');
    assert.ok(inp800 && muteBtn800, 'P2-1: search finds Member 800');
    inp800.value = '15';
    inp800.dispatchEvent(new win.Event('input', { bubbles: true }));
    assert.equal(stM.muteSecsBy.M800, '15', 'P2-1: per-member muteSecsBy records M800=15');
    let lastMuteBody = null;
    fetchOverride = (url, opts) => {
      if (opts && opts.method === 'POST' && String(url).includes('group/mute')) {
        try { lastMuteBody = JSON.parse(opts.body || '{}'); } catch {}
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
      }
      const data = makeMockResponse(url, opts);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    muteBtn800.click();
    await flushMicrotasks(6);
    fetchOverride = null;
    assert.ok(lastMuteBody && lastMuteBody.member_openid === 'M800' && lastMuteBody.seconds === 900, `P2-1: mute request sends M800 with 15min=900s (got ${JSON.stringify(lastMuteBody)})`);
    stM.memberQ = '';

    // P2-1：renderQunMemberList 500 人窗口化 <=40 行
    stM.hammerSub = 'kick';
    stM.qunLogged = true;
    stM.qunGc = '10001';
    stM.qunMembers = Array.from({ length: 500 }, (_, i) => ({ uin: String(10000 + i), nick: 'QunUser' + i }));
    dock.paint();
    const qVrows = panel.querySelectorAll('#dk-qun-member-list .dk-vrow');
    assert.ok(qVrows.length > 0 && qVrows.length <= 40, `P2-1: 500 qun members windowed to <=40 .dk-vrow (got ${qVrows.length})`);
    stM.hammerSub = 'mute';
    stM.qunLogged = false;
    stM.qunMembers = [];

    // P2-6：宽面板聊天双栏（v2 渲染 .dk-chat-side 并可搜索+点击切到私聊 C1；v1 不渲染）
    const stC = dock.state();
    stC.groups = [{ gid: 'G1', name: '测试群', lastAt: fakeNow }];
    stC.c2cs = [{ id: 'C1', name: '主人私聊', lastSeen: fakeNow }];
    stC.sendScope = 'group'; stC.gid = 'G1'; stC.sendTo = ''; stC.chatSideQ = '';
    dock.tab('chat');
    await flushMicrotasks(4);
    const sideEl = panel.querySelector('.dk-chat-side');
    if (mode === 'v2') {
      assert.ok(sideEl, 'P2-6: v2 chat pane renders .dk-chat-side');
      const sideQ = panel.querySelector('#dk-chat-side-q');
      sideQ.value = '主人私聊';
      sideQ.dispatchEvent(new win.Event('input', { bubbles: true }));
      const c2cBtn = panel.querySelector('#dk-chat-side-list button[data-cs-scope="c2c"][data-cs-id="C1"]');
      assert.ok(c2cBtn, 'P2-6: .dk-chat-side search finds c2c target C1');
      net.reset();
      c2cBtn.click();
      await flushMicrotasks(6);
      assert.equal(stC.sendScope, 'c2c', 'P2-6: clicking c2c sidebar item switches sendScope to c2c');
      assert.equal(stC.sendTo, 'C1', 'P2-6: clicking c2c sidebar item selects C1');
      assert.ok((net.dump()['api/qqbot-settings/chat/history'] || 0) >= 1, 'P2-6: switching chat target triggers chat/history');
      stC.chatSideQ = '';
    } else {
      assert.equal(sideEl, null, 'P2-6: v1 chat pane does NOT render .dk-chat-side');
    }

    // P2-5：触控长按 [title] 弹出 .qqs-tip 且拦截紧随 click；2.5s 自动消失；滑动 >8px 取消
    const tipBtn = win.document.createElement('button');
    tipBtn.setAttribute('title', '测试长按提示文案');
    let tipClicks = 0;
    tipBtn.addEventListener('click', () => { tipClicks += 1; });
    win.document.body.appendChild(tipBtn);
    const mkTouch = (type, x, y) => {
      const e = new win.Event(type, { bubbles: true, cancelable: true });
      e.pointerType = 'touch'; e.clientX = x; e.clientY = y;
      return e;
    };
    if (mode === 'v2') {
      // 滑动 >8px 应取消提示
      tipBtn.dispatchEvent(mkTouch('pointerdown', 100, 100));
      tipBtn.dispatchEvent(mkTouch('pointermove', 120, 100));
      await advanceFakeTime(600);
      assert.equal(win.document.querySelector('.qqs-tip'), null, 'P2-5: moving >8px cancels touch title tooltip');
      // 静止长按 500ms 弹出 .qqs-tip 并拦截 click
      tipBtn.dispatchEvent(mkTouch('pointerdown', 100, 100));
      await advanceFakeTime(550);
      const tipNode = win.document.querySelector('.qqs-tip');
      assert.ok(tipNode && tipNode.textContent === '测试长按提示文案', 'P2-5: 500ms touch hold shows .qqs-tip');
      tipBtn.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
      assert.equal(tipClicks, 0, 'P2-5: click immediately after tooltip is suppressed');
      await advanceFakeTime(2600);
      assert.equal(win.document.querySelector('.qqs-tip'), null, 'P2-5: .qqs-tip auto-hides after 2.5s');

      // m2 回归：按住 1100ms 才松手，随后的 click 仍应被拦截；松手后未 click 时点击另一按钮不被误吞
      tipBtn.dispatchEvent(mkTouch('pointerdown', 100, 100));
      await advanceFakeTime(1100);
      tipBtn.dispatchEvent(mkTouch('pointerup', 100, 100));
      tipBtn.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
      assert.equal(tipClicks, 0, 'm2: 1100ms long-press release click is still suppressed');
      const otherBtn = win.document.createElement('button');
      let otherClicks = 0;
      otherBtn.addEventListener('click', () => { otherClicks += 1; });
      win.document.body.appendChild(otherBtn);
      tipBtn.dispatchEvent(mkTouch('pointerdown', 100, 100));
      await advanceFakeTime(550);
      tipBtn.dispatchEvent(mkTouch('pointerup', 100, 100));
      otherBtn.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
      assert.equal(otherClicks, 1, 'm2: unrelated button click is never swallowed by pending tip suppression');
      otherBtn.remove();
    } else {
      tipBtn.dispatchEvent(mkTouch('pointerdown', 100, 100));
      await advanceFakeTime(550);
      assert.equal(win.document.querySelector('.qqs-tip'), null, 'P2-5: v1 does NOT install touch tooltip');
    }
    tipBtn.remove();

    // ── 5f. PR #158 v2 审查回归断言（B1 / M1 / CR Major #1-#4 / CR Minors / Gemini #1-#3 / M2 / M3） ──
    // CR Major #2: 全屏高度约束链 CSS 注入检查
    const dockCss2 = win.document.getElementById('qqs-dock-css2');
    assert.ok(dockCss2 && dockCss2.textContent.includes('#qqs-dock-panel.dk-full .dk-panes-host{flex:1;min-height:0'), 'CR-M2: fullscreen .dk-panes-host height constraint present');
    assert.ok(dockCss2 && dockCss2.textContent.includes('#qqs-dock-panel.dk-full .dk-chat-main{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0}'), 'CR-M2: fullscreen .dk-chat-main height constraint present');

    // B1 / CR Arch #1: chat 缓存按 chatPeerKey 隔离（在 mute 页把 G1 切到 G2 后回 chat，绝不带 afterSeq 或混入 G1 消息）
    const stB1 = dock.state();
    stB1.groups = [{ gid: 'G1', name: '群1', lastAt: fakeNow }, { gid: 'G2', name: '群2', lastAt: fakeNow }];
    stB1.sendScope = 'group'; stB1.gid = 'G1'; stB1.sendTo = '';
    stB1.chatPeerKey = ''; stB1.chatItems = []; stB1.chatOldest = 0; stB1.chatNewest = 0;
    const chatReqs = [];
    fetchOverride = (url, opts) => {
      const s = String(url || '');
      if (s.includes('chat/history')) {
        chatReqs.push(s);
        if (s.includes('peerId=G2')) {
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, items: [{ seq: 1, ts: fakeNow, role: 'user', sender: 'B', text: 'G2专属消息' }], hasMore: false }) });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, items: [{ seq: 11, ts: fakeNow, role: 'user', sender: 'A', text: 'G1旧消息' }], hasMore: false }) });
      }
      const data = makeMockResponse(url, opts);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    dock.tab('chat');
    await flushMicrotasks(8);
    assert.ok((panel.querySelector('#dk-chat-box')?.textContent || '').includes('G1旧消息'), 'B1: G1 chat loaded');
    // 切到 mute 页，并在 mute 页下拉把目标群从 G1 切到 G2
    panel.querySelector('.dk-tab button[data-t="mute"]').click();
    await flushMicrotasks(4);
    const muteGidSel = panel.querySelector('#dk-gid');
    assert.ok(muteGidSel, 'B1: #dk-gid exists on mute pane');
    muteGidSel.value = 'G2';
    muteGidSel.dispatchEvent(new win.Event('change', { bubbles: true }));
    await flushMicrotasks(4);
    chatReqs.length = 0;
    // 点回 chat 页签
    panel.querySelector('.dk-tab button[data-t="chat"]').click();
    await flushMicrotasks(10);
    const g2Req = chatReqs.find((u) => u.includes('peerId=G2'));
    assert.ok(g2Req && !g2Req.includes('afterSeq='), `B1: switching G1->G2 on mute then returning to chat does full load without G1 afterSeq (got ${g2Req})`);
    const chatBoxB1 = panel.querySelector('#dk-chat-box')?.textContent || '';
    assert.ok(chatBoxB1.includes('G2专属消息') && !chatBoxB1.includes('G1旧消息'), 'B1: G2 chat pane has no stale G1 messages');

    // M1 / CR Major #3: 聊天加载期间切离再切回，后台到达的数据在切回时立即渲染（不卡在骨架屏）
    let resolveDeferredChat = null;
    stB1.gid = 'G1';
    fetchOverride = (url, opts) => {
      const s = String(url || '');
    if (s.includes('chat/history') && s.includes('peerId=G1') && !s.includes('afterSeq=')) {
        return new Promise((resolve) => {
          resolveDeferredChat = () => resolve({
            ok: true, status: 200,
            json: () => Promise.resolve({ ok: true, items: [{ seq: 99, ts: fakeNow, role: 'user', sender: 'U', text: '后台到达消息99' }], hasMore: false }),
          });
        });
      }
      const data = makeMockResponse(url, opts);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    // 强制重进 chat 触发 G1 的异步加载
    panel.querySelector('.dk-tab button[data-t="roster"]').click();
    await flushMicrotasks(4);
    panel.querySelector('.dk-tab button[data-t="chat"]').click();
    await flushMicrotasks(4);
    assert.ok(typeof resolveDeferredChat === 'function', 'M1: deferred chat/history captured');
    // 在请求返回前切到 roster
    panel.querySelector('.dk-tab button[data-t="roster"]').click();
    await flushMicrotasks(4);
    // 后台返回
    resolveDeferredChat();
    await flushMicrotasks(8);
    // 切回 chat：必须显示新消息，不是骨架屏
    panel.querySelector('.dk-tab button[data-t="chat"]').click();
    await flushMicrotasks(6);
    const chatBoxM1 = panel.querySelector('#dk-chat-box');
    assert.ok(chatBoxM1 && chatBoxM1.textContent.includes('后台到达消息99') && !chatBoxM1.querySelector('.qqs-skel'), 'M1: hidden chat load syncs DOM immediately on return');

    // CR Major #1: 发送期间切离再切回，发送结束后控件不再永久 disabled 且输入已清空
    let resolveDeferredSend = null;
    fetchOverride = (url, opts) => {
      if (opts && opts.method === 'POST' && String(url).includes('group/send')) {
        return new Promise((resolve) => {
          resolveDeferredSend = () => resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
        });
      }
      const data = makeMockResponse(url, opts);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    const sendInput = panel.querySelector('#dk-chat-input');
    const sendGoBtn = panel.querySelector('#dk-chat-send');
    assert.ok(sendInput && sendGoBtn, 'CR-M1: chat composer controls exist');
    sendInput.value = '发送中切页测试';
    sendInput.dispatchEvent(new win.Event('input', { bubbles: true }));
    sendGoBtn.click();
    await flushMicrotasks(4);
    assert.equal(sendGoBtn.disabled, true, 'CR-M1: send button disabled while sending');
    assert.ok(typeof resolveDeferredSend === 'function', 'CR-M1: deferred POST group/send captured');
    // 切走再让发送完成
    panel.querySelector('.dk-tab button[data-t="roster"]').click();
    await flushMicrotasks(4);
    resolveDeferredSend();
    await flushMicrotasks(8);
    // 切回 chat：控件恢复可用且输入框已清
    panel.querySelector('.dk-tab button[data-t="chat"]').click();
    await flushMicrotasks(6);
    assert.equal(panel.querySelector('#dk-chat-send').disabled, false, 'CR-M1: #dk-chat-send re-enabled after hidden send completes');
    assert.equal(panel.querySelector('#dk-chat-input').disabled, false, 'CR-M1: #dk-chat-input re-enabled after hidden send completes');
    assert.equal(panel.querySelector('#dk-chat-input').value, '', 'CR-M1: #dk-chat-input cleared after hidden send completes');
    fetchOverride = null;

    // CR Major #4 / m5: 修改成员 MA 的禁言时长不污染成员 MB 的默认时长
    stM.gid = 'G1'; stM.hammerSub = 'mute'; stM.memberQ = ''; stM.muteSecs = 60; stM.muteSecsBy = {};
    panel.querySelector('.dk-tab button[data-t="mute"]').click();
    await flushMicrotasks(6);
    stM.members = [{ mid: 'MA', name: 'Alice' }, { mid: 'MB', name: 'Bob' }];
    dock.renderMemberList();
    const inpMA = panel.querySelector('#dk-member-list input[data-min="MA"]');
    const btnMB = panel.querySelector('#dk-member-list button[data-mute="MB"]');
    assert.ok(inpMA && btnMB, 'CR-M4: MA input and MB mute button rendered');
    inpMA.value = '5';
    inpMA.dispatchEvent(new win.Event('input', { bubbles: true }));
    let mbMuteBody = null;
    fetchOverride = (url, opts) => {
      if (opts && opts.method === 'POST' && String(url).includes('group/mute')) {
        try { mbMuteBody = JSON.parse(opts.body || '{}'); } catch {}
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
      }
      const data = makeMockResponse(url, opts);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    btnMB.click();
    await flushMicrotasks(6);
    fetchOverride = null;
    assert.ok(mbMuteBody && mbMuteBody.member_openid === 'MB' && mbMuteBody.seconds === 3600, `CR-M4: muting MB uses 60min=3600s, not MA's 5min (got ${JSON.stringify(mbMuteBody)})`);

    // m3 / m4: 成员搜索框重绘不丢焦点，切换过滤词时 vlist scrollTop 归零
    stM.members = Array.from({ length: 1000 }, (_, i) => ({ mid: 'M' + i, name: 'Member ' + i }));
    dock.renderMemberList();
    const mBox = panel.querySelector('#dk-member-list');
    const mSearch = panel.querySelector('#dk-member-q');
    mBox.scrollTop = 5000;
    const savedDoc2 = global.document, savedWin2 = global.window;
    global.window = win; global.document = win.document;
    mSearch.focus();
    mSearch.value = 'Member 8';
    mSearch.dispatchEvent(new win.Event('input', { bubbles: true }));
    assert.equal(mBox.scrollTop, 0, 'm4: changing member search filter resets vlist scrollTop to 0');
    dock.paint();
    assert.equal(panel.querySelector('#dk-member-q'), mSearch, 'm3: paint preserves #dk-member-q DOM node');
    assert.equal(win.document.activeElement, mSearch, 'm3: paint preserves focus on #dk-member-q');
    mSearch.blur();
    await new Promise((r) => setTimeout(r, 20));
    global.window = savedWin2; global.document = savedDoc2;
    stM.memberQ = '';

    // CR Minor + Gemini #1: 隐藏 pane 的 radio name 已摘除到 data-stash-name，往返切页单选态不互相冲掉
    panel.querySelector('.dk-tab button[data-t="roster"]').click();
    await flushMicrotasks(4);
    const rScopeAll = panel.querySelector('input[name="dk-rscope"][value="all"]');
    assert.ok(rScopeAll && rScopeAll.checked, 'Gemini-#1: roster dk-rscope=all checked initially');
    panel.querySelector('.dk-tab button[data-t="send"]').click();
    await flushMicrotasks(4);
    // 此时 roster pane 隐藏，其 radio 应已摘除 name
    const hiddenRosterPane = panel.querySelector('.dk-pane[data-pane="roster"]');
    assert.ok(hiddenRosterPane && hiddenRosterPane.hidden, 'Gemini-#1: roster pane hidden');
    assert.equal(hiddenRosterPane.querySelectorAll('[name]').length, 0, 'Gemini-#1: hidden pane has zero active [name] attributes');
    assert.ok(hiddenRosterPane.querySelectorAll('[data-stash-name]').length > 0, 'Gemini-#1: hidden pane stashed [name] into data-stash-name');
    assert.equal(panel.querySelector('input[name="dk-rscope"][value="all"]').checked, true, 'Gemini-#1: send dk-rscope=all checked without conflict');
    panel.querySelector('.dk-tab button[data-t="roster"]').click();
    await flushMicrotasks(4);
    assert.equal(panel.querySelector('input[name="dk-rscope"][value="all"]').checked, true, 'Gemini-#1: roster dk-rscope=all preserved after round-trip');

    // CR Minor (morphList): 聚焦 checkbox 时执行清空，checkbox 节点与键盘焦点保留，且 checked 与行背景同步复位
    const firstRosterCb = panel.querySelector('#dk-roster-list input[type="checkbox"]');
    assert.ok(firstRosterCb, 'CR-morphList: roster checkbox exists');
    firstRosterCb.click();
    await flushMicrotasks(4);
    const checkedRosterCb = panel.querySelector('#dk-roster-list input[type="checkbox"]');
    assert.equal(checkedRosterCb.checked, true, 'CR-morphList: roster checkbox checked after click');
    const checkedRow = checkedRosterCb.closest('[data-mkey]');
    assert.ok((checkedRow.getAttribute('style') || '').includes('#f1ecff'), 'CR-morphList: selected row has #f1ecff highlight');
    const savedDoc3 = global.document, savedWin3 = global.window;
    global.window = win; global.document = win.document;
    checkedRosterCb.focus();
    const clearBtn = panel.querySelector('#dk-roster-clear');
    assert.ok(clearBtn, 'CR-morphList: #dk-roster-clear exists');
    clearBtn.click();
    await flushMicrotasks(4);
    const afterRosterCb = panel.querySelector('#dk-roster-list input[type="checkbox"]');
    assert.equal(afterRosterCb, checkedRosterCb, 'CR-morphList: focused checkbox DOM node preserved in place');
    assert.equal(win.document.activeElement, checkedRosterCb, 'CR-morphList: focused checkbox retains keyboard focus after update');
    assert.equal(afterRosterCb.checked, false, 'CR-morphList: focused checkbox synced to unchecked after clear');
    assert.ok(!(checkedRow.getAttribute('style') || '').includes('#f1ecff'), 'CR-morphList: selected row background cleared in place');
    afterRosterCb.blur();
    await new Promise((r) => setTimeout(r, 20));
    global.window = savedWin3; global.document = savedDoc3;

    // CR Minor / m1: 草稿含 $& / $' / 首行换行在 chat pane 重建后原样保留（不经 String.replace 解释）
    panel.querySelector('.dk-tab button[data-t="chat"]').click();
    await flushMicrotasks(6);
    const specialDraft = "\n价格 $& $' 100";
    const taSpecial = panel.querySelector('#dk-chat-input');
    taSpecial.value = specialDraft;
    taSpecial.dispatchEvent(new win.Event('input', { bubbles: true }));
    // 通过临时关闭/重开 pane 模式触发整页重建
    win.localStorage.setItem('qqs-dock-pane', '0');
    dock.paint();
    assert.equal(panel.querySelector('#dk-chat-input').value, specialDraft, 'm1: special chars ($&, $\', leading newline) preserved on chat pane rebuild');
    win.localStorage.removeItem('qqs-dock-pane');
    dock.paint();
    assert.equal(panel.querySelector('#dk-chat-input').value, specialDraft, 'm1: special chars preserved after restoring pane mode');

    // CR Minor (footerHost): 绑定成功后清空 #dk-bindgid；切账号后同步清空 footer 输入
    const bindInput = panel.querySelector('#dk-bindgid');
    const bindBtn = panel.querySelector('#dk-bind');
    if (bindInput && bindBtn) {
      bindInput.value = 'G999';
      bindBtn.click();
      await flushMicrotasks(6);
      assert.equal(panel.querySelector('#dk-bindgid').value, '', 'CR-footer: successful bind clears #dk-bindgid in footerHost');
      bindInput.value = 'G888';
      const nsSel = panel.querySelector('#dk-ns');
      if (nsSel) {
        const opt = win.document.createElement('option');
        opt.value = 'im-qqbot-3'; opt.textContent = 'Bot3';
        nsSel.appendChild(opt);
        nsSel.value = 'im-qqbot-3';
        nsSel.dispatchEvent(new win.Event('change', { bubbles: true }));
        await flushMicrotasks(6);
        assert.equal(panel.querySelector('#dk-bindgid').value, '', 'CR-footer: switching account syncs/clears #dk-bindgid in footerHost');
        // 切回原账号
        nsSel.value = 'im-qqbot-2';
        nsSel.dispatchEvent(new win.Event('change', { bubbles: true }));
        await flushMicrotasks(6);
      }
    }

    // CR v2 Arch #1 & #2 + Inline Major: 多媒体批次发送在途时，侧栏/顶部下拉均禁切 + #dk-chat-ins 禁用 + 收件人快照锁定 + 按会话隔离草稿
    panel.querySelector('.dk-tab button[data-t="chat"]').click();
    await flushMicrotasks(6);
    stB1.groups = [{ gid: 'G1', name: '群1', lastAt: fakeNow }, { gid: 'G2', name: '群2', lastAt: fakeNow }];
    stB1.c2cs = [{ id: 'C1', name: '私聊1', lastSeen: fakeNow }];
    stB1.sendScope = 'group'; stB1.gid = 'G1'; stB1.sendTo = '';
    dock.paint();
    // Arch #1 (draft isolation): G1 写未发草稿 → 侧栏切 C1 应清空输入框，C1 写草稿切回 G1 还原 G1 草稿
    const draftTa = panel.querySelector('#dk-chat-input');
    draftTa.value = 'G1专属草稿';
    draftTa.dispatchEvent(new win.Event('input', { bubbles: true }));
    const sideC1Pre = panel.querySelector('#dk-chat-side-list button[data-cs-scope="c2c"][data-cs-id="C1"]');
    if (sideC1Pre) {
      sideC1Pre.click();
      await flushMicrotasks(6);
      assert.equal(panel.querySelector('#dk-chat-input').value, '', 'CR-v3-Arch1: switching G1->C1 via sidebar does NOT carry G1 draft into C1');
      panel.querySelector('#dk-chat-input').value = 'C1专属草稿';
      panel.querySelector('#dk-chat-input').dispatchEvent(new win.Event('input', { bubbles: true }));
      const sideG1Back = panel.querySelector('#dk-chat-side-list button[data-cs-scope="group"][data-cs-id="G1"]');
      assert.ok(sideG1Back, 'CR-v3-Arch1: G1 sidebar button exists');
      sideG1Back.click();
      await flushMicrotasks(6);
      assert.equal(panel.querySelector('#dk-chat-input').value, 'G1专属草稿', 'CR-v3-Arch1: switching back to G1 restores G1 draft');
    }
    const mediaSent = [];
    const textSent = [];
    let releaseMedia1 = null;
    fetchOverride = (url, opts) => {
      const s = String(url || '');
      if (opts && opts.method === 'POST' && s.includes('chat/media')) {
        const b = JSON.parse(opts.body || '{}');
        mediaSent.push(b);
        if (mediaSent.length === 1) {
          return new Promise((resolve) => {
            releaseMedia1 = () => resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
      }
      if (opts && opts.method === 'POST' && (s.includes('group/send') || s.includes('chat/send'))) {
        textSent.push({ url: s, body: JSON.parse(opts.body || '{}') });
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
      }
      const data = makeMockResponse(url, opts);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    const multiTa = panel.querySelector('#dk-chat-input');
    multiTa.value = '[MEDIA:image|https://a.test/1.png]\n[MEDIA:image|https://a.test/2.png]\n附言文本';
    multiTa.dispatchEvent(new win.Event('input', { bubbles: true }));
    panel.querySelector('#dk-chat-send').click();
    await flushMicrotasks(6);
    assert.equal(mediaSent.length, 1, 'CR-v2-Arch1: first media POST dispatched');
    assert.ok(typeof releaseMedia1 === 'function', 'CR-v2-Arch1: first media POST held in flight');
    assert.equal(panel.querySelector('#dk-chat-ins').disabled, true, 'CR-v3-Arch2: #dk-chat-ins disabled while batch sending');
    // 若在 v2 宽屏侧栏点击 C1，应被发送中守卫拦截
    const sideC1 = panel.querySelector('#dk-chat-side-list button[data-cs-scope="c2c"][data-cs-id="C1"]');
    if (sideC1) {
      sideC1.click();
      await flushMicrotasks(4);
      assert.equal(stB1.sendScope, 'group', 'CR-v2-Arch1: sidebar target click blocked while sending');
    }
    // 顶部 #dk-gid 下拉在发送中也应被拦截并还原为 G1
    const chatTopGid = panel.querySelector('#dk-gid');
    if (chatTopGid) {
      chatTopGid.value = 'G2';
      chatTopGid.dispatchEvent(new win.Event('change', { bubbles: true }));
      assert.equal(stB1.gid, 'G1', 'CR-v3-Major: top #dk-gid switch blocked while sending');
      assert.equal(chatTopGid.value, 'G1', 'CR-v3-Major: top #dk-gid control value restored to G1');
    }
    // 即使外部强改 state.sendScope/sendTo，第二张媒体和尾随文本仍必须发给发起时的快照 group:G1
    stB1.sendScope = 'c2c'; stB1.sendTo = 'C1';
    releaseMedia1();
    await flushMicrotasks(12);
    assert.equal(mediaSent.length, 2, 'CR-v2-Arch1: second media POST dispatched');
    assert.equal(mediaSent[1].scope, 'group', 'CR-v2-Arch1: second media uses frozen group scope');
    assert.equal(mediaSent[1].peerId, 'G1', 'CR-v2-Arch1: second media uses frozen G1 peerId');
    assert.equal(textSent.length, 1, 'CR-v2-Arch1: trailing text POST dispatched');
    assert.ok(textSent[0].url.includes('group/send') && textSent[0].body.gid === 'G1', 'CR-v2-Arch1: trailing text uses frozen group:G1 target');
    assert.equal(panel.querySelector('#dk-chat-ins').disabled, false, 'CR-v3-Arch2: #dk-chat-ins re-enabled after send completes');
    stB1.sendScope = 'group'; stB1.gid = 'G1'; stB1.sendTo = '';
    fetchOverride = null;

    // CR v2 Inline #5 + v3 复审: 非底部阅读时增量 append 同步 __chatVer，切离再返回不跳回底部，且旧锚点消费后不覆盖后续滚动
    stB1.chatPeerKey = ''; stB1.chatItems = []; stB1.chatOldest = 0; stB1.chatNewest = 0;
    let incStep = 0;
    fetchOverride = (url, opts) => {
      const s = String(url || '');
      if (s.includes('chat/history')) {
        if (s.includes('afterSeq=')) {
          incStep += 1;
          return Promise.resolve({
            ok: true, status: 200,
            json: () => Promise.resolve({
              ok: true,
              items: [{ seq: 20 + incStep, time: fakeNow + incStep * 1000, role: 'user', sender: 'U', text: '增量消息' + incStep }],
              hasMore: false,
            }),
          });
        }
        return Promise.resolve({
          ok: true, status: 200,
          json: () => Promise.resolve({
            ok: true,
            items: [
              { seq: 10, time: fakeNow - 2000, role: 'user', sender: 'U', text: '历史10' },
              { seq: 11, time: fakeNow - 1000, role: 'user', sender: 'U', text: '历史11' },
            ],
            hasMore: false,
          }),
        });
      }
      const data = makeMockResponse(url, opts);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    dock.tab('chat');
    await flushMicrotasks(8);
    const readBox = panel.querySelector('#dk-chat-box');
    assert.ok(readBox, 'CR-v2-I5: chat box exists');
    Object.defineProperty(readBox, 'scrollHeight', { value: 1200, configurable: true });
    Object.defineProperty(readBox, 'clientHeight', { value: 300, configurable: true });
    readBox.scrollTop = 180;
    const incBefore = incStep;
    // 切走再切回（tabsHost 触发 loadChatNewer 增量到达）：确认增量到达，阅读位置保留在 180，跳转按钮同步激活
    panel.querySelector('.dk-tab button[data-t="roster"]').click();
    await flushMicrotasks(4);
    panel.querySelector('.dk-tab button[data-t="chat"]').click();
    await flushMicrotasks(10);
    const readBoxAfter = panel.querySelector('#dk-chat-box');
    assert.ok(incStep > incBefore, `CR-v3-I3: loadChatNewer incremented incStep (${incBefore} -> ${incStep})`);
    assert.ok(stB1.chatItems.some((x) => x.seq === 21), 'CR-v3-I3: incremental item seq=21 merged into state.chatItems');
    assert.ok(readBoxAfter.textContent.includes('增量消息1'), 'CR-v3-I3: incremental item rendered into #dk-chat-box DOM');
    assert.equal(readBoxAfter.scrollTop, 180, 'CR-v2-I5: returning to chat with incremental update preserves reading scrollTop');
    assert.equal(readBoxAfter.__chatVer, stB1._chatVer, 'CR-v2-I5: appendChatRows syncs __chatVer with state._chatVer');
    assert.equal(panel.querySelector('#dk-jump-latest').classList.contains('on'), true, 'CR-v3-I4: hoisted syncJumpLatest activates #dk-jump-latest');
    // 用户继续向下滚到 500 后普通重绘不得被旧锚点拉回 180
    readBoxAfter.scrollTop = 500;
    dock.paint();
    assert.equal(panel.querySelector('#dk-chat-box').scrollTop, 500, 'CR-v3-I1: consumed reading anchor does NOT overwrite subsequent scrolling on paint');
    fetchOverride = null;

    // CR v4 终审 4 项回归：切账号恢复草稿 + 上传中切会话归属原草稿 + 隐藏 chat 上传切回同步 DOM + 隐藏超容量提示
    // ① 切账号 A -> B -> A，loadGroups 自动选回 G1 时恢复 A/G1 草稿
    stB1.sendScope = 'group'; stB1.gid = 'G1'; stB1.sendTo = ''; stB1.chatDraftsBy = {}; stB1.chatText = '';
    dock.paint();
    const taAcc = panel.querySelector('#dk-chat-input');
    taAcc.value = '账号A-G1草稿';
    taAcc.dispatchEvent(new win.Event('input', { bubbles: true }));
    const nsSelDraft = panel.querySelector('#dk-ns');
    if (nsSelDraft) {
      fetchOverride = (url, opts) => {
        const s = String(url || '');
        if (s.includes('group/accounts')) {
          if (s.includes('ns=im-qqbot-3')) {
            return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, groups: [{ gid: 'G3', name: '群3', lastAt: fakeNow }] }) });
          }
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, groups: [{ gid: 'G1', name: '群1', lastAt: fakeNow }, { gid: 'G2', name: '群2', lastAt: fakeNow }] }) });
        }
        const data = makeMockResponse(url, opts);
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
      };
      if (!Array.from(nsSelDraft.options).some((o) => o.value === 'im-qqbot-3')) {
        const opt3 = win.document.createElement('option');
        opt3.value = 'im-qqbot-3'; opt3.textContent = 'Bot3';
        nsSelDraft.appendChild(opt3);
      }
      nsSelDraft.value = 'im-qqbot-3';
      nsSelDraft.dispatchEvent(new win.Event('change', { bubbles: true }));
      await flushMicrotasks(10);
      assert.equal(panel.querySelector('#dk-chat-input').value, '', 'CR-v4-1: switching to account B clears A draft');
      nsSelDraft.value = 'im-qqbot-2';
      nsSelDraft.dispatchEvent(new win.Event('change', { bubbles: true }));
      await flushMicrotasks(10);
      assert.equal(stB1.gid, 'G1', 'CR-v4-1: returning to account A auto-selects G1');
      assert.equal(panel.querySelector('#dk-chat-input').value, '账号A-G1草稿', 'CR-v4-1: returning to account A restores G1 draft after loadGroups');
      fetchOverride = null;
    }

    // ② 异步上传期间切会话，附件必须落回发起会话 G1 的草稿，绝不污染新会话 C1
    stB1.c2cs = [{ id: 'C1', name: '私聊1', lastSeen: fakeNow }];
    dock.paint();
    let releaseUploadA = null;
    fetchOverride = (url, opts) => {
      const s = String(url || '');
      if (s.includes('chat/upload-raw')) {
        return new Promise((resolve) => {
          releaseUploadA = () => resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, path: 'D:/tmp/a.png' }) });
        });
      }
      const data = makeMockResponse(url, opts);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    const taUp1 = panel.querySelector('#dk-chat-input');
    taUp1.value = 'A草稿';
    taUp1.dispatchEvent(new win.Event('input', { bubbles: true }));
    const dropEv1 = new win.Event('drop', { bubbles: true, cancelable: true });
    dropEv1.dataTransfer = { files: [{ name: 'a.png', type: 'image/png', size: 100 }] };
    taUp1.dispatchEvent(dropEv1);
    await flushMicrotasks(4);
    assert.ok(typeof releaseUploadA === 'function', 'CR-v4-2: upload-raw deferred captured');
    // 上传期间切到 C1（v2 用侧栏，v1 用顶部 radio + 下拉）
    const sideC1Up = panel.querySelector('#dk-chat-side-list button[data-cs-scope="c2c"][data-cs-id="C1"]');
    if (sideC1Up) {
      sideC1Up.click();
    } else {
      const c2cRad = panel.querySelector('input[name="dk-scope"][value="c2c"]');
      c2cRad.checked = true;
      c2cRad.dispatchEvent(new win.Event('change', { bubbles: true }));
      await flushMicrotasks(4);
      const c2cSel = panel.querySelector('#dk-c2c');
      c2cSel.value = 'C1';
      c2cSel.dispatchEvent(new win.Event('change', { bubbles: true }));
    }
    await flushMicrotasks(6);
    assert.equal(panel.querySelector('#dk-chat-input').value, '', 'CR-v4-2: C1 starts with empty draft');
    releaseUploadA();
    await flushMicrotasks(8);
    assert.equal(panel.querySelector('#dk-chat-input').value, '', 'CR-v4-2: completed G1 upload does NOT pollute C1 input');
    assert.ok((stB1.chatDraftsBy['im-qqbot-2|group|G1'] || '').includes('[MEDIA:图片|D:/tmp/a.png]'), 'CR-v4-2: completed G1 upload saved into G1 draft');
    // 切回 G1 应看到 A草稿 + 附件
    const sideG1Up = panel.querySelector('#dk-chat-side-list button[data-cs-scope="group"][data-cs-id="G1"]');
    if (sideG1Up) {
      sideG1Up.click();
    } else {
      const gRad = panel.querySelector('input[name="dk-scope"][value="group"]');
      gRad.checked = true;
      gRad.dispatchEvent(new win.Event('change', { bubbles: true }));
    }
    await flushMicrotasks(6);
    assert.equal(panel.querySelector('#dk-chat-input').value, 'A草稿\n[MEDIA:图片|D:/tmp/a.png]', 'CR-v4-2: returning to G1 shows G1 draft with uploaded attachment');
    fetchOverride = null;

    // ③ 隐藏 chat pane 期间同会话上传完成，切回后 DOM .value 与 state.chatText 一致
    let releaseUploadB = null;
    fetchOverride = (url, opts) => {
      const s = String(url || '');
      if (s.includes('chat/upload-raw')) {
        return new Promise((resolve) => {
          releaseUploadB = () => resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, path: 'D:/tmp/b.png' }) });
        });
      }
      const data = makeMockResponse(url, opts);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    const taUp2 = panel.querySelector('#dk-chat-input');
    taUp2.value = '隐藏前文本';
    taUp2.dispatchEvent(new win.Event('input', { bubbles: true }));
    const dropEv2 = new win.Event('drop', { bubbles: true, cancelable: true });
    dropEv2.dataTransfer = { files: [{ name: 'b.png', type: 'image/png', size: 100 }] };
    taUp2.dispatchEvent(dropEv2);
    await flushMicrotasks(4);
    assert.ok(typeof releaseUploadB === 'function', 'CR-v4-3: hidden upload deferred captured');
    panel.querySelector('.dk-tab button[data-t="roster"]').click();
    await flushMicrotasks(4);
    releaseUploadB();
    await flushMicrotasks(8);
    assert.equal(stB1._chatTextDirty, true, 'CR-v4-3: hidden chat upload leaves _chatTextDirty=true until visible');
    panel.querySelector('.dk-tab button[data-t="chat"]').click();
    await flushMicrotasks(6);
    assert.equal(panel.querySelector('#dk-chat-input').value, '隐藏前文本\n[MEDIA:图片|D:/tmp/b.png]', 'CR-v4-3: returning to chat syncs hidden upload into #dk-chat-input DOM');
    assert.equal(stB1._chatTextDirty, false, 'CR-v4-3: _chatTextDirty cleared after syncing visible DOM');
    fetchOverride = null;

    // ④ 隐藏期间 loadChatNewer 超出 CHAT_CAP（500），返回聊天页后「↓ 最新」按钮保持亮起
    stB1.chatPeerKey = 'im-qqbot-2|group|G1';
    stB1.chatItems = Array.from({ length: 500 }, (_, i) => ({ seq: i + 1, time: fakeNow - (500 - i) * 1000, role: 'user', sender: 'U', text: 'M' + i }));
    stB1.chatOldest = 1; stB1.chatNewest = 500; stB1.chatHasNewer = false; stB1.chatBusy = '';
    dock.paint();
    let releaseCapNewer = null;
    fetchOverride = (url, opts) => {
      const s = String(url || '');
      if (s.includes('chat/history') && s.includes('afterSeq=')) {
        return new Promise((resolve) => {
          releaseCapNewer = () => resolve({
            ok: true, status: 200,
            json: () => Promise.resolve({ ok: true, items: [{ seq: 501, time: fakeNow + 5000, role: 'user', sender: 'U', text: '超容量新消息' }], hasMore: false }),
          });
        });
      }
      const data = makeMockResponse(url, opts);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    // 触发一次滚轮增量请求，然后在回包前切到 roster
    const capBox = panel.querySelector('#dk-chat-box');
    stB1.chatWheelAt = 0;
    const whEv = new win.Event('wheel', { bubbles: true, cancelable: true });
    whEv.deltaY = 120;
    capBox.dispatchEvent(whEv);
    await flushMicrotasks(4);
    assert.ok(typeof releaseCapNewer === 'function', 'CR-v4-4: CHAT_CAP loadChatNewer captured');
    panel.querySelector('.dk-tab button[data-t="roster"]').click();
    await flushMicrotasks(4);
    releaseCapNewer();
    await flushMicrotasks(8);
    assert.equal(stB1.chatHasNewer, true, 'CR-v4-4: hidden overflow sets chatHasNewer=true');
    assert.equal(stB1._chatDirty, true, 'CR-v4-4: hidden overflow marks _chatDirty=true');
    fetchOverride = null;
    panel.querySelector('.dk-tab button[data-t="chat"]').click();
    await flushMicrotasks(8);
    assert.equal(panel.querySelector('#dk-jump-latest').classList.contains('on'), true, 'CR-v4-4: returning to chat keeps #dk-jump-latest visible when chatHasNewer=true');

    // CR v5 终审 3 条 Minor 回归：
    // ① 活动聊天处于非底部且已有 500 条时触发超容量 loadChatNewer，原地同步 __chatVer，再次点击聊天页签不跳回底部
    stB1.chatHasNewer = false; stB1.chatBusy = ''; stB1.chatNewest = 500;
    const actBox = panel.querySelector('#dk-chat-box');
    Object.defineProperty(actBox, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(actBox, 'clientHeight', { value: 300, configurable: true });
    actBox.scrollTop = 240;
    fetchOverride = (url, opts) => {
      const s = String(url || '');
      if (s.includes('chat/history') && s.includes('afterSeq=')) {
        return Promise.resolve({
          ok: true, status: 200,
          json: () => Promise.resolve({ ok: true, items: [{ seq: 502, time: fakeNow + 6000, role: 'user', sender: 'U', text: '活动超容量' }], hasMore: false }),
        });
      }
      const data = makeMockResponse(url, opts);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    stB1.chatWheelAt = 0;
    const whAct = new win.Event('wheel', { bubbles: true, cancelable: true });
    whAct.deltaY = 120;
    actBox.dispatchEvent(whAct);
    await flushMicrotasks(8);
    assert.equal(actBox.__chatVer, stB1._chatVer, 'CR-v5-1: active overflow syncs DOM __chatVer in place');
    panel.querySelector('.dk-tab button[data-t="chat"]').click();
    await flushMicrotasks(6);
    assert.equal(panel.querySelector('#dk-chat-box').scrollTop, 240, 'CR-v5-1: clicking active chat tab after overflow keeps reading scrollTop=240');
    fetchOverride = null;

    // ② 空目标（未选群/私聊）拒绝上传，不发起 upload-raw 请求
    const prevGidEmpty = stB1.gid;
    stB1.sendScope = 'group'; stB1.gid = ''; stB1.sendTo = '';
    let emptyUploadCalls = 0;
    fetchOverride = (url, opts) => {
      if (String(url || '').includes('chat/upload-raw')) emptyUploadCalls += 1;
      const data = makeMockResponse(url, opts);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    const dropEmpty = new win.Event('drop', { bubbles: true, cancelable: true });
    dropEmpty.dataTransfer = { files: [{ name: 'nope.png', type: 'image/png', size: 100 }] };
    panel.querySelector('#dk-chat-input').dispatchEvent(dropEmpty);
    await flushMicrotasks(4);
    assert.equal(emptyUploadCalls, 0, 'CR-v5-2: upload rejected when no target peer is selected');
    stB1.gid = prevGidEmpty;
    fetchOverride = null;

    // ③ 发送期间同会话异步上传完成追加了新附件，发送成功后仅清已发正文，保留新附件
    stB1.chatBusy = ''; stB1._chatSending = false; stB1.chatText = ''; stB1.chatDraftsBy = {};
    dock.paint();
    let releaseSendKeep = null, releaseUploadKeep = null;
    fetchOverride = (url, opts) => {
      const s = String(url || '');
      if (opts && opts.method === 'POST' && s.includes('group/send')) {
        return new Promise((resolve) => {
          releaseSendKeep = () => resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
        });
      }
      if (s.includes('chat/upload-raw')) {
        return new Promise((resolve) => {
          releaseUploadKeep = () => resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, path: 'D:/tmp/keep.png' }) });
        });
      }
      const data = makeMockResponse(url, opts);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    const taKeep = panel.querySelector('#dk-chat-input');
    taKeep.value = '先发正文';
    taKeep.dispatchEvent(new win.Event('input', { bubbles: true }));
    // 先起一个异步上传，再立即点发送
    const dropKeep = new win.Event('drop', { bubbles: true, cancelable: true });
    dropKeep.dataTransfer = { files: [{ name: 'keep.png', type: 'image/png', size: 100 }] };
    taKeep.dispatchEvent(dropKeep);
    await flushMicrotasks(4);
    panel.querySelector('#dk-chat-send').click();
    await flushMicrotasks(4);
    assert.ok(typeof releaseUploadKeep === 'function' && typeof releaseSendKeep === 'function', 'CR-v5-3: upload and send both in flight');
    // 发送途中上传完成追加附件
    releaseUploadKeep();
    await flushMicrotasks(6);
    assert.equal(stB1.chatText, '先发正文\n[MEDIA:图片|D:/tmp/keep.png]', 'CR-v5-3: upload appended tag while send in flight');
    // 发送完成后仅移除「先发正文」，保留新附件标签
    releaseSendKeep();
    await flushMicrotasks(8);
    assert.equal(stB1.chatText, '[MEDIA:图片|D:/tmp/keep.png]', 'CR-v5-3: send completion preserves attachment appended during send');
    assert.equal(panel.querySelector('#dk-chat-input').value, '[MEDIA:图片|D:/tmp/keep.png]', 'CR-v5-3: #dk-chat-input displays preserved attachment tag');
    fetchOverride = null;

    // M2 / M3: GalleryPage 长按 >800ms 不反向取消 + 切分组清空已选 + v1 不触发长按且单击开 Lightbox
    fetchOverride = (url, opts) => {
      const s = String(url || '');
      if (s.includes('/stickers')) {
        if (s.includes('layer=library')) {
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, items: [{ id: 's3', layer: 'library', tags: ['收藏'] }], stats: { total: 1 } }) });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, items: [{ id: 's1', layer: 'candidate', tags: ['贴贴'] }, { id: 's2', layer: 'candidate', tags: ['开心'] }], stats: { total: 2 } }) });
      }
      const data = makeMockResponse(url, opts);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
    };
    const prevW3 = global.window, prevD3 = global.document;
    global.window = win; global.document = win.document;
    const gHost = win.document.createElement('div');
    win.document.body.appendChild(gHost);
    const gRoot = ReactDOMClient.createRoot(gHost);
    gRoot.render(React.createElement(secReg.comp, {}));
    await flushMicrotasks(12);
    // 切到「表情包」页签
    const gTabBtn = Array.from(gHost.querySelectorAll('button')).find((b) => (b.textContent || '').includes('表情包'));
    assert.ok(gTabBtn, 'M2/M3: Gallery tab button exists in QqbotHome');
    gTabBtn.click();
    await flushMicrotasks(12);
    const cardS1 = gHost.querySelector('[data-sel-id="s1"]');
    const cardS2 = gHost.querySelector('[data-sel-id="s2"]');
    assert.ok(cardS1 && cardS2, 'M2/M3: GalleryPage rendered s1 & s2 cards');
    if (mode === 'v2') {
      // M2: 长按 850ms 后松手再触发 click，卡片仍保持选中（不反向取消）
      cardS1.dispatchEvent(mkTouch('pointerdown', 50, 50));
      await advanceFakeTime(850);
      cardS1.dispatchEvent(mkTouch('pointerup', 50, 50));
      cardS1.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
      await flushMicrotasks(6);
      const selBar = gHost.querySelector('.qqs-selbar');
      assert.ok(selBar && selBar.textContent.includes('已选 1 张'), 'M2: Gallery 850ms long-press release click does NOT deselect card');
      // M3: 切到「收藏」层后已选清空，且点击 s3 正常打开 Lightbox（不被旧层选中态劫持）
      const libPill = Array.from(gHost.querySelectorAll('.qqs-toolbar button')).find((b) => b.textContent === '收藏');
      assert.ok(libPill, 'M3: Gallery 收藏 pill exists');
      libPill.click();
      await flushMicrotasks(10);
      assert.equal(gHost.querySelector('.qqs-selbar'), null, 'M3: switching Gallery layer clears sel and hides .qqs-selbar');
    } else {
      // CR v2 Inline #1 (v1 范围隔离): v1 下触控长按卡片不进入多选
      cardS1.dispatchEvent(mkTouch('pointerdown', 50, 50));
      await advanceFakeTime(650);
      cardS1.dispatchEvent(mkTouch('pointerup', 50, 50));
      await flushMicrotasks(4);
      assert.equal(cardS1.querySelector('input[type="checkbox"]').checked, false, 'CR-v2-I1: v1 touch long-press does NOT enter multi-select');
      // M3 + CR v2 Inline #6 (v1 回退): 勾选 s1 后点击 s2 应打开 .qqs-modal Lightbox（仅校验模态框内大图）
      const cbS1 = cardS1.querySelector('input[type="checkbox"]');
      cbS1.click();
      await flushMicrotasks(6);
      assert.equal(gHost.querySelector('.qqs-modal'), null, 'M3: Lightbox .qqs-modal is NOT open before card click');
      cardS2.click();
      await flushMicrotasks(6);
      assert.ok(gHost.querySelector('.qqs-modal img[src*="id=s2"]'), 'M3: v1 card click opens Lightbox .qqs-modal for s2');
    }
    gRoot.unmount();
    await flushMicrotasks(4);
    gHost.remove();
    global.window = prevW3; global.document = prevD3;
    fetchOverride = null;
  }

  // 6. 校验清理函数无异常 + qqsTicker 中无残留 dock:* 任务
  assert.ok(typeof win.__qqsDockCleanup === 'function', '__qqsDockCleanup exists');
  win.__qqsDockCleanup();
  if (mode === 'v2') {
    assert.ok(typeof win.__qqsTipCleanup === 'function', '__qqsTipCleanup exists in v2');
    win.__qqsTipCleanup();
  }
  assert.equal(dock.isOpen(), false, 'dock closed after cleanup');
  if (dock.ticker && dock.ticker._tasks) {
    const leftover = Object.keys(dock.ticker._tasks).filter((k) => k.startsWith('dock:'));
    assert.deepEqual(leftover, [], 'no dock:* tasks left in qqsTicker after cleanup');
  }

  console.log(`[dock-smoke:${mode}] PASS`);
  console.log(`  tabs: ${tabResults.join(', ')}`);
  console.log(`  60s closed net (total=${closedTotal}): ${JSON.stringify(closedNet)}`);
  console.log(`  60s open   net (total=${openTotal}): ${JSON.stringify(openNet)}`);
  dom.window.close();
}

run().catch((err) => {
  console.error(`[dock-smoke:${mode}] FAILED:`, err);
  process.exit(1);
});
