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
  if (pathOnly.endsWith('/accounts')) {
    return { ok: true, instances: [{ ns: 'im-qqbot-2', appId: '1905515836', disabled: false, name: 'TestBot' }] };
  }
  if (pathOnly.endsWith('/visibility')) {
    return { ok: true, dock: {}, tools: {} };
  }
  if (pathOnly.endsWith('/group/join-summary')) {
    return { ok: true, items: [{ ns: 'im-qqbot-2', pending: 2 }] };
  }
  if (pathOnly.endsWith('/group/joins')) {
    return { ok: true, items: [{ id: 'j1', group_openid: 'G1', user_openid: 'U1', nick: 'Alice', time: '2026-12-17T08:00:00Z' }] };
  }
  if (pathOnly.endsWith('/group/target-groups')) {
    return { ok: true, groups: [{ id: 'G1', name: '测试群', scope: 'group' }], c2cs: [{ id: 'C1', name: '主人私聊', scope: 'c2c' }] };
  }
  if (pathOnly.endsWith('/group/chat')) {
    return {
      ok: true,
      items: [
        { seq: 1, ts: Date.now() - 2000, dir: 'in', sender: '主人', text: '你好' },
        { seq: 2, ts: Date.now() - 1000, dir: 'out', sender: '鲸鱼娘', text: '在呢～' },
      ],
      more: false,
      oldest: 1,
      newest: 2,
    };
  }
  if (pathOnly.endsWith('/group/mutes') || pathOnly.endsWith('/group/members')) {
    return { ok: true, items: [{ mid: 'U1', name: '群友A' }] };
  }
  if (pathOnly.endsWith('/group/broadcast/list')) {
    return { ok: true, tasks: [] };
  }
  if (pathOnly.endsWith('/qun/status')) {
    return { ok: true, loggedIn: false };
  }
  if (pathOnly.endsWith('/approvals/pending')) {
    return { ok: true, items: [] };
  }
  if (pathOnly.endsWith('/lookup')) {
    return { ok: true, hit: { ns: 'im-qqbot-2', scope: 'group', peerId: 'G1', name: '测试群' } };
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
  const origSetTimeout = global.setTimeout;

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
      await new Promise((r) => origSetTimeout(r, 0));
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

  // 1. 校验 settings.section slot 已注册
  assert.ok(registeredSlots.has('settings.section'), 'settings.section registered');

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

  // 4. 打开 dock，逐页签切换冒烟 + 校验 scrollTop 保留
  net.reset();
  dock.open();
  await advanceFakeTime(50);
  const panel = dock.panel();
  assert.ok(panel, 'dock panel created');

  const tabs = ['chat', 'roster', 'join', 'hammer', 'out', 'session', 'send', 'broadcast', 'card', 'bp'];
  const tabResults = [];
  for (const t of tabs) {
    dock.tab(t);
    await advanceFakeTime(30);
    const body = panel.querySelector('.dk-b');
    assert.ok(body && body.innerHTML.trim().length > 0, `tab "${t}" rendered non-empty .dk-b`);
    // 同页签重绘保留 scrollTop（v2 特性，v1 也不抛错）
    body.scrollTop = 120;
    dock.paint();
    await advanceFakeTime(20);
    const bodyAfter = panel.querySelector('.dk-b');
    const kept = bodyAfter ? bodyAfter.scrollTop : -1;
    tabResults.push(`${t}:PASS(scroll=${kept})`);
  }

  // 5. 测「dock 打开停留 60 秒」网络计数
  dock.tab('chat');
  await advanceFakeTime(30);
  net.reset();
  await advanceFakeTime(60_000);
  const openNet = net.dump();
  const openTotal = net.total();

  // 6. 校验清理函数无异常 + qqsTicker 中无残留 dock:* 任务
  assert.ok(typeof win.__qqsDockCleanup === 'function', '__qqsDockCleanup exists');
  win.__qqsDockCleanup();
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
