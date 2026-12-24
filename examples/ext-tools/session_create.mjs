/**
 * session_create.mjs — 创建**子会话**（跨工作区/跨会话），走宿主 sessionController
 *
 * ⚠️ 本文件的来历：前面几个版本（v1~v5）都在绕路 —— 试图用 `ctx.sessions.create()` +
 *   `ctx.agents.create()` 手工拼一个会话，结果一路撞墙（session 已存在 / agent id 不等于 session id /
 *   选项读不到）。**权威范例是记忆插件 dsh-auto-memory**：它用宿主服务 `sessionController` 建会话，
 *   源码原文（@a9i5k4/dsh-auto-memory/lib/index.js）：
 *     created = await sc.create({
 *       ...(workspaceId ? { workspaceId } : { cwd }),
 *       ...(agentPreset ? { agentPreset } : {}),
 *     })
 *     const newId = String(created && (created.sessionId || created.id) || '')
 *   两个坑（同文件注释）：
 *     ① create() **只在传 workspaceId 时**才 attachSession；只传 cwd 仅设工作目录 → 会话落"未分组"；
 *     ② 权限不在 create 里，走 `permissionPresets`（current 读 / set 写），完全权限预设名 = danger-full-access。
 *
 * ⚠️ 主人定（2026-10-12）：**派活是"父"的职责** ⇒ 本工具只在 QQ 会话注册（`expose: 'qq'`），
 *   子会话看不到，免得无限套娃。回执通道是 `session_send`（那个对子会话开放）。
 */
import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * 带版本号地加载共用库 —— **必须这么加载**。
 *
 * 背景：插件的 extension-store 只给**工具文件本身**的 import 加了 `?v=<mtime>`
 * 来绕过 ESM 模块缓存；工具**内部**再 import 别的文件时，裸路径会被模块缓存永久命中。
 * 后果：改了 `tools/lib/` 下的文件，热刷（tools_reload）**不会生效**，只有重启宿主才行 ——
 * 这曾导致"以为改好了、实际跑的还是旧代码"（2026-10-12 实测踩到）。
 */
async function loadWatchLib() {
  const url = new URL('./lib/session_watch_lib.mjs', import.meta.url);
  let v = '0';
  try { v = String(statSync(fileURLToPath(url)).mtimeMs); } catch { /* 拿不到 mtime 就退回裸 import */ }
  return import(v === '0' ? url.href : `${url.href}?v=${v}`);
}

/** 取 cordis 根 ctx（跨版本安全）。
 *  cordis 4.x 起「属性访问」也要 inject：裸读 `ctx.root` 会抛
 *  `cannot get property "root" without inject`（不是 undefined）。
 *  新版根 ctx 在 Symbol.for('cordis.root') 上；老版才有 `.root`。
 *  顺序：符号 → try 老字段 → 都拿不到就退回 ctx 自己。 */
function rootOf(c) {
  if (c === null || c === undefined) return c;
  if (typeof c !== 'object' && typeof c !== 'function') return c;
  try { const bySym = c[Symbol.for('cordis.root')]; if (bySym) return bySym; } catch { /* ignore */ }
  try { const legacy = c.root; if (legacy) return legacy; } catch { /* 新版 cordis 未 inject：忽略 */ }
  return c;
}

export default {
  name: 'session_create',
  // ★ 2026-10-12 主人定：父会话专用 ⇒ 只在 QQ 会话注册（子会话不可见）。
  expose: 'qq',
  description: "创建新会话（可跨工作区），给初始任务，默认完全权限。可挂钩子把末段正文回灌父会话。",
  inputSchema: {
    task: { type: 'string', description: '初始任务文本（会自动送进新会话；不填=只建不派活）' },
    workspace: { type: 'string', description: '目标工作区：目录路径片段或标题片段（可选；默认同工作区）' },
    cwd: { type: 'string', description: '工作目录（可选；等价于指定工作区）' },
    name: { type: 'string', description: '标签/备注（可选，建好后写进会话标题）' },
    preset: { type: 'string', description: '权限预设（默认 danger-full-access 完全权限）' },
agent_preset: { type: 'string', description: '人设（agent 预设）：收**任何字符** —— 先按预设名（显示名）反查 id，再按 id 匹配（忽略大小写；唯一子串也认）。如「测试2」/standteste/「温柔鲸鱼娘」/softwhale。不填=继承我自己' },
    wake: { type: 'boolean', description: 'true=建完立刻跑一轮（默认 false=只追加不唤醒，省 token）' },
    watch: { type: 'boolean', description: 'true=挂"回合结束回灌"钩子（默认 true）' },
    mode: { type: 'string', description: '回灌档位（挂钩子时才用）：1/一档（默认）=末段正文回灌父会话 + 同时转发到父所在的QQ；2/二档=该回合所有正文+报错只转发QQ、不进父会话上下文；3/三档=所有正文+报错进父会话上下文但不唤醒、同时也转发QQ；4/四档=**只把结果回灌父会话上下文、不发QQ**（防刷屏）' },
    // ── 2026-12-07 加：让 AI 自己挑服务商 / 模型 / 思考强度 ──
    action: {
      type: 'string',
      description: 'create(默认)=建会话；list_models=**先查再建**：列出可选服务商与模型（含每个模型支持的思考强度档位），不建会话。想指定模型但不知道名字时先调它',
    },
    provider: {
      type: 'string',
      description: '服务商 id（如 deepseek / gemini / openai / antigravity）。可只写片段，工具会做唯一子串匹配；不填=继承当前会话',
    },
    model: {
      type: 'string',
      description: '模型 id 或显示名（先 action=list_models 查）。可只写片段做唯一匹配；不填=该服务商默认模型',
    },
    effort: {
      type: 'string',
      description: '思考强度（如 low / medium / high）。**只能用该模型实际支持的档位**（list_models 会标出来）；不填=默认',
    },
  },

  async run(args = {}, env = {}) {
    const ctx = env?.ctx ?? null;
    // ★ 2026-12-14 修（DSH 0.3.0-rc.2 / cordis 4.x 兼容）：裸读 `ctx.root` 会抛
    //   `cannot get property "root" without inject`（属性访问守卫，不是 undefined）。
    //   根 ctx 现在挂在 Symbol.for('cordis.root') 上 —— 用 rootOf(ctx)：符号 → try 老 .root → 退回自身。
    const root = rootOf(ctx);
    if (!root?.get) return { ok: false, msg: '拿不到宿主 ctx（需要 expose:\'all\'）' };

    const me = String(env?.exec?.agent?.id ?? env?.exec?.sessionId ?? '').trim();
    // ★ C5：必须在顶层作用域声明，供 list_models 与 create 两条分支共同使用（51ab5a7 错放进 if 块会导致 create 分支 ReferenceError）
    const svc = (k) => { try { return root.get(k); } catch { return undefined; } };

    // ── 2026-12-07：action='list_models' —— 先查再建 ──
    if (String(args?.action ?? 'create').trim().toLowerCase() === 'list_models') {
      const llm = svc('llm');
      try {
        if (!llm || typeof llm.listProviders !== 'function') {
          const keys = (o) => (o && typeof o === 'object' ? Object.keys(o).join(',') : String(o));
          return {
            ok: false,
            msg: '宿主没有可用的 llm 服务\n  root keys: ' + keys(root) + '\n  svc(llm)=' + typeof llm,
          };
        }
        const provs = await llm.listProviders();
        if (!Array.isArray(provs) || !provs.length) {
          return { ok: false, msg: 'llm.listProviders() 返回空（没有配置任何 provider / API Key）' };
        }
        const lines = [`共 ${provs.length} 个服务商：`];
        const flat = [];
        for (const p of provs) {
          const pid = typeof p === 'string' ? p : String(p?.id ?? '');
          if (!pid) continue;
          let list = [];
          try { list = [...(await llm.listModels(pid))]; } catch { list = []; }
          lines.push('');
          lines.push(`【${pid}】${list.length} 个模型`);
          for (const m of list.slice(0, 40)) {
            const id = String(m?.id ?? m?.name ?? '');
            const nm = m?.name && m.name !== id ? `（${m.name}）` : '';
            const ef = m?.reasoningEfforts ?? m?.efforts ?? null;
            const efStr = Array.isArray(ef) && ef.length ? `  强度: ${ef.join(' / ')}` : '';
            lines.push(`  · ${id}${nm}${efStr}`);
            flat.push({ provider: pid, id, name: m?.name ?? null, efforts: ef });
          }
          if (list.length > 40) lines.push(`  … 还有 ${list.length - 40} 个`);
          if (!list.length) lines.push('  （这个 provider 没返回模型，可能需要配 API Key）');
        }
        lines.push('');
        lines.push('用法：session_create({ provider:"deepseek", model:"deepseek-chat", effort:"high", task:"…" })');
        return { ok: true, list: flat, msg: lines.join('\n') };
      } catch (e) {
        return { ok: false, msg: 'list_models 失败: ' + String(e?.message ?? e) };
      }
    }
    const sc = svc('sessionController');
    if (!sc || typeof sc.create !== 'function') {
      return { ok: false, msg: '宿主没有可用的 sessionController.create()（跨会话创建就靠它；请确认 dsh web 宿主版本）' };
    }
    const out = [`我=${me.slice(0, 8)}…  服务: sessionController ✓`];

    // ── 解析目标工作区 → workspaceId（关键：只给 cwd 会落"未分组工作区"；兼容 DSH 0.3 w.path 与 0.4 environments.mainDirectory）──
    const wantWs = String(args?.workspace ?? args?.cwd ?? '').trim();
    let workspaceId = '';
    let wsPath = '';
    let myCwd = '';
    try {
      const reg = svc('workspaceRegistry');
      const list = (reg?.list?.() ?? []).filter(Boolean);
      const wsDirs = (w) => {
        const dirs = [];
        try {
          const envId = w?.defaultEnvironmentId ?? w?.record?.defaultEnvironmentId;
          if (envId && typeof reg?.environments?.mainDirectory === 'function') {
            const d = String(reg.environments.mainDirectory(envId) ?? '').trim();
            if (d) dirs.push(d);
          }
          const envObj = envId && typeof reg?.environments?.get === 'function' ? reg.environments.get(envId) : null;
          if (Array.isArray(envObj?.resources)) {
            for (const r of envObj.resources) {
              const d = String(r?.directory ?? r?.path ?? '').trim();
              if (d && !dirs.includes(d)) dirs.push(d);
            }
          }
        } catch { /* ignore */ }
        const legacy = String(w?.path ?? w?.record?.path ?? '').trim();
        if (legacy && !dirs.includes(legacy)) dirs.push(legacy);
        return dirs;
      };
      const wsOwns = (w, sidCheck) => {
        if (!sidCheck) return false;
        try { if (typeof w?.accounts === 'function') return Boolean(w.accounts(sidCheck)); } catch { /* ignore */ }
        try { if (Array.isArray(w?.sessionIds) && w.sessionIds.includes(sidCheck)) return true; } catch { /* ignore */ }
        try { if (Array.isArray(w?.record?.sessionIds) && w.record.sessionIds.includes(sidCheck)) return true; } catch { /* ignore */ }
        return false;
      };
      const mine = me ? list.find((w) => wsOwns(w, me)) : null;
      if (!wantWs && mine) {
        workspaceId = String(mine.id ?? '');
        wsPath = wsDirs(mine)[0] ?? String(mine.title ?? mine.record?.title ?? '');
      } else {
        myCwd = mine ? (wsDirs(mine)[0] ?? '') : '';
        const key = wantWs || myCwd;
        if (key) {
          const k = key.toLowerCase();
          const kNorm = k.replace(/[\\/]+/g, '/').replace(/\/+$/, '');
          const normDir = (d) => String(d ?? '').toLowerCase().replace(/[\\/]+/g, '/').replace(/\/+$/, '');
          const mainDir = (w) => wsDirs(w)[0] ?? '';
          const hit =
            list.find((w) => normDir(mainDir(w)) === kNorm) ??
            list.find((w) => wsDirs(w).some((d) => normDir(d) === kNorm)) ??
            list.find((w) => String(w?.title ?? w?.record?.title ?? '').trim().toLowerCase() === k) ??
            list.find((w) => normDir(mainDir(w)).includes(kNorm)) ??
            list.find((w) => wsDirs(w).some((d) => normDir(d).includes(kNorm))) ??
            list.find((w) => String(w?.title ?? w?.record?.title ?? '').toLowerCase().includes(k));
          if (hit) {
            workspaceId = String(hit.id ?? '');
            wsPath = wsDirs(hit)[0] ?? String(hit.title ?? hit.record?.title ?? '');
          } else if (wantWs) {
            out.push(`⚠ 没匹配到工作区「${wantWs}」，改用 cwd 直传（会落"未分组"，可能不是你要的）`);
          }
        }
      }
      out.push(`工作区: ${workspaceId ? wsPath + '  (id=' + workspaceId.slice(0, 8) + '…)' : '(未指定，继承宿主默认)'}`);
    } catch (e) { out.push('工作区解析失败(继续): ' + String(e?.message ?? e)); }

    // ── ① 建会话 ──
    // ⚠️ 2026-10-12 实测纠错：`agentPreset` 是 **agent 预设**（standard / whale-girl / softwhale…），
    //   **不是权限预设** —— 传 'danger-full-access' 会报 `Unknown agent preset: danger-full-access`。
    //   权限是另一条链：permissionPresets.set(session, <权限预设名>)，完全权限 = 'danger-full-access'。
    let myPreset = 'standard';
    try {
      const list = (await svc('sessionQuery')?.listSessions?.()) ?? [];
      const mine = list.find((s) => String(s?.header?.id ?? s?.id) === me);
      if (mine?.header?.agentPreset) myPreset = String(mine.header.agentPreset);
    } catch { /* ignore */ }
    // ★ 2026-10-12 主人定：人设参数收**任何字符** —— 先按「预设名」反查 id，再按「id」匹配。
    //   匹配顺序与容忍度全在 lib/preset_resolve.mjs（按 mtime 版本化加载 ⇒ 改库不必给工具改名）。
    const wantPreset = String(args?.agent_preset ?? '').trim();
    let agentPreset = wantPreset || myPreset;
    if (wantPreset) {
      try {
        const pu = new URL('./lib/preset_resolve.mjs', import.meta.url);
        let pv = '0';
        try { pv = String(statSync(fileURLToPath(pu)).mtimeMs); } catch { /* ignore */ }
        const presetLib = await import(pv === '0' ? pu.href : pu.href + '?v=' + pv);
        const r = await presetLib.resolvePreset(root, wantPreset);
        if (r && r.error) return { ok: false, msg: out.join('\n') + '\n❌ 人设解析失败: ' + r.error };
        if (r && r.id) {
          agentPreset = r.id;
          if (r.via !== 'id') out.push('人设: 「' + wantPreset + '」→ id=' + agentPreset + '（按 ' + r.via + ' 匹配）');
        }
      } catch (e) { out.push('人设解析跳过(沿用原值): ' + String(e?.message ?? e).slice(0, 110)); }
    }
    const permPreset = String(args?.preset ?? 'danger-full-access').trim() || 'danger-full-access';
    out.push('agent 预设 = ' + agentPreset + (wantPreset ? '' : '（继承我自己）') + '  权限预设 = ' + permPreset);
    let sid = '';
    let created = null;
    // ── 2026-12-07：指定服务商 / 模型 / 思考强度 ──
    // ⚠️ 走过两个弯路，都记在这，免得后人重踩：
    //   ① DSH 的 `sessionController.create()` **不收模型**（签名只有 workspaceId/cwd/sessionId）；
    //   ② 更**不能**靠改 `agentDefaultModel.saveSelection()` —— 实测无效：那是「设置层的默认」，
    //      而新建会话读的是 web 端**当前选择**，改完回执写着 opencode、实际跑的还是 Gemini。
    // 正解（照插件 `session-manager.ts` 的 `applyModelRoute()`）：建完会话后拿到 agent，
    //   调 `agent.model.select({provider, model, reasoningEffort})` —— `/model` 就是靠它生效的。
    const wantProvider = String(args?.provider ?? '').trim();
    const wantModel = String(args?.model ?? '').trim();
    const wantEffort = String(args?.effort ?? '').trim();
    try {
      const opts = {};
      if (workspaceId) opts.workspaceId = workspaceId;
      else if (wantWs || myCwd) opts.cwd = wantWs || myCwd;
      opts.agentPreset = agentPreset;
      created = await sc.create(opts);
      sid = String(created?.sessionId ?? created?.id ?? '');
      out.push(`① sessionController.create → ${sid ? 'ok ' + sid : '返回里没 sessionId/id（键: ' + Object.keys(created ?? {}).join(',') + '）'}`);
    } catch (e) {
      out.push('① sessionController.create 抛错: ' + String(e?.message ?? e));
      return { ok: false, msg: out.join('\n') };
    }
    if (!sid) return { ok: false, msg: out.join('\n') + '\n（没拿到会话 id，中止）' };
    // ── 建完立刻设模型（正解：agent.model.select，与 /model 命令同一条路；支持唯一子串匹配且换 provider 不混拼旧 model）──
    if (wantProvider || wantModel || wantEffort) {
      try {
        let agent = null;
        try { const r = await sc.resolveAgent(sid); agent = r?.agent ?? null; } catch { /* ignore */ }
        const m = agent?.model;
        if (m && typeof m.current === 'function' && typeof m.select === 'function') {
          const cur = (m.current() ?? {});
          let targetProvider = wantProvider || String(cur.provider ?? '');
          let targetModel = wantModel || '';
          const llm = svc('llm');
          // ★ M17：按 llm.listProviders() / listModels() 做精确/唯一子串解析，且仅换 provider 时取该服务商默认首个模型（不把新 provider 与旧 cur.model 硬拼）
          if (llm && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
            try {
              const provs = (await llm.listProviders()) ?? [];
              const pids = provs.map((p) => (typeof p === 'string' ? p : String(p?.id ?? ''))).filter(Boolean);
              if (wantProvider) {
                const wl = wantProvider.toLowerCase();
                const exactP = pids.find((p) => p.toLowerCase() === wl);
                if (exactP) targetProvider = exactP;
                else {
                  const subP = pids.filter((p) => p.toLowerCase().includes(wl));
                  if (subP.length === 1) targetProvider = subP[0];
                }
              }
              const searchProviders = targetProvider ? [targetProvider] : pids;
              const candidates = [];
              for (const pid of searchProviders) {
                let list = [];
                try { list = [...(await llm.listModels(pid))]; } catch { list = []; }
                for (const it of list) {
                  const mid = String(it?.id ?? it?.name ?? '').trim();
                  if (mid) candidates.push({ provider: pid, id: mid, name: String(it?.name ?? '') });
                }
              }
              if (wantModel) {
                const ml = wantModel.toLowerCase();
                const exactM = candidates.find((c) => c.id.toLowerCase() === ml || c.name.toLowerCase() === ml);
                if (exactM) {
                  targetProvider = exactM.provider;
                  targetModel = exactM.id;
                } else {
                  const subM = candidates.filter((c) => c.id.toLowerCase().includes(ml) || c.name.toLowerCase().includes(ml));
                  if (subM.length === 1) {
                    targetProvider = subM[0].provider;
                    targetModel = subM[0].id;
                  }
                }
              } else if (wantProvider && targetProvider !== String(cur.provider ?? '')) {
                // 只换 provider 未传 model：取该服务商的第一个可用模型，不沿用旧 provider 的 cur.model
                const first = candidates.find((c) => c.provider === targetProvider);
                if (first) targetModel = first.id;
              }
            } catch { /* 查表失败时保留原值兜底 */ }
          }
          if (!targetModel && (!wantProvider || targetProvider === String(cur.provider ?? ''))) {
            targetModel = String(cur.model ?? '');
          }
          const switchedModel = targetProvider !== String(cur.provider ?? '') || targetModel !== String(cur.model ?? '');
          const next = {
            ...cur,
            provider: targetProvider,
            model: targetModel,
          };
          if (wantEffort) next.reasoningEffort = wantEffort;
          else if (switchedModel) delete next.reasoningEffort;
          await m.select(next);
          out.push(`模型 → ${next.provider}/${next.model}${next.reasoningEffort ? '  强度=' + next.reasoningEffort : ''}（agent.model.select ✓）`);
        } else {
          out.push('⚠️ 拿不到 agent.model.select()（会话还没起 agent）⇒ 模型参数没生效');
        }
      } catch (e) {
        out.push('⚠️ 设模型失败: ' + String(e?.message ?? e));
      }
    }

    // ── ② 权限：完全权限（走 permissionPresets，不在 create 里）──
    try {
      const pp = svc('permissionPresets');
      if (pp && typeof pp.set === 'function') {
        let sess = null;
        try { sess = svc('sessions')?.get?.(sid) ?? null; } catch { /* ignore */ }
        if (!sess) {
          try { const r = await sc.resolveAgent(sid); sess = r?.agent?.session ?? null; } catch { /* ignore */ }
        }
        if (sess) { await pp.set(sess, permPreset); out.push('② 权限预设 → ' + permPreset); }
        else out.push(`② 权限预设跳过（没有 live session 对象；会话默认权限等它首次唤醒后由 preset=${permPreset} 生效）`);
      } else {
        out.push('② permissionPresets 服务不可用（跳过；create 时已带 agentPreset）');
      }
    } catch (e) { out.push('② 权限设置失败(继续): ' + String(e?.message ?? e)); }

    // ── ③ 初始任务 ──
    const task = String(args?.task ?? '').trim();
    if (task && typeof sc.prompt === 'function') {
      // ✅ 权威形状（dsh-api-session-controller/lib/types/types.d.ts:319 SessionPromptRequest）：
      //   { requestId, sessionId, mode: 'queue'|'steer', content: PromptContentPart[], clientTimeZone? }
      //   之前传 {sessionId, text} 全错 —— content 位置放字符串导致内部解析炸 `signal.throwIfAborted`。
      //   mode='queue' 排队（不打断）；mode='steer' 插话（等于 qqbot 的 interject）。
      const rid = (globalThis.crypto?.randomUUID?.() ?? ('req-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)));
      // ★ 2026-12-08（取自哈基米的版本）：把**派活的来源会话 id** 带上。
      //   子会话据此知道"谁派的活"，需要回报时用 session_send 回投就有明确目标；
      //   多级子代理时尤其重要（不填 session_id 只会投给直接父会话，容易串）。
      const taskText = me ? `【来自会话 ${me}】\n${task}` : task;
      const body = [{ type: 'text', text: taskText }];
      const sig = new AbortController().signal;
      // ★ 关键：signal 是**独立的第二参数**（同文件 page(request, signal) / list(signal) / control(signal) 同款），
      //   塞进 request 里它读不到 → 报 `undefined.throwIfAborted`。
      const req = { requestId: rid, sessionId: sid, mode: 'queue', content: body };
      const shapes = [
        ['(request, signal)  mode=queue', () => sc.prompt(req, sig)],
        ['(request)         mode=queue', () => sc.prompt(req)],
        ['(request, signal)  mode=steer', () => sc.prompt({ ...req, mode: 'steer' }, sig)],
      ];
      let via = '';
      const errs = [];
      for (const [lb, fn] of shapes) {
        try { await fn(); via = lb; break; } catch (e) { errs.push(lb + '→' + String(e?.message ?? e).slice(0, 60)); }
      }
      out.push('③ 初始任务 → ' + (via ? 'ok（形式: ' + via + '）' : '全部形式被拒: ' + errs.join(' | ')));
    } else if (task) {
      out.push('③ 初始任务跳过（sessionController 没有 prompt()）');
    }

    // ── ④ 标题（可选）──
    const label = String(args?.name ?? '').trim();
    if (label && typeof sc.rename === 'function') {
      try { await sc.rename({ sessionId: sid, title: label }); out.push('④ 标题 → ' + label); }
      catch (e) { out.push('④ 标题设置失败: ' + String(e?.message ?? e).slice(0, 80)); }
    }

    // ── ⑤ 回合结束回灌钩子 ──
    let watchMsg = '未挂（watch=false）';
    if (args?.watch !== false) {
      try {
        const w = await loadWatchLib();
        // ★ 档位（主人 2026-10-12 定，2026-12-07 加四档）：
        //   1=末段回灌+转QQ / 2=只转QQ不进父 / 3=进父不唤醒+转QQ / 4=**只回灌上下文、不发QQ**（防刷屏）
        // ⚠️ 归一化逻辑在三个地方各有一份（这里、session_watch.mjs 的 normMode、lib 的 setMode），
        //    加新档位时必须**三处一起改** —— 只改两处就会出现"回执写四档、实际跑一档"。
        const mv = String(args?.mode ?? '').trim();
        const mode = /^(4|四)/.test(mv) ? 4 : (/^(2|二)/.test(mv) ? 2 : (/^(3|三)/.test(mv) ? 3 : 1));
        watchMsg = await w.register(root, {
          parentAgentId: me,
          childSessionId: sid,
          label,
          mode,
          // ★ 归属行三件套（主人 2026-10-12 定：除了短 id，还要写会话名/预设名/工作区）
          //   顺序有意义：路由键（【子会话 xxxx）在最前，后面这些即使被引用块的 60 字截掉也不影响回流。
          name: label,
          preset: agentPreset,
          workspace: String(wsPath || myCwd || '').split(/[\\/]/).filter(Boolean).pop() ?? '',
          // ★ QQ 转发用"我自己这个会话"的 sender + replyTarget：
          //   replyTarget 自带最近 msgId ⇒ 被动优先；插件的 sendMarkdown 自带 markdown→纯文本降级链。
          sender: env?.sender,
          replyTarget: env?.replyTarget,
          peerName: String(env?.replyTarget?.name ?? ''),
        }) + '  [lib=' + (w.__LIB_VERSION__ ?? '未知(旧版无版本号)') + ']';
      } catch (e) { watchMsg = '未挂（' + String(e?.message ?? e) + '）'; }
    }
    out.push('⑤ 回合结束回灌 → ' + watchMsg);

    return { ok: true, msg: out.join('\n') + `\n\n新会话 id = ${sid}\n（用 session_watch 看钩子名单；用 session_children 看血缘）` };
  },
};
