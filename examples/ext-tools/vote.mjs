/**
 * vote.mjs — 「群投票」扩展工具 v5（2026-12-06）
 *
 * v5（2026-12-06）：
 *   ① 昵称改走官方接口：GET /v2/users/{openid}/info → data.username（10 分钟内存缓存）。
 *      不再查群成员台账 —— 台账只记发过言的人，没说过话的查不到。
 *   ② 只有 AI 能结票：卡片上的「✋ 结束投票」按钮仍然在，但按下去**不会结束**，
 *      只在群里播报「谁按了」，投票继续。真结算只认 action=end（鲸鱼娘手动）。
 *
 * v4（2026-12-05）：修 add 分支的 SEP ReferenceError；结束按钮公示点击者。
 * v3（2026-10-08）：中途回执极简；多选；同按钮每人一次；末行结束按钮；选项上限 20。
 * v2：多投票并存、中途加选项、定时结束、status、结束时 appendWake。
 *
 * 安装：复制到 {数据根}/.qqbot-extensions/tools/vote.mjs，然后 tools_reload。
 */

const MAX_OPTIONS = 20;
const PER_ROW = 5;
const LETTERS = 'ABCDEFGHIJKLMNOPQRST';
const END_BTN = 'e';
const TOOL = 'vote';
const SEP_PIPE = /[|｜]/;
const SEP_ANY = /[|｜,，]/;
const NAME_TTL = 10 * 60_000;

function splitOptionRaw(raw) {
  const str = String(raw ?? '');
  const parts = SEP_PIPE.test(str) ? str.split(SEP_PIPE) : str.split(SEP_ANY);
  return parts.map((x) => x.trim()).filter(Boolean);
}

// ── 昵称：官方接口 ───────────────────────────────────────────────────
const nameCache = new Map();

async function memberName(env, openid) {
  const id = String(openid || '');
  if (!id) return '';
  const hit = nameCache.get(id);
  if (hit && Date.now() - hit.at < NAME_TTL) return hit.name;
  let nm = '';
  try {
    if (typeof env?.api === 'function') {
      const r = await env.api('/v2/users/' + encodeURIComponent(id) + '/info');
      if (r && r.ok && r.data) {
        nm = String(r.data.username || r.data.nickname || r.data.nick || '').trim();
      }
    }
  } catch { /* 接口挂了就退化 */ }
  if (nameCache.size > 800) nameCache.clear();
  nameCache.set(id, { name: nm, at: Date.now() });
  return nm;
}

async function whoOf(env, openid) {
  const id = String(openid || '');
  if (!id) return '';
  const nm = await memberName(env, id);
  const tail = '…' + id.slice(-6);
  return nm ? nm + '（' + tail + '）' : 'openid ' + tail;
}

function loadAll(env) {
  const d = env?.store && typeof env.store.load === 'function' ? env.store.load() : undefined;
  const raw = d && typeof d === 'object' && !Array.isArray(d) ? d : {};
  if (!raw.votes) {
    const migrated = { seq: 0, votes: {} };
    for (const [cardId, old] of Object.entries(raw)) {
      if (!old || typeof old !== 'object' || !Array.isArray(old.options)) continue;
      migrated.seq += 1;
      const id = 'V' + migrated.seq;
      const rec = {
        id,
        topic: String(old.topic ?? '（旧投票）'),
        options: old.options,
        votes: old.votes && typeof old.votes === 'object' ? old.votes : {},
        createdAt: Number(old.createdAt) || Date.now(),
        note: '由 v1 卡片 ' + cardId + ' 迁移',
      };
      migrated.votes[id] = rec;
      migrated.votes[cardId] = rec;
    }
    return migrated;
  }
  return raw;
}

function saveAll(env, d) {
  try { env.store.save(d); } catch { /* 落盘失败不影响本次回复 */ }
}

function choicesOf(v, openid) {
  const c = v.votes?.[openid];
  if (c === undefined) return [];
  return Array.isArray(c) ? c.slice() : [c];
}

function hasChosen(v, openid, idx) {
  return choicesOf(v, openid).includes(idx);
}

function cardBody(v, extra) {
  const lines = [
    '🗳 **' + v.topic + '**',
    '投票号：`' + v.id + '`' + (v.endsAt ? '　截止：' + new Date(v.endsAt).toLocaleString('zh-CN', { hour12: false }) : ''),
    '',
  ];
  v.options.forEach((o, i) => lines.push('**' + (LETTERS[i] ?? '?') + '**. ' + o));
  lines.push('');
  if (v.closed) {
    lines.push('⛔ 已结束（共 ' + Object.keys(v.votes).length + ' 人参与）');
    if (v.closedBy) lines.push('　　结算人：' + v.closedBy);
  } else {
    lines.push('可多选：想投几个就点几个，每个按钮每人只能点一次。');
    lines.push('收摊由鲸鱼娘来结；「✋ 结束投票」按了不会真结束，只会在群里公示是谁按的。');
  }
  if (extra) lines.push('', extra);
  return lines.join('\n');
}

function keyboardOf(voteId, options) {
  const rows = [];
  const n = Math.min(options.length, MAX_OPTIONS);
  for (let r = 0; r * PER_ROW < n; r++) {
    const buttons = [];
    for (let c = 0; c < PER_ROW; c++) {
      const i = r * PER_ROW + c;
      if (i >= n) break;
      buttons.push({
        id: 'b' + i,
        render_data: { label: LETTERS[i], visited_label: LETTERS[i] + '✓', style: 1 },
        action: {
          type: 1,
          permission: { type: 2 },
          data: 'ext:' + TOOL + ':' + voteId + ':' + i,
          unsupport_tips: '请升级QQ客户端后重试',
        },
      });
    }
    rows.push({ buttons });
  }
  rows.push({
    buttons: [
      {
        id: END_BTN,
        render_data: { label: '✋ 结束投票', visited_label: '✋ 结束投票', style: 4 },
        action: {
          type: 1,
          permission: { type: 2 },
          data: 'ext:' + TOOL + ':' + voteId + ':' + END_BTN,
          unsupport_tips: '请升级QQ客户端后重试',
        },
      },
    ],
  });
  return { content: { rows } };
}

function tallyBlock(v) {
  const people = Object.keys(v.votes).length;
  const lines = ['参与人数：**' + people + '**（可多选）'];
  v.options.forEach((o, i) => {
    const n = Object.values(v.votes).filter((c) => (Array.isArray(c) ? c : [c]).includes(i)).length;
    lines.push('· ' + LETTERS[i] + '. ' + o + ' —— **' + n + '** 票');
  });
  return lines.join('\n');
}

function pick(data, voteId) {
  const key = String(voteId ?? '').trim();
  const v = data?.votes?.[key] ?? data?.votes?.[key.toUpperCase()];
  if (!v) return null;
  if (!v.closed && v.endsAt && Date.now() >= v.endsAt) v.closed = true;
  return v;
}

async function sendCard(env, v, extra) {
  return env.markdownCard(cardBody(v, extra), keyboardOf(v.id, v.options));
}

/** 结算（只由 action=end / 定时到点 触发） */
async function finish(env, v, byWhom) {
  const first = !v.closed;
  v.closed = true;
  v.endedAt = Date.now();
  v.settledAt = Date.now();     // ★ 防止「定时到点」被补结算多次
  if (byWhom) v.closedBy = String(byWhom);
  const block = tallyBlock(v);
  try {
    await env.markdown([
      '🗳 **投票结束：' + v.topic + '**（' + v.id + '）',
      byWhom ? '由 ' + byWhom + ' 结算。' : '',
      '',
      block,
    ].filter(Boolean).join('\n'));
  } catch { /* 公示失败不影响结算 */ }
  let woke = false;
  try {
    if (typeof env.appendWake === 'function') {
      woke = (await env.appendWake('[投票结束] ' + v.id + '「' + v.topic + '」已结算：\n' + block)) !== false;
    }
  } catch { /* 通知失败不影响结算 */ }
  return { first, block, woke };
}

/**
 * ★ 2026-12-08 修（B2）：`minutes` 定时到点原来**只把 closed 置 true、不发任何消息** ——
 *   群里看到的是"投票莫名其妙结束了"，既没结算也没通知 AI，而工具描述承诺的是
 *   "多少分钟后自动结束"。现在改成**惰性补结算**：任何人下次碰这张卡（点按钮 / 查 status）
 *   时发现已到点且没结算过，就当场补一次结算 + appendWake。
 *   ⚠️ 用 `settledAt` 去重：补过就不再补；`finish` 里也会写它（手动 end 过的不会被再补一次）。
 */
async function settleIfDue(env, all, v) {
  if (!v || v.settledAt) return false;
  // ★★ 2026-12-08（CodeRabbit Minor）：兼容**旧版本已经结算过**的投票。
  //   旧版 finish() 只写 `closed` + `endedAt`，没有 `settledAt`。升级后这些老记录一到期，
  //   只看 settledAt 就会**再结算一次**：群里重复公示、AI 被重复唤醒，结算人还被改成「定时到点」。
  //   ⇒ 有 `endedAt` 就说明"结局已经发生过"（旧 finish 只在这里写它），补记 settledAt 后直接跳过。
  //   ⚠️ **不能只看 closed** —— pick 会给"尚未结算的到期投票"也置 closed（见 pick 里那行）。
  if (v.endedAt) {
    v.settledAt = Number(v.endedAt) || Date.now();
    saveAll(env, all);
    return false;
  }
  if (!(v.endsAt && Date.now() >= v.endsAt)) return false;
  if (!v.closed) v.closed = true;
  await finish(env, v, '定时到点');
  saveAll(env, all);
  return true;
}

export default {
  name: TOOL,
  description: '群投票（可多选）。start/add/status/end，最多 20 项。只有 action=end 才能真正结束；卡片上的结束按钮按了只公示是谁按的。',
  inputSchema: {
    action: { type: 'string', required: true, description: 'start=发起投票；add=加选项；status=查票数；end=结束并结算（只有这个能真结束）' },
    topic: { type: 'string', description: 'start 必填：投票题目' },
    options: { type: 'string', description: 'start/add 必填：选项，用 | 分隔（每条建议 ≤12 字，合计最多 20 条）。写了 | 时选项里的逗号不会被当分隔符' },
    voteId: { type: 'string', description: 'add/status/end 必填：投票号（start 时返回，如 V1）' },
    minutes: { type: 'number', description: '可选（仅 start）：多少分钟后自动结束；不填 = 只能由 AI 结算' },
  },

  async run(args, env) {
    const action = String(args?.action ?? 'start').trim().toLowerCase();
    const all = loadAll(env);
    all.votes = all.votes && typeof all.votes === 'object' ? all.votes : {};
    all.seq = Number(all.seq) || 0;

    if (action === 'start') {
      const topic = String(args?.topic ?? '').trim();
      const options = splitOptionRaw(args?.options);
      if (!topic) return { ok: false, msg: '缺 topic（投票题目）' };
      if (options.length < 2) return { ok: false, msg: '至少 2 个选项（用 | 分隔）' };
      if (options.length > MAX_OPTIONS) return { ok: false, msg: '选项太多：最多 ' + MAX_OPTIONS + ' 个（卡片 4 行 × 5 列，第 5 行留给结束按钮）' };

      all.seq += 1;
      const id = 'V' + all.seq;
      const minutes = Number(args?.minutes);
      const v = {
        id,
        topic,
        options,
        votes: {},
        createdAt: Date.now(),
        ...(Number.isFinite(minutes) && minutes > 0 ? { endsAt: Date.now() + minutes * 60_000 } : {}),
      };
      all.votes[id] = v;
      saveAll(env, all);

      const ok = typeof env.registerInteractionCard === 'function'
        ? env.registerInteractionCard({
          cardId: id,
          buttonIds: [...options.slice(0, MAX_OPTIONS).map((_, i) => String(i)), END_BTN],
          expireAt: Date.now() + (v.endsAt ? Math.max(24 * 3600_000, v.endsAt - Date.now() + 86400_000) : 3 * 86400_000),
        })
        : false;
      const sent = await sendCard(env, v);
      return {
        ok: !!sent,
        msg: sent
          ? '投票已发起：' + id + '「' + topic + '」，' + options.length + ' 个选项' + (v.endsAt ? '，' + minutes + ' 分钟后自动结束' : '（结算用 action=end；卡片上的结束按钮按了只公示，不会真结束）') + (ok ? '' : '；⚠️ 卡片登记失败，按钮可能点不动')
          : '发卡失败（确认在 QQ 会话里）',
      };
    }

    if (action === 'add') {
      const v = pick(all, args?.voteId);
      if (!v) return { ok: false, msg: '没找到投票 ' + args?.voteId };
      if (v.closed) return { ok: false, msg: '投票 ' + v.id + ' 已经结束了，不能再加选项' };
      const added = splitOptionRaw(args?.options);
      if (added.length === 0) return { ok: false, msg: '要加什么选项？（options 用 | 分隔）' };
      if (v.options.length + added.length > MAX_OPTIONS) {
        return { ok: false, msg: '加不下：还余 ' + (MAX_OPTIONS - v.options.length) + ' 个位（含结束按钮共 5 行）' };
      }
      const startIdx = v.options.length;
      v.options.push(...added);
      saveAll(env, all);
      if (typeof env.registerInteractionCard === 'function') {
        env.registerInteractionCard({
          cardId: v.id,
          buttonIds: [...v.options.map((_, i) => String(i)), END_BTN],
          expireAt: Date.now() + 3 * 86400_000,
        });
      }
      const newOnes = added.map((a, k) => '**' + LETTERS[startIdx + k] + '**. ' + a).join('、');
      const sent = await sendCard(env, v, '🆕 新增选项：' + newOnes + '（旧卡片上的按钮同样有效）');
      return { ok: !!sent, msg: '已给 ' + v.id + ' 加上：' + added.join('、') + '（现共 ' + v.options.length + ' 个选项）' };
    }

    if (action === 'status') {
      const v = pick(all, args?.voteId);
      if (!v) return { ok: false, msg: '没找到投票 ' + args?.voteId };
      await settleIfDue(env, all, v);   // ★ 到点了就补一次结算（否则只会默默 closed）
      saveAll(env, all);
      const tries = Number(v.endTries) || 0;
      return {
        ok: true,
        msg: (v.closed ? '【已结束】' : '【进行中】') + v.id + '「' + v.topic + '」' + (tries ? '（结束按钮被按过 ' + tries + ' 次，未生效）' : '') + '\n' + tallyBlock(v),
      };
    }

    if (action === 'end') {
      const v = pick(all, args?.voteId);
      if (!v) return { ok: false, msg: '没找到投票 ' + args?.voteId };
      const { first, block } = await finish(env, v, 'AI（鲸鱼娘）');
      saveAll(env, all);
      return { ok: true, msg: (first ? '已结束并结算' : '该投票此前已结束，重新结算') + '：' + v.id + '「' + v.topic + '」\n' + block };
    }

    return { ok: false, msg: '未知 action：' + action + '（可用：start / add / status / end）' };
  },

  async onInteraction(ctx, info) {
    const openid = String(ctx?.performer?.openid ?? ctx?.user?.openid ?? '');
    if (!openid) return '拿不到你的身份，稍后再试~';

    const all = loadAll(ctx);
    const v = pick(all, info.cardId);
    if (!v) return '这次投票不存在或已被清理。';
    // ★ 到点未结算 → 先补一次结算再往下走（否则这一票会被静默作废）
    await settleIfDue(ctx, all, v);

    // ── 结束按钮：不结束，只在群里公示是谁按的 ──────────────────
    if (String(info.buttonId) === END_BTN) {
      if (v.closed) return '投票已经结束啦，结算在上面那条消息里。';
      const who = await whoOf(ctx, openid);
      v.endTries = (Number(v.endTries) || 0) + 1;
      v.lastEndTryBy = who;
      saveAll(ctx, all);
      try {
        await ctx.markdown(
          '👀 **' + who + '** 按下了「✋ 结束投票」。\n这一票不算数，投票继续——结算只由鲸鱼娘来结（要结就在群里喊一声）。',
        );
      } catch { /* 播报失败不影响回执 */ }
      ctx.log?.('[vote] ' + v.id + ' 结束按钮被 ' + who + ' 按了（未生效，第 ' + v.endTries + ' 次）');
      return '按的不算数哦～已经把你按结束的事公示到群里了，投票照常继续。想结算喊鲸鱼娘一声就行。';
    }

    if (v.closed) return '投票已经结束啦，结算在上面那条消息里。';

    const idx = Number(String(info.buttonId ?? ''));
    if (!Number.isInteger(idx) || idx < 0 || idx >= v.options.length) return '这个选项不认识…';

    if (hasChosen(v, openid, idx)) {
      return '你已经投过「' + LETTERS[idx] + '. ' + v.options[idx] + '」了（不过还能投别的选项）';
    }
    const mine = choicesOf(v, openid);
    mine.push(idx);
    v.votes[openid] = mine;
    saveAll(ctx, all);

    const cnt = Object.values(v.votes).filter((c) => (Array.isArray(c) ? c : [c]).includes(idx)).length;
    ctx.log?.('[vote] ' + v.id + ' by=' + openid.slice(-6) + ' → ' + LETTERS[idx] + '（该项第 ' + cnt + ' 票）');
    return '✅ 「' + LETTERS[idx] + '. ' + v.options[idx] + '」+1 票（当前 ' + cnt + ' 票）';
  },
};
