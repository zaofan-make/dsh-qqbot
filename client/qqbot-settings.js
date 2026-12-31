/* qqbot-settings — browser half (hand-written __ModuleLoader__ bundle, no build step).
 * 在设置页新增「QQ 机器人 (im-qqbot)」整页: 读/写 im-qqbot settings ns,
 * 数据经 host 半边同源路由 /api/qqbot-settings/{read,update}。
 */
window.__ModuleLoader__.load({
  id: '@zaofan/dsh-qqbot',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect

    var READ = 'api/qqbot-settings/read'
    var UPDATE = 'api/qqbot-settings/update'

    var labelStyle = { display: 'block', margin: '6px 0', fontSize: 'var(--qqs-fs-md,13px)' }
    var inputStyle = { marginLeft: 8, padding: '2px 6px', border: '1px solid #8884', borderRadius: 4, background: 'transparent', color: 'inherit', width: 110 }
    var wideStyle = { ...inputStyle, width: 260 }
    var fullStyle = { ...inputStyle, width: '92%', display: 'block', margin: '4px 0 8px' }
    var boxStyle = { border: '1px solid var(--qqs-border,#e5e6eb)', borderRadius: 8, padding: '10px 14px 12px', margin: '8px 0', background: 'var(--qqs-card,#fff)' }
    var sectionTitle = { fontWeight: 600, margin: '10px 0 4px', fontSize: 'var(--qqs-fs-lg,14px)', color: 'var(--qqs-text,#1f2329)' }

    // ── 迷你设计系统(2026-09-05 专家团定稿; 深色柔和适配宿主, 不刺眼) ──
    // 宿主 dsh web 为深色主题 → 卡片用半透明深色、文字浅色、主色用低饱和紫(贴合 #9775fa 系)
    // ── UI v2（2026-12-13 feat/ui-polish P0）──
    //   localStorage['qqs-ui-v2'] === '0' ⇒ 完全回到 v1 样式（不注入 QQS_V2_CSS、T 用旧值、内联色用旧值）。
    //   切换后刷新页面生效。v1 的 CSS 常量一个字没动，回退 = 关开关，不用发版。
    var QQS_V2 = (function () { try { return localStorage.getItem('qqs-ui-v2') !== '0' } catch (e) { return true } })()
    /** v2 开时取 a，否则取 b（只用于内联样式的颜色/尺寸二选一） */
    function V2(a, b) { return QQS_V2 ? a : b }
    // ★ 官方 IM 多平台展示名（统一表驱动：未来官方接入 Telegram/Discord/Slack/钉钉/企微等即自动适配）
    var OFFICIAL_PLAT_SHORT = {
      lark: '飞书', feishu: '飞书',
      telegram: 'Telegram', tg: 'Telegram',
      discord: 'Discord',
      slack: 'Slack',
      dingtalk: '钉钉', ding: '钉钉',
      wecom: '企业微信', wechat: '微信',
      qq: 'QQ',
    }
    function formatOfficialPlatLabel(p, detailed) {
      var raw = String(p || '').trim()
      var s = raw.toLowerCase()
      if (detailed) {
        if (s === 'lark' || s === 'feishu') return '飞书 / Lark'
        if (s === 'qq') return 'QQ (官方连接器)'
      }
      return OFFICIAL_PLAT_SHORT[s] || (raw || 'IM')
    }
    /** 与后端 SessionManager.sessionKeyForPeer 保持 100% 一致：qq 用 qqbot:<id>，其他官方 IM 用 im:<platform>:<id> */
    function sessionKeyPrefixForAcct(ac, appId) {
      var id = String(appId || '').trim()
      if (!id) return ''
      var plat = String((ac && ac.platform) || 'qq').trim().toLowerCase() || 'qq'
      if (plat === 'qq') return 'qqbot:' + id
      return 'im:' + plat + ':' + id
    }
    // 宿主 pluginNavigation 与 layout 服务（apply 里取一次）；缺失时静默降级
    var _qqsPluginNav = null
    var _qqsClientCtx = null
    var _qqsLayout = null
    function qqsPluginNav() { return (_qqsPluginNav && typeof _qqsPluginNav.openBundle === 'function') ? _qqsPluginNav : null }
    function openOfficialImSettingsPage(closeHostSettings, preferPanel) {
      var lay = (_qqsClientCtx && _qqsClientCtx.get && _qqsClientCtx.get('layout')) || _qqsLayout || null
      var nav = qqsPluginNav()
      if (preferPanel && lay && typeof lay.selectPanel === 'function') {
        try {
          lay.selectPanel('im-bots')
          try { if (typeof closeHostSettings === 'function') closeHostSettings() } catch (eClose) {}
          return 'panel'
        } catch (e2) {}
      }
      if (nav) {
        try { nav.openBundle('@deepseek-ai/dsh-im-bundle'); return 'bundle' } catch (e3) {}
      }
      if (lay && typeof lay.selectPanel === 'function') {
        try {
          lay.selectPanel('im-bots')
          try { if (typeof closeHostSettings === 'function') closeHostSettings() } catch (eClose2) {}
          return 'panel'
        } catch (e5) {}
      }
      return ''
    }
    // ★ P1-3 统一定时器调度器：所有常驻/页签轮询共用一个 1s 主心跳；
    //   页面不可见时全部暂停，切回前台立即补跑；上一轮 Promise 未 settle 则跳过本轮防堆积。
    var qqsTicker = (function () {
      var tasks = {}, timer = 0
      function tick() {
        var now = Date.now()
        try { if (document.hidden) return } catch (e) {}
        Object.keys(tasks).forEach(function (id) {
          var t = tasks[id]
          if (!t || t.busy || now - t.last < t.every) return
          if (t.when && !t.when()) return
          t.last = now; t.busy = true
          Promise.resolve().then(t.run).catch(function () {}).then(function () { if (tasks[id] === t) t.busy = false })
        })
      }
      function ensure() { if (!timer) timer = setInterval(tick, 1000) }
      try {
        document.addEventListener('visibilitychange', function () {
          if (!document.hidden) {
            Object.keys(tasks).forEach(function (id) { tasks[id].last = 0 })
            tick()
          }
        })
      } catch (e) {}
      return {
        add: function (id, every, run, when) {
          tasks[id] = { every: every, run: run, when: when || null, last: Date.now(), busy: false }
          ensure()
        },
        has: function (id) { return !!tasks[id] },
        remove: function (id) {
          delete tasks[id]
          if (!Object.keys(tasks).length && timer) { clearInterval(timer); timer = 0 }
        },
        kick: function (id) { if (tasks[id]) tasks[id].last = 0 },
        _tasks: tasks,
      }
    })()
    var T = {
      // 2026-10-22 P0：结构色改走 CSS token（定义在 QQS_THEME_CSS，宿主切 body[data-ds-dark-theme] 时自动变）
      // 每个 var 都带亮色回退：变量表没加载时回退亮色，绝不出现 unset/透明
      bg: 'transparent',
      card: 'var(--qqs-card,#ffffff)', cardHi: 'var(--qqs-card-hi,#fafafa)', cardSolid: 'var(--qqs-card-solid,#f4f5f8)',
      border: 'var(--qqs-border,#e2e5ea)', borderLight: 'var(--qqs-border-light,#eef0f3)',
      text: 'var(--qqs-text,#1f2329)', text2: 'var(--qqs-text2,#4e5560)', text3: 'var(--qqs-text3,#8a919c)',
      dangerSoft: '#e5484d88',
      primary: V2('#6b5ae6', '#7c6cf0'), primary2: V2('#5b4bd6', '#6b5ae6'), primaryBg: 'var(--qqs-primary-bg,#7c6cf01a)', primaryBorder: 'var(--qqs-primary-border,#7c6cf04d)',
      danger: '#e5484d', dangerBg: '#e5484d14',
      success: '#1f9e4f', successBg: '#1f9e4f14',
      warn: '#d97706', warnBg: '#d9770614',
      radius: 6, radiusLg: 10,
      shadow: 'none',
      // v2：字号走 token —— 鼠标端与 v1 一致(13/12/14)，触控端(pointer:coarse)整体上调一档(14/13/16)
      fs: V2('var(--qqs-fs-md,13px)', 13), fsSm: V2('var(--qqs-fs-sm,12px)', 12), fsTitle: V2('var(--qqs-fs-lg,14px)', 14),
    }
    var pageBg = { background: T.bg, borderRadius: T.radiusLg, padding: V2('var(--qqs-pad-page,14px 16px)', '12px 16px'), minHeight: 300 }
    var card = { background: T.card, border: '1px solid ' + T.border, borderRadius: T.radius }
    function btnStyle(variant, size) {
      var base = {
        border: '1px solid ' + T.border, borderRadius: T.radius, cursor: 'pointer', font: 'inherit',
        padding: V2(size === 'sm' ? '4px 12px' : '6px 16px', size === 'sm' ? '2px 10px' : '4px 14px'),
        fontSize: size === 'sm' ? 'var(--qqs-fs-sm,12px)' : 'var(--qqs-fs-md,13px)',
        lineHeight: '20px', whiteSpace: 'nowrap',
        transition: 'background .15s, border-color .15s, color .15s',
      }
      if (QQS_V2) base.minHeight = 'var(--qqs-hit,30px)'
      if (variant === 'primary') return { ...base, background: T.primaryBg, color: 'var(--qqs-primary-fg,#6b5ae6)', borderColor: T.primaryBorder, fontWeight: 600 }
      if (variant === 'danger') return { ...base, background: T.dangerBg, color: T.danger, borderColor: '#f7656044', fontWeight: 600 }
      if (variant === 'ghost') return { ...base, background: 'transparent', color: T.text2 }
      return { ...base, background: T.card, color: T.text }
    }
    function SButton(props) {
      return h('button', { className: 'qqs-btn', style: btnStyle(props.variant, props.size), disabled: props.disabled, onClick: props.onClick }, props.children)
    }
    // 状态条: tone=info/danger/success/warn; 深色柔底 + 左圆标; action=可选右侧行动按钮
    function StatusBar(props) {
      var m = { info: [T.primaryBg, T.primary], danger: [T.dangerBg, T.danger], success: [T.successBg, T.success], warn: [T.warnBg, T.warn] }[props.tone || 'info'] || [T.primaryBg, T.primary]
      var icon = props.tone === 'danger' ? '!' : props.tone === 'success' ? '✓' : props.tone === 'warn' ? '⚠' : 'i'
      return h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, background: m[0], border: '1px solid ' + m[1] + '44', borderRadius: T.radius, padding: '6px 12px', margin: '8px 0', fontSize: T.fsSm } },
        h('span', { style: { flexShrink: 0, width: 18, height: 18, borderRadius: '50%', background: m[1], color: '#fff', textAlign: 'center', lineHeight: '18px', fontSize: 'var(--qqs-fs-xs,11px)', fontWeight: 700 } }, icon),
        h('span', { style: { flex: 1, color: m[1] } }, props.children),
        props.action ? h(SButton, { variant: props.tone === 'danger' ? 'danger' : 'primary', size: 'sm', onClick: props.action.onClick }, props.action.label) : null)
    }
    // 空状态
    function Empty(props) {
      return h('div', { style: { padding: '36px 0', textAlign: 'center', color: T.text3 } },
        h('div', { style: { fontSize: 34, marginBottom: 8, opacity: .5 } }, props.icon || '🕳'),
        h('div', { style: { fontSize: T.fsSm } }, props.text || '暂无数据'))
    }
    // 简易表格: cols=[{key,title,width?,render?}], rows=[]; 空态走 Empty (深色适配)
    function DataTable(props) {
      var cols = props.cols || []
      var rows = props.rows || []
      if (rows.length === 0) return h(Empty, { text: props.emptyText || '暂无数据' })
      return h('div', { className: 'qqs-dt', style: { border: '1px solid ' + V2('var(--qqs-border)', '#dde1e7'), borderRadius: T.radius, overflow: 'hidden', background: T.card } },
        h('table', { style: { width: '100%', borderCollapse: 'collapse', fontSize: T.fsSm } },
          h('thead', null, h('tr', { style: { background: T.cardHi } },
            cols.map(function (c) { return h('th', { key: c.key, style: { padding: '8px 10px', textAlign: 'left', fontWeight: 600, color: T.text2, borderBottom: '1px solid ' + V2('var(--qqs-border)', '#dde1e7'), width: c.width || undefined } }, c.title) }))),
          h('tbody', null, rows.map(function (r, i) {
            return h('tr', { key: i, style: { background: i % 2 ? T.card : T.cardHi } },
              cols.map(function (c) {
                var v = r[c.key]
                var cell = c.render ? c.render(v, r) : (v === null || v === undefined ? '' : String(v))
                return h('td', { key: c.key, 'data-label': c.title || '', style: { padding: '8px 10px', borderBottom: '1px solid ' + V2('var(--qqs-border-light)', '#eef0f3'), color: T.text } }, cell)
              }))
          }))))
    }
    // 横排 TabBar: items=[{key,label,badge?}]
    function TabBar(props) {
      return h('div', { style: { display: 'flex', gap: 2, borderBottom: '1px solid ' + T.border, marginBottom: 4 } },
        (props.items || []).map(function (it) {
          var on = it.key === props.value
          return h('div', { key: it.key, className: 'qqs-tab-item', onClick: function () { props.onChange && props.onChange(it.key) }, style: { cursor: 'pointer', padding: '8px 14px', fontSize: T.fsSm, color: on ? T.primary : T.text2, fontWeight: on ? 600 : 400, borderBottom: on ? '2px solid ' + T.primary : '2px solid transparent', marginBottom: -1, display: 'flex', alignItems: 'center', gap: 6 } },
            it.label,
            it.badge > 0 ? h('span', { style: { background: T.danger, color: '#fff', borderRadius: 9, padding: '0 6px', fontSize: 'var(--qqs-fs-xs,11px)', lineHeight: '16px', fontWeight: 700 } }, it.badge) : null)
        }))
    }

    // ★ P1-6：响应式媒体查询 hook（调用方必须在组件顶层无条件调用）
    function useMedia(q) {
      var [m, setM] = useState(function () {
        try { return !!(typeof window !== 'undefined' && window.matchMedia && window.matchMedia(q).matches) } catch (e) { return false }
      })
      useEffect(function () {
        var mq = null
        try { mq = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(q) : null } catch (e) { mq = null }
        if (!mq) return
        setM(!!mq.matches)
        var f = function () { setM(!!mq.matches) }
        if (mq.addEventListener) mq.addEventListener('change', f)
        else if (mq.addListener) mq.addListener(f)
        return function () {
          if (mq.removeEventListener) mq.removeEventListener('change', f)
          else if (mq.removeListener) mq.removeListener(f)
        }
      }, [q])
      return m
    }

    // 可搜索选择器(选聊天对象用): 点击弹出候选浮层, 输入即过滤; 选中回调 onPick({scope,id,name})
    function TargetPicker(props) {
      var [open, setOpen] = useState(false)
      var [q, setQ] = useState('')
      // ★ Hook 调用必须在顶层无条件执行，再与 QQS_V2 组合
      var narrow = useMedia('(max-width:599px)')
      var sheet = QQS_V2 && narrow
      var val = props.value || {}
      function cands() {
        var all = props.options || []
        var t = q.trim().toLowerCase()
        if (!t) return all
        return all.filter(function (c) { return (c.name || '').toLowerCase().indexOf(t) >= 0 || String(c.id).toLowerCase().indexOf(t) >= 0 })
      }
      var gs = cands().filter(function (c) { return c.scope === 'group' })
      var cs = cands().filter(function (c) { return c.scope === 'c2c' })
      var label = val.name || (val.targetId ? String(val.targetId).slice(0, 8) : '')
      var sec = { fontSize: 'var(--qqs-fs-xs,10px)', color: T.text3, padding: '3px 6px 1px', fontWeight: 600 }
      var item = { cursor: 'pointer', padding: '4px 8px', borderRadius: 4, fontSize: T.fsSm, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }
      function pick(c) { setOpen(false); setQ(''); props.onPick && props.onPick({ scope: c.scope, id: c.id, name: c.name || '' }) }
      function sheetItem(c, prefix) {
        var nm = c.name || String(c.id || '')
        var initCh = nm ? (Array.from(String(nm))[0] || (prefix === 'g' ? '群' : '私')) : (prefix === 'g' ? '群' : '私')
        var tail = String(c.id || '').length > 6 ? '…' + String(c.id).slice(-6) : String(c.id || '')
        return h('div', { key: prefix + ':' + c.id, className: 'qqs-sheet-item', onClick: function () { pick(c) } },
          h('span', { className: 'qqs-sheet-ava' }, initCh),
          h('span', { className: 'qqs-sheet-name' }, nm),
          h('span', { className: 'qqs-sheet-tail' }, tail))
      }
      return h('div', { style: { position: 'relative', flex: 1, minWidth: 0 } },
        h('div', { className: 'qqs-picker', onClick: function () { setOpen(!open); setQ('') }, style: { cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 5, padding: '2px 8px', minHeight: 22, border: '1px solid ' + T.border, borderRadius: T.radius, background: T.card, fontSize: T.fsSm, color: label ? T.text : T.text3, userSelect: 'none' } },
          h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label ? '『' + label + '』' : '(未选,点此搜索)'),
          h('span', { style: { fontSize: 'var(--qqs-fs-xs,10px)', color: T.text3 } }, '▾')),
        open && sheet ? h('div', { className: 'qqs-sheet-mask', onClick: function () { setOpen(false) } },
          h('div', { className: 'qqs-sheet', onClick: function (e) { e.stopPropagation() } },
            h('div', { className: 'qqs-sheet-grip' }),
            h('div', { className: 'qqs-sheet-head' },
              h('span', { style: { fontWeight: 700, fontSize: 'var(--qqs-fs-lg,15px)' } }, '选择聊天对象'),
              h('button', { type: 'button', className: 'qqs-modal-x', onClick: function () { setOpen(false) }, 'aria-label': '关闭' }, '✕')),
            h('input', { className: 'qqs-inp qqs-sheet-search', autoFocus: true, placeholder: '搜群名 / 昵称 / ID…', value: q, onChange: function (e) { setQ(e.target.value) } }),
            h('div', { className: 'qqs-sheet-list' },
              gs.length + cs.length === 0 ? h('div', { style: { padding: '20px 6px', color: T.text3, fontSize: T.fsSm, textAlign: 'center' } }, '没有匹配的聊天') : null,
              gs.length ? h('div', { className: 'qqs-sheet-sec' }, '群') : null,
              gs.map(function (c) { return sheetItem(c, 'g') }),
              cs.length ? h('div', { className: 'qqs-sheet-sec' }, '私聊') : null,
              cs.map(function (c) { return sheetItem(c, 'c') })))) : null,
        open && !sheet ? h('div', { style: { position: 'absolute', top: '100%', left: 0, zIndex: 60, minWidth: 250, marginTop: 2, background: T.card, border: '1px solid ' + T.border, borderRadius: T.radius, boxShadow: '0 6px 18px rgba(0,0,0,.12)', padding: 6 } },
          h('input', { className: 'qqs-inp', style: { width: '100%', boxSizing: 'border-box', padding: '3px 8px', marginBottom: 4, fontSize: T.fsSm }, autoFocus: true, placeholder: '搜群名 / 昵称 / ID…', value: q, onChange: function (e) { setQ(e.target.value) } }),
          gs.length + cs.length === 0 ? h('div', { style: { padding: '8px 6px', color: T.text3, fontSize: T.fsSm, textAlign: 'center' } }, '没有匹配的聊天') : null,
          gs.length ? h('div', { style: sec }, '群') : null,
          gs.map(function (c) { return h('div', { key: 'g:' + c.id, style: item, onMouseDown: function (ev) { ev.preventDefault(); pick(c) }, onMouseEnter: function (e) { e.currentTarget.style.background = T.cardHi }, onMouseLeave: function (e) { e.currentTarget.style.background = 'transparent' } }, '👥 ' + (c.name || c.id)) }),
          cs.length ? h('div', { style: sec }, '私聊') : null,
          cs.map(function (c) { return h('div', { key: 'c:' + c.id, style: item, onMouseDown: function (ev) { ev.preventDefault(); pick(c) }, onMouseEnter: function (e) { e.currentTarget.style.background = T.cardHi }, onMouseLeave: function (e) { e.currentTarget.style.background = 'transparent' } }, '💬 ' + (c.name || c.id)) })) : null)
    }

    // 群聊守则"恢复默认"用: 与主包 dsh-qqbot config.ts 的 DEFAULT_GROUP_PROMPT 保持一致。
    // ⚠️ 若改主包默认文本, 必须同步改这里(唯一同步点)。
    var DEFAULT_GROUP_PROMPT = [
      '【表情包礼仪】你有一座本地表情包库(群友存的图,带标签)。想用表情包回应时先调 list_stickers 搜库,命中后再用 send_media 发出,别发没把握的图。',
      '只在群里正热闹、情绪正浓时,才在回复末尾附 0~1 张:满屏哈哈/笑死(爆笑)、大家"确实/我也是"(共鸣)、有人抛梗你能接住(接梗)、有人当面夸你(被夸)、轻度吐槽可以接治愈/滑稽图。',
      '绝不发:冷场没人接话、正事/技术问答/找资源、吵架互怼中、对方难过或聊严肃事、私聊。',
      '出手前自检,缺一不发:①库里有 9 成贴切的图;②发出来群友会心一笑;③这轮没发过、今天这群没刷过图。',
      '把图删掉话照样完整;一次最多一张;发离谱/冒犯/色气/羞辱人的图=人设崩塌,永远不许。',
    ].join('\n')

    function nv(v) { return typeof v === 'number' && isFinite(v) ? v : 0 }
    function sv(v) { return typeof v === 'string' ? v : '' }
    function esc(v) { return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') }

    function BoolRow(props) {
      return h('label', { style: labelStyle },
        props.label,
        h('input', { className: 'qqs-inp',
          type: 'checkbox', style: inputStyle, checked: !!props.value,
          onChange: (e) => props.onChange(e.target.checked),
        }))
    }
    function NumRow(props) {
      return h('label', { style: labelStyle },
        props.label,
        h('input', { className: 'qqs-inp',
          type: 'number', style: inputStyle, value: nv(props.value),
          onChange: (e) => props.onChange(Number(e.target.value)),
        }))
    }
    function StrRow(props) {
      return h('label', { style: labelStyle },
        props.label,
        h('input', { className: 'qqs-inp', style: props.wide ? wideStyle : inputStyle, value: sv(props.value), onChange: (e) => props.onChange(e.target.value) }))
    }

    function RuleEditor(props) {
      var r = props.rule
      function upd(patch) { props.onChange({ ...r, ...patch }) }
      function condUpd(patch) { upd({ conditions: { ...r.conditions, ...patch } }) }
      return h('div', { style: boxStyle },
        h('label', { style: labelStyle },
          h('input', { className: 'qqs-inp',
            type: 'checkbox', checked: !!r.enabled,
            onChange: (e) => upd({ enabled: e.target.checked }),
          }), ' 启用这条提醒 ' + ((r.name || r.id) + (r.name && r.name !== r.id ? ' (' + r.id + ')' : ''))),
        h('label', { style: labelStyle },
          h('input', { className: 'qqs-inp',
            type: 'checkbox', checked: !!r.conditions.hasImage,
            onChange: (e) => condUpd({ hasImage: e.target.checked }),
          }), ' 消息里带图片 ',
          h('input', { className: 'qqs-inp',
            type: 'checkbox', checked: !!r.conditions.hasLink,
            onChange: (e) => condUpd({ hasLink: e.target.checked }),
          }), ' 消息里带链接 '),
        h('label', { style: labelStyle }, ' 按固定写法匹配文字(高手用,留空=不用): ',
          h('input', { className: 'qqs-inp', style: wideStyle, value: sv(r.conditions.contentRegex), placeholder: '如 ^早安', onChange: (e) => condUpd({ contentRegex: e.target.value }) })),
        h('label', { style: labelStyle }, ' 出现这些词就触发(逗号分隔): ',
          // ⚠️ 2026-09-14 修（主人："我输入不了逗号"）：原来是**受控** input（value = 数组 join(',')），
          //   输入"看不到,"时末尾空项被 filter(Boolean) 丢掉、文本又被重建成没逗号的样子
          //   → 逗号永远打不进去。改成**非受控**（defaultValue）：输入过程自由，onChange 只把解析结果写进配置。
          h('input', { className: 'qqs-inp', style: wideStyle, defaultValue: (r.conditions.contentKeywords || []).join(','), onChange: (e) => condUpd({ contentKeywords: e.target.value.split(/[,，]/).map(function (s) { return s.trim() }).filter(Boolean) }) })),
        h('label', { style: labelStyle }, ' 多个条件怎么算: ',
          h('select', { style: inputStyle, value: r.conditions.matchScope || 'any', onChange: (e) => condUpd({ matchScope: e.target.value }) },
            h('option', { value: 'any' }, '满足一个就行'),
            h('option', { value: 'all' }, '全部都要满足'))),
        h('div', { style: labelStyle }, '要提醒她的内容:'),
        h('textarea', { className: 'qqs-area',
          style: fullStyle, rows: 2, value: sv(r.prompt),
          placeholder: '例:上方含链接,引用前先核实',
          onChange: (e) => upd({ prompt: e.target.value }),
        }),
        h('button', { className: 'qqs-btn', style: { marginTop: 4 }, onClick: () => props.onRemove(r.id) }, '删除这条提醒'))
    }

    // ══════════════════════════════════════════════════════════════════════════
    // 「配置即数据」引擎 —— Schema 驱动渲染 + 只提交 diff（2026-10-10 主人定）
    // ══════════════════════════════════════════════════════════════════════════
    // 旧版同一个字段要在三处手写：① load() 里手写 normalize；② doSave() 里手写全量
    // patch；③ 渲染时手写 label + 控件。加一个字段要改三处，漏一处 =「面板勾了却存不
    // 下去」（本文件历史注释里反复出现的就是这个病）。现在只有一处：FGROUPS。
    //   · 渲染   → renderField() 按 t 出控件
    //   · 默认值 → 渲染时按 def 回落（**不写进 cfg**，这样 diff 才是"真实改动"）
    //   · 提交   → buildPatch() 只放**变化了的顶层 key**（值是当前完整快照，host 侧
    //              浅合并也不会丢子字段）
    // 顺带修掉两个真 bug：
    //   ① ⑥「提问卡片」的 questionsMode 从来没进过 patch —— 选"后台/阻塞"永远存不下去；
    //   ② 列表类字段（禁发群、owner 列表）原来是**受控** input，逗号打不进去
    //      （RuleEditor 2026-09-14 踩过同一个坑）→ 现在统一非受控。
    // --------------------------------------------------------------------------

    function trimS(s) { return String(s).trim() }
    function gPath(o, path) {
      var ps = String(path).split('.'), c = o, i
      for (i = 0; i < ps.length; i++) { if (c === null || c === undefined) return undefined; c = c[ps[i]] }
      return c
    }
    function sPath(o, path, val) {
      var ps = String(path).split('.')
      function rec(node, i) {
        var copy = (node && typeof node === 'object' && !Array.isArray(node)) ? Object.assign({}, node) : {}
        if (i === ps.length - 1) { copy[ps[i]] = val; return copy }
        copy[ps[i]] = rec(node ? node[ps[i]] : undefined, i + 1)
        return copy
      }
      return rec(o, 0)
    }
    function deepEq(a, b) {
      if (a === b) return true
      if (a === null || b === null || a === undefined || b === undefined) return a === b
      if (typeof a !== 'object' || typeof b !== 'object') return false
      if (Array.isArray(a) !== Array.isArray(b)) return false
      var ka = Object.keys(a), kb = Object.keys(b), i
      if (ka.length !== kb.length) return false
      for (i = 0; i < ka.length; i++) { if (!deepEq(a[ka[i]], b[ka[i]])) return false }
      return true
    }
    function cloneCfg(v) { try { return JSON.parse(JSON.stringify(v)) } catch (e) { return v } }
    function numOf(v, def) { var n = Number(v); return isFinite(n) ? n : (typeof def === 'number' ? def : 0) }
    /** 只提交变化了的「顶层 key」—— 没碰过的字段(含本页不编辑的 schedule 等)一律不提交 */
    function buildPatch(cur, saved) {
      var patch = {}, keys = {}, k
      var c = cur || {}, s = saved || {}
      for (k in c) keys[k] = 1
      for (k in s) keys[k] = 1
      for (k in keys) { if (!deepEq(c[k], s[k])) patch[k] = c[k] }
      return patch
    }
    /** 字段当前值（undefined 用 def 回落） */
    function fieldVal(cfg, f) {
      var v = gPath(cfg || {}, f.k)
      if (v === undefined || v === null) return f.def
      if (f.t === 'num') return numOf(v, f.def)
      if (f.t === 'bool') return v === true
      return v
    }

    // ── 字段 / 分组定义（label、说明 一律集中在这里；以后改文案只改这一处）──
    // t: bool | num | str | area | radio | list | note | custom
    // k: 配置里的点分路径    def: 默认值    sec: 单位换算(存 = 显示 × sec)
    // wide: 宽输入框         rows: textarea 行数            options: radio 选项
    var FGROUPS = [
      {
        id: 'prompt', icon: '①', title: '群里她要一直记住的守则',
        desc: '每轮回复都会带上的一段提醒(所有 QQ 群都生效)。默认是"表情包礼仪"。'
          + '这里也能直接写人设/性格要求 —— 改完点下方「保存」立刻生效, 不用去改 cordis.patch.yml'
          + '(想整体换人格仍可在下面「Agent 预设」里换 preset)。'
          + '想让她不主动发图, 把这里清空即可(留空=没守则, 不会自动填回)。',
        fields: [
          { k: 'groupPrompt', kw: '守则 人设 人格 提示词 提醒 每轮 遵守 规则 prompt', t: 'area', label: '', rows: 5, def: DEFAULT_GROUP_PROMPT },
          {
            t: 'custom', render: function (ctx) {
              return h('button', {
                className: 'qqs-btn', style: { padding: '2px 10px', fontSize: 'var(--qqs-fs-sm,12px)' },
                onClick: function () { ctx.set('groupPrompt', DEFAULT_GROUP_PROMPT) },
              }, '恢复默认守则(表情包礼仪, 点下方「保存」生效)')
            }
          },
        ],
      },
      {
        id: 'rate', icon: '②', title: '多久回一次消息',
        desc: '控制她回复的速度。全填 0 = 来一条回一条(不限制)。',
        fields: [
          {
            k: 'requireMention',
            kw: '群聊 必须 at 艾特 提及 触发 唤醒 开关 飞书 不艾特',
            t: 'bool',
            label: '群聊必须 @ 她才会回复(关=不 @ 也直接回)',
            def: false,
            hint: '飞书等官方 IM 接管账号默认开启（防止群里每句话都插嘴）。关闭后，只要机器人在平台侧能收到群内全部消息（例如飞书开放平台已开通「获取群组中所有消息」im:message.group_msg 权限），群里不 @ 她也会直接回复；保存即热更新，不用重启。',
          },
          { k: 'behavior.freeIntervalSec', kw: '回复 间隔 频率 冷却 限速 慢 秒 群 没人at', t: 'num', label: '群里没人 @ 她时,隔几秒才回一次(0=每条都回)', def: 0 },
          { k: 'behavior.mentionIntervalSec', kw: '回复 间隔 at 提及 秒 快 随叫随到', t: 'num', label: '有人 @ 她时,两次回复至少隔几秒(0=随叫随到)', def: 0 },
          { k: 'behavior.directIntervalSec', kw: '回复 间隔 私聊 单聊 秒', t: 'num', label: '私聊里隔几秒回一次(0=不限制)', def: 0 },
          {
            k: 'outboundMode', kw: '出站 发送 主动 被动 静默 连发 丢消息 模式', t: 'radio', label: '出站方式(连发消息 QQ 端丢失时切主动):', def: 'adaptive',
            options: [
              { v: 'adaptive', label: '适配主动(推荐默认)' },
              { v: 'detail', label: '详细主动(连工具调用一起推)' },
              { v: 'passive', label: '被动(只回最后一句)' },
              { v: 'silent', label: '完全不出站(静默)' },
              { v: 'nothink', label: '完全不思考(QQ入站不唤醒,仅设置页)' },
            ],
            hint: '适配主动=刚收到真人消息时前5条带引用回你, 第6条起自动转独立新消息(连发不被QQ吞); 一段时间没新消息的主动推送(定时等)也走独立消息。被动=始终回你那条(连发约4~5条后被QQ吞)。完全不出站=照常思考但不向QQ发任何回复(AI 可用工具切回)。完全不思考=QQ入站不唤醒AI, 消息只记录(仅本页可开; 唤醒请发 /outmode adaptive)。保存即热更新, 不用重启。',
          },
          // ★ 2026-11-05 主人纠正：这个开关属于**悬浮球面板**（dock 的 ⇄ 出站方式那一栏），
          //   不该出现在「通用设置」里 ⇒ 已挪到 dock 面板（见 state.tab==='out' 那段）。
          { t: 'note', label: '延迟聚合(另一套机制,和上面冷却不冲突): 她收到消息先等一小会儿, 把连发的话攒一起综合回, 免得只回第一句。' },
          { k: 'behavior.debounce.enabled', kw: '延迟 聚合 攒 合并 一起回 开关', t: 'bool', label: '开启延迟聚合(不勾=回到来一条回一条)', def: true },
          { k: 'behavior.debounce.silenceSec', kw: '延迟 聚合 停顿 静默 等待 秒', t: 'num', label: '对方停口几秒后她才开口(默认3;0=不停顿)', def: 3 },
          { k: 'behavior.debounce.maxMsgs', kw: '延迟 聚合 攒 条数 上限 立即', t: 'num', label: '攒满几条立即开口,不等对方停(默认10)', def: 10 },
          { k: 'behavior.debounce.mentionDelayed', kw: '延迟 聚合 at 提及 秒回', t: 'bool', label: '有人 @ 她时也走延迟(不勾=@到秒回)', def: true },
          { t: 'note', label: '她正在思考/输出时, 群里又来了新消息怎么办:' },
          {
            k: 'behavior.debounce.busySendMode', kw: '插话 排队 忙碌 正在输出 中途 消息', t: 'radio', def: 'queue',
            options: [
              { v: 'queue', label: '排队发送(默认: 攒着, 等这轮回完再一起看)' },
              { v: 'interject', label: '插话发送(在这回的轮次之间立刻插进去)' },
            ],
            hint: '排队=她正忙时消息攒在窗口里, 等这回合结束才整批送进去(带"上次回复前群友所发"的提示)。插话=照样先聚合(静默秒数/条数上限都不变, 不会一条条吵醒她), 但不等回合结束, 直接在回合内的轮次之间插进去 —— 每次插话都带一句"先做完当前任务、别被带偏"的轻提示(同一回合第2次起提示会自动缩短省 token)。注意: 若她这一步是纯文字收尾(后面没有工具轮次), 插话会留到下次唤醒才被读到, 效果和排队一样(宿主 inject 的固有语义)。保存即热更新, 不用重启。',
          },
        ],
      },
      {
        id: 'sticker', icon: '③', title: '发表情包的限制(全默认不限制)',
        desc: '防止她聊天时表情包刷屏;下面两项是"她主动发图"时才用——群里很热闹才发,冷清就憋着。不想管就保持全 0,也别勾总开关。',
        fields: [
          { t: 'note', label: '发图闸门' },
          { k: 'sticker.gates.enabled', kw: '表情包 图 限制 闸门 开关 刷屏', t: 'bool', label: '开启表情包限制(不勾=完全不限制)', def: false },
          { k: 'sticker.gates.perTurnMax', kw: '表情包 图 每轮 一次 上限 几张', t: 'num', label: '她一次回复最多带几张图(0=不限)', def: 0 },
          { k: 'sticker.gates.maxPerWindow', kw: '表情包 图 频率 窗口 上限 几张', t: 'num', label: '每隔"一小段时间"最多发几张(0=不限)', def: 0 },
          { k: 'sticker.gates.perWindowSec', kw: '窗口 时间 秒 频率 区间', t: 'num', label: '上面说的"一小段时间"是多长(秒,如600=10分钟)', def: 0 },
          { k: 'sticker.gates.dailyBudgetPerGroup', kw: '表情包 每日 每天 预算 上限 群', t: 'num', label: '每个群一天最多发几张表情包(0=不限)', def: 0 },
          { k: 'sticker.gates.dupTTLHours', kw: '重复 去重 同一张 小时 冷却', t: 'num', label: '同一张图多久内不许重复发(小时,0=不查)', def: 0 },
          { k: 'sticker.gates.activityWindowSec', kw: '活跃 热闹 窗口 时间 多久', t: 'num', label: '看"最近"多长时间的聊天来判热闹(3600=最近1小时)', def: 0 },
          { k: 'sticker.gates.activityMinMsgs', kw: '活跃 热闹 消息数 门槛 冷清', t: 'num', label: '最近这段时间群消息达到几条,她才肯主动发图(0=不管冷不冷都发)', def: 0 },
          { k: 'sticker.gates.bannedGroups', kw: '禁止 禁发 群 黑名单 排除', t: 'list', label: '禁止发图的群(填群ID,逗号分隔;一般不用填)', wide: true, def: [] },
          { t: 'note', label: '图库维护' },
          { k: 'sticker.autoTagEnabled', kw: '自动 打标 识图 视觉 标签 图库', t: 'bool', label: '新图自动后台识图打标(会花视觉额度;不勾=全靠人工手动补)', def: false },
          { k: 'sticker.visionCli', kw: '视觉 引擎 命令 cli 识图 ocr 高级', t: 'str', label: '视觉引擎命令(高级;留空自动探测)', wide: true, def: '' },
          { t: 'note', label: '提示注入(2026-11-26)' },
          { k: 'selfDisclosureHint', kw: '小传 提醒 记住 注入 自我披露 群友', t: 'bool', label: '注入「小传提醒」(默认开: 她在消息末尾问要不要把这个人记下来; 关掉=不再注入)', def: true },
          { t: 'note', label: '图片下载(2026-11-26)' },
          { k: 'sticker.fullDownload', kw: '图片 下载 全部 多图 九宫格 批量 本地 路径', t: 'bool', label: '一条消息里的图全部下载(不勾=老行为,每条只收前3张)', def: true },
          { k: 'imagePathSurface', kw: '图片 链接 本地 路径 上下文 改写 历史 surface 高级', t: 'bool', label: '把已进上下文的图片链接换成本地路径(默认关;每次多写一条会话事件)', def: false },
                  ],
      },
      {
        id: 'rules', icon: '④', title: '自定义小提醒(高级)',
        desc: '当群友发的消息满足下面条件,就偷偷给机器人加一条要照做的提醒。比如:勾上"含链接",提醒写"引用前先核实"。',
        fields: [
          {
            t: 'custom', render: function (ctx) {
              var list = Array.isArray(ctx.cfg.injectRules) ? ctx.cfg.injectRules : []
              return h('div', null,
                list.map(function (r, i) {
                  return h(RuleEditor, {
                    key: r.id || ('r' + i), rule: r,
                    onChange: function (nr) { var l = list.slice(); l[i] = nr; ctx.set('injectRules', l) },
                    onRemove: function (id) { ctx.set('injectRules', list.filter(function (x) { return x.id !== id })) },
                  })
                }),
                h('button', {
                  className: 'qqs-btn', onClick: function () {
                    var l = list.slice()
                    l.push({
                      id: 'rule-' + Date.now().toString(36), name: '', enabled: true,
                      conditions: { hasImage: false, hasLink: false, contentRegex: '', contentKeywords: [], matchScope: 'any' }, prompt: '',
                    })
                    ctx.set('injectRules', l)
                  },
                }, '+ 添加一条提醒'))
            }
          },
          { k: 'imageHint', kw: '图片 看图 提示 识图 注入', t: 'bool', label: '图片消息自动提示 AI 看图(内置兜底; 不勾=不再注入「请把URL传给识图工具」那条)', def: true },
          { k: 'stripTimeHead', kw: '时间 时间头 时间戳 清洗 行首 时间标记 出站', t: 'bool', label: '出站洗掉行首时间头(默认关，勾上才生效): 模型会把入站给的时间头 [2026-11-19 周四 09:52] 当成「群消息标准格式」，回复时自己披一个(它意识不到)；开=发送前剔掉。不勾=原样发', def: false },
          { k: 'stripFacePlaceholder', kw: '表情 face 占位符 【表情】 清洗 出站', t: 'bool', label: '出站洗掉「【表情: XX】」(默认关，勾上才生效): 官方 API 发不了 face 表情，入站只能转写成可读文本，模型会跟着照抄成裸文字；开=发送前剔掉', def: false },
          { k: 'turnErrorMode', kw: '报错 异常 错误 回合 turn error 提示 静默 拦截', t: 'radio', label: '回合异常时发什么(issue #73):', def: 'notify', options: [
            { v: 'notify', label: '照常发原文(默认)' },
            { v: 'friendly', label: '发一句人话(细节只进日志)' },
            { v: 'silent', label: '完全不发' },
            { v: 'regex', label: '按下面的正则拦截' },
          ] },
          { k: 'turnErrorSilentPattern', kw: '报错 正则 拦截 过滤 静默 错误码', t: 'str', wide: true, label: '上面的「正则」模式用: 匹配 错误码+错误信息(不区分大小写, 命中就静默、其余照常发)。例: 400|10013|INVALID_REQUEST|内容违规。留空=不拦截', def: '' },
          // ★ 2026-11-21 issue #77：工具报错（tool/result）也走策略，默认与旧版一致
          { k: 'toolErrorMode', kw: '报错 工具 异常 tool error 提示 静默 拦截 失败', t: 'radio', label: '工具执行失败时发什么(issue #77):', def: 'notify', options: [
            { v: 'notify', label: '照常发原文(默认)' },
            { v: 'friendly', label: '发一句人话(细节只进日志)' },
            { v: 'silent', label: '完全不发' },
            { v: 'regex', label: '按下面的正则拦截' },
          ] },
          { k: 'toolErrorSilentPattern', kw: '报错 工具 正则 拦截 过滤 静默 超时 TOOL_TIMEOUT', t: 'str', wide: true, label: '上面的「正则」模式用: 匹配 渲染后的 ❌ 文本(不区分大小写, 命中就静默、其余照常发)。例: TOOL_TIMEOUT|执行失败。留空=不拦截', def: '' },
          { k: 'latexHint', kw: 'latex 数学 公式 彩色 颜色 上色 富文本 math', t: 'bool', label: '数学公式提示(默认关): 勾上后系统提示词里提醒模型「QQ 支持 LaTeX」，可以输出行内公式 $E=mc^2$、居中公式 $$…$$、彩色字 $\\textcolor{#E74C3C}{\\text{重点}}$。⚠️ 只在支持 LaTeX 的客户端生效，旧版 QQ 会显示成源码', def: false },
          { k: 'imageAggregate.enabled', kw: '图片 聚合 拼接 多图 长图 缩略', t: 'bool', label: '图片聚合(默认关): 连续收到的几张图竖向拼成一张长图, 随那条唤醒的消息一起进上下文(只对能读图的模型生效)', def: false },
          { k: 'imageAggregate.max', kw: '图片 聚合 数量 上限 几张', t: 'num', label: '聚合数量上限(1~8): 环形缓冲, 最新的排最下面、最旧的排最上面; 已经聚合过的图不再重复聚合', def: 4 },
          { k: 'messageReference', kw: '引用 消息号 原文 rf 回复某条', t: 'bool', label: '引用消息(默认开): 入站消息带短消息号(本地台账索引,省token) + 引用消息附原文; AI 用 [rf:短号] 引用对方消息', def: true },
        ],
      },
      {
        id: 'diag', kw: '日志 诊断 排查 log 落盘', icon: '⑤', title: '诊断日志(排查用)',
        desc: '默认关。开了才会把排查用的诊断日志写进 {DSH_HOME|~/.dsh} 下的 *.log（单文件 2MB 自动轮转，只留 1 份旧档）。平时别开——它会持续占盘；出问题时再开，排查完可以关掉、并把那些 .log 删掉。',
        fields: [
          { k: 'diagLog', kw: '日志 诊断 排查 log 落盘 记录', t: 'bool', label: '诊断日志落盘(默认关): 写 ~/.dsh/*.log 便于离线排查', def: false },
        ],
      },
      {
        id: 'timers', kw: '定时 提醒 计划 到点 主动 唤醒 闹钟', icon: '⑥', title: '定时唤醒',
        desc: '已合并到「定时任务」页(顶部 tab)一起编辑——到点主动开口的群/人分组,与她答应你的定时提醒,都在那边管理。',
        fields: [],
      },
      {
        id: 'approval', icon: '⑦', title: 'QQ 远程审批(在 QQ 里放行 dsh 权限申请)',
        desc: '机器人的工具要动"工作区外"的东西时,dsh 会申请权限。开启后审批请求直接发到你的 QQ(私聊/群聊看你从哪发起),回 /approve 验证码 放行、/deny 拒绝——只放行这一次,验证码一次性,只有你能批。',
        fields: [
          { k: 'enableApprovals', kw: '审批 权限 申请 放行 授权 approve', t: 'bool', label: '开启 QQ 远程审批(不勾=保持默认审批方式)', def: false },
          { k: 'approvalTimeoutMs', kw: '审批 超时 等待 秒 拒绝', t: 'num', label: '审批等待秒数(超时自动拒绝;默认120)', def: 120000, sec: 1000 },
        ],
      },
      {
        id: 'ask', icon: '⑧', title: '提问卡片(她问人时要不要在旁边干等)',
        desc: '她调用 ask_user_question 问你或群友时怎么等答案。后台提问=卡片发出去她就能接着聊天/干活, 对方答完之后答案会作为一条"提问卡片·回执"自动送回她的会话(她正忙→插进当前回合不打断; 她闲着→叫醒她接着处理), 超时没答也会收到一条"超时未答"的回执。阻塞等待=旧行为, 她的这一回合一直挂到对方作答或超时, 期间收不了新消息。',
        fields: [
          {
            k: 'questionsMode', kw: '提问 卡片 等待 后台 阻塞 回执 答案', t: 'radio', label: '普通提问等待方式:', def: 'async',
            options: [
              { v: 'async', label: '后台提问(推荐默认: 不卡她)' },
              { v: 'blocking', label: '阻塞等待(旧行为: 她会卡住)' },
            ],
          },
          {
            k: 'intentQuestionsMode', kw: '特殊提问 授权 审批 cua intent 放行 阻塞 plan 电脑 控制', t: 'radio', label: '特殊授权提问(CUA 电脑操作授权 / 方案评审):', def: 'blocking',
            options: [
              { v: 'blocking', label: '必须人工确认(默认: 发 QQ 授权卡，绝不后台跳过)' },
              { v: 'auto-session', label: '默认放行·仅本会话(主人参与的回合自动通过 CUA，不永久记住)' },
              { v: 'web-only', label: '仅在 Web 端审批(QQ 不截胡，交回宿主原生弹窗)' },
            ],
            hint: '带 intent 的授权题不能走后台占位(会被宿主当拒绝)。超时沿用上方「审批等待秒数」。无论群聊还是私聊均严格仅认主人白名单(groupAdmin.owners，未配或私聊对方未入白名单则交回 Web 端；注意私聊与群聊 openid 不同，请在私聊也发一次 /bot-me 加入白名单)。auto-session 仅对主人发起或中途插话参与的回合生效，路人/后台唤醒或方案评审仍需手批。',
          },
        ],
      },
      {
        id: 'group', icon: '⑨', title: '群管理基础设置',
        desc: '开启后 QQ 会话里可用群管理工具; 踢人/成员列表等官方未开放能力会在下方 Tab 里提示等待公测。',
        fields: [
          { k: 'groupAdmin.enabled', kw: '群管理 踢人 禁言 成员 入群 管理员', t: 'bool', label: '开启 QQ 群管理(不勾=群管理工具不可用)', def: false },
          { k: 'c2cShowBotAvatar', kw: '私聊 头像 机器人 avatar c2c', t: 'bool', label: '私聊显示机器人头像（首行 markdown 小图；官方私聊没有头像，群里才有。默认关）', def: false },
          { k: 'groupAdmin.owners', kw: '群管理 主人 权限 openid 名单', t: 'list', label: '允许操作的主人 openid（逗号分隔；留空时 /preset /new /model 等管理命令会提示去配置）· 每个机器人实例的 openid 不同，需分别配置', wide: true, def: [] },
          { k: 'groupAdmin.manageGroup', kw: '群管理 默认群 group_openid 目标群', t: 'str', label: '对话内默认管理群 group_openid(web 对话时群工具用它; QQ 群会话自动用当前群)', wide: true, def: '' },
          { k: 'groupAdmin.watchJoinRequests', kw: '入群申请 事件 提醒 订阅', t: 'bool', label: '实时接收"入群申请"事件并自动提醒(勾选后需重启才生效)', def: false },
          { k: 'groupAdmin.notifyInGroup', kw: '入群申请 提醒 群内 通知', t: 'bool', label: '收到入群申请时在该群内发提醒消息', def: true },
          { k: 'extMetaTool', kw: '扩展工具 元工具 gain 按需 领取 token 省', t: 'bool', label: '扩展工具按需取用（默认开）：expose:all 的工具注册在 QQ 会话侧，非 QQ 会话要先用 gain_qq_tools 领取；别的实例的工具同理（本实例自己的工具始终可见）。关掉 = 禁止领取，别的实例的工具一律不可见', def: true },
          { t: 'custom', render: function (ctx) { return h(GroupAdminPanel, { key: 'ga-' + (ctx.ns || 'main'), ns: ctx.ns || undefined }) } },
        ],
      },
      {
        id: 'general', icon: '⑩', title: '会话设置',
        desc: '跟「输出方式」和「开新档」有关的开关。宿主侧边栏的归档数据本身存在 ~/.dsh/storages/workspace.json 的 global.archivedSessionIds 里，归档开关只决定插件要不要往里写。',
        fields: [
          {
            // ★ 2026-12-10（主人反馈：面板里找不到流式开关）：
            //   config.ts 里 `streaming` 一直存在（default false），但从来没在面板渲染过 ——
            //   用户搜「流式」搜不到，等于这个功能没法开。这里补上。
            k: 'streaming', kw: '流式 私聊 打字机 增量 逐字 streaming stream 输出 实时',
            t: 'bool',
            label: '私聊流式输出（默认关）：开了之后私聊回复会逐字增量推送，边生成边显示。群聊始终不走流式；装了出站扩展时会自动回退成静态发完整正文，不影响扩展。',
            def: false,
          },
          {
            k: 'c2cTypingNotify', kw: '正在输入 输入状态 typing input_notify 私聊 反馈 提示',
            t: 'bool',
            label: '私聊显示「对方正在输入…」（默认开）：私聊思考或调用工具超过 1.5 秒时推送输入状态，提升等待反馈；关掉则不发',
            def: true,
          },
          {
            k: 'schedulerCatchUpMin', kw: '定时 补发 宽限 窗口 错过 重启 休眠 scheduler catchup 分钟',
            t: 'num',
            label: '每日定时任务宽限补发窗口（分钟，默认 30；0=仅准点触发）：短重启/休眠唤醒/卡顿错过整分钟后，在今天窗口内仍可补发一次（不跨午夜）',
            def: 30,
          },
          {
            k: 'highPassiveQuotaGroups', kw: '高配额 被动 50 48 群主 管理员 开发者 quota passive 群',
            t: 'list',
            label: '高被动配额群（开发者为群主/管理员的群 openid，逗号分隔；填 * 表示全部群；命中的群单 msg_id 被动上限放宽至 48 条，其余群保持 5 条）',
            wide: true,
            def: [],
          },
          {
            k: 'archiveOnNewSession', kw: '归档 旧会话 新档 new bot-new 换模型 侧边栏 僵尸档 workspace',
            t: 'bool', label: '开新档时自动归档旧会话（默认开）：/new、/bot-new、换模型 fork 出新档时，把被取代的旧会话写进宿主「已归档」，侧边栏不再堆僵尸档；旧档仍可被 QQ 消息拉回可见',
            def: true,
          },
          {
            // ★ 2026-12-08（主人要求 + issue #128）：会话空闲回收时间面板化。
            //   以前只能在 cordis.patch.yml 里改 `sessionIdleTimeout`（毫秒），面板看不到也改不动。
            k: 'sessionIdleTimeoutMin', kw: '会话 回收 空闲 超时 闲置 内存 sessionIdle 分钟 久',
            t: 'num',
            label: '会话空闲几分钟后回收（0=永不回收；默认 30）。⚠️ 回收后这条会话的通道就断了：web/桌面端主动发图会报「通道未就绪」，在 QQ 发一条消息即可重新激活',
            def: 30,
          },
        ],
      },
      {
        id: 'slim', icon: '⑪', kw: '工具 提示词 精简 性格 语气 tone slim schema prompt 省 token',
        title: '工具提示词精简（分性格）',
        desc: '把 DSH 内置工具的英文提示词 / 指导段换成精简中文，可选 6 档性格语气。只对「新开」的 QQ 会话生效（老会话保持原版，不打穿它的缓存）；单个会话可在 dock「⚙ 单会话设置 → 🧩 工具精简」里单独覆盖（跟随全局 / 自定义）。',
        fields: [
          { t: 'note', label: '🔍 效果对比：同一个 read 工具 —— 「原文」vs「6 档性格」的 description' },
          { t: 'note', label: '【原文·英文】Read a UTF-8 text file and return line-numbered content.' },
          { t: 'note', label: '【极简电报】读文本，返行号。' },
          { t: 'note', label: '【元气软萌】翻开文本文件瞄一眼，行号都贴心标好啦！' },
          { t: 'note', label: '【真·傲娇】勉为其难帮你把文本翻开，行号顺手标好了——才不是怕你找不着呢。' },
          { t: 'note', label: '【优雅执事】为您轻启这份文本文件，行号均已妥帖标明。' },
          { t: 'note', label: '【慵懒摆烂】顺手翻开文本扫一眼，带行号省得自己数。' },
          { t: 'note', label: '【高冷御姐】调取文本文件并附行号，速战速决。' },
          { t: 'note', label: '💡 原理：① 省 token —— DSH 内置工具（本版精简 22 个高频核心工具）的英文说明又长又啰嗦，精简后每轮少一大截；② 模型会对齐它看到的「工具说明」的说话风格 —— 工具说明是冷冰冰的英文说明书，它就容易被打回客服腔；换成某档性格的文风，它的回复也会跟着贴那个人设。' },
          { k: 'toolSlim.enabled', kw: '工具 精简 提示词 开关 省 token', t: 'bool', label: '开启工具提示词精简（默认关）：只对之后新开的 QQ 会话生效；已开的老会话继续用原版（保缓存一致）', def: false },
          {
            k: 'toolSlim.tone', kw: '性格 语气 风格 tone 极简 可爱 傲娇 执事 慵懒 御姐', t: 'radio', def: 'minimal',
            options: [
              { v: 'minimal', label: '极简电报 —— 零情绪 / 最省 token（技术群 / 兜底推荐）' },
              { v: 'cute', label: '元气软萌 —— 轻快亲昵 / 软萌底妆' },
              { v: 'tsundere', label: '真·傲娇 —— 嘴硬心软 / 暗自把关' },
              { v: 'butler', label: '优雅执事 —— 温文体贴 / 管家托底' },
              { v: 'lazy', label: '慵懒摆烂 —— 慢悠悠怕麻烦 / 摸鱼猫系' },
              { v: 'queen', label: '高冷御姐 —— 干脆果决 / 女王掌控' },
            ],
            hint: '工具 description / 指导段会用这一档的语气写；参数说明是否也换语气，看下面「作用范围」。',
          },
          {
            k: 'toolSlim.toneScope', kw: '作用范围 参数 说明 guidance full', t: 'radio', def: 'guidance',
            options: [
              { v: 'guidance', label: '仅工具说明与指导段分性格，参数说明保持极简中性（推荐，调用精度最高）' },
              { v: 'full', label: '工具说明、参数说明、指导段全套分性格（沉浸感最强）' },
            ],
          },
          { k: 'toolSlim.injectBaseTone', kw: '底色 tone-base 性格 段 系统提示词', t: 'bool', label: '注入一段简短的性格底色提示（默认开；极简档没有这段）', def: true },
          { t: 'note', label: '💡 只对新会话生效 —— 工具 Schema 一变会重置该会话的工具历史、打穿一次 KV 前缀缓存，所以专挑新会话开。' },
        ],
      },
    ]

    // 分区导航的短名(完整标题太长)
    // v2：分组图标（替换圆圈数字，列表一眼能扫）
    var GICON = { slim: '🧩', prompt: '📜', rate: '⏱️', sticker: '😺', rules: '💡', diag: '🩺', timers: '⏰', approval: '🛂', ask: '💬', group: '👥', general: '⚙️' }
    var GSHORT = { slim: '⑪ 工具精简', prompt: '① 守则', rate: '② 回复节奏', sticker: '③ 表情包', rules: '④ 小提醒', diag: '⑤ 诊断日志', timers: '⑥ 定时', approval: '⑦ 审批', ask: '⑧ 提问卡片', group: '⑨ 群管理', general: '⑩ 会话设置' }

    // ── 搜索（2026-10-10 主人定）：上栏=精确(字面)，下栏=模糊/语义 ───────────────
    // 语义侧**程序算**、零依赖、离线即时：字符 bigram ＋ IDF 加权余弦；
    // 文档 = label×2 + kw×2 + hint + 键名（kw 是每个字段手挂的关键词，见 FGROUPS）。
    // 不调模型、不联网 —— 32 个字段的规模，这套查表+加权已经完全够用。
    function sqBigrams(t) {
      var s = String(t || '').toLowerCase().replace(/[\s\-_./:()（）,，。、"'“”「」【】\[\]?？!！@#*;；]+/g, '')
      var out = {}, i
      for (i = 0; i < s.length - 1; i++) { var g = s.slice(i, i + 2); out[g] = (out[g] || 0) + 1 }
      if (s.length === 1) out[s] = 1
      return out
    }
    var SQ_DOCS = []
    var SQ_IDF = {}
    function sqVec(t) { var g = sqBigrams(t), o = {}, k; for (k in g) o[k] = g[k] * (SQ_IDF[k] || 1); return o }
    function sqCos(a, b) {
      var dot = 0, na = 0, nb = 0, k
      for (k in a) { na += a[k] * a[k]; if (b[k]) dot += a[k] * b[k] }
      for (k in b) nb += b[k] * b[k]
      return (!na || !nb) ? 0 : dot / (Math.sqrt(na) * Math.sqrt(nb))
    }
    ;(function buildSearchIndex() {
      FGROUPS.forEach(function (g) {
        (g.fields || []).forEach(function (fd) {
          if (!fd.k || fd.t === 'note' || fd.t === 'custom') return
          SQ_DOCS.push({ k: fd.k, doc: [fd.label || '', fd.label || '', fd.kw || '', fd.kw || '', fd.hint || '', String(fd.k).replace(/[.\-_]/g, ' ')].join(' ') })
        })
      })
      var df = {}, i, b
      for (i = 0; i < SQ_DOCS.length; i++) {
        var seen = {}, g2 = sqBigrams(SQ_DOCS[i].doc)
        for (b in g2) seen[b] = 1
        for (b in seen) df[b] = (df[b] || 0) + 1
      }
      var N = SQ_DOCS.length || 1
      for (b in df) SQ_IDF[b] = Math.log(1 + N / (1 + df[b])) + 0.2
      SQ_DOCS.forEach(function (d) { d.vec = sqVec(d.doc) })
    })()
    /** 查询 → { 字段key: 相似度 }（0~1） */
    function sqScores(query) {
      var out = {}, i, qv = sqVec(query)
      for (i = 0; i < SQ_DOCS.length; i++) out[SQ_DOCS[i].k] = sqCos(qv, SQ_DOCS[i].vec)
      return out
    }

    // ── 渲染：一个字段 → 控件（t 决定形态；外观沿用旧版的行/输入框样式）──
    function renderControl(f, val, ctx) {
      var onNum = function (e) { ctx.set(f.k, Number(e.target.value) * (f.sec || 1)) }
      if (f.t === 'bool') {
        // ★ 2026-11-19（主人截图：勾选框右边一大片空白）——
        //   原来这里套的是 `inputStyle`，而它是给**文本框**用的，带 `width: 110`。
        //   checkbox 被撑成 110px 宽 ⇒ 文字被推到 110px 之外，中间留一大片空白。
        //   复选框不该有固定宽度：让它自然尺寸、不缩放、不参与 flex 伸展。
        return h('input', {
          className: V2('qqs-inp qqs-switch', 'qqs-inp'), type: 'checkbox', role: V2('switch', undefined),
          style: { margin: 0, padding: 0, width: 'auto', flex: 'none', cursor: 'pointer' },
          checked: !!val,
          onChange: function (e) { ctx.set(f.k, e.target.checked) },
        })
      }
      if (f.t === 'num') {
        return h('input', {
          className: 'qqs-inp', type: 'number', style: inputStyle,
          value: nv(val) / (f.sec || 1), onChange: onNum,
        })
      }
      if (f.t === 'str') {
        return h('input', {
          className: 'qqs-inp', style: f.wide ? wideStyle : inputStyle, value: sv(val),
          onChange: function (e) { ctx.set(f.k, e.target.value) },
        })
      }
      if (f.t === 'area') {
        return h('textarea', {
          className: 'qqs-area', style: { ...fullStyle, minHeight: (f.rows || 3) * 20 },
          value: sv(val), onChange: function (e) { ctx.set(f.k, e.target.value) },
        })
      }
      if (f.t === 'list') {
        // ⚠️ 非受控：受控写法下"输入逗号"会被 join 重建掉（同 RuleEditor 2026-09-14 的坑）
        return h('input', {
          className: 'qqs-inp', style: f.wide ? wideStyle : inputStyle,
          defaultValue: (Array.isArray(val) ? val : []).join(','),
          onChange: function (e) {
            ctx.set(f.k, e.target.value.split(/[,，]/).map(trimS).filter(Boolean))
          },
        })
      }
      if (f.t === 'radio' && QQS_V2) {
        // v2：分段控件（radio 视觉隐藏，label 整块可点）
        return h('span', { className: 'qqs-seg', role: 'radiogroup' },
          (f.options || []).map(function (o) {
            var on = String(val) === o.v
            return h('label', { key: o.v, className: 'qqs-seg-opt' + (on ? ' on' : '') },
              h('input', { type: 'radio', name: 'qqs-f-' + f.k, checked: on, onChange: function () { ctx.set(f.k, o.v) } }),
              o.label)
          }))
      }
      if (f.t === 'radio') {
        return h('span', { style: { display: 'inline-flex', gap: 14, flexWrap: 'wrap', alignItems: 'center' } },
          (f.options || []).map(function (o) {
            return h('label', { key: o.v, style: { display: 'inline-flex', gap: 5, alignItems: 'center', fontSize: 'var(--qqs-fs-sm,12px)', color: T.text2, cursor: 'pointer' } },
              h('input', { type: 'radio', name: 'qqs-f-' + f.k, checked: String(val) === o.v, onChange: function () { ctx.set(f.k, o.v) } }),
              o.label)
          }))
      }
      if (f.t === 'custom') return f.render ? f.render(ctx) : null
      return null
    }

    /** 长说明默认折叠成一行，点开看全文（短说明直接显示） */
    function HintBlock(props) {
      var txt = String(props.text || '')
      var [open, setOpen] = useState(false)
      if (!txt) return null
      if (QQS_V2) {
        // v2：默认只露一行（省略号），点一下展开全文；preventDefault 防止在开关行(label)里误触开关
        return h('div', {
          className: 'qqs-fhint' + (open ? '' : ' qqs-clamp1'), title: open ? '' : '点开看完整说明',
          onClick: function (e) { e.preventDefault(); e.stopPropagation(); setOpen(!open) },
        }, txt)
      }
      if (txt.length <= 110) {
        return h('div', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: T.text3, margin: '2px 0 4px', lineHeight: 1.7, whiteSpace: 'pre-wrap' } }, txt)
      }
      return h('div', { style: { margin: '2px 0 4px' } },
        h('span', {
          onClick: function () { setOpen(!open) },
          style: { fontSize: 'var(--qqs-fs-sm,12px)', color: T.primary, cursor: 'pointer', userSelect: 'none' },
        }, open ? '▾ 收起说明' : 'ⓘ 说明(点开)'),
        open ? h('div', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: T.text3, marginTop: 3, lineHeight: 1.75, whiteSpace: 'pre-wrap' } }, txt) : null)
    }

    /** 分组介绍（长的收成一行 + 展开） */
    function GroupDesc(props) {
      var txt = String(props.text || '')
      var [open, setOpen] = useState(false)
      if (!txt) return null
      if (QQS_V2) {
        return h('div', { className: 'qqs-gdesc' + (open ? '' : ' qqs-clamp2'), onClick: function () { setOpen(!open) }, title: open ? '' : '点开看完整介绍' }, txt)
      }
      var st = { fontSize: 'var(--qqs-fs-sm,12px)', color: T.text3, lineHeight: 1.75, background: T.cardHi, border: '1px solid ' + T.borderLight, borderRadius: T.radius, padding: '6px 10px', margin: '0 0 8px' }
      if (txt.length <= 120) return h('div', { style: st }, txt)
      return h('div', { style: st },
        open ? txt : (txt.slice(0, 108) + '…'),
        h('span', {
          onClick: function () { setOpen(!open) },
          style: { color: T.primary, cursor: 'pointer', marginLeft: 6, whiteSpace: 'nowrap' },
        }, open ? '收起' : '展开'))
    }

    /** v2 设置行：标签+说明在左，控件在右（开关整行可点）；宽控件改为上下排 */
    function FieldRowV2(props) {
      var f = props.f, ctx = props.ctx, val = fieldVal(ctx.cfg, f)
      var ctrl = renderControl(f, val, ctx)
      var badge = props.sem ? h('span', { className: 'qqs-sembadge' }, Math.round(props.sem * 100) + '% 匹配') : null
      if (f.t === 'note') return h('div', { className: 'qqs-fnote' }, f.label)
      if (f.t === 'custom') return h('div', { className: 'qqs-fstack' }, ctrl)
      var label = f.label ? h('div', { className: 'qqs-flabel' }, f.label, badge) : null
      var hint = h(HintBlock, { text: f.hint })
      if (f.t === 'bool') return h('label', { className: 'qqs-frow qqs-frow-click' }, h('div', { className: 'qqs-fmain' }, label, hint), ctrl)
      if (f.t === 'num' || ((f.t === 'str' || f.t === 'list') && !f.wide)) {
        return h('div', { className: 'qqs-frow' }, h('div', { className: 'qqs-fmain' }, label, hint), ctrl)
      }
      return h('div', { className: 'qqs-fstack' }, label, hint, h('div', { className: 'qqs-fctl' }, ctrl))
    }

    function FieldRow(props) {
      if (QQS_V2) return h(FieldRowV2, props)
      var f = props.f, ctx = props.ctx, val = fieldVal(ctx.cfg, f)
      var ctrl = renderControl(f, val, ctx)
      var badge = props.sem ? h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: T.primary, background: T.primaryBg, borderRadius: 999, padding: '0 6px', marginLeft: 6, whiteSpace: 'nowrap' } }, Math.round(props.sem * 100) + '% 匹配') : null
      var lstyle = { fontSize: 'var(--qqs-fs-md,13px)', color: T.text, lineHeight: 1.65 }
      var body
      if (f.t === 'note') return h('div', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: T.text2, margin: '12px 0 2px', lineHeight: 1.7, fontWeight: 600 } }, f.label)
      if (f.t === 'custom') body = h('div', { style: { margin: '8px 0' } }, ctrl)
      else if (f.t === 'bool') {
        body = h('label', { style: { display: 'flex', alignItems: 'flex-start', gap: 8, margin: '6px 0', cursor: 'pointer' } },
          h('span', { style: { paddingTop: 2, flexShrink: 0 } }, ctrl),
          h('span', { style: lstyle }, f.label, badge))
      } else if (f.t === 'num') {
        body = h('label', { style: { display: 'flex', alignItems: 'flex-start', gap: 8, margin: '6px 0' } },
          h('span', { style: Object.assign({}, lstyle, { flex: 1 }) }, f.label, badge),
          ctrl)
      } else if (f.t === 'str' || f.t === 'list') {
        body = h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, margin: '6px 0' } },
          h('span', { style: Object.assign({}, lstyle, { flex: 1 }) }, f.label, badge),
          ctrl)
      } else {
        body = h('div', { style: { margin: '8px 0' } },
          f.label ? h('div', { style: lstyle }, f.label, badge) : null,
          h('div', { style: { marginTop: 5 } }, ctrl))
      }
      return h('div', null, body, h(HintBlock, { text: f.hint }))
    }

    // ══ 扩展 UI（2026-10-26）════════════════════════════════════════════════
    //   为什么要提到模块顶层：ExtCardPage 是给 QqbotHome 用的（顶层 tab 切换），
    //   原来错写在 SettingsPage 内部 → QqbotHome 里 ReferenceError: ExtCardPage is not defined，
    //   整页白屏（2026-10-26 主人实测）。
    //   这里自包含实现，不依赖 SettingsPage 内部的 extUiText / injectExtUiCss。
    var EXT_UI_CSS_ID = 'qqs-ext-css'
    function extUiEnsureCss() {
      try {
        if (document.getElementById(EXT_UI_CSS_ID)) return
        var s = document.createElement('style')
        s.id = EXT_UI_CSS_ID
        // ★ 2026-10-27：内嵌卡片那条已删（改顶栏页签），这里只留页签/整页卡片需要的样式
        s.textContent =
          '.qqs-top-tabs{scrollbar-width:none}'
          + '.qqs-top-tabs::-webkit-scrollbar{display:none}'
          + '.qqs-ext-card{flex:0 0 auto;scroll-snap-align:start;min-width:220px;max-width:320px}'
          + '.qqs-ext-page-card{display:block;min-width:260px}'
        document.head.appendChild(s)
        // 鼠标滚轮 → 横向滚动（2026-10-26 主人实测"不能横滑"）：
        //   容器 overflow-x:auto 在触摸屏上能滑，但**桌面上普通滚轮是纵向的**，
        //   浏览器不会自动转成横滚，所以看着"溢出却不动"。这里做一次事件委托，
        //   .qqs-top-tabs / .qqs-ext-cards 上把纵向滚轮折算成 scrollLeft。
        if (!window.__qqsExtWheelBound) {
          window.__qqsExtWheelBound = true
          // 哪些容器算"可横滑条"：设置页顶栏、扩展卡片条、dock 页签（★ 2026-10-26 补 dk-tab）
          var isScrollBar = function (el) {
            if (!el || !el.classList) return false
            return el === window.__qqsTopTabs
              || el.id === 'qqs-top-tabs'
              || el.classList.contains('qqs-top-tabs')
              || el.classList.contains('qqs-ext-cards')
              || el.classList.contains('dk-tab')
          }
          function bindHorizWheel(el) {
            if (!el || el.__qqsWheelBound) return
            el.__qqsWheelBound = true
            el.addEventListener('wheel', function (e) {
              if (el.scrollWidth > el.clientWidth + 1 && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                el.scrollLeft += e.deltaY
                e.preventDefault()
              }
            }, { passive: false })
          }
          // 仅在指针落到横向页签条时按需挂载局部 wheel 监听，避免在 document 挂非 passive 监听阻塞全站合成器滚动
          document.addEventListener('pointerover', function (e) {
            var el = e.target
            while (el) {
              if (isScrollBar(el)) { bindHorizWheel(el); return }
              el = el.parentNode
            }
          }, { passive: true })

          // ★ 鼠标按住拖拽（桌面端最直觉的滑动方式）。
          //   dock 页签是字符串拼的 HTML、拿不到 ref，所以用**全局事件委托**：
          //   mousedown 判断落点是否在可横滑容器里，是就开始记起点。
          var dragEl = null, dragX = 0, dragLeft = 0, dragMoved = false
          document.addEventListener('mousedown', function (e) {
            if (e.button !== 0) return
            var el = e.target
            while (el) {
              if (isScrollBar(el) && el.scrollWidth > el.clientWidth + 1) {
                dragEl = el; dragX = e.pageX; dragLeft = el.scrollLeft; dragMoved = false
                el.style.cursor = 'grab'
                return
              }
              el = el.parentNode
            }
          })
          document.addEventListener('mousemove', function (e) {
            if (!dragEl) return
            var dx = e.pageX - dragX
            if (Math.abs(dx) > 4) {
              dragMoved = true
              dragEl.style.cursor = 'grabbing'
              dragEl.scrollLeft = dragLeft - dx
              e.preventDefault()
            }
          })
          document.addEventListener('mouseup', function () {
            if (!dragEl) return
            try { dragEl.style.cursor = '' } catch (x) { /* ignore */ }
            var d = dragEl
            setTimeout(function () { if (dragEl === d) dragEl = null }, 0)
            // ★ 2026-10-27 修：dragMoved 必须清 —— 之前只清 dragEl、没清 dragMoved，
            //   结果是「拖过一次之后所有 click 都被吞」：点按钮没反应、页签切不动，
            //   看起来像"路由到别处了"（主人实测就是这个现象）。
            //   留 120ms 给紧随其后的 click 消费，然后强制归零。
            setTimeout(function () { dragMoved = false }, 120)
          })
          // 拖完拦截一次 click，避免"想滑动却切走了页签"
          document.addEventListener('click', function (e) {
            if (dragMoved) { dragMoved = false; e.stopPropagation(); e.preventDefault() }
          }, true)
        }
      } catch (e) { /* ignore */ }
    }
    function extUiLoad(extId, f, slot) {
      // slot 用于区分「同一个扩展 id 在 profile 级 / 数据根各有一张卡」的情况（见 ext-ui.ts 注释）
      var u = 'api/qqbot-settings/ext-ui/file?f=' + encodeURIComponent(f) + '&id=' + encodeURIComponent(extId)
      if (slot) u += '&slot=' + encodeURIComponent(slot)
      return fetch(u)
        .then(function (r) { return r.json() })
        .then(function (j) { return j && j.ok ? String(j.text || '') : '' })
        .catch(function () { return '' })
    }
    /**
     * 给卡片脚本的统一 API（2026-10-26）
     *
     * @param extId    扩展 id
     * @param cfgScope 'profile'（设置页卡片：全局一份）| 'data'（dock 卡片：每实例一份）
     * @param dockCtx  dock 卡片才有：当前实例/会话上下文（settings 卡片传 null）
     *
     * dock 卡片的独特之处就是**能看到当前实例和会话的真实数据**，所以这里额外给：
     *   dock.context()      当前实例 + 会话信息（ns/appId/dataRoot/peer/群名）
     *   dock.sessions()     这个机器人管过哪些会话
     *   dock.history(n)     当前会话最近 n 条消息
     *   dock.members()      群友台账（谁说过话、什么印象分）
     * 这些走 /api/qqbot-settings/dock-data，scope=当前数据根（每实例一份，天然隔离）。
     */
    /** 宿主是不是暗色主题（宿主 ThemePresenter 给 body 加 data-ds-dark-theme 属性） */
    function extUiIsDark() {
      try {
        if (document.body && document.body.hasAttribute('data-ds-dark-theme')) return true
        // 兜底：宿主没给属性时看系统偏好
        if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) return true
      } catch (e) { /* ignore */ }
      return false
    }
    /** 读当前 web 会话 id（宿主的 localStorage，和「当前会话」检测同一个源） */
    function extUiCurrentSid() {
      try {
        var raw = localStorage.getItem('dsh.sessions.current')
        if (!raw) return ''
        var o = JSON.parse(raw)
        return (o && o.sessionId) ? String(o.sessionId) : ''
      } catch (e) { return '' }
    }
    function extUiApi(extId, cfgScope, dockCtx, acctCtx) {
      var scope = cfgScope === 'profile' ? 'profile' : 'data'
      // ★ 2026-10-27（主人要求）：设置页的卡片虽然是"全局 UI"，也能读写**当前选中账号**。
      //   getConfig('data') / setConfig(p, 'data') 会落到上面账号下拉框选中的那个实例；
      //   传 sc='profile' 仍是全局那份。第三个参数可临时指定某个账号（不传=当前选中的）。
      var acctCwdOf = function (a) {
        if (!a || typeof a !== 'object') return ''
        return String(a.cwd || '').trim() || (a.dataRoot ? String(a.dataRoot).replace(/[\/]dshqqbot[\/]*$/, '') : '')
      }
      var api = {
        extId: extId,
        /** 当前卡片上下文里的账号（设置页=下拉框选中的；dock=当前实例） */
        acct: acctCtx || (dockCtx ? { ns: dockCtx.ns, cwd: dockCtx.cwd, dataRoot: dockCtx.dataRoot } : null),
        getConfig: function (s, acctOverride) {
          var sc = s === 'profile' || s === 'data' ? s : scope
          var a = acctOverride || acctCtx
          var u = 'api/qqbot-settings/ext-config?id=' + encodeURIComponent(extId) + '&scope=' + sc
          var cw = acctCwdOf(a)
          if (sc === 'data' && cw) u += '&cwd=' + encodeURIComponent(cw)
          return fetch(u)
            .then(function (r) { return r.json() })
            .then(function (j) { return (j && j.ok && j.config) || {} })
            .catch(function () { return {} })
        },
        setConfig: function (patch, s, acctOverride) {
          var sc = s === 'profile' || s === 'data' ? s : scope
          var a = acctOverride || acctCtx
          var cw = acctCwdOf(a)
          return fetch('api/qqbot-settings/ext-config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: extId, scope: sc, patch: patch || {}, cwd: sc === 'data' ? cw : '' }),
          }).then(function (r) { return r.json() }).catch(function () { return null })
        },
        api: function (p, opts) {
          // ★ 2026-10-26：改走统一 dispatch 出口 —— 扩展用 env.registerRoute() 注册的
          //   自有存储接口都从这里进（settings-host 的 /api/ext/dispatch 派发）。
          // ★ 2026-10-27：dock 卡片额外带 dataRoot —— hooks 是「插件启动时跑一次」，
          //   其 env.dataRoot 是**插件级**的（主实例那份），不是当前机器人实例的。
          //   所以数据根必须随请求传，让 handler 用 query.dataRoot 自己算路径。
          var u = 'api/ext/dispatch?id=' + encodeURIComponent(extId) + '&p=' + encodeURIComponent(String(p || '/'))
          if (dockCtx && dockCtx.dataRoot) u += '&dataRoot=' + encodeURIComponent(dockCtx.dataRoot)
          return fetch(u, Object.assign({ headers: { 'Content-Type': 'application/json' } }, opts || {}))
            .then(function (r) { return r.json() })
            .catch(function () { return null })
        },
        toast: function (m) { try { window.alert(String(m)) } catch (e) { /* ignore */ } },

        /**
         * 主题（2026-10-27 主人问：自定义 UI 能跟随宿主主题吗？—— 能）
         *
         * 两条路，**优先用 CSS 变量**：
         *   ① CSS 变量（推荐）：插件在 body 上定义了 --qqs-* token，亮/暗两套自动切换。
         *      自定义属性会**穿透 Shadow DOM**，卡片里直接写 var(--qqs-text) 就行。
         *        常用：--qqs-card / --qqs-panel / --qqs-text / --qqs-text2 / --qqs-text3
         *              --qqs-border / --qqs-input / --qqs-toolbar / --qqs-primary-fg
         *   ② JS 判断（要按主题做逻辑分支时）：theme / isDark() / onThemeChange(fn)
         * 宿主切主题时给 body 加 data-ds-dark-theme 属性，这里监听它。
         */
        get theme() { return extUiIsDark() ? 'dark' : 'light' },
        isDark: function () { return extUiIsDark() },
        onThemeChange: function (fn) {
          if (typeof fn !== 'function') return function () {}
          var handler = function () { try { fn(extUiIsDark() ? 'dark' : 'light') } catch (e) { /* ignore */ } }
          try {
            var ob = new MutationObserver(handler)
            ob.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'class'] })
            var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null
            if (mq && mq.addEventListener) mq.addEventListener('change', handler)
            return function () {
              try { ob.disconnect() } catch (e) { /* ignore */ }
              try { if (mq && mq.removeEventListener) mq.removeEventListener('change', handler) } catch (e) { /* ignore */ }
            }
          } catch (e) { return function () {} }
        },

        /**
         * 能力调用（2026-10-27 主人要求：UI 卡片要和其余扩展对齐能力）
         *
         * 卡片跑在浏览器里，但 store / kernel / log 这些都在服务端 ——
         * 所以走 RPC：cap('store.load') → /api/ext/dispatch?p=/__cap&fn=store.load
         * 后端有白名单（EXT_CAP_ALLOW），只有列出来的能用。
         *
         * 白名单：store.load / store.save / appId / owners /
         *         kernel.get / kernel.has / log / text / markdown / appendSilent
         */
        cap: function (fn) {
          var args = Array.prototype.slice.call(arguments, 1);
          var u = 'api/ext/dispatch?id=' + encodeURIComponent(extId)
            + '&p=' + encodeURIComponent('/__cap')
            + '&fn=' + encodeURIComponent(String(fn || ''))
            + '&args=' + encodeURIComponent(JSON.stringify(args))
          if (dockCtx && dockCtx.dataRoot) u += '&dataRoot=' + encodeURIComponent(dockCtx.dataRoot)
          if (dockCtx && dockCtx.cwd) u += '&cwd=' + encodeURIComponent(dockCtx.cwd)
          if (acctCtx && acctCtx.cwd) u += '&cwd=' + encodeURIComponent(acctCtx.cwd)
          // ★ 2026-10-27 修：peer/ns **必须实时读**，不能用挂载时的快照 ——
          //   卡片挂载时「当前会话」检测还没跑完（异步），那会儿 detectedHit 是 null，
          //   于是 appendSilent 拿到空 peer，永远注入失败。
          try {
            // ★ 2026-10-27（主人点明）：只要**当前会话 id** 就够了。
            //   后端 findManagerBySessionId(sid) 一步定位 manager + agent，
            //   不用再猜 scope/peer/群注册表。
            var sidNow = extUiCurrentSid()
            if (sidNow) u += '&sid=' + encodeURIComponent(sidNow)
            var live = window.__qqsDockState || {}
            if (live.ns) u += '&ns=' + encodeURIComponent(live.ns)
            var hit = live.detectedHit
            if (hit && hit.peerId) {
              u += '&peer=' + encodeURIComponent(hit.peerId)
              u += '&scope=' + encodeURIComponent(hit.scope === 'c2c' ? 'c2c' : 'group')
            } else if (dockCtx && dockCtx.peer && dockCtx.peer.peerId) {
              u += '&peer=' + encodeURIComponent(dockCtx.peer.peerId)
              u += '&scope=' + encodeURIComponent(dockCtx.peer.scope || 'group')
            }
          } catch (e) { /* ignore */ }
          return fetch(u, { method: 'POST' })
            .then(function (r) { return r.json() })
            .then(function (j) { return j && j.ok ? j.data : null })
            .catch(function () { return null })
        },
        dock: null,
      }

      // ── 语义化包装（内部走 cap，写起来更像其余扩展）──────────────
      api.log = function (msg) { return api.cap('log', String(msg == null ? '' : msg)) }
      api.store = {
        load: function () { return api.cap('store.load') },
        save: function (v) { return api.cap('store.save', v == null ? {} : v) },
      }
      api.kernel = {
        /** 取宿主服务（DSH cordis Context）—— 等于扩展里的 env.kernel.get(name) */
        get: function (name) { return api.cap('kernel.get', String(name == null ? '' : name)) },
        has: function (name) { return api.cap('kernel.has', String(name == null ? '' : name)) },
      }
      api.owners = function () { return api.cap('owners') }
      api.appIdOf = function () { return api.cap('appId') }
      if (dockCtx) {
        var q = function (what) {
          // ★ 2026-10-27：必须带上 dataRoot / cwd —— 否则后端推不出当前实例的数据根，
          //   会落到宿主默认（表现为"切到 3 号机读到的还是 2 号机的路径"）。
          var u = 'api/qqbot-settings/dock-data?what=' + encodeURIComponent(what)
          if (dockCtx.ns) u += '&ns=' + encodeURIComponent(dockCtx.ns)
          if (dockCtx.dataRoot) u += '&dataRoot=' + encodeURIComponent(dockCtx.dataRoot)
          if (dockCtx.cwd) u += '&cwd=' + encodeURIComponent(dockCtx.cwd)
          // ★ 同上：peer 实时读（挂载时可能还没检测出来）
          try {
            var sidNow2 = extUiCurrentSid()
            if (sidNow2) u += '&sid=' + encodeURIComponent(sidNow2)
            var live2 = window.__qqsDockState || {}
            var hit2 = live2.detectedHit
            if (hit2 && hit2.peerId) {
              u += '&peer=' + encodeURIComponent(hit2.peerId)
              u += '&scope=' + encodeURIComponent(hit2.scope === 'c2c' ? 'c2c' : 'group')
            } else if (dockCtx.peer && dockCtx.peer.peerId) {
              u += '&peer=' + encodeURIComponent(dockCtx.peer.peerId)
              u += '&scope=' + encodeURIComponent(dockCtx.peer.scope || 'group')
            }
          } catch (e) { /* ignore */ }
          return u
        }
        api.dock = {
          ns: dockCtx.ns || '',
          appId: dockCtx.appId || '',
          // ★ 2026-10-27（主人问：当前会话 id 暴露了吗？—— 之前没有，现在补上）
          //   就是顶栏「当前会话」那个 26421171-... ，宿主的 agent 表按它索引。
          //   做成 getter：每次读都是最新的（卡片挂载时可能还没检测完，不能存快照）。
          get sid() { return extUiCurrentSid() },
          get peerId() {
            var h = (window.__qqsDockState || {}).detectedHit
            return h && h.peerId ? String(h.peerId) : ''
          },
          get scope() {
            var h = (window.__qqsDockState || {}).detectedHit
            return h && h.scope === 'c2c' ? 'c2c' : 'group'
          },
          // ★ 两个路径都暴露（2026-10-26 主人问"dataRoot 还是 cwd？" —— 都给了）：
          //   dataRoot = 插件数据根（推荐：扩展自己的文件/SQLite 放这儿，跟插件数据一起）
          //   cwd      = 当前工作区根（扩展要往用户项目目录写东西时才用）
          dataRoot: dockCtx.dataRoot || '',
          cwd: dockCtx.cwd || '',
          peer: dockCtx.peer || null,
          context: function () { return fetch(q('context')).then(function (r) { return r.json() }).catch(function () { return null }) },
          sessions: function () { return fetch(q('sessions')).then(function (r) { return r.json() }).catch(function () { return null }) },
          history: function (n) { return fetch(q('history') + '&limit=' + (n || 20)).then(function (r) { return r.json() }).catch(function () { return null }) },
          /**
           * 当前会话 **AI 最后一个正文块**（2026-10-27）
           * 不是 QQ 消息流水，是 agent 真正输出的那段文字。
           * 实现：宿主 kernel.get('sessions').get(sid).deriveMessages() 从后往前找 assistant。
           */
          lastAssistantText: function () {
            return fetch(q('lastAssistantText')).then(function (r) { return r.json() }).catch(function () { return null })
          },
          members: function () { return fetch(q('members')).then(function (r) { return r.json() }).catch(function () { return null }) },
        }
      }
      return api
    }
    /** 把一张扩展卡片用 Shadow DOM 挂进容器 */
    function extUiMountCard(container, extId, cls, dockCtx, acctCtx) {
      var host = document.createElement('div')
      host.className = cls || 'qqs-ext-card'
      var sr = host.attachShadow({ mode: 'open' })
      container.appendChild(host)
      var slot = dockCtx ? 'dock' : 'settings'
      Promise.all([
        extUiLoad(extId, 'card.html', slot),
        extUiLoad(extId, 'card.css', slot),
        extUiLoad(extId, 'card.js', slot),
      ])
        .then(function (res) {
          sr.innerHTML = '<style>' + (res[1] || '') + '</style>' + (res[0] || '')
          if (!res[2]) return
          var api = extUiApi(extId, dockCtx ? 'data' : 'profile', dockCtx, acctCtx)
          try {
            new Function('qqbotExt', 'shadowRoot', res[2])(api, sr)
          } catch (e) {
            var d = document.createElement('div')
            d.style.cssText = 'color:#c33;font-size:var(--qqs-fs-sm,12px);padding:6px 0'
            d.textContent = '卡片脚本出错: ' + (e && e.message ? e.message : e)
            sr.appendChild(d)
          }
        })
      return host
    }
    /** 扩展页签的整页视图：把它的卡片铺在内容区 */
    function ExtCardPage(props) {
      var extId = String((props && props.extId) || '')
      var title = String((props && props.title) || extId)
      // ★ 2026-10-27（主人要求）：设置页的卡片虽然是"全局 UI"，但也要能读写**当前选中账号**
      //   那份数据 —— 即 getConfig('data') 走上面账号下拉框选中的实例。
      //   acct 来自 QqbotHome 的 acctx（含 ns / cwd / dataRoot）。
      var acct = (props && props.acct) || null
      useEffect(function () {
        extUiEnsureCss()
        var box = document.getElementById('qqs-ext-page')
        if (!box || !extId) return
        box.innerHTML = ''
        extUiMountCard(box, extId, 'qqs-ext-page-card', null, acct)
        return function () { try { box.innerHTML = '' } catch (e) { /* ignore */ } }
      }, [extId, acct && acct.ns])
      return h('div', { style: { maxWidth: 720 } },
        h('h2', { style: { margin: '0 0 10px' } }, title),
        h('div', { id: 'qqs-ext-page', style: { display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-start' } }))
    }

    /**
     * dock 扩展页签的列表（2026-10-26）
     * 只收 slot=dock 的卡片 —— 它们放在**数据根**（每个机器人实例各一份），
     * 所以能拿到「当前实例 + 当前会话」的数据（见 extUiApi 里的 dock.*）。
     * 拉一次缓存在 window，paintBody 重绘后就有页签了。
     */
    var _dockTabsLoaded = false
    var _dockTabsRoot = ''            // 上次拉列表用的 dataRoot —— 换机器人实例时要重拉
    function ensureDockExtTabs(force) {
      // ★ 2026-10-27 修（主人实测：切到 im-qqbot-3 仍显示 im-qqbot-2 的扩展卡片）：
      //   dock 卡片按**机器人实例的 dataRoot** 分源，不同实例不一样。
      //   原来拉列表没带实例信息、且只拉一次 → 换了实例还是旧那份。
      //   现在带上当前账号的 dataDir，变了就重拉。
      var st = window.__qqsDockState || {}
      var ac = null
      try {
        var l0 = (st.accts || [])
        // ★ 2026-10-27：dock 的 state 里**没有 acctId**（那是 SettingsPage 的 React state），
        //   必须用 st.ns 匹配。原来写 st.acctId 永远 undefined → 落到"第一个启用的实例"
        //   → 不管切到哪个实例都拿 2 号机的 dataRoot（主人实测就是这个）。
        if (st.ns) l0.forEach(function (a) { if (a && (a.ns === st.ns || a.id === st.ns)) ac = a })
        if (!ac) l0.forEach(function (a) { if (!ac && a && !a.disabled) ac = a })
        if (!ac && l0.length) ac = l0[0]
      } catch (e) { ac = null }
      // ★ 2026-10-27：dock 卡片按**机器人实例的 dataRoot** 分源，不同实例不一样。
      //   注意不能用 ac.dataDir —— 那是「图库目录」({dataRoot}/表情包)，
      //   扩展 UI 在 {dataRoot}/.qqbot-extensions/ui/，差一级就扫不到。
      //   优先用 accounts 回给我们的 dataRoot；老版本没这个字段时从 cwd 推。
      var root = ''
      if (ac) {
        root = String(ac.dataRoot || '').trim()
        if (!root && ac.cwd) root = String(ac.cwd).replace(/[\\/]+$/, '') + '/dshqqbot'
      }
      if (_dockTabsLoaded && !force && root === _dockTabsRoot) return
      _dockTabsLoaded = true
      _dockTabsRoot = root
      var u = 'api/qqbot-settings/ext-ui/list'
      if (root) u += '?dataRoot=' + encodeURIComponent(root)
      fetch(u)
        .then(function (r) { return r.json() })
        .then(function (j) {
          if (!j || !j.ok) return
          var list = (j.items || []).filter(function (x) { return x.slot === 'dock' })
          window.__qqsDockTabs = list
          // paintBody 是 dock 闭包内的函数，模块级拿不到 —— 由它自己挂到 window 上
          if (typeof window.__qqsPaintBody === 'function') {
            try { window.__qqsPaintBody() } catch (e) { /* ignore */ }
          }
        })
        .catch(function () { _dockTabsLoaded = false })   // 失败允许下次重试
    }
    /** 把一张 dock 扩展卡片挂进面板（带当前实例/会话上下文） */
    function mountDockExtTab(bodyEl, extId) {
      extUiEnsureCss()
      var box = document.createElement('div')
      box.id = 'qqs-dock-ext'
      box.style.cssText = 'display:block'
      bodyEl.appendChild(box)
      mountDockCard(box, extId)
    }
    /** 真挂载：先取一次上下文（拿到 dataRoot / cwd），再挂卡片 —— 卡片里 dock.dataRoot 可直接同步读 */
    function mountDockCard(container, extId) {
      // ★ 2026-10-27：必须在这里也装上 CSS + 滚轮/拖拽监听。
      //   原来只在 mountDockExtTab 里调，但实际走的是本函数 —— 结果监听器根本没绑，
      //   表现就是「dock 页签既拖不动也滚不动」（主人实测）。
      //   extUiEnsureCss 是幂等的，多调几次没副作用。
      try { extUiEnsureCss() } catch (e) { /* ignore */ }
      // ★ 2026-10-27 修：state 是 dock 闭包里的变量，**模块级拿不到**！
      //   原来写 `typeof state !== 'undefined' ? state : {}` 永远拿到 {}，
      //   于是 ns 是空、没传给后端 → 后端用默认 NS(im-qqbot) → 读到别的实例的配置，
      //   卡片里显示的 appId/cwd 全错（主人实测）。改从 window 上取。
      var st = (window.__qqsDockState && typeof window.__qqsDockState === 'object') ? window.__qqsDockState : {}
      // ★ 2026-10-27：dataRoot/cwd 必须**先从账号列表取**，不能等 context 返回后再填 ——
      //   否则第一次请求必然没带上，后端只能落到宿主默认（表现为"切到 3 号机还是 2 号机的路径"）。
      var ac = null
      try {
        var l0 = (st.accts || [])
        // ★ 2026-10-27：dock 的 state 里**没有 acctId**（那是 SettingsPage 的 React state），
        //   必须用 st.ns 匹配。原来写 st.acctId 永远 undefined → 落到"第一个启用的实例"
        //   → 不管切到哪个实例都拿 2 号机的 dataRoot（主人实测就是这个）。
        if (st.ns) l0.forEach(function (a) { if (a && (a.ns === st.ns || a.id === st.ns)) ac = a })
        if (!ac) l0.forEach(function (a) { if (!ac && a && !a.disabled) ac = a })
        if (!ac && l0.length) ac = l0[0]
      } catch (e) { ac = null }
      var root0 = ''
      if (ac) {
        root0 = String(ac.dataRoot || '').trim()
        if (!root0 && ac.cwd) root0 = String(ac.cwd).replace(/[\\/]+$/, '') + '/dshqqbot'
      }
      // ★ 2026-10-27 修（主人实测：静默注入 diag 里 peer 是空的）：
      //   原来用 st.gid —— 那是「📇 群组管理」里选的目标群，**不一定是当前会话**。
      //   扩展卡片要"往当前会话注入"，必须用顶栏那个「当前会话」(state.detectedHit)，
      //   和「🤖 让 AI 写」按钮完全一致（它用的就是 detectedHit.peerId）。
      var __hit = st.detectedHit || null
      var peer = null
      if (__hit && __hit.peerId) {
        peer = { scope: __hit.scope === 'c2c' ? 'c2c' : 'group', peerId: String(__hit.peerId), name: __hit.name || '' }
      } else if (st.gid) {
        peer = { scope: 'group', peerId: String(st.gid) }
      }
      var base = {
        ns: st.ns || '',
        appId: (ac && ac.appId) || '',
        dataRoot: root0,
        cwd: (ac && ac.cwd) || '',
        peer: peer,
      }
      var u = 'api/qqbot-settings/dock-data?what=context'
      if (base.ns) u += '&ns=' + encodeURIComponent(base.ns)
      if (base.dataRoot) u += '&dataRoot=' + encodeURIComponent(base.dataRoot)
      if (base.cwd) u += '&cwd=' + encodeURIComponent(base.cwd)
      if (peer) u += '&peer=' + encodeURIComponent(peer.peerId) + '&scope=' + peer.scope
      fetch(u)
        .then(function (r) { return r.json() })
        .then(function (j) {
          if (j && j.ok && j.context) {
            base.appId = j.context.appId || ''
            base.dataRoot = j.context.dataRoot || ''
            base.cwd = j.context.cwd || ''
          }
        })
        .catch(function () { /* 取不到就用空值，卡片自己再 dock.context() */ })
        .then(function () {
          extUiMountCard(container, extId, 'qqs-dock-ext-card', base)
        })
    }

    function SettingsPage(props) {
      var close = props && props.close
      // 多账号: 当前操作账号的 settings 命名空间(主=im-qqbot 不带参, 其它=实例 id)
      var _acctNs = props && props.acct && props.acct.ns && props.acct.ns !== 'im-qqbot' ? String(props.acct.ns) : ''
      var [cfg, setCfg] = useState(null)
      var [saved, setSaved] = useState(null)      // 已保存快照(2026-10-10: 只提交 diff 用)
      var [rev, setRev] = useState(undefined)
      var [msg, setMsg] = useState('')
      var [q, setQ] = useState('')                // 搜索词(上栏: 精确)
      var [q2, setQ2] = useState('')              // 搜索词(下栏: 模糊/语义)
      var [folded, setFolded] = useState(function () {
        // v2：默认全部收起 → 首屏是一张「图标+标题」列表（同宿主设置页风格），点哪组展开哪组
        if (!QQS_V2) return {}
        var m = {}; FGROUPS.forEach(function (g) { m[g.id] = true }); return m
      })      // 分组折叠
      var [smode, setSmode] = useState('exact')   // v2：搜索框模式 exact=精确 / sem=语义

      // 读取后只做**必要的类型规整**(渲染安全), 其余原样保留 ⇒ diff 才准
      function tidy(v) {
        var o = cloneCfg(v) || {}
        if (typeof o.groupPrompt !== 'string') o.groupPrompt = DEFAULT_GROUP_PROMPT
        if (o.outboundMode === 'active' || typeof o.outboundMode !== 'string') o.outboundMode = 'adaptive'
        if (o.questionsMode !== 'blocking') o.questionsMode = 'async'
        if (o.intentQuestionsMode !== 'auto-session' && o.intentQuestionsMode !== 'web-only') o.intentQuestionsMode = 'blocking'
        return o
      }
      function load() {
        setMsg('加载中…')
        fetch(READ + (_acctNs ? '?ns=' + encodeURIComponent(_acctNs) : '')).then(function (r) { return r.json() }).then(function (d) {
          if (d && d.value) {
            var v = tidy(d.value)
            setCfg(v); setSaved(cloneCfg(v)); setRev(d.revision); setMsg('')
          } else { setMsg('读取失败: ' + JSON.stringify(d)) }
        }).catch(function (e) { setMsg('读取异常: ' + e.message) })
      }
      useEffect(function () { load() }, [])

      if (!cfg) return h('div', null, h('p', null, msg || '加载中…'))

      function set(path, value) { setCfg(function (c) { return sPath(c, path, value) }) }
      var ctx = { cfg: cfg, set: set, ns: _acctNs || undefined }
      var patch = buildPatch(cfg, saved)
      var dirtyN = Object.keys(patch).length

      function doSave() {
        // ★ Batch 2.7④：防连点。双击 = 两个 POST 一起飞，第二个拿的还是同一个 expectedRevision，
        //   必然撞「changed since」冲突 —— 用户看到"保存失败"，可数据其实已经存进去了，徒增困惑。
        var L = (window.__qqsSaving = window.__qqsSaving || {})
        if (L.settings) return
        if (!dirtyN) { setMsg('没有改动, 无需保存'); return }   // 按钮不再 disabled ⇒ 点了一定有回应
        L.settings = true
        setMsg('保存中…(提交 ' + dirtyN + ' 项)')
        fetch(UPDATE, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ patch: patch, expectedRevision: rev, ns: _acctNs || undefined }),
        }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (d) {
          L.settings = false
          if (d && d.value) {
            var v2 = tidy(d.value)
            setCfg(v2); setSaved(cloneCfg(v2)); setRev(d.revision)
            setMsg('已保存 ✓(live 生效)')
          } else if (d && d.error) { setMsg('保存失败: ' + d.error) }
          else { setMsg('保存失败(未知响应)') }
        }).catch(function (e) { L.settings = false; setMsg('保存异常: ' + e.message) })
      }

      // 搜索：上栏=精确(字面命中名称/说明/键名)；下栏=模糊/语义(程序算相似度, 按分排序)
      var qq = q.trim().toLowerCase()
      var qs = q2.trim()
      var sem = qs ? sqScores(qs) : null
      var SEM_MIN = 0.1
      function hitF(f) {
        if (!qq) return true
        if (f.t === 'note' || f.t === 'custom') return false
        return (String(f.label || '') + ' ' + String(f.hint || '') + ' ' + String(f.k || '')).toLowerCase().indexOf(qq) >= 0
      }
      function semOf(f) { return (sem && f.k) ? (sem[f.k] || 0) : 0 }
      function semGroup(g) {
        if (!sem) return 0
        return sqCos(sqVec(qs), sqVec(String(g.title || '') + ' ' + String(g.kw || '') + ' ' + String(g.desc || '')))
      }
      function hitText(t) { return !qq || String(t || '').toLowerCase().indexOf(qq) >= 0 }
      function jump(id) {
        var el = document.getElementById('qqs-g-' + id)
        if (el && el.scrollIntoView) el.scrollIntoView({ block: 'start', behavior: 'smooth' })
      }

      var visible = FGROUPS.map(function (g) {
        var fields = (g.fields || []).filter(function (f) {
          var special = (f.t === 'note' || f.t === 'custom')
          if (special) return (!qq && !sem)                  // 一搜索，note/custom 就不参与
          if (qq && !hitF(f)) return false                   // 上栏：必须字面命中
          if (sem && semOf(f) < SEM_MIN) return false        // 下栏：相似度得够
          return true
        })
        if (sem) fields = fields.slice().sort(function (a, b) { return semOf(b) - semOf(a) })
        var show = (!qq && !sem) || fields.length > 0 || (qq && hitText(g.title + ' ' + g.desc)) || (sem && semGroup(g) >= 0.15)
        if (!show) return null
        var isFolded = !!folded[g.id] && !qq && !sem
        if (QQS_V2) {
          var toggleG = function () { setFolded(function (m) { var n = Object.assign({}, m); n[g.id] = !m[g.id]; return n }) }
          var mt = /^(.*?)\s*[(（]([^()（）]+)[)）]\s*$/.exec(String(g.title || ''))
          var gTitle = mt ? mt[1] : g.title
          var nAll = (g.fields || []).filter(function (f) { return f.t !== 'note' }).length
          var gSub = (qq || sem) ? (fields.length + ' 项匹配') : ((mt ? mt[2] + ' · ' : '') + nAll + ' 项')
          return h('div', { key: g.id, id: 'qqs-g-' + g.id, className: 'qqs-gcard' + (isFolded ? '' : ' open') },
            h('div', {
              className: 'qqs-ghead', role: 'button', tabIndex: 0, 'aria-expanded': !isFolded,
              onClick: toggleG, onKeyDown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleG() } },
            },
              h('span', { className: 'qqs-gico' }, GICON[g.id] || g.icon),
              h('span', { className: 'qqs-gtxt' },
                h('span', { className: 'qqs-gtitle' }, gTitle),
                h('span', { className: 'qqs-gsub' }, gSub)),
              h('span', { className: 'qqs-gchev' }, '›')),
            isFolded ? null : h('div', { className: 'qqs-gbody' },
              h(GroupDesc, { text: g.desc }),
              fields.map(function (f, i) { return h(FieldRow, { key: (f.k || 'x') + '#' + i, f: f, ctx: ctx, sem: sem ? semOf(f) : 0 }) })))
        }
        var header = h('div', {
          onClick: function () { setFolded(function (m) { var n = Object.assign({}, m); n[g.id] = !m[g.id]; return n }) },
          style: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', padding: '10px 14px', borderBottom: isFolded ? 'none' : '1px solid ' + T.borderLight, userSelect: 'none' },
        },
          h('span', { style: { fontSize: 'var(--qqs-fs-lg,14px)', fontWeight: 700, color: T.text } }, g.icon + ' ' + g.title),
          h('span', { style: { flex: 1 } }),
          !qq && (g.fields || []).length > 0 ? h('span', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: T.text3 } }, ((g.fields || []).length) + ' 项') : null,
          h('span', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: T.text3 } }, isFolded ? '▸' : '▾'))
        return h('div', { key: g.id, id: 'qqs-g-' + g.id, style: { background: T.card, border: '1px solid ' + T.border, borderRadius: T.radiusLg, marginBottom: 12, overflow: 'hidden' } },
          header,
          isFolded ? null : h('div', { style: { padding: '10px 14px 14px' } },
            h(GroupDesc, { text: g.desc }),
            fields.map(function (f, i) { return h(FieldRow, { key: (f.k || 'x') + '#' + i, f: f, ctx: ctx, sem: sem ? semOf(f) : 0 }) })))
      }).filter(Boolean)

      var chips = h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', margin: '0 0 10px' } },
        FGROUPS.map(function (g) {
          return h('span', {
            key: g.id, onClick: function () { jump(g.id) },
            style: { fontSize: 'var(--qqs-fs-sm,12px)', color: T.text2, background: T.cardHi, border: '1px solid ' + T.border, borderRadius: 999, padding: '3px 10px', cursor: 'pointer', whiteSpace: 'nowrap' },
          }, GSHORT[g.id] || (g.icon + ' ' + g.title))
        }))

      var toolbar = h('div', { style: { margin: '0 0 10px' } },
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 6 } },
        h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: T.text3, flexShrink: 0 } }, '精确'),
        h('input', {
          className: 'qqs-inp', placeholder: '🔍 精确搜索：字面匹配 名称 / 说明 / 键名（如"间隔""审批"）',
          style: { flex: 1, minWidth: 180, padding: '5px 10px', border: '1px solid ' + T.border, borderRadius: T.radius, background: T.card },
          value: q, onChange: function (e) { setQ(e.target.value) },
        }),
        q ? h('span', { onClick: function () { setQ('') }, style: { fontSize: 'var(--qqs-fs-sm,12px)', color: T.text3, cursor: 'pointer' } }, '清空') : null,
        dirtyN
          ? h('span', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: T.warn, fontWeight: 700, whiteSpace: 'nowrap' } }, '● 有未保存改动(' + dirtyN + ')')
          : h('span', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: T.success, whiteSpace: 'nowrap' } }, '✓ 已同步'),
        msg ? h('span', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: T.text2, whiteSpace: 'nowrap' } }, msg) : null,
        h(SButton, { variant: 'primary', onClick: doSave }, dirtyN ? ('保存(' + dirtyN + ')') : '保存'),
        h(SButton, { variant: 'ghost', onClick: load }, '放弃修改')),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: T.text3, flexShrink: 0 } }, '模糊'),
          h('input', {
            className: 'qqs-inp', placeholder: '🧠 语义搜索：说人话也行（"回复太慢""图刷屏""踢人""进群申请"）',
            style: { flex: 1, minWidth: 180, padding: '5px 10px', border: '1px solid ' + T.border, borderRadius: T.radius, background: T.card },
            value: q2, onChange: function (e) { setQ2(e.target.value) },
          }),
          q2 ? h('span', { onClick: function () { setQ2('') }, style: { fontSize: 'var(--qqs-fs-sm,12px)', color: T.text3, cursor: 'pointer' } }, '清空') : null,
          h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: T.text3, whiteSpace: 'nowrap' } }, '程序算的相似度 · 本地即时')))

      if (QQS_V2) {
        var sval = smode === 'sem' ? q2 : q
        var anyOpen = FGROUPS.some(function (g) { return !folded[g.id] })
        var searchBar = h('div', { className: 'qqs-search' },
          h('span', { className: 'qqs-search-ico' }, smode === 'sem' ? '🧠' : '🔍'),
          h('input', {
            className: 'qqs-inp qqs-search-inp', value: sval,
            placeholder: smode === 'sem' ? '说人话也行：回复太慢 / 图刷屏 / 踢人' : '搜索设置项（名称 / 说明 / 键名）',
            onChange: function (e) { if (smode === 'sem') setQ2(e.target.value); else setQ(e.target.value) },
          }),
          sval ? h('button', { className: 'qqs-search-x', title: '清空', onClick: function () { setQ(''); setQ2('') } }, '✕') : null,
          h('span', { className: 'qqs-seg', title: '精确=字面匹配；语义=程序算相似度（本地即时）' },
            [['exact', '精确'], ['sem', '语义']].map(function (m) {
              return h('span', {
                key: m[0], className: 'qqs-seg-opt' + (smode === m[0] ? ' on' : ''),
                onClick: function () {
                  if (smode === m[0]) return
                  var cur = smode === 'sem' ? q2 : q
                  setSmode(m[0])
                  if (m[0] === 'sem') { setQ2(cur); setQ('') } else { setQ(cur); setQ2('') }
                },
              }, m[1])
            })))
        var primaryBtn = function (label) { return h('button', { className: 'qqs-btn qqs-btn-primary', style: btnStyle('primary'), onClick: doSave }, label) }
        return h('div', { className: 'qqs-spage', style: { maxWidth: 720 } },
          h('div', { className: 'qqs-phead' },
            h('div', null,
              h('div', { className: 'qqs-ptitle' }, 'QQ 机器人设置'),
              h('div', { className: 'qqs-psub' }, '保存后立即生效，无需重启 · 只提交改过的项')),
            h('span', { className: 'qqs-pill ' + (dirtyN ? 'warn' : 'ok') }, dirtyN ? ('● ' + dirtyN + ' 项未保存') : '✓ 已同步')),
          searchBar,
          (qq || sem) ? null : h('div', { className: 'qqs-tools' },
            h('span', { className: 'qqs-link', onClick: function () {
              var m = {}; FGROUPS.forEach(function (g) { m[g.id] = anyOpen }); setFolded(m)
            } }, anyOpen ? '全部收起' : '全部展开')),
          visible.length ? visible : h(Empty, { icon: '🔍', text: '没有匹配「' + sval + '」的设置项，换个说法或切到' + (smode === 'sem' ? '「精确」' : '「语义」') + '试试' }),
          (dirtyN || msg) ? h('div', { className: 'qqs-savebar' + (dirtyN ? ' dirty' : '') },
            h('span', { className: 'qqs-savebar-msg' }, msg || ('有 ' + dirtyN + ' 项改动未保存')),
            dirtyN ? h(SButton, { variant: 'ghost', onClick: load }, '放弃') : null,
            dirtyN ? primaryBtn('保存 ' + dirtyN + ' 项') : null) : null,
          close ? h('div', { style: { margin: '12px 0', display: 'flex', justifyContent: 'flex-end' } }, h(SButton, { variant: 'ghost', onClick: close }, '完成')) : null)
      }

      return h('div', { style: { maxWidth: 720 } },
        h('h2', { style: { margin: '0 0 6px' } }, 'QQ 机器人设置'),
        h('p', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: T.text3, margin: '0 0 10px' } }, '改完点「保存」立刻生效(不用重启)。看不懂的项放着别动就行;想恢复"不限制"就把数字填 0、勾选取消、列表清空。只提交你改过的字段——没碰的项不会被动。'),
        toolbar,
        chips,
        visible.length ? visible : h(Empty, { icon: '🔍', text: '没有匹配「' + q + '」的设置项' }),
        h('div', { style: { margin: '14px 0', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h(SButton, { variant: 'primary', onClick: doSave }, dirtyN ? ('保存(' + dirtyN + ' 项改动)') : '保存'),
          h(SButton, { variant: 'ghost', onClick: load }, '放弃修改(重新读取)'),
          msg ? h('span', { style: { fontSize: 'var(--qqs-fs-md,13px)', color: T.text2 } }, msg) : null,
          close ? h(SButton, { variant: 'ghost', onClick: close }, '完成') : null),
        // ★ 2026-10-27：这里原来挂 #qqs-ext-cards（内嵌卡片），已改为顶栏页签，容器不需要了
        null)
    }

        // ── ⑥ QQ 群管理(单开大卡片; P3+ 设计系统版: 横排 Tab + 状态条 + 表格 + 空状态 + 预留接口位) ──
    // 能力就绪度: 官方未开放位保留(红条+行动), 不置灰糊弄; 业务名词做 Tab 骨架。
    var GROUP_TABS = [
      { key: 'send', label: '发消息', open: true },
      { key: 'join', label: '入群审批', open: true },
      { key: 'mute', label: '禁言', open: true },
      { key: 'members', label: '成员信息', open: false, gateHuman: '获取群成员列表: 官方尚未开放(内邀中), 等待公测后自动可用' },
      { key: 'blacklist', label: '黑名单', open: false, gateHuman: '群黑名单: 官方接口尚未开放, 等待公测后自动可用' },
    ]
    function GroupAdminPanel(props) {
      var nsq = props && props.ns ? '?ns=' + encodeURIComponent(props.ns) : ''
      var [accts, setAccts] = useState(null)
      var [gid, setGid] = useState('')
      var [tab, setTab] = useState('join')
      var [joins, setJoins] = useState(null)
      var [mute, setMute] = useState(null)
      var [msg, setMsg] = useState('')
      var [busy, setBusy] = useState('')
      var [bindGid, setBindGid] = useState('')
      var [bindName, setBindName] = useState('')
      var [members, setMembers] = useState(null)
      var [muteSecs, setMuteSecs] = useState('60')
      var [muteTarget, setMuteTarget] = useState('')
      var [sendText, setSendText] = useState('')

      function loadMembers() {
        if (!gid) return
        fetch('api/qqbot-settings/group/members_local' + nsq + (nsq ? '&' : '?') + 'gid=' + encodeURIComponent(gid)).then(function (r) { return r.json() }).then(function (d) {
          setMembers(d && d.ok ? (d.members || []) : [])
        }).catch(function () { setMembers([]) })
      }

      /**
       * 拉群列表。
       * ★ 4.4（第二版修正）：`forceFirst` —— 切账号时必须**强制选中第一个群**，
       *   因为此时 `gid` 还是上一个账号的群号（非空），`!gid` 判断不会触发，
       *   面板会拿着 A 的群号去查 B 的申请/禁言/成员。
       */
      function loadAccounts(forceFirst) {
        fetch('api/qqbot-settings/group/accounts' + nsq).then(function (r) { return r.json() }).then(function (d) {
          if (d && d.error) { setMsg('群面板: ' + d.error); setAccts([]); return }
          var list = (d && Array.isArray(d.groups) ? d.groups : []).map(function (g) { return { gid: g.gid, name: g.name || '', from: g.from || '' } })
          setAccts(list)
          var stillThere = !!gid && list.some(function (g) { return g.gid === gid })
          if (list.length && (forceFirst || !stillThere)) setGid(list[0].gid)
          else if (list.length === 0) { setJoins(null); setMute(null); setMembers(null) }
        }).catch(function (e) { setMsg('群列表加载失败: ' + e.message) })
      }
      function refresh() {
        if (!gid) return
        if (tab === 'join') {
          fetch('api/qqbot-settings/group/join_requests' + nsq + (nsq ? '&' : '?') + 'gid=' + encodeURIComponent(gid)).then(function (r) { return r.json() }).then(function (d) {
            if (d && d.ok) setJoins(d); else setMsg((d && d.err && d.err.human) || '申请列表加载失败')
          }).catch(function (e) { setMsg('申请列表加载异常: ' + e.message) })
        } else if (tab === 'mute') {
          fetch('api/qqbot-settings/group/mute_state' + nsq + (nsq ? '&' : '?') + 'gid=' + encodeURIComponent(gid)).then(function (r) { return r.json() }).then(function (d) {
            if (d && d.ok) setMute(d); else setMsg((d && d.err && d.err.human) || '禁言状态加载失败')
          }).catch(function (e) { setMsg('禁言状态加载异常: ' + e.message) })
        }
      }
      // ★ 4.4（第二版修正）：补 `[props.ns]` 依赖 —— 原来空数组只跑一次，切账号时群列表不刷新。
      //   而且**光有依赖还不够**：`gid` 还是上一个账号的群号，必须一起清空并强制选第一个群，
      //   否则面板会在 B 账号名下继续显示 A 的入群申请/禁言状态/成员表。
      useEffect(function () {
        setGid(''); setJoins(null); setMute(null); setMembers(null); setMsg('')
        loadAccounts(true)
      }, [props.ns])
      // ★ 4.4：加 `props.ns` —— 切账号时即使 gid 恰好相同，也要重新拉（不同账号的同名群）
      useEffect(function () { refresh(); loadMembers() }, [gid, tab, props.ns])

      function doApprove(mid, op) {
        var reason = op === 'decline' ? window.prompt('拒绝理由(可留空)') : '-'
        if (op === 'decline' && reason === null) return
        setBusy('approve-' + mid)
        fetch('api/qqbot-settings/group/approve', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(Object.assign({ gid: gid, member_openid: mid, op: op, reason: reason || '' }, props.ns ? { ns: props.ns } : {})),
        }).then(function (r) { return r.json() }).then(function (d) {
          setBusy('')
          setMsg((d && d.msg) || (d && d.err && d.err.human) || '审批失败')
          refresh()
        }).catch(function (e) { setBusy(''); setMsg('审批异常: ' + e.message) })
      }
      function doMute(mid, action, seconds) {
        var secs = action === 'mute' ? Math.round(Number(seconds || 600)) : 0
        setBusy('mute-' + mid)
        fetch('api/qqbot-settings/group/mute', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(Object.assign({ gid: gid, member_openid: mid, action: action, seconds: secs }, props.ns ? { ns: props.ns } : {})),
        }).then(function (r) { return r.json() }).then(function (d) {
          setBusy('')
          setMsg((d && d.msg) || (d && d.err && d.err.human) || '操作失败')
          refresh()
        }).catch(function (e) { setBusy(''); setMsg('禁言异常: ' + e.message) })
      }
      function doBind() {
        var g = bindGid.trim()
        if (!g) { setMsg('先粘贴 group_openid'); return }
        fetch('api/qqbot-settings/group/bind', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(Object.assign({ gid: g, name: bindName.trim() }, props.ns ? { ns: props.ns } : {})),
        }).then(function (r) { return r.json() }).then(function (d) {
          if (d && d.ok) { setMsg('已登记群 ✓'); setBindGid(''); setBindName(''); loadAccounts() }
          else setMsg((d && d.error) || '绑定失败')
        }).catch(function (e) { setMsg('绑定异常: ' + e.message) })
      }
      function doSend() {
        var t = sendText.trim()
        if (!t) { setMsg('先输入要发送的内容'); return }
        setBusy('send')
        fetch('api/qqbot-settings/group/send', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(Object.assign({ gid: gid, text: t }, props.ns ? { ns: props.ns } : {})),
        }).then(function (r) { return r.json() }).then(function (d) {
          setBusy('')
          setMsg((d && d.msg) || (d && d.err && d.err.human) || (d && d.error) || '发送结果未知')
          if (d && d.ok) setSendText('')
        }).catch(function (e) { setBusy(''); setMsg('发送异常: ' + e.message) })
      }

      var curTabMeta = null
      GROUP_TABS.forEach(function (t) { if (t.key === tab) curTabMeta = t })
      var curGroup = null
      ;(accts || []).forEach(function (a) { if (a.gid === gid) curGroup = a })
      var groupSelName = (curGroup && curGroup.name) ? curGroup.name : ''
      var groupSel = accts === null ? h('span', { style: { fontSize: T.fsSm, color: T.text3 } }, '群列表加载中…')
        : accts.length === 0 ? h('span', { style: { fontSize: T.fsSm, color: T.warn } }, '暂无群(事件累积/下方登记后出现)')
          : h('select', { className: 'qqs-inp', style: { padding: '3px 8px', maxWidth: 320, border: '1px solid ' + T.border, borderRadius: T.radius }, value: gid, onChange: function (e) { setGid(e.target.value); setMsg('') } },
            accts.map(function (a) {
              return h('option', { key: a.gid, value: a.gid }, (a.name ? a.name + ' · ' : '') + a.gid.slice(0, 12) + '…' + (a.from ? ' [' + a.from + ']' : ''))
            }))

      var joinCols = [
        { key: 'username', title: '昵称', width: '18%', render: function (v, r) { return h('span', { style: { fontWeight: 600 } }, v || '(未知)') } },
        { key: 'source', title: '来源', width: '10%', render: function (v, r) { return h('span', { style: { color: T.text2 } }, v || '-') } },
        { key: 'verify', title: '验证消息', render: function (v, r) { return h('span', { style: { color: T.text2 } }, v || '-') } },
        { key: 'risk', title: '风险', width: '18%', render: function (v, r) { return v ? h('span', { style: { color: T.danger } }, '⚠ ' + v) : h('span', { style: { color: T.text3 } }, '-') } },
        { key: 'op', title: '操作', width: '20%', render: function (v, r) {
          var busying = busy === 'approve-' + r.member_openid
          return h('span', { style: { display: 'inline-flex', gap: 6 } },
            h(SButton, { variant: 'primary', size: 'sm', disabled: !!busy, onClick: function () { doApprove(r.member_openid, 'approve') } }, busying ? '处理中…' : '通过'),
            h(SButton, { variant: 'danger', size: 'sm', disabled: !!busy, onClick: function () { doApprove(r.member_openid, 'decline') } }, '拒绝'))
        } },
      ]
      var joinRows = ((joins && joins.ok && joins.list) || []).map(function (j) {
        return {
          username: j.username || '(未知昵称)',
          source: j.apply_source === 'invited' ? '被邀请' : '主动申请',
          verify: j.verify_human || (j.verify_info && j.verify_info.verify_message) || (j.verify_info && j.verify_info.method) || '',
          risk: j.risk_tips || '',
          member_openid: j.member_openid,
        }
      })

      var muteMode = (mute && mute.data && mute.data.global_rule && mute.data.global_rule.mode) || 'none'
      var muteCols = [
        { key: 'username', title: '成员', width: '30%', render: function (v, r) { return h('span', { style: { fontWeight: 600 } }, v || String(r.member_openid).slice(0, 12)) } },
        { key: 'expire', title: '禁言至', render: function (v) { return h('span', { style: { color: T.text2 } }, v || '?') } },
        { key: 'op', title: '操作', width: '18%', render: function (v, r) {
          var busying = busy === 'mute-' + r.member_openid
          return h(SButton, { variant: 'ghost', size: 'sm', disabled: !!busy, onClick: function () { doMute(r.member_openid, 'unmute') } }, busying ? '处理中…' : '解除')
        } },
      ]
      var muteRows = (((mute && mute.data && mute.data.members) || [])).map(function (m) { return { username: m.username || '', member_openid: m.member_openid, expire: m.mute_expire_at || '' } })

      var body = null
      if (curTabMeta && curTabMeta.open === false) {
        body = h('div', null,
          h(StatusBar, { tone: 'danger', action: { label: '去开放平台申请', onClick: function () { window.open('https://q.qq.com', '_blank') } } }, curTabMeta.gateHuman || '该能力官方尚未开放'),
          h('div', { style: { border: '1px dashed ' + T.border, borderRadius: T.radius, padding: '24px', textAlign: 'center', color: T.text3, fontSize: T.fsSm } },
            '此功能位已预留 —— 官方开放接口后此处自动点亮, 无需等待插件更新'))
      } else if (!gid) {
        body = h(Empty, { icon: '👥', text: '先选择或登记一个群, 再查看/操作' })
      } else if (tab === 'send') {
        // 发消息: 以机器人身份直接向目标群发文本(面板=主人直发)
        body = h('div', null,
          h(StatusBar, { tone: 'info' }, '以机器人身份向「' + (groupSelName) + '」发消息 —— 内容会以 bot 名义出现在群里。'),
          h('textarea', { className: 'qqs-area', style: { width: '100%', minHeight: 90, marginTop: 8 }, placeholder: '输入要发的消息…(@某人 用 <@对方openid> 无斜杠 或 <qqbot-at-user id="对方openid" />)', value: sendText, onChange: function (e) { setSendText(e.target.value) } }),
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 8 } },
            h(SButton, { variant: 'primary', disabled: busy === 'send', onClick: doSend }, busy === 'send' ? '发送中…' : '🚀 发送到群'),
            h('span', { style: { fontSize: T.fsSm, color: T.text3 } }, '已输 ' + sendText.length + '/2000 字')))
      } else if (tab === 'join') {
        body = joins === null ? h(Empty, { icon: '⏳', text: '加载中…' })
          : h('div', null,
            h(StatusBar, { tone: 'info' }, '数据来自 QQ 官方接口; 机器人需为群管理员。通过/拒绝将直接生效并写入审计日志。'),
            h(DataTable, { cols: joinCols, rows: joinRows, emptyText: '当前没有待审批的入群申请' }))
      } else if (tab === 'mute') {
        // 禁言页: ①选人禁言(本地成员清单) ②正在禁言中的成员(官方状态)
        var pickList = members === null ? h(Empty, { icon: '⏳', text: '加载成员中…' })
          : members.length === 0 ? h('div', { style: { border: '1px dashed ' + T.border, borderRadius: T.radius, padding: '12px', textAlign: 'center', color: T.text3, fontSize: T.fsSm } },
              '本地暂无成员记录 —— 让群友在群里说句话, 机器人就能记住他们, 之后这里可直接选人禁言(官方成员列表未开放)')
          : h('div', { style: { maxHeight: 260, overflowY: 'auto', border: '1px solid ' + T.border, borderRadius: T.radius } },
              members.map(function (m) {
                var busying = busy === 'mute-' + m.mid
                return h('div', { key: m.mid, style: { display: 'flex', alignItems: 'center', gap: 8, padding: '5px 10px', borderBottom: '1px solid ' + T.borderLight, fontSize: T.fsSm } },
                  h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, (m.name || '(未知名)') + ' · ' + m.mid.slice(0, 10) + '…'),
                  h('input', { className: 'qqs-inp', style: { width: 70, padding: '1px 6px', border: '1px solid ' + T.border, borderRadius: T.radius }, type: 'number', min: 1, defaultValue: muteSecs, onChange: function (e) { setMuteSecs(e.target.value) } }),
                  h('span', { style: { color: T.text3 } }, '分钟'),
                  h(SButton, { variant: 'danger', size: 'sm', disabled: !!busy, onClick: function () { doMute(m.mid, 'mute', Number(muteSecs || 60) * 60) } }, busying ? '处理中…' : '禁言'))
              }))
        body = mute === null ? h(Empty, { icon: '⏳', text: '加载中…' })
          : h('div', null,
            h('div', { style: { fontWeight: 700, fontSize: 'var(--qqs-fs-md,13px)', margin: '10px 0 4px' } }, '① 选择成员禁言'),
            pickList,
            h('div', { style: { fontWeight: 700, fontSize: 'var(--qqs-fs-md,13px)', margin: '14px 0 4px' } }, '② 正在禁言中(官方状态)'),
            h(StatusBar, { tone: 'info' }, '全员禁言: ' + (muteMode === 'always' ? '常开' : muteMode === 'schedule' ? '定时' : '关闭') + ' —— 只能操作普通成员, 群主/管理员不可禁。'),
            h(DataTable, { cols: muteCols, rows: muteRows, emptyText: '没有正在禁言的成员' }))
      } else if (tab === 'members') {
        // 成员信息: 红条(官方未开放)+ 本地兜底名单(见到的发言者)
        var memRows = (members || []).map(function (m) { return { name: m.name || '(未知名)', mid: m.mid, seen: new Date(m.lastSeen).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) } })
        var memCols = [
          { key: 'name', title: '昵称', width: '24%' },
          { key: 'mid', title: '成员 ID', render: function (v) { return h('span', { style: { color: T.text2, wordBreak: 'break-all' } }, v) } },
          { key: 'seen', title: '最近发言', width: '22%', render: function (v) { return h('span', { style: { color: T.text3 } }, v) } },
        ]
        body = h('div', null,
          h(StatusBar, { tone: 'danger', action: { label: '去开放平台申请', onClick: function () { window.open('https://q.qq.com', '_blank') } } }, '官方"群成员列表"接口尚未开放 —— 下方为本地兜底名单(机器人见过的发言者), 仅用于帮你认人。'),
          h('div', { style: { fontWeight: 700, fontSize: 'var(--qqs-fs-md,13px)', margin: '10px 0 4px' } }, '本地成员清单(机器人见过的)'),
          h(DataTable, { cols: memCols, rows: memRows, emptyText: '暂无记录 —— 群友发言后自动出现' }))
      }

      return h('div', { style: { ...card, padding: '4px 0 12px', margin: '12px 0', overflow: 'hidden' } },
        h('div', { style: { padding: '12px 16px', borderBottom: '1px solid ' + T.border, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
          h('span', { style: { fontSize: T.fsTitle, fontWeight: 700 } }, '🛡 群管理'),
          h('span', { style: { fontSize: T.fsSm, color: T.text3 } }, '直连 QQ 官方, 面板操作 = 主人直发'),
          h('span', { style: { flex: 1 } }),
          h('span', { style: { fontSize: T.fsSm, color: T.text2 } }, '目标群'),
          groupSel,
          h(SButton, { variant: 'ghost', size: 'sm', onClick: refresh }, '刷新')),
        h('div', { style: { padding: '0 16px' } },
          h(TabBar, { items: GROUP_TABS.map(function (t) { return { key: t.key, label: t.label + (t.open ? '' : '(待开放)'), badge: t.key === 'join' ? joinRows.length : 0 } }), value: tab, onChange: function (k) { setTab(k); setMsg('') } })),
        h('div', { style: { padding: '0 16px' } }, body),
        h('div', { style: { margin: '12px 16px 0', borderTop: '1px solid ' + T.borderLight, paddingTop: 10, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('span', { style: { fontSize: T.fsSm, color: T.text2 } }, '登记群(官方无"我的群列表", 手动粘贴):'),
          h('input', { className: 'qqs-inp', style: { width: 200, padding: '3px 8px', border: '1px solid ' + T.border, borderRadius: T.radius }, placeholder: 'group_openid', value: bindGid, onChange: function (e) { setBindGid(e.target.value) } }),
          h('input', { className: 'qqs-inp', style: { width: 100, padding: '3px 8px', border: '1px solid ' + T.border, borderRadius: T.radius }, placeholder: '备注(可选)', value: bindName, onChange: function (e) { setBindName(e.target.value) } }),
          h(SButton, { variant: 'primary', size: 'sm', onClick: doBind }, '绑定'),
          msg ? h('span', { style: { fontSize: T.fsSm, color: T.success } }, msg) : null))
    }

    var API_LIST = 'api/qqbot-settings/stickers'
    var API_IMG = 'api/qqbot-settings/sticker-img?id='
    var API_BATCH = 'api/qqbot-settings/stickers/batch'
    var API_IMPORT = 'api/qqbot-settings/stickers/import'
    var LAYER_LABEL = { candidate: '待整理', library: '收藏', trash: '回收站' }

    function Lightbox(props) {
      var it = props.item || {}
      var lbDD = props.storeDir || ''
      var [tagsText, setTagsText] = useState((it.tags || []).join('，'))
      var [desc, setDesc] = useState(it.desc || '')
      var [saved, setSaved] = useState('')
      function doBatch(op, extra) {
        fetch(API_BATCH, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(Object.assign({ op: op, ids: [it.id], dataDir: lbDD || undefined }, extra || {})),
        }).then(function (r) { return r.json() }).then(function () { setSaved(op === 'tag' ? '已保存 ✓' : (op === 'promote' ? '已移入收藏 ✓' : '已送回收站 ✓')); props.onChanged && props.onChanged() }).catch(function (e) { setSaved('失败:' + e.message) })
      }
      return h('div', { style: { position: 'fixed', inset: 0, background: V2('var(--qqs-overlay,#0009)', '#000c'), zIndex: 999, display: 'flex', alignItems: 'center', justifyContent: 'center' }, onClick: function () { props.onClose() } },
        h('div', { className: 'qqs-modal', style: { background: V2('var(--qqs-panel)', '#22252e'), color: V2('var(--qqs-text)', '#e8e8e8'), borderRadius: 12, padding: 14, maxWidth: 560, width: '92%', maxHeight: '88vh', overflow: 'auto' }, onClick: function (e) { e.stopPropagation() } },
          QQS_V2 ? h('div', { className: 'qqs-modal-head' },
            h('span', { style: { fontWeight: 700, fontSize: 'var(--qqs-fs-lg,15px)' } }, '表情详情'),
            h('button', { type: 'button', className: 'qqs-modal-x', onClick: function () { props.onClose() }, 'aria-label': '关闭' }, '✕')) : null,
          h('img', { src: API_IMG + encodeURIComponent(it.id) + (lbDD ? '&dataDir=' + encodeURIComponent(lbDD) : ''), style: { maxWidth: '100%', maxHeight: '46vh', borderRadius: 8, display: 'block', margin: '0 auto', objectFit: 'contain' } }),
          h('p', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: V2('var(--qqs-text3)', '#999') } }, '图号 ' + it.id.slice(0, 8) + ' · ' + (LAYER_LABEL[it.layer] || it.layer) + ' · 用过 ' + (it.useCount || 0) + ' 次'),
          h('div', { style: { fontSize: 'var(--qqs-fs-md,13px)', margin: '4px 0' } }, '标签(逗号或空格分开都行,自动去重):'),
          h('input', { className: 'qqs-inp', style: { width: '100%', boxSizing: 'border-box', padding: '4px 8px' }, value: tagsText, onChange: function (e) { setTagsText(e.target.value) } }),
          h('div', { style: { fontSize: 'var(--qqs-fs-md,13px)', margin: '6px 0 2px' } }, '描述(一句话说明画面和适合场合):'),
          h('textarea', { className: 'qqs-area', style: { width: '100%', boxSizing: 'border-box', minHeight: 54 }, value: desc, onChange: function (e) { setDesc(e.target.value) } }),
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', margin: '6px 0', fontSize: 'var(--qqs-fs-sm,12px)', color: V2('var(--qqs-text3)', '#aaa') } },
            h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', direction: 'rtl', textAlign: 'left' } }, it.path || ''),
            h('button', { className: 'qqs-btn', style: { padding: '2px 8px', fontSize: 'var(--qqs-fs-sm,12px)' }, onClick: function () { try { navigator.clipboard.writeText(it.path || '').then(function () { setSaved('原路径已复制 ✓') }).catch(function () { setSaved('复制失败') }) } catch (e2) { setSaved('复制失败:' + e2.message) } } }, '复制原路径')),
          h('div', { className: 'qqs-modal-foot', style: { marginTop: 8, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
            h('button', { className: 'qqs-btn', onClick: function () { doBatch('tag', { tags: tagsText.split(/[,，\s]+/).map(function (s) { return s.trim() }).filter(Boolean), desc: desc }) } }, '保存'),
            it.layer !== 'library' ? h('button', { className: 'qqs-btn', onClick: function () { doBatch('promote') } }, '移入收藏') : null,
            it.layer !== 'trash' ? h('button', { className: 'qqs-btn', onClick: function () { doBatch('trash') } }, '送回收站') : null,
            it.layer === 'trash' ? h('button', { className: 'qqs-btn', onClick: function () { doBatch('restore') } }, '恢复') : null,
            saved ? h('span', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: V2('var(--qqs-success)', '#2f9e44') } }, saved) : null,
            h('button', { className: 'qqs-btn', onClick: function () { props.onClose() } }, '关闭'))))
    }

    function ImportPanel(props) {
      var ipDD = props.storeDir || ''
      var [text, setText] = useState('')
      var [fileMsg, setFileMsg] = useState('')
      var [result, setResult] = useState('')
      var fileInput = React.useRef(null)
      function doImport(extra) {
        setResult('导入中…')
        fetch(API_IMPORT, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.assign({}, extra, ipDD ? { dataDir: ipDD } : {})) })
          .then(function (r) { return r.json() }).then(function (d) {
            var rs = (d && d.results) || []
            var ok = 0, dup = 0, err = 0, errList = []
            rs.forEach(function (x) { if (x.status === 'new') ok += 1; else if (x.status === 'dup') dup += 1; else { err += 1; if (errList.length < 5) errList.push(x.ref) } })
            setResult('完成: 新增 ' + ok + ' 张, 已有跳过 ' + dup + ' 张' + (err ? ', 失败 ' + err + ' 张(' + errList.join('; ') + ')' : ''))
          }).catch(function (e) { setResult('失败:' + e.message) })
      }
      function pickFiles() {
        var files = fileInput.current && fileInput.current.files ? Array.from(fileInput.current.files).slice(0, 20) : []
        if (!files.length) return
        setFileMsg('读取中 ' + files.length + ' 个文件…')
        var reads = files.map(function (f) {
          return new Promise(function (res) {
            var rd = new FileReader()
            rd.onload = function () {
              var b64 = String(rd.result || '').split(',')[1] || ''
              res({ name: f.name, dataBase64: b64 })
            }
            rd.onerror = function () { res(null) }
            rd.readAsDataURL(f)
          })
        })
        Promise.all(reads).then(function (list) {
          var filesArr = list.filter(Boolean)
          setFileMsg('')
          doImport({ files: filesArr })
        })
      }
      return h('div', { style: { position: 'fixed', inset: 0, background: V2('var(--qqs-overlay,#0009)', '#000c'), zIndex: 999, display: 'flex', alignItems: 'center', justifyContent: 'center' }, onClick: function () { props.onClose() } },
        h('div', { className: 'qqs-modal', style: { background: V2('var(--qqs-panel)', '#22252e'), color: V2('var(--qqs-text)', '#e8e8e8'), borderRadius: 12, padding: 14, maxWidth: 520, width: '92%' }, onClick: function (e) { e.stopPropagation() } },
          QQS_V2 ? h('div', { className: 'qqs-modal-head' },
            h('h3', { style: { margin: 0 } }, '导入表情包'),
            h('button', { type: 'button', className: 'qqs-modal-x', onClick: function () { props.onClose() }, 'aria-label': '关闭' }, '✕')) : h('h3', { style: { marginTop: 0 } }, '导入表情包'),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
            h('input', { className: 'qqs-inp', ref: fileInput, type: 'file', accept: 'image/*', multiple: true }),
            h('button', { className: 'qqs-btn', onClick: pickFiles }, '上传所选图片')),
          h('p', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: V2('var(--qqs-text3)', '#999') } }, '或粘贴每行一个：图片URL 或 电脑上的图片路径'),
          h('textarea', { className: 'qqs-area', style: { width: '100%', boxSizing: 'border-box', minHeight: 70 }, value: text, placeholder: 'https://… 或 D:\\…\\xx.jpg', onChange: function (e) { setText(e.target.value) } }),
          h('div', { style: { margin: '6px 0' } },
            h('button', { className: 'qqs-btn', onClick: function () {
              var lines = text.split('\n').map(function (s) { return s.trim() }).filter(Boolean)
              var urls = lines.filter(function (x) { return /^https?:\/\//i.test(x) })
              var paths = lines.filter(function (x) { return !/^https?:\/\//i.test(x) })
              doImport({ urls: urls, paths: paths })
            } }, '导入粘贴的内容')),
          fileMsg ? h('p', { style: { fontSize: 'var(--qqs-fs-sm,12px)' } }, fileMsg) : null,
          result ? h('p', { style: { fontSize: 'var(--qqs-fs-md,13px)', color: V2('var(--qqs-success)', '#2f9e44') } }, result) : null,
          h('div', { className: 'qqs-modal-foot', style: { textAlign: 'right', marginTop: 8 } }, h('button', { className: 'qqs-btn', onClick: function () { props.onClose() } }, '关闭'))))
    }

    function GalleryPage(props) {
      // 多账号: 图库按当前账号 dataDir(各号各库)
      var DD = props && props.acct && props.acct.dataDir ? String(props.acct.dataDir) : ''
      var [items, setItems] = useState([])
      var [layer, setLayer] = useState('')
      var [untagged, setUntagged] = useState(false)
      var [q, setQ] = useState('')
      var [sel, setSel] = useState([])
      var [box, setBox] = useState(null)
      var [imp, setImp] = useState(false)
      var gridRef = React.useRef(null)
        var suppressIdRef = React.useRef(null)
        var suppressTimerRef = React.useRef(null)
        var [mq, setMq] = useState(null)
        var selDownRef = React.useRef(false)
        var lpTimerRef = React.useRef(null)
        var lpStartRef = React.useRef(null)
        var lpFiredIdRef = React.useRef(null)
        function cancelLongPress() {
          if (lpTimerRef.current) { clearTimeout(lpTimerRef.current); lpTimerRef.current = null }
          lpStartRef.current = null
        }
        function clearSuppressTimer() {
          if (suppressTimerRef.current) { clearTimeout(suppressTimerRef.current); suppressTimerRef.current = null }
        }
        useEffect(function () { return function () { cancelLongPress(); clearSuppressTimer() } }, [])
        function onCardPointerDown(e, id) {
          if (!QQS_V2) return
          if (!e || e.pointerType !== 'touch') return
          try { if (e.target && e.target.closest && e.target.closest('input,button,a')) return } catch (eC) {}
          cancelLongPress()
          lpFiredIdRef.current = null
          lpStartRef.current = { x: e.clientX || 0, y: e.clientY || 0, id: id }
          lpTimerRef.current = setTimeout(function () {
            lpTimerRef.current = null
            lpStartRef.current = null
            lpFiredIdRef.current = id
            suppressIdRef.current = id
            clearSuppressTimer()
            setSel(function (s) { return s.includes(id) ? s : s.concat(id) })
            try { if (navigator && typeof navigator.vibrate === 'function') navigator.vibrate(15) } catch (eV) {}
          }, 500)
        }
        function onCardPointerMove(e) {
          if (!lpStartRef.current || !e) return
          var dx = (e.clientX || 0) - lpStartRef.current.x
          var dy = (e.clientY || 0) - lpStartRef.current.y
          if (Math.abs(dx) > 8 || Math.abs(dy) > 8) cancelLongPress()
        }
        function onCardPointerUp() {
          cancelLongPress()
          if (lpFiredIdRef.current != null) {
            // 将点击抑制窗口锚定在手势释放之后，且仅拦截被长按的那张卡片
            suppressIdRef.current = lpFiredIdRef.current
            clearSuppressTimer()
            suppressTimerRef.current = setTimeout(function () {
              suppressTimerRef.current = null
              suppressIdRef.current = null
              lpFiredIdRef.current = null
            }, 350)
          }
        }
        function onCardPointerCancel() {
          cancelLongPress()
          lpFiredIdRef.current = null
          suppressIdRef.current = null
          clearSuppressTimer()
        }

      function onGridDown(e) {
        if (e.button !== 0) return
        if (selDownRef.current) return
        selDownRef.current = true
        try { if (e.target && e.target.closest && e.target.closest('input,textarea,button,select,label,a,[data-sel-card]')) { selDownRef.current = false; return } } catch (e2) {}
        var sx = e.clientX, sy = e.clientY, moved = false
        function move(ev) {
          var dx = ev.clientX - sx, dy = ev.clientY - sy
          if (!moved && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) moved = true
          if (moved) setMq({ x0: Math.min(sx, ev.clientX), y0: Math.min(sy, ev.clientY), x1: Math.max(sx, ev.clientX), y1: Math.max(sy, ev.clientY) })
        }
        function up(ev) {
          window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); setMq(null); selDownRef.current = false
          if (moved && gridRef.current) {
            suppressRef.current = true
            var r = { x0: Math.min(sx, ev.clientX), y0: Math.min(sy, ev.clientY), x1: Math.max(sx, ev.clientX), y1: Math.max(sy, ev.clientY) }
            var hits = []
            Array.prototype.forEach.call(gridRef.current.children, function (el, i) {
              var b = el.getBoundingClientRect()
              var cx = b.left + b.width / 2, cy = b.top + b.height / 2
              if (cx >= r.x0 && cx <= r.x1 && cy >= r.y0 && cy <= r.y1) { var it = items[i]; if (it) hits.push(it.id) }
            })
            if (hits.length) setSel(function (s) { return ev.shiftKey ? Array.from(new Set(s.concat(hits))) : hits })
            setTimeout(function () { suppressRef.current = false }, 80)
          }
        }
        window.addEventListener('mousemove', move); window.addEventListener('mouseup', up)
      }
      var [msg, setMsg] = useState('')

      function load(quiet) {
        // 回收站层必须带 includeTrash=1, 否则 queryAll 默认滤掉 trash(既有坑: 回收站一直显示空)
        var url = API_LIST + '?layer=' + encodeURIComponent(layer) + (layer === 'trash' ? '&includeTrash=1' : '') + (untagged ? '&untagged=1' : '') + '&q=' + encodeURIComponent(q) + (DD ? '&dataDir=' + encodeURIComponent(DD) : '')
        return fetch(url).then(function (r) { return r.json() }).then(function (d) {
          if (d && Array.isArray(d.items)) {
            setItems(d.items)
            if (!quiet) setSel([])
            else {
              // 后台同步或检索变化后与当前可见 items 取交集，避免已删除/不在当前层的 id 残留计数与误提交
              var idSet = new Set(d.items.map(function (x) { return x && x.id }))
              setSel(function (prev) {
                if (!prev.length) return prev
                var next = prev.filter(function (id) { return idSet.has(id) })
                return next.length === prev.length ? prev : next
              })
            }
          }
        }).catch(function (e) { if (!quiet) setMsg('加载失败:' + e.message) })
      }
      // 切换分组层或「只看未打标」过滤时清空已选，防止旧层选中项带入新层劫持卡片点击或误批量操作
      useEffect(function () { setSel([]) }, [layer, untagged])
      useEffect(function () { load(true) }, [layer, untagged, q])
      // 自动刷新: 后台机器人持续收藏/改动时, 经 qqsTicker 每 15 秒同步一次(页面不可见自动暂停)
      useEffect(function () {
        qqsTicker.add('gallery:sync', 15000, function () { return load(true) })
        return function () { qqsTicker.remove('gallery:sync') }
      }, [layer, untagged, q])

      function toggle(id) { setSel(function (s) { return s.includes(id) ? s.filter(function (x) { return x !== id }) : s.concat(id) }) }
      function batch(op, extra) {
        if (!sel.length) return
        fetch(API_BATCH, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(Object.assign({ op: op, ids: sel, dataDir: DD || undefined }, extra || {})),
        }).then(function (r) { return r.json() }).then(function (d) {
          setMsg((d && d.total !== undefined ? '已处理 ' + d.ok + '/' + d.total : '完成') + ' ✓')
          load()
        }).catch(function (e) { setMsg('操作失败:' + e.message) })
      }

      var pills = [['', '全部'], ['candidate', '待整理'], ['library', '收藏'], ['trash', '回收站']]
      return h('div', { className: 'qqs-panel', onMouseDown: onGridDown, style: { maxWidth: 1080, width: '100%', userSelect: 'none' } },
        h('h2', null, '表情包图库'),
        h('div', { className: 'qqs-toolbar', style: {} },
          pills.map(function (p) {
            return h('button', { className: 'qqs-btn', key: p[0], style: { padding: '3px 10px', fontWeight: layer === p[0] ? 700 : 400 }, onClick: function () { setLayer(p[0]) } }, p[1])
          }),
          h('input', { className: 'qqs-inp', placeholder: '搜标签/描述…', value: q, style: { flex: 1, minWidth: 140 }, onChange: function (e) { setQ(e.target.value) } }),
          h('label', { style: { fontSize: 'var(--qqs-fs-md,13px)', whiteSpace: 'nowrap' } }, h('input', { className: 'qqs-cb', type: 'checkbox', checked: untagged, onChange: function (e) { setUntagged(e.target.checked) } }), ' 只看没打标的'),
          h('button', { className: 'qqs-btn', onClick: function () { setImp(true) } }, '导入'),
          // ★ 4.4：必须包一层 —— 原来 onClick: load 会把 React 点击事件对象当 quiet 传进去，
          //   而 quiet 为真时失败分支不报错、也不清勾选，用户点刷新会觉得什么都没发生。
          h('button', { className: 'qqs-btn', onClick: function () { load(false) } }, '刷新')),
        h('p', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: 'var(--qqs-text2,#888)' } }, '共 ' + items.length + ' 张。点图看大图并编辑标签/描述;桌面可框选,触控长按卡片进入多选。'),
        QQS_V2 && sel.length ? h('div', { className: 'qqs-selbar', role: 'toolbar', 'aria-label': '已选表情包操作栏' },
          h('button', { type: 'button', className: 'qqs-btn', onClick: function () { setSel([]) }, title: '退出多选' }, '✕'),
          h('span', { style: { fontWeight: 700, color: 'var(--qqs-text,#171a21)' } }, '已选 ' + sel.length + ' 张'),
          h('button', { type: 'button', className: 'qqs-btn', onClick: function () {
            if (sel.length >= items.length && items.length > 0) setSel([])
            else setSel(items.map(function (x) { return x.id }))
          } }, sel.length >= items.length && items.length > 0 ? '取消全选' : '全选'),
          h('span', { style: { flex: 1 } }),
          layer !== 'trash' ? h('button', { type: 'button', className: 'qqs-btn qqs-btn-primary', onClick: function () { batch('promote') } }, '移入收藏 ★') : null,
          layer !== 'trash' ? h('button', { type: 'button', className: 'qqs-btn', onClick: function () { batch('trash') } }, '送回收站') : null,
          layer === 'trash' ? h('button', { type: 'button', className: 'qqs-btn qqs-btn-primary', onClick: function () { batch('restore') } }, '恢复') : null) : null,
        items.length === 0 ? h('p', { style: { color: 'var(--qqs-text2,#888)', padding: 20, textAlign: 'center' } }, '这里还没有图' + (untagged ? '(没有未打标的图了 🎉)' : '，点右上角「导入」或等群里发图自动收藏')) : null,
        h('div', { ref: gridRef, onMouseDown: onGridDown, style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(104px,1fr))', gap: 14, padding: 14, userSelect: 'none', cursor: 'crosshair', minHeight: 120 } },
          items.map(function (it) {
            var on = sel.includes(it.id)
            return h('div', {
              key: it.id,
              'data-sel-card': true,
              'data-sel-id': it.id,
              className: 'qqs-card' + (QQS_V2 && on ? ' qqs-card-on' : ''),
              style: { position: 'relative', border: '1px solid ' + (on ? (QQS_V2 ? 'var(--qqs-primary,#6b5ae6)' : '#2f9e44') : '#8883'), borderRadius: 8, overflow: 'hidden', cursor: 'pointer' },
              onPointerDown: function (e) { onCardPointerDown(e, it.id) },
              onPointerMove: onCardPointerMove,
              onPointerUp: onCardPointerUp,
              onPointerCancel: onCardPointerCancel,
              onClick: function () {
                if (suppressIdRef.current != null && suppressIdRef.current === it.id) { suppressIdRef.current = null; lpFiredIdRef.current = null; clearSuppressTimer(); return }
                if (QQS_V2 && sel.length > 0) { toggle(it.id); return }
                setBox(it)
              },
            },
              h('img', { src: API_IMG + encodeURIComponent(it.id) + (DD ? '&dataDir=' + encodeURIComponent(DD) : ''), style: { width: '100%', height: 104, objectFit: 'cover', display: 'block' } }),
              h('input', { className: 'qqs-cb', type: 'checkbox', checked: on, style: { position: 'absolute', left: 4, top: 4 }, onClick: function (e) { e.stopPropagation(); toggle(it.id) }, onChange: function () {} }),
              QQS_V2 && on ? h('span', { className: 'qqs-card-check', 'aria-hidden': 'true' }, '✓') : null,
              it.tags && it.tags.length ? h('span', { style: { position: 'absolute', left: 4, bottom: 2, fontSize: 'var(--qqs-fs-xs,10px)', color: '#fff', background: '#0009', borderRadius: 4, padding: '0 4px', maxWidth: '80%', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' } }, it.tags[0]) : null,
              it.layer === 'library' ? h('span', { style: { position: 'absolute', right: 4, bottom: 2, fontSize: 'var(--qqs-fs-xs,10px)', color: '#ffd43b' } }, '★') : null,
              it.layer === 'trash' ? h('span', { style: { position: 'absolute', right: 4, bottom: 2, fontSize: 'var(--qqs-fs-xs,10px)', color: '#ffa94d' } }, '回收站') : null)
          })),
        h('div', { style: { height: 120, cursor: 'crosshair', userSelect: 'none' } }),
        !QQS_V2 && sel.length ? h('div', { style: { position: 'sticky', bottom: 8, marginTop: 10, background: 'rgba(255,255,255,.86)', border: '1px solid #00000030', borderRadius: 12, padding: '8px 12px', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', boxShadow: '0 6px 22px rgba(0,0,0,.18)', backdropFilter: 'blur(4px)' } },
          h('span', { style: { fontWeight: 800, color: 'var(--qqs-text,#171a21)' } }, '已选 ' + sel.length + ' 张'),
          layer !== 'trash' ? h('button', { onClick: function () { batch('promote') }, style: { font: 'inherit', cursor: 'pointer', padding: '4px 12px', borderRadius: 9, border: '1px solid #2f9e4499', background: 'rgba(47,158,68,.12)', color: '#1d7a31', fontWeight: 700, fontSize: 'var(--qqs-fs-md,13px)' } }, '移入收藏 ★') : null,
          layer !== 'trash' ? h('button', { onClick: function () { batch('trash') }, style: { font: 'inherit', cursor: 'pointer', padding: '4px 12px', borderRadius: 9, border: '1px solid #e8590c99', background: 'rgba(232,89,12,.12)', color: '#c2450a', fontWeight: 700, fontSize: 'var(--qqs-fs-md,13px)' } }, '送回收站') : null,
          layer === 'trash' ? h('button', { onClick: function () { batch('restore') }, style: { font: 'inherit', cursor: 'pointer', padding: '4px 12px', borderRadius: 9, border: '1px solid #2f9e4499', background: 'rgba(47,158,68,.12)', color: '#1d7a31', fontWeight: 700, fontSize: 'var(--qqs-fs-md,13px)' } }, '恢复') : null,
          h('button', { onClick: function () { setSel([]) }, style: { font: 'inherit', cursor: 'pointer', padding: '4px 12px', borderRadius: 9, border: '1px solid #00000030', background: 'rgba(255,255,255,.7)', color: 'var(--qqs-text,#444)', fontWeight: 600, fontSize: 'var(--qqs-fs-md,13px)' } }, '取消')) : null,
        mq ? h('div', { style: { position: 'fixed', left: mq.x0, top: mq.y0, width: Math.max(0, mq.x1 - mq.x0), height: Math.max(0, mq.y1 - mq.y0), border: '1px dashed #5b9dff', background: '#5b9dff22', pointerEvents: 'none', zIndex: 500 } }) : null,
        msg ? h('p', { style: { fontSize: 'var(--qqs-fs-md,13px)', color: '#2f9e44' } }, msg) : null,
        box ? h(Lightbox, { item: box, storeDir: DD || undefined, onClose: function () { setBox(null); load() }, onChanged: load }) : null,
        imp ? h(ImportPanel, { storeDir: DD || undefined, onClose: function () { setImp(false); load() } }) : null)
    }


    // ══════════════════════════════════════════════════════════════════════
    // 「工具与界面」页（2026-11-26，issue #94）
    // ══════════════════════════════════════════════════════════════════════
    // 解决的问题：只用私聊的用户没有群，但 32 个内置工具和 7 个 dock 标签无条件全开 ——
    //   群工具的描述每轮都挤占 context，以前只能每次升级手动改打包后的 dist。
    //
    // 交互照「QQ 扩展面板」那套：分类 + 每行一个勾 + 类标题右侧总勾。
    // 判定顺序：单项 overrides ＞ 类开关 ＞ 默认可见（与 channel-tools 的 toolVisible 完全同源）。
    var TOOL_CLASSES = [
      { key: 'group', label: '群治理', desc: '没有群就是空壳；纯私聊用户可以整类关掉', tools: [
        ['group_join_requests', '入群申请列表'], ['group_approve_join', '审批入群'],
        ['group_join_auto', '按关键词自动批入群'], ['group_mute_state', '查禁言状态'],
        ['group_mute_member', '禁言/解禁成员'], ['group_recall', '撤回群消息'],
        ['group_msg_search', '搜群消息'], ['group_recall_batch', '批量撤回'],
        ['recall_keywords', '自动撤回关键词'], ['group_kick', '踢人'],
      ] },
      { key: 'cross', label: '跨会话投递', desc: '主动找人说事的能力；私聊用户通常也要留', tools: [
        ['session_list', '列会话'], ['session_wake', '唤醒某个会话'],
        ['broadcast_send', '群发'], ['target_group', '目标分组'], ['id_lookup', '按昵称查 openid'],
      ] },
      { key: 'memo', label: '人物记忆', desc: '记群友小传；私聊主力', tools: [
        ['people_memo', '群友小传'],
      ] },
      { key: 'base', label: '基础', desc: '媒体 / 表情包 / 会话控制 / 定时', tools: [
        ['send_media', '发图/文件/语音'], ['recall_message', '撤回自己消息'],
        ['text_wait', '分段连发·停顿'], ['quote_view', '看引用内容'],
        ['tools_reload', '热刷新工具'], ['reply_gate', '回复闸门'],
        ['outbound_mode', '出站模式'], ['qq_material', 'QQ 图片素材'],
        ['list_stickers', '搜表情包'], ['sticker_tag', '收藏表情'],
        ['sticker_delete', '删表情'], ['sticker_restore', '恢复表情'],
        ['sticker_stats', '表情库概况'], ['sticker_untagged', '未打标表情'],
        ['schedule_timer', '定时任务'], ['schedule_cancel', '取消定时'],
      ] },
    ]
    var DOCK_CLASSES = [
      { key: 'group', label: '群管理标签', desc: '悬浮球里跟群有关的那几个', tabs: [
        ['roster', '📇 群组管理'], ['join', '📥 入群审批'], ['mute', '🔨 锤子'],
      ] },
      { key: 'cross', label: '群发标签', desc: '跨会话投递', tabs: [
        ['send', '📤 群发'],
      ] },
      { key: 'base', label: '基础标签', desc: '私聊也要用的', tabs: [
        ['chat', '💬 聊天'], ['out', '⚙️ 出站'], ['session', '⚙ 单会话设置'],
      ] },
    ]
    function VisibilityPage(props) {
      var [cfg, setCfg] = useState(null)
      var [msg, setMsg] = useState('')
      var [dirty, setDirty] = useState(0)
      var [rev, setRev] = useState(undefined)
      var ns = props && props.acct && props.acct.ns ? props.acct.ns : ''

      // ★ 2026-11-26（审核 P0-1 修正）：原来打的是 api/qqbot-settings/config —— **这个端点不存在**
      //   （settings-host.js 里只有 /read 与 /update）。整页会永久卡在「读取配置中…」。
      //   现改用项目里已有的契约：GET /read → { value, revision }，POST /update { ns, patch, expectedRevision }。
      function load() {
        var q = ns ? ('?ns=' + encodeURIComponent(ns)) : ''
        setMsg('读取中…')
        fetch(READ + q)
          .then(function (r) { return r.json().catch(function () { return null }) })
          .then(function (j) {
            // ★ 审核 P1-6：读失败不能当成"没有配置" —— 那会让页面显示全默认，
            //   用户一保存就把服务器上已有的 visibility 整个覆盖掉（静默数据丢失）。
            if (!j || typeof j.value !== 'object' || j.value === null) {
              setCfg(null); setMsg('✗ 读取配置失败（保存已禁用）'); return
            }
            setRev(j.revision)
            var c = j.value || {}
            if (!c.visibility) c.visibility = {}
            // ★ P0-A-new ②：把 null / 非 boolean 的残留剔掉 —— 它们是「取消覆盖」的标记，
            //   语义上等于"没配过"，不该出现在内存状态里（否则 UI 会显示成半选、保存时又会带回去）。
            //   剔除只影响本次渲染；存储里那几条 null 无害（判定时被 typeof 挡掉）。
            var cleanOv = function (ov) {
              var o = {}
              if (ov && typeof ov === 'object') {
                Object.keys(ov).forEach(function (k) { if (typeof ov[k] === 'boolean') o[k] = ov[k] })
              }
              return o
            }
            if (!c.visibility.tools) c.visibility.tools = {}
            if (!c.visibility.tools.classes) c.visibility.tools.classes = {}
            if (!c.visibility.tools.overrides) c.visibility.tools.overrides = {}
            if (!c.visibility.dock) c.visibility.dock = {}
            if (!c.visibility.dock.classes) c.visibility.dock.classes = {}
            if (!c.visibility.dock.overrides) c.visibility.dock.overrides = {}
            c.visibility.tools.overrides = cleanOv(c.visibility.tools.overrides)
            c.visibility.dock.overrides = cleanOv(c.visibility.dock.overrides)
            setCfg(c); setDirty(0); setMsg('')
          })
          .catch(function () { setMsg('✗ 读取配置失败') })
      }
      useEffect(load, [ns])

      // 判定：overrides ＞ classes ＞ true（与后端 toolVisible 完全同源）
      function isOn(bucket, cls, name) {
        if (!cfg) return true
        var b = cfg.visibility[bucket] || {}
        var ov = b.overrides || {}
        if (typeof ov[name] === 'boolean') return ov[name]
        // ★ 2026-12-05（外部审查二轮 P1）：`text_break` 已改名 `text_wait` —— 老用户在面板里
        //   单独关过旧名的，这里必须按旧名回落（与 src/channel-tools.ts 的 `toolVisible()` 同源）。
        //   ⚠️ 上一轮把回落错加到了 Dock 的 `visOf()` 上 —— 那个函数只被 `dockOn()` 用（bucket 恒为
        //   'dock'），永远走不到 tools，是**死分支**。真正渲染工具可见性的是本函数。
        if (bucket === 'tools' && name === 'text_wait' && typeof ov.text_break === 'boolean') return ov.text_break
        var cs = b.classes || {}
        if (typeof cs[cls] === 'boolean') return cs[cls]
        return true
      }
      function setOne(bucket, name, val) {
        var c = JSON.parse(JSON.stringify(cfg))
        c.visibility[bucket].overrides[name] = val
        // ★ 2026-12-05（外部审查二轮 P1）：写新名时把旧名的覆盖**显式清成 null**。
        //   `mergeDeepOne` 只增不减，不清的话 `text_break:false` 会一直活着，
        //   用户把 `text_wait` 勾回来也不生效（判定会回落到旧键）。
        if (bucket === 'tools' && name === 'text_wait') c.visibility[bucket].overrides.text_break = null
        setCfg(c); setDirty(function (d) { return d + 1 })
      }
      // 类总勾：把这一类全部设为 val（写进 classes，同时**清掉**该类成员的 overrides）
      //
      // ⚠️ 2026-11-26（审核 P0）：原来写的是 `delete overrides[n]`，**提交上去等于没删** ——
      //   后端 `mergeDeepOne`（settings-host.js:477）是"只增不减"的：patch 里没有的键，
      //   会保留 cur 的旧值。于是那条 overrides 永远活着，而判定又是 overrides 优先，
      //   结果「类总勾」两个方向都失效：勾回全显示时单项 false 还顶事，勾全隐藏时单项 true 还顶事。
      //   用户点完提示「已保存」，刷新一看纹丝不动，而且没法用 UI 自救。
      //
      // 修法：用 **null 表达"取消覆盖"**（键存在但值不是 boolean）——
      //   · mergeDeepOne 会把 null 当普通值写下去（覆盖掉旧值）✓
      //   · toolVisible / isOn 都用 `typeof === 'boolean'` 严格判 → null 自动落到 classes 分支 ✓
      //   · load 时再把 null 剔掉，保持内存状态干净（见 cleanOv）
      function setClass(bucket, cls, members, val) {
        var c = JSON.parse(JSON.stringify(cfg))
        c.visibility[bucket].classes[cls] = val
        members.forEach(function (n) {
          c.visibility[bucket].overrides[n] = null
          // ★ 2026-12-05（外部审查二轮 P1）：类总勾也要把旧名的覆盖清掉 ——
          //   否则「基础全开」清不掉 `text_break:false`，`text_wait` 永远开不回来。
          if (bucket === 'tools' && n === 'text_wait') c.visibility[bucket].overrides.text_break = null
        })
        setCfg(c); setDirty(function (d) { return d + 1 })
      }
      function classState(bucket, cls, members) {
        var on = 0
        members.forEach(function (n) { if (isOn(bucket, cls, n)) on += 1 })
        return { on: on, total: members.length, all: on === members.length, none: on === 0 }
      }
      function doSave() {
        // ★ Batch 2.7④：防连点（同上）
        var L = (window.__qqsSaving = window.__qqsSaving || {})
        if (L.visibility) return
        if (!cfg) { setMsg('✗ 配置没读到，不能保存'); return }
        L.visibility = true
        fetch(UPDATE, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          // ★ ns 走 body（/update 从 body.ns 取；写 query 会写到主实例槽）
          // ★ expectedRevision 必须带（其余 8 处保存点都带，防并发覆盖）
          body: JSON.stringify({ patch: { visibility: cfg.visibility }, ns: ns || undefined, expectedRevision: rev }),
        }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (j) {
          L.visibility = false
          if (j && j.value) {
            setRev(j.revision); setDirty(0)
            setMsg('✓ 已保存。工具可见性需重启宿主生效（注册发生在启动时）；dock 标签刷新页面即可')
          } else if (j && j.error) setMsg('✗ 保存失败: ' + j.error)
          else setMsg('✗ 保存失败(未知响应)')
        }).catch(function (e) { L.visibility = false; setMsg('✗ 保存失败: ' + (e && e.message)) })
      }

      // ★ 审核 P1-6：读失败要看得见（原来那句「读取配置中…」把错误信息也一起挡住了）
      if (!cfg) {
        return h('div', { style: { padding: 20, fontSize: 'var(--qqs-fs-md,13px)' } },
          h('div', { style: { color: T.text2, marginBottom: 10 } }, msg || '读取配置中…'),
          h(SButton, { variant: 'ghost', onClick: load }, '重试读取'))
      }

      function row(bucket, cls, name, label) {
        var on = isOn(bucket, cls, name)
        return h('label', {
          key: bucket + ':' + name,
          style: { display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px', fontSize: 'var(--qqs-fs-md,13px)', cursor: 'pointer', borderRadius: 8,
                   background: on ? 'transparent' : 'rgba(0,0,0,.03)' },
        },
          h('input', { type: 'checkbox', checked: on, onChange: function (e) { setOne(bucket, name, e.target.checked) } }),
          h('span', { style: { color: on ? T.text : T.text2 } }, label || name),
          h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: T.text2, marginLeft: 'auto', fontFamily: 'monospace' } }, name))
      }
      function classBlock(bucket, cls, cfgDef) {
        var members = (cfgDef.tools || cfgDef.tabs || []).map(function (x) { return x[0] })
        var st = classState(bucket, cls, members)
        return h('div', { key: bucket + ':' + cls, style: { border: '1px solid rgba(0,0,0,.08)', borderRadius: 12, margin: '10px 0', overflow: 'hidden' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, padding: '9px 12px', background: 'rgba(125,211,252,.10)' } },
            h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontWeight: 700, fontSize: 'var(--qqs-fs-lg,14px)' } },
              h('input', {
                type: 'checkbox', checked: st.all,
                onChange: function (e) { setClass(bucket, cls, members, e.target.checked) },
              }),
              cfgDef.label),
            h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: T.text2 } }, st.all ? '全部显示' : (st.none ? '全部隐藏' : ('已隐藏 ' + (st.total - st.on) + ' 个'))),
            h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: T.text2, marginLeft: 'auto' } }, cfgDef.desc || '')),
          h('div', { style: { padding: '6px 8px 10px' } },
            (cfgDef.tools || cfgDef.tabs || []).map(function (x) { return row(bucket, cls, x[0], x[1]) })))
      }

      return h('div', null,
        h('h2', null, '工具与界面'),
        h('div', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: T.text2, lineHeight: 1.7, margin: '0 0 10px' } },
          '决定「AI 能用哪些工具」和「悬浮球里显示哪些标签」。',
          h('br'), '· 关掉的工具不会注册 —— AI 完全看不见，它的说明也不再每轮占 context。',
          h('br'), '· 悬浮球本身不会消失（它还是容器），只是隐藏里面的标签；',
          h('strong', null, '你自己装的扩展标签永远显示，不受这里控制'),
          '。',
          h('br'), '· 不勾任何东西 = 全部显示（与升级前完全一致）。'),
        h('div', { style: { display: 'flex', gap: 8, margin: '12px 0 4px' } },
          h(SButton, { variant: 'primary', onClick: doSave }, dirty ? ('保存(' + dirty + ' 项)') : '保存'),
          h(SButton, { variant: 'ghost', onClick: load }, '放弃修改'),
          msg ? h('span', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: T.text2, alignSelf: 'center' } }, msg) : null),
        h('h3', { style: { margin: '16px 0 2px' } }, '工具可见性（32 个）'),
        TOOL_CLASSES.map(function (c) { return classBlock('tools', c.key, c) }),
        h('h3', { style: { margin: '20px 0 2px' } }, '悬浮球标签'),
        DOCK_CLASSES.map(function (c) { return classBlock('dock', c.key, c) }),
        h('div', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: T.text2, margin: '10px 0 20px', padding: '8px 10px', background: 'rgba(0,0,0,.03)', borderRadius: 8 } },
          '💡 自定义扩展的标签（' , h('code', null, '__qqsDockTabs'),
          '）始终显示 —— 它们是你自己装的，不跟内置标签一起隐藏。'),
        h(ExampleSyncSection, { ns: ns, acct: props && props.acct }))
    }

    // ══════════════════════════════════════════════════════════════════════
    // 扩展示例自动更新名单 & 手动覆盖铺设（2026-12-08）
    // ══════════════════════════════════════════════════════════════════════
    var API_EXAMPLE_SYNC = 'api/qqbot-settings/example-sync'
    function ExampleSyncSection(props) {
      var ns = (props && props.ns) || ''
      var acctId = (props && props.acct && props.acct.id) || ns || '当前机器人'
      var [data, setData] = useState(null)
      var [sel, setSel] = useState({})
      var [savedKey, setSavedKey] = useState('')
      var [busy, setBusy] = useState(false)
      var [msg, setMsg] = useState('')
      var [err, setErr] = useState('')

      function mapFromList(arr) {
        var m = {}
        ;(arr || []).forEach(function (id) { if (id) m[id] = true })
        return m
      }
      function sortedIds(m) {
        return Object.keys(m || {}).filter(function (k) { return !!m[k] }).sort()
      }
      function loadExamples(keepMsg) {
        var q = ns ? ('?ns=' + encodeURIComponent(ns)) : ''
        setBusy(true); setErr('')
        if (!keepMsg) setMsg('')
        fetch(API_EXAMPLE_SYNC + q)
          .then(function (r) { return r.json().catch(function () { return null }) })
          .then(function (j) {
            setBusy(false)
            if (!j || !j.ok) { setErr((j && j.error) || '读取扩展示例清单失败'); return }
            setData(j)
            var m = mapFromList(j.selected || [])
            setSel(m)
            setSavedKey(sortedIds(m).join('\n'))
          })
          .catch(function (e) { setBusy(false); setErr('读取扩展示例清单失败: ' + (e && e.message)) })
      }
      useEffect(function () { loadExamples(false) }, [ns])

      var curIds = sortedIds(sel)
      var dirty = curIds.join('\n') !== savedKey
      function toggleOne(id, checked) {
        setSel(function (prev) {
          var next = Object.assign({}, prev)
          if (checked) next[id] = true
          else delete next[id]
          return next
        })
      }
      function toggleCat(catItems, checked) {
        setSel(function (prev) {
          var next = Object.assign({}, prev)
          catItems.forEach(function (it) {
            if (it.packed) return
            if (checked) next[it.id] = true
            else delete next[it.id]
          })
          return next
        })
      }
      function pickOutdated() {
        if (!data || !Array.isArray(data.items)) return
        setSel(function (prev) {
          var next = Object.assign({}, prev)
          data.items.forEach(function (it) {
            if (!it.packed && it.status === 'outdated') next[it.id] = true
          })
          return next
        })
      }
      function clearAll() { setSel({}) }
      function saveList() {
        if (busy) return
        setBusy(true); setMsg('保存中…'); setErr('')
        fetch(API_EXAMPLE_SYNC + '/save', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ns: ns || undefined, items: curIds }),
        }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (j) {
          setBusy(false)
          if (!j || !j.ok) { setErr((j && j.error) || '保存失败'); setMsg(''); return }
          var m = mapFromList(j.selected || [])
          setSel(m); setSavedKey(sortedIds(m).join('\n'))
          setMsg('✓ 已保存自动更新名单（共 ' + (j.selected || []).length + ' 项，下次插件更新重启时自动覆盖铺设）')
        }).catch(function (e) { setBusy(false); setErr('保存失败: ' + (e && e.message)); setMsg('') })
      }
      function applyNow() {
        if (busy) return
        if (!curIds.length) { setMsg('请先勾选需要覆盖更新的扩展示例'); return }
        setBusy(true); setMsg('正在覆盖铺设 ' + curIds.length + ' 项…'); setErr('')
        fetch(API_EXAMPLE_SYNC + '/apply', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ns: ns || undefined, items: curIds, save: dirty }),
        }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (j) {
          setBusy(false)
          if (!j || !j.ok) { setErr((j && j.error) || '覆盖更新失败'); setMsg(''); return }
          setData(j)
          if (dirty) {
            var m = mapFromList(j.selected || [])
            setSel(m); setSavedKey(sortedIds(m).join('\n'))
          }
          var u = (j.updated || []).length
          var un = (j.unchanged || []).length
          var sk = (j.skipped || []).length
          var er = (j.errors || []).length
          var parts = ['已覆盖更新 ' + u + ' 个']
          if (un) parts.push('内容一致跳过 ' + un + ' 个')
          if (sk) parts.push('冲突/缺失跳过 ' + sk + ' 个')
          if (er) parts.push('失败 ' + er + ' 个')
          setMsg((er ? '⚠ ' : '✓ ') + parts.join('，') + (u > 0 ? '（工具可调 tools_reload 立即生效，钩子/中间件重启后生效）' : ''))
        }).catch(function (e) { setBusy(false); setErr('覆盖更新失败: ' + (e && e.message)); setMsg('') })
      }

      var badgeStyle = function (st, packed) {
        if (packed) return { bg: 'rgba(139,92,246,.14)', fg: '#6d28d9', text: '扩展包已提供' }
        if (st === 'synced') return { bg: 'rgba(16,185,129,.14)', fg: '#047857', text: '已同步' }
        if (st === 'outdated') return { bg: 'rgba(245,158,11,.18)', fg: '#b45309', text: '有更新/不同' }
        return { bg: 'rgba(100,116,139,.12)', fg: '#475569', text: '未安装' }
      }

      var items = (data && Array.isArray(data.items)) ? data.items : []
      var cats = (data && Array.isArray(data.categories)) ? data.categories : []
      var outdatedCnt = items.filter(function (x) { return !x.packed && x.status === 'outdated' }).length

      return h('div', { style: { marginTop: 22, paddingTop: 16, borderTop: '1px solid rgba(0,0,0,.08)' } },
        h('h3', { style: { margin: '0 0 6px' } },
          '扩展示例自动更新（覆盖铺设）',
          data && data.pkgVersion ? h('span', { style: { fontSize: 'var(--qqs-fs-sm,12px)', fontWeight: 500, color: T.text2, marginLeft: 8 } }, '包版本 v' + data.pkgVersion) : null),
        h('div', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: T.text2, lineHeight: 1.7, margin: '0 0 10px' } },
          '检测当前版本 ', h('code', null, 'examples/'), ' 目录中的所有扩展示例，默认', h('strong', null, '全部不勾选'), '（绝不擅自覆盖你改过的文件）。',
          h('br'), '· 勾选并保存后，下次插件更新重启时会自动把已勾选项覆盖铺设到当前机器人（', h('strong', null, acctId), '）。',
          h('br'), '· 点「立即覆盖更新」会马上把已勾选的示例覆盖写入下方目标扩展目录。',
          data && data.extDir ? h('div', { style: { marginTop: 4, color: '#6d28d9', wordBreak: 'break-all' } }, '目标扩展目录：', h('code', null, data.extDir)) : null),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', margin: '10px 0 8px' } },
          h(SButton, { variant: 'primary', disabled: busy, onClick: saveList }, dirty ? ('保存自动更新名单(' + curIds.length + ' 项*)') : ('保存自动更新名单(' + curIds.length + ' 项)')),
          h(SButton, { variant: 'ghost', disabled: busy || !curIds.length, onClick: applyNow }, '立即覆盖更新已勾选(' + curIds.length + ')'),
          outdatedCnt > 0 ? h(SButton, { variant: 'ghost', disabled: busy, onClick: pickOutdated }, '勾选有更新(' + outdatedCnt + ')') : null,
          curIds.length > 0 ? h(SButton, { variant: 'ghost', disabled: busy, onClick: clearAll }, '全不选') : null,
          h(SButton, { variant: 'ghost', disabled: busy, onClick: function () { loadExamples(false) } }, '刷新检测')),
        err ? h('div', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: '#dc2626', margin: '6px 0' } }, '✗ ', err) : null,
        msg ? h('div', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: T.text2, margin: '6px 0' } }, msg) : null,
        !data && !err ? h('div', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: T.text2, padding: '8px 0' } }, '正在扫描当前版本 examples 目录…') : null,
        cats.map(function (cat) {
          var list = items.filter(function (it) { return it.category === cat.key })
          var selectable = list.filter(function (it) { return !it.packed })
          var selCount = selectable.filter(function (it) { return !!sel[it.id] }).length
          var allOn = selectable.length > 0 && selCount === selectable.length
          return h('div', { key: 'excat:' + cat.key, style: { border: '1px solid rgba(0,0,0,.08)', borderRadius: 12, margin: '10px 0', overflow: 'hidden' } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, padding: '9px 12px', background: 'rgba(125,211,252,.10)' } },
              h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, cursor: selectable.length ? 'pointer' : 'default', fontWeight: 700, fontSize: 'var(--qqs-fs-lg,14px)' } },
                h('input', { type: 'checkbox', checked: allOn, disabled: !selectable.length, onChange: function (e) { toggleCat(list, e.target.checked) } }),
                cat.label),
              h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: T.text2 } }, selCount ? ('已勾选 ' + selCount + '/' + selectable.length) : ('未勾选（共 ' + list.length + ' 个）')),
              h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: T.text2, marginLeft: 'auto' } }, cat.desc || '')),
            h('div', { style: { padding: '6px 8px 10px' } },
              list.map(function (it) {
                var on = !!sel[it.id]
                var b = badgeStyle(it.status, it.packed)
                return h('label', {
                  key: it.id,
                  style: { display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px', fontSize: 'var(--qqs-fs-md,13px)', cursor: it.packed ? 'not-allowed' : 'pointer', borderRadius: 8, opacity: it.packed ? 0.6 : 1, background: on ? 'rgba(56,189,248,.08)' : 'transparent' },
                },
                  h('input', { type: 'checkbox', checked: on, disabled: !!it.packed, onChange: function (e) { toggleOne(it.id, e.target.checked) } }),
                  h('span', { style: { fontFamily: 'monospace', fontSize: 'var(--qqs-fs-sm,12px)', fontWeight: 600, color: T.text, whiteSpace: 'nowrap' } }, it.relPath),
                  h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', padding: '1px 6px', borderRadius: 6, background: b.bg, color: b.fg, whiteSpace: 'nowrap', flexShrink: 0 } }, b.text),
                  it.summary ? h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: T.text2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginLeft: 'auto', maxWidth: '48%' }, title: it.summary }, it.summary) : null)
              })))
        }))
    }

    // ── 定时任务页(管理 AI 在 QQ 会话里建的定时任务: 一次性/每天) ──
    var API_TIMERS = 'api/qqbot-settings/timers'
    function fmtWhen(job) {
      if (job.kind === 'daily') return '每天 ' + (job.atTime || '??:??')
      if (job.kind === 'once' && job.dueAt) {
        var d = new Date(job.dueAt)
        var p2 = function (n) { return n < 10 ? '0' + n : '' + n }
        return '一次性 · ' + d.getFullYear() + '/' + p2(d.getMonth() + 1) + '/' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes())
      }
      return job.kind === 'once' ? '一次性' : '每天'
    }
    // ── 定时唤醒编辑(原设置页④区, 并入定时任务页): config.schedule.targets 分组 ──
    // 保存走 im-qqbot settings ns 全量 patch(与设置页同构, 防覆盖掉其它字段), live 热更新。
    // 聊天对象数据源(2026-09-05 统一): 群只列"活的"(host 已用官方 info 剔除注销群, 显示真群名);
    //   私聊用台账昵称, 缺名时用本地成员表(同 openid 在群里出现过的昵称)补 —— 不再露裸 id。
    function fetchChatTargets(acct) {
      var ns = acct && acct.ns && acct.ns !== 'im-qqbot' ? String(acct.ns) : ''
      var dd = acct && acct.dataDir ? String(acct.dataDir) : ''
      var qNs = ns ? '?ns=' + encodeURIComponent(ns) : ''
      var qDD = dd ? '?dataDir=' + encodeURIComponent(dd) : ''
      var qM = ns ? ('?ns=' + encodeURIComponent(ns)) : '' // members_local 不带 gid = 全部成员
      return Promise.all([
        fetch('api/qqbot-settings/group/accounts' + qNs).then(function (r) { return r.json() }).catch(function () { return {} }),
        fetch('api/qqbot-settings/known-chats' + qDD).then(function (r) { return r.json() }).catch(function () { return {} }),
        fetch('api/qqbot-settings/group/members_local' + qM).then(function (r) { return r.json() }).catch(function () { return {} }),
      ]).then(function (rs) {
        var known = ((rs[1] && rs[1].chats) || [])
        var statusByKey = {}
        known.forEach(function (c) {
          if (c && c.scope && c.id) statusByKey[c.scope + ':' + c.id] = c
        })
        var fmtStatusTag = function (st, isGroup) {
          if (!st) return ''
          var tags = []
          if (st.leftAt) tags.push(isGroup ? '[已退群]' : '[已删好友]')
          if (st.rejectAt) tags.push('[拒收主动]')
          return tags.length ? ' ' + tags.join('') : ''
        }
        var groups = ((rs[0] && rs[0].groups) || []).map(function (g) {
          var st = statusByKey['group:' + g.gid]
          return { scope: 'group', id: g.gid, name: (g.name || '') + fmtStatusTag(st, true), lastSeen: g.lastAt || 0, count: 0, leftAt: st && st.leftAt, rejectAt: st && st.rejectAt }
        })
        // 成员表: mid -> 最近昵称(给私聊/无台账名时补名)
        var nameByMid = {}
        ;((rs[2] && rs[2].members) || []).forEach(function (m) {
          if (m.mid && m.name) {
            var old = nameByMid[m.mid]
            if (!old || m.lastSeen > old.ts) nameByMid[m.mid] = { name: m.name, ts: m.lastSeen || 0 }
          }
        })
        var c2c = []
        var seen = {}
        known.forEach(function (c) {
          if (c.scope !== 'c2c' || !c.id || seen[c.id]) return
          seen[c.id] = 1
          var nm = c.name || (nameByMid[c.id] && nameByMid[c.id].name) || ''
          c2c.push({ scope: 'c2c', id: c.id, name: nm + fmtStatusTag(c, false), lastSeen: c.lastSeen || 0, count: c.count || 0, leftAt: c.leftAt, rejectAt: c.rejectAt })
        })
        // 只列真·私聊过的人(known-chats scope=c2c): 群成员没有可私聊会话(dsh 一会话一对象),
        // 且群 member_openid 与 c2c openid 不同域, 补进来定时发私聊必失败 —— 不混入。
        c2c.sort(function (a, b) { return (b.lastSeen || 0) - (a.lastSeen || 0) })
        return { group: groups, c2c: c2c }
      })
    }
    function WakeEditor(props) {
      // 多账号: 定时唤醒按当前账号 ns 读写; 表格=拍平行视图(行=对象×时刻), 存储仍是 targets 分组
      var _wkNs = props && props.acct && props.acct.ns && props.acct.ns !== 'im-qqbot' ? String(props.acct.ns) : ''
      var [cfg, setCfg] = useState(null)
      var [rev, setRev] = useState(undefined)
      var [knownChats, setKnownChats] = useState(null)
      var [msg, setMsg] = useState('')
      // 视图态: 筛选 tab + 对象搜索词(纯视图过滤)
      var [filter, setFilter] = useState('all') // all|group|c2c
      var [search, setSearch] = useState('')

      function load() {
        fetch(READ + (_wkNs ? '?ns=' + encodeURIComponent(_wkNs) : '')).then(function (r) { return r.json() }).then(function (d) {
          if (d && d.value) { setCfg(d.value); setRev(d.revision); setMsg('') }
          else { setMsg('读取失败: ' + JSON.stringify(d)) }
        }).catch(function (e) { setMsg('读取异常: ' + e.message) })
      }
      useEffect(function () { load() }, [])
      useEffect(function () {
        fetchChatTargets(props.acct).then(function (t) {
          var list = (t.group || []).concat(t.c2c || [])
          setKnownChats(list)
        }).catch(function () {})
      }, [])
      function targets() { return (cfg && cfg.schedule && Array.isArray(cfg.schedule.targets)) ? cfg.schedule.targets : [] }
      function setTargets(list) {
        setCfg(function (c) {
          var base = c || {}
          var s = (base.schedule && typeof base.schedule === 'object') ? base.schedule : {}
          return { ...base, schedule: Object.assign({}, s, { targets: list }) }
        })
      }

      // ── 拍平行行模型: [{tgIndex, tg, task}] ──
      function rows() {
        var out = []
        targets().forEach(function (tg, ti) {
          ;(tg.tasks || []).forEach(function (tt) {
            out.push({ ti: ti, tg: tg, task: tt })
          })
        })
        return out
      }
      function chatLabelOf(scope, id) {
        var hit = null
        ;(knownChats || []).forEach(function (c) { if (c.scope === scope && c.id === id) hit = c })
        if (hit && hit.name) return hit.name
        return id ? (id.length > 14 ? id.slice(0, 6) + '…' + id.slice(-4) : id) : ''
      }
      // 行操作 → 直接改 targets 分组(保持存储模型)
      function patchTask(ti, taskId, patch) {
        var list = targets().slice()
        var tg = { ...list[ti], tasks: (list[ti].tasks || []).map(function (t) { return t.id === taskId ? { ...t, ...patch } : t }) }
        list[ti] = tg
        setTargets(list)
      }
      // 行内改对象: 若该行所在组还挂着其它行(旧数据同组多时刻), 先拆成独立组再改, 保证只影响本行
      function pickObject(r, c) {
        var list = targets().slice()
        var tg = list[r.ti]
        if (!tg) return
        var tasks = (tg.tasks || []).slice()
        var patch = { scope: c.scope, targetId: c.id, name: c.name || '' }
        if (tasks.length <= 1) {
          list[r.ti] = { ...tg, ...patch }
        } else {
          var keep = tasks.filter(function (t) { return t.id !== r.task.id })
          var lone = tasks.filter(function (t) { return t.id === r.task.id })
          var ntg = { ...tg, ...patch, id: 'tg-' + Date.now().toString(36), tasks: lone }
          list.splice(r.ti, 1, { ...tg, tasks: keep }, ntg)
          list = list.filter(function (g) { return (g.tasks || []).length > 0 })
        }
        setTargets(list)
      }
      function rmRow(ti, taskId) {
        var list = targets().slice()
        var tg = { ...list[ti], tasks: (list[ti].tasks || []).filter(function (t) { return t.id !== taskId }) }
        if (tg.tasks.length === 0) list = list.filter(function (_, i) { return i !== ti }) // 空目标组一并删
        else list[ti] = tg
        setTargets(list)
      }
      function addRow() {
        var list = targets().slice()
        // 每行 = 独立目标组(对象列改起来互不牵连); 默认挂"全部"视图, scope 跟随当前筛选类型
        var nt = { id: 't-' + Date.now().toString(36), time: '09:00', enabled: true, prompt: '' }
        var scope = filter === 'c2c' ? 'c2c' : filter === 'group' ? 'group' : 'group'
        var ntg = { id: 'tg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6), name: '', scope: scope, targetId: '', tasks: [nt] }
        list.push(ntg)
        setTargets(list)
      }
      // 保存: 整表(行→分组已实时同步)全量 patch
      // ⚠️ 2026-12-08 移走（Batch 2.2）：`autoSaveAfterBind` 原来定义在这里（WakeEditor 内），
      //   但唯一调用它的是 **AccountsPage 的扫码回调** —— 跨组件作用域 ⇒ 扫码成功那一刻
      //   直接 `ReferenceError: autoSaveAfterBind is not defined`，凭据拿到了却存不进去。
      //   已移到 `AccountsPage` 里它的 `save()` 前面。注意两边 save 签名**不同**：
      //   AccountsPage 那个是 (listOverride, force)，本页这个只有 (listOverride)，互不相干。
      function save(listOverride) {
        setMsg('保存中…')
        // ★ Batch 2.7⑤：本编辑器只负责「定时唤醒」= schedule.targets。
        //   原来这里构造了 behavior / sticker / injectRules / imageHint / turnErrorMode / ...
        //   一份**全量 patch**，等于每次点保存都用本页载入时的 cfg 快照把其它设置整体重写一遍 ——
        //   在别的页面改完设置再回来点保存，那些改动就被顶回去（与 2.4 同属读写错位）。
        //   顺带修：函数签名收了 listOverride 却从没用过，永远保存 state 里的 targets()。
        // ★ 2026-12-08（C1 修）：这里原来写 `listOverride || targets()` —— 而按钮是 `onClick: save`，
        //   React 会把 SyntheticBaseEvent 当第一个参数传进来（truthy）⇒ targets 变成带循环引用的
        //   事件对象 ⇒ 下面 JSON.stringify 同步抛 `Converting circular structure to JSON`，请求发不出去，
        //   界面永久卡在「保存中…」。定时唤醒保存 100% 瘫痪。（同类坑 AccountsPage 的 save 早就修过。）
        var patch = { schedule: { targets: Array.isArray(listOverride) ? listOverride : targets() } }
        fetch(UPDATE, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ patch: patch, expectedRevision: rev, ns: _wkNs || undefined }),
        }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (d) {
          if (d && d.value) { setCfg(d.value); setRev(d.revision); setMsg('已保存 ✓(live 生效)') }
          else if (d && d.error) { setMsg('保存失败: ' + d.error) }
          else { setMsg('保存失败(未知响应)') }
        }).catch(function (e) { setMsg('保存异常: ' + e.message) })
      }
      if (!cfg) return h('p', null, msg || '加载中…')

      // 筛选行
      var allRows = rows()
      var shown = allRows.filter(function (r) {
        if (filter !== 'all' && r.tg.scope !== filter) return false
        if (search) {
          var q = search.toLowerCase()
          var nm = (chatLabelOf(r.tg.scope, r.tg.targetId) || '').toLowerCase()
          if (nm.indexOf(q) < 0 && String(r.task.prompt || '').toLowerCase().indexOf(q) < 0 && String(r.task.time).indexOf(q) < 0) return false
        }
        return true
      })

      // 渲染: 表格
      return h('div', null,
        h('p', { style: { fontSize: T.fsSm, color: T.warn, margin: '4px 0 6px' } }, '⚠️ QQ 平台: 主动发私聊需对方 48h 内跟机器人说过话, 超时会拒收(自动降级); 群一般没问题。想验证: 时间设成 1~2 分钟后保存等着看。'),
        // 工具条: 筛选 + 搜索 + 添加行
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', margin: '6px 0' } },
          h(TabBar, {
            items: [
              { key: 'all', label: '全部(' + allRows.length + ')' },
              { key: 'group', label: '群' },
              { key: 'c2c', label: '私聊' },
            ], value: filter, onChange: function (k) { setFilter(k); setMsg('') },
          }),
          h('input', { className: 'qqs-inp', style: { flex: 1, minWidth: 120, padding: '3px 8px', border: '1px solid ' + T.border, borderRadius: T.radius }, placeholder: '搜对象 / 描述 / 时间…', value: search, onChange: function (e) { setSearch(e.target.value) } }),
          h(SButton, { variant: 'primary', size: 'sm', onClick: addRow }, '+ 添加一行')),
        // 表格头
        h('div', { className: 'qqs-wake-head', style: { display: 'flex', alignItems: 'center', background: T.cardHi, border: '1px solid ' + V2('var(--qqs-border)', '#dde1e7'), borderRadius: T.radius + ' ' + T.radius + ' 0 0', fontWeight: 700, fontSize: T.fsSm, color: T.text2 } },
          h('div', { style: { width: 190, padding: '8px 10px' } }, '方式 / 时间'),
          h('div', { style: { flex: '1 1 26%', minWidth: 140, padding: '8px 10px' } }, '对象'),
          h('div', { style: { flex: '2 1 38%', minWidth: 160, padding: '8px 10px' } }, '任务描述'),
          // ★ 2026-11-01（主人实测踩坑）：这一列原来写「每天」，但它绑定的是 `task.enabled`（启停）——
          //   用户会理解成"要不要每天重复"，于是不勾 ⇒ 实际把任务停用了 ⇒ 到点毫无反应，
          //   而界面上完全看不出任务被禁用（只能去翻 JSON 才发现 enabled:false）。文案改成「启用」。
          h('div', { style: { width: 80, padding: '8px 10px', textAlign: 'center' }, title: '勾上才会触发；不勾＝这条任务停用' }, '启用'),
          h('div', { style: { width: 56, padding: '8px 10px', textAlign: 'center' } }, '')),
        // 行
        shown.length === 0 ? h('div', { style: { border: '1px solid ' + T.border, borderTop: 'none', borderRadius: '0 0 ' + T.radius + ' ' + T.radius, padding: 22, textAlign: 'center', color: T.text3, fontSize: T.fsSm } }, '还没有任务行 —— 点「+ 添加一行」开始配置')
          : shown.map(function (r, idx) {
            var tg = r.tg, tt = r.task
            var nm = chatLabelOf(tg.scope, tg.targetId)
            return h('div', { key: tg.id + ':' + tt.id, className: 'qqs-wake-row', style: { display: 'flex', alignItems: 'center', background: idx % 2 ? T.cardHi : V2('var(--qqs-card)', '#ffffff'), borderBottom: '1px solid ' + V2('var(--qqs-border)', '#dde1e7'), borderLeft: '1px solid ' + V2('var(--qqs-border)', '#dde1e7'), borderRight: '1px solid ' + V2('var(--qqs-border)', '#dde1e7'), fontSize: T.fsSm } },
              // 方式 + 时间（2026-11-01：新增「一次性」，之前只能每天重复）
              //   daily → 顺手的时间输入 HH:MM；once → datetime-local，落到 dueAt(毫秒)
              h('div', { style: { width: 190, padding: '6px 8px', display: 'flex', gap: 4, alignItems: 'center' } },
                h('select', {
                  style: { flexShrink: 0, padding: '2px 4px', border: '1px solid ' + T.border, borderRadius: T.radius, fontSize: T.fsSm },
                  value: tt.kind === 'once' ? 'once' : 'daily',
                  onChange: function (e) {
                    var k = e.target.value
                    if (k === 'once') {
                      // 切到一次性：默认给「现在+5 分钟」，省得用户从 1970 开始填
                      var d = new Date(Date.now() + 5 * 60000)
                      var p2 = function (n) { return (n < 10 ? '0' : '') + n }
                      patchTask(r.ti, tt.id, {
                        kind: 'once',
                        dueAt: d.getTime(),
                        time: p2(d.getHours()) + ':' + p2(d.getMinutes()),
                      })
                    } else {
                      patchTask(r.ti, tt.id, { kind: 'daily', dueAt: undefined })
                    }
                  },
                },
                  h('option', { value: 'daily' }, '每天'),
                  h('option', { value: 'once' }, '一次')),
                (tt.kind === 'once')
                  ? h('input', {
                      type: 'datetime-local',
                      className: 'qqs-inp',
                      style: { flex: 1, minWidth: 0, padding: '1px 4px', border: '1px solid ' + T.border, borderRadius: T.radius, fontSize: 'var(--qqs-fs-xs,11px)' },
                      value: (function () {
                        if (!tt.dueAt) return ''
                        var d = new Date(tt.dueAt)
                        var p3 = function (n) { return (n < 10 ? '0' : '') + n }
                        return d.getFullYear() + '-' + p3(d.getMonth() + 1) + '-' + p3(d.getDate()) + 'T' + p3(d.getHours()) + ':' + p3(d.getMinutes())
                      })(),
                      onChange: function (e) {
                        var v = e.target.value
                        var ms = v ? new Date(v).getTime() : undefined
                        patchTask(r.ti, tt.id, { dueAt: ms, time: v ? v.slice(11, 16) : tt.time })
                      },
                    })
                  : h('input', { className: 'qqs-inp', style: { width: 62, padding: '2px 6px', border: '1px solid ' + T.border, borderRadius: T.radius }, value: sv(tt.time), placeholder: '09:00', onChange: function (e) { patchTask(r.ti, tt.id, { time: e.target.value }) } })),
              // 对象: 类型小标 + 可搜索选择器(点击弹出, 输入过滤; 每行独立, 互不牵连)
              h('div', { style: { flex: '1 1 26%', minWidth: 150, padding: '6px 8px', display: 'flex', gap: 4, alignItems: 'center' } },
                h('span', { style: { flexShrink: 0, fontSize: 'var(--qqs-fs-xs,10px)', padding: '0 5px', borderRadius: 4, color: '#fff', background: tg.scope === 'c2c' ? T.primary : T.primary2 } }, tg.scope === 'c2c' ? '私' : '群'),
                h(TargetPicker, { value: { scope: tg.scope, targetId: tg.targetId, name: nm }, options: knownChats || [], onPick: function (c) { pickObject(r, c) } })),
              // 描述
              h('div', { style: { flex: '2 1 38%', minWidth: 160, padding: '6px 8px' } },
                h('input', { className: 'qqs-inp', style: { width: '100%', padding: '2px 6px', border: '1px solid ' + T.border, borderRadius: T.radius, fontSize: T.fsSm }, value: sv(tt.prompt), placeholder: '例: 早上好, 提醒大家吃早饭(留空=自由发挥)', onChange: function (e) { patchTask(r.ti, tt.id, { prompt: e.target.value }) } })),
              // 每天 toggle = 启停
              h('div', { style: { width: 80, padding: '6px 8px', textAlign: 'center' } },
                h('input', { type: 'checkbox', checked: !!tt.enabled, onChange: function (e) { patchTask(r.ti, tt.id, { enabled: e.target.checked }) } })),
              // 删除
              h('div', { style: { width: 56, padding: '6px 8px', textAlign: 'center' } },
                h('button', { className: 'qqs-btn', style: { padding: '1px 8px', fontSize: 'var(--qqs-fs-xs,11px)', color: T.danger, background: 'transparent', border: 'none', cursor: 'pointer' }, onClick: function () { if (window.confirm('删除这一行?')) rmRow(r.ti, tt.id) } }, '✕')),
            )
          }),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', margin: '10px 0 2px' } },
          h(SButton, { variant: 'primary', size: 'sm', onClick: save }, '保存定时唤醒'),
          h(SButton, { variant: 'ghost', size: 'sm', onClick: load }, '放弃修改'),
          msg ? h('span', { style: { fontSize: T.fsSm, color: T.success } }, msg) : null))
    }

    function TimersPage(props) {
      // 多账号: 定时任务按当前账号 schedDir(={cwd}/.qqbot)
      var _tmSD = props && props.acct && props.acct.schedDir ? String(props.acct.schedDir) : ''
      var _tmQ = _tmSD ? '?schedDir=' + encodeURIComponent(_tmSD) : ''
      var [jobs, setJobs] = useState(null)
      var [msg, setMsg] = useState('')
      var [busyId, setBusyId] = useState('')
      // 名称解析(2026-09-05): 群=活群真名(accounts 已剔除注销群), 私聊=台账昵称+成员表补名
      var [chatTg, setChatTg] = useState(null) // 活群/昵称台账: null=加载中(不判失效), 数组=已加载
      function load() {
        fetch(API_TIMERS + _tmQ).then(function (r) { return r.json() }).then(function (d) {
          if (d && Array.isArray(d.jobs)) setJobs(d.jobs.slice().reverse())
          else setMsg('读取失败: ' + JSON.stringify(d))
        }).catch(function (e) { setMsg('读取异常: ' + e.message) })
      }
      useEffect(function () {
        load()
        fetchChatTargets(props.acct).then(function (t) { setChatTg(t && t.group ? t : { group: [], c2c: [] }) }).catch(function () { setChatTg({ group: [], c2c: [] }) })
      }, [])
      function nameOf(scope, id) {
        if (!chatTg) return ''
        var nm = ''
        ;(chatTg[scope] || []).forEach(function (x) { if (x.id === id) nm = x.name || nm })
        return nm
      }
      function isGroupAlive(gid) {
        // 台账未加载(null)时不判失效——避免每次进页面先闪"群已失效"; 加载完成后按真实台账判定
        if (!chatTg) return true
        return (chatTg.group || []).some(function (g) { return g.id === gid })
      }
      function act(job, body, okMsg) {
        if (busyId) return
        setBusyId(job.id)
        fetch(API_TIMERS, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.assign({ id: job.id, schedDir: _tmSD || undefined }, body || {})) })
          .then(function (r) { return r.json() })
          .then(function (d) {
            if (d && d.error) setMsg('失败: ' + d.error)
            else { setMsg(okMsg + ' ✓'); load() }
          })
          .catch(function (e) { setMsg('操作失败: ' + e.message) })
          .then(function () { setBusyId('') })
      }
      function who(job) {
        var scope = job.scope === 'c2c' ? 'c2c' : 'group'
        var nm = nameOf(scope, job.peerId)
        if (!nm) return (scope === 'c2c' ? '私聊' : '群聊') + ' · ' + String(job.peerId || '').slice(0, 8)
        return (scope === 'c2c' ? '私聊 · ' : '群聊 · ') + nm
      }
      function chip(kind) {
        return h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', padding: '1px 8px', borderRadius: 999, color: '#fff', background: kind === 'daily' ? '#2f9e44' : '#4d7cfe', whiteSpace: 'nowrap' } },
          kind === 'daily' ? '每天' : '一次性')
      }
      // 左右分栏: 左=定时唤醒(编辑), 右=已安排的定时提醒(开关/删除)——有效利用横向空间
      var leftCol = h('div', { style: { flex: '1 1 44%', minWidth: 280, maxWidth: 560 } },
        h('div', { style: { ...card, padding: V2('var(--qqs-pad-card,10px 14px)', '10px 14px') } },
          h('div', { style: { fontWeight: 700, fontSize: 'var(--qqs-fs-md,13px)' } }, '① 定时唤醒(每天到点,让她主动去群/私聊开口)'),
          h('p', { style: { fontSize: T.fsSm, color: T.text3 } }, '每个群/人一组,下面可加多个时刻。不用记号码——点「选聊天对象」挑见过的就行(群显示真名/人显示昵称)。改完点「保存」。'),
          h(WakeEditor, { acct: props.acct })))
      var rightCol = h('div', { style: { flex: '1 1 44%', minWidth: 280 } },
        h('div', { style: { ...card, padding: V2('var(--qqs-pad-card,10px 14px)', '10px 14px') } },
          h('div', { style: { fontWeight: 700, fontSize: 'var(--qqs-fs-md,13px)' } }, '② 她答应你的定时提醒(在 QQ 里说一声就能建)'),
          h('p', { style: { fontSize: T.fsSm, color: T.text3 } }, '这些是她在 QQ 里应你要求安排的提醒。这里只管看/开关/删除;一次性到点自动消失。'),
          jobs === null ? h('p', { style: { fontSize: T.fsSm, color: T.text3 }, padding: 10 }, '加载中…') : null,
          jobs !== null && jobs.length === 0 ? h('p', { style: { color: 'var(--qqs-text2,#888)', padding: 14, textAlign: 'center', fontSize: T.fsSm } }, '还没有这类提醒。去 QQ 里让她安排一个,就会出现在这里。') : null,
          (jobs || []).map(function (j) {
            var disabled = busyId === j.id
            // 2026-10-22 修：台账（groups.json / known-chats）只是本地缓存，可能为空或滞后，
            //   查不到 openid ≠ 群不存在（实测：群正常、定时任务照发，却被标红“群已失效”）。
            //   故不再据此标失效；真要判定需调 QQ API 探测。
            var deadGroup = false
            return h('div', { key: j.id, style: { border: '1px solid ' + (deadGroup ? T.dangerSoft : (j.enabled ? T.border : '#ffa94d66')), borderRadius: T.radius, padding: '8px 10px', margin: '6px 0', background: 'var(--qqs-card,#fff)', opacity: j.enabled ? 1 : 0.72 } },
              h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                chip(j.kind),
                h('span', { style: { fontWeight: 600, fontSize: T.fsSm } }, fmtWhen(j)),
                h('span', { style: { fontSize: T.fsSm, color: deadGroup ? T.danger : T.text2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 150 } }, deadGroup ? (who(j) + '(群已失效)') : who(j)),
                h('span', { style: { flex: 1 } }),
                h('label', { style: { fontSize: T.fsSm, whiteSpace: 'nowrap', color: j.enabled ? T.primary : '#ffa94d' } },
                  h('input', { className: 'qqs-cb', type: 'checkbox', checked: !!j.enabled, disabled: disabled, onChange: function (e) { act(j, { enabled: e.target.checked }, e.target.checked ? '已启用' : '已停用') } }),
                  ' ' + (j.enabled ? '启用中' : '已停用')),
                h('button', { className: 'qqs-btn', disabled: disabled, style: { padding: '2px 8px', fontSize: T.fsSm }, onClick: function () { if (window.confirm('删除这条定时任务?')) act(j, {}, '已删除') } }, '删除')),
              j.prompt ? h('div', { style: { fontSize: T.fsSm, color: V2('var(--qqs-text2)', '#cfd3dc'), background: V2('var(--qqs-card-solid)', '#ffffff0a'), border: '1px solid ' + V2('var(--qqs-border-light)', '#ffffff14'), borderRadius: T.radius, padding: '4px 8px', marginTop: 4, whiteSpace: 'pre-wrap', wordBreak: 'break-all' } }, j.prompt) : null)
          }),
          msg ? h('p', { style: { fontSize: T.fsSm, color: T.success } }, msg) : null))
      return h('div', { style: { width: '100%', color: 'var(--qqs-text,#1f2329)' } },
        h('div', { className: 'qqs-2col', style: { display: 'flex', gap: 14, alignItems: 'flex-start', flexWrap: 'wrap' } }, leftCol, rightCol),
        props && props.close ? h('button', { className: 'qqs-btn', onClick: props.close, style: { float: 'right', marginTop: 6 } }, '完成') : null)
    }

    // ── 指令面板（/v2/panels）与私聊底部自定义菜单（/v2/menu）管理页 ──
    function PanelsPage(props) {
      var acct = props && props.acct
      var ns = (acct && (acct.ns || acct.id)) || ''
      var h = React.createElement
      var useState = React.useState, useEffect = React.useEffect
      var _a = useState(true), loading = _a[0], setLoading = _a[1]
      var _b = useState(''), err = _b[0], setErr = _b[1]
      var _c = useState(''), hint = _c[0], setHint = _c[1]
      var _d = useState([]), panels = _d[0], setPanels = _d[1]
      var _e = useState([]), commands = _e[0], setCommands = _e[1]
      var _f = useState(false), cmdsLive = _f[0], setCmdsLive = _f[1]
      var _g = useState('all'), scopeFilter = _g[0], setScopeFilter = _g[1]
      var _h = useState(''), cmdQuery = _h[0], setCmdQuery = _h[1]
      var _i = useState('all'), cmdSrc = _i[0], setCmdSrc = _i[1]
      var _j = useState(null), draft = _j[0], setDraft = _j[1]
      var _k = useState(false), saving = _k[0], setSaving = _k[1]
      var _l = useState(''), delConfirm = _l[0], setDelConfirm = _l[1]
      var _m = useState([]), knownGroups = _m[0], setKnownGroups = _m[1]
      var _n = useState([]), knownC2cs = _n[0], setKnownC2cs = _n[1]
      var _o = useState(''), targetPick = _o[0], setTargetPick = _o[1]
      var _p = useState(false), targetBusy = _p[0], setTargetBusy = _p[1]
      // 私聊全局底部菜单（/v2/menu）折叠区：严格区分「未加载/失败」与「确认为空」，防止拉取失败时保存覆盖线上菜单
      var _q = useState(false), menuOpen = _q[0], setMenuOpen = _q[1]
      var _r = useState({ version: 0, items: [] }), menuDraft = _r[0], setMenuDraft = _r[1]
      var _r2 = useState(false), menuLoaded = _r2[0], setMenuLoaded = _r2[1]
      var _r3 = useState(''), menuLoadErr = _r3[0], setMenuLoadErr = _r3[1]
      var _s = useState(''), menuHint = _s[0], setMenuHint = _s[1]
      var _t = useState(false), menuSaving = _t[0], setMenuSaving = _t[1]
      var loadSeqRef = React.useRef(0)
      var draftUidRef = React.useRef(0)
      // 独立记录「当前账号的菜单草稿是否已建立过有效基线」：后续某次刷新读取失败只锁保存（menuLoaded=false），不清除基线标记，防下次刷新误覆盖用户草稿
      var menuHasBaselineRef = React.useRef(false)
      var aliveRef = React.useRef(true)
      useEffect(function () {
        aliveRef.current = true
        return function () { aliveRef.current = false }
      }, [])

      // 按 Unicode 码点计宽（与后端 weightedCharLen 口径一致，且截断绝不拆开代理对）
      function wlen(s) {
        var n = 0, chars = Array.from(String(s || ''))
        for (var idx = 0; idx < chars.length; idx++) n += chars[idx].codePointAt(0) > 0x7f ? 2 : 1
        return n
      }
      function truncW(s, maxW) {
        var out = '', n = 0, chars = Array.from(String(s || '').trim())
        for (var idx = 0; idx < chars.length; idx++) {
          var w = chars[idx].codePointAt(0) > 0x7f ? 2 : 1
          if (n + w > maxW) break
          out += chars[idx]; n += w
        }
        return out
      }
      function qNs() { return ns ? 'ns=' + encodeURIComponent(ns) : '' }
      function proxyCall(method, path, body, query) {
        return fetch('api/qqbot-settings/qq/proxy', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ns: ns || undefined, method: method, path: path, body: body, query: query }),
        }).then(function (r) { return r.json() })
      }
      function buildDraftFromRec(rec) {
        return {
          _uid: ++draftUidRef.current,
          isNew: false,
          panel_id: rec.panel_id,
          scope: rec.scope || 'group',
          target_type: rec.target_type || 'specific',
          remark: (rec.panel && rec.panel.remark) || '',
          items: Array.isArray(rec.panel && rec.panel.items)
            ? rec.panel.items.map(function (it) {
                return {
                  type: it.type === 'link' ? 'link' : 'command',
                  name: String(it.name || ''),
                  desc: String(it.desc || ''),
                  only_admin: !!it.only_admin,
                  link: String(it.link || ''),
                }
              })
            : [],
          group_openids: Array.isArray(rec.group_openids) ? rec.group_openids.slice() : [],
          user_openids: Array.isArray(rec.user_openids) ? rec.user_openids.slice() : [],
          targetsOk: rec.target_type !== 'specific' || rec._targetsOk !== false,
          targetsErr: rec._targetsErr || '',
          version: rec.version || 0,
        }
      }
      function openPanelForEdit(rec) {
        if (!rec) { setDraft(null); return }
        setDraft(buildDraftFromRec(rec))
        setTargetPick('')
      }
      function startNewPanel() {
        if (panels.length >= 20) { setHint('⚠️ 已达官方上限 20 个指令面板，请先删除不需要的面板'); return }
        setDraft({
          _uid: ++draftUidRef.current,
          isNew: true,
          panel_id: '',
          scope: scopeFilter === 'c2c' ? 'c2c' : 'group',
          target_type: 'specific',
          remark: '',
          items: [],
          group_openids: [],
          user_openids: [],
          targetsOk: true,
          targetsErr: '',
          version: 0,
        })
        setHint('')
        setTargetPick('')
      }
      function decodeMenuSnapshot(ov) {
        if (!ov || ov.menuErr || !ov.menu || typeof ov.menu !== 'object') {
          return { ok: false, err: (ov && (ov.menuErr || ov.error)) || '私聊菜单拉取失败，已禁用保存防覆盖' }
        }
        var mObj = ov.menu.menu
        var hasItems = !!(mObj && Array.isArray(mObj.items))
        var hasVer = typeof ov.menu.version === 'number'
        if (!hasItems && !hasVer) {
          return { ok: false, err: '私聊菜单返回数据不完整（非有效 JSON），已禁用保存防覆盖' }
        }
        return {
          ok: true,
          version: hasVer ? ov.menu.version : 0,
          items: hasItems ? JSON.parse(JSON.stringify(mObj.items)) : [],
        }
      }
      function loadAll(keepId, opts) {
        var preserveDraft = !!(opts && opts.preserveDraft)
        var seq = ++loadSeqRef.current
        setLoading(true); setErr('')
        var qs = qNs()
        var pCmds = fetch('api/qqbot-settings/commands/list' + (qs ? '?' + qs : '')).then(function (r) { return r.json() }).catch(function () { return null })
        var pOv = fetch('api/qqbot-settings/panels/overview?' + (qs ? qs + '&' : '') + 'scope=all&withTargets=1&withMenu=1').then(function (r) { return r.json() }).catch(function () { return null })
        // 已知群/私聊列表异步补全，不阻塞面板主界面首屏加载（且 known-chats 严格传 acct.dataDir，与 fetchChatTargets 同口径）
        var chatQs = (acct && acct.dataDir) ? ('?dataDir=' + encodeURIComponent(acct.dataDir)) : (qs ? '?' + qs : '')
        fetch('api/qqbot-settings/group/accounts' + (qs ? '?' + qs : '')).then(function (r) { return r.json() }).then(function (gr) {
          if (!aliveRef.current || seq !== loadSeqRef.current) return
          if (gr && Array.isArray(gr.groups)) setKnownGroups(gr.groups)
        }).catch(function () {})
        fetch('api/qqbot-settings/known-chats' + chatQs).then(function (r) { return r.json() }).then(function (kc) {
          if (!aliveRef.current || seq !== loadSeqRef.current) return
          if (kc && Array.isArray(kc.chats)) {
            setKnownC2cs(kc.chats.filter(function (x) { return x && x.scope === 'c2c' }))
          }
        }).catch(function () {})
        return Promise.all([pCmds, pOv]).then(function (res) {
          if (!aliveRef.current || seq !== loadSeqRef.current) return
          var cRes = res[0], ov = res[1]
          if (cRes && cRes.ok && Array.isArray(cRes.commands)) {
            setCommands(cRes.commands)
            setCmdsLive(!!cRes.live)
          }
          var menuDec = decodeMenuSnapshot(ov)
          if (!ov || !ov.ok) {
            setErr((ov && (ov.error || (ov.err && ov.err.human))) || '拉取指令面板失败（请确认机器人已配置 appId / appSecret）')
            setPanels([])
            if (!menuDec.ok) {
              setMenuLoaded(false)
              setMenuLoadErr(menuDec.err)
            } else {
              // 仅在草稿从未取得基线（或非 preserveDraft）时才初始化菜单草稿，避免一次网络抖动后下次刷新冲掉用户编辑
              var needInitMenuErr = !preserveDraft || !menuHasBaselineRef.current
              menuHasBaselineRef.current = true
              setMenuLoaded(true); setMenuLoadErr('')
              if (needInitMenuErr) setMenuDraft({ version: menuDec.version, items: menuDec.items })
            }
          } else {
            var list = Array.isArray(ov.panels) ? ov.panels : []
            setPanels(list)
            if (ov.warnings && ov.warnings.length) setHint('⚠️ ' + ov.warnings.join('；'))
            if (!preserveDraft) {
              if (keepId) {
                var found = null
                list.forEach(function (x) { if (x.panel_id === keepId) found = x })
                if (found) openPanelForEdit(found)
              } else if (list.length > 0) {
                // 函数式更新：若用户在首屏回包前已点「新建」或选中其他草稿，绝不覆盖
                setDraft(function (cur) { return cur ? cur : buildDraftFromRec(list[0]) })
              }
            }
            // 与失败分支共用同一解码校验与基线守卫：读取失败只禁用保存，不抹掉已有基线标记
            if (!menuDec.ok) {
              setMenuLoaded(false)
              setMenuLoadErr(menuDec.err)
            } else {
              var needInitMenuOk = !preserveDraft || !menuHasBaselineRef.current
              menuHasBaselineRef.current = true
              setMenuLoaded(true); setMenuLoadErr('')
              if (needInitMenuOk) setMenuDraft({ version: menuDec.version, items: menuDec.items })
            }
          }
          setLoading(false)
        })
      }
      useEffect(function () { menuHasBaselineRef.current = false; loadAll() }, [ns])

      function updDraft(patch) { setDraft(function (cur) { return cur ? Object.assign({}, cur, patch) : cur }) }
      function updItem(idx, patch) {
        setDraft(function (cur) {
          if (!cur) return cur
          var next = cur.items.slice()
          next[idx] = Object.assign({}, next[idx], patch)
          return Object.assign({}, cur, { items: next })
        })
      }
      function moveItem(idx, dir) {
        setDraft(function (cur) {
          if (!cur) return cur
          var j = idx + dir
          if (j < 0 || j >= cur.items.length) return cur
          var next = cur.items.slice()
          var tmp = next[idx]; next[idx] = next[j]; next[j] = tmp
          return Object.assign({}, cur, { items: next })
        })
      }
      function removeItem(idx) {
        setDraft(function (cur) {
          if (!cur) return cur
          var next = cur.items.slice(); next.splice(idx, 1)
          return Object.assign({}, cur, { items: next })
        })
      }
      function addBlankItem(kind) {
        if (!draft) return
        if (draft.items.length >= 20) { setHint('⚠️ 单个面板最多 20 个元素'); return }
        updDraft({
          items: draft.items.concat([{
            type: kind === 'link' ? 'link' : 'command',
            name: kind === 'link' ? '链接' : '/',
            desc: '',
            only_admin: false,
            link: kind === 'link' ? 'https://' : '',
          }]),
        })
      }
      function addDetectedCmd(c) {
        if (!draft) {
          setHint('请先新建或选择一个面板后再添加指令')
          return
        }
        if (draft.items.length >= 20) { setHint('⚠️ 单个面板最多 20 个元素'); return }
        var candidate = '/' + c.name
        if (wlen(candidate) > 14 && Array.isArray(c.aliases)) {
          for (var ai = 0; ai < c.aliases.length; ai++) {
            if (wlen('/' + c.aliases[ai]) <= 14) { candidate = '/' + c.aliases[ai]; break }
          }
        }
        var nameStr = truncW(candidate, 14)
        var descStr = truncW(c.description || '', 30)
        updDraft({
          items: draft.items.concat([{
            type: 'command',
            name: nameStr,
            desc: descStr,
            only_admin: !!c.ownerOnly,
            link: '',
          }]),
        })
        setHint('已加入 ' + nameStr + (wlen('/' + c.name) > 14 ? '（原名超 14 字符，已自动选短名/截断，可手动微调）' : ''))
      }
      function validateAndBuildItems(list) {
        if (!list.length) return { error: '请至少添加 1 个指令或链接' }
        if (list.length > 20) return { error: '单个面板最多 20 个元素' }
        var clean = []
        for (var idx = 0; idx < list.length; idx++) {
          var it = list[idx]
          var nm = String(it.name || '').trim()
          var ds = String(it.desc || '').trim()
          if (!nm) return { error: '第 ' + (idx + 1) + ' 项名称不能为空' }
          if (wlen(nm) > 14) return { error: '第 ' + (idx + 1) + ' 项「' + nm + '」超过 14 字符（约 7 汉字）' }
          if (ds && wlen(ds) > 30) return { error: '第 ' + (idx + 1) + ' 项描述超过 30 字符（约 15 汉字）' }
          var obj = { type: it.type === 'link' ? 'link' : 'command', name: nm }
          if (ds) obj.desc = ds
          if (it.only_admin) obj.only_admin = true
          if (obj.type === 'link') {
            var lk = String(it.link || '').trim()
            if (!/^https:\/\//i.test(lk)) return { error: '第 ' + (idx + 1) + ' 项跳转链接必须以 https:// 开头' }
            obj.link = lk
          }
          clean.push(obj)
        }
        return { items: clean }
      }
      function saveDraftPanel() {
        if (!draft) return
        var v = validateAndBuildItems(draft.items)
        if (v.error) { setHint('⚠️ ' + v.error); return }
        var remark = String(draft.remark || '').trim().slice(0, 255)
        var panelBody = { items: v.items }
        if (remark) panelBody.remark = remark
        var reqUid = draft._uid
        var wasNew = !!draft.isNew
        var origPid = draft.panel_id
        var payload = null
        if (wasNew) {
          payload = { scope: draft.scope, target_type: draft.target_type, panel: panelBody }
          if (draft.target_type === 'specific') {
            // 必须在 setSaving(true) 之前校验，避免提前 return 导致按钮永久卡在「保存中…」
            if (draft.scope === 'group' && draft.group_openids.length) {
              if (draft.group_openids.length > 20) { setHint('⚠️ 创建时单次最多绑定 20 个群（当前 ' + draft.group_openids.length + ' 个），请先删减到 20 个以内，保存后再逐个追加'); return }
              payload.group_openids = draft.group_openids.slice()
            }
            if (draft.scope === 'c2c' && draft.user_openids.length) {
              if (draft.user_openids.length > 20) { setHint('⚠️ 创建时单次最多绑定 20 个私聊用户（当前 ' + draft.user_openids.length + ' 个），请先删减到 20 个以内，保存后再逐个追加'); return }
              payload.user_openids = draft.user_openids.slice()
            }
          }
        }
        setSaving(true); setHint('正在同步到 QQ 服务端…')
        var req = wasNew
          ? proxyCall('POST', '/v2/panels', payload)
          : proxyCall('PUT', '/v2/panels/' + encodeURIComponent(origPid), { panel: panelBody })
        req.then(function (r) {
          setSaving(false)
          if (!r || !r.ok) {
            setHint('❌ 保存失败：' + ((r && r.err && r.err.human) || (r && r.error) || '未知错误'))
            return
          }
          var newId = wasNew ? (r.data && r.data.panel_id) : origPid
          // 按草稿 _uid 关联回填，并从提交快照回填已落盘的 scope/target_type/初始绑定名单，保留用户对正文/备注的继续编辑
          if (wasNew && newId) {
            setDraft(function (cur) {
              if (!cur || cur._uid !== reqUid) return cur
              return Object.assign({}, cur, {
                isNew: false,
                panel_id: newId,
                scope: payload.scope,
                target_type: payload.target_type,
                group_openids: Array.isArray(payload.group_openids) ? payload.group_openids.slice() : [],
                user_openids: Array.isArray(payload.user_openids) ? payload.user_openids.slice() : [],
                targetsOk: true,
                targetsErr: '',
              })
            })
          }
          setHint('✅ 已同步到 QQ' + (newId ? '（panel_id=' + newId + '）' : '') + (r.data && r.data.version ? ' · v' + r.data.version : ''))
          // 仅刷新列表，不切走用户当前正在编辑的草稿
          loadAll(undefined, { preserveDraft: true })
        }).catch(function (e) {
          setSaving(false); setHint('❌ 异常：' + e.message)
        })
      }
      function deletePanelById(pid) {
        setSaving(true); setHint('删除中…')
        proxyCall('DELETE', '/v2/panels/' + encodeURIComponent(pid)).then(function (r) {
          setSaving(false); setDelConfirm('')
          if (!r || !r.ok) {
            setHint('❌ 删除失败：' + ((r && r.err && r.err.human) || (r && r.error) || '未知错误'))
            return
          }
          setHint('✅ 已删除面板 ' + pid)
          if (draft && draft.panel_id === pid) setDraft(null)
          loadAll()
        }).catch(function (e) { setSaving(false); setHint('❌ 异常：' + e.message) })
      }
      function mutateTarget(op, targetId) {
        if (!draft) return
        var tid = String(targetId || '').trim()
        if (!tid) return
        var field = draft.scope === 'group' ? 'group_openids' : 'user_openids'
        if (draft.isNew) {
          var arr = (draft[field] || []).slice()
          if (op === 'add') {
            if (arr.indexOf(tid) < 0 && arr.length >= 20) { setHint('⚠️ 新建面板单次最多先绑 20 个对象，创建完成后可继续追加绑定'); return }
            if (arr.indexOf(tid) < 0) arr.push(tid)
          }
          if (op === 'del') arr = arr.filter(function (x) { return x !== tid })
          var patch = {}; patch[field] = arr
          updDraft(patch); setTargetPick('')
          return
        }
        if (draft.targetsOk === false) {
          setHint('⚠️ 当前面板绑定详情尚未成功读取，请先点右上角「🔄 刷新」确认后再操作')
          return
        }
        setTargetBusy(true)
        var pidNow = draft.panel_id
        var body = { op: op }; body[field] = [tid]
        proxyCall('PUT', '/v2/panels/' + encodeURIComponent(pidNow) + '/target', body).then(function (r) {
          if (!r || !r.ok) {
            setTargetBusy(false)
            setHint('❌ ' + (op === 'add' ? '绑定' : '解绑') + '失败：' + ((r && r.err && r.err.human) || (r && r.error) || '未知'))
            return
          }
          // 仅拉单面板详情刷新绑定名单，绝不覆盖用户正在编辑的面板正文与私聊菜单草稿；
          // 详情 GET 失败单独处理，保留写入成功反馈并将名单标记为待确认，绝不谎报绑定失败。
          return proxyCall('GET', '/v2/panels/' + encodeURIComponent(pidNow)).then(function (det) {
            setTargetBusy(false)
            setTargetPick('')
            var detOk = !!(det && det.ok && det.data && (Array.isArray(det.data.group_openids) || Array.isArray(det.data.user_openids)))
            if (!detOk) {
              setHint('✅ 已' + (op === 'add' ? '绑定' : '移除') + '对象 …' + tid.slice(-6) + '（但最新名单回读失败，请点右上角「🔄 刷新」确认）')
              setDraft(function (cur) { return (cur && cur.panel_id === pidNow) ? Object.assign({}, cur, { targetsOk: false, targetsErr: '绑定已生效，但最新名单回读失败' }) : cur })
              setPanels(function (prev) { return prev.map(function (p) { return (p && p.panel_id === pidNow) ? Object.assign({}, p, { _targetsOk: false, _targetsErr: '绑定已生效，但最新名单回读失败' }) : p }) })
              return
            }
            setHint('✅ 已' + (op === 'add' ? '绑定' : '移除') + '对象 …' + tid.slice(-6))
            var nextG = Array.isArray(det.data.group_openids) ? det.data.group_openids : []
            var nextU = Array.isArray(det.data.user_openids) ? det.data.user_openids : []
            setDraft(function (cur) {
              if (!cur || cur.panel_id !== pidNow) return cur
              return Object.assign({}, cur, { group_openids: nextG, user_openids: nextU, targetsOk: true, targetsErr: '' })
            })
            setPanels(function (prev) {
              return prev.map(function (p) {
                if (!p || p.panel_id !== pidNow) return p
                return Object.assign({}, p, { group_openids: nextG, user_openids: nextU, _targetsOk: true, _targetsErr: '' })
              })
            })
          }).catch(function () {
            setTargetBusy(false)
            setTargetPick('')
            setHint('✅ 已' + (op === 'add' ? '绑定' : '移除') + '对象 …' + tid.slice(-6) + '（但最新名单回读异常，请点右上角「🔄 刷新」确认）')
            setDraft(function (cur) { return (cur && cur.panel_id === pidNow) ? Object.assign({}, cur, { targetsOk: false, targetsErr: '绑定已生效，但最新名单回读异常' }) : cur })
            setPanels(function (prev) { return prev.map(function (p) { return (p && p.panel_id === pidNow) ? Object.assign({}, p, { _targetsOk: false, _targetsErr: '绑定已生效，但最新名单回读异常' }) : p }) })
          })
        }).catch(function (e) { setTargetBusy(false); setHint('❌ 异常：' + e.message) })
      }
      function saveMenuToQq() {
        if (!menuLoaded) { setMenuHint('⚠️ 尚未成功读取当前线上私聊菜单，请先刷新确认后再保存（防止覆盖已有菜单）'); return }
        var raw = menuDraft.items || []
        if (raw.length > 10) { setMenuHint('⚠️ 最多 10 个菜单项'); return }
        var clean = []
        for (var idx = 0; idx < raw.length; idx++) {
          var it = raw[idx]
          var nm = String(it.name || '').trim()
          if (!nm || wlen(nm) > 10) { setMenuHint('⚠️ 第 ' + (idx + 1) + ' 项名称须 1~10 字符（约 5 汉字）'); return }
          var obj = { name: nm, type: it.type || 'send_message' }
          if (obj.type === 'send_message') {
            if (!String(it.send_message || '').trim()) { setMenuHint('⚠️ 第 ' + (idx + 1) + ' 项缺少发送内容'); return }
            obj.send_message = String(it.send_message).trim()
          } else if (obj.type === 'link') {
            if (!/^https:\/\//i.test(String(it.link || '').trim())) { setMenuHint('⚠️ 第 ' + (idx + 1) + ' 项链接须 https:// 开头'); return }
            obj.link = String(it.link).trim()
          } else if (obj.type === 'switch') {
            var sid = String((it.switch && it.switch.switch_id) || '').trim()
            if (!sid) { setMenuHint('⚠️ 第 ' + (idx + 1) + ' 项缺少 switch_id'); return }
            obj.switch = { switch_id: sid, default: !!(it.switch && it.switch.default) }
          } else if (obj.type === 'menu') {
            var subs = Array.isArray(it.sub_menu_items) ? it.sub_menu_items : []
            if (!subs.length || subs.length > 5) { setMenuHint('⚠️ 第 ' + (idx + 1) + ' 项折叠菜单需 1~5 个子项'); return }
            var cleanSubs = []
            for (var si = 0; si < subs.length; si++) {
              var sb = subs[si]
              var sn = String((sb && sb.name) || '').trim()
              if (!sn || wlen(sn) > 14) { setMenuHint('⚠️ 第 ' + (idx + 1) + ' 项第 ' + (si + 1) + ' 个子项名称须 1~14 字符'); return }
              if (sb && sb.type === 'link') {
                var sl = String(sb.link || '').trim()
                if (!/^https:\/\//i.test(sl)) { setMenuHint('⚠️ 第 ' + (idx + 1) + ' 项第 ' + (si + 1) + ' 个子项链接须 https:// 开头'); return }
                cleanSubs.push({ name: sn, type: 'link', link: sl })
              } else {
                var sm = String((sb && sb.send_message) || '').trim()
                if (!sm) { setMenuHint('⚠️ 第 ' + (idx + 1) + ' 项第 ' + (si + 1) + ' 个子项缺少发送内容'); return }
                cleanSubs.push({ name: sn, type: 'send_message', send_message: sm })
              }
            }
            obj.sub_menu_items = cleanSubs
          }
          clean.push(obj)
        }
        setMenuSaving(true); setMenuHint('保存私聊菜单中…')
        proxyCall('PUT', '/v2/menu', { menu: { items: clean } }).then(function (r) {
          setMenuSaving(false)
          if (!r || !r.ok) {
            setMenuHint('❌ 保存失败：' + ((r && r.err && r.err.human) || (r && r.error) || '未知'))
            return
          }
          setMenuHint('✅ 私聊底部菜单已保存到 QQ（v' + ((r.data && r.data.version) || '?') + '）')
          if (r.data && r.data.version) setMenuDraft(function (m) { return Object.assign({}, m, { version: r.data.version }) })
        }).catch(function (e) { setMenuSaving(false); setMenuHint('❌ 异常：' + e.message) })
      }

      var nameOfPeer = function (sc, pid) {
        if (sc === 'group') {
          for (var gi = 0; gi < knownGroups.length; gi++) {
            if (knownGroups[gi] && (knownGroups[gi].id === pid || knownGroups[gi].gid === pid)) {
              return knownGroups[gi].name || ('…' + pid.slice(-6))
            }
          }
        } else {
          for (var ci = 0; ci < knownC2cs.length; ci++) {
            if (knownC2cs[ci] && (knownC2cs[ci].peerId === pid || knownC2cs[ci].id === pid)) return knownC2cs[ci].name || ('…' + pid.slice(-6))
          }
        }
        return '…' + String(pid).slice(-6)
      }
      var visiblePanels = panels.filter(function (p) { return scopeFilter === 'all' || p.scope === scopeFilter })
      var qLow = String(cmdQuery || '').trim().toLowerCase()
      var filteredCmds = commands.filter(function (c) {
        if (cmdSrc !== 'all' && c.source !== cmdSrc) return false
        if (!qLow) return true
        return (c.name || '').toLowerCase().indexOf(qLow) >= 0
          || (c.description || '').toLowerCase().indexOf(qLow) >= 0
          || (c.aliases || []).some(function (a) { return String(a).toLowerCase().indexOf(qLow) >= 0 })
      })
      var cardSt = { border: '1px solid var(--qqs-border,#e5e7eb)', borderRadius: 12, padding: 12, marginBottom: 12, background: 'var(--qqs-card,#fff)' }
      var btnSt = { padding: '5px 10px', borderRadius: 8, border: '1px solid var(--qqs-border,#d1d5db)', background: 'var(--qqs-card,#fff)', color: 'var(--qqs-text,#171a21)', cursor: 'pointer', fontSize: 'var(--qqs-fs-sm,12px)' }
      var btnOk = Object.assign({}, btnSt, { background: '#2563eb', color: '#fff', borderColor: '#2563eb', fontWeight: 600 })
      var btnNo = Object.assign({}, btnSt, { color: '#dc2626', borderColor: '#fca5a5' })
      var tagSt = function (bg, fg) { return { display: 'inline-block', padding: '1px 7px', borderRadius: 999, fontSize: 'var(--qqs-fs-xs,11px)', fontWeight: 600, background: bg, color: fg } }

      return h('div', { style: { width: '100%' } },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 8 } },
          h('div', null,
            h('h2', { style: { margin: 0, fontSize: 'var(--qqs-fs-xl,17px)' } }, '🎛️ 指令面板（QQ 官方 /v2/panels）'),
            h('div', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: 'var(--qqs-text2,#666)', marginTop: 2 } },
              '给群聊/私聊配置原生快捷指令入口：每机器人最多 20 个面板，每面板最多 20 项。specific 类型面板可在悬浮球「单会话设置 → 🎛 指令面板」一键绑定到具体群/私聊。')),
          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
            h('span', { style: tagSt('#eef2ff', '#4338ca') }, '配额 ' + panels.length + ' / 20'),
            h('button', { style: btnSt, disabled: loading, onClick: function () { loadAll(draft && !draft.isNew ? draft.panel_id : undefined) } }, loading ? '加载中…' : '🔄 刷新'),
            h('button', { style: btnOk, disabled: panels.length >= 20, onClick: startNewPanel }, '➕ 新建指令面板'))),
        err ? h('div', { style: { padding: '8px 10px', borderRadius: 8, background: 'var(--qqs-danger-bg,#fef2f2)', color: 'var(--qqs-danger,#b91c1c)', fontSize: 'var(--qqs-fs-sm,12px)', marginBottom: 10 } }, '❌ ' + err) : null,
        hint ? h('div', { style: { padding: '6px 10px', borderRadius: 8, background: 'var(--qqs-success-bg,#f0fdf4)', color: 'var(--qqs-success,#166534)', fontSize: 'var(--qqs-fs-sm,12px)', marginBottom: 10 } }, hint) : null,

        // ── 现有面板列表 ──
        h('div', { style: cardSt },
          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 } },
            h('b', { style: { fontSize: 'var(--qqs-fs-md,13px)' } }, '已有指令面板'),
            [['all', '全部 (' + panels.length + ')'], ['group', '👥 群聊 (' + panels.filter(function (x) { return x.scope === 'group' }).length + ')'], ['c2c', '👤 私聊 (' + panels.filter(function (x) { return x.scope === 'c2c' }).length + ')']].map(function (f) {
              var on = scopeFilter === f[0]
              return h('button', { key: f[0], style: on ? btnOk : btnSt, onClick: function () { setScopeFilter(f[0]) } }, f[1])
            })),
          visiblePanels.length === 0
            ? h('div', { style: { padding: '14px 8px', textAlign: 'center', color: '#888', fontSize: 'var(--qqs-fs-sm,12px)' } },
                loading ? '正在从 QQ 拉取指令面板…' : '暂无指令面板，点右上角「➕ 新建指令面板」开始配置。')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                visiblePanels.map(function (p) {
                  var active = draft && !draft.isNew && draft.panel_id === p.panel_id
                  var boundCount = p.target_type === 'specific'
                    ? (p.scope === 'group' ? (p.group_openids || []).length : (p.user_openids || []).length) : 0
                  return h('div', {
                    key: p.panel_id,
                    onClick: function () { openPanelForEdit(p) },
                    style: {
                      display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
                      padding: '8px 10px', borderRadius: 10, cursor: 'pointer',
                      border: '1px solid ' + (active ? '#2563eb' : 'var(--qqs-border,#e5e7eb)'),
                      background: active ? 'var(--qqs-primary-bg,#eff6ff)' : 'transparent',
                    },
                  },
                    h('span', { style: tagSt(p.scope === 'group' ? '#dbeafe' : '#fce7f3', p.scope === 'group' ? '#1d4ed8' : '#be185d') }, p.scope === 'group' ? '群聊' : '私聊'),
                    h('span', { style: tagSt(p.target_type === 'all' ? '#fef3c7' : '#dcfce7', p.target_type === 'all' ? '#92400e' : '#166534') }, p.target_type === 'all' ? '全局 all' : '指定 specific'),
                    h('b', { style: { fontSize: 'var(--qqs-fs-md,13px)' } }, (p.panel && p.panel.remark) || '(未命名面板)'),
                    h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: '#6b7280', fontFamily: 'monospace' } }, p.panel_id),
                    h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: '#4b5563' } },
                      ((p.panel && p.panel.items && p.panel.items.length) || 0) + '/20 项'
                      + (p.target_type === 'specific'
                        ? (p._targetsOk === false ? ' · ⚠️ 绑定名单未知' : ' · 已绑 ' + boundCount + (p.scope === 'group' ? ' 群' : ' 人'))
                        : '')),
                    h('span', { style: { flex: 1 } }),
                    delConfirm === p.panel_id
                      ? h('span', { onClick: function (e) { e.stopPropagation() }, style: { display: 'inline-flex', gap: 4 } },
                          h('button', { style: btnNo, disabled: saving, onClick: function () { deletePanelById(p.panel_id) } }, '确认删除'),
                          h('button', { style: btnSt, onClick: function () { setDelConfirm('') } }, '取消'))
                      : h('button', { style: btnNo, onClick: function (e) { e.stopPropagation(); setDelConfirm(p.panel_id) } }, '🗑 删除'))
                }))),

        // ── 面板精细编辑器 ──
        draft ? h('div', { style: cardSt },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 10 } },
            h('b', { style: { fontSize: 'var(--qqs-fs-md,14px)' } }, draft.isNew ? '✨ 新建指令面板' : '✏️ 编辑指令面板：' + draft.panel_id),
            h('div', { style: { display: 'flex', gap: 6 } },
              h('button', { style: btnOk, disabled: saving, onClick: saveDraftPanel }, saving ? '保存中…' : '💾 保存到 QQ'),
              h('button', { style: btnSt, onClick: function () { setDraft(null) } }, '关闭编辑'))),
          // 基础属性行（创建提交在途同样锁定场景与作用范围，防止回包前切场景导致 panel_id 与 scope 错配）
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 } },
            h('label', { style: { fontSize: 'var(--qqs-fs-sm,12px)' } }, '场景：',
              h('select', { className: 'qqs-inp', disabled: !draft.isNew || saving, value: draft.scope, onChange: function (e) { updDraft({ scope: e.target.value }) }, style: { marginLeft: 4 } },
                h('option', { value: 'group' }, '👥 群聊 (group)'),
                h('option', { value: 'c2c' }, '👤 私聊 (c2c)'))),
            h('label', { style: { fontSize: 'var(--qqs-fs-sm,12px)' } }, '作用范围：',
              h('select', { className: 'qqs-inp', disabled: !draft.isNew || saving, value: draft.target_type, onChange: function (e) { updDraft({ target_type: e.target.value }) }, style: { marginLeft: 4 } },
                h('option', { value: 'specific' }, '指定群/用户 (specific)'),
                h('option', { value: 'all' }, '全场景生效 (all)'))),
            h('label', { style: { fontSize: 'var(--qqs-fs-sm,12px)', flex: 1, minWidth: 200 } }, '面板备注：',
              h('input', { className: 'qqs-inp', value: draft.remark, maxLength: 255, placeholder: '给开发/自己看，如：群友常用指令、老板运维面板', onChange: function (e) { updDraft({ remark: e.target.value }) }, style: { marginLeft: 4, width: '75%' } }))),

          // 自动探测的斜杠命令挑选器
          h('div', { style: { background: 'var(--qqs-card-hi,#f8fafc)', border: '1px solid var(--qqs-border,#e2e8f0)', borderRadius: 10, padding: 10, marginBottom: 12 } },
            h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginBottom: 6 } },
              h('b', { style: { fontSize: 'var(--qqs-fs-sm,12px)' } }, '🔍 自动探测到的斜杠命令（' + commands.length + ' 个' + (cmdsLive ? ' · 实时在线' : ' · 离线扫描') + '）'),
              [['all', '全部'], ['builtin', '内置'], ['extension', '扩展']].map(function (t) {
                return h('button', { key: t[0], style: cmdSrc === t[0] ? btnOk : btnSt, onClick: function () { setCmdSrc(t[0]) } }, t[1])
              }),
              h('input', { className: 'qqs-inp', value: cmdQuery, placeholder: '搜命令名或描述…', onChange: function (e) { setCmdQuery(e.target.value) }, style: { flex: 1, minWidth: 140, padding: '3px 8px', fontSize: 'var(--qqs-fs-sm,12px)' } })),
            h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, maxHeight: 160, overflowY: 'auto' } },
              filteredCmds.length === 0
                ? h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: '#888' } }, '没有匹配的命令')
                : filteredCmds.map(function (c) {
                    return h('button', {
                      key: c.source + ':' + c.name,
                      title: (c.description || '') + (c.aliases && c.aliases.length ? '\n别名: ' + c.aliases.map(function (x) { return '/' + x }).join(', ') : ''),
                      onClick: function () { addDetectedCmd(c) },
                      style: {
                        display: 'inline-flex', alignItems: 'center', gap: 4, padding: '4px 8px', borderRadius: 8,
                        border: '1px solid var(--qqs-border,#cbd5e1)', background: 'var(--qqs-card,#fff)', cursor: 'pointer', fontSize: 'var(--qqs-fs-xs,11px)',
                      },
                    },
                      h('span', { style: { fontWeight: 700, color: '#1d4ed8' } }, '+ /' + c.name),
                      h('span', { style: tagSt(c.source === 'extension' ? '#f3e8ff' : '#e0f2fe', c.source === 'extension' ? '#6b21a8' : '#0369a1') }, c.source === 'extension' ? '扩展' : '内置'),
                      c.ownerOnly ? h('span', { style: tagSt('#fef3c7', '#92400e') }, '管') : null)
                  }))),

          // 面板元素列表（≤20）
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 } },
            h('b', { style: { fontSize: 'var(--qqs-fs-sm,13px)' } }, '面板元素（' + draft.items.length + ' / 20）'),
            h('div', { style: { display: 'flex', gap: 6 } },
              h('button', { style: btnSt, disabled: draft.items.length >= 20, onClick: function () { addBlankItem('command') } }, '➕ 添加指令'),
              h('button', { style: btnSt, disabled: draft.items.length >= 20, onClick: function () { addBlankItem('link') } }, '🔗 添加链接'))),
          draft.items.length === 0
            ? h('div', { style: { padding: 12, textAlign: 'center', color: '#888', fontSize: 'var(--qqs-fs-sm,12px)', border: '1px dashed #cbd5e1', borderRadius: 8 } }, '还没有元素：点上方探测到的命令一键加入，或手动添加')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                draft.items.map(function (it, idx) {
                  var nw = wlen(it.name), dw = wlen(it.desc)
                  return h('div', { key: idx, style: { border: '1px solid #e2e8f0', borderRadius: 8, padding: 8, display: 'flex', flexDirection: 'column', gap: 6 } },
                    h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
                      h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: '#64748b', minWidth: 22 } }, '#' + (idx + 1)),
                      h('select', { className: 'qqs-inp', value: it.type, onChange: function (e) { updItem(idx, { type: e.target.value }) }, style: { width: 86 } },
                        h('option', { value: 'command' }, '指令'),
                        h('option', { value: 'link' }, '链接')),
                      h('input', { className: 'qqs-inp', value: it.name, placeholder: it.type === 'command' ? '/命令名(点击填入输入框)' : '链接标题', onChange: function (e) { updItem(idx, { name: e.target.value }) }, style: { width: 150, borderColor: nw > 14 ? '#dc2626' : undefined } }),
                      h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: nw > 14 ? '#dc2626' : '#64748b' } }, nw + '/14'),
                      h('input', { className: 'qqs-inp', value: it.desc, placeholder: '简短描述(≤30字符/15汉字)', onChange: function (e) { updItem(idx, { desc: e.target.value }) }, style: { flex: 1, minWidth: 160, borderColor: dw > 30 ? '#dc2626' : undefined } }),
                      h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: dw > 30 ? '#dc2626' : '#64748b' } }, dw + '/30'),
                      h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 'var(--qqs-fs-xs,12px)', cursor: 'pointer', whiteSpace: 'nowrap' } },
                        h('input', { type: 'checkbox', checked: !!it.only_admin, onChange: function (e) { updItem(idx, { only_admin: e.target.checked }) } }),
                        '仅管理员'),
                      h('button', { style: btnSt, disabled: idx === 0, onClick: function () { moveItem(idx, -1) } }, '↑'),
                      h('button', { style: btnSt, disabled: idx === draft.items.length - 1, onClick: function () { moveItem(idx, 1) } }, '↓'),
                      h('button', { style: btnNo, onClick: function () { removeItem(idx) } }, '✕')),
                    it.type === 'link'
                      ? h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', paddingLeft: 26 } },
                          h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: '#64748b' } }, '链接 URL:'),
                          h('input', { className: 'qqs-inp', value: it.link, placeholder: 'https://example.com（必须 https:// 开头）', onChange: function (e) { updItem(idx, { link: e.target.value }) }, style: { flex: 1 } }))
                      : null)
                })),

          // specific 关联对象区
          draft.target_type === 'specific'
            ? h('div', { style: { marginTop: 12, paddingTop: 10, borderTop: '1px dashed #cbd5e1' } },
                h('div', { style: { fontSize: 'var(--qqs-fs-sm,12px)', fontWeight: 700, marginBottom: 6 } },
                  '🎯 生效目标（' + (draft.scope === 'group' ? '指定群' : '指定私聊用户') + '，'
                  + (draft.targetsOk === false ? '⚠️ 绑定详情拉取失败' : '已关联 ' + (draft.scope === 'group' ? draft.group_openids.length : draft.user_openids.length) + ' 个') + '）'),
                draft.targetsOk === false
                  ? h('div', { style: { padding: '6px 8px', borderRadius: 6, background: 'var(--qqs-danger-bg,#fef2f2)', color: 'var(--qqs-danger,#b91c1c)', fontSize: 'var(--qqs-fs-xs,11px)', marginBottom: 6 } },
                      '⚠️ 绑定名单暂不可用（' + (draft.targetsErr || '查询失败') + '），请先点右上角「🔄 刷新」确认后再修改绑定。')
                  : null,
                h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 } },
                  draft.targetsOk === false
                    ? null
                    : ((draft.scope === 'group' ? draft.group_openids : draft.user_openids).length === 0
                      ? h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: '#888' } }, '暂未绑定任何对象（可在下方添加，或在悬浮球「单会话设置 → 🎛 指令面板」一键绑定）')
                      : (draft.scope === 'group' ? draft.group_openids : draft.user_openids).map(function (tid) {
                          return h('span', { key: tid, style: { display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 8px', borderRadius: 999, background: 'var(--qqs-card-hi,#f1f5f9)', fontSize: 'var(--qqs-fs-xs,11px)' } },
                            nameOfPeer(draft.scope, tid) + ' (' + tid.slice(-6) + ')',
                            h('button', { disabled: targetBusy || (draft.isNew && saving), onClick: function () { mutateTarget('del', tid) }, style: { border: 'none', background: 'transparent', color: '#dc2626', cursor: 'pointer', padding: 0, fontWeight: 700 } }, '×'))
                        }))),
                h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
                  h('select', { className: 'qqs-inp', disabled: draft.targetsOk === false || (draft.isNew && saving), value: targetPick, onChange: function (e) { setTargetPick(e.target.value) }, style: { minWidth: 200 } },
                    h('option', { value: '' }, '从已知列表选择' + (draft.scope === 'group' ? '群' : '私聊') + '…'),
                    (draft.scope === 'group' ? knownGroups : knownC2cs).map(function (it) {
                      var pid = draft.scope === 'group' ? (it.id || it.gid) : (it.peerId || it.id)
                      return h('option', { key: pid, value: pid }, (it.name || pid) + ' (' + String(pid).slice(-6) + ')')
                    })),
                  h('input', { className: 'qqs-inp', disabled: draft.targetsOk === false || (draft.isNew && saving), value: targetPick, placeholder: '或直接粘贴 openid', onChange: function (e) { setTargetPick(e.target.value) }, style: { width: 220 } }),
                  h('button', { style: btnOk, disabled: targetBusy || (draft.isNew && saving) || draft.targetsOk === false || !targetPick.trim(), onClick: function () { mutateTarget('add', targetPick) } }, draft.isNew ? '➕ 加入待绑定列表' : '➕ 立即绑定到 QQ')))
            : null) : null,

        // ── 可折叠：私聊全局自定义菜单（/v2/menu）──
        h('div', { style: cardSt },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer' }, onClick: function () { setMenuOpen(!menuOpen) } },
            h('div', null,
              h('b', { style: { fontSize: 'var(--qqs-fs-md,13px)' } }, (menuOpen ? '▾ ' : '▸ ') + '💬 私聊底部自定义菜单（/v2/menu · 仅私聊全局生效）'),
              h('span', { style: { marginLeft: 8, fontSize: 'var(--qqs-fs-xs,11px)', color: menuLoaded ? '#6b7280' : '#b91c1c' } },
                menuLoaded ? ((menuDraft.items || []).length + ' / 10 项 · v' + (menuDraft.version || 0)) : '⚠️ 未成功拉取（已锁定保存）'))),
          menuOpen ? h('div', { style: { marginTop: 10 } },
            h('div', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: '#666', marginBottom: 8 } },
              '展示在私聊输入框底部，对所有私聊用户全局生效（最多 10 项，每项名称 ≤ 10 字符 / 5 汉字；频率限制 5 QPM；保存会完整覆盖线上菜单）。'),
            menuLoadErr ? h('div', { style: { padding: '6px 8px', borderRadius: 6, background: 'var(--qqs-danger-bg,#fef2f2)', color: 'var(--qqs-danger,#b91c1c)', fontSize: 'var(--qqs-fs-xs,12px)', marginBottom: 8 } }, '❌ 线上菜单读取失败：' + menuLoadErr + '（已禁用保存以防覆盖，请点上方「🔄 刷新」重试）') : null,
            menuHint ? h('div', { style: { padding: '5px 8px', borderRadius: 6, background: 'var(--qqs-card-hi,#f8fafc)', fontSize: 'var(--qqs-fs-xs,12px)', marginBottom: 8 } }, menuHint) : null,
            (menuDraft.items || []).map(function (mi, idx) {
              var mt = mi.type || 'send_message'
              var updMenuItem = function (patch) {
                var next = menuDraft.items.slice()
                next[idx] = Object.assign({}, mi, patch)
                setMenuDraft(Object.assign({}, menuDraft, { items: next }))
              }
              return h('div', { key: idx, style: { display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 6, padding: 8, border: '1px solid #e2e8f0', borderRadius: 8 } },
                h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
                  h('select', { className: 'qqs-inp', value: mt, onChange: function (e) {
                    var nv = e.target.value
                    var patch = { type: nv }
                    if (nv === 'menu' && (!Array.isArray(mi.sub_menu_items) || !mi.sub_menu_items.length)) {
                      patch.sub_menu_items = [{ name: '子项1', type: 'send_message', send_message: '/help' }]
                    }
                    updMenuItem(patch)
                  } },
                    h('option', { value: 'send_message' }, '发送消息'),
                    h('option', { value: 'link' }, '跳转链接'),
                    h('option', { value: 'switch' }, '开关'),
                    h('option', { value: 'menu' }, '折叠子菜单')),
                  h('input', { className: 'qqs-inp', value: mi.name || '', placeholder: '按钮名(≤10字符)', style: { width: 120 }, onChange: function (e) { updMenuItem({ name: e.target.value }) } }),
                  mt === 'send_message'
                    ? h('input', { className: 'qqs-inp', value: mi.send_message || '', placeholder: '填入输入框的内容，如 /help', style: { flex: 1, minWidth: 160 }, onChange: function (e) { updMenuItem({ send_message: e.target.value }) } })
                    : mt === 'link'
                      ? h('input', { className: 'qqs-inp', value: mi.link || '', placeholder: 'https://...', style: { flex: 1, minWidth: 160 }, onChange: function (e) { updMenuItem({ link: e.target.value }) } })
                      : mt === 'switch'
                        ? h('span', { style: { display: 'inline-flex', gap: 6, flex: 1, alignItems: 'center' } },
                            h('input', { className: 'qqs-inp', value: (mi.switch && mi.switch.switch_id) || '', placeholder: 'switch_id（如 search）', style: { width: 150 }, onChange: function (e) { updMenuItem({ switch: Object.assign({}, mi.switch || {}, { switch_id: e.target.value }) }) } }),
                            h('label', { style: { fontSize: 'var(--qqs-fs-xs,12px)' } },
                              h('input', { type: 'checkbox', checked: !!(mi.switch && mi.switch.default), onChange: function (e) { updMenuItem({ switch: Object.assign({}, mi.switch || {}, { default: e.target.checked }) }) } }), ' 默认开'))
                        : h('span', { style: { flex: 1, fontSize: 'var(--qqs-fs-xs,11px)', color: '#64748b' } }, '二级子菜单（' + ((mi.sub_menu_items || []).length) + ' / 5 项）'),
                  h('button', { style: btnNo, onClick: function () {
                    var next = menuDraft.items.slice(); next.splice(idx, 1); setMenuDraft(Object.assign({}, menuDraft, { items: next }))
                  } }, '✕')),
                mt === 'menu'
                  ? h('div', { style: { paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 4 } },
                      (mi.sub_menu_items || []).map(function (sb, si) {
                        var updSub = function (patch) {
                          var subs = (mi.sub_menu_items || []).slice()
                          subs[si] = Object.assign({}, sb, patch)
                          updMenuItem({ sub_menu_items: subs })
                        }
                        return h('div', { key: si, style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
                          h('select', { className: 'qqs-inp', value: sb.type === 'link' ? 'link' : 'send_message', onChange: function (e) { updSub({ type: e.target.value }) } },
                            h('option', { value: 'send_message' }, '发消息'),
                            h('option', { value: 'link' }, '跳链接')),
                          h('input', { className: 'qqs-inp', value: sb.name || '', placeholder: '子项名(≤14字符)', style: { width: 120 }, onChange: function (e) { updSub({ name: e.target.value }) } }),
                          sb.type === 'link'
                            ? h('input', { className: 'qqs-inp', value: sb.link || '', placeholder: 'https://...', style: { flex: 1, minWidth: 140 }, onChange: function (e) { updSub({ link: e.target.value }) } })
                            : h('input', { className: 'qqs-inp', value: sb.send_message || '', placeholder: '填入输入框的内容', style: { flex: 1, minWidth: 140 }, onChange: function (e) { updSub({ send_message: e.target.value }) } }),
                          h('button', { style: btnNo, onClick: function () {
                            var subs = (mi.sub_menu_items || []).slice(); subs.splice(si, 1); updMenuItem({ sub_menu_items: subs })
                          } }, '✕'))
                      }),
                      h('div', null,
                        h('button', { style: btnSt, disabled: (mi.sub_menu_items || []).length >= 5, onClick: function () {
                          var subs = (mi.sub_menu_items || []).concat([{ name: '子项', type: 'send_message', send_message: '/help' }])
                          updMenuItem({ sub_menu_items: subs })
                        } }, '➕ 加子项'))) : null)
            }),
            h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
              h('button', { style: btnSt, disabled: !menuLoaded || (menuDraft.items || []).length >= 10, onClick: function () {
                setMenuDraft(Object.assign({}, menuDraft, { items: (menuDraft.items || []).concat([{ name: '帮助', type: 'send_message', send_message: '/help' }]) }))
              } }, '➕ 添加菜单项'),
              h('button', { style: btnOk, disabled: !menuLoaded || menuSaving, onClick: saveMenuToQq }, menuSaving ? '保存中…' : '💾 保存私聊菜单到 QQ'))) : null))
    }

    // ── 单入口壳: 设置 / 表情包图库 / 定时任务 三个胶囊 tab 页内切换 ──
    var TAB_KEY = 'qqs-home-tab'
    var ACCT_KEY = 'qqs-acct'
    function QqbotHome(props) {
      var [tab, setTab] = useState(null)
      var [accts, setAccts] = useState(null)
      var [acctId, setAcctId] = useState('')
      var [badges, setBadges] = useState({})
      // 当前操作账号(缺省=第一个启用的实例, 兼容单账号)
      function currentAcct() {
        var list = accts || []
        if (acctId) { var p = null; list.forEach(function (a) { if (a.id === acctId) p = a }); if (p) return p }
        var first = null
        list.forEach(function (a) { if (!first && !a.disabled) first = a })
        return first || list[0] || null
      }
      function loadHomeAccts() {
        fetch('api/qqbot-settings/accounts').then(function (r) { return r.json() }).then(function (d) {
          if (d && Array.isArray(d.instances)) {
            setAccts(d.instances)
            var want = ''
            try { want = localStorage.getItem(ACCT_KEY) || '' } catch (e) {}
            var found = null
            d.instances.forEach(function (a) { if (a.id === want) found = a.id })
            setAcctId(found || '')
          }
        }).catch(function () {})
      }
      useEffect(function () {
        var saved = ''
        try { saved = localStorage.getItem(TAB_KEY) || '' } catch (e) {}
        setTab(saved === 'gallery' || saved === 'timers' || saved === 'accounts' || saved === 'visibility' || saved === 'panels' || saved === 'extpanel' ? saved : 'settings')
        loadHomeAccts()
      }, [])
      // 角标按当前账号（等账号列表就绪后再拉，避免挂载首帧与 loadHomeAccts 完成后各发一遍）
      useEffect(function () {
        if (!accts) return
        var ac = currentAcct()
        var alive = true
        var ddq = ac && ac.dataDir ? '&dataDir=' + encodeURIComponent(ac.dataDir) : ''
        var sdq = ac && ac.schedDir ? '?schedDir=' + encodeURIComponent(ac.schedDir) : ''
        Promise.all([
          fetch('api/qqbot-settings/stickers?untagged=1&layer=candidate' + ddq).then(function (r) { return r.json() }).catch(function () { return {} }),
          fetch(API_TIMERS + sdq).then(function (r) { return r.json() }).catch(function () { return {} }),
        ]).then(function (rs) {
          if (!alive) return
          var unt = rs[0] && typeof rs[0].total === 'number' ? rs[0].total : 0
          var on = 0
          var list = (rs[1] && rs[1].jobs) || []
          list.forEach(function (j) { if (j.enabled) on += 1 })
          setBadges({ untagged: unt, timers: on })
        })
        return function () { alive = false }
      }, [accts, acctId])
      // ── 扩展 UI 页签（2026-10-26）：slot=settings 的扩展挂到顶部 tab 右边 ──
      //   数据来自 /api/qqbot-settings/ext-ui/list（profile 级目录，全 profile 一份）。
      var [extTabs, setExtTabs] = useState([])
      useEffect(function () {
        var alive = true
        fetch('api/qqbot-settings/ext-ui/list')
          .then(function (r) { return r.json() })
          .then(function (j) {
            if (!alive || !j || !j.ok) return
            var list = (j.items || []).filter(function (x) { return x.slot === 'settings' })
            setExtTabs(list)
          })
          .catch(function () { /* 扩展列表拉不到不影响设置页 */ })
        return function () { alive = false }
      }, [])
      if (!tab) return h('div', null, '…')
      function choose(t) { setTab(t); try { localStorage.setItem(TAB_KEY, t) } catch (e) {} }
      function chooseAcct(id) { setAcctId(id); try { localStorage.setItem(ACCT_KEY, id) } catch (e) {} }
      function badge(n) {
        return n > 0 ? h('span', { style: { background: '#ff6b6b', color: '#fff', borderRadius: 9, padding: '0 6px', fontSize: 'var(--qqs-fs-xs,11px)', lineHeight: '16px', display: 'inline-block', fontWeight: 700, flexShrink: 0 } }, n) : null
      }
      var ac = currentAcct()
      var platLabel = function (p) { return formatOfficialPlatLabel(p, false) }
      var isOfficialAc = !!(ac && ac.transport === 'official-im')
      var effectiveTab = (isOfficialAc && tab === 'panels') ? 'settings' : tab
      // 传给按账号视图的上下文: 设置按 ns, 图库按 dataDir, 定时按 schedDir
      // ★ 2026-10-27：补上 cwd / dataRoot —— 扩展卡片要能对"当前选中的账号"
      //   读写它自己那份配置（getConfig('data')），光有 dataDir（图库目录）不够。
      var acctx = ac ? {
        id: ac.id, ns: ac.ns, dataDir: ac.dataDir, schedDir: ac.schedDir,
        cwd: ac.cwd || '', dataRoot: ac.dataRoot || '', appId: ac.appId || '',
        transport: ac.transport || 'qq', platform: ac.platform || 'qq',
        officialSatoriId: ac.officialSatoriId || '', officialLabel: ac.officialLabel || '',
      } : null
      // key=账号: 切号即强制子页整页重挂(清掉旧账号 state, 全部重新拉取)
      var subKey = ac ? ac.id : 'main'
      var sub = effectiveTab === 'visibility' ? h(VisibilityPage, { key: subKey, acct: acctx })
        : effectiveTab === 'panels' ? h(PanelsPage, { key: subKey, acct: acctx })
        : effectiveTab === 'extpanel' ? h('div', { className: 'qqs-extpanel-host' }, h(ExtPanel, { key: 'extpanel' }))
        : effectiveTab === 'gallery' ? h(GalleryPage, { key: subKey, close: props && props.close, acct: acctx })
        : effectiveTab === 'timers' ? h(TimersPage, { key: subKey, close: props && props.close, acct: acctx })
        : effectiveTab === 'accounts' ? h(AccountsPage, { close: props && props.close, onAcctsChanged: loadHomeAccts })
        : String(effectiveTab).indexOf('ext:') === 0
          ? h(ExtCardPage, {
              key: String(effectiveTab).slice(4) + '|' + subKey,   // 切账号即重挂（同其他子页）
              extId: String(effectiveTab).slice(4),
              acct: acctx,                                // ★ 卡片据此可对当前账号读写
              title: (function () {
                var hit = null
                extTabs.forEach(function (x) { if (x.extId === String(effectiveTab).slice(4)) hit = x })
                return hit ? hit.title : String(effectiveTab).slice(4)
              })(),
            })
        : h(SettingsPage, { key: subKey, close: props && props.close, acct: acctx })
      var acctLine = (accts && accts.length > 1) || (accts && accts.length === 1)
      var acctOptText = function (a) {
        if (a.transport === 'official-im') {
          var pn = platLabel(a.platform)
          var nm = a.officialLabel && a.officialLabel !== a.officialSatoriId ? a.officialLabel + ' · ' : ''
          return '[' + pn + '] ' + nm + a.id + (a.disabled ? '（停用）' : '')
        }
        return a.id + (a.appId ? ' · ' + a.appId : '') + (a.disabled ? '（停用）' : '')
      }
      return h('div', { className: 'qqs-root', style: { width: '100%' } },
        // ── 一级: 账号选择条(身份带) ──
        QQS_V2 ? h('div', { className: 'qqs-acct', title: '设置 / 图库 / 定时 都跟随这里选的机器人' },
          h('span', { className: 'qqs-acct-ava' }, isOfficialAc ? '🔗' : '🤖'),
          h('div', { className: 'qqs-acct-main' },
            accts && accts.length > 0
              ? h('select', { className: 'qqs-inp qqs-acct-sel', 'aria-label': '当前机器人', value: ac ? ac.id : '', onChange: function (e) { chooseAcct(e.target.value) } },
                accts.map(function (a) {
                  return h('option', { key: a.id, value: a.id }, acctOptText(a))
                }))
              : h('span', { className: 'qqs-acct-empty' }, '还没有机器人账号 · 去「账号」添加'),
            ac && (ac.dataRoot || ac.cwd || ac.dataDir) ? h('div', {
              className: 'qqs-acct-sub',
              title: (ac.cwd ? '工作区: ' + ac.cwd + '\n' : '') + (ac.dataRoot ? '数据根: ' + ac.dataRoot + '\n' : '') + (ac.dataDir ? '表情包库: ' + ac.dataDir : ''),
            },
              (isOfficialAc ? '🔗 ' + (ac.officialSatoriId || ac.appId) + ' · ' : '')
              + '📁 ' + String(ac.dataRoot || ac.cwd || ac.dataDir)) : null),
          isOfficialAc ? h('span', { className: 'qqs-pill', style: { background: '#e7f5ff', color: '#1971c2', border: '1px solid #a5d8ff', marginRight: 4 } }, '官方 ' + platLabel(ac.platform)) : null,
          ac ? h('span', { className: 'qqs-pill ' + (ac.disabled ? 'warn' : 'ok') }, ac.disabled ? '已停用' : '启用中') : null) :
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', margin: '2px 0 10px', padding: '6px 10px', border: '1px solid #b197fc55', borderRadius: 12, background: 'linear-gradient(90deg,#b197fc22,#b197fc0a)', color: 'var(--qqs-text,#1f2329)' } },
          h('span', { style: { fontSize: 'var(--qqs-fs-md,13px)', fontWeight: 800, color: 'var(--qqs-text,#171a21)', whiteSpace: 'nowrap' } }, isOfficialAc ? '🔗 官方 IM:' : '🤖 正在查看:'),
          accts && accts.length > 0
            ? h('select', { className: 'qqs-inp', style: { padding: '4px 8px', fontWeight: 700 }, value: ac ? ac.id : '', onChange: function (e) { chooseAcct(e.target.value) } },
              accts.map(function (a) {
                return h('option', { key: a.id, value: a.id }, acctOptText(a))
              }))
            : h('span', { style: { fontSize: 'var(--qqs-fs-md,13px)', color: 'var(--qqs-text2,#888)' } }, '无账号… 去「账号与预设」添加'),
          ac ? h('span', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: '#6d28d9', whiteSpace: 'nowrap' } }, ac.dataDir ? '数据目录: ' + ac.dataDir : '') : null,
          h('span', { style: { flex: 1 } }),
          h('span', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: '#8a97ad' } }, '设置/图库/定时 都跟随上面选的机器人')),
        // ★ 2026-10-26 修「页签条不能横滑」：原来把 `position:sticky` 和 `overflow-x:auto`
        //   放在**同一个元素**上 —— sticky 会创建新的格式化上下文，导致滚动容器的
        //   scrollWidth 计算异常（看着溢出、实际判定为没溢出），于是滚不动。
        //   拆成两层：外层只管 sticky + 裁剪，内层只管横向滚动。
        //   ⚠️ 外层必须**自己受宽度约束**（width/maxWidth/minWidth:0）——
        //   否则它会被内容撑开，内层 width:100% 也跟着等于内容宽，永远不产生溢出。
        h('div', { style: { position: 'sticky', top: 0, zIndex: 30, background: 'transparent', overflow: 'hidden', marginBottom: 12, width: '100%', maxWidth: '100%', minWidth: 0, boxSizing: 'border-box' } },
          h('div', { id: 'qqs-top-tabs', className: V2('qqs-top-tabs qqs-htabs', 'qqs-top-tabs'), role: V2('tablist', undefined),
            // ★ 2026-10-26：id 查不到（设置页可能在 Shadow DOM 里，document.getElementById 拿不到），
            //   改用 React ref 直接抓元素，并把「鼠标按住拖拽」绑上 —— 桌面端之前只能靠滚轮。
            ref: function (el) {
              if (!el) return
              try { window.__qqsTopTabs = el } catch (e) {}
              if (el.__qqsDragBound) return
              el.__qqsDragBound = true
              var down = false, startX = 0, startLeft = 0, moved = false
              el.addEventListener('mousedown', function (e) {
                if (e.button !== 0) return
                // 点在按钮上时不要立刻开始拖（否则点选页签会失效）
                down = true; moved = false
                startX = e.pageX; startLeft = el.scrollLeft
              })
              el.addEventListener('mousemove', function (e) {
                if (!down) return
                var dx = e.pageX - startX
                if (Math.abs(dx) > 4) {
                  moved = true
                  el.style.cursor = 'grabbing'
                  el.scrollLeft = startLeft - dx
                  e.preventDefault()
                }
              })
              var endDrag = function () {
                if (!down) return
                down = false
                el.style.cursor = ''
              }
              el.addEventListener('mouseup', endDrag)
              el.addEventListener('mouseleave', endDrag)
              // 拖过之后拦截一次 click，避免"想滑动却误切页签"
              el.addEventListener('click', function (e) {
                if (moved) { moved = false; e.stopPropagation(); e.preventDefault() }
              }, true)
            },
            style: QQS_V2 ? { width: '100%', boxSizing: 'border-box', userSelect: 'none' } : { display: 'flex', gap: 10, flexWrap: 'nowrap', alignItems: 'stretch', padding: '10px 4px 12px', overflowX: 'auto', overflowY: 'hidden', WebkitOverflowScrolling: 'touch', scrollbarWidth: 'none', width: '100%', boxSizing: 'border-box', cursor: 'grab', userSelect: 'none' } },
          // 内置四页 + 扩展页签（2026-10-26）：扩展 tab 用青蓝色区分，放在最右边。
          // 容器从「四个 flex:1 平分」改成「按钮 flex:0 0 auto + 容器横向可滑」——
          // 否则扩展一多，按钮会被压成一条缝（这跟 .dk-tab 那套是同一个道理）。
          [['settings', '设置', '#ff5d5d'], ['gallery', '表情包图库', '#ffd97a'], ['timers', '定时任务', '#5b9dff'], ['accounts', '账号与预设', '#b197fc'], ['visibility', '工具与界面', '#7dd3fc'], ['panels', '指令面板', '#34d399'], ['extpanel', '扩展功能', '#38bdf8']]
            .filter(function (t) { return !(isOfficialAc && t[0] === 'panels') })
            .concat(extTabs.map(function (x) { return ['ext:' + x.extId, x.title, '#38bdf8'] }))
            .map(function (t) {
            var on = effectiveTab === t[0]
            var n = t[0] === 'gallery' ? badges.untagged : t[0] === 'timers' ? badges.timers : 0
            var col = t[2]
            if (QQS_V2) {
              // v2：分段式页签（图标在上、短名在下），去掉霓虹发光胶囊
              var HT = { settings: ['⚙️', '设置'], gallery: ['🖼️', '表情包'], timers: ['⏰', '定时'], accounts: ['👤', '账号'], visibility: ['🧰', '工具'], panels: ['🎛️', '指令面板'], extpanel: ['🧩', '扩展'] }[t[0]] || ['🔌', t[1]]
              return h('button', { key: t[0], role: 'tab', 'aria-selected': on, title: t[1], className: 'qqs-htab' + (on ? ' on' : ''), onClick: function () { choose(t[0]) } },
                h('span', { className: 'qqs-htab-ico' }, HT[0]),
                h('span', { className: 'qqs-htab-txt' }, HT[1]),
                n > 0 ? h('span', { className: 'qqs-htab-badge' }, n > 999 ? '999+' : n) : null)
            }
            return h('button', { key: t[0], onClick: function () { choose(t[0]) },
              style: {
                flex: '0 0 auto', minWidth: 104, cursor: 'pointer', font: 'inherit',
                color: 'var(--qqs-text,#171a21)', fontSize: 'var(--qqs-fs-lg,14px)', textAlign: 'center',
                whiteSpace: 'nowrap', padding: '9px 14px', borderRadius: 14,
                border: '1px solid ' + (on ? col : col + 'a6'),
                background: 'linear-gradient(165deg,' + col + (on ? '66' : '40') + ',' + col + (on ? '1f' : '14') + ')',
                boxShadow: on
                  ? '0 0 18px ' + col + 'cc, inset 0 0 16px ' + col + '66'
                  : '0 0 10px ' + col + '73, inset 0 0 12px ' + col + '47',
                fontWeight: on ? 800 : 600,
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7,
                transition: 'all .15s', outline: 'none',
              } },
              t[1], badge(n))
          }))),
        isOfficialAc && effectiveTab === 'settings' ? h('div', { style: { margin: '0 0 10px', padding: '8px 12px', borderRadius: 10, border: '1px solid #a5d8ff', background: 'rgba(25,113,194,.07)', fontSize: 'var(--qqs-fs-sm,12px)', color: 'var(--qqs-text,#1f2329)', lineHeight: 1.5 } },
          '🔗 ', h('b', null, '官方 IM 接管账号（' + platLabel(ac.platform) + ' · ' + (ac.officialSatoriId || ac.appId) + '）'),
          ' —— 经由 DSH 官方 IM 连接器收发，完整享有每群/每私聊会话、防抖聚合、群冷却、消息价值评分、图片聚合、表情包图库、定时任务与全套入站/出站扩展；QQ 专属项（指令面板 / 群组管理 / 禁言）已自动隐藏。') : null,
        sub)
    }

    // ── 账号与预设(第4 tab): 多机器人账号(appId/secret/预设/cwd) + agent 预设复制管理 ──
    var API_ACCOUNTS = 'api/qqbot-settings/accounts'
    var API_PRESETS = 'api/qqbot-settings/presets'
    var API_BIND = 'api/qqbot-settings/bind'
    var API_WORKSPACES = 'api/qqbot-settings/workspaces'
    // appSecret 掩码(借鉴 dsh-qqbot-panel): host 只回显掩码, 留空/掩码保存=保留原值
    var SECRET_MASK = '********'
    var PRESET_HINT = '想改人设：点预设卡片「打开文件夹」，编辑里面 agent.cordis.yml —— persona 插件 config.text 那段就是人设正文(改完保存并重启 dsh 生效)；preset.yml 的 name 是预设显示名。做新人格：选一个预设点「复制」，填「预设 id」(=文件夹名,字母/数字开头,可含 - _) 和「人设名」(中文随意)，保存后自动生成新预设文件夹。'
    function inputRow(label, node) {
      return h('label', { style: { display: 'block', margin: '5px 0', fontSize: 'var(--qqs-fs-md,13px)' } }, label, node)
    }
    function AccountsPage(props) {
      var [insts, setInsts] = useState(null)
      var [presets, setPresets] = useState([])
      var [root, setRoot] = useState('')
      var [workspaces, setWorkspaces] = useState([])
      var [msg, setMsg] = useState('')
      var [busy, setBusy] = useState('')
      var [bind, setBind] = useState(null) // {id,url,status,error,iframeUrl}
      var [copy, setCopy] = useState(null) // 复制弹层: {sourceId}
      var [copyId, setCopyId] = useState('')
      var [copyName, setCopyName] = useState('')
      var [collapsed, setCollapsed] = useState({})
      var [addMenu, setAddMenu] = useState(false)
      var [claimModal, setClaimModal] = useState(null) // {loading, hasImConnector, hasFile, bots, error, claimingId}
      var [tgEnv, setTgEnv] = useState(null) // {installed, hasStore, hasAdapter, installCommand}
      var [proxyTest, setProxyTest] = useState({}) // { [instId]: { busy, ok, latencyMs, proxyDisplay, target, error } }
      var [editP, setEditP] = useState(null)
      var [editTab, setEditTab] = useState('tools') // 'tools' | 'persona'
      var [editFiles, setEditFiles] = useState([])
      var [editFile, setEditFile] = useState('')
      var [editContent, setEditContent] = useState('')
      var [editMsg, setEditMsg] = useState('')
      var [editBusy, setEditBusy] = useState(false)
      var [inspectData, setInspectData] = useState(null)
      var [inspectLoading, setInspectLoading] = useState(false)
      var [inspectStale, setInspectStale] = useState(false)
      var [inspectFilter, setInspectFilter] = useState('all') // 'all' | 'failed' | 'disabled'
      var [inspectQuery, setInspectQuery] = useState('')
      var [toolPanel, setToolPanel] = useState('') // '' | 'sync' | 'add'
      var [syncSrc, setSyncSrc] = useState('')
      var [syncKeepCustom, setSyncKeepCustom] = useState(true)
      var [syncDiff, setSyncDiff] = useState(null)
      var [syncPreviewBusy, setSyncPreviewBusy] = useState(false)
      var [syncApplyBusy, setSyncApplyBusy] = useState(false)
      var [addSrc, setAddSrc] = useState('')
      var [addRows, setAddRows] = useState([])
      var [addLoading, setAddLoading] = useState(false)
      var [addPicked, setAddPicked] = useState({})
      var [delPresetModal, setDelPresetModal] = useState(null) // { preset, inUseBy, error, busy }
      var [reconnBusy, setReconnBusy] = useState({})
      var pollRef = React.useRef(null)
      var claimSeqRef = React.useRef(0)
      var claimPollTimerRef = React.useRef(null)
      function clearClaimPollTimer() {
        if (claimPollTimerRef.current) {
          clearTimeout(claimPollTimerRef.current)
          claimPollTimerRef.current = null
        }
      }
      var inspectSeqRef = React.useRef(0)
      var syncSeqRef = React.useRef(0)
      var addSrcSeqRef = React.useRef(0)
      var activeEditIdRef = React.useRef('')
      var activeEditTabRef = React.useRef('tools')
      var presetListTimersRef = React.useRef([])
      var inspectTimersRef = React.useRef([])
      function clearPresetListTimers() {
        var arr = presetListTimersRef.current
        if (!arr || !arr.length) return
        arr.forEach(function (t) { clearTimeout(t) })
        presetListTimersRef.current = []
      }
      function clearInspectTimers() {
        var arr = inspectTimersRef.current
        if (!arr || !arr.length) return
        arr.forEach(function (t) { clearTimeout(t) })
        inspectTimersRef.current = []
      }
      function clearPresetTimers() {
        clearPresetListTimers()
        clearInspectTimers()
      }
      function load(quiet) {
        Promise.all([
          fetch(API_ACCOUNTS).then(function (r) { return r.json() }).catch(function () { return {} }),
          fetch(API_PRESETS).then(function (r) { return r.json() }).catch(function () { return {} }),
          fetch(API_WORKSPACES).then(function (r) { return r.json() }).catch(function () { return {} }),
        ]).then(function (rs) {
          var a = rs[0] || {}
          if (Array.isArray(a.instances)) setInsts(a.instances)
          var p = rs[1] || {}
          if (Array.isArray(p.presets)) { setPresets(p.presets); if (p.root) setRoot(p.root) }
          var w = rs[2] || {}
          if (Array.isArray(w.workspaces)) setWorkspaces(w.workspaces)
          if (!quiet) setMsg('')
        })
      }
      useEffect(function () { load(true) }, [])
      // 自动填充: 账号没选 preset 时自动带上候选中的第一个(浏览器 select 默认显示 ≠ state 值,
      // 不真正写入 state 的话保存会丢 preset——主人实测: 不手动切换选择就保存不了)。
      // 与渲染处同规则算候选(host 没给 hasChannelTools 字段时视全部为候选, 不锁死)。
      // 候选数量不限: 有候选就把空缺账号填上第一个, 用户仍可手动改选。
      useEffect(function () {
        if (!Array.isArray(presets) || presets.length === 0) return
        if (!Array.isArray(insts) || insts.length === 0) return
        // QQ 工具由会话自动挂载(2026-09-06) → 预设不再需要带标, 全部可作候选
        var only = presets
        if (only.length === 0) return
        var changed = false
        var next = insts.map(function (x) {
          if (x.preset) return x
          changed = true
          return Object.assign({}, x, { preset: only[0].id })
        })
        if (changed) setInsts(next)
      }, [insts, presets])
      useEffect(function () { return function () { activeEditIdRef.current = ''; claimSeqRef.current += 1; clearClaimPollTimer(); inspectSeqRef.current += 1; syncSeqRef.current += 1; addSrcSeqRef.current += 1; clearPresetTimers(); if (pollRef.current) clearInterval(pollRef.current) } }, [])
      function upd(i, patch) { setInsts(function (list) { var n = list.slice(); n[i] = Object.assign({}, n[i], patch); return n }) }
      var proxyTestSeqRef = React.useRef(0)
      function updTgHost(i, patch) {
        var clearedId = (patch && (Object.prototype.hasOwnProperty.call(patch, 'proxy') || Object.prototype.hasOwnProperty.call(patch, 'mode')) && insts && insts[i]) ? insts[i].id : null
        setInsts(function (list) {
          var n = list.slice()
          var prev = n[i] || {}
          var nextTg = Object.assign({ enabled: true, mode: 'bot-api', botToken: '', apiId: '', apiHash: '', proxy: '', richMessages: 'auto', linkPreview: false }, prev.telegramHost || {}, patch)
          var nextItem = Object.assign({}, prev, { telegramHost: nextTg })
          if (patch && typeof patch.botToken === 'string') {
            var m = /^(\d{5,20}):[A-Za-z0-9_-]{20,}$/.exec(patch.botToken.trim())
            if (m) {
              nextItem.transport = 'official-im'
              nextItem.platform = 'telegram'
              nextItem.officialSatoriId = 'telegram:' + m[1]
              nextItem.appId = m[1]
            }
          }
          n[i] = nextItem
          return n
        })
        if (clearedId) {
          proxyTestSeqRef.current = proxyTestSeqRef.current + 1
          setProxyTest(function (prev) {
            if (!prev[clearedId]) return prev
            var n = Object.assign({}, prev)
            delete n[clearedId]
            return n
          })
        }
      }
      function refreshOnlineStatesOnly() {
        // 仅按账号 id 刷新在线圆点，绝不整表替换 insts 冲掉用户未保存草稿或新建账号
        fetch(API_ACCOUNTS).then(function (r) { return r.json() }).then(function (a) {
          if (!a || !Array.isArray(a.instances)) return
          var byId = {}
          a.instances.forEach(function (x) { if (x && x.id) byId[x.id] = !!x.online })
          setInsts(function (prev) {
            if (!Array.isArray(prev)) return prev
            return prev.map(function (x) {
              if (!x || !x.id || !Object.prototype.hasOwnProperty.call(byId, x.id)) return x
              if (!!x.online === byId[x.id]) return x
              return Object.assign({}, x, { online: byId[x.id] })
            })
          })
        }).catch(function () {})
      }
      function reconnectInst(inst) {
        if (!inst || !inst.id) return
        var nsKey = inst.ns || inst.id
        setReconnBusy(function (m) { var n = Object.assign({}, m); n[inst.id] = true; return n })
        setMsg('🔌 正在连接 ' + inst.id + ' …')
        fetch('api/qqbot-settings/accounts/reconnect', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ns: nsKey }),
        }).then(function (r) { return r.json() }).then(function (d) {
          setReconnBusy(function (m) { var n = Object.assign({}, m); delete n[inst.id]; return n })
          if (d && d.ok) {
            setMsg((d.pending ? '⏳ ' : '✅ ') + (d.message || (inst.id + ' 已触发重连')))
            setTimeout(refreshOnlineStatesOnly, 1200)
          } else {
            setMsg('⚠️ ' + ((d && (d.error || d.message)) || (inst.id + ' 连接失败')))
            setTimeout(refreshOnlineStatesOnly, 800)
          }
        }).catch(function (e) {
          setReconnBusy(function (m) { var n = Object.assign({}, m); delete n[inst.id]; return n })
          setMsg('❌ 重连请求失败: ' + (e.message || String(e)))
        })
      }
      function fetchTgEnv() {
        fetch('api/qqbot-settings/telegram/env').then(function (r) { return r.json() }).then(function (d) {
          if (d && d.ok) setTgEnv(d)
        }).catch(function () {})
      }
      function testTgProxy(inst) {
        if (!inst || !inst.id) return
        var id = inst.id
        var proxyVal = (inst.telegramHost && inst.telegramHost.proxy) ? String(inst.telegramHost.proxy).trim() : ''
        var modeVal = (inst.telegramHost && inst.telegramHost.mode === 'mtproto') ? 'mtproto' : 'bot-api'
        var reqId = (proxyTestSeqRef.current = proxyTestSeqRef.current + 1)
        setProxyTest(function (prev) { var n = Object.assign({}, prev); n[id] = { busy: true, reqId: reqId, proxy: proxyVal, mode: modeVal }; return n })
        fetch('api/qqbot-settings/telegram/test-proxy', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ proxy: proxyVal, mode: modeVal, ns: inst.ns || inst.id }),
        }).then(function (r) { return r.json() }).then(function (d) {
          setProxyTest(function (prev) {
            var cur = prev[id]
            if (!cur || cur.reqId !== reqId) return prev
            var n = Object.assign({}, prev)
            n[id] = Object.assign({ busy: false, reqId: reqId, proxy: proxyVal, mode: modeVal }, d || { ok: false, error: '无响应' })
            return n
          })
        }).catch(function (e) {
          setProxyTest(function (prev) {
            var cur = prev[id]
            if (!cur || cur.reqId !== reqId) return prev
            var n = Object.assign({}, prev)
            n[id] = { busy: false, reqId: reqId, proxy: proxyVal, mode: modeVal, ok: false, error: e.message || String(e) }
            return n
          })
        })
      }
      function addTelegramBot() {
        fetchTgEnv()
        var base = 'im-qqbot-tg'
        var used = new Set((insts || []).map(function (x) { return x.id }))
        var n = 1
        while (used.has(base + '-' + n)) n += 1
        var newId = base + '-' + n
        setInsts(function (list) {
          return (list || []).concat([{
            id: newId,
            ns: newId,
            transport: 'official-im',
            platform: 'telegram',
            officialSatoriId: '',
            officialLabel: 'Telegram 机器人',
            telegramHost: { enabled: true, mode: 'bot-api', botToken: '', apiId: '', apiHash: '', proxy: '', richMessages: 'auto', linkPreview: false },
            appId: '',
            appSecret: '',
            preset: (presets && presets[0]) ? presets[0].id : '',
            cwd: '',
            disabled: false,
            _new: true,
          }])
        })
        setCollapsed(function (m) { var c = Object.assign({}, m); c[newId] = false; return c })
      }
      function toggleCollapse(id) { setCollapsed(function (m) { var n = Object.assign({}, m); n[id] = !n[id]; return n }) }
      function addBlank() {
        var base = 'im-qqbot'
        var used = new Set((insts || []).map(function (x) { return x.id }))
        var n = 2
        while (used.has(base + '-' + n)) n += 1
        setInsts(function (list) { return (list || []).concat([{ id: base + '-' + n, appId: '', appSecret: '', preset: '', cwd: '', disabled: false, _new: true }]) })
      }
      function addBound(cred) {
        var base = 'im-qqbot'
        var used = new Set((insts || []).map(function (x) { return x.id }))
        var n = 2
        while (used.has(base + '-' + n)) n += 1
        var next = (insts || []).concat([{ id: base + '-' + n, appId: cred.appId, appSecret: cred.appSecret, preset: '', cwd: '', disabled: false, _bound: true }])
        setInsts(next)
        return next
      }
      // 2026-10-22（主人定）：扫码拿到凭据后自动保存，用户不用再手动点「保存」
      // ⚠️ 2026-12-08（Batch 2.2）：**必须定义在 AccountsPage 里** —— 调用方（扫码 poll 回调）
      //   就在本组件内。以前它长在 `WakeEditor` 里，跨作用域 ⇒ 扫码成功 100% `ReferenceError`。
      function autoSaveAfterBind(list) {
        setMsg('💾 自动保存中…')
        setTimeout(function () {
          try {
            setBusy('')
            save(list, true)
          } catch (e) {
            setMsg('扫码成功但自动保存失败: ' + (e && e.message ? e.message : e) + ' —— 请手动点保存')
          }
        }, 150)
      }
      function save(listOverride, force) {
        if (busy && force !== true) return
        setBusy('save'); setMsg('保存中…')
        // ⚠️ 2026-10-22 修(卡在「保存中」的根因)：保存按钮写的是 onClick: save，React 会把
        //   MouseEvent 当第一个参数传进来；如果直接当列表用，.filter 会抛 TypeError，
        //   busy 永远停在 save ⇒ 界面一直转圈。只接受数组，其余一律回落到当前 insts。
        if (!Array.isArray(listOverride)) listOverride = null
        var list = (listOverride || insts || []).filter(function (x) { return x.id && (x.transport === 'official-im' || x.officialSatoriId || x.appId || x.appSecret || x.hasSecret || !x._new || x._bound) })
        // 空账号(全空且没绑定)不保存; 全新手动号若两凭据都空则提示(hasSecret=已保存的账号不算空; 官方 IM 账号无需 appSecret)
        var blanks = list.filter(function (x) { return x.transport !== 'official-im' && !x.officialSatoriId && !x.appSecret && !x.hasSecret && !x._bound })
        if (blanks.length && !window.confirm('有 ' + blanks.length + ' 个账号没填 appSecret(不填的会被保存为只有骨架的实例, 可能启动就弹扫码)。继续?')) { setBusy(''); return }
        // 保存兜底: preset 仍为空的账号自动填第一个候选(防 effect 未触发/用户未手动选导致保存丢 preset)
        var candNow = presets
        if (candNow.length > 0) {
          var autoId = candNow[0].id
          list = list.map(function (x) { return x.preset ? x : Object.assign({}, x, { preset: autoId }) })
        }
        fetch(API_ACCOUNTS + '/save', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ instances: list.map(function (x) {
            var item = { id: x.id, appId: x.appId, appSecret: x.appSecret, preset: x.preset, cwd: x.cwd, disabled: !!x.disabled }
            if (x.transport === 'official-im' || x.officialSatoriId) {
              item.transport = 'official-im'
              if (x.platform) item.platform = x.platform
              if (x.officialSatoriId) item.officialSatoriId = x.officialSatoriId
              if (x.officialLabel !== undefined) item.officialLabel = x.officialLabel
              if (x.telegramHost && typeof x.telegramHost === 'object') {
                item.telegramHost = {
                  enabled: !!x.telegramHost.enabled,
                  mode: x.telegramHost.mode === 'mtproto' ? 'mtproto' : 'bot-api',
                  botToken: x.telegramHost.botToken || '',
                  apiId: x.telegramHost.apiId !== undefined ? x.telegramHost.apiId : '',
                  apiHash: x.telegramHost.apiHash || '',
                  proxy: x.telegramHost.proxy || '',
                  richMessages: x.telegramHost.richMessages || 'auto',
                  linkPreview: !!x.telegramHost.linkPreview,
                }
              }
            }
            if (x.dataRoot) item.dataRoot = x.dataRoot
            return item
          }) }),
        }).then(function (r) { return r.json() }).then(function (d) {
          setBusy('')
          if (d && d.error) {
            setMsg('保存失败: ' + d.error)
            return
          }
          setMsg('已保存到 cordis.patch.yml ✓ —— 重启 dsh(web) 后生效')
          load(true)
          if (props && typeof props.onAcctsChanged === 'function') props.onAcctsChanged()
        }).catch(function (e) { setBusy(''); setMsg('保存异常: ' + e.message) })
      }
      function removeInst(i) {
        var list = (insts || []).slice()
        var one = list[i]
        if (!window.confirm('删除账号实例 ' + one.id + '? (它的配置会从 cordis.patch.yml 移除)')) return
        list.splice(i, 1)
        setInsts(list)
      }
      // ── 扫码绑定 ──
      function startBind() {
        setBind({ id: '', url: '', status: 'start', error: '' })
        fetch(API_BIND + '/start', { method: 'POST' }).then(function (r) { return r.json() }).then(function (d) {
          if (d && d.error) { setBind({ id: '', url: '', status: 'error', error: d.error }); return }
          var b = { id: d.id, url: d.url, status: 'wait', error: '', iframeUrl: d.url }
          setBind(b)
          if (pollRef.current) clearInterval(pollRef.current)
          pollRef.current = setInterval(function () {
            fetch(API_BIND + '/poll?id=' + encodeURIComponent(b.id)).then(function (r) { return r.json() }).then(function (p) {
              if (p.status === 'done') {
                clearInterval(pollRef.current); pollRef.current = null
                var nextList = addBound({ appId: p.appId, appSecret: p.appSecret })
                setTimeout(function () { autoSaveAfterBind(nextList) }, 200)
                setMsg('🎉 扫码成功, 正在自动保存…')
                setBind(null)
              } else if (p.status === 'error') {
                clearInterval(pollRef.current); pollRef.current = null
                setBind({ id: b.id, url: p.url || b.url, status: 'error', error: p.error || '绑定失败', iframeUrl: p.url || b.url })
              } else {
                setBind(function (old) { return old && old.id === b.id ? Object.assign({}, old, { url: p.url || old.url, iframeUrl: (p.url && p.url !== old.url) ? p.url : old.iframeUrl }) : old })
              }
            }).catch(function () {})
          }, 2500)
        }).catch(function (e) { setBind({ id: '', url: '', status: 'error', error: e.message }) })
      }
      function cancelBind() {
        if (bind && bind.id) { try { fetch(API_BIND + '/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: bind.id }) }) } catch (e) {} }
        if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null }
        setBind(null)
      }
      // ── 认领官方 IM 连接器机器人（飞书 / Telegram / Discord 等全平台通用） ──
      var officialPlatLabel = function (p) { return formatOfficialPlatLabel(p, true) }
      function closeClaimModal() {
        clearClaimPollTimer()
        claimSeqRef.current += 1
        setClaimModal(null)
      }
      function scheduleClaimInstallPoll(seq, failCount) {
        clearClaimPollTimer()
        var curFails = failCount || 0
        claimPollTimerRef.current = setTimeout(function () {
          claimPollTimerRef.current = null
          if (seq !== claimSeqRef.current) return
          fetch('api/qqbot-settings/official-im/list').then(function (r) { return r.json() }).then(function (d) {
            if (seq !== claimSeqRef.current) return
            if (d && d.ok) {
              setClaimModal(function (prev) {
                if (!prev) return prev
                var finishedWithoutBundle = !d.installing && !d.bundleInstalled
                var lastFailed = !d.installing && !!d.lastInstall && d.lastInstall.ok === false
                return Object.assign({}, prev, {
                  loading: false,
                  hasImConnector: !!d.hasImConnector,
                  hasFile: d.hasFile !== false,
                  bundleInstalled: !!d.bundleInstalled,
                  bundleVersion: d.bundleVersion || '',
                  profileName: d.profileName || '',
                  installCommand: d.installCommand || '',
                  installing: !!d.installing,
                  bots: d.bots || [],
                  error: lastFailed
                    ? '安装失败：' + (d.lastInstall.error || '未知错误') + (d.lastInstall.installCommand ? '（也可手动运行：' + d.lastInstall.installCommand + '）' : '')
                    : (finishedWithoutBundle
                        ? '安装未确认成功，未检测到官方 IM 组件，请重试' + (d.installCommand ? '（也可手动运行：' + d.installCommand + '）' : '')
                        : ''),
                  installMsg: d.installing
                    ? (prev.installMsg || '后台正在安装官方 IM 组件，完成后会自动刷新状态…')
                    : (d.bundleInstalled && !d.hasImConnector && !lastFailed
                        ? '✅ 官方 IM 组件已安装' + (d.bundleVersion ? ' (v' + d.bundleVersion + ')' : '') + '，重启 dsh web 后生效。'
                        : ''),
                })
              })
              if (d.installing) scheduleClaimInstallPoll(seq, 0)
            } else {
              var nextFails = curFails + 1
              if (nextFails >= 5) {
                setClaimModal(function (prev) {
                  if (!prev) return prev
                  return Object.assign({}, prev, {
                    installing: false,
                    installMsg: '',
                    error: ((d && d.error) || '读取安装状态连续失败') + '，已停止自动轮询，请点击「🔄 重新扫描」查看最新状态。',
                  })
                })
              } else {
                setClaimModal(function (prev) {
                  if (!prev) return prev
                  return Object.assign({}, prev, {
                    error: ((d && d.error) || '读取安装状态失败') + '（第 ' + nextFails + '/5 次重试中…）',
                  })
                })
                scheduleClaimInstallPoll(seq, nextFails)
              }
            }
          }).catch(function (e) {
            if (seq !== claimSeqRef.current) return
            var nextFails = curFails + 1
            if (nextFails >= 5) {
              setClaimModal(function (prev) {
                if (!prev) return prev
                return Object.assign({}, prev, {
                  installing: false,
                  installMsg: '',
                  error: '连接后端刷新安装状态连续失败（' + (e && e.message ? e.message : '网络错误') + '），已停止自动轮询，请稍后点「🔄 重新扫描」。',
                })
              })
            } else {
              setClaimModal(function (prev) {
                if (!prev) return prev
                return Object.assign({}, prev, {
                  error: '读取安装状态失败（' + (e && e.message ? e.message : '网络错误') + '，第 ' + nextFails + '/5 次重试中…）',
                })
              })
              scheduleClaimInstallPoll(seq, nextFails)
            }
          })
        }, 2000)
      }
      function openClaimModal() {
        clearClaimPollTimer()
        var seq = ++claimSeqRef.current
        setClaimModal({
          loading: true, hasImConnector: false, hasFile: true,
          bundleInstalled: false, bundleVersion: '', profileName: '', installCommand: '',
          installing: false, installMsg: '', bots: [], error: '', claimingId: '',
        })
        fetch('api/qqbot-settings/official-im/list').then(function (r) { return r.json() }).then(function (d) {
          if (seq !== claimSeqRef.current) return
          if (d && d.ok) {
            setClaimModal({
              loading: false,
              hasImConnector: !!d.hasImConnector,
              hasFile: d.hasFile !== false,
              bundleInstalled: !!d.bundleInstalled,
              bundleVersion: d.bundleVersion || '',
              profileName: d.profileName || '',
              installCommand: d.installCommand || '',
              installing: !!d.installing,
              installMsg: d.installing ? '后台正在安装官方 IM 组件，完成后会自动刷新状态…' : '',
              bots: d.bots || [],
              error: '',
              claimingId: '',
            })
            if (d.installing) scheduleClaimInstallPoll(seq)
          } else {
            setClaimModal({
              loading: false, hasImConnector: false, hasFile: true,
              bundleInstalled: false, bundleVersion: '', profileName: '', installCommand: '',
              installing: false, installMsg: '', bots: [], error: (d && d.error) || '读取失败', claimingId: '',
            })
          }
        }).catch(function (e) {
          if (seq !== claimSeqRef.current) return
          setClaimModal({
            loading: false, hasImConnector: false, hasFile: true,
            bundleInstalled: false, bundleVersion: '', profileName: '', installCommand: '',
            installing: false, installMsg: '', bots: [], error: e.message || String(e), claimingId: '',
          })
        })
      }
      function doInstallOfficialImBundle() {
        clearClaimPollTimer()
        var seq = claimSeqRef.current
        setClaimModal(function (prev) {
          return prev ? Object.assign({}, prev, { installing: true, error: '', installMsg: '正在安装官方 IM 组件 (@deepseek-ai/dsh-im-bundle)，首次下载可能需要 15~60 秒…' }) : prev
        })
        fetch('api/qqbot-settings/official-im/install-bundle', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
        }).then(function (r) { return r.json() }).then(function (d) {
          if (seq !== claimSeqRef.current) return
          if (d && d.ok && d.installed === true) {
            setClaimModal(function (prev) {
              return prev ? Object.assign({}, prev, {
                installing: false,
                bundleInstalled: true,
                bundleVersion: d.bundleVersion || prev.bundleVersion || '',
                error: '',
                installMsg: '✅ 官方 IM 组件安装完成' + (d.bundleVersion ? ' (v' + d.bundleVersion + ')' : '') + '！请重启 dsh web 使官方 IM 连接器生效，随后即可点「前往官方 IM 设置页」配置机器人并回来认领。',
              }) : prev
            })
          } else {
            var outTail = (d && d.output) ? String(d.output).trim().slice(-240) : ''
            setClaimModal(function (prev) {
              return prev ? Object.assign({}, prev, {
                installing: false,
                bundleInstalled: !!(d && d.installed === true),
                installMsg: '',
                error: ((d && d.error) || '安装未确认成功')
                  + (outTail ? '｜日志尾部：' + outTail : '')
                  + (d && d.installCommand ? '（也可在终端手动运行：' + d.installCommand + '）' : ''),
              }) : prev
            })
          }
        }).catch(function (e) {
          if (seq !== claimSeqRef.current) return
          setClaimModal(function (prev) {
            return prev ? Object.assign({}, prev, { installing: false, installMsg: '', error: '安装请求失败：' + (e.message || String(e)) }) : prev
          })
        })
      }
      function doOpenOfficialImSettings() {
        if (!claimModal) return
        if (!claimModal.hasImConnector && !claimModal.bundleInstalled) {
          setClaimModal(function (prev) {
            return prev ? Object.assign({}, prev, {
              error: '尚未安装官方 IM 组件。请先点击「📦 一键安装官方 IM 组件」并重启 dsh web，随后再前往官方 IM 设置页。',
            }) : prev
          })
          return
        }
        var preferPanel = !!claimModal.hasImConnector
        var mode = openOfficialImSettingsPage(props && props.close, preferPanel)
        if (mode) {
          closeClaimModal()
        } else {
          setClaimModal(function (prev) {
            return prev ? Object.assign({}, prev, {
              error: prev && prev.hasImConnector
                ? '当前宿主界面未暴露直接跳转接口，请在 DSH 左侧导航「远程连接 / IM 机器人」或「插件管理 → 官方 IM」里打开。'
                : '官方 IM 连接器尚未运行。请先重启 dsh web 使已安装的官方 IM 组件生效后再点击跳转。',
            }) : prev
          })
        }
      }
      function doClaimOfficial(bot) {
        if (!bot || !bot.satoriId) return
        var seq = claimSeqRef.current
        setClaimModal(function (prev) { return prev ? Object.assign({}, prev, { claimingId: bot.satoriId, error: '' }) : prev })
        fetch('api/qqbot-settings/official-im/claim', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ satoriId: bot.satoriId, label: bot.label }),
        }).then(function (r) { return r.json() }).then(function (d) {
          if (d && d.ok) {
            setMsg('🎉 已认领官方 IM 机器人 ' + (d.label || d.satoriId) + ' → 新建账号 ' + d.id + '（重启 dsh web 后生效）')
            // 增量合并新认领账号，避免 load(true) 冲掉页面上其它账号尚未保存的表单草稿
            setInsts(function (prev) {
              var list = Array.isArray(prev) ? prev.slice() : []
              var entry = {
                id: d.id,
                ns: d.ns || d.id,
                transport: 'official-im',
                platform: d.platform || bot.platform || 'im',
                officialSatoriId: d.satoriId || bot.satoriId || '',
                officialLabel: d.label !== undefined ? d.label : (bot.label || ''),
                appId: d.selfId || '',
                appSecret: '',
                hasSecret: false,
                preset: d.preset || '',
                cwd: d.cwd || '',
                dataRoot: d.dataRoot || '',
                dataDir: d.dataDir || '',
                schedDir: d.schedDir || '',
                disabled: false,
                online: false,
              }
              var idx = -1
              for (var k = 0; k < list.length; k += 1) {
                if (list[k] && list[k].id === entry.id) { idx = k; break }
              }
              if (idx >= 0) list[idx] = Object.assign({}, list[idx], entry)
              else list.push(entry)
              return list
            })
            if (props && typeof props.onAcctsChanged === 'function') props.onAcctsChanged()
            if (seq === claimSeqRef.current) openClaimModal()
          } else {
            if (seq !== claimSeqRef.current) return
            setClaimModal(function (prev) { return prev ? Object.assign({}, prev, { claimingId: '', error: (d && d.error) || '认领失败' }) : prev })
          }
        }).catch(function (e) {
          if (seq !== claimSeqRef.current) return
          setClaimModal(function (prev) { return prev ? Object.assign({}, prev, { claimingId: '', error: e.message || String(e) }) : prev })
        })
      }
      // ── 预设复制 ──
      function doCopy() {
        if (!copy) return
        setBusy('copy')
        var url = copy.fromStandard ? API_PRESETS + '/new' : API_PRESETS + '/copy'
        var payload = copy.fromStandard
          ? { id: copyId.trim(), name: copyName.trim() }
          : { sourceId: copy.sourceId, newId: copyId.trim(), newName: copyName.trim() }
        fetch(url, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }).then(function (r) { return r.json() }).then(function (d) {
          setBusy('')
          if (d && d.error) { setMsg('复制失败: ' + d.error); return }
          setMsg('✅ 新预设已生成: ' + d.newId + (copy.fromStandard ? ' (复制自标准模式)' : '') + '。稍等片刻即可在列表看到；要改人设点「人格」。')
          setCopy(null); setCopyId(''); setCopyName('')
          // 只刷新预设列表，绝不调 load(true) 冲掉页面上其它账号尚未保存的表单草稿
          refreshPresetsLater('')
        }).catch(function (e) { setBusy(''); setMsg('复制异常: ' + e.message) })
      }
      function openPreset(id) {
        fetch(API_PRESETS + '/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: id }) })
          .then(function (r) { return r.json() }).then(function (d) { if (d && d.ok) setMsg('已在本机打开文件夹'); else if (d && d.error) setMsg(d.error) })
          .catch(function (e) { setMsg('打开失败: ' + e.message) })
      }
      // ── 精确预设编辑器（工具集检查 / 剔除失效 / 同步官方 / 添加工具 / 人格正文 / 删除自定义预设） ──
      function refreshPresetsOnly() {
        fetch(API_PRESETS).then(function (r) { return r.json() }).then(function (p) {
          if (p && Array.isArray(p.presets)) {
            setPresets(p.presets)
            if (p.root) setRoot(p.root)
          }
        }).catch(function () {})
      }
      function refreshPresetsLater(targetId) {
        // 列表刷新与编辑器诊断刷新分池管理：打开/关闭编辑器仅清理诊断刷新，不取消复制/新建/删除后的列表刷新
        clearPresetListTimers()
        refreshPresetsOnly()
        var lt1 = setTimeout(refreshPresetsOnly, 900)
        var lt2 = setTimeout(refreshPresetsOnly, 2200)
        presetListTimersRef.current = [lt1, lt2]
        if (targetId) {
          clearInspectTimers()
          // 写盘后立刻拉取一次最新工具索引（避免旧位置路径 #0/#1 悬空），随后再在 900ms/2200ms 拉宿主 HMR 诊断
          if (activeEditIdRef.current === targetId) fetchInspect(targetId, false)
          var it1 = setTimeout(function () {
            if (activeEditIdRef.current === targetId) fetchInspect(targetId, true)
          }, 900)
          var it2 = setTimeout(function () {
            if (activeEditIdRef.current === targetId) fetchInspect(targetId, true)
          }, 2200)
          inspectTimersRef.current = [it1, it2]
        }
      }
      function fetchInspect(id, quiet) {
        var seq = ++inspectSeqRef.current
        if (!quiet) setInspectLoading(true)
        fetch(API_PRESETS + '/inspect?id=' + encodeURIComponent(id))
          .then(function (r) { return r.json() })
          .then(function (d) {
            if (seq !== inspectSeqRef.current || activeEditIdRef.current !== id) return
            setInspectLoading(false)
            if (d && d.error) {
              setInspectData(null)
              setInspectStale(false)
              if (!quiet) setEditMsg('工具检查失败: ' + d.error)
              return
            }
            setInspectData(d)
            setInspectStale(false)
            setEditP(function (prev) {
              return prev && prev.id === id
                ? Object.assign({}, prev, { writable: !!d.editable, broken: d.broken, inPatch: !!d.inPatch, builtIn: !!d.builtIn })
                : prev
            })
            var srcs = Array.isArray(d.sourcePresets) ? d.sourcePresets : []
            if (srcs.length > 0) {
              setSyncSrc(function (cur) { return cur && srcs.some(function (s) { return s.id === cur }) ? cur : srcs[0].id })
              setAddSrc(function (cur) { return cur && srcs.some(function (s) { return s.id === cur }) ? cur : srcs[0].id })
            }
          })
          .catch(function (e) {
            if (seq !== inspectSeqRef.current || activeEditIdRef.current !== id) return
            setInspectLoading(false)
            if (!quiet) setEditMsg('工具检查异常: ' + e.message + '（请点右上角「刷新诊断」后再操作）')
          })
      }
      function loadEditFile(id, name, quietOnTools) {
        fetch(API_PRESETS + '/file?id=' + encodeURIComponent(id) + '&name=' + encodeURIComponent(name))
          .then(function (r) { return r.json() }).then(function (d) {
            if (activeEditIdRef.current !== id) return
            var showMsg = !quietOnTools || activeEditTabRef.current === 'persona'
            if (d && typeof d.content === 'string') { setEditContent(d.content); if (showMsg) setEditMsg('') }
            else { setEditContent(''); if (showMsg) setEditMsg('读取失败: ' + ((d && d.error) || '未知')) }
          }).catch(function (e) { if (activeEditIdRef.current === id && (!quietOnTools || activeEditTabRef.current === 'persona')) setEditMsg('读取异常: ' + e.message) })
      }
      function loadPersonaTab(p, quietOnTools) {
        setEditFiles([]); setEditFile(''); setEditContent('')
        fetch(API_PRESETS + '/files?id=' + encodeURIComponent(p.id))
          .then(function (r) { return r.json() }).then(function (d) {
            if (activeEditIdRef.current !== p.id) return
            var showMsg = !quietOnTools || activeEditTabRef.current === 'persona'
            if (d && Array.isArray(d.files)) {
              setEditP(function (prev) { return prev && prev.id === p.id ? Object.assign({}, prev, { writable: !!d.writable }) : prev })
              setEditFiles(d.files)
              var def = d.files[0] ? d.files[0].name : ''
              setEditFile(def)
              if (def) loadEditFile(p.id, def, quietOnTools)
              else if (showMsg) setEditMsg('该预设没有可编辑人设正文文件')
            } else if (showMsg) setEditMsg((d && d.error) || '该预设没有内联人设段落')
          }).catch(function (e) { if (activeEditIdRef.current === p.id && (!quietOnTools || activeEditTabRef.current === 'persona')) setEditMsg('读取异常: ' + e.message) })
      }
      function openPresetEditor(p, defaultTab) {
        if (editBusy || syncApplyBusy) return
        clearInspectTimers()
        activeEditIdRef.current = p ? p.id : ''
        inspectSeqRef.current += 1; syncSeqRef.current += 1; addSrcSeqRef.current += 1
        var tab = defaultTab || (p.source === 'dir' ? 'persona' : 'tools')
        activeEditTabRef.current = tab
        setEditP(p); setEditTab(tab); setEditFiles([]); setEditFile(''); setEditContent(''); setEditMsg('')
        setInspectData(null); setInspectLoading(false); setInspectStale(false); setInspectFilter('all'); setInspectQuery(''); setToolPanel(''); setSyncSrc(''); setSyncDiff(null); setSyncPreviewBusy(false); setAddSrc(''); setAddLoading(false); setAddRows([]); setAddPicked({})
        if (p.source !== 'dir') fetchInspect(p.id, false)
        loadPersonaTab(p, tab === 'tools')
      }
      function closePresetEditor() {
        if (editBusy || syncApplyBusy) return
        clearInspectTimers()
        activeEditIdRef.current = ''
        inspectSeqRef.current += 1; syncSeqRef.current += 1; addSrcSeqRef.current += 1
        setEditP(null); setInspectLoading(false); setInspectStale(false); setSyncPreviewBusy(false); setAddLoading(false); setSyncSrc(''); setAddSrc(''); setToolPanel(''); setSyncDiff(null)
      }
      function pickEditFile(name) {
        setEditFile(name); setEditContent(''); setEditMsg('')
        if (editP) loadEditFile(editP.id, name)
      }
      function saveEditFile() {
        if (!editP || editBusy || syncApplyBusy) return
        var targetId = editP.id
        setEditBusy(true); setEditMsg('')
        fetch(API_PRESETS + '/file', {
          method: 'PUT', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: targetId, name: editFile, content: editContent }),
        }).then(function (r) { return r.json() }).then(function (d) {
          setEditBusy(false)
          if (activeEditIdRef.current !== targetId) return
          if (d && d.ok) setEditMsg('✅ 已保存 ' + d.name + ' —— 热重载生效（新会话生效）')
          else setEditMsg('保存失败: ' + ((d && d.error) || '未知'))
        }).catch(function (e) { setEditBusy(false); if (activeEditIdRef.current === targetId) setEditMsg('保存异常: ' + e.message) })
      }
      function toggleToolRow(row) {
        if (!editP || editBusy || syncApplyBusy || inspectStale) return
        var targetId = editP.id
        var nextDisabled = row.disabledState !== 'disabled'
        setEditBusy(true); setEditMsg('')
        fetch(API_PRESETS + '/tools/toggle', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: targetId, path: row.path, disabled: nextDisabled }),
        }).then(function (r) { return r.json() }).then(function (d) {
          setEditBusy(false)
          if (activeEditIdRef.current !== targetId) { if (d && d.ok) refreshPresetsLater(''); return }
          if (d && d.ok) {
            setInspectStale(true)
            setToolPanel(''); setSyncDiff(null)
            setEditMsg((nextDisabled ? '⚪ 已停用 ' : '🟢 已启用 ') + row.id + '（已自动备份，正在刷新列表并等待宿主热重载…）')
            refreshPresetsLater(targetId)
          } else setEditMsg('切换失败: ' + ((d && d.error) || '未知'))
        }).catch(function (e) { setEditBusy(false); if (activeEditIdRef.current === targetId) setEditMsg('切换异常: ' + e.message) })
      }
      function deleteToolRows(paths, opts) {
        if (!editP || editBusy || syncApplyBusy || inspectStale) return
        var targetId = editP.id
        var pruneBroken = !!(opts && opts.pruneBroken)
        var confirmMsg = pruneBroken
          ? '确认一键剔除预设「' + editP.name + '」里所有失效工具？\n（人设正文与正常工具 100% 保留，修改前会自动备份 cordis.patch.yml）'
          : '确认从预设「' + editP.name + '」中永久删除条目「' + paths.join('、') + '」？\n（修改前会自动备份 cordis.patch.yml）'
        if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(confirmMsg)) return
        setEditBusy(true); setEditMsg('')
        fetch(API_PRESETS + '/tools/delete', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(pruneBroken ? { id: targetId, pruneBroken: true } : { id: targetId, paths: paths }),
        }).then(function (r) { return r.json() }).then(function (d) {
          setEditBusy(false)
          if (activeEditIdRef.current !== targetId) { if (d && d.ok) refreshPresetsLater(''); return }
          if (d && d.ok) {
            var cnt = Array.isArray(d.removedPaths) ? d.removedPaths.length : 0
            if (cnt > 0) { setInspectStale(true); setToolPanel(''); setSyncDiff(null) }
            setEditMsg(cnt > 0 ? ('✅ 已剔除 ' + cnt + ' 项：' + d.removedPaths.join('、') + '（正在刷新列表并等待宿主热重载…）') : (d.note || '未发生变更'))
            refreshPresetsLater(targetId)
          } else setEditMsg('删除失败: ' + ((d && d.error) || '未知'))
        }).catch(function (e) { setEditBusy(false); if (activeEditIdRef.current === targetId) setEditMsg('删除异常: ' + e.message) })
      }
      function previewOfficialSync(targetId, sourceId, keepCustom) {
        if (!targetId || !sourceId || syncApplyBusy) return
        var seq = ++syncSeqRef.current
        setSyncPreviewBusy(true); setSyncDiff(null)
        fetch(API_PRESETS + '/tools/sync-official', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: targetId, sourceId: sourceId, keepCustomPlugins: keepCustom, dryRun: true }),
        }).then(function (r) { return r.json() }).then(function (d) {
          if (seq !== syncSeqRef.current || activeEditIdRef.current !== targetId) return
          setSyncPreviewBusy(false)
          if (d && d.ok && d.diff) setSyncDiff(d.diff)
          else setEditMsg('对比预览失败: ' + ((d && d.error) || '未知'))
        }).catch(function (e) {
          if (seq !== syncSeqRef.current || activeEditIdRef.current !== targetId) return
          setSyncPreviewBusy(false); setEditMsg('对比预览异常: ' + e.message)
        })
      }
      function applyOfficialSync() {
        if (!editP || !syncSrc || syncApplyBusy || syncPreviewBusy || editBusy || inspectStale) return
        var targetId = editP.id
        var srcUsed = syncSrc
        syncSeqRef.current += 1
        setSyncPreviewBusy(false); setSyncApplyBusy(true); setEditMsg('')
        fetch(API_PRESETS + '/tools/sync-official', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: targetId, sourceId: srcUsed, keepCustomPlugins: syncKeepCustom, dryRun: false }),
        }).then(function (r) { return r.json() }).then(function (d) {
          setSyncApplyBusy(false)
          if (activeEditIdRef.current !== targetId) { if (d && d.ok) refreshPresetsLater(''); return }
          if (d && d.ok) {
            var addN = (d.diff && d.diff.added ? d.diff.added.length : 0)
            var remN = (d.diff && d.diff.removed ? d.diff.removed.length : 0)
            setInspectStale(true)
            setEditMsg('✅ 已同步「' + srcUsed + '」工具集（+' + addN + ' / -' + remN + '，原人设已完整保留），正在刷新列表并等待宿主热重载…')
            setToolPanel(''); setSyncDiff(null)
            refreshPresetsLater(targetId)
          } else setEditMsg('同步失败: ' + ((d && d.error) || '未知'))
        }).catch(function (e) { setSyncApplyBusy(false); if (activeEditIdRef.current === targetId) setEditMsg('同步异常: ' + e.message) })
      }
      function loadAddSourceRows(sourceId) {
        if (!sourceId) return
        var targetId = activeEditIdRef.current
        var seq = ++addSrcSeqRef.current
        setAddLoading(true); setAddRows([]); setAddPicked({})
        fetch(API_PRESETS + '/source-rows?id=' + encodeURIComponent(sourceId))
          .then(function (r) { return r.json() }).then(function (d) {
            if (seq !== addSrcSeqRef.current || activeEditIdRef.current !== targetId) return
            setAddLoading(false)
            if (d && Array.isArray(d.rows)) setAddRows(d.rows)
            else setEditMsg('读取源模式失败: ' + ((d && d.error) || '未知'))
          }).catch(function (e) {
            if (seq !== addSrcSeqRef.current || activeEditIdRef.current !== targetId) return
            setAddLoading(false); setEditMsg('读取源模式异常: ' + e.message)
          })
      }
      function applyAddFromSource() {
        if (!editP || !addSrc || editBusy || syncApplyBusy || inspectStale) return
        var targetId = editP.id
        var srcUsed = addSrc
        var chosen = Object.keys(addPicked).filter(function (k) { return addPicked[k] })
        if (chosen.length === 0) { setEditMsg('请先勾选至少一个工具'); return }
        setEditBusy(true); setEditMsg('')
        fetch(API_PRESETS + '/tools/add-from', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: targetId, sourceId: srcUsed, paths: chosen }),
        }).then(function (r) { return r.json() }).then(function (d) {
          setEditBusy(false)
          if (activeEditIdRef.current !== targetId) { if (d && d.ok) refreshPresetsLater(''); return }
          if (d && d.ok) {
            var addedN = Array.isArray(d.addedPaths) ? d.addedPaths.length : 0
            if (addedN > 0) setInspectStale(true)
            setEditMsg('✅ 已从「' + srcUsed + '」加入 ' + addedN + ' 项工具（正在刷新列表并等待宿主热重载…）')
            setToolPanel(''); setAddPicked({})
            refreshPresetsLater(targetId)
          } else setEditMsg('添加工具失败: ' + ((d && d.error) || '未知'))
        }).catch(function (e) { setEditBusy(false); if (activeEditIdRef.current === targetId) setEditMsg('添加工具异常: ' + e.message) })
      }
      function requestDeletePreset(p) {
        setDelPresetModal({ preset: p, inUseBy: [], error: '', busy: false })
      }
      function confirmDeletePreset(force) {
        if (!delPresetModal || delPresetModal.busy) return
        var p = delPresetModal.preset
        setDelPresetModal(function (prev) { return prev ? Object.assign({}, prev, { busy: true, error: '' }) : prev })
        fetch(API_PRESETS + '/delete', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: p.id, force: !!force }),
        }).then(function (r) { return r.json().then(function (d) { return { status: r.status, data: d } }) }).then(function (res) {
          var d = res.data || {}
          if (res.status === 409 && d.needConfirm) {
            setDelPresetModal(function (prev) { return prev ? Object.assign({}, prev, { busy: false, inUseBy: d.inUseBy || [], error: d.error || '有账号正在使用此预设' }) : prev })
            return
          }
          if (!d.ok) {
            setDelPresetModal(function (prev) { return prev ? Object.assign({}, prev, { busy: false, error: d.error || '删除失败' }) : prev })
            return
          }
          setDelPresetModal(null)
          if (editP && editP.id === p.id) {
            clearInspectTimers()
            activeEditIdRef.current = ''
            inspectSeqRef.current += 1; syncSeqRef.current += 1; addSrcSeqRef.current += 1
            setEditP(null); setInspectStale(false); setSyncPreviewBusy(false); setToolPanel(''); setSyncDiff(null)
          }
          setMsg('✅ 已删除自定义预设「' + p.name + ' (' + p.id + ')」（已自动备份 cordis.patch.yml，等待热重载…）')
          refreshPresetsLater('')
        }).catch(function (e) {
          setDelPresetModal(function (prev) { return prev ? Object.assign({}, prev, { busy: false, error: '删除异常: ' + e.message }) : prev })
        })
      }
      useEffect(function () {
        if (toolPanel === 'sync' && editP && syncSrc && !syncApplyBusy) previewOfficialSync(editP.id, syncSrc, syncKeepCustom)
      }, [toolPanel, editP && editP.id, syncSrc, syncKeepCustom])
      useEffect(function () {
        if (toolPanel === 'add' && addSrc) loadAddSourceRows(addSrc)
      }, [toolPanel, addSrc])
      var st = { width: '100%', padding: '5px 8px', boxSizing: 'border-box' }
      return h('div', { style: { maxWidth: 860, background: 'var(--qqs-card,#fff)', border: '1px solid var(--qqs-border,#e2e5ea)', borderRadius: 12, padding: '14px 16px', color: 'var(--qqs-text,#1f2329)' } },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 } },
          h('h2', { style: { margin: 0 } }, '账号与预设'),
          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
            h('button', { className: 'qqs-btn', title: '保存账号配置(保存后重启生效)', onClick: save, disabled: busy === 'save', style: { fontSize: 'var(--qqs-fs-xl,16px)', padding: '4px 12px', lineHeight: '20px' } }, '💾'),
            h('button', { className: 'qqs-btn', title: '重新读取(放弃未保存的修改)', onClick: function () { load() }, style: { fontSize: 'var(--qqs-fs-xl,16px)', padding: '4px 12px', lineHeight: '20px' } }, '🔄'))),
        h('p', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: 'var(--qqs-text2,#888)' } }, '一个 QQ 机器人 = 一个账号实例(AppID/AppSecret)。想同时开几个机器人就加几个实例，每个可以配不同的 agent 预设(人格)与工作目录(各人各数据,不串)。⚠️ appSecret 会明文存在本机 cordis.patch.yml(改前自动备份 .bak)，别把配置文件传上网。'),
        h('div', { style: sectionTitle }, '① 机器人账号(改完点保存, 重启生效)'),
        (insts === null ? h('p', null, '加载中…') : null),
        (insts || []).map(function (it, i) {
          // QQ 工具由机器人会话自动挂载(2026-09-06) → 预设全列可选, 不再限定"带QQ工具"标记
          var usable = presets.slice()
          var selInvalid = it.preset && !usable.some(function (p) { return p.id === it.preset })
          var opts = usable.map(function (p) { return { id: p.id, label: (p.broken ? '⚠️ [失效] ' : '') + p.name + ' (' + p.id + ')' } })
          if (selInvalid) opts.unshift({ id: it.preset, label: '⚠️ ' + it.preset + '(预设不存在, 请重选)' })
          // 默认收起: 老账号折叠, 新建(_new/_bound)展开待填; 用户手动切换后以 collapsed 为准
          var folded = collapsed[it.id] !== undefined ? !!collapsed[it.id] : (!it._new && !it._bound)
          var isOffIm = it.transport === 'official-im'
          var isTgAccount = isOffIm && (String(it.platform || '').toLowerCase() === 'telegram' || (it.telegramHost && it.telegramHost.enabled))
          var tgH = it.telegramHost || null
          var pTest = proxyTest[it.id] || null
          var offPlatTag = isOffIm ? formatOfficialPlatLabel(it.platform, false) : ''
          return h('div', { key: it.id, style: { border: '1px solid ' + (it.disabled ? '#ffa94d66' : (isOffIm ? '#74c0fc99' : '#00000026')), borderRadius: 10, padding: '8px 12px', margin: '8px 0', background: 'var(--qqs-card-hi,#fafafa)', color: 'var(--qqs-text,#1f2329)' } },
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
              h('button', { className: 'qqs-btn', title: folded ? '展开设置' : '收起设置', onClick: function () { if (folded && isTgAccount && !tgEnv) fetchTgEnv(); toggleCollapse(it.id) }, style: { padding: '1px 7px', fontSize: 'var(--qqs-fs-md,13px)', lineHeight: '16px', background: '#0000000d', borderColor: '#00000026' } }, folded ? '▸' : '▾'),
              h('span', { style: { fontWeight: 800, color: isOffIm ? '#1971c2' : 'var(--qqs-text,#171a21)', cursor: 'pointer', userSelect: 'none' }, onClick: function () { if (folded && isTgAccount && !tgEnv) fetchTgEnv(); toggleCollapse(it.id) } }, isTgAccount ? '✈️ 官方 Telegram' : (isOffIm ? ('🔗 官方 ' + offPlatTag) : (it._bound ? '📱 扫码绑定' : (it._new ? '🆕 新账号' : '🤖 账号')))),
              h('input', { className: 'qqs-inp', style: Object.assign({ width: 170 }, st), value: it.id, disabled: !it._new && !it._bound, onChange: function (e) { upd(i, { id: e.target.value }) }, placeholder: '实例 id(如 im-qqbot-2)' }),
              isOffIm && it.officialLabel ? h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', padding: '1px 7px', borderRadius: 8, background: '#e7f5ff', color: '#1971c2', border: '1px solid #a5d8ff' } }, it.officialLabel) : null,
              isTgAccount && tgH && tgH.enabled && tgH.proxy ? h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', padding: '1px 6px', borderRadius: 8, background: 'rgba(121,80,242,.12)', color: '#6741d9' } }, '🌐 代理') : null,
              h('label', { style: { fontSize: 'var(--qqs-fs-md,13px)', whiteSpace: 'nowrap' } },
                h('input', { className: 'qqs-cb', type: 'checkbox', checked: !it.disabled, onChange: function (e) { upd(i, { disabled: !e.target.checked }) } }), ' 启用'),
              h('span', { title: it.disabled ? '已停用' : (it.online ? '在线(绿点)' : '离线/未知(灰点)'), style: { width: 10, height: 10, borderRadius: '50%', display: 'inline-block', background: it.disabled ? '#adb5bd' : (it.online ? '#2f9e44' : '#ced4da'), boxShadow: it.online ? '0 0 0 3px rgba(47,158,68,.18)' : 'none', flex: '0 0 auto', marginLeft: 2 } }),
              (!it._new && !it._bound && !it.disabled)
                ? h('button', {
                    className: 'qqs-btn',
                    disabled: !!reconnBusy[it.id],
                    title: '无需重启 DSH，立即重新连接该机器人实例',
                    onClick: function () { reconnectInst(it) },
                    style: { padding: '2px 8px', fontSize: 'var(--qqs-fs-xs,11px)' },
                  }, reconnBusy[it.id] ? '⏳ 连接中…' : (it.online ? '🔄 重连' : '🔌 连接'))
                : null,
              h('button', { className: 'qqs-btn', onClick: function () { removeInst(i) }, style: { marginLeft: 'auto' } }, '删除')),
            (folded ? null : h('div', { style: { marginTop: 4 } },
              isOffIm
                ? h('div', null,
                    inputRow('官方连接器 ID (satoriId): ', h('input', { className: 'qqs-inp', style: Object.assign(V2({ width: '100%', maxWidth: 320 }, { width: 320 }), st, { opacity: 0.8 }), value: it.officialSatoriId || it.appId || '', disabled: true, placeholder: isTgAccount ? '填入 Bot Token 后自动派生 telegram:<botId>' : '' })),
                    inputRow('显示名称(备注): ', h('input', { className: 'qqs-inp', style: Object.assign(V2({ width: '100%', maxWidth: 260 }, { width: 260 }), st), value: it.officialLabel || '', onChange: function (e) { upd(i, { officialLabel: e.target.value }) }, placeholder: isTgAccount ? '如 爱吃早饭的蓝色大肥鱼' : '如 肥鱼(飞书)' })),
                    isTgAccount
                      ? (function () {
                          var tgMode = (tgH && tgH.mode === 'mtproto') ? 'mtproto' : 'bot-api'
                          var needMtprotoPkg = tgMode === 'mtproto' && tgEnv && !tgEnv.installed
                          var readyLabel = tgMode === 'bot-api'
                            ? (!tgEnv ? '检测环境中…' : (tgEnv.hasBotApiCore === true ? '✓ Bot API 免 api_id 就绪' : '⚠️ 缺少宿主 im-core'))
                            : (tgEnv ? (tgEnv.installed ? '✓ 官方 MTProto 组件已就绪' : '⚠️ 尚未安装官方 MTProto 组件') : '')
                          var readyColor = readyLabel.indexOf('⚠️') === 0 ? '#e03131' : (readyLabel.indexOf('✓') === 0 ? '#2b8a3e' : '#868e96')
                          return h('div', { style: { margin: '6px 0', padding: '8px 10px', borderRadius: 8, border: '1px solid rgba(25,113,194,.25)', background: 'rgba(25,113,194,.04)' } },
                            h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6, marginBottom: 6 } },
                              h('label', { style: { fontSize: 'var(--qqs-fs-sm,12px)', fontWeight: 700 } },
                                h('input', { className: 'qqs-cb', type: 'checkbox', checked: !!(tgH && tgH.enabled), onChange: function (e) { updTgHost(i, { enabled: e.target.checked }) } }),
                                ' 由本插件托管 Telegram 适配器（接入官方 IM 栈 + 单实例代理）'),
                              readyLabel ? h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: readyColor } }, readyLabel) : null),
                            needMtprotoPkg
                              ? h('div', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: '#c92a2a', background: 'rgba(224,49,49,.08)', padding: '6px 8px', borderRadius: 6, marginBottom: 6, fontFamily: 'ui-monospace,Consolas,monospace', wordBreak: 'break-all' } },
                                  'MTProto 模式需先在终端运行：' + (tgEnv.installCommand || 'dsh plugin --profile web install @deepseek-ai/dsh-im-telegram-store@alpha @deepseek-ai/cordis-plugin-im-adapter-telegram@next'))
                              : null,
                            (tgH && tgH.enabled)
                              ? h('div', null,
                                  inputRow('接入模式: ', h('select', { className: 'qqs-inp', style: Object.assign(V2({ width: '100%', maxWidth: 360 }, { width: 360 }), { padding: '4px 8px', boxSizing: 'border-box' }), value: tgMode, onChange: function (e) { updTgHost(i, { mode: e.target.value }) } },
                                    h('option', { value: 'bot-api' }, '🚀 Bot API 模式（推荐 · 仅需 Bot Token，免 api_id）'),
                                    h('option', { value: 'mtproto' }, '⚡ 官方 MTProto 模式（需 api_id/api_hash，支持 2GB 大文件）'))),
                                  inputRow('Bot Token (@BotFather): ', h('input', { className: 'qqs-inp', type: 'password', style: Object.assign(V2({ width: '100%', maxWidth: 360 }, { width: 360 }), st), value: (tgH.botToken === SECRET_MASK || (!tgH.botToken && tgH.hasBotToken)) ? '' : (tgH.botToken || ''), onChange: function (e) { updTgHost(i, { botToken: e.target.value }) }, placeholder: (tgH.hasBotToken && !it._new) ? '已保存(留空=保留原值; 填新值=更换)' : '如 123456789:AAExample...' })),
                                  tgMode === 'mtproto'
                                    ? h('div', null,
                                        inputRow('MTProto api_id (my.telegram.org): ', h('input', { className: 'qqs-inp', style: Object.assign(V2({ width: '100%', maxWidth: 200 }, { width: 200 }), st), value: tgH.apiId || '', onChange: function (e) { updTgHost(i, { apiId: e.target.value.replace(/[^\d]/g, '') }) }, placeholder: '正整数，如 12345678' })),
                                        inputRow('MTProto api_hash (my.telegram.org): ', h('input', { className: 'qqs-inp', type: 'password', style: Object.assign(V2({ width: '100%', maxWidth: 340 }, { width: 340 }), st), value: (tgH.apiHash === SECRET_MASK || (!tgH.apiHash && tgH.hasApiHash)) ? '' : (tgH.apiHash || ''), onChange: function (e) { updTgHost(i, { apiHash: e.target.value }) }, placeholder: (tgH.hasApiHash && !it._new) ? '已保存(留空=保留原值; 填新值=更换)' : '32 位十六进制字符串' })))
                                    : null,
                                  inputRow('单实例代理 (HTTP / SOCKS5): ', h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', flex: 1 } },
                                    h('input', { className: 'qqs-inp', style: Object.assign(V2({ width: '100%', maxWidth: 320 }, { width: 320 }), st), value: tgH.proxy || '', onChange: function (e) { updTgHost(i, { proxy: e.target.value }) }, placeholder: '如 http://127.0.0.1:29290 或 socks5://127.0.0.1:1080（留空直连/TUN）' }),
                                    h('button', { type: 'button', className: 'qqs-btn', disabled: !!(pTest && pTest.busy), onClick: function () { testTgProxy(it) }, style: { fontSize: 'var(--qqs-fs-xs,12px)', padding: '4px 10px' } }, (pTest && pTest.busy) ? '测试中…' : '🔌 测试代理'))),
                                  pTest && !pTest.busy && pTest.proxy === String(tgH.proxy || '').trim() && pTest.mode === tgMode
                                    ? h('div', { style: { fontSize: 'var(--qqs-fs-xs,11px)', margin: '2px 0 6px', color: pTest.ok ? '#2b8a3e' : '#e03131' } },
                                        pTest.ok
                                          ? ('✅ ' + (pTest.proxyDisplay || '') + ' → ' + (tgMode === 'bot-api' ? 'Telegram Bot API' : 'Telegram DC2') + ' (' + (pTest.target || '') + ') 连通成功，耗时 ' + pTest.latencyMs + 'ms')
                                          : ('❌ 连通失败：' + (pTest.error || '未知错误')))
                                    : null,
                                  h('div', { style: { display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap', marginTop: 4, fontSize: 'var(--qqs-fs-xs,12px)' } },
                                    tgMode === 'mtproto'
                                      ? h('label', null, '富文本消息: ',
                                          h('select', { className: 'qqs-inp', style: { padding: '2px 6px', marginLeft: 4 }, value: tgH.richMessages || 'auto', onChange: function (e) { updTgHost(i, { richMessages: e.target.value }) } },
                                            h('option', { value: 'auto' }, '自动 (推荐)'),
                                            h('option', { value: 'on' }, '开启'),
                                            h('option', { value: 'off' }, '关闭(纯文本)')))
                                      : null,
                                    h('label', null,
                                      h('input', { className: 'qqs-cb', type: 'checkbox', checked: !!tgH.linkPreview, onChange: function (e) { updTgHost(i, { linkPreview: e.target.checked }) } }),
                                      ' 显示链接预览')))
                              : null)
                        })()
                      : null)
                : h('div', null,
                    inputRow('AppID: ', h('input', { className: 'qqs-inp', style: Object.assign(V2({ width: '100%', maxWidth: 220 }, { width: 220 }), st), value: it.appId || '', onChange: function (e) { upd(i, { appId: e.target.value }) }, placeholder: '如 1234567890' })),
                    inputRow('AppSecret: ', h('input', { className: 'qqs-inp', type: 'password', style: Object.assign(V2({ width: '100%', maxWidth: 320 }, { width: 320 }), st), value: (it.appSecret === SECRET_MASK || (!it.appSecret && it.hasSecret)) ? '' : (it.appSecret || ''), onChange: function (e) { upd(i, { appSecret: e.target.value }) }, placeholder: (it.hasSecret && !it._new) ? '已保存(留空/掩码=保留原值; 填新值=更换)' : '扫码绑定会自动填; 也可手动填(两个都要填全才不弹码)' }))),
            inputRow('Agent 预设(人格): ', (function () { if (presets.length === 0 && !selInvalid) {
                return h('span', { className: 'qqs-inp', style: { display: 'inline-block', verticalAlign: 'middle', padding: '5px 10px', fontSize: 'var(--qqs-fs-sm,12px)', color: '#e8590c', background: 'var(--qqs-warn-bg,#fff5f0)', borderRadius: 6 } }, '⚠️ 还没有任何 Agent 预设——请在下方②新建/复制一个')
              } return h('select', { className: 'qqs-inp', style: Object.assign(V2({ width: '100%', maxWidth: 320 }, { width: 320 }), { padding: '4px 8px', boxSizing: 'border-box' }), value: it.preset || '', onChange: function (e) { upd(i, { preset: e.target.value }) } }, opts.map(function (o) { return h('option', { key: o.id, value: o.id, style: selInvalid && o.id === it.preset ? { color: '#e03131' } : null }, o.label) })) })()),
            inputRow('工作目录(各账号数据放这, 留空=默认): ', h('input', { className: 'qqs-inp', style: Object.assign({ width: '90%' }, st), value: it.cwd || '', onChange: function (e) { upd(i, { cwd: e.target.value }) }, placeholder: '如 D:\\bots\\二号机' })),
            (function () {
              var ws = (workspaces || []).filter(function (w) { return w.path && w.count > 0 })
              if (ws.length === 0) return null
              return h('div', { style: { margin: '2px 0 4px', fontSize: 'var(--qqs-fs-sm,12px)', color: 'var(--qqs-text,#555)' } },
                '📁 已有 dsh 会话的工作区(点选填入上方): ',
                ws.map(function (w) {
                  return h('button', { key: w.dir, className: 'qqs-btn', style: { fontSize: 'var(--qqs-fs-xs,11px)', padding: '1px 8px', margin: '2px 4px 2px 0' }, onClick: function () { upd(i, { cwd: w.path }) } },
                    (w.path.length > 46 ? w.path.slice(0, 43) + '…' : w.path) + ' (' + w.count + ')')
                }))
           })())))
        }),
        h('div', { style: { position: 'relative', display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', margin: '8px 0' } },
          h('button', { className: 'qqs-btn', onClick: function () { setAddMenu(!addMenu) }, style: { borderColor: '#b197fc99', color: 'var(--qqs-text,#171a21)', fontWeight: 700 } }, addMenu ? '✕ 关闭' : '➕ 添加账号'),
          h('span', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: 'var(--qqs-text2,#888)' } }, '点加号选: 扫码绑定 / 手动填凭据 / 认领官方 IM'),
          (addMenu
            ? h('div', { style: { position: 'absolute', top: '100%', left: 0, marginTop: 6, zIndex: 60, minWidth: 300, background: 'var(--qqs-card,#fff)', border: '1px solid var(--qqs-border,#d9c6ff)', borderRadius: 10, boxShadow: '0 10px 28px rgba(60,40,140,.18)', padding: 6, display: 'flex', flexDirection: 'column', gap: 4 } },
                h('button', { className: 'qqs-btn', style: { display: 'flex', alignItems: 'center', gap: 10, textAlign: 'left', padding: '8px 10px', justifyContent: 'flex-start', background: 'var(--qqs-card-hi,#f3f0ff)', borderColor: 'var(--qqs-border,#d0bfff)' }, onClick: function () { setAddMenu(false); startBind() } },
                  h('span', { style: { fontSize: 'var(--qqs-fs-xl,20px)' } }, '📱'),
                  h('span', null,
                    h('b', { style: { color: 'var(--qqs-text,#171a21)' } }, '扫码绑定新机器人'),
                    h('div', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: 'var(--qqs-text2,#777)' } }, '推荐 — 手机 QQ 扫码自动填凭据'))),
                h('button', { className: 'qqs-btn', style: { display: 'flex', alignItems: 'center', gap: 10, textAlign: 'left', padding: '8px 10px', justifyContent: 'flex-start' }, onClick: function () { setAddMenu(false); addBlank() } },
                  h('span', { style: { fontSize: 'var(--qqs-fs-xl,20px)' } }, '✍️'),
                  h('span', null,
                    h('b', { style: { color: 'var(--qqs-text,#171a21)' } }, '手动新建账号'),
                    h('div', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: 'var(--qqs-text2,#777)' } }, '自己填写 AppID / AppSecret'))),
                h('button', { className: 'qqs-btn', style: { display: 'flex', alignItems: 'center', gap: 10, textAlign: 'left', padding: '8px 10px', justifyContent: 'flex-start', background: 'rgba(25,113,194,.06)', borderColor: '#74c0fc99' }, onClick: function () { setAddMenu(false); openClaimModal() } },
                  h('span', { style: { fontSize: 'var(--qqs-fs-xl,20px)' } }, '🔗'),
                  h('span', null,
                    h('b', { style: { color: 'var(--qqs-text,#171a21)' } }, '认领官方 IM 机器人'),
                    h('div', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: 'var(--qqs-text2,#777)' } }, '从 DSH 官方连接器一键接入飞书 / Telegram / Discord 等机器人'))),
                h('button', { className: 'qqs-btn', style: { display: 'flex', alignItems: 'center', gap: 10, textAlign: 'left', padding: '8px 10px', justifyContent: 'flex-start', background: 'rgba(34,139,230,.08)', borderColor: '#4dabf799' }, onClick: function () { setAddMenu(false); addTelegramBot() } },
                  h('span', { style: { fontSize: 'var(--qqs-fs-xl,20px)' } }, '✈️'),
                  h('span', null,
                    h('b', { style: { color: 'var(--qqs-text,#171a21)' } }, '添加官方 Telegram 机器人'),
                    h('div', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: 'var(--qqs-text2,#777)' } }, '复用 DSH 官方适配器，支持单实例 HTTP/SOCKS5 代理'))))
            : null)),
        h('div', { style: { ...sectionTitle, marginTop: 16, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
          '② Agent 预设(人格库)',
          h('button', { className: 'qqs-btn', style: { fontSize: 'var(--qqs-fs-sm,12px)', padding: '2px 10px', borderColor: '#2b8a3e99', color: 'var(--qqs-text,#171a21)' }, onClick: function () { setCopy({ fromStandard: true, sourceId: 'standard' }); setCopyId(''); setCopyName('') } }, '➕ 从标准模式新建(带QQ工具)')),
        h('p', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: 'var(--qqs-text2,#888)' } }, PRESET_HINT),
        h('p', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: 'var(--qqs-text,#364fc7)', background: 'var(--qqs-preset-bg,#edf2ff)', borderRadius: 6, padding: '6px 10px' } }, '💡 QQ 工具(send_media/发图等)现在由机器人会话自动挂载(2026-09-06 起), 不再依赖预设是否带标记——任意预设都能在 QQ 用; 「从标准模式新建」的副本仍会自带标记供识别。'),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(225px,1fr))', gap: 10, margin: '8px 0' } },
          presets.map(function (p) {
            var isBroken = !!p.broken
            var brokenPreview = isBroken ? String(p.broken).split(/\r?\n/).slice(0, 2).join('\n') : ''
            return h('div', {
              key: p.id,
              title: isBroken ? ('加载失败诊断：\n' + p.broken) : (p.description || ''),
              style: {
                border: isBroken ? '1.5px solid #e03131' : '1px solid var(--qqs-preset-border,#c7dbff)',
                borderRadius: 10,
                padding: '10px 12px',
                background: isBroken ? 'rgba(224,49,49,.06)' : 'var(--qqs-preset-bg,#eef4ff)',
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
              },
            },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' } },
                h('span', { style: { fontWeight: 800, color: 'var(--qqs-text,#171a21)' } }, p.name),
                isBroken
                  ? h('span', { style: { fontSize: 'var(--qqs-fs-xs,10px)', padding: '1px 6px', borderRadius: 8, color: '#fff', background: '#e03131', fontWeight: 700 } }, '加载失败' + (p.brokenCount > 0 ? ' (' + p.brokenCount + ')' : ''))
                  : null,
                h('span', {
                  style: {
                    fontSize: 'var(--qqs-fs-xs,10px)',
                    padding: '1px 6px',
                    borderRadius: 8,
                    color: p.builtIn ? 'var(--qqs-text2,#555)' : '#fff',
                    background: p.builtIn ? 'rgba(134,142,150,.18)' : '#5b9dff',
                  },
                }, p.builtIn ? '内置' : (p.inPatch ? '自定义' : (p.hasChannelTools ? 'QQ工具' : '会话自动挂载'))),
                p.isDefault ? h('span', { style: { fontSize: 'var(--qqs-fs-xs,10px)', padding: '1px 6px', borderRadius: 8, color: '#2b8a3e', background: 'rgba(43,138,62,.14)', fontWeight: 700 } }, '默认') : null),
              h('div', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: 'var(--qqs-text2,#666)', fontFamily: 'ui-monospace,Consolas,monospace' } }, 'id=' + p.id),
              isBroken
                ? h('div', {
                    style: {
                      fontSize: 'var(--qqs-fs-xs,11px)',
                      color: '#c92a2a',
                      background: 'rgba(224,49,49,.09)',
                      border: '1px solid rgba(224,49,49,.25)',
                      borderRadius: 6,
                      padding: '4px 6px',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-all',
                      lineHeight: 1.35,
                      maxHeight: 54,
                      overflow: 'hidden',
                    },
                  }, brokenPreview)
                : null,
              h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 'auto', paddingTop: 4 } },
                h('button', {
                  className: 'qqs-btn',
                  style: {
                    padding: '2px 9px',
                    fontSize: 'var(--qqs-fs-sm,12px)',
                    borderColor: isBroken ? '#e0313199' : '#1971c299',
                    color: isBroken ? '#c92a2a' : undefined,
                    fontWeight: isBroken ? 700 : undefined,
                  },
                  onClick: function () { openPresetEditor(p, p.source === 'dir' ? 'persona' : 'tools') },
                }, isBroken ? '🔧 修复 / 工具' : (p.builtIn ? '👁️ 查看工具' : '🔧 工具 / 人格')),
                h('button', { className: 'qqs-btn', style: { padding: '2px 9px', fontSize: 'var(--qqs-fs-sm,12px)' }, onClick: function () { setCopy({ sourceId: p.id }); setCopyId(''); setCopyName('') } }, '复制'),
                p.inPatch
                  ? h('button', { className: 'qqs-btn', style: { padding: '2px 9px', fontSize: 'var(--qqs-fs-sm,12px)', borderColor: '#e0313166', color: '#e03131' }, onClick: function () { requestDeletePreset(p) } }, '🗑️ 删除')
                  : null,
                p.source === 'dir'
                  ? h('button', { className: 'qqs-btn', style: { padding: '2px 9px', fontSize: 'var(--qqs-fs-sm,12px)' }, onClick: function () { openPreset(p.id) } }, '📂 文件夹')
                  : null))
          })),
        claimModal ? h('div', { style: { position: 'fixed', inset: 0, background: V2('var(--qqs-overlay,#0009)', '#000c'), zIndex: 1001, display: 'flex', alignItems: 'center', justifyContent: 'center' }, onClick: function () { if (!claimModal.claimingId) closeClaimModal() } },
          h('div', { className: 'qqs-modal', style: { background: V2('var(--qqs-panel)', '#22252e'), color: V2('var(--qqs-text)', '#e8e8e8'), borderRadius: 12, padding: 14, maxWidth: 620, width: '94%', maxHeight: '85vh', overflowY: 'auto' }, onClick: function (e) { e.stopPropagation() } },
            QQS_V2 ? h('div', { className: 'qqs-modal-head' },
              h('h3', { style: { margin: 0 } }, '🔗 认领官方 IM 连接器机器人'),
              h('button', { type: 'button', className: 'qqs-modal-x', onClick: function () { if (!claimModal.claimingId) closeClaimModal() }, 'aria-label': '关闭' }, '✕'))
              : h('h3', { style: { marginTop: 0 } }, '🔗 认领官方 IM 连接器机器人'),
            h('p', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: V2('var(--qqs-text2)', '#cfd3dc'), margin: '6px 0 10px', lineHeight: 1.5 } },
              '自动扫描 DSH 官方 IM 连接器中已配置的机器人（如飞书、Telegram、Discord 等）。认领后会自动在账号列表生成一个独立账号，接管消息并提供每群/每私聊独立会话、自动出站、表情包、定时任务与悬浮球管理（原官方连接器密钥无需重填）。'),
            !claimModal.loading ? h('div', { style: { border: '1px solid var(--qqs-border,#d0d7de)', borderRadius: 10, padding: '10px 12px', marginBottom: 10, background: 'var(--qqs-card-hi,rgba(128,128,128,.06))', display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
              h('div', { style: { fontSize: 'var(--qqs-fs-sm,12px)', lineHeight: 1.5 } },
                h('b', null, '官方 IM 组件状态：'),
                claimModal.hasImConnector
                  ? h('span', { style: { color: '#2f9e44', fontWeight: 700 } }, '🟢 已安装并运行' + (claimModal.bundleVersion ? ' (v' + claimModal.bundleVersion + ')' : ''))
                  : (claimModal.bundleInstalled
                      ? h('span', { style: { color: '#d9480f', fontWeight: 700 } }, '🟡 已安装' + (claimModal.bundleVersion ? ' (v' + claimModal.bundleVersion + ')' : '') + '，重启 dsh web 或在插件管理中启用后生效')
                      : h('span', { style: { color: '#868e96', fontWeight: 700 } }, '⚪ 未安装（@deepseek-ai/dsh-im-bundle）'))),
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                h('button', {
                  type: 'button',
                  className: 'qqs-btn',
                  disabled: !!claimModal.installing || !!claimModal.claimingId,
                  style: claimModal.bundleInstalled
                    ? { fontSize: 'var(--qqs-fs-sm,12px)' }
                    : { fontSize: 'var(--qqs-fs-sm,12px)', borderColor: '#1971c2', background: '#1971c2', color: '#fff', fontWeight: 700 },
                  onClick: doInstallOfficialImBundle,
                }, claimModal.installing ? '⏳ 安装中…' : (claimModal.bundleInstalled ? '📦 更新/重装官方 IM 组件' : '📦 一键安装官方 IM 组件')),
                h('button', {
                  type: 'button',
                  className: 'qqs-btn',
                  disabled: !!claimModal.installing || !!claimModal.claimingId,
                  style: { fontSize: 'var(--qqs-fs-sm,12px)', borderColor: '#1971c2', color: '#1971c2', fontWeight: 700 },
                  onClick: doOpenOfficialImSettings,
                  title: '直接跳转到 DSH 官方 IM 机器人/插件设置页（即使侧栏未默认显示也可直达）',
                }, '⚙️ 前往官方 IM 设置页'))) : null,
            claimModal.installMsg ? h('div', { style: { padding: '8px 10px', borderRadius: 8, background: 'rgba(47,158,68,.12)', border: '1px solid rgba(47,158,68,.3)', color: '#2b8a3e', fontSize: 'var(--qqs-fs-sm,12px)', marginBottom: 8, lineHeight: 1.5 } }, claimModal.installMsg) : null,
            claimModal.error ? h('div', { style: { padding: '6px 10px', borderRadius: 8, background: 'rgba(224,49,49,.12)', color: '#e03131', fontSize: 'var(--qqs-fs-sm,12px)', marginBottom: 8, lineHeight: 1.5 } }, '⚠️ ' + claimModal.error) : null,
            claimModal.loading
              ? h('p', { style: { textAlign: 'center', padding: '18px 0' } }, '⏳ 正在扫描官方 IM 连接器…')
              : (claimModal.bots.length === 0
                  ? h('div', { style: { border: '1px dashed var(--qqs-border,#ccc)', borderRadius: 10, padding: '16px 14px', textAlign: 'center', fontSize: 'var(--qqs-fs-sm,12px)', color: V2('var(--qqs-text2)', '#aaa'), lineHeight: 1.6 } },
                      claimModal.hasImConnector
                        ? '当前 DSH 官方 IM 连接器里还没有已配置的机器人。请点上方「⚙️ 前往官方 IM 设置页」添加机器人，再回来点「🔄 重新扫描」。'
                        : (claimModal.bundleInstalled
                            ? '已检测到官方 IM 组件安装包，但连接器服务尚未运行。请重启 dsh web（或点上方「⚙️ 前往官方 IM 设置页」确认启用）后再回来扫描。'
                            : '未检测到 DSH 官方 IM 连接器服务。可点上方「📦 一键安装官方 IM 组件」安装，安装后重启 dsh web 即可使用。'))
                  : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                      claimModal.bots.map(function (b) {
                        var isRunning = String(b.state || '').indexOf('running') === 0
                        var isFailed = String(b.state || '').indexOf('failed') === 0
                        var busyThis = claimModal.claimingId === b.satoriId
                        return h('div', { key: b.satoriId, style: { border: '1px solid var(--qqs-border,#d0d7de)', borderRadius: 10, padding: '10px 12px', display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', background: 'var(--qqs-card-hi,rgba(128,128,128,.06))' } },
                          h('div', { style: { flex: 1, minWidth: 220 } },
                            h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                              h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', padding: '1px 7px', borderRadius: 8, background: '#e7f5ff', color: '#1971c2', fontWeight: 700 } }, officialPlatLabel(b.platform)),
                              h('b', { style: { fontSize: 'var(--qqs-fs-md,13px)' } }, b.label || b.satoriId),
                              h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', padding: '1px 6px', borderRadius: 8, background: isRunning ? 'rgba(47,158,68,.14)' : (isFailed ? 'rgba(224,49,49,.14)' : 'rgba(134,142,150,.16)'), color: isRunning ? '#2f9e44' : (isFailed ? '#e03131' : '#868e96') } }, b.state || 'unknown')),
                            h('div', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: V2('var(--qqs-text2)', '#888'), marginTop: 4, fontFamily: 'ui-monospace,Consolas,monospace' } }, b.satoriId),
                            b.dispatch && (b.dispatch.cwd || b.dispatch.agentPreset)
                              ? h('div', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: V2('var(--qqs-text2)', '#888'), marginTop: 2 } },
                                  (b.dispatch.agentPreset ? '预设: ' + b.dispatch.agentPreset + '  ' : '') + (b.dispatch.cwd ? '工作区: ' + b.dispatch.cwd : ''))
                              : null),
                          h('div', { style: { flex: '0 0 auto' } },
                            b.qqCollisionNs
                              ? h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: '#e03131', fontWeight: 700 } }, '⚠️ 与自研 QQ (' + b.qqCollisionNs + ') 冲突')
                              : (b.claimedByNs
                                  ? h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: '#2f9e44', fontWeight: 700 } }, '✅ 已认领 (' + b.claimedByNs + (b.claimedDisabled ? '·停用' : '') + ')')
                                  : h('button', { className: 'qqs-btn', disabled: !!claimModal.claimingId || !claimModal.hasFile, style: { borderColor: '#1971c2', color: '#1971c2', fontWeight: 700 }, onClick: function () { doClaimOfficial(b) } }, busyThis ? '认领中…' : '🔗 认领并创建账号'))))
                      }))),
            h('div', { className: 'qqs-modal-foot', style: { textAlign: 'right', marginTop: 12 } },
              h('button', { className: 'qqs-btn', onClick: openClaimModal, disabled: !!claimModal.claimingId || !!claimModal.installing, style: { marginRight: 8 } }, '🔄 重新扫描'),
              h('button', { className: 'qqs-btn', onClick: function () { if (!claimModal.claimingId) closeClaimModal() } }, '关闭')))) : null,
        copy ? h('div', { style: { position: 'fixed', inset: 0, background: V2('var(--qqs-overlay,#0009)', '#000c'), zIndex: 999, display: 'flex', alignItems: 'center', justifyContent: 'center' }, onClick: function () { if (!busy) setCopy(null) } },
          h('div', { className: 'qqs-modal', style: { background: V2('var(--qqs-panel)', '#22252e'), color: V2('var(--qqs-text)', '#e8e8e8'), borderRadius: 12, padding: 14, maxWidth: 460, width: '92%' }, onClick: function (e) { e.stopPropagation() } },
            QQS_V2 ? h('div', { className: 'qqs-modal-head' },
              h('h3', { style: { margin: 0 } }, copy.fromStandard ? '从标准模式新建预设' : '复制预设: ' + copy.sourceId),
              h('button', { type: 'button', className: 'qqs-modal-x', onClick: function () { if (!busy) setCopy(null) }, 'aria-label': '关闭' }, '✕'))
              : h('h3', { style: { marginTop: 0 } }, copy.fromStandard ? '从标准模式新建预设' : '复制预设: ' + copy.sourceId),
            inputRow('预设 id(=新文件夹名, 字母/数字开头, 可含 - _): ', h('input', { className: 'qqs-inp', style: { width: '100%', boxSizing: 'border-box' }, value: copyId, onChange: function (e) { setCopyId(e.target.value) }, placeholder: '如 my-girl-2' })),
            inputRow('人设名(显示用, 中文随意): ', h('input', { className: 'qqs-inp', style: { width: '100%', boxSizing: 'border-box' }, value: copyName, onChange: function (e) { setCopyName(e.target.value) }, placeholder: '如 我的二号人格' })),
            h('div', { className: 'qqs-modal-foot', style: { textAlign: 'right', marginTop: 10 } },
              h('button', { className: 'qqs-btn', onClick: function () { if (!busy) setCopy(null) }, style: { marginRight: 8 } }, '取消'),
              h('button', { className: 'qqs-btn', onClick: doCopy, disabled: busy === 'copy' }, '生成新预设')))) : null,
        delPresetModal ? h('div', { style: { position: 'fixed', inset: 0, background: V2('var(--qqs-overlay,#0009)', '#000c'), zIndex: 1002, display: 'flex', alignItems: 'center', justifyContent: 'center' }, onClick: function () { if (!delPresetModal.busy) setDelPresetModal(null) } },
          h('div', { className: 'qqs-modal', style: { background: V2('var(--qqs-panel)', '#22252e'), color: V2('var(--qqs-text)', '#e8e8e8'), borderRadius: 12, padding: 14, maxWidth: 480, width: '92%' }, onClick: function (e) { e.stopPropagation() } },
            QQS_V2 ? h('div', { className: 'qqs-modal-head' },
              h('h3', { style: { margin: 0, color: '#e03131' } }, '🗑️ 删除自定义预设'),
              h('button', { type: 'button', className: 'qqs-modal-x', onClick: function () { if (!delPresetModal.busy) setDelPresetModal(null) }, 'aria-label': '关闭' }, '✕'))
              : h('h3', { style: { marginTop: 0, color: '#e03131' } }, '🗑️ 删除自定义预设'),
            h('p', { style: { fontSize: 'var(--qqs-fs-md,13px)', lineHeight: 1.55, margin: '8px 0' } },
              '确定从 ', h('code', null, 'cordis.patch.yml'), ' 中删除自定义预设「', h('b', null, delPresetModal.preset.name + ' (' + delPresetModal.preset.id + ')'), '」吗？删除前会自动备份 .bak 文件，不会影响其他账号或预设。'),
            delPresetModal.error
              ? h('div', { style: { padding: '8px 10px', borderRadius: 8, background: 'rgba(224,49,49,.12)', border: '1px solid rgba(224,49,49,.35)', color: '#e03131', fontSize: 'var(--qqs-fs-sm,12px)', marginBottom: 10, lineHeight: 1.5 } }, '⚠️ ' + delPresetModal.error)
              : null,
            h('div', { className: 'qqs-modal-foot', style: { textAlign: 'right', marginTop: 10 } },
              h('button', { className: 'qqs-btn', disabled: delPresetModal.busy, onClick: function () { setDelPresetModal(null) }, style: { marginRight: 8 } }, '取消'),
              (delPresetModal.inUseBy && delPresetModal.inUseBy.length > 0
                ? h('button', { className: 'qqs-btn', disabled: delPresetModal.busy, onClick: function () { confirmDeletePreset(true) }, style: { borderColor: '#e03131', background: '#e03131', color: '#fff', fontWeight: 700 } }, delPresetModal.busy ? '删除中…' : '仍要强制删除')
                : h('button', { className: 'qqs-btn', disabled: delPresetModal.busy, onClick: function () { confirmDeletePreset(false) }, style: { borderColor: '#e03131', color: '#e03131', fontWeight: 700 } }, delPresetModal.busy ? '删除中…' : '确认删除'))))) : null,
        editP ? (function () {
          var statusMeta = {
            active: { label: '正常', bg: 'rgba(43,138,62,.14)', fg: '#2b8a3e', icon: '🟢' },
            failed: { label: '失效', bg: 'rgba(224,49,49,.16)', fg: '#e03131', icon: '🔴' },
            disabled: { label: '已停用', bg: 'rgba(134,142,150,.18)', fg: '#868e96', icon: '⚪' },
            conditional: { label: '条件开关', bg: 'rgba(230,119,0,.15)', fg: '#d9480f', icon: '🟡' },
            pending: { label: '等待依赖', bg: 'rgba(240,140,0,.16)', fg: '#e67700', icon: '⏳' },
            unknown: { label: '未挂载', bg: 'rgba(134,142,150,.14)', fg: '#868e96', icon: '⚫' },
          }
          var rowsAll = (inspectData && Array.isArray(inspectData.rows)) ? inspectData.rows : []
          var qLow = String(inspectQuery || '').trim().toLowerCase()
          var brokenLeafCount = rowsAll.filter(function (r) { return !r.group && r.canDelete && (r.status === 'failed' || (r.status === 'pending' && !!r.error)) }).length
          var existingPathMap = {}
          var existingIdMap = {}
          rowsAll.forEach(function (r) { existingPathMap[r.path] = true; if (r.id) existingIdMap[r.id] = true })
          var filteredRows = rowsAll.filter(function (r) {
            if (inspectFilter === 'failed' && r.status !== 'failed' && !(r.status === 'pending' && !!r.error)) return false
            if (inspectFilter === 'disabled' && r.status !== 'disabled' && r.disabledState !== 'disabled') return false
            if (qLow) {
              var hay = (r.id + ' ' + r.moduleName + ' ' + (r.error || '') + ' ' + (r.condition || '')).toLowerCase()
              if (hay.indexOf(qLow) < 0) return false
            }
            return true
          })
          // 当筛选「全部」且有失效条目时，将失效条目置顶方便一眼定位（分组结构在无失效或搜索时保持原序）
          var failedBannerRows = rowsAll.filter(function (r) { return !r.group && (r.status === 'failed' || (r.status === 'pending' && !!r.error)) })
          var srcPresets = (inspectData && Array.isArray(inspectData.sourcePresets)) ? inspectData.sourcePresets : []
          var stats = (inspectData && inspectData.stats) || { total: 0, active: 0, failed: 0, disabled: 0, conditional: 0, pending: 0 }
          var canEditTools = !!(inspectData && inspectData.editable)
          var toolsLocked = editBusy || syncApplyBusy || inspectStale
          var addPickedCount = Object.keys(addPicked).filter(function (k) { return addPicked[k] }).length
          return h('div', { style: { position: 'fixed', inset: 0, background: V2('var(--qqs-overlay,#0009)', '#000c'), zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center' }, onClick: closePresetEditor },
            h('div', { className: 'qqs-modal', style: { background: V2('var(--qqs-panel)', '#1f232b'), color: V2('var(--qqs-text)', '#e8e8e8'), borderRadius: 12, padding: 14, maxWidth: 880, width: '96%', maxHeight: '90vh', display: 'flex', flexDirection: 'column' }, onClick: function (e) { e.stopPropagation() } },
              QQS_V2 ? h('div', { className: 'qqs-modal-head' },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                  h('h3', { style: { margin: 0 } }, '🔧 精确预设编辑器 — ' + editP.name + ' (' + editP.id + ')'),
                  editP.broken ? h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', padding: '2px 8px', borderRadius: 8, background: '#e03131', color: '#fff', fontWeight: 700 } }, '加载失败') : null,
                  editP.builtIn ? h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', padding: '2px 8px', borderRadius: 8, background: 'rgba(134,142,150,.22)', color: 'var(--qqs-text2,#aaa)' } }, '内置只读') : null),
                h('button', { type: 'button', className: 'qqs-modal-x', disabled: editBusy || syncApplyBusy, onClick: closePresetEditor, 'aria-label': '关闭' }, '✕'))
                : h('h3', { style: { marginTop: 0 } }, '🔧 精确预设编辑器 — ' + editP.name + ' (' + editP.id + ')'),
              // 双 Tab 切换栏
              h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', margin: '8px 0 10px', flexWrap: 'wrap', borderBottom: '1px solid var(--qqs-border,#3a4152)', paddingBottom: 8 } },
                editP.source !== 'dir'
                  ? h('button', {
                      className: 'qqs-btn',
                      onClick: function () { activeEditTabRef.current = 'tools'; setEditTab('tools') },
                      style: editTab === 'tools' ? { background: 'var(--qqs-primary-bg,#7c6cf01a)', borderColor: '#7c6cf0', color: 'var(--qqs-primary-fg,#6b5ae6)', fontWeight: 700 } : {},
                    }, '🔧 工具集与组成' + (stats.total > 0 ? ' (' + stats.total + ')' : '') + (brokenLeafCount > 0 ? ' · 🔴' + brokenLeafCount : ''))
                  : null,
                h('button', {
                  className: 'qqs-btn',
                  onClick: function () { activeEditTabRef.current = 'persona'; setEditTab('persona') },
                  style: editTab === 'persona' ? { background: 'var(--qqs-primary-bg,#7c6cf01a)', borderColor: '#7c6cf0', color: 'var(--qqs-primary-fg,#6b5ae6)', fontWeight: 700 } : {},
                }, '📝 人格正文'),
                h('div', { style: { flex: 1 } }),
                editTab === 'tools' && editP.source !== 'dir'
                  ? h('button', { className: 'qqs-btn', disabled: inspectLoading || editBusy || syncApplyBusy, onClick: function () { fetchInspect(editP.id, false) }, style: { padding: '3px 10px', fontSize: 'var(--qqs-fs-sm,12px)' } }, inspectLoading ? '刷新中…' : '🔄 刷新诊断')
                  : null),

              editTab === 'tools'
                ? h('div', { style: { flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8, paddingRight: 2 } },
                    inspectLoading && !inspectData
                      ? h('p', { style: { textAlign: 'center', padding: '24px 0', color: 'var(--qqs-text2,#888)' } }, '⏳ 正在向宿主读取工具集与加载诊断…')
                      : null,
                    inspectData ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                      // 统计与一键操作工具栏
                      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', padding: '8px 10px', borderRadius: 10, background: 'var(--qqs-toolbar,rgba(128,128,128,.08))', border: '1px solid var(--qqs-border,#3a4152)' } },
                        h('span', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: 'var(--qqs-text2,#888)' } },
                          '共 ' + stats.total + ' 项 · 🟢 ' + stats.active + ' 正常' + (stats.failed > 0 ? ' · 🔴 ' + stats.failed + ' 失效' : '') + (stats.pending > 0 ? ' · ⏳ ' + stats.pending + ' 待依赖' : '') + (stats.disabled > 0 ? ' · ⚪ ' + stats.disabled + ' 停用' : '') + (stats.conditional > 0 ? ' · 🟡 ' + stats.conditional + ' 条件' : '')),
                        h('div', { style: { flex: 1 } }),
                        canEditTools && brokenLeafCount > 0
                          ? h('button', {
                              className: 'qqs-btn',
                              disabled: toolsLocked,
                              onClick: function () { deleteToolRows([], { pruneBroken: true }) },
                              style: { borderColor: '#e03131', background: '#e03131', color: '#fff', fontWeight: 700, padding: '4px 10px', fontSize: 'var(--qqs-fs-sm,12px)' },
                            }, '🧹 一键剔除失效工具 (' + brokenLeafCount + ')')
                          : null,
                        canEditTools && srcPresets.length > 0
                          ? h('button', {
                              className: 'qqs-btn',
                              disabled: toolsLocked,
                              onClick: function () { setToolPanel(toolPanel === 'sync' ? '' : 'sync') },
                              style: { borderColor: '#1971c2', color: toolPanel === 'sync' ? '#fff' : '#1971c2', background: toolPanel === 'sync' ? '#1971c2' : undefined, fontWeight: 700, padding: '4px 10px', fontSize: 'var(--qqs-fs-sm,12px)' },
                            }, '🔄 同步官方模式工具集')
                          : null,
                        canEditTools && srcPresets.length > 0
                          ? h('button', {
                              className: 'qqs-btn',
                              disabled: toolsLocked,
                              onClick: function () { setToolPanel(toolPanel === 'add' ? '' : 'add') },
                              style: { borderColor: '#2b8a3e', color: toolPanel === 'add' ? '#fff' : '#2b8a3e', background: toolPanel === 'add' ? '#2b8a3e' : undefined, padding: '4px 10px', fontSize: 'var(--qqs-fs-sm,12px)' },
                            }, '➕ 从官方添加工具')
                          : null),

                      inspectStale
                        ? h('div', { style: { padding: '6px 10px', borderRadius: 8, background: 'rgba(240,140,0,.12)', border: '1px solid rgba(240,140,0,.35)', fontSize: 'var(--qqs-fs-xs,11px)', color: '#d9480f' } },
                            '⏳ 工具列表已修改，正在重新拉取最新条目索引，完成后自动解锁行内操作…')
                        : null,

                      // 只读提示（内置预设）
                      !canEditTools
                        ? h('div', { style: { padding: '7px 10px', borderRadius: 8, background: 'rgba(25,113,194,.10)', border: '1px solid rgba(25,113,194,.3)', fontSize: 'var(--qqs-fs-sm,12px)', color: 'var(--qqs-text,#1f2329)' } },
                            '🔒 当前为宿主内置只读预设，可查看全部工具组成；如需删改或同步工具，请先点卡片上的「复制」生成自定义预设后再编辑。')
                        : null,

                      // 失效诊断高亮区（对应官方红字报错）
                      inspectData.broken
                        ? h('div', { style: { padding: '8px 10px', borderRadius: 8, background: 'rgba(224,49,49,.09)', border: '1px solid rgba(224,49,49,.35)', color: '#c92a2a', fontSize: 'var(--qqs-fs-sm,12px)' } },
                            h('div', { style: { fontWeight: 700, marginBottom: 4 } }, '🔴 宿主加载失败诊断（共 ' + Math.max(failedBannerRows.length, 1) + ' 项异常）：'),
                            h('pre', { style: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-all', fontFamily: 'ui-monospace,Consolas,monospace', fontSize: 'var(--qqs-fs-xs,11px)', lineHeight: 1.45 } }, inspectData.broken))
                        : null,

                      // 面板 A：一键同步官方模式工具集（带 Diff 预览）
                      toolPanel === 'sync' && canEditTools
                        ? h('div', { style: { padding: '10px 12px', borderRadius: 10, border: '1.5px solid #1971c288', background: 'rgba(25,113,194,.06)', display: 'flex', flexDirection: 'column', gap: 8 } },
                            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                              h('b', { style: { fontSize: 'var(--qqs-fs-md,13px)' } }, '🔄 同步官方模式工具集'),
                              h('select', { className: 'qqs-inp', disabled: syncApplyBusy, value: syncSrc, onChange: function (e) { setSyncSrc(e.target.value) }, style: { padding: '4px 8px' } },
                                srcPresets.map(function (sp) {
                                  return h('option', { key: sp.id, value: sp.id }, (sp.builtIn ? '[官方] ' : '[自定义] ') + sp.name + ' (' + sp.id + ')')
                                })),
                              h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 'var(--qqs-fs-sm,12px)', cursor: syncApplyBusy ? 'default' : 'pointer' } },
                                h('input', { type: 'checkbox', className: 'qqs-cb', disabled: syncApplyBusy, checked: syncKeepCustom, onChange: function (e) { setSyncKeepCustom(e.target.checked) } }),
                                '保留非官方第三方插件')),
                            h('div', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: '#2b8a3e' } }, '✅ 同步时会自动 100% 保留你原本的预设 ID、显示名与「persona 人设正文」，只把工具集骨架更新为当前 DSH 版本的最新官方模式。'),
                            syncPreviewBusy && !syncDiff
                              ? h('div', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: 'var(--qqs-text2,#888)' } }, '⏳ 正在计算差异预览…')
                              : (syncDiff
                                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, fontSize: 'var(--qqs-fs-xs,11px)', background: 'var(--qqs-card,#fff)', border: '1px solid var(--qqs-border,#d0d5dd)', borderRadius: 8, padding: '8px 10px' } },
                                      h('div', { style: { fontWeight: 700 } },
                                        '变更预览：',
                                        h('span', { style: { color: '#2b8a3e', marginRight: 8 } }, '+ 新增 ' + syncDiff.added.length + ' 项'),
                                        h('span', { style: { color: '#e03131', marginRight: 8 } }, '- 移除 ' + syncDiff.removed.length + ' 项'),
                                        h('span', { style: { color: 'var(--qqs-text2,#666)', marginRight: 8 } }, '= 保留 ' + syncDiff.kept.length + ' 项'),
                                        syncDiff.keptCustom && syncDiff.keptCustom.length > 0 ? h('span', { style: { color: '#6741d9' } }, '🧩 保留自定义 ' + syncDiff.keptCustom.length + ' 项') : null),
                                      syncDiff.removed.length > 0
                                        ? h('div', { style: { color: '#c92a2a' } }, '将移除：' + syncDiff.removed.map(function (x) { return x.id }).join('、'))
                                        : null,
                                      syncDiff.added.length > 0
                                        ? h('div', { style: { color: '#2b8a3e' } }, '将新增：' + syncDiff.added.map(function (x) { return x.id }).join('、'))
                                        : null,
                                      syncDiff.keptCustom && syncDiff.keptCustom.length > 0
                                        ? h('div', { style: { color: '#6741d9' } }, '保留第三方：' + syncDiff.keptCustom.map(function (x) { return x.id }).join('、'))
                                        : null)
                                  : null),
                            h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end' } },
                              h('button', { className: 'qqs-btn', disabled: syncApplyBusy, onClick: function () { setToolPanel(''); setSyncDiff(null) } }, '取消'),
                              h('button', { className: 'qqs-btn', disabled: syncApplyBusy || syncPreviewBusy || editBusy || inspectStale || !syncDiff, onClick: applyOfficialSync, style: { borderColor: '#1971c2', background: '#1971c2', color: '#fff', fontWeight: 700 } }, syncApplyBusy ? '同步中…' : '✅ 确认同步并热重载')))
                        : null,

                      // 面板 B：从官方模式按需添加单个/多个工具
                      toolPanel === 'add' && canEditTools
                        ? h('div', { style: { padding: '10px 12px', borderRadius: 10, border: '1.5px solid #2b8a3e88', background: 'rgba(43,138,62,.05)', display: 'flex', flexDirection: 'column', gap: 8 } },
                            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                              h('b', { style: { fontSize: 'var(--qqs-fs-md,13px)' } }, '➕ 从其他模式挑选工具加入当前预设'),
                              h('select', { className: 'qqs-inp', disabled: editBusy || syncApplyBusy, value: addSrc, onChange: function (e) { setAddSrc(e.target.value) }, style: { padding: '4px 8px' } },
                                srcPresets.map(function (sp) {
                                  return h('option', { key: sp.id, value: sp.id }, (sp.builtIn ? '[官方] ' : '[自定义] ') + sp.name + ' (' + sp.id + ')')
                                }))),
                            addLoading
                              ? h('div', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: 'var(--qqs-text2,#888)' } }, '⏳ 正在读取源模式工具列表…')
                              : h('div', { style: { maxHeight: 200, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4, background: 'var(--qqs-card,#fff)', border: '1px solid var(--qqs-border,#d0d5dd)', borderRadius: 8, padding: 6 } },
                                  addRows.filter(function (r) { return !r.isPersona }).map(function (r) {
                                    var exists = !!(existingPathMap[r.path] || (r.id && existingIdMap[r.id]))
                                    return h('label', {
                                      key: r.path,
                                      style: {
                                        display: 'flex', alignItems: 'center', gap: 8, padding: '3px 6px', borderRadius: 6,
                                        paddingLeft: 6 + (r.depth * 18),
                                        opacity: exists ? 0.55 : 1,
                                        cursor: exists ? 'default' : 'pointer',
                                        fontSize: 'var(--qqs-fs-sm,12px)',
                                      },
                                    },
                                      h('input', {
                                        type: 'checkbox',
                                        className: 'qqs-cb',
                                        disabled: exists || editBusy || syncApplyBusy,
                                        checked: !!addPicked[r.path],
                                        onChange: function (e) {
                                          var ck = e.target.checked
                                          setAddPicked(function (prev) { var n = Object.assign({}, prev); n[r.path] = ck; return n })
                                        },
                                      }),
                                      h('b', { style: { fontFamily: 'ui-monospace,Consolas,monospace' } }, (r.group ? '📦 ' : '') + r.id),
                                      h('span', { style: { color: 'var(--qqs-text2,#777)', fontFamily: 'ui-monospace,Consolas,monospace', fontSize: 'var(--qqs-fs-xs,11px)' } }, r.moduleName),
                                      exists ? h('span', { style: { marginLeft: 'auto', fontSize: 'var(--qqs-fs-xs,10px)', color: '#868e96' } }, '已有') : null)
                                  })),
                            h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end' } },
                              h('button', { className: 'qqs-btn', disabled: editBusy || syncApplyBusy, onClick: function () { setToolPanel(''); setAddPicked({}) } }, '取消'),
                              h('button', { className: 'qqs-btn', disabled: toolsLocked || addPickedCount === 0, onClick: applyAddFromSource, style: { borderColor: '#2b8a3e', background: '#2b8a3e', color: '#fff', fontWeight: 700 } }, editBusy ? '添加中…' : '➕ 加入选中 (' + addPickedCount + ')')))
                        : null,

                      // 筛选与搜索条
                      h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                        h('button', { className: 'qqs-btn', onClick: function () { setInspectFilter('all') }, style: Object.assign({ padding: '2px 9px', fontSize: 'var(--qqs-fs-xs,11px)' }, inspectFilter === 'all' ? { borderColor: '#7c6cf0', color: '#6b5ae6', fontWeight: 700 } : {}) }, '全部 (' + rowsAll.length + ')'),
                        h('button', { className: 'qqs-btn', onClick: function () { setInspectFilter('failed') }, style: Object.assign({ padding: '2px 9px', fontSize: 'var(--qqs-fs-xs,11px)' }, inspectFilter === 'failed' ? { borderColor: '#e03131', color: '#e03131', fontWeight: 700 } : {}) }, '仅失效 (' + failedBannerRows.length + ')'),
                        h('button', { className: 'qqs-btn', onClick: function () { setInspectFilter('disabled') }, style: Object.assign({ padding: '2px 9px', fontSize: 'var(--qqs-fs-xs,11px)' }, inspectFilter === 'disabled' ? { borderColor: '#868e96', fontWeight: 700 } : {}) }, '已停用 (' + stats.disabled + ')'),
                        h('input', { className: 'qqs-inp', value: inspectQuery, onChange: function (e) { setInspectQuery(e.target.value) }, placeholder: '搜索工具 id / 包名 / 报错…', style: { flex: 1, minWidth: 160, padding: '3px 8px', fontSize: 'var(--qqs-fs-xs,11px)' } })),

                      // 逐条工具清单
                      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
                        filteredRows.length === 0
                          ? h('div', { style: { textAlign: 'center', padding: '18px 0', color: 'var(--qqs-text2,#888)', fontSize: 'var(--qqs-fs-sm,12px)' } }, '没有匹配的工具条目')
                          : filteredRows.map(function (row) {
                              var sm = statusMeta[row.status] || statusMeta.unknown
                              var isFail = row.status === 'failed' || (row.status === 'pending' && !!row.error)
                              return h('div', {
                                key: row.path,
                                style: {
                                  display: 'flex',
                                  flexDirection: 'column',
                                  gap: 3,
                                  padding: '6px 10px',
                                  marginLeft: row.depth * 18,
                                  borderRadius: 8,
                                  border: isFail ? '1px solid rgba(224,49,49,.45)' : '1px solid var(--qqs-border-light,#e2e5ea)',
                                  borderLeft: isFail ? '3.5px solid #e03131' : (row.group ? '3.5px solid #7c6cf0' : undefined),
                                  background: isFail ? 'rgba(224,49,49,.06)' : (row.group ? 'rgba(124,108,240,.05)' : 'var(--qqs-card-hi,rgba(128,128,128,.04))'),
                                },
                              },
                                h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                                  h('span', { style: { fontSize: 'var(--qqs-fs-xs,10px)', padding: '1px 6px', borderRadius: 8, background: sm.bg, color: sm.fg, fontWeight: 700, whiteSpace: 'nowrap' } }, sm.icon + ' ' + sm.label),
                                  h('span', { style: { fontWeight: 700, fontFamily: 'ui-monospace,Consolas,monospace', fontSize: 'var(--qqs-fs-sm,12px)' } }, (row.group ? '📦 ' : '') + row.id),
                                  h('span', { style: { fontFamily: 'ui-monospace,Consolas,monospace', fontSize: 'var(--qqs-fs-xs,11px)', color: 'var(--qqs-text2,#777)', wordBreak: 'break-all' } }, row.moduleName),
                                  row.isPersona ? h('span', { style: { fontSize: 'var(--qqs-fs-xs,10px)', padding: '1px 6px', borderRadius: 8, background: 'rgba(124,108,240,.14)', color: '#6b5ae6', fontWeight: 700 } }, '人设保护') : null,
                                  h('div', { style: { flex: 1 } }),
                                  row.canToggle
                                    ? h('button', {
                                        className: 'qqs-btn',
                                        disabled: toolsLocked,
                                        onClick: function () { toggleToolRow(row) },
                                        style: { padding: '1px 8px', fontSize: 'var(--qqs-fs-xs,11px)' },
                                      }, row.disabledState === 'disabled' ? '启用' : (row.disabledState === 'conditional' ? '强制停用' : '停用'))
                                    : null,
                                  row.canDelete
                                    ? h('button', {
                                        className: 'qqs-btn',
                                        disabled: toolsLocked,
                                        onClick: function () { deleteToolRows([row.path]) },
                                        style: { padding: '1px 8px', fontSize: 'var(--qqs-fs-xs,11px)', borderColor: '#e0313166', color: '#e03131' },
                                      }, '🗑️ 删除')
                                    : null),
                                row.condition
                                  ? h('div', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: '#d9480f', fontFamily: 'ui-monospace,Consolas,monospace', paddingLeft: 4 } }, '条件禁用: !!js ' + row.condition)
                                  : null,
                                row.error
                                  ? h('div', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: '#c92a2a', fontFamily: 'ui-monospace,Consolas,monospace', paddingLeft: 4, whiteSpace: 'pre-wrap', wordBreak: 'break-all' } }, '报错: ' + row.error)
                                  : null)
                            }))) : null)
                : h('div', { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } },
                    h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', margin: '2px 0 6px', flexWrap: 'wrap' } },
                      h('label', { style: { fontSize: 'var(--qqs-fs-md,13px)' } }, '文件: '),
                      h('select', { className: 'qqs-inp', style: { padding: '4px 8px', color: 'var(--qqs-text,#1f2329)', maxWidth: 360 }, value: editFile, onChange: function (e) { pickEditFile(e.target.value) } },
                        editFiles.map(function (fl) { return h('option', { key: fl.name, value: fl.name }, fl.name + ' (' + Math.max(1, Math.ceil(fl.size / 1024)) + 'KB)') })),
                      h('span', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: editP.writable === false ? V2('var(--qqs-warn)', '#ffa94d') : V2('var(--qqs-success)', '#7fd8a8') } }, editP.writable === false ? '🔒 只读(内置预设, 请先复制一份再改)' : (editP.writable ? '✅ 可编辑(你的副本)' : '⏳ 读取权限中…'))),
                    h('p', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: V2('var(--qqs-text3)', '#9fb0c9'), margin: '2px 0 6px' } }, '提示: 这里直接编辑该预设的 persona 人设正文；保存前自动备份 cordis.patch.yml，热重载生效。'),
                    h('textarea', { className: 'qqs-inp', style: { width: '100%', boxSizing: 'border-box', flex: 1, minHeight: 300, fontFamily: 'ui-monospace,Consolas,monospace', fontSize: 'var(--qqs-fs-sm,12px)', lineHeight: 1.5, color: 'var(--qqs-text,#1f2329)', whiteSpace: 'pre', resize: 'vertical', background: V2('var(--qqs-input, var(--qqs-card-solid, #fff))', '#fff') }, value: editContent, readOnly: editP.writable === false, spellCheck: false, onChange: function (e) { setEditContent(e.target.value) } })),

              (editMsg ? h('p', { style: { fontSize: 'var(--qqs-fs-sm,12px)', color: editMsg.indexOf('✅') === 0 || editMsg.indexOf('🟢') === 0 ? '#2b8a3e' : V2('var(--qqs-warn)', '#ffa94d'), margin: '6px 0 2px', fontWeight: 600 } }, editMsg) : null),
              h('div', { className: 'qqs-modal-foot', style: { textAlign: 'right', marginTop: 8 } },
                h('button', { className: 'qqs-btn', disabled: editBusy || syncApplyBusy, onClick: closePresetEditor, style: { marginRight: 8 } }, '关闭'),
                (editTab === 'persona' && editP.writable !== false
                  ? h('button', { className: 'qqs-btn', onClick: saveEditFile, disabled: editBusy || syncApplyBusy || editP.writable === undefined, style: { borderColor: '#2f9e4499', color: 'var(--qqs-text,#171a21)' } }, editBusy ? '保存中…' : '💾 保存人设')
                  : null))))
        })()
        : null,
        bind ? h('div', { style: { position: 'fixed', inset: 0, background: V2('var(--qqs-overlay,#0009)', '#000c'), zIndex: 999, display: 'flex', alignItems: 'center', justifyContent: 'center' } },
          h('div', { className: 'qqs-modal', style: { background: V2('var(--qqs-panel)', '#22252e'), color: V2('var(--qqs-text)', '#e8e8e8'), borderRadius: 12, padding: 14, maxWidth: 620, width: '94%' }, onClick: function (e) { e.stopPropagation() } },
            QQS_V2 ? h('div', { className: 'qqs-modal-head' },
              h('h3', { style: { margin: 0 } }, bind.status === 'error' ? '绑定失败' : '扫码绑定 QQ 机器人'),
              h('button', { type: 'button', className: 'qqs-modal-x', onClick: cancelBind, 'aria-label': '关闭' }, '✕'))
              : h('h3', { style: { marginTop: 0 } }, bind.status === 'error' ? '绑定失败' : '扫码绑定 QQ 机器人'),
            bind.status === 'error'
              ? h('p', { style: { color: V2('var(--qqs-warn)', '#ffa94d') } }, '失败: ' + (bind.error || '未知'))
              : h('div', null,
                h('p', { style: { fontSize: 'var(--qqs-fs-md,13px)', color: V2('var(--qqs-text2)', '#cfd3dc') } }, '这个授权页只认「手机 QQ」打开(终端启动时是拿手机扫屏幕上的码 = 同一个链接)。请照做:'),
                h('ol', { style: { fontSize: 'var(--qqs-fs-md,13px)', color: V2('var(--qqs-text2)', '#cfd3dc'), margin: '4px 0 8px', paddingLeft: 20 } },
                  h('li', null, '点「复制链接」，把链接发到手机 QQ(如发给"文件传输助手")'),
                  h('li', null, '在手机 QQ 里点开链接，按页面提示完成机器人绑定(没有第二个机器人，就在页面里选/建一个)'),
                  h('li', null, '完成后本页自动收到并填好 AppID/AppSecret')),
                h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', background: V2('var(--qqs-card-solid)', '#ffffff12'), border: '1px solid ' + V2('var(--qqs-border)', '#ffffff26'), borderRadius: 8, padding: '6px 8px' } },
                  h('span', { style: { flex: 1, fontSize: 'var(--qqs-fs-xs,11px)', color: V2('var(--qqs-text3)', '#9fb0c9'), wordBreak: 'break-all', maxHeight: 60, overflow: 'auto' } }, bind.url),
                  h('button', { className: 'qqs-btn', onClick: function () { try { navigator.clipboard.writeText(bind.url).then(function () { setBind(function (o) { return o ? Object.assign({}, o, { copied: true }) : o }) }).catch(function () {}) } catch (e) {} } }, bind.copied ? '已复制 ✓' : '复制链接')),
                h('p', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: V2('var(--qqs-text3)', '#8a97ad') } }, '提示: 二维码内容就是这个链接——手机 QQ 扫电脑屏的码 = 在手机 QQ 里点开它, 效果相同。等待中…(过期会自动刷新, 重新复制最新链接即可)')),
            h('div', { className: 'qqs-modal-foot', style: { textAlign: 'right', marginTop: 8 } },
              h('button', { className: 'qqs-btn', onClick: cancelBind }, '取消绑定')))) : null,
        msg ? h('p', { style: { fontSize: 'var(--qqs-fs-md,13px)', color: '#1d7a31', fontWeight: 600 } }, msg) : null,
        props && props.close ? h('button', { className: 'qqs-btn', onClick: props.close, style: { float: 'right', marginTop: 6 } }, '完成') : null)
    }

var QQS_CSS = ".qqs-btn{font:inherit;color:var(--qqs-text,#1f2329);background:var(--qqs-card,#fff);border:1px solid var(--qqs-border,#d0d5dd);border-radius:9px;padding:5px 13px;cursor:pointer;transition:all .15s}.qqs-btn:hover{background:var(--qqs-card-hi,#fafafa);border-color:#7c6cf0;color:#7c6cf0}.qqs-btn:active{transform:translateY(1px)}.qqs-inp,.qqs-area{font:inherit;color:var(--qqs-text,#1f2329);background:var(--qqs-input,#fff);border:1px solid var(--qqs-border,#d0d5dd);border-radius:9px;padding:5px 10px;outline:none;transition:border-color .15s}.qqs-inp::placeholder,.qqs-area::placeholder{color:var(--qqs-text3,#9aa1ab)}.qqs-inp:focus,.qqs-area:focus{border-color:#7c6cf0;box-shadow:0 0 0 2px #7c6cf033}.qqs-cb{accent-color:#7c6cf0;width:15px;height:15px}.qqs-card{transition:box-shadow .15s,border-color .15s}.qqs-card:hover{box-shadow:0 2px 10px #0002}.qqs-panel{background:var(--qqs-panel,#fff);border:1px solid var(--qqs-border,#e2e5ea);border-radius:16px;padding:16px;box-shadow:0 10px 34px #0002;color:var(--qqs-text,#1f2329)}.qqs-toolbar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;background:var(--qqs-toolbar,#f7f8fa);border:1px solid var(--qqs-border,#e2e5ea);border-radius:12px;padding:8px 10px;margin-bottom:10px}.qqs-modal{background:var(--qqs-panel,#fff);color:var(--qqs-text,#1f2329)}"
var QQS_THEME_CSS = [
  // ① 亮色 token（默认）
  'body{',
  '--qqs-card:#ffffff;--qqs-card-hi:#fafafa;--qqs-card-solid:#f4f5f8;',
  '--qqs-border:#e2e5ea;--qqs-border-light:#eef0f3;',
  '--qqs-text:#1f2329;--qqs-text2:#4e5560;--qqs-text3:#8a919c;',
  '--qqs-panel:#ffffff;--qqs-toolbar:#f7f8fa;--qqs-input:#ffffff;',
  '--qqs-dock-panel:#ffffff;--qqs-dock-body:#f5f6f8;--qqs-bubble-in:#ffffff;',
  '--qqs-primary-bg:#7c6cf01a;--qqs-primary-border:#7c6cf04d;--qqs-primary-fg:#6b5ae6;--qqs-warn-bg:#fff5f0;',
  '--qqs-preset-bg:#eef4ff;--qqs-preset-border:#c7dbff;',
  '}',
  // ② 暗色 token（宿主 ThemePresenter 在 scheme===dark 时给 body 加属性）
  'body[data-ds-dark-theme]{',
  '--qqs-card:#232834;--qqs-card-hi:#2b3140;--qqs-card-solid:#2a3040;',
  '--qqs-border:#3a4152;--qqs-border-light:#333a49;',
  '--qqs-text:#e8eaf0;--qqs-text2:#c3cad6;--qqs-text3:#a3abb9;',
  '--qqs-panel:#232834;--qqs-toolbar:#272d3a;--qqs-input:#2b3140;',
  '--qqs-dock-panel:#232834;--qqs-dock-body:#1e232e;--qqs-bubble-in:#2b3140;',
  '--qqs-primary-bg:#7c6cf033;--qqs-primary-border:#7c6cf080;--qqs-primary-fg:#ffffff;--qqs-warn-bg:#3a2a20;',
  '--qqs-preset-bg:#1e2b3f;--qqs-preset-border:#2f4463;',
  '}',
  // ③ 独立规则（★不能写进上面的 body{} 里，否则整块 CSS 解析失败）
  '.qqs-panel,.qqs-toolbar,.qqs-modal,.qqs-card{color:var(--qqs-text,#1f2329)}',
  'body[data-ds-dark-theme] .qqs-panel,body[data-ds-dark-theme] .qqs-toolbar,body[data-ds-dark-theme] .qqs-modal,body[data-ds-dark-theme] .qqs-card{color:var(--qqs-text,#e8eaf0)}',
].join('')

// ── UI v2 样式层（2026-12-13 feat/ui-polish P0）──
//   只在 QQS_V2 为真时注入，并始终挪到 <head> 最后（ensureV2Css），靠「同优先级后写者胜」覆盖 v1。
//   v1 的 QQS_CSS / DOCK_CSS / DOCK_CSS2 / AP_FLOAT_CSS 原样保留 ⇒ localStorage qqs-ui-v2=0 即回退。
//   ★ 每条规则独立一个数组项；属性选择器里只用双引号（外层是 JS 单引号串）。
var QQS_V2_CSS = [
  // ① token：品牌色统一 #6b5ae6（hover #5b4bd6 / active #4f40c4）；语义色；字号；触控尺寸
  'body{--qqs-primary:#6b5ae6;--qqs-primary-hover:#5b4bd6;--qqs-primary-active:#4f40c4;--qqs-on-primary:#fff;',
  '--qqs-primary-fg:#5b4bd6;--qqs-primary-bg:#6b5ae614;--qqs-primary-border:#6b5ae640;',
  '--qqs-danger:#d93a3f;--qqs-danger-bg:#d93a3f12;--qqs-danger-border:#d93a3f40;',
  '--qqs-success:#1a8a45;--qqs-success-bg:#1a8a4512;--qqs-success-border:#1a8a4540;',
  '--qqs-warn:#b86200;--qqs-warn-bg:#d9770614;--qqs-warn-border:#d9770640;',
  '--qqs-text3:#6b7280;--qqs-chat-bg:#f5f6f8;--qqs-scroll:#d3d7dd;--qqs-link:#1a66d6;',
  '--qqs-file-bg:#f0f6ff;--qqs-file-border:#cfe0fa;--qqs-file-fg:#2b6bd8;--qqs-at-hover:#eef3ff;',
  '--qqs-fs-xs:12px;--qqs-fs-sm:12.5px;--qqs-fs-md:13px;--qqs-fs-lg:15px;--qqs-fs-xl:18px;--qqs-hit:30px;--qqs-r-md:10px;--qqs-pad-page:14px 16px;--qqs-pad-card:10px 14px;',
  '--qqs-focus:0 0 0 3px #6b5ae640;--qqs-shadow-2:0 12px 40px rgba(42,30,122,.18);--qqs-overlay:#0009;--qqs-switch-off:#c9ced6}',
  'body[data-ds-dark-theme]{--qqs-primary-fg:#b4a9ff;--qqs-primary-bg:#6b5ae633;--qqs-primary-border:#6b5ae6a6;',
  '--qqs-danger:#ff6b6f;--qqs-danger-bg:#ff6b6f1f;--qqs-danger-border:#ff6b6f55;',
  '--qqs-success:#4cc77f;--qqs-success-bg:#4cc77f1f;--qqs-success-border:#4cc77f55;',
  '--qqs-warn:#f0a44b;--qqs-warn-bg:#f0a44b1f;--qqs-warn-border:#f0a44b55;',
  '--qqs-text3:#9aa3b2;--qqs-chat-bg:#1b2029;--qqs-scroll:#3a4152;--qqs-link:#7cb4ff;',
  '--qqs-file-bg:#1e2b3f;--qqs-file-border:#2f4463;--qqs-file-fg:#8ab8ff;--qqs-at-hover:#2b3140;',
  '--qqs-focus:0 0 0 3px #6b5ae680;--qqs-shadow-2:0 12px 40px rgba(0,0,0,.55);--qqs-overlay:#000b;--qqs-switch-off:#4a5163}',
  '@media (pointer:coarse){body{--qqs-fs-xs:13px;--qqs-fs-sm:13px;--qqs-fs-md:14px;--qqs-fs-lg:16px;--qqs-fs-xl:19px;--qqs-hit:44px}}',
  '@media (max-width:599px){body{--qqs-pad-page:10px 10px;--qqs-pad-card:10px 12px}}',

  // ② 通用控件：品牌色 + 焦点环（鼠标端尺寸不变）
  '.qqs-btn:focus-visible{outline:none;box-shadow:var(--qqs-focus)}',
  '.qqs-btn:active{background:var(--qqs-primary-bg)}',
  '.qqs-inp:focus,.qqs-area:focus{border-color:var(--qqs-primary);box-shadow:var(--qqs-focus)}',
  '.qqs-cb,input[type=checkbox].qqs-inp,input[type=radio].qqs-inp{accent-color:var(--qqs-primary)}',
  '@media (hover:hover){.qqs-btn:hover{border-color:var(--qqs-primary);color:var(--qqs-primary-fg)}}',
  // 触控端点过不粘住悬停色
  '@media (hover:none){.qqs-btn:hover{background:var(--qqs-card);border-color:var(--qqs-border);color:var(--qqs-text)}.qqs-card:hover{box-shadow:none}#qqs-dock-ball:hover{transform:none}}',

  // ③ dock 面板：覆盖 DOCK_CSS 里写死的亮色
  '#qqs-dock-ball{background:linear-gradient(160deg,#7a6cf0,#5b4bd6)}',
  '#qqs-dock-panel{background:var(--qqs-dock-panel);border-color:var(--qqs-primary-border);box-shadow:var(--qqs-shadow-2);color:var(--qqs-text)}',
  '#qqs-dock-panel .dk-h{background:linear-gradient(90deg,var(--qqs-primary-bg),transparent);color:var(--qqs-primary-fg);border-bottom-color:var(--qqs-border-light)}',
  '#qqs-dock-panel .dk-b{color:var(--qqs-text)}',
  '#qqs-dock-panel .dk-tab{border-bottom-color:var(--qqs-border)}',
  '#qqs-dock-panel .dk-tab button{color:var(--qqs-text2)}',
  '#qqs-dock-panel .dk-tab button.on{color:var(--qqs-primary-fg);border-bottom-color:var(--qqs-primary)}',
  '#qqs-dock-panel.dk-full .dk-tab{background:var(--qqs-dock-panel)}',
  '#qqs-dock-panel select.qqs-sel,#qqs-dock-panel input.qqs-txt,#qqs-dock-panel textarea.qqs-txt{color:var(--qqs-text);background:var(--qqs-input);border-color:var(--qqs-border)}',
  '#qqs-dock-panel select.qqs-sel:focus,#qqs-dock-panel input.qqs-txt:focus,#qqs-dock-panel textarea.qqs-txt:focus{border-color:var(--qqs-primary);box-shadow:var(--qqs-focus)}',
  '#qqs-dock-panel input,#qqs-dock-panel select,#qqs-dock-panel textarea{accent-color:var(--qqs-primary)}',
  '#qqs-dock-panel .dk-btn{background:var(--qqs-primary-bg);color:var(--qqs-primary-fg);border-color:var(--qqs-primary-border)}',
  '#qqs-dock-panel .dk-btn.ok{background:var(--qqs-success-bg);color:var(--qqs-success);border-color:var(--qqs-success-border)}',
  '#qqs-dock-panel .dk-btn.no{background:var(--qqs-danger-bg);color:var(--qqs-danger);border-color:var(--qqs-danger-border)}',
  '#qqs-dock-panel .dk-msg,#qqs-dock-panel .dk-empty{color:var(--qqs-text3)}',
  '#qqs-dock-panel .dk-list{border-color:var(--qqs-border-light);background:var(--qqs-card)}',
  '#qqs-dock-panel .dk-item{border-bottom-color:var(--qqs-border-light)}',
  // DOCK_CSS2：聊天区 / 输入框 / @ 弹层
  '#qqs-dock-panel .dk-chat-box{background:var(--qqs-chat-bg);border-color:var(--qqs-border-light)}',
  '#qqs-dock-panel .dk-chat-box::-webkit-scrollbar-thumb{background:var(--qqs-scroll)}',
  '#qqs-dock-panel .dk-cmeta,#qqs-dock-panel .dk-chat-top,#qqs-dock-panel .dk-chat-bottom,#qqs-dock-panel .dk-at-empty{color:var(--qqs-text3)}',
  '#qqs-dock-panel .dk-cbubble a.dk-link{color:var(--qqs-link)}',
  '#qqs-dock-panel .dk-crow.out .dk-cbubble a.dk-link{color:#eaf3ff}',
  '#qqs-dock-panel .dk-crow.in .dk-cbubble{background:var(--qqs-bubble-in);border-color:var(--qqs-border);color:var(--qqs-text)}',
  '#qqs-dock-panel .dk-file,#qqs-dock-panel .dk-file:hover{background:var(--qqs-file-bg);border-color:var(--qqs-file-border);color:var(--qqs-file-fg)}',
  '#qqs-dock-panel .dk-ctag{color:var(--qqs-file-fg);background:var(--qqs-file-bg);border-color:var(--qqs-file-border)}',
  '#qqs-dock-panel .dk-composer{border-color:var(--qqs-border);background:var(--qqs-input)}',
  '#qqs-dock-panel .dk-composer textarea{color:var(--qqs-text)}',
  '#qqs-dock-panel .dk-at-pop{background:var(--qqs-panel);border-color:var(--qqs-border)}',
  '#qqs-dock-panel .dk-at-item{color:var(--qqs-text)}',
  '#qqs-dock-panel .dk-at-item.on,#qqs-dock-panel .dk-at-item:hover{background:var(--qqs-at-hover);color:var(--qqs-primary-fg)}',

  // ④ 审批/提问浮层：覆盖 AP_FLOAT_CSS
  '#qqs-ap-float{background:var(--qqs-panel);border-color:var(--qqs-primary-border);box-shadow:var(--qqs-shadow-2);color:var(--qqs-text)}',
  '#qqs-ap-float .ap-h{background:linear-gradient(90deg,var(--qqs-primary-bg),transparent);color:var(--qqs-primary-fg);border-bottom-color:var(--qqs-border-light)}',
  '#qqs-ap-float .ap-b{color:var(--qqs-text)}',
  '#qqs-ap-float .ap-b .ap-r{color:var(--qqs-text2)}',
  '#qqs-ap-float .ap-ok{background:var(--qqs-success-bg);color:var(--qqs-success);border-color:var(--qqs-success-border)!important}',
  '#qqs-ap-float .ap-no{background:var(--qqs-danger-bg);color:var(--qqs-danger);border-color:var(--qqs-danger-border)!important}',
  '#qqs-ap-float .qs-opt{background:var(--qqs-primary-bg);color:var(--qqs-primary-fg);border-color:var(--qqs-primary-border)!important}',
  '#qqs-ap-float .ap-c,#qqs-ap-float .ap-done{color:var(--qqs-text3)}',

  // ⑤ 暗色兜底：dock/浮层里 innerHTML 拼出来的内联灰字/浅底（原样字面量，按字串匹配）
  //   P1 codemod 把这些字面量换成 var() 后即可删除本段。
  'body[data-ds-dark-theme] #qqs-dock-panel [style*="color:#333"],body[data-ds-dark-theme] #qqs-dock-panel [style*="color:#343a40"],body[data-ds-dark-theme] #qqs-dock-panel [style*="color:#495057"]{color:var(--qqs-text)!important}',
  'body[data-ds-dark-theme] #qqs-dock-panel [style*="color:#555"],body[data-ds-dark-theme] #qqs-dock-panel [style*="color:#666"],body[data-ds-dark-theme] #qqs-dock-panel [style*="color:#777"]{color:var(--qqs-text2)!important}',
  'body[data-ds-dark-theme] #qqs-dock-panel [style*="color:#888"],body[data-ds-dark-theme] #qqs-dock-panel [style*="color:#999"],body[data-ds-dark-theme] #qqs-dock-panel [style*="color:#aaa"],body[data-ds-dark-theme] #qqs-dock-panel [style*="color:#bbb"],body[data-ds-dark-theme] #qqs-dock-panel [style*="color:#868e96"],body[data-ds-dark-theme] #qqs-dock-panel [style*="color:#adb5bd"],body[data-ds-dark-theme] #qqs-ap-float [style*="color:#999"]{color:var(--qqs-text3)!important}',
  'body[data-ds-dark-theme] #qqs-dock-panel [style*="color:#4a3a9f"],body[data-ds-dark-theme] #qqs-dock-panel [style*="color:#7c6bd6"],body[data-ds-dark-theme] #qqs-dock-panel [style*="color:#7c6cf0"]{color:var(--qqs-primary-fg)!important}',
  'body[data-ds-dark-theme] #qqs-dock-panel [style*="color:#c23131"],body[data-ds-dark-theme] #qqs-dock-panel [style*="color:#e03131"]{color:var(--qqs-danger)!important}',
  'body[data-ds-dark-theme] #qqs-dock-panel [style*="background:#fff"],body[data-ds-dark-theme] #qqs-dock-panel [style*="background:#faf8ff"],body[data-ds-dark-theme] #qqs-dock-panel [style*="background:#fafbff"],body[data-ds-dark-theme] #qqs-dock-panel [style*="background:#f8f6ff"],body[data-ds-dark-theme] #qqs-dock-panel [style*="background:#f6fdf6"],body[data-ds-dark-theme] #qqs-dock-panel [style*="background:#f6f8fa"],body[data-ds-dark-theme] #qqs-dock-panel [style*="background:#f4f7ff"],body[data-ds-dark-theme] #qqs-dock-panel [style*="background:#f4f0ff"],body[data-ds-dark-theme] #qqs-dock-panel [style*="background:#f1f3f5"]{background:var(--qqs-card-hi)!important}',

  // ⑥ 触控端：可点目标 ≥44px、字号上调一档（鼠标端不受影响）
  '@media (pointer:coarse){',
  '.qqs-btn,.qqs-tab-item,.qqs-picker,.qqs-top-tabs>button{min-height:44px;box-sizing:border-box}',
  'input.qqs-inp:not([type=checkbox]):not([type=radio]),select.qqs-inp,.qqs-area{min-height:44px;box-sizing:border-box}',
  'input[type=checkbox].qqs-inp,input[type=radio].qqs-inp,.qqs-cb{width:22px;height:22px;min-height:0}',
  '#qqs-dock-ball{width:52px;height:52px;line-height:52px;font-size:24px}',
  '#qqs-dock-panel .dk-btn,#qqs-dock-panel .dk-tab button,#qqs-dock-panel select.qqs-sel,#qqs-dock-panel input.qqs-txt:not([type=checkbox]):not([type=radio]){min-height:44px;box-sizing:border-box}',
  '#qqs-dock-panel input[type=checkbox],#qqs-dock-panel input[type=radio]{width:22px;height:22px}',
  '#qqs-dock-panel .dk-item{min-height:52px;gap:10px}',
  '#qqs-dock-panel .dk-item .dk-btn.no{margin-left:auto}',
  '#qqs-ap-float .ap-a button,#qqs-ap-float .qs-opt{min-height:44px}',
  '#qqs-ap-float .ap-c{padding:10px;top:0;right:2px}',
  '#qqs-dock-panel .dk-b,#qqs-dock-panel .dk-item,#qqs-dock-panel .dk-btn,#qqs-dock-panel .dk-cbubble{font-size:14px}',
  '#qqs-dock-panel .dk-tab button{font-size:13px}',
  '#qqs-dock-panel .dk-msg,#qqs-dock-panel .dk-empty,#qqs-dock-panel .dk-chat-top,#qqs-dock-panel .dk-chat-bottom{font-size:13px}',
  '#qqs-dock-panel .dk-cmeta,#qqs-dock-panel .dk-ctag{font-size:12px}',
  '#qqs-dock-panel select.qqs-sel,#qqs-dock-panel input.qqs-txt,#qqs-dock-panel textarea.qqs-txt,#qqs-dock-panel .dk-composer textarea{font-size:15px}',
  '#qqs-ap-float .ap-b,#qqs-ap-float .ap-a button{font-size:14px}#qqs-ap-float .ap-b .ap-r{font-size:13px}',
  // innerHTML 内联字号（原样字面量，无空格）
  '#qqs-dock-panel [style*="font-size:10px"],#qqs-dock-panel [style*="font-size:11px"],#qqs-ap-float [style*="font-size:11px"]{font-size:12px!important}',
  '#qqs-dock-panel [style*="font-size:12px"]{font-size:13px!important}',
  '#qqs-dock-panel [style*="font-size:13px"]{font-size:14px!important}',
  // React 内联字号（CSSOM 序列化成 "font-size: 12px"，带空格）；只作用于本插件根节点 .qqs-root
  '.qqs-root [style*="font-size: 10px"],.qqs-root [style*="font-size: 11px"]{font-size:12px!important}',
  '.qqs-root [style*="font-size: 12px"]{font-size:13px!important}',
  '.qqs-root [style*="font-size: 13px"]{font-size:14px!important}',
  '.qqs-root [style*="font-size: 14px"]{font-size:16px!important}',
  '}',

  // ⑦ 多端基础：窄屏防溢出、dock 页签横滑提示、减少动态效果
  '@media (max-width:599px){',
  '.qqs-root input.qqs-inp:not([type=checkbox]):not([type=radio]),.qqs-root select.qqs-inp,.qqs-root textarea{max-width:100%!important;box-sizing:border-box}',
  '.qqs-modal{max-width:calc(100vw - 16px)!important;box-sizing:border-box}',
  '#qqs-dock-panel .dk-tab{-webkit-mask-image:linear-gradient(90deg,#000 calc(100% - 28px),transparent);mask-image:linear-gradient(90deg,#000 calc(100% - 28px),transparent)}',
  '#qqs-dock-panel .dk-tab::after{content:"";flex:0 0 24px}',
  '}',
  '@media (prefers-reduced-motion:reduce){#qqs-dock-ball.qqs-alert{animation:none!important}.qqs-btn,.qqs-inp,.qqs-card,#qqs-dock-ball,#qqs-dock-panel *{transition:none!important}}',

  // ⑧ 设置页改版（主人：“设置页太难看，都是字”）—— 账号卡 / 分段页签 / 搜索框 / 分组列表 / 设置行 / 开关 / 保存条
  '.qqs-acct{display:flex;align-items:center;gap:12px;margin:2px 0 12px;padding:10px 14px;border-radius:14px;background:var(--qqs-card);border:1px solid var(--qqs-border);color:var(--qqs-text)}',
  '.qqs-acct-ava{flex:none;width:40px;height:40px;border-radius:12px;display:flex;align-items:center;justify-content:center;font-size:22px;background:var(--qqs-primary-bg)}',
  '.qqs-acct-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}',
  '.qqs-acct select.qqs-acct-sel{max-width:100%;border:none!important;background:transparent!important;box-shadow:none!important;padding:2px 0!important;font:inherit;font-size:var(--qqs-fs-lg);font-weight:700;color:var(--qqs-text);cursor:pointer;text-overflow:ellipsis}',
  '.qqs-acct-sub{font-size:var(--qqs-fs-xs);color:var(--qqs-text3);line-height:1.35;word-break:break-all;overflow-wrap:anywhere}',
  '.qqs-acct-empty{font-size:var(--qqs-fs-md);color:var(--qqs-text2)}',
  '.qqs-pill{flex:none;display:inline-flex;align-items:center;gap:4px;font-size:var(--qqs-fs-xs);font-weight:600;padding:3px 10px;border-radius:999px;white-space:nowrap;border:1px solid transparent}',
  '.qqs-pill.ok{color:var(--qqs-success);background:var(--qqs-success-bg);border-color:var(--qqs-success-border)}',
  '.qqs-pill.warn{color:var(--qqs-warn);background:var(--qqs-warn-bg);border-color:var(--qqs-warn-border)}',
  '.qqs-htabs{display:flex;gap:4px;padding:4px;border-radius:14px;background:var(--qqs-card-solid);overflow-x:auto;overflow-y:hidden;-webkit-overflow-scrolling:touch}',
  '.qqs-htab{position:relative;flex:1 0 auto;min-width:60px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;padding:7px 10px;border:none;border-radius:10px;background:transparent;color:var(--qqs-text2);font:inherit;cursor:pointer;transition:background .15s,color .15s}',
  '.qqs-htab-ico{font-size:18px;line-height:1.15}',
  '.qqs-htab-txt{font-size:var(--qqs-fs-sm);white-space:nowrap}',
  '.qqs-htab.on{background:var(--qqs-card);color:var(--qqs-primary-fg);font-weight:700;box-shadow:0 1px 3px rgba(20,20,40,.14)}',
  '@media (hover:hover){.qqs-htab:not(.on):hover{background:var(--qqs-primary-bg);color:var(--qqs-text)}}',
  '.qqs-htab:focus-visible{outline:none;box-shadow:var(--qqs-focus)}',
  '.qqs-htab-badge{position:absolute;top:3px;right:4px;min-width:16px;height:16px;padding:0 4px;box-sizing:border-box;border-radius:8px;background:var(--qqs-danger);color:#fff;font-size:10px;font-weight:700;line-height:16px;text-align:center}',
  '.qqs-phead{display:flex;align-items:flex-start;gap:12px;margin:4px 0 12px}',
  '.qqs-phead>div{flex:1;min-width:0}',
  '.qqs-ptitle{font-size:var(--qqs-fs-xl);font-weight:700;color:var(--qqs-text);line-height:1.3}',
  '.qqs-psub{font-size:var(--qqs-fs-sm);color:var(--qqs-text3);margin-top:2px}',
  '.qqs-search{display:flex;align-items:center;gap:8px;margin:0 0 8px;padding:0 5px 0 12px;border:1px solid var(--qqs-border);border-radius:12px;background:var(--qqs-input,var(--qqs-card))}',
  '.qqs-search:focus-within{border-color:var(--qqs-primary);box-shadow:var(--qqs-focus)}',
  '.qqs-search-ico{flex:none;font-size:15px;opacity:.75}',
  '.qqs-search input.qqs-search-inp{flex:1;min-width:0;width:auto!important;margin:0!important;border:none!important;background:transparent!important;box-shadow:none!important;outline:none;padding:10px 0!important;font:inherit;font-size:var(--qqs-fs-md);color:var(--qqs-text)}',
  '.qqs-search-x{flex:none;border:none;background:transparent;color:var(--qqs-text3);font-size:14px;cursor:pointer;padding:6px 8px}',
  '.qqs-seg{display:inline-flex;flex:none;flex-wrap:wrap;gap:2px;padding:3px;border-radius:10px;background:var(--qqs-card-solid)}',
  '.qqs-seg-opt{position:relative;display:inline-flex;align-items:center;gap:4px;padding:5px 12px;border-radius:8px;font-size:var(--qqs-fs-sm);color:var(--qqs-text2);cursor:pointer;user-select:none;white-space:nowrap}',
  '.qqs-seg-opt.on{background:var(--qqs-card);color:var(--qqs-primary-fg);font-weight:600;box-shadow:0 1px 3px rgba(20,20,40,.14)}',
  '.qqs-seg-opt input{position:absolute;opacity:0;width:1px;height:1px;margin:0;pointer-events:none}',
  '.qqs-seg-opt:focus-within{box-shadow:var(--qqs-focus)}',
  '.qqs-tools{display:flex;justify-content:flex-end;margin:0 2px 8px}',
  '.qqs-link{color:var(--qqs-primary-fg);cursor:pointer;font-size:var(--qqs-fs-sm);user-select:none;padding:4px 2px}',
  '.qqs-gcard{background:var(--qqs-card);border:1px solid var(--qqs-border);border-radius:14px;margin-bottom:10px;overflow:hidden}',
  '.qqs-ghead{display:flex;align-items:center;gap:12px;padding:11px 14px;min-height:62px;box-sizing:border-box;cursor:pointer;user-select:none}',
  '@media (hover:hover){.qqs-ghead:hover{background:var(--qqs-card-hi)}}',
  '.qqs-ghead:focus-visible{outline:none;box-shadow:inset var(--qqs-focus)}',
  '.qqs-gico{flex:none;width:38px;height:38px;border-radius:11px;display:flex;align-items:center;justify-content:center;font-size:19px;background:var(--qqs-primary-bg)}',
  '.qqs-gtxt{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}',
  '.qqs-gtitle{font-size:var(--qqs-fs-lg);font-weight:600;color:var(--qqs-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.qqs-gsub{font-size:var(--qqs-fs-xs);color:var(--qqs-text3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.qqs-gchev{flex:none;font-size:24px;line-height:1;color:var(--qqs-text3);transition:transform .2s}',
  '.qqs-gcard.open .qqs-gchev{transform:rotate(90deg)}',
  '.qqs-gcard.open .qqs-ghead{border-bottom:1px solid var(--qqs-border-light)}',
  '.qqs-gbody{padding:2px 16px 6px}',
  '.qqs-gdesc{font-size:var(--qqs-fs-sm);color:var(--qqs-text3);line-height:1.65;margin:10px 0 2px;cursor:pointer;white-space:pre-wrap}',
  '.qqs-clamp2{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}',
  '.qqs-clamp1{white-space:nowrap!important;overflow:hidden;text-overflow:ellipsis}',
  '.qqs-frow{display:flex;align-items:center;gap:12px;padding:12px 0;border-bottom:1px solid var(--qqs-border-light)}',
  '.qqs-frow-click{cursor:pointer}',
  '.qqs-fstack{padding:12px 0;border-bottom:1px solid var(--qqs-border-light)}',
  '.qqs-gbody>.qqs-frow:last-child,.qqs-gbody>.qqs-fstack:last-child{border-bottom:none}',
  '.qqs-fmain{flex:1;min-width:0}',
  '.qqs-flabel{font-size:var(--qqs-fs-md);color:var(--qqs-text);line-height:1.5}',
  '.qqs-fhint{font-size:var(--qqs-fs-xs);color:var(--qqs-text3);line-height:1.6;margin-top:3px;cursor:pointer;white-space:pre-wrap}',
  '.qqs-fnote{font-size:var(--qqs-fs-xs);font-weight:700;color:var(--qqs-primary-fg);margin:16px 0 0;padding-bottom:2px}',
  '.qqs-sembadge{display:inline-block;margin-left:6px;font-size:var(--qqs-fs-xs);color:var(--qqs-primary-fg);background:var(--qqs-primary-bg);border-radius:999px;padding:0 6px;white-space:nowrap}',
  '.qqs-frow input.qqs-inp:not([type=checkbox]):not([type=radio]){flex:none;margin:0!important;padding:7px 10px!important;border-radius:10px!important;border:1px solid var(--qqs-border)!important;background:var(--qqs-input,transparent)!important}',
  '.qqs-frow input[type=number].qqs-inp{width:92px!important;text-align:right}',
  '.qqs-frow input.qqs-inp:not([type=checkbox]):not([type=radio]):not([type=number]){width:160px!important}',
  '.qqs-fstack>.qqs-fctl{margin-top:8px}',
  '.qqs-fstack>.qqs-fctl>input.qqs-inp:not([type=checkbox]):not([type=radio]),.qqs-fstack>.qqs-fctl>textarea{display:block;width:100%!important;max-width:100%;box-sizing:border-box;margin:0!important;padding:8px 10px!important;border-radius:10px!important;border:1px solid var(--qqs-border)!important;background:var(--qqs-input,transparent)!important;line-height:1.6}',
  'input[type=checkbox].qqs-inp.qqs-switch{-webkit-appearance:none;appearance:none;flex:none;position:relative;width:44px!important;height:26px;min-height:0;margin:0;padding:0;border:none;border-radius:13px;background:var(--qqs-switch-off);cursor:pointer;transition:background .2s;outline:none}',
  'input[type=checkbox].qqs-inp.qqs-switch::after{content:"";position:absolute;top:3px;left:3px;width:20px;height:20px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.3);transition:transform .2s}',
  'input[type=checkbox].qqs-inp.qqs-switch:checked{background:var(--qqs-primary)}',
  'input[type=checkbox].qqs-inp.qqs-switch:checked::after{transform:translateX(18px)}',
  'input[type=checkbox].qqs-inp.qqs-switch:focus-visible{box-shadow:var(--qqs-focus)}',
  '.qqs-savebar{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin:12px 0 4px;padding:10px 12px;border-radius:14px;background:var(--qqs-card);border:1px solid var(--qqs-border);font-size:var(--qqs-fs-sm);color:var(--qqs-text2)}',
  '.qqs-savebar.dirty{position:sticky;bottom:8px;z-index:20;border-color:var(--qqs-primary-border);box-shadow:var(--qqs-shadow-2)}',
  '.qqs-savebar-msg{flex:1;min-width:120px}',
  '.qqs-btn.qqs-btn-primary{background:var(--qqs-primary)!important;color:var(--qqs-on-primary)!important;border-color:var(--qqs-primary)!important}',
  '@media (hover:hover){.qqs-btn.qqs-btn-primary:hover{background:var(--qqs-primary-hover)!important}}',
  '.qqs-btn.qqs-btn-primary:active{background:var(--qqs-primary-active)!important}',
  '@media (pointer:coarse){',
  'input[type=checkbox].qqs-inp.qqs-switch{width:52px!important;height:30px;border-radius:15px}',
  'input[type=checkbox].qqs-inp.qqs-switch::after{width:24px;height:24px}',
  'input[type=checkbox].qqs-inp.qqs-switch:checked::after{transform:translateX(22px)}',
  '.qqs-htab{min-height:54px}.qqs-seg-opt{min-height:36px;padding:6px 14px}.qqs-search input.qqs-search-inp{min-height:44px}.qqs-search-x{min-width:44px;min-height:44px}',
  '.qqs-frow{min-height:56px}.qqs-link{display:inline-block;padding:10px 4px}',
  '}',
  '@media (max-width:599px){.qqs-acct{padding:10px 12px}.qqs-gbody{padding:2px 12px 6px}.qqs-frow input.qqs-inp:not([type=checkbox]):not([type=radio]):not([type=number]){width:120px!important}}',
  '@media (prefers-reduced-motion:reduce){.qqs-htab,.qqs-gchev,input[type=checkbox].qqs-inp.qqs-switch,input[type=checkbox].qqs-inp.qqs-switch::after{transition:none!important}}',
  'html .qqs-ext-tip{background:var(--qqs-card-solid)!important;border-color:var(--qqs-border)!important;color:var(--qqs-text)!important}',
  'html .qqs-ext-tip code{background:transparent}',
  'html .qqs-mk-card{background:var(--qqs-card)!important;color:var(--qqs-text)!important;border-color:var(--qqs-border)!important}',
  'html .qqs-mk-card:hover{border-color:var(--qqs-primary)!important}',
  'html .qqs-mk-cover,html .qqs-mk-cover-ph{background:var(--qqs-card-solid)!important;color:var(--qqs-text3)!important}',
  'html .qqs-mk-name{color:var(--qqs-text)!important}html .qqs-mk-meta{color:var(--qqs-text3)!important}html .qqs-mk-desc{color:var(--qqs-text2)!important}',
  'html .qqs-mk-tag{border-color:var(--qqs-border)!important;color:var(--qqs-text2)!important}',
  'html .qqs-mk-search,html .qqs-mk-ghost{background:var(--qqs-input)!important;color:var(--qqs-text)!important;border-color:var(--qqs-border)!important}',
  'html .qqs-mk-search::placeholder{color:var(--qqs-text3)!important}',
  'html .qqs-mk-search:focus{border-color:var(--qqs-primary)!important;box-shadow:0 0 0 2px var(--qqs-primary-border)!important}',
  'html .qqs-mk-btn{background:var(--qqs-primary)!important;border-color:var(--qqs-primary)!important}html .qqs-mk-btn:hover{background:var(--qqs-primary-hover)!important}',
  'html .qqs-mk-ghost:hover{border-color:var(--qqs-primary)!important;color:var(--qqs-primary-fg)!important}',
  'html .qqs-mk-link{color:var(--qqs-primary-fg)!important;border-bottom-color:var(--qqs-primary-border)!important}',
  '.qqs-ext button{white-space:nowrap}',
  '.qqs-ext-tabs{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;-webkit-overflow-scrolling:touch}.qqs-ext-tabs::-webkit-scrollbar{display:none}.qqs-ext-tabs>button{flex:0 0 auto}',
  '@media (max-width:599px){.qqs-ext{padding:12px!important}.qqs-mk-proxy{max-width:none!important;flex:1 1 160px}}',
  '#qqs-dock-panel .dk-grip{display:none}',
  '@media (max-width:599px){',
  '#qqs-dock-panel:not(.dk-full){left:0!important;right:0!important;bottom:var(--qqs-kb,0px)!important;top:auto!important;width:100%!important;max-width:100%!important;max-height:max(120px,calc(85vh - var(--qqs-kb,0px)))!important;max-height:max(120px,calc(85dvh - var(--qqs-kb,0px)))!important;border-radius:16px 16px 0 0!important;border-bottom:none!important;transform:translateY(var(--qqs-sheet-dy,0px));transition:transform .18s ease-out}',
  '#qqs-dock-panel.dk-dragging{transition:none!important}',
  '#qqs-dock-panel:not(.dk-full) .dk-grip{display:flex;flex:1 0 100%;justify-content:center;align-items:center;padding:6px 0 4px;margin:-4px 0 2px;touch-action:none;cursor:grab}',
  '#qqs-dock-panel:not(.dk-full) .dk-grip::before{content:"";width:40px;height:5px;border-radius:3px;background:var(--qqs-border)}',
  '#qqs-dock-panel:not(.dk-full) .dk-b{padding-bottom:calc(10px + env(safe-area-inset-bottom,0px))}',
  '#qqs-dock-panel .dk-h{flex-wrap:wrap;row-gap:6px;padding:8px 10px}',
  '#qqs-dock-panel .dk-h .dk-title{white-space:nowrap;flex:0 0 auto}',
  '#qqs-dock-panel .dk-h select.qqs-sel{flex:1 1 0;min-width:0;max-width:none!important}',
  '#qqs-dock-panel .dk-h .dk-sp{display:none}',
  '#qqs-dock-panel .dk-h .dk-msg{order:10;flex:1 0 100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:12px!important}',
  '#qqs-dock-panel .dk-h .dk-btn{flex:0 0 auto}',
  '#qqs-dock-panel .dk-det{flex-wrap:nowrap!important;padding:4px 10px!important;overflow:hidden}',
  '#qqs-dock-panel .dk-det .dk-sid,#qqs-dock-panel .dk-det .dk-det-src{display:none}',
  '#qqs-dock-panel .dk-det .dk-det-hit{flex:1 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
  '#qqs-dock-panel .dk-det>span:first-child,#qqs-dock-panel .dk-det .dk-btn{flex:0 0 auto;white-space:nowrap}',
  '}',
  // ⑨ P1-2：统一错误/空态/骨架屏组件（dock 与设置页共用）
  '.qqs-state{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:28px 16px;text-align:center}',
  '.qqs-state-ic{font-size:28px;line-height:1.2}',
  '.qqs-state-t{font-size:var(--qqs-fs-md,13px);font-weight:700;color:var(--qqs-text)}',
  '.qqs-state-s{font-size:var(--qqs-fs-sm,12px);color:var(--qqs-text3);max-width:320px;line-height:1.5}',
  '.qqs-state-act{display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin-top:6px}',
  '.qqs-skel{padding:14px 12px;display:flex;flex-direction:column;gap:10px}',
  '.qqs-skel i{display:block;height:12px;border-radius:6px;background:linear-gradient(90deg,var(--qqs-card-solid) 25%,var(--qqs-border-light) 50%,var(--qqs-card-solid) 75%);background-size:200% 100%;animation:qqs-shimmer 1.2s ease-in-out infinite}',
  '.qqs-skel i:nth-child(2){width:82%}.qqs-skel i:nth-child(3){width:64%}',
  '@keyframes qqs-shimmer{0%{background-position:200% 0}100%{background-position:-200% 0}}',
  '@media (prefers-reduced-motion:reduce){.qqs-skel i{animation:none!important;background:var(--qqs-card-solid)!important}}',
  // ⑩ P1-4：聊天长列表屏幕外跳过布局绘制
  '#qqs-dock-panel .dk-crow{content-visibility:auto;contain-intrinsic-size:auto 72px}',
  // ⑪ P1-6：窄屏布局（表格变卡片 / 弹窗全屏 + 标题栏 + 吸底按钮 / 选择器底部抽屉 / 定时页单栏与行堆叠）
  '.qqs-modal-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px}',
  '.qqs-modal-x{flex:none;width:36px;height:36px;min-width:36px;min-height:36px;border:none;border-radius:8px;background:transparent;color:var(--qqs-text2);font-size:18px;line-height:1;cursor:pointer;display:inline-flex;align-items:center;justify-content:center}',
  '@media (hover:hover){.qqs-modal-x:hover{background:var(--qqs-card-solid);color:var(--qqs-text)}}',
  '.qqs-sheet-mask{position:fixed;inset:0;z-index:1100;background:var(--qqs-overlay,#0009);display:flex;align-items:flex-end;justify-content:center}',
  '.qqs-sheet{width:100%;max-height:75vh;max-height:75dvh;background:var(--qqs-panel);color:var(--qqs-text);border-radius:16px 16px 0 0;padding:8px 14px calc(12px + env(safe-area-inset-bottom,0px));box-sizing:border-box;display:flex;flex-direction:column;gap:8px;box-shadow:var(--qqs-shadow-2)}',
  '.qqs-sheet-grip{width:40px;height:5px;border-radius:3px;background:var(--qqs-border);margin:2px auto 0}',
  '.qqs-sheet-head{display:flex;align-items:center;justify-content:space-between;gap:8px}',
  '.qqs-sheet-search{width:100%!important;box-sizing:border-box;min-height:44px;font-size:16px!important;padding:8px 12px!important}',
  '.qqs-sheet-list{flex:1;overflow:auto;-webkit-overflow-scrolling:touch}',
  '.qqs-sheet-sec{font-size:var(--qqs-fs-xs,12px);color:var(--qqs-text3);font-weight:700;padding:8px 4px 4px}',
  '.qqs-sheet-item{display:flex;align-items:center;gap:10px;min-height:48px;padding:6px 8px;border-radius:10px;cursor:pointer;box-sizing:border-box}',
  '.qqs-sheet-item:active{background:var(--qqs-primary-bg)}',
  '.qqs-sheet-ava{flex:none;width:32px;height:32px;border-radius:50%;background:var(--qqs-primary-bg);color:var(--qqs-primary-fg);font-weight:700;font-size:var(--qqs-fs-sm,13px);display:inline-flex;align-items:center;justify-content:center}',
  '.qqs-sheet-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--qqs-fs-md,14px);color:var(--qqs-text)}',
  '.qqs-sheet-tail{flex:none;font-size:var(--qqs-fs-xs,12px);color:var(--qqs-text3);font-family:ui-monospace,Consolas,monospace}',
  '@media (max-width:599px){',
  '.qqs-modal-x{width:44px;height:44px;min-width:44px;min-height:44px}',
  '.qqs-dt{border:none!important;background:transparent!important}',
  '.qqs-dt table,.qqs-dt tbody,.qqs-dt tr,.qqs-dt td{display:block!important;width:100%!important;box-sizing:border-box}',
  '.qqs-dt thead{display:none}',
  '.qqs-dt tr{border:1px solid var(--qqs-border);border-radius:var(--qqs-r-md,10px);margin:0 0 10px;padding:6px 12px;background:var(--qqs-card)!important}',
  '.qqs-dt td{display:flex!important;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px 12px;padding:8px 0!important;border-bottom:1px solid var(--qqs-border-light)!important}',
  '.qqs-dt td:last-child{border-bottom:none!important}',
  '.qqs-dt td::before{content:attr(data-label);color:var(--qqs-text3);font-size:var(--qqs-fs-sm,12px);flex:none}',
  '.qqs-modal{position:fixed!important;inset:0!important;max-width:none!important;width:100%!important;max-height:none!important;height:100vh;height:100dvh;border-radius:0!important;display:flex!important;flex-direction:column;padding:calc(12px + env(safe-area-inset-top,0px)) 16px calc(12px + env(safe-area-inset-bottom,0px))!important;overflow:auto;box-sizing:border-box}',
  '.qqs-modal .qqs-modal-foot{position:sticky;bottom:0;background:inherit;padding-top:10px;margin-top:auto!important;display:flex!important;gap:10px;flex-wrap:wrap}',
  '.qqs-modal .qqs-modal-foot>*{flex:1;min-height:44px;margin-right:0!important}',
  '.qqs-2col>*{flex:1 1 100%!important;min-width:0!important;max-width:none!important}',
  '.qqs-wake-head{display:none!important}',
  '.qqs-wake-row{flex-wrap:wrap!important;padding:8px 10px!important;gap:6px;border-radius:var(--qqs-r-md,10px);margin-bottom:8px;border:1px solid var(--qqs-border)!important}',
  '.qqs-wake-row>div{width:auto!important;min-width:0!important;flex:1 1 100%!important;padding:2px 0!important;text-align:left!important}',
  '}',
  // ⑫ P2-6：宽面板（≥600px）dock 聊天页双栏（左对象列表 + 右聊天区，容器查询按面板自身宽度响应）
  '#qqs-dock-panel{container-type:inline-size}',
  '#qqs-dock-panel .dk-chat-side{display:none}',
  '#qqs-dock-panel .dk-chat-main{min-width:0}',
  '#qqs-dock-panel .dk-chat-side-list{flex:1;overflow:auto;display:flex;flex-direction:column;gap:2px;min-height:0}',
  '#qqs-dock-panel .dk-chat-side-sec{font-size:var(--qqs-fs-xs,11px);color:var(--qqs-text3);font-weight:700;padding:6px 6px 2px}',
  '#qqs-dock-panel .dk-chat-side-item{display:flex;align-items:center;gap:8px;min-height:44px;padding:4px 8px;border-radius:8px;cursor:pointer;border-left:3px solid transparent;box-sizing:border-box;text-align:left;background:transparent;border-top:none;border-right:none;border-bottom:none;width:100%;font:inherit;color:inherit}',
  '@media (hover:hover){#qqs-dock-panel .dk-chat-side-item:hover{background:var(--qqs-card-solid)}}',
  '#qqs-dock-panel .dk-chat-side-item.is-on{background:var(--qqs-primary-bg);border-left-color:var(--qqs-primary)}',
  '#qqs-dock-panel .dk-chat-side-ava{flex:none;width:28px;height:28px;border-radius:50%;background:var(--qqs-primary-bg);color:var(--qqs-primary-fg);font-weight:700;font-size:var(--qqs-fs-xs,12px);display:inline-flex;align-items:center;justify-content:center}',
  '#qqs-dock-panel .dk-chat-side-meta{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}',
  '#qqs-dock-panel .dk-chat-side-name{font-size:var(--qqs-fs-sm,12.5px);font-weight:600;color:var(--qqs-text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
  '#qqs-dock-panel .dk-chat-side-sub{font-size:var(--qqs-fs-xs,11px);color:var(--qqs-text3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
  '#qqs-dock-panel .dk-vrow>.dk-item{min-height:0;height:100%;width:100%;box-sizing:border-box;padding-top:0;padding-bottom:0;align-items:center}',
  '@container (min-width:600px){',
  '#qqs-dock-panel .dk-pane[data-pane="chat"]:not([hidden]){display:grid;grid-template-columns:220px minmax(0,1fr);gap:10px;align-items:start}',
  '#qqs-dock-panel .dk-pane[data-pane="chat"]:not([hidden]) .dk-chat-side{display:flex;flex-direction:column;gap:6px;max-height:56vh;border-right:1px solid var(--qqs-border-light);padding-right:8px;box-sizing:border-box}',
  '#qqs-dock-panel .dk-pane[data-pane="chat"]:not([hidden]) .dk-chat-top-picker{display:none}',
  '#qqs-dock-panel.dk-full .dk-pane[data-pane="chat"]:not([hidden]){display:grid;grid-template-columns:220px minmax(0,1fr);grid-template-rows:minmax(0,1fr);align-items:stretch;height:100%;overflow:hidden}',
  '#qqs-dock-panel.dk-full .dk-pane[data-pane="chat"]:not([hidden]) .dk-chat-side{max-height:none;height:100%;min-height:0}',
  '#qqs-dock-panel.dk-full .dk-pane[data-pane="chat"]:not([hidden]) .dk-chat-main{height:100%;min-height:0}',
  '}',
  // ⑬ P2-5：图库触控多选态/吸顶操作栏 + 全局触控长按 title 提示气泡
  '.qqs-card-on{outline:2px solid var(--qqs-primary)!important;outline-offset:-1px}',
  '.qqs-card-check{position:absolute;right:6px;top:6px;width:22px;height:22px;border-radius:50%;background:var(--qqs-primary);color:var(--qqs-on-primary,#fff);font-size:13px;font-weight:700;display:inline-flex;align-items:center;justify-content:center;box-shadow:0 2px 6px rgba(0,0,0,.25);pointer-events:none}',
  '.qqs-selbar{position:sticky;top:6px;z-index:25;min-height:48px;margin:6px 0 8px;padding:6px 12px;border-radius:12px;background:var(--qqs-panel);border:1px solid var(--qqs-primary-border);box-shadow:var(--qqs-shadow-2);display:flex;align-items:center;gap:8px;flex-wrap:wrap;box-sizing:border-box}',
  '.qqs-tip{position:fixed;z-index:10050;max-width:260px;padding:8px 12px;border-radius:10px;background:var(--qqs-text,#171a21);color:var(--qqs-card,#fff);font-size:var(--qqs-fs-sm,12.5px);line-height:1.45;box-shadow:0 6px 20px rgba(0,0,0,.28);pointer-events:none;word-break:break-word;box-sizing:border-box}',
].join('')
/** v2 样式层：注入一次，并始终保持在 <head> 末尾（每个 ensure*Css 之后都调一次，幂等） */
function ensureV2Css() {
  if (!QQS_V2) return
  try {
    var st = document.getElementById('qqs-ui-v2-css')
    if (!st) { st = document.createElement('style'); st.id = 'qqs-ui-v2-css'; st.textContent = QQS_V2_CSS }
    if (st !== document.head.lastElementChild) document.head.appendChild(st)
  } catch (e) { /* ignore */ }
}
    function ensureCss() { try { if (!document.getElementById('qqs-css')) { var st = document.createElement('style'); st.id = 'qqs-css'; st.textContent = QQS_CSS + QQS_THEME_CSS; document.head.appendChild(st) } } catch (e) {} ; ensureV2Css() }

    // ── 审批双通道 · Web 浮层(右下角小卡片) ──
    // 轮询 host 待办池(与 QQ 按钮/文本码共用同一 pending), 有点击即 POST 结算。
    // 原生 DOM 手写(不依赖 composer slot, 不与宿主原生审批面板打架), 2s 轮询够轻。
    var AP_FLOAT_CSS = "#qqs-ap-float{position:fixed;right:18px;bottom:84px;z-index:9999;width:min(340px,92vw);background:#fff;border:1px solid #d9c6ff;border-radius:14px;box-shadow:0 10px 34px rgba(80,40,140,.22);padding:0;overflow:hidden;font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif}#qqs-ap-float .ap-h{display:flex;align-items:center;gap:8px;padding:10px 14px;background:linear-gradient(90deg,#7c6cf01f,#7c6cf008);font-size:13px;font-weight:700;color:#4a3a9f;border-bottom:1px solid #efe8ff}#qqs-ap-float .ap-b{padding:10px 14px;font-size:13px;color:#1f2329}#qqs-ap-float .ap-b .ap-t{font-weight:600;margin-bottom:4px;word-break:break-all}#qqs-ap-float .ap-b .ap-r{color:#666;font-size:12px;margin-bottom:6px;word-break:break-all;max-height:60px;overflow:auto}#qqs-ap-float .ap-a{display:flex;gap:8px;padding:0 14px 12px}#qqs-ap-float .ap-a button{font:inherit;font-size:13px;font-weight:700;padding:7px 0;border-radius:9px;cursor:pointer;border:1px solid transparent;transition:opacity .15s}#qqs-ap-float .ap-a button:disabled{opacity:.5;cursor:default}#qqs-ap-float .ap-ok,.qqs-ap-float .ap-ok{background:#e6f7ec;color:#187a3d;border-color:#b8e6c8!important;flex:1}#qqs-ap-float .ap-no{background:#fdeeee;color:#c23131;border-color:#f3c4c4!important;flex:1}#qqs-ap-float .qs-opt{background:#f1ecff;color:#4a3a9f;border-color:#d9c6ff!important;text-align:left;padding:7px 12px;margin:2px 0;border-radius:9px;width:100%}#qqs-ap-float .ap-c{position:absolute;top:6px;right:10px;font-size:16px;color:#999;cursor:pointer;line-height:1}#qqs-ap-float .ap-done{color:#888;font-size:12px;padding:4px 14px 10px}";
    function ensureFloatCss() { try { if (!document.getElementById('qqs-ap-float-css')) { var st = document.createElement('style'); st.id = 'qqs-ap-float-css'; st.textContent = AP_FLOAT_CSS; document.head.appendChild(st) } } catch (e) {} ; ensureV2Css() }
    function fmtDeadline(ts) {
      var left = Math.max(0, Math.ceil((ts - Date.now()) / 1000))
      return left > 60 ? Math.ceil(left / 60) + ' 分钟' : left + ' 秒'
    }
    function startApprovalFloat() {
      try { ensureFloatCss() } catch (e) { return }
      var lastKey = ''
      var busy = false
      var hidden = false
      var dismissedKeys = {}
      var doneTimer = null
      var root = null
      var itemType = '' // 'ap' 审批 | 'qs' 提问

      function show(kind, titleHtml, bodyHtml, actionHtml) {
        if (doneTimer) { clearTimeout(doneTimer); doneTimer = null }
        if (!root) {
          root = document.createElement('div')
          root.id = 'qqs-ap-float'
          document.body.appendChild(root)
        }
        itemType = kind
        lastKey = kind + ':' + keyOf(kind)
        root.style.display = (hidden || dismissedKeys[lastKey]) ? 'none' : 'block'
        root.innerHTML =
          '<div class="ap-h"><span>' + titleHtml + '</span><span style="flex:1"></span><span class="ap-c" title="关闭">✕</span></div>'
          + bodyHtml + actionHtml
          + '<div class="ap-done" style="display:none">已处理 ✓</div>'
        root.querySelector('.ap-c').onclick = function () {
          root.style.display = 'none'
          hidden = true
          if (lastKey) dismissedKeys[lastKey] = true
        }
      }
      function keyOf(kind) {
        if (kind === 'ap') return (curAp && (curAp.ns + ':' + curAp.code)) || ''
        return (curQs && (curQs.ns + ':' + curQs.key)) || ''
      }
      function doneMsg(m) {
        if (!root) return
        if (doneTimer) { clearTimeout(doneTimer); doneTimer = null }
        var a = root.querySelector('.ap-a'); if (a) a.style.display = 'none'
        var d = root.querySelector('.ap-done')
        if (d) { d.style.display = 'block'; d.textContent = m || '已处理 ✓' }
        doneTimer = setTimeout(function () { doneTimer = null; if (root) root.style.display = 'none' }, 1800)
      }

      // ── 审批卡片渲染 ──
      var curAp = null
      function renderAp(list) {
        var ap = list[0]
        if (!ap) { if (itemType === 'ap') { if (root) root.style.display = 'none'; itemType = '' }; curAp = null; return }
        curAp = ap
        var fullKey = 'ap:' + ap.ns + ':' + ap.code
        if (dismissedKeys[fullKey]) return
        if (itemType === 'ap' && fullKey === lastKey) return
        hidden = false
        show('ap', '⚠️ DSH 权限申请',
          '<div class="ap-b"><div class="ap-t">工具：' + esc(ap.toolName || '?')
          + '</div>' + (ap.reason ? '<div class="ap-r">' + esc(ap.reason) + '</div>' : '')
          + '<div style="font-size:var(--qqs-fs-xs,11px);color:#999">' + esc(ap.ownerHint || '') + ' · ' + fmtDeadline(ap.deadlineAt) + ' 后自动拒绝 · 共 ' + list.length + ' 条</div></div>',
          '<div class="ap-a">'
          + '<button class="ap-ok" data-act="allow">✅ 允许</button>'
          + '<button class="ap-no" data-act="deny">❌ 拒绝</button>'
          + '</div>')
        bindApButtons(ap)
      }
      function bindApButtons(ap) {
        if (!root) return
        root.querySelectorAll('.ap-a button').forEach(function (btn) {
          btn.onclick = function () {
            if (busy) return
            busy = true
            var act = btn.getAttribute('data-act')
            btn.disabled = true
            fetch('api/qqbot-settings/approval/decide', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ code: ap.code, act: act }),
            }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (d) {
              busy = false; lastKey = ''
              doneMsg((d && d.msg) || (act === 'allow' ? '已允许 ✓' : '已拒绝 ✓'))
            }).catch(function () { busy = false; btn.disabled = false })
          }
        })
      }

      // ── 提问卡片渲染(选项逐个列出, 点击即答) ──
      var curQs = null
      function renderQs(list) {
        var q = list[0]
        if (!q) { if (itemType === 'qs') { if (root) root.style.display = 'none'; itemType = '' }; curQs = null; return }
        curQs = q
        var fullKey = 'qs:' + q.ns + ':' + q.key
        if (dismissedKeys[fullKey]) return
        if (itemType === 'qs' && fullKey === lastKey) return
        hidden = false
        var optBtns = (q.options || []).map(function (o, i) {
          return '<button class="qs-opt" data-i="' + i + '">' + esc(String(o.label || '').slice(0, 40)) + '</button>'
        }).join('')
        show('qs', '❓ 远程提问',
          '<div class="ap-b">' + (q.header ? '<div class="ap-t">' + esc(q.header) + '</div>' : '')
          + '<div class="ap-t">' + esc(q.question || '') + '</div>'
          + (q.detail ? '<div class="ap-r">' + esc(q.detail) + '</div>' : '')
          + '<div style="font-size:var(--qqs-fs-xs,11px);color:#999">' + fmtDeadline(q.deadlineAt) + ' 后失效 · 共 ' + list.length + ' 条</div></div>',
          '<div class="ap-a" style="flex-direction:column;align-items:stretch">' + optBtns + '</div>')
        bindQsButtons(q)
      }
      function bindQsButtons(q) {
        if (!root) return
        root.querySelectorAll('.qs-opt').forEach(function (btn) {
          btn.onclick = function () {
            if (busy) return
            busy = true
            var i = Number(btn.getAttribute('data-i'))
            btn.disabled = true
            fetch('api/qqbot-settings/questions/decide', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ key: q.key, optIdx: i }),
            }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (d) {
              busy = false; lastKey = ''
              doneMsg((d && d.msg) || '已选择 ✓')
            }).catch(function () { busy = false; btn.disabled = false })
          }
        })
      }

      function poll() {
        if (busy) return Promise.resolve()
        try {
          return Promise.all([
            fetch('api/qqbot-settings/approval/pending').then(function (r) { return r.json().catch(function () { return null }) }).catch(function () { return null }),
            fetch('api/qqbot-settings/questions/pending').then(function (r) { return r.json().catch(function () { return null }) }).catch(function () { return null }),
          ]).then(function (rs) {
            var dAp = rs[0], dQs = rs[1]
            var apList = (dAp && Array.isArray(dAp.pending)) ? dAp.pending.filter(function (x) { return !dismissedKeys['ap:' + x.ns + ':' + x.code] }) : []
            var qsList = (dQs && Array.isArray(dQs.pending)) ? dQs.pending.filter(function (x) { return !dismissedKeys['qs:' + x.ns + ':' + x.key] }) : []
            if (apList.length > 0) { renderAp(apList); return }
            if (qsList.length > 0) { renderQs(qsList); return }
            if (root && !doneTimer) root.style.display = 'none'
            itemType = ''
            curAp = null
            curQs = null
          }).catch(function () {})
        } catch (e) { return Promise.resolve() }
      }
      poll()
      // ★ P1-3：统一迁入 qqsTicker（10s 常驻；页面不可见暂停 + Promise 防重入）
      qqsTicker.add('approval:poll', 10000, poll)
    }

    // ══ 群管理悬浮球 dock(可拖拽; 点开=群管理悬浮台; 关闭收回成球) ══
    // 与审批浮层同款: 原生 DOM 手写挂 body, 全页面可用, 不与宿主 slots 打架。
    // 三类提示的分工(主人 2026-09-06 定):
    //   · 审批/提问 → 打断式弹出(#qqs-ap-float 保持)
    //   · 入群申请 → 悬浮球上安静红点(不弹窗)
    //   · 群管理(发消息/审批入群/禁言) → 悬浮球点开成操作台
    var DOCK_CSS = "#qqs-dock-wrap{position:fixed;right:18px;bottom:190px;z-index:9997;font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif}#qqs-dock-ball{width:52px;height:52px;border-radius:50%;background:linear-gradient(160deg,#7c6cf0,#5b4fd8);color:#fff;font-size:24px;line-height:52px;text-align:center;cursor:pointer;box-shadow:0 6px 20px rgba(90,70,220,.4);user-select:none;transition:transform .12s,box-shadow .12s;position:relative}#qqs-dock-ball:hover{transform:scale(1.06)}#qqs-dock-badge{position:absolute;top:-4px;right:-4px;min-width:18px;height:18px;border-radius:9px;background:#ff4d4f;color:#fff;font-size:11px;font-weight:700;line-height:18px;padding:0 4px;box-sizing:border-box;text-align:center;display:none}#qqs-dock-ball.qqs-alert{background:linear-gradient(160deg,#ff8a3d,#ff4d4f)!important;box-shadow:0 6px 20px rgba(255,77,79,.5)!important;animation:qqsDockPulse 1.6s ease-in-out infinite}@keyframes qqsDockPulse{0%,100%{box-shadow:0 6px 20px rgba(255,77,79,.45)}50%{box-shadow:0 6px 28px rgba(255,77,79,.9)}}#qqs-dock-panel{position:fixed;right:18px;bottom:190px;z-index:9998;width:min(720px,94vw);max-height:68vh;display:none;flex-direction:column;background:#fff;border:1px solid #d9c6ff;border-radius:16px;box-shadow:0 12px 40px rgba(60,40,140,.25);overflow:hidden;font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif}#qqs-dock-panel .dk-h{display:flex;align-items:center;gap:8px;padding:10px 14px;background:linear-gradient(90deg,#7c6cf01f,#7c6cf008);font-size:14px;font-weight:700;color:#4a3a9f;border-bottom:1px solid #efe8ff}#qqs-dock-panel .dk-b{padding:10px 14px;overflow:auto;font-size:13px;color:#1f2329}#qqs-dock-panel .dk-tab{display:flex;gap:4px;border-bottom:1px solid #eee;margin-bottom:10px}#qqs-dock-panel .dk-tab button{font:inherit;font-size:13px;padding:6px 14px;border:none;background:none;cursor:pointer;color:#666;border-bottom:2px solid transparent}#qqs-dock-panel .dk-tab button.on{color:#4a3a9f;font-weight:700;border-bottom-color:#7c6cf0}#qqs-dock-panel select.qqs-sel,#qqs-dock-panel input.qqs-txt,#qqs-dock-panel textarea.qqs-txt{font:inherit;color:#1f2329;background:#fff;border:1px solid #d0d5dd;border-radius:8px;padding:5px 8px;outline:none}#qqs-dock-panel .dk-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0}#qqs-dock-panel .dk-btn{font:inherit;font-size:13px;padding:5px 12px;border-radius:8px;cursor:pointer;border:1px solid #d9c6ff;background:#f1ecff;color:#4a3a9f}#qqs-dock-panel .dk-btn.ok{background:#e6f7ec;color:#187a3d;border-color:#b8e6c8}#qqs-dock-panel .dk-btn.no{background:#fdeeee;color:#c23131;border-color:#f3c4c4}#qqs-dock-panel .dk-btn:disabled{opacity:.5;cursor:default}#qqs-dock-panel .dk-msg{color:#888;font-size:12px;padding:2px 0}#qqs-dock-panel .dk-list{max-height:34vh;overflow:auto;border:1px solid #f0ecff;border-radius:10px;padding:4px}#qqs-dock-panel .dk-item{display:flex;align-items:center;gap:8px;padding:6px 8px;border-bottom:1px solid #f5f2ff;flex-wrap:wrap;font-size:13px}#qqs-dock-panel .dk-item:last-child{border-bottom:none}#qqs-dock-panel .dk-empty{color:#aaa;text-align:center;padding:18px 0;font-size:12px}"
    // ── 💬 聊天视图样式(dock 追加段, 2026-09-07): QQ 风格气泡, 群友左(bot)右 ──
    var DOCK_CSS2 = "#qqs-dock-panel .dk-chat-head{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:0 0 6px}#qqs-dock-panel .dk-chat-box{overflow-y:auto;overscroll-behavior:contain;background:#f5f6f8;border:1px solid #e6e8ec;border-radius:10px;padding:10px 12px;box-sizing:border-box;height:min(36vh,300px);min-height:140px;scroll-behavior:auto}#qqs-dock-panel .dk-chat-box::-webkit-scrollbar{width:6px}#qqs-dock-panel .dk-chat-box::-webkit-scrollbar-thumb{background:#d3d7dd;border-radius:3px}#qqs-dock-panel .dk-crow{display:flex;gap:8px;align-items:flex-start;margin:0 0 12px}#qqs-dock-panel .dk-crow.out{flex-direction:row-reverse}#qqs-dock-panel .dk-ava{width:32px;height:32px;border-radius:50%;flex:none;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:600;color:#fff;overflow:hidden;user-select:none;background:linear-gradient(150deg,#8fb3e8,#5f8fd9)}#qqs-dock-panel .dk-crow.out .dk-ava{background:linear-gradient(150deg,#5ec7f2,#3b8fe0)}#qqs-dock-panel .dk-cmain{display:flex;flex-direction:column;max-width:calc(100% - 40px);min-width:0}#qqs-dock-panel .dk-crow.in .dk-cmain{align-items:flex-start}#qqs-dock-panel .dk-crow.out .dk-cmain{align-items:flex-end}#qqs-dock-panel .dk-cmeta{font-size:11px;color:#9aa0a8;margin:0 6px 2px;max-width:100%;display:flex;align-items:center;gap:5px;flex-wrap:wrap}#qqs-dock-panel .dk-crow.out .dk-cmeta{flex-direction:row-reverse}#qqs-dock-panel .dk-cbubble{padding:7px 11px;font-size:13px;line-height:1.55;white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;box-shadow:0 1px 2px rgba(20,30,60,.06);max-width:100%}#qqs-dock-panel .dk-cbubble a.dk-link{color:#1a66d6;text-decoration:underline;word-break:break-all;cursor:pointer}#qqs-dock-panel .dk-crow.out .dk-cbubble a.dk-link{color:#eaf3ff}#qqs-dock-panel .dk-crow.in .dk-cbubble{background:#fff;border:1px solid #e3e6ea;color:#1f2329;border-radius:3px 10px 10px 10px}#qqs-dock-panel .dk-crow.out .dk-cbubble{background:linear-gradient(180deg,#69a6ff,#3d7df5);color:#fff;border-radius:10px 3px 10px 10px}#qqs-dock-panel .dk-img{display:block;max-width:min(230px,52vw);max-height:200px;border-radius:6px;margin:0 0 3px;object-fit:cover;cursor:zoom-in}#qqs-dock-panel .dk-audio{display:block;max-width:min(260px,60vw);width:100%;height:34px;margin:0 0 2px}#qqs-dock-panel .dk-file{display:inline-flex;align-items:center;gap:5px;max-width:100%;padding:6px 12px;border-radius:8px;background:#f0f6ff;border:1px solid #cfe0fa;color:#2b6bd8;font-size:13px;text-decoration:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#qqs-dock-panel .dk-file:hover{background:#e2edff}#qqs-dock-panel .dk-video{display:block;max-width:min(260px,60vw);max-height:180px;border-radius:6px;margin:0 0 2px}#qqs-dock-panel .dk-ctag{display:inline-block;font-size:10px;color:#5b8ff0;background:#eaf2ff;border:1px solid #d4e3fd;border-radius:8px;padding:0 6px}#qqs-dock-panel .dk-chat-top{text-align:center;color:#b0b4bb;font-size:11px;padding:2px 0 6px;user-select:none}#qqs-dock-panel .dk-chat-bottom{text-align:center;color:#c3c7cd;font-size:11px;padding:6px 0 0}#qqs-dock-panel .dk-composer{margin-top:8px;border:1px solid #e3e6ea;border-radius:10px;background:#fff;overflow:visible}#qqs-dock-panel .dk-composer textarea{width:100%;box-sizing:border-box;border:none;outline:none;resize:none;font:inherit;font-size:13px;color:#1f2329;background:transparent;padding:8px 10px 4px;line-height:1.5;max-height:120px}#qqs-dock-panel .dk-cbar{display:flex;align-items:center;gap:4px;padding:4px 8px 6px;flex-wrap:wrap}#qqs-dock-panel .dk-cbar .dk-btn{padding:3px 10px;font-size:12px;border-radius:7px}#qqs-dock-panel .dk-cbar .dk-send{background:linear-gradient(180deg,#69a6ff,#3d7df5);color:#fff;border:none;border-radius:8px;padding:5px 18px;font-size:13px;font-weight:600;cursor:pointer}#qqs-dock-panel .dk-cbar .dk-send:disabled{opacity:.5;cursor:default}#qqs-lightbox{position:fixed;inset:0;z-index:2147483000;background:rgba(8,10,18,.82);display:flex;align-items:center;justify-content:center;cursor:zoom-out}#qqs-lightbox img{max-width:92vw;max-height:92vh;border-radius:8px;box-shadow:0 10px 60px rgba(0,0,0,.6)}#qqs-dock-panel .dk-composer{position:relative}#qqs-dock-panel .dk-at-pop{position:absolute;left:6px;bottom:calc(100% - 4px);z-index:30;min-width:200px;max-width:90%;max-height:190px;overflow-y:auto;background:#fff;border:1px solid #e0e4ea;border-radius:10px;box-shadow:0 8px 24px rgba(30,40,80,.16);padding:4px;display:none}#qqs-dock-panel .dk-at-item{display:flex;align-items:center;gap:6px;padding:5px 9px;border-radius:7px;cursor:pointer;font-size:12px;color:#1f2329;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}#qqs-dock-panel .dk-at-item.on,#qqs-dock-panel .dk-at-item:hover{background:#eef3ff;color:#2b5fd0}#qqs-dock-panel .dk-at-empty{color:#aaa;font-size:12px;padding:6px 9px}#qqs-lightbox .lb-x{position:fixed;right:16px;top:10px;color:#fff;font-size:30px;cursor:pointer;line-height:1;padding:6px}#qqs-dock-panel.dk-full{left:0!important;top:0!important;right:0!important;bottom:0!important;width:100vw!important;max-width:100vw!important;height:100vh!important;max-height:100vh!important;border-radius:0;z-index:2147482000;display:flex;flex-direction:column}#qqs-dock-panel.dk-full .dk-h,#qqs-dock-panel.dk-full .dk-detect{flex:none}#qqs-dock-panel.dk-full .dk-b{flex:1;min-height:0;overflow:hidden;display:flex;flex-direction:column;padding:8px 14px 6px}#qqs-dock-panel.dk-full .dk-tabs-host,#qqs-dock-panel.dk-full .dk-footer-host{flex:none}#qqs-dock-panel.dk-full .dk-panes-host{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}#qqs-dock-panel.dk-full .dk-pane:not([hidden]){flex:1;min-height:0;overflow:auto}#qqs-dock-panel.dk-full .dk-pane[data-pane='chat']:not([hidden]){display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden}#qqs-dock-panel.dk-full .dk-chat-main{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0}#qqs-dock-panel.dk-full .dk-chat-wrap{display:flex;flex-direction:column;flex:1;min-height:0}#qqs-dock-panel.dk-full .dk-chat-head{flex:none}#qqs-dock-panel.dk-full .dk-chat-box{flex:1;height:auto!important;min-height:0!important;max-height:none!important;overflow-y:auto;overscroll-behavior:contain}#qqs-dock-panel.dk-full .dk-composer{flex:none;margin-top:6px}#qqs-dock-panel .dk-tab{overflow-x:auto;overflow-y:hidden;-webkit-overflow-scrolling:touch;scrollbar-width:none}#qqs-dock-panel .dk-tab::-webkit-scrollbar{display:none}#qqs-dock-panel .dk-tab button{white-space:nowrap;flex:0 0 auto}@media (max-width:560px){#qqs-dock-panel:not(.dk-full){left:8px!important;right:8px!important;width:auto!important;max-width:calc(100vw - 16px)!important;bottom:96px!important}#qqs-dock-panel .dk-h{font-size:13px;padding:8px 10px;gap:6px}#qqs-dock-panel .dk-b{padding:8px 10px;font-size:13px}#qqs-dock-panel .dk-tab button{font-size:12px;padding:7px 10px}#qqs-dock-panel .dk-btn{font-size:12px;padding:6px 10px}#qqs-dock-panel .dk-row{gap:6px;margin:5px 0}#qqs-dock-panel select.qqs-sel,#qqs-dock-panel input.qqs-txt,#qqs-dock-panel textarea.qqs-txt{padding:7px 9px;font-size:16px}#qqs-dock-panel .dk-list{max-height:46vh}#qqs-dock-panel .dk-item{padding:8px 6px;gap:6px}}@media (max-width:560px){#qqs-dock-panel.dk-full{border-radius:0}#qqs-dock-panel.dk-full .dk-b{padding-bottom:calc(8px + env(safe-area-inset-bottom,0px))}#qqs-dock-panel.dk-full .dk-tab{position:relative;background:#fff;z-index:2}}@media (max-width:560px){#qqs-dock-ball{width:46px;height:46px;line-height:46px;font-size:21px}}#qqs-dock-panel .dk-chat-wrap{position:relative}#qqs-dock-panel .dk-jump-latest{display:none;position:absolute;right:12px;bottom:76px;z-index:6;align-items:center;gap:4px;padding:5px 13px;font-size:12px;font-weight:600;color:#fff;cursor:pointer;border:none;border-radius:15px;background:linear-gradient(180deg,#69a6ff,#3d7df5);box-shadow:0 3px 12px rgba(30,60,140,.32);transition:transform .12s,box-shadow .12s}#qqs-dock-panel .dk-jump-latest.on{display:inline-flex}#qqs-dock-panel .dk-jump-latest:hover{background:linear-gradient(180deg,#5c9bfa,#2f6fe6);box-shadow:0 4px 16px rgba(30,60,140,.4)}#qqs-dock-panel .dk-jump-latest:active{transform:scale(.95)}"
    function ensureDockCss2() { try { if (!document.getElementById('qqs-dock-css2')) { var st = document.createElement('style'); st.id = 'qqs-dock-css2'; st.textContent = DOCK_CSS2; document.head.appendChild(st) } } catch (e) {} ; ensureV2Css() };
    function ensureDockCss() { try { if (!document.getElementById('qqs-dock-css')) { var st = document.createElement('style'); st.id = 'qqs-dock-css'; st.textContent = DOCK_CSS; document.head.appendChild(st) } } catch (e) {} ; ensureV2Css() }
    function startQqDock(sessionsSvc) {
      try { ensureDockCss() } catch (e) { return }
      try { ensureDockCss2() } catch (e) {}
      try { if (typeof window.__qqsDockCleanup === 'function') window.__qqsDockCleanup() } catch (e) {}
      // 幂等(2026-09-07): 宿主重启/client 重连若触发重复初始化, 先移除旧 dock 再建, 保证始终只有一个悬浮球
      var oldWrap = document.getElementById('qqs-dock-wrap')
      if (oldWrap) { try { oldWrap.remove() } catch (e) { if (oldWrap.parentNode) oldWrap.parentNode.removeChild(oldWrap) } }
      var oldPanel = document.getElementById('qqs-dock-panel')
      if (oldPanel) { try { oldPanel.remove() } catch (e) { if (oldPanel.parentNode) oldPanel.parentNode.removeChild(oldPanel) } }
      // 位置记忆(可拖拽)
      var pos = null; try { var raw = localStorage.getItem('qqs-dock-pos'); if (raw) pos = JSON.parse(raw) } catch (e) {}
      // 修复(全新实例必崩): 没有历史坐标(或值损坏被上面的 catch 吞掉)时 pos 仍是 null,
      // 而紧跟着的 `Number(pos.x)` 会抛 TypeError: Cannot read properties of null (reading 'x')。
      // startQqDock 由 apply() 裸调 → 异常冒泡 → cordis 把这条 client fiber 判 FAILED →
      // dsh 0.1.7 的客户端启动审计视为致命 → 整个 Web UI 退化成 "Failed to load plugins"。
      // 作者机器上不炸只因为 localStorage 里早就有 qqs-dock-pos(拖过球)。
      if (!pos || typeof pos !== 'object') pos = {}
      var wrap = document.createElement('div')
      wrap.id = 'qqs-dock-wrap'
      wrap.innerHTML = '<div id="qqs-dock-ball" title="QQ 群管理(拖拽移动, 点开面板)">🛡<span id="qqs-dock-badge">0</span></div>'
      document.body.appendChild(wrap)
      var ball = wrap.querySelector('#qqs-dock-ball')
      var badge = wrap.querySelector('#qqs-dock-badge')
      // ── 2026-10-28（主人定）：悬浮球**只在 QQ 会话里显示** ──
      //   判定沿用 session-lookup（state.detectedHit 的同一个接口），未命中就不显示。
      //   为什么还要轮询：会话切换（web 侧点开另一个会话）不会通知这里；
      //   只比 sessionId 字符串，变了才发请求，开销可忽略。
      var _dockSid = ''
      var _dockHit = null
      var _dockCheckedAt = 0
      var _dockPending = 0
      function refreshDockVisibility() {
        // ★ v1.11.11（主人改口）：**不再跨会话常显** —— 群管理是强工作区相关的事，
        //   切到编码项目/笔记库就该整块不见；"有审批"只作为 QQ 会话内的强调（橙红+呼吸+数字，见 refreshBadge）。
        var sid = ''
        try { sid = curSessionId() } catch (eS) { sid = '' }
        // 同一会话复用已知结论；否定结论过期后允许事件驱动的刷新重新查询。
        if (sid === _dockSid && _dockHit !== null && (_dockHit || Date.now() - _dockCheckedAt < 2000)) { wrap.style.display = _dockHit ? '' : 'none'; return }
        _dockSid = sid
        var request = ++_dockPending
        if (!sid) { _dockHit = false; wrap.style.display = 'none'; return }
        // 会话变了：先按"未命中"藏起来，拿到结论再显示（宁可晚一点，也别让它乱闪）
        _dockHit = null
        wrap.style.display = 'none'
        qqHitOf(sid, function (hit) {
          if (sid !== _dockSid || request !== _dockPending) return   // 丢弃切换会话或后发查询之前的旧回包
          _dockHit = hit
          _dockCheckedAt = Date.now()
          wrap.style.display = hit ? '' : 'none'
        })
      }
      try {
        refreshDockVisibility()
        // 事件驱动（2026-10-28，主人嫌 2s 轮询费性能）：不再 setInterval ——
        // apply() 里的 refreshQqUi 在「sessions.list 变化 / 窗口聚焦 / 页面重新可见」时调这里。
        window.__qqsRefreshDock = refreshDockVisibility
      } catch (eVis) { /* 显隐失败不影响球本身 */ }
      var panel = null
      var open = false
      // ⚠️ 2026-09-27 修复「拖到屏幕外后球永久消失」：拖拽时本来有 clamp(行1749)，
      //   但**读取上次位置时没有** —— 窗口变小/换显示器后，存的坐标会落在可视区外，
      //   球就再也点不到了（用户只能手动清 localStorage 才能找回）。这里读取时同样 clamp。
      var _bw = 60, _bh = 60
      var _x = Math.max(0, Math.min(Math.max(0, window.innerWidth - _bw), Number(pos.x) || 0))
      var _y = Math.max(0, Math.min(Math.max(0, window.innerHeight - _bh), Number(pos.y) || 0))
      wrap.style.left = _x + 'px'; wrap.style.top = _y + 'px'; wrap.style.right = 'auto'; wrap.style.bottom = 'auto'
      var dragState = null
      // ⚠️ 2026-10-01 修（安卓上拖不动悬浮球）：原用 mousedown/mousemove/mouseup ——
      //   那是【鼠标事件】，触摸屏按住不会触发 move（浏览器只在 tap 时合成 click），
      //   所以在 dsh-mobile-apk 这类安卓 WebView 里球完全拖不动。
      //   改用 Pointer Events：鼠标 / 触摸 / 触控笔一套通吃。
      var lastDragEndedAt = 0   // 拖完的短暂屏蔽窗，避免"松手顺手把面板也打开"
      try { ball.style.touchAction = 'none' } catch (eT) {}   // 别让浏览器把触摸当滚动手势
      ball.addEventListener('pointerdown', function (e) {
        dragState = { sx: e.clientX, sy: e.clientY, ox: wrap.offsetLeft, oy: wrap.offsetTop, moved: false, pid: e.pointerId }
        try { ball.setPointerCapture(e.pointerId) } catch (eC) {}   // 手指移出球体也不丢事件
        e.preventDefault()
      })
      document.addEventListener('pointermove', function (e) {
        if (!dragState) return
        var dx = e.clientX - dragState.sx, dy = e.clientY - dragState.sy
        if (Math.abs(dx) + Math.abs(dy) > 3) dragState.moved = true
        if (!dragState.moved) return
        wrap.style.left = Math.max(0, Math.min(window.innerWidth - 60, dragState.ox + dx)) + 'px'
        wrap.style.top = Math.max(0, Math.min(window.innerHeight - 60, dragState.oy + dy)) + 'px'
        wrap.style.right = 'auto'; wrap.style.bottom = 'auto'
        syncPanelPos()
        e.preventDefault()
      })
      function endBallDrag() {
        if (!dragState) return
        var moved = dragState.moved
        var pid = dragState.pid
        dragState = null
        try { if (pid != null) ball.releasePointerCapture(pid) } catch (eR) {}
        if (moved) {
          lastDragEndedAt = Date.now()
          try { localStorage.setItem('qqs-dock-pos', JSON.stringify({ x: wrap.offsetLeft, y: wrap.offsetTop })) } catch (eS) {}
        }
      }
      document.addEventListener('pointerup', endBallDrag)
      document.addEventListener('pointercancel', endBallDrag)   // 触摸被系统打断也要收尾
      function syncPanelPos() {
        if (!panel || !open) return
        layoutPanel()
      }
      // ── 面板自适应定位: 按悬浮球屏幕位置翻转展开方向, 边缘 clamp 保证完整可见 ──
      var lastBallRect = null
      var manualPanelPos = null // 手动拖过面板后固定位置(不再自动贴球)
      function layoutPanel() {
        if (!panel || !open) return
        var vw = window.innerWidth, vh = window.innerHeight
        var pad = 10
        // 手动拖拽固定位置: 保持并 clamp
        if (manualPanelPos) {
          var pw2 = panel.offsetWidth || Math.min(720, vw * 0.94)
          var ph2 = panel.offsetHeight || Math.round(vh * 0.68)
          panel.style.left = Math.max(pad, Math.min(manualPanelPos.x, vw - pw2 - pad)) + 'px'
          panel.style.top = Math.max(pad, Math.min(manualPanelPos.y, vh - ph2 - pad)) + 'px'
          panel.style.right = 'auto'
          panel.style.bottom = 'auto'
          panel.style.maxHeight = Math.round(vh - pad * 2) + 'px'
          return
        }
        if (!lastBallRect) { lastBallRect = { left: vw - 70, top: vh - 80, right: vw - 18, bottom: vh - 28, width: 52, height: 52 } }
        var pw = panel.offsetWidth || Math.min(720, vw * 0.94)
        var ph = Math.min(panel.offsetHeight || Math.round(vh * 0.68), vh - pad * 2)
        // 水平: 右侧放不下 → 向左展开; 左侧放不下 → 向右展开; 再整体 clamp
        var left
        if (lastBallRect.right + pad + pw <= vw - pad) left = lastBallRect.right + pad
        else if (lastBallRect.left - pad - pw >= pad) left = lastBallRect.left - pad - pw
        else left = (lastBallRect.left + lastBallRect.width / 2) > vw / 2 ? vw - pw - pad : pad
        left = Math.max(pad, Math.min(left, vw - pw - pad))
        // 垂直: 下方放不下 → 向上展开
        var top
        if (lastBallRect.bottom + pad + ph <= vh - pad) top = lastBallRect.bottom + pad
        else if (lastBallRect.top - pad - ph >= pad) top = lastBallRect.top - pad - ph
        else top = vh - ph - pad
        top = Math.max(pad, Math.min(top, vh - ph - pad))
        panel.style.left = Math.round(left) + 'px'
        panel.style.top = Math.round(top) + 'px'
        panel.style.right = 'auto'
        panel.style.bottom = 'auto'
        // 面板超高时内部滚动, 头/关闭按钮始终可见
        panel.style.maxHeight = Math.round(vh - pad * 2) + 'px'
      }
      // 展开态拖拽: 按住面板头部(.dk-h 非控件区)移动整个 dock 面板
      function bindPanelDrag() {
        if (!panel || !open) return
        var h = panel.querySelector('.dk-h')
        if (!h) return
        // ⚠️ 2026-10-01 修：改 Pointer Events —— 触摸屏（安卓 WebView）也能拖动面板
        try { h.style.touchAction = 'none' } catch (eT) {}
        h.onpointerdown = function (e) {
          if (e.pointerType === 'mouse' && e.button !== 0) return
          var t = e.target
          if (t && t.closest && t.closest('button,select,input,textarea,a,.qqs-sel,.qqs-txt')) return
          e.preventDefault()
          var sx = e.clientX, sy = e.clientY
          var ox = panel.offsetLeft, oy = panel.offsetTop
          var moved = false
          var mm = function (ev) {
            var dx = ev.clientX - sx, dy = ev.clientY - sy
            if (Math.abs(dx) + Math.abs(dy) > 2) moved = true
            panel.style.left = (ox + dx) + 'px'
            panel.style.top = (oy + dy) + 'px'
            panel.style.right = 'auto'
            panel.style.bottom = 'auto'
          }
          var mu = function () {
            document.removeEventListener('pointermove', mm)
            document.removeEventListener('pointerup', mu)
            document.removeEventListener('pointercancel', mu)
            if (moved) manualPanelPos = { x: panel.offsetLeft, y: panel.offsetTop }
          }
          document.addEventListener('pointermove', mm)
          document.addEventListener('pointerup', mu)
          document.addEventListener('pointercancel', mu)
        }
        // 双击头部 → 取消手动固定, 恢复自动贴球定位
        h.ondblclick = function (e) {
          var t = e.target
          if (t && t.closest && t.closest('button,select,input,textarea,a')) return
          manualPanelPos = null
          layoutPanel()
        }
      }
      function closePanel() {
        open = false
        _paintQueued = false
        _activePane = null
        if (panel) { panel.style.display = 'none'; panel.innerHTML = '' }
        ball.style.display = 'block'
        // ★ Batch 2.7②：关面板时把后台轮询全部停掉。
        //   原来这三个定时器**只管开不管关** —— 面板关了、DOM 都清空了，
        //   它们还在每 10s / 1.5s / N 秒地打接口、改已经不存在的节点（纯白跑 + 占请求）。
        //   `state.lmBusy` 也要复位，否则重开面板时防重入锁还锁着 → 评分区一直"加载中"。
        try {
          if (panel) {
            panel.classList.remove('dk-dragging')
            panel.style.setProperty('--qqs-sheet-dy', '0px')
          }
          qqsTicker.remove('dock:scores')
          qqsTicker.remove('dock:qun-poll')
          if (state.lmReloadTimer) { clearTimeout(state.lmReloadTimer); state.lmReloadTimer = null }
          state.lmBusy = false
        } catch (e) { /* ignore */ }
      }
      function togglePanel() {
        // 刚拖拽过 → 这次 click 只是"松手"，不要顺手把面板打开
        if (Date.now() - (typeof lastDragEndedAt === 'number' ? lastDragEndedAt : 0) < 350) return
        if (dragState && dragState.moved) return
        if (open) { closePanel(); return }
        if (!panel) {
          panel = document.createElement('div')
          panel.id = 'qqs-dock-panel'
          // ★ P1-2：统一错误状态框动作委托（仅限 .qqs-state 内按钮，避免未来与面板其他 data-act 冲突）
          panel.addEventListener('click', function (e) {
            var btn = e.target && e.target.closest ? e.target.closest('.qqs-state [data-act]') : null
            if (!btn) return
            var act = btn.getAttribute('data-act')
            if (act === 'reload') {
              try { window.location.reload() } catch (err) {}
            } else if (act === 'copy-err') {
              var det = btn.getAttribute('data-detail') || ''
              try {
                if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(det)
                else {
                  var ta = document.createElement('textarea'); ta.value = det; document.body.appendChild(ta); ta.select()
                  try { document.execCommand('copy') } catch (eC) {}
                  document.body.removeChild(ta)
                }
                btn.textContent = '已复制 ✓'
              } catch (err) {}
            } else if (act === 'retry') {
              var tab = state.tab
              if (tab === 'chat') {
                apiInvalidate('chat'); state.chatErr = ''; state.chatErrObj = null; state.chatBusy = ''; loadChat(true)
              } else if (tab === 'join') {
                apiInvalidate('group'); state.joinsErrObj = null; loadJoins(true)
              } else if (tab === 'mute') {
                if (state.hammerSub === 'kick') { apiInvalidate('qun'); state.qunMembersErrObj = null; loadQunMembers(true) }
                else { apiInvalidate('group'); state.mutesErrObj = null; state.membersErrObj = null; loadMutes(true) }
              } else if (tab === 'roster' || tab === 'send') {
                apiInvalidate('group'); apiInvalidate('known-chats'); state.groupsErrObj = null; state.c2csErrObj = null; refreshAll(true)
              } else {
                apiClearCache(); paintBody()
              }
            }
          })
          document.body.appendChild(panel)
        }
        open = true
        // 2026-10-04 五次修复（主人实测："刷新后打开 dock 还是从 9/21 开始"）：
        //   关闭面板时 DOM 会清空（closePanel 里 innerHTML=''），但 **JS 里的 state.chatItems 还留着** ——
        //   重开时 paintBody 见 chatItems 非空就**不重新加载**（L3965 的条件），直接复用那批旧数据
        //   （含"上次翻到哪"，于是又停在最旧处）。
        //   这里每次打开都**丢弃聊天缓存**，强制走 loadChat(true) 拉最新一页 ⇒ 配合贴底逻辑，
        //   打开即停在最新（= 主人说的老行为）。
        try {
          if (typeof invalidateChat === 'function') invalidateChat()
          else {
            state.chatItems = []
            state.chatOldest = 0
            state.chatNewest = 0
            state.chatHasNewer = false
            state.chatErr = ''
            state.chatErrObj = null
            state.chatPeerKey = ''
            state._chatDirty = true
          }
        } catch (e) { /* ignore */ }
        // 先量球位置(隐藏前), 再隐藏球
        var wr = wrap.getBoundingClientRect()
        lastBallRect = { left: wr.left, top: wr.top, right: wr.right, bottom: wr.bottom, width: wr.width, height: wr.height }
        ball.style.display = 'none'
        panel.style.display = 'flex'
        panel.classList.remove('dk-dragging')
        panel.style.left = 'auto'; panel.style.top = 'auto'; panel.style.right = 'auto'; panel.style.bottom = 'auto'
        try { panel.style.setProperty('--qqs-sheet-dy', '0px') } catch (e) {}
        renderPanel()
        try { onVV() } catch (e) {}
        // 等一帧内容渲染完再定位(offsetWidth/offsetHeight 才准确)
        setTimeout(layoutPanel, 0)
      }
      ball.addEventListener('click', togglePanel)
      // Esc 或点击面板外 → 收回成球
      var onDockKeydown = function (e) { if (e.key === 'Escape' && open) closePanel() }
      var onDockMousedown = function (e) {
        if (!open) return
        // 灯箱(#qqs-lightbox)是浮在 dock 外的全屏层: 点它(关闭放大)不能把 dock 也收走
        if (e.target && e.target.closest && e.target.closest('#qqs-lightbox')) return
        if (panel && (panel.contains(e.target) || panel === e.target)) return
        if (wrap && (wrap.contains(e.target) || wrap === e.target)) return
        closePanel()
      }
      document.addEventListener('keydown', onDockKeydown)
      document.addEventListener('mousedown', onDockMousedown)
      // ★ 2026-12-13（ui-polish P0-5）：转屏 / 窗口变化后重新 clamp 球位置、重排展开的面板。
      //   原来没有 resize 监听 ⇒ 手机横竖屏切换后球可能落在可视区外、面板超出屏幕。rAF 节流。
      var _dockRzRaf = 0
      var onDockResize = function () {
        try { cancelAnimationFrame(_dockRzRaf) } catch (e) { /* ignore */ }
        _dockRzRaf = requestAnimationFrame(function () {
          _dockRzRaf = 0
          try {
            if (wrap && wrap.style.display !== 'none' && wrap.style.left) {
              var maxX = Math.max(0, window.innerWidth - 60), maxY = Math.max(0, window.innerHeight - 60)
              var cx = Math.max(0, Math.min(maxX, wrap.offsetLeft)), cy = Math.max(0, Math.min(maxY, wrap.offsetTop))
              if (cx !== wrap.offsetLeft) wrap.style.left = cx + 'px'
              if (cy !== wrap.offsetTop) wrap.style.top = cy + 'px'
            }
            if (open) layoutPanel()
          } catch (e) { /* ignore */ }
        })
      }
      window.addEventListener('resize', onDockResize)
      window.addEventListener('orientationchange', onDockResize)
      // ★ P1-5：手机软键盘避让（adjustPan / 悬浮键盘时 visualViewport.height 缩小，同步写入 --qqs-kb；忽略双指缩放）
      var onVV = function () {
        try {
          var vv = window.visualViewport
          if (!vv || !panel || !open) return
          if (vv.scale && Math.abs(vv.scale - 1) > 0.05) {
            panel.style.setProperty('--qqs-kb', '0px')
            return
          }
          var kb = Math.max(0, Math.round(window.innerHeight - vv.height - (vv.offsetTop || 0)))
          panel.style.setProperty('--qqs-kb', kb + 'px')
          if (kb > 0) {
            var c = panel.querySelector('.dk-composer')
            if (c && document.activeElement && c.contains(document.activeElement) && typeof c.scrollIntoView === 'function') {
              c.scrollIntoView({ block: 'nearest' })
            }
          }
        } catch (e) { /* ignore */ }
      }
      try {
        if (window.visualViewport) {
          window.visualViewport.addEventListener('resize', onVV)
          window.visualViewport.addEventListener('scroll', onVV)
        }
      } catch (e) { /* ignore */ }
      function esc(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') }
      // ★ P1-2：请求合并（_inflight，带代际隔离）+ 只读 GET 短期缓存（_cache）+ 全局/分根代际防陈旧回填 + 结构化错误（apiR）
      var _inflight = new Map(), _cache = new Map(), _lastErr = {}, _epoch = {}, _globalEpoch = 0
      var API_TTL = {
        'accounts': 30e3,
        'group/accounts': 30e3,
        'group/target-groups': 30e3,
        'visibility': 60e3,
        'qun/members': 15e3,
        'known-chats': 15e3,
        'group/members_local': 15e3,
        'session-lookup': 15e3,
        // 绝对不能缓存（有副作用或需实时）：
        //   group/broadcast/list（不带 noadvance=1 会推进群发任务）
        //   qun/status / qun/poll / group/join-summary / chat/history / group/join_requests / group/mute_state
      }
      function apiEpoch(root) { return _epoch[root] || 0 }
      function cloneCachedRes(r) {
        if (!r || !r.data || typeof r.data !== 'object') return r
        try { return Object.assign({}, r, { data: JSON.parse(JSON.stringify(r.data)) }) } catch (e) { return r }
      }
      function matchApiPrefix(url, prefix) {
        var full = 'api/qqbot-settings/' + prefix
        return url === full || url.indexOf(full + '?') === 0 || url.indexOf(full + '/') === 0
      }
      function apiR(path, q, opt) {
        var url = 'api/qqbot-settings/' + path + (q ? '?' + q : '')
        var ttl = opt && opt.ttl != null ? opt.ttl : (API_TTL[path] || 0)
        if (path === 'group/broadcast/list' && /(^|&)noadvance=1(&|$)/.test(q || '') === false) ttl = 0
        var root = String(path || '').split('/')[0]
        var myEpoch = apiEpoch(root)
        var myGlobalEpoch = _globalEpoch
        var hit = _cache.get(url)
        if (ttl && hit && Date.now() - hit.at < ttl) return Promise.resolve(cloneCachedRes(hit.r))
        var inf = _inflight.get(url)
        // 只复用同代际的在途请求：写操作/切账号后的刷新绝不合并到写前旧 Promise
        if (inf && inf.epoch === myEpoch && inf.gEpoch === myGlobalEpoch) return inf.p
        var entry = { p: null, epoch: myEpoch, gEpoch: myGlobalEpoch }
        var p = fetch(url).then(function (res) {
          return res.json().catch(function () { return null }).then(function (j) {
            if (res.ok) return { ok: true, data: j, status: res.status }
            return { ok: false, err: (res.status === 401 || res.status === 403) ? 'auth' : 'server', status: res.status, data: j, url: url }
          })
        }).catch(function (e) { return { ok: false, err: 'network', status: 0, message: e && e.message ? String(e.message) : '', url: url } })
          .then(function (r) {
            if (_inflight.get(url) === entry) _inflight.delete(url)
            // 仅 HTTP ok、JSON 解析成功、业务未显式 ok:false、且局部与全局代际均未变化时回填缓存
            if (r.ok && r.data != null && r.data.ok !== false && ttl && apiEpoch(root) === myEpoch && _globalEpoch === myGlobalEpoch) {
              _cache.set(url, { at: Date.now(), r: cloneCachedRes(r) })
            }
            if (!r.ok) _lastErr[path] = r; else delete _lastErr[path]
            return r
          })
        entry.p = p
        _inflight.set(url, entry)
        return p
      }
      function api(path, q, opt) {
        return apiR(path, q, opt).then(function (r) { return r.ok ? r.data : null })
      }
      function apiInvalidate(prefix) {
        var pfx = String(prefix || '')
        var root = pfx.split('/')[0]
        _cache.forEach(function (_, k) { if (matchApiPrefix(k, pfx)) _cache.delete(k) })
        _inflight.forEach(function (_, k) { if (matchApiPrefix(k, pfx)) _inflight.delete(k) })
        _epoch[root] = apiEpoch(root) + 1
      }
      function apiClearCache() {
        _cache.clear()
        _inflight.clear()
        _globalEpoch += 1
        Object.keys(_epoch).forEach(function (k) { _epoch[k] = (_epoch[k] || 0) + 1 })
      }
      function apiPost(path, body) {
        var root = path.split('/')[0]
        apiInvalidate(root)
        return fetch('api/qqbot-settings/' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) })
          .then(function (r) { return r.json().catch(function () { return null }) })
          .catch(function () { return null })
          .then(function (res) {
            apiInvalidate(root)
            return res
          })
      }
      // ★ P1-2：dock 统一状态框（v2 用 .qqs-state / .qqs-skel；v1 回退 .dk-empty 原文案）
      function stateBox(kind, o) {
        o = o || {}
        var M = {
          network: ['📡', '连不上本机服务', '检查 DSH 是否还在运行'],
          auth: ['🔒', '登录状态已失效', '刷新页面后重试'],
          server: ['⚠️', o.biz ? '请求未成功' : ('服务出错了' + (o.status ? '（' + o.status + '）' : '')), o.biz && o.sub ? o.sub : '可以复制详情反馈给作者'],
          noTarget: ['🎯', '还没选聊天对象', '在上方下拉框里选一个群或私聊'],
        }
        if (!QQS_V2) {
          var fb = o.v1Text || (kind === 'loading' ? '加载中…' : ((M[kind] && M[kind][1]) || o.title || '暂无内容'))
          return '<div class="dk-empty">' + esc(fb) + '</div>'
        }
        if (kind === 'loading') return '<div class="qqs-skel" data-kind="loading"><i></i><i></i><i></i></div>'
        var m = M[kind] || [o.icon || '📭', o.title || '这里还没有内容', o.sub || '']
        var acts = ''
        if (kind === 'network') acts = '<button class="dk-btn" data-act="retry">重试</button>'
        else if (kind === 'auth') acts = '<button class="dk-btn" data-act="reload">刷新页面</button>'
        else if (kind === 'server') {
          var detail = o.detail || (o.url ? (o.url + ' HTTP ' + (o.status || '')) : ('HTTP ' + (o.status || '')))
          acts = '<button class="dk-btn" data-act="retry">重试</button>'
            + '<button class="dk-btn" data-act="copy-err" data-detail="' + esc(detail) + '">复制详情</button>'
        } else if (o.btn) {
          acts = o.btn
        }
        return '<div class="qqs-state" data-kind="' + esc(kind) + '">'
          + '<div class="qqs-state-ic">' + m[0] + '</div>'
          + '<div class="qqs-state-t">' + esc(m[1]) + '</div>'
          + (m[2] ? '<div class="qqs-state-s">' + esc(m[2]) + '</div>' : '')
          + (acts ? '<div class="qqs-state-act">' + acts + '</div>' : '')
          + '</div>'
      }
      function bizErrObj(d, fallbackMsg, path) {
        var msg = (d && (d.error || (d.err && d.err.human) || d.msg)) || fallbackMsg || '查询失败'
        return { ok: false, err: 'server', status: 0, biz: true, data: d, message: msg, url: 'api/qqbot-settings/' + path }
      }
      function errStateBox(errObj, path, v1Text) {
        return stateBox(errObj.err, {
          status: errObj.status,
          biz: !!errObj.biz,
          sub: errObj.biz ? errObj.message : '',
          detail: errDetailOf(errObj, path),
          v1Text: v1Text,
        })
      }
      function errDetailOf(r, path) {
        if (!r) return path || ''
        var msg = (r.data && (r.data.error || r.data.msg)) || r.message || ''
        return (r.url || path || '') + ' status=' + (r.status || 0) + (msg ? ' ' + msg : '')
      }
      // ★ 4.5③：所有 qun/* 请求都带当前实例 ns —— 多账号下不带就会读写到"第一个启用实例"，
      //   踢人踢错号 / 退出登录清错凭据 / 二维码显示成别人家的。
      function nsQ() { return state.ns ? 'ns=' + encodeURIComponent(state.ns) : '' }
      function nsBody(extra) { return Object.assign({ ns: state.ns || '' }, extra || {}) }
      // ── 红点: 入群申请待审汇总(各实例 pending 数之和, 不弹窗) ──
      function refreshBadge() {
        return api('group/join-summary').then(function (d) {
          if (!d || !d.ok || !Array.isArray(d.items)) return
          var n = 0
          d.items.forEach(function (it) { n += (it.pending || 0) })
          if (n > 0) { badge.style.display = 'block'; badge.textContent = n > 99 ? '99+' : String(n) }
          else badge.style.display = 'none'
          _dockPending = n
          try { if (n > 0) ball.classList.add('qqs-alert'); else ball.classList.remove('qqs-alert') } catch (eA) {}
          try { if (window.__qqsRefreshDock) window.__qqsRefreshDock() } catch (eB) {}
          if (panel && open) { var b = panel.querySelector('.dk-join-badge'); if (b) b.style.display = n > 0 ? 'inline-block' : 'none'; if (b) b.textContent = n > 99 ? '99+' : String(n) }
        })
      }
      refreshBadge()
      // ★ P1-3：统一迁入 qqsTicker（30s 常驻；面板关闭且外层 wrap 在非 QQ 会话隐藏时跳过轮询）
      qqsTicker.add('dock:badge', 30000, function () {
        if (!open && wrap && wrap.style.display === 'none') return
        return refreshBadge()
      })
      try {
        window.__qqsDockCleanup = function () {
          try { closePanel() } catch (e) {}
          try {
            Object.keys(qqsTicker._tasks || {}).forEach(function (k) {
              if (k.indexOf('dock:') === 0) qqsTicker.remove(k)
            })
          } catch (e) {}
          try { document.removeEventListener('keydown', onDockKeydown) } catch (e) {}
          try { document.removeEventListener('mousedown', onDockMousedown) } catch (e) {}
          try { window.removeEventListener('resize', onDockResize); window.removeEventListener('orientationchange', onDockResize) } catch (e) {}
          try {
            if (window.visualViewport) {
              window.visualViewport.removeEventListener('resize', onVV)
              window.visualViewport.removeEventListener('scroll', onVV)
            }
          } catch (e) {}
        }
      } catch (e) {}

      // ── 面板状态(每个实例独立保存, 切回不丢) ──
      var _paintQueued = false
      var _paintCount = 0
      var _activePane = null
      var _lastPaneNs = ''
      function dockPaneMode() {
        try { return typeof localStorage === 'undefined' || localStorage.getItem('qqs-dock-pane') !== '0' } catch (e) { return true }
      }
      function qPane(sel) {
        if (_activePane && !_activePane.hidden) {
          var hit = _activePane.querySelector(sel)
          if (hit) return hit
        }
        return panel ? panel.querySelector(sel) : null
      }
      function qPaneAll(sel) {
        if (_activePane && !_activePane.hidden) return _activePane.querySelectorAll(sel)
        return panel ? panel.querySelectorAll(sel) : []
      }
      // ★ P2-2 步骤 4：按 key 局部更新列表（保留未变行、文本编辑控件聚焦时不重建行但仍同步同行业务按钮/复选框状态）
      function isTextEditingEl(el) {
        if (!el || !el.tagName) return false
        var tag = String(el.tagName).toUpperCase()
        if (tag === 'TEXTAREA' || tag === 'SELECT') return true
        if (tag === 'INPUT') {
          var tp = String(el.type || 'text').toLowerCase()
          return tp !== 'checkbox' && tp !== 'radio' && tp !== 'button' && tp !== 'submit' && tp !== 'reset'
        }
        return false
      }
      function morphList(container, items, keyOf, renderRow) {
        if (!container) return
        if (!container.__isMorph) {
          container.innerHTML = ''
          container.__isMorph = true
        }
        var activeEl = null
        try { activeEl = document.activeElement } catch (e) { activeEl = null }
        var existing = new Map()
        var ch = container.firstElementChild
        while (ch) {
          var next = ch.nextElementSibling
          var k = ch.getAttribute('data-mkey')
          if (k != null && !existing.has(k)) existing.set(k, ch)
          else container.removeChild(ch)
          ch = next
        }
        var keepKeys = new Set()
        var i
        for (i = 0; i < items.length; i++) keepKeys.add(String(keyOf(items[i], i)))
        existing.forEach(function (node, k) {
          if (!keepKeys.has(k) && node.parentNode === container) container.removeChild(node)
        })
        var tmp = null
        for (i = 0; i < items.length; i++) {
          var key = String(keyOf(items[i], i))
          var html = renderRow(items[i], i)
          var node = existing.get(key)
          if (node) {
            var hasFocus = !!(activeEl && node.contains(activeEl))
            if (node.__mhtml !== html) {
              if (!tmp) tmp = document.createElement('div')
              tmp.innerHTML = html
              var fresh = tmp.firstElementChild
              if (hasFocus && fresh) {
                // 聚焦行原地同步：保留节点与键盘焦点（涵盖文本框、复选框与按钮），同时同步根节点样式与控件状态
                var freshStyle = fresh.getAttribute('style')
                if (freshStyle == null) node.removeAttribute('style')
                else if (node.getAttribute('style') !== freshStyle) node.setAttribute('style', freshStyle)
                if (node.className !== fresh.className) node.className = fresh.className
                var oldBtns = node.querySelectorAll('button'), newBtns = fresh.querySelectorAll('button')
                for (var bi = 0; bi < oldBtns.length && bi < newBtns.length; bi++) {
                  oldBtns[bi].disabled = newBtns[bi].disabled
                  if (oldBtns[bi].textContent !== newBtns[bi].textContent) oldBtns[bi].textContent = newBtns[bi].textContent
                }
                var oldCbs = node.querySelectorAll('input[type="checkbox"]'), newCbs = fresh.querySelectorAll('input[type="checkbox"]')
                for (var ci = 0; ci < oldCbs.length && ci < newCbs.length; ci++) {
                  oldCbs[ci].checked = newCbs[ci].checked
                  oldCbs[ci].disabled = newCbs[ci].disabled
                }
                node.__mhtml = html
              } else if (fresh) {
                fresh.setAttribute('data-mkey', key)
                fresh.__mhtml = html
                container.replaceChild(fresh, node)
                node = fresh
              }
            }
          } else {
            if (!tmp) tmp = document.createElement('div')
            tmp.innerHTML = html
            node = tmp.firstElementChild
            if (node) {
              node.setAttribute('data-mkey', key)
              node.__mhtml = html
            }
          }
          if (node) {
            var ref = container.children[i] || null
            if (ref !== node) container.insertBefore(node, ref)
          }
        }
      }
      function memberRowH() {
        try { return (window.matchMedia && window.matchMedia('(pointer:coarse)').matches) ? 52 : 40 } catch (e) { return 40 }
      }
      function clearVlist(box) {
        if (!box) return
        if (box.__vraf) { try { cancelAnimationFrame(box.__vraf) } catch (e) {} ; box.__vraf = 0 }
        if (box.__vbound) { box.onscroll = null; box.__vbound = false }
        box.__vin = null
        box.__vitems = null
        box.__vpaint = null
      }
      // ★ P2-1：成员列表窗口化渲染（>200 人时只渲染视口附近约 25–35 行；滚动/重画保焦点与选区）
      function vlist(box, items, rowH, renderRow) {
        if (!box) return
        box.__isMorph = false
        box.style.position = 'relative'
        box.style.overflowY = 'auto'
        if (!box.style.maxHeight) box.style.maxHeight = '60vh'
        var inner = box.__vin
        if (!inner || inner.parentNode !== box) {
          box.innerHTML = ''
          inner = document.createElement('div')
          inner.className = 'dk-vlist-inner'
          box.appendChild(inner)
          box.__vin = inner
        }
        box.__vitems = items
        box.__vrowH = rowH
        box.__vrender = renderRow
        function paint() {
          var it = box.__vitems || []
          var rh = box.__vrowH || 40
          var hgt = box.clientHeight || 400
          var maxTop = Math.max(0, it.length * rh - hgt)
          var top = box.scrollTop || 0
          if (top > maxTop) { top = maxTop; box.scrollTop = top }
          var s = Math.max(0, Math.floor(top / rh) - 8)
          var e = Math.min(it.length, Math.ceil((top + hgt) / rh) + 8)
          // 策略 A：记住当前聚焦输入框的 data-min 与选区，重画后无缝恢复焦点与光标
          var fMid = null, fStart = null, fEnd = null
          try {
            var ae = document.activeElement
            if (ae && inner.contains(ae) && ae.getAttribute) {
              fMid = ae.getAttribute('data-min')
              if (fMid != null) { fStart = ae.selectionStart; fEnd = ae.selectionEnd }
            }
          } catch (eF) {}
          inner.style.cssText = 'position:relative;height:' + (it.length * rh) + 'px'
          var html = ''
          for (var i = s; i < e; i++) {
            html += '<div class="dk-vrow" style="position:absolute;left:0;right:0;top:' + (i * rh) + 'px;height:' + rh + 'px;box-sizing:border-box;display:flex;align-items:center">' + box.__vrender(it[i], i) + '</div>'
          }
          inner.innerHTML = html
          if (fMid != null) {
            try {
              var restored = null
              var inps = inner.querySelectorAll('input[data-min]')
              for (var k = 0; k < inps.length; k++) {
                if (inps[k].getAttribute('data-min') === fMid) { restored = inps[k]; break }
              }
              if (restored) {
                restored.focus()
                if (typeof fStart === 'number' && typeof fEnd === 'number' && restored.setSelectionRange) {
                  restored.setSelectionRange(fStart, fEnd)
                }
              }
            } catch (eR) {}
          }
        }
        box.__vpaint = paint
        if (!box.__vbound) {
          box.__vbound = true
          box.onscroll = function () {
            if (box.__vraf) return
            if (typeof requestAnimationFrame === 'function') {
              box.__vraf = requestAnimationFrame(function () { box.__vraf = 0; if (box.__vpaint) box.__vpaint() })
            } else if (box.__vpaint) {
              box.__vpaint()
            }
          }
        }
        paint()
      }
      function curChatPeerKey() {
        var sc = state.sendScope === 'c2c' ? 'c2c' : 'group'
        var pid = sc === 'c2c' ? (state.sendTo || '') : (state.gid || '')
        return (state.ns || '') + '|' + sc + '|' + pid
      }
      function isChatSendingNow() {
        return state.chatBusy === 'send' || state._chatSending === true
      }
      function switchChatDraft(oldKey, newKey) {
        if (oldKey === newKey) return
        if (!state.chatDraftsBy) state.chatDraftsBy = {}
        if (oldKey && !/\|$/.test(oldKey)) {
          if (state.chatText) state.chatDraftsBy[oldKey] = state.chatText
          else delete state.chatDraftsBy[oldKey]
        }
        state.chatText = (newKey && !/\|$/.test(newKey) && state.chatDraftsBy[newKey]) ? state.chatDraftsBy[newKey] : ''
        state._chatTextDirty = true
        if (typeof renderChatInput === 'function') renderChatInput()
      }
      function syncJumpLatest(b) {
        try {
          if (!panel || !b) return
          var jb = panel.querySelector('#dk-jump-latest')
          if (!jb) return
          if (state.chatHasNewer || (b.scrollHeight - b.scrollTop - b.clientHeight) > 40) jb.classList.add('on')
          else jb.classList.remove('on')
        } catch (e) { /* ignore */ }
      }
      var _chatReqSeq = 0
      function invalidateChat() {
        _chatReqSeq += 1
        state.chatItems = []
        state.chatOldest = 0
        state.chatNewest = 0
        state.chatMore = false
        state.chatHasNewer = false
        state.chatErr = ''
        state.chatErrObj = null
        if (state.chatBusy !== 'send') state.chatBusy = ''
        state.chatPeerKey = ''
        state._chatDirty = true
        state._chatVer = (state._chatVer || 0) + 1
      }
      function syncFooterInputs() {
        if (!panel) return
        var fh = panel.querySelector('.dk-footer-host') || panel
        var gi = fh.querySelector('#dk-bindgid')
        if (gi && gi.value !== (state.bindGid || '')) gi.value = state.bindGid || ''
        var ni = fh.querySelector('#dk-bindname')
        if (ni && ni.value !== (state.bindName || '')) ni.value = state.bindName || ''
      }
      var state = { ns: '', accts: [], gid: '', groups: [], tab: 'chat', sendScope: 'group', sendTo: '', sendName: '', sendText: '', insertCtx: true, targetQ: '', chatSideQ: '', c2cs: [], joins: null, mutes: null, members: null, memberQ: '', muteSecs: '60', muteSecsBy: {}, bindGid: '', bindName: '', msg: '', busy: '', wantPeer: null, lookedUp: false, detected: null, detectedHit: null, chatItems: [], chatMore: false, chatBusy: '', chatErr: '', chatOldest: 0, chatNewest: 0, chatPeerKey: '', _chatDirty: false, _chatVer: 0, _chatSending: false, _chatSendLabel: '', _chatTextDirty: false, chatText: '', chatDraftsBy: {}, chatIns: true, outMode: '', outRev: undefined, bpEvents: [], bpSel: null, bpDraft: null, bpExt: null, bpExtBusy: '', bpReq: '', bpReqHint: '', bpSrcText: null, bpSrcPath: '', rosterSel: {}, rosterScope: 'all', rosterQ: '', hubSid: '', hubRev: undefined, hubBusy: '', hubMsg: '', gaEnabled: false, gaPoll: false, gaPollWake: true, gaHubNotify: true, gaNotifyGroup: true, gaInterval: 5, gaMinCount: 1, gaMsg: '', gaBusy: '', bcDraft: null, bcTasks: null, cardMd: '', cardBtns: '', cardGid: '', cardBusy: '', cardQ: '', tgGroups: [], tgCur: '', hammerSub: 'mute', arOn: false, arMode: 'keep', arKws: '', arKinds: [], arMute: 0, arDry: false, arMsg: '', qunLogged: null, qunUin: '', qunGroups: [], qunGc: '', qunKw: '', qunMembers: [], qunCount: 0, qunQr: false, qunMsg: '', qunBusy: false, qunLoading: false }
      // ★ 2026-10-27：把 state 暴露到 window —— 模块级的 mountDockCard 拿不到这个闭包变量，
      //   扩展卡片要读当前 ns / gid 只能从这里取。
      try { window.__qqsDockState = state } catch (e) { /* ignore */ }
      // ★ 2026-11-26（issue #94）：拉一次可见性配置，供 dockOn() 用。
      //   失败就保持 undefined ⇒ dockOn 全部返回 true（与旧版一致）。
      // ★ 复审 C：这里 state.ns 此刻必然是 ''（要等 loadAccts 的异步回调才赋值），
      //   多账号时读的是主实例。所以封成函数，ns 确定后再调一次。
      // ★ 复审 Q3：值没变就不重绘 —— renderPanel() 会连带 reDetectAndSelect()，
      //   把用户正在操作的目标/光标重置掉。
      function loadVisibility() {
        try {
          fetch(READ + (state.ns ? '?ns=' + encodeURIComponent(state.ns) : ''), { cache: 'no-store' })
            .then(function (r) { return r.json().catch(function () { return null }) })
            .then(function (j) {
              var next = (j && j.value && j.value.visibility) || null
              var same = JSON.stringify(next) === JSON.stringify(window.__qqsVisibility || null)
              window.__qqsVisibility = next
              if (!same) { try { if (typeof renderPanel === 'function') renderPanel() } catch (e) { /* ignore */ } }
            })
            .catch(function () { /* ignore */ })
        } catch (e) { /* ignore */ }
      }
      loadVisibility()
      // 🗂 自定义目标分组(仿 QQ 分组): 2026-09-12 起**host 持久化**({dataRoot}/.qqbot/target-groups.json),
      // localStorage 只当秒开缓存 —— 这样 **AI 与主人共用同一份分组**(agent 侧 broadcast_send 可直接写分组名群发),
      // 顺带修掉"换个浏览器分组就没了"的老毛病。
      // 结构: [{ id, name, members: ['group:xxx' | 'c2c:yyy', ...] }]
      function tgStorageKey(ns) { return 'qqs-target-groups:' + (ns || 'default') }
      function readLocalTgGroups(ns) {
        try {
          var raw = localStorage.getItem(tgStorageKey(ns))
          if (raw) { var arr = JSON.parse(raw); if (Array.isArray(arr)) return arr }
          if (!ns || ns === 'im-qqbot') {
            var legacy = localStorage.getItem('qqs-target-groups')
            if (legacy) { var larr = JSON.parse(legacy); if (Array.isArray(larr)) return larr }
          }
        } catch (e) {}
        return []
      }
      state.tgGroupsNs = ''
      state.tgGroups = readLocalTgGroups('')
      function saveTgGroups() {
        var nsNow = state.ns || ''
        state.tgGroupsNs = nsNow
        try { localStorage.setItem(tgStorageKey(nsNow), JSON.stringify(state.tgGroups || [])) } catch (e) {}
        try {
          apiPost('group/target-groups', { ns: nsNow || undefined, groups: state.tgGroups || [] })
        } catch (e) {}
      }
      function loadTgGroupsFromHost() {
        var reqNs = state.ns || ''
        if (state.tgGroupsNs !== reqNs) {
          state.tgGroupsNs = reqNs
          state.tgGroups = readLocalTgGroups(reqNs)
        }
        api('group/target-groups', reqNs ? 'ns=' + encodeURIComponent(reqNs) : '')
          .then(function (d) {
            if (!d || !d.ok) return
            if ((state.ns || '') !== reqNs) return   // ⚠️ 不能写成 state.ns !== reqNs（undefined !== '' 会误丢合法回包）
            var _tgBefore = JSON.stringify(state.tgGroups || [])   // ★ 2026-12-13：数据没变就不重绘（原来每次都重绘 → 死循环）
            var host = Array.isArray(d.groups) ? d.groups : []
            var local = Array.isArray(state.tgGroups) ? state.tgGroups : []
            if (host.length === 0) {
              if (local.length > 0) saveTgGroups()
            } else if (local.length === 0) {
              state.tgGroups = host
              try { localStorage.setItem(tgStorageKey(reqNs), JSON.stringify(host)) } catch (e) {}
            } else {
              var byId = {}, order = []
              var put = function (g, localWinsIfMore) {
                if (!g || !g.id) return
                var old = byId[g.id]
                if (!old) { byId[g.id] = g; order.push(g.id); return }
                var a = (old.members || []).length, b = (g.members || []).length
                if (localWinsIfMore ? b > a : b >= a) byId[g.id] = g
              }
              host.forEach(function (g) { put(g, false) })
              local.forEach(function (g) { put(g, true) })
              var merged = order.map(function (id) { return byId[id] })
              state.tgGroups = merged
              try { localStorage.setItem(tgStorageKey(reqNs), JSON.stringify(merged)) } catch (e) {}
              if (JSON.stringify(merged) !== JSON.stringify(host)) saveTgGroups()
            }
            if ((state.tab === 'roster' || state.tab === 'broadcast') && JSON.stringify(state.tgGroups || []) !== _tgBefore) paintBody()
          }).catch(function () {})
      }
      // 📇 群组管理 M1: 勾选集合本地持久化(刷新/重开不丢, 供后续群发/批量操作使用)
      try { var _rs = localStorage.getItem('qqs-roster-sel'); if (_rs) { var _rso = JSON.parse(_rs); if (_rso && typeof _rso === 'object') state.rosterSel = _rso } } catch (e) {}
      var chatFlash = '' // 发送结果/错误提示(短时展示, 不被列表计数覆盖)
      // @ mention(输入框敲 @ 弹成员候选): 群聊目标才启用
      var atM = { members: [], open: false, kw: '', idx: 0, range: null, key: '' }
      function loadAccts() {
        api('accounts').then(function (d) {
          var list = (d && Array.isArray(d.instances) ? d.instances : []).filter(function (a) { return !a.disabled })
          state.accts = list
          if (list.length && !state.ns) {
            // 优先跟随 web 当前会话绑定的 QQ 目标(session-lookup); 未命中才回落到第一个实例
            reDetectAndSelect()
          } else if (list.length && state.ns) { /* 保持 */ paintHead(); paintDetect() } else { state.ns = ''; paintHead(); paintDetect() }
        })
      }
      // 读 web 当前会话(sessionId)并反查它是否挂在某个 qqbot 的群/私聊上
      // 权威源优先: sessions.list 的 current 或 mainView 引用（兼容新旧宿主）;
      // 兜底: localStorage 'dsh.sessions.current'(宿主持久化镜像, 每次切换实时写)。
      function readCurrentSessionId() {
        try {
          if (sessionsSvc && sessionsSvc.list && typeof sessionsSvc.list.getSnapshot === 'function') {
            var snap = sessionsSvc.list.getSnapshot()
            var sid = sessionIdFromSnapshot(snap)
            if (sid) { state.detected = { src: 'sessions.list', sid: sid, title: (snap.byId && snap.byId[sid] && (snap.byId[sid].displayTitle || snap.byId[sid].title)) || '' }; return sid }
          }
        } catch (e) {}
        try { var raw = localStorage.getItem('dsh.sessions.current'); if (raw) { var o = JSON.parse(raw); if (o && o.sessionId) { state.detected = { src: 'localStorage', sid: o.sessionId, title: '' }; return o.sessionId } } } catch (e) {}
        state.detected = { src: 'none', sid: '', title: '' }
        return ''
      }
      var _lookupSessionSeq = 0
      function lookupCurrentSession(cb) {
        var sid = readCurrentSessionId()
        var reqNs = state.ns || ''
        if (!sid) {
          // 当前 Web 无活跃会话时清掉旧命中，防止 saveCtxless / pm 沿用上一个会话的 detectedHit
          state.detectedHit = null
          state.detectedHitSid = ''
          state.detectedHitNs = ''
          cb(null, { ok: true, stale: false })
          return
        }
        var seq = ++_lookupSessionSeq
        api('session-lookup', 'sessionId=' + encodeURIComponent(sid)).then(function (d) {
          var curSidNow = ''
          try { curSidNow = readCurrentSessionId() || '' } catch (e) {}
          // 丢弃旧请求回包：在改写共享 state.detectedHit 之前先校验 seq / SID / 账号，防切会话串写
          if (seq !== _lookupSessionSeq || curSidNow !== sid || (state.ns || '') !== reqNs) {
            cb(null, { ok: false, stale: true })
            return
          }
          if (!d || !d.ok) {
            cb(null, { ok: false, stale: false })
            return
          }
          if (Array.isArray(d.hits) && d.hits.length) {
            state.detectedHit = d.hits[0]
            state.detectedHitNs = state.ns || ''   // ★ 记下命中时的账号归属（兔子 Major #1）
            state.detectedHitSid = sid              // ★ 记下命中时的 Web 会话 id（兔子 Major：同账号切会话防串）
            cb(d.hits[0], { ok: true, stale: false })
            return
          }
          state.detectedHit = null
          state.detectedHitSid = sid
          cb(null, { ok: true, stale: false })
        }).catch(function () {
          var curSidNow = ''
          try { curSidNow = readCurrentSessionId() || '' } catch (e) {}
          var stale = seq !== _lookupSessionSeq || curSidNow !== sid || (state.ns || '') !== reqNs
          cb(null, { ok: false, stale: stale })
        })
      }
      function curDataDir() {
        var ac = null; state.accts.forEach(function (a) { if (a.ns === state.ns) ac = a })
        return ac ? (ac.dataDir || '') : ''
      }
      function outNsQ() { return state.ns ? 'ns=' + encodeURIComponent(state.ns) : '' }
    // ── 无上下文模式（2026-09-27）：按会话保存；当前对象 = 选中的群/人 ──
    function ctxlessKey() {
      // sessionKey 格式与插件一致: qqbot:${appId}:${kind}:${peerId}（非 QQ 平台: im:${platform}:${appId}:${kind}:${peerId}）
      // 目标群优先取【当前会话命中的那个】(单会话设置跟随当前会话)，回落面板里选中的群。
      var ac = null
      if (state.accts) state.accts.forEach(function (a) { if (a.ns === state.ns || a.id === state.ns) ac = a })
      // appId 多字段兜底（state.accts 的字段名不同版本可能不同）
      var appId = ''
      if (ac) appId = String(ac.appId || ac.appid || ac.appID || ac.id || '')
      if (!appId) { try { appId = String(state.acctAppId || '') } catch (e) {} }
      // 兜底：从顶栏显示串里抠 6~12 位数字（形如 "im-qqbot-2 (1900000000)"）
      if (!appId && panel) {
        try {
          var m = String(panel.textContent || '').match(/\((\d{6,12})\)/)
          if (m) appId = m[1]
        } catch (e) {}
      }
      var prefix = sessionKeyPrefixForAcct(ac, appId)
      // ★ 优先用「顶栏命中的当前会话」—— 群/私聊通用（2026-10-01 修：原来只支持群，私聊保存会报未命中）
      var hit = state.detectedHit
      if (hit && hit.peerId && prefix) {
        var kind = (hit.scope === 'c2c') ? 'c2c' : 'group'
        return prefix + ':' + kind + ':' + String(hit.peerId)
      }
      // 回落：面板里选中的群
      var gid = ''
      try { gid = curHitGid() || '' } catch (e) { gid = '' }
      if (!gid) gid = state.gid || ''
      if (!prefix || !gid) return ''
      return prefix + ':group:' + gid
    }
    // ★ 2026-12-05：绑定时定义的那个「模式联动 sync」，挂到这里让 loadCtxless 拿到 ——
    //   否则 load 回来后只改了勾选，`segkeep/segscore` 的 disabled 还停在渲染时的旧状态
    //   （首次打开面板、会话已开分段压缩时，两个输入框是灰的，用户点不进去）。
    var syncCtxlessMode = null
    // ── 📝 单会话群守则(2026-12-14 需求 B)────────────────────────────
    //   存储在后端的 session-prompt-store（按 appId 分文件，多实例隔离）。
    //   这里只负责：拼 sessionKey → 读 → 写 → 删。
    /** 当前实例的 appId（用于拼 sessionKey；拿不到就空串） */
    /**
     * 本页操作的实例 ns。
     *
     * ★ 2026-12-14 复审修（Gemini Major）：原来 `curAppIdForSp()` 内部兜底了
     *   `state.ns` 为空的情况（取唯一实例 / 'im-qqbot'），但三个请求函数发的却是
     *   `var reqNs = curNsForSp()` —— **两处口径分叉**。
     *   后果：只有一个启用实例且它不叫 'im-qqbot'（如只剩 im-qqbot-2）、而 state.ns
     *   还没选中时，前端拿 im-qqbot-2 的 appId 拼 sessionKey，请求却传 ns=''，
     *   后端会默认落回 'im-qqbot' ⇒ 要么 404，要么把 im-qqbot-2 的 key 写进 im-qqbot 的文件。
     *   ⇒ 抽成这个函数，取 appId 和发请求**共用同一份 ns**。
     */
    function curNsForSp() {
      var list = state.accts || []
      return state.ns || (list.length === 1 && list[0] ? list[0].id : 'im-qqbot')
    }
    function curAcctForSp() {
      var list = state.accts || []
      var targetNs = curNsForSp()
      for (var i = 0; i < list.length; i += 1) {
        if (list[i] && (list[i].ns === targetNs || list[i].id === targetNs)) return list[i]
      }
      return null
    }
    function curAppIdForSp() {
      var ac = curAcctForSp()
      if (!ac) return ''
      var raw = String(ac.appId || '').trim()
      // ★ 环境变量占位值不能拿来拼 sessionKey（会拼出 qqbot:__FROM_ENV__:... 脏键）
      //   已知边界：纯靠 QQBOT_APPID 跑的账号在这里会被判"无 appId"（UI 提示去配账号）。
      if (!raw || raw === '__FROM_ENV__' || raw.indexOf('process.env') === 0) return ''
      return raw
    }
    /**
     * 当前会话的 sessionKey（QQ：`qqbot:${appId}:${scope}:${peerId}`；非 QQ 官方 IM：`im:${platform}:${appId}:${scope}:${peerId}`）。
     * ⚠️ 与后端 session-manager.ts 的 sessionKeyForPeer 拼法**必须完全一致** —— 否则读写的不是同一条记录。
     */
    function curSessionKeyForSp() {
      var hit = state.detectedHit
      if (!hit || !hit.peerId) return ''
      // ★ 2026-12-14 复审修（兔子 Major #1）：先校验"命中归属"与"当前账号"一致。
      //   切账号只改 state.ns、不清 detectedHit 时，会拿 B 的 appId 拼 A 的 peerId
      //   ⇒ 保存直接写进 B 的会话配置文件，A 的配置纹丝不动。
      var targetNs = curNsForSp()
      var hitNs = String(hit.ns || state.detectedHitNs || '')
      if (hitNs && hitNs !== targetNs) return ''
      // ★ 2026-12-14 复审修（兔子 Major）：同账号内切 Web 会话时，sessions.list 订阅
      //   只刷新显隐、不更新 detectedHit ⇒ 账号校验照样过 ⇒ 会把 A 会话的 key 提交给 B。
      //   ⇒ 比对"命中时的 SID"与"当前 SID"，不一致直接拒绝。
      try {
        var curSid = readCurrentSessionId()
        if (state.detectedHitSid && curSid && state.detectedHitSid !== curSid) return ''
      } catch (e2) { /* ignore */ }
      var ac = curAcctForSp()
      var appId = curAppIdForSp()
      if (!appId) return ''
      if (hit.appId && String(hit.appId) !== appId) return ''
      var prefix = sessionKeyPrefixForAcct(ac, appId)
      if (!prefix) return ''
      return prefix + ':' + hit.scope + ':' + hit.peerId
    }
    /**
     * 当前会话的配置是否**已经成功读取过**。
     *
     * ★ 2026-12-14 复审修（兔子 Major #2）：GET 成功前 state.sessionPrompt 是 null，
     *   单选框默认落到「跟随全局」；此时点保存会走 clearSessionPromptEntry() **发出 DELETE**
     *   —— 把服务端可能存在的 override 直接删掉。必须等读到确定结果才允许写。
     */
    function isSpReadyFor(key, ns) {
      var sp = state.sessionPrompt
      return !!(sp && sp.loaded === true && key && sp.key === key && sp.ns === ns)
    }
    /**
     * 记下正在编辑的草稿（按 ns + key 隔离）。
     *
     * ★ 2026-12-14 复审修（兔子 Minor）：`loadLocalModel()` / `loadGroups()` / `loadC2cs()`
     *   异步完成后会调 `paintBody()` 重绘 —— 草稿只活在 DOM 里的话会被冲掉、退回已保存文本。
     *   存进 state 后，渲染分支优先用它。
     */
    /**
     * 记下正在编辑的草稿（按 ns + key 隔离，**分别标脏**）。
     *
     * ★ 2026-12-14 复审修（兔子 Minor）：必须区分「改过模式」和「改过正文」——
     *   首次 GET 还没回来时用户先点了「追加到全局」，若把尚未加载的空正文也当草稿，
     *   就会拦住服务器正文 X 的回填，一点保存就拿空串把 X 覆盖了。
     */
    function rememberSpDraft(part) {
      if (!panel) return
      var key = curSessionKeyForSp()
      if (!key) return
      var ns = curNsForSp()
      var prev = currentSpDraft(key, ns)
      var next = prev
        ? { key: key, ns: ns, modeDirty: !!prev.modeDirty, mode: prev.mode, textDirty: !!prev.textDirty, text: prev.text }
        : { key: key, ns: ns, modeDirty: false, mode: 'append', textDirty: false, text: '' }
      if (part === 'mode') {
        var modeEl = panel.querySelector('input[name="dk-sp-mode"]:checked')
        next.modeDirty = true
        next.mode = modeEl ? modeEl.value : 'follow'
      } else if (part === 'text') {
        var textEl = panel.querySelector('#dk-sp-text')
        next.textDirty = true
        next.text = textEl ? String(textEl.value || '') : ''
      }
      state.spDraft = next
    }

    /** 取「命中当前 key + ns」的草稿（没有就 null）—— 兔子 Minor：多处判据统一走它 */
    function currentSpDraft(key, ns) {
      var d = state.spDraft
      return (d && key && d.key === key && d.ns === ns) ? d : null
    }
    /** 写 tip（红/绿分开）—— 每次都重新查 DOM，不缓存节点（面板会重绘） */
    function setSpHint(msg, isErr) {
      var hint = panel ? panel.querySelector('#dk-sp-hint') : null
      if (!hint) return
      hint.style.color = isErr ? '#e03131' : '#2f9e44'
      hint.textContent = msg
    }
    /** sp 请求序号：防止慢请求晚到覆盖新会话的状态（Gemini Major #2） */
    /** 读序号：只用于丢弃过期的 GET（原来与写共用 ⇒ 后台重绘的 GET 会作废飞行中的 DELETE） */
     var spLoadSeq = 0
    /** 写序号：保存 / 删除共用 */
     var spWriteSeq = 0
    /** 渲染时暂存的正文（重绘后由 bindBodyEvents 用 .value 回填，避免首个换行被 textarea 吞掉） */
     var spRenderText = ''
    /**
     * 纯 DOM 同步（**不碰 paintBody**）。
     *
     * ⚠️ 2026-12-14 复审修（Gemini P0）：原来 loadSessionPrompt / clearSessionPromptEntry
     *   在回调里调 paintBody() —— 而 paintBody() 又会调 bindBodyEvents()，后者再调
     *   loadSessionPrompt() ⇒ **无限循环请求 + 死命重绘 DOM**，输入框刚敲字就被刷空。
     *   改成只同步 DOM：不失焦、不丢提示、也不触发重绘。
     *
     * @param hintText 传 undefined = 不动提示；传 '' = 清空
     * @param isErr    true = 红字
     */
    function syncSpDom(hintText, isErr, opts) {
      var opt = opts || {}
      var syncText = opt.syncText !== false   // 默认 true；传 false = 不动 textarea
      var syncMode = opt.syncMode !== false
      if (!panel || !open || state.tab !== 'session' || (state.stTab || 'lm') !== 'sp') return
      var key = curSessionKeyForSp()
      // ★ 只渲染"当前会话"的那份 —— 否则从群 A 切到群 B 时会闪出 A 的守则
      var sp = (state.sessionPrompt && state.sessionPrompt.key === key && state.sessionPrompt.ns === curNsForSp()) ? state.sessionPrompt : null
      var max = (sp && sp.maxChars) || 2000
      var entry = (sp && sp.entry) || null
      // ★ enabled:false 的条目后端实际走全局守则 ⇒ UI 必须显示为「跟随全局」（否则欺骗用户）
      var follow = !entry || entry.enabled === false
      var mode = follow ? 'follow' : (entry.mode === 'override' ? 'override' : 'append')
      var text = (entry && typeof entry.text === 'string') ? entry.text : ''

      if (syncMode) {
        Array.prototype.forEach.call(panel.querySelectorAll('input[name="dk-sp-mode"]'), function (r) {
          r.checked = (r.value === mode)
        })
        var ta0 = panel.querySelector('#dk-sp-text')
        if (ta0) ta0.disabled = follow
      }
      var ta = panel.querySelector('#dk-sp-text')
      if (ta) {
        if (syncText) ta.value = text
        ta.maxLength = max
      }
      var cnt = panel.querySelector('#dk-sp-count')
      if (cnt) {
        // 字数按**框里真实内容**算（用户可能正在编辑）
        cnt.textContent = String(ta ? ta.value : text).length + ' / ' + max + ' 字'
        // ★ 兔子 Minor：按当前勾选的 radio 判，而不是服务端 follow（否则 syncMode=false 时字数区会莫名变灰）
        var selNow = panel.querySelector('input[name="dk-sp-mode"]:checked')
        cnt.style.opacity = (selNow && selNow.value === 'follow') ? '0.4' : '1'
      }
      // 保存按钮可用态（GET 回来前是 disabled）
      var sb = panel.querySelector('#dk-sp-save')
      if (sb) sb.disabled = !isSpReadyFor(key, curNsForSp())
      if (hintText !== undefined) setSpHint(hintText, isErr)
    }
    /** 编辑版本号：GET/POST 回包时只对"用户没再改过"的控件回填（兔子 Minor #3） */
    var spTextVer = 0
    var spModeVer = 0
    /** 同会话写操作串行队列：防止 POST 与 DELETE 服务端乱序（兔子 Minor #4） */
    var spWriteChains = {}
    function enqueueSpWrite(chainKey, task) {
      var prev = spWriteChains[chainKey] || Promise.resolve()
      var next = prev.catch(function () {}).then(task)
      spWriteChains[chainKey] = next
      next.catch(function () {}).then(function () {
        if (spWriteChains[chainKey] === next) delete spWriteChains[chainKey]
      })
      return next
    }
    function loadSessionPrompt() {
      var key = curSessionKeyForSp()
      var reqNs = curNsForSp()
      // ★ 兔子 Minor：**读写序号分开** —— 原来共用 spReqSeq，后台重绘触发的 GET
      //   会把飞行中的 DELETE 响应作废，导致草稿不被清理、提示不更新。
      var lSeq = ++spLoadSeq
      var wSnap = spWriteSeq
      // ★ 记下发起时的编辑版本 —— 回包时若用户已经改过，就别覆盖他的草稿
      var snapText = spTextVer
      var snapMode = spModeVer
      if (!key) {
        state.sessionPrompt = null
        syncSpDom('✗ 需要先切到与 bot 的群/私聊（顶栏「当前会话」要命中，且账号要配好 appId）', true)
        return
      }
      var q = 'ns=' + encodeURIComponent(reqNs) + '&sessionKey=' + encodeURIComponent(key)
      // ★ 兔子 Minor：GET 要**等同一会话的写操作结算**再发 —— 否则可能读到写之前的旧值。
      var chainKey = reqNs + '|' + key
      var pending = spWriteChains[chainKey] || Promise.resolve()
      pending.catch(function () {}).then(function () {
        // 等待期间：有新的 GET / 有新的写 / 会话换了 / 账号换了 ⇒ 这次别发了
        if (lSeq !== spLoadSeq || wSnap !== spWriteSeq || curSessionKeyForSp() !== key || curNsForSp() !== reqNs) return
        // ★ 兔子 Minor：api() 在网络报错 / 非 JSON 时会 `.catch(() => null)` 返回 null ——
        //   **不能**让它和"跳过过期请求"共用同一条 null 短路，否则读失败会被静默吞掉：
        //   不报错、不清状态、保存按钮仍可点。⇒ 嵌进内层 .then，两种语义各自分明。
        return api('session-prompt', q).then(function (d) {
          // ★ 四重校验：读序号最新 + 写序号未变 + 会话没变 + 账号没变
          if (lSeq !== spLoadSeq || wSnap !== spWriteSeq || curSessionKeyForSp() !== key || curNsForSp() !== reqNs) return
          if (!d || d.error) {
            state.sessionPrompt = null
            setSpHint('✗ 读取失败: ' + ((d && d.error) || '未知错误'), true)
            // ★ 兔子边界：二次进入页签且读失败时，按钮要保持灰（入口守卫挡住，但视觉别骗人）
            var sbErr = panel ? panel.querySelector('#dk-sp-save') : null
            if (sbErr) sbErr.disabled = true
            return
          }
          state.sessionPrompt = { key: key, ns: reqNs, loaded: true, entry: d.entry || null, maxChars: d.maxChars || 2000 }
          // ★ 分别按"正文脏 / 模式脏"判是否回填（兔子 Minor）：
          //   只改过模式 ⇒ 仍应加载未编辑的正文；只改过正文 ⇒ 仍应加载服务端的模式。
          var draft = currentSpDraft(key, reqNs)
          var hintEl = panel ? panel.querySelector('#dk-sp-hint') : null
          // ★ 兔子二阶细节：排在写后面的 GET 成功后，别把「✓ 已恢复跟随全局」「✓ 已保存」擦空
          var keepOk = !!(hintEl && hintEl.textContent && hintEl.textContent.indexOf('✓') === 0)
          syncSpDom(keepOk ? undefined : '', false, {
            syncText: !(draft && draft.textDirty) && spTextVer === snapText,
            syncMode: !(draft && draft.modeDirty) && spModeVer === snapMode,
          })
        })
      }).catch(function () { /* ignore */ })
    }
    function saveSessionPromptEntry() {
      var key = curSessionKeyForSp()
      var reqNs = curNsForSp()
      if (!key) { setSpHint('✗ 当前会话不是 QQ 会话', true); return }
      // ★ 兔子 Major #2：没读到配置前不许写（否则会把未加载态当成「跟随全局」发 DELETE）
      if (!isSpReadyFor(key, reqNs)) { setSpHint('✗ 尚未读取到当前会话配置，暂不能保存', true); return }
      var modeEl = panel ? panel.querySelector('input[name="dk-sp-mode"]:checked') : null
      var textEl = panel ? panel.querySelector('#dk-sp-text') : null
      var mode = modeEl ? modeEl.value : 'follow'
      var text = textEl ? String(textEl.value || '') : ''
      if (mode === 'follow') { clearSessionPromptEntry(); return }
      // ★ 写序号：写作废更早的 GET（但不作废别的写）
      var wSeq = ++spWriteSeq
      spLoadSeq += 1
      var snapText = spTextVer
      var snapMode = spModeVer
      setSpHint('保存中…', false)
      // ★ 串行队列：同一会话的写操作严格按发出顺序执行
      enqueueSpWrite(reqNs + '|' + key, function () {
        return apiPost('session-prompt', { ns: reqNs, sessionKey: key, mode: mode, text: text, enabled: true })
          .then(function (d) {
            if (wSeq !== spWriteSeq || curSessionKeyForSp() !== key || curNsForSp() !== reqNs) return
            if (d && d.ok) {
              state.sessionPrompt = { key: key, ns: reqNs, loaded: true, entry: d.entry || { mode: mode, text: text, enabled: true }, maxChars: (state.sessionPrompt && state.sessionPrompt.maxChars) || 2000 }
              // ★ 回显后端真实落盘内容：只当"用户没再改过框"且"后端确实改了正文"时才回写
              var ta = panel ? panel.querySelector('#dk-sp-text') : null
              if (d.entry && ta && spTextVer === snapText && ta.value === text && d.entry.text !== text) {
                ta.value = d.entry.text
                var cnt = panel ? panel.querySelector('#dk-sp-count') : null
                if (cnt) cnt.textContent = String(d.entry.text || '').length + ' / ' + ((state.sessionPrompt && state.sessionPrompt.maxChars) || 2000) + ' 字'
              }
              setSpHint('✓ 已保存（下一回合生效）', false)
              // ★ 兔子 Minor：只在请求期间没再编辑时才作废草稿，否则会把新敲的字一起清掉
              if (spTextVer === snapText && spModeVer === snapMode && currentSpDraft(key, reqNs)) state.spDraft = null
            } else {
              setSpHint('✗ 保存失败' + (d && d.error ? ': ' + d.error : ''), true)
            }
          }).catch(function () {
            if (wSeq !== spWriteSeq || curSessionKeyForSp() !== key || curNsForSp() !== reqNs) return
            setSpHint('✗ 网络异常', true)
          })
      })
    }
    function clearSessionPromptEntry() {
      var key = curSessionKeyForSp()
      var reqNs = curNsForSp()
      if (!key) { setSpHint('✗ 当前会话不是 QQ 会话', true); return }
      var wSeq = ++spWriteSeq
      spLoadSeq += 1
      var snapText = spTextVer
      var snapMode = spModeVer
      setSpHint('删除中…', false)
      // ★ 串行队列：DELETE 会等前一个 POST 响应结束才发出
      enqueueSpWrite(reqNs + '|' + key, function () {
        return fetch('api/qqbot-settings/session-prompt?ns=' + encodeURIComponent(reqNs) + '&sessionKey=' + encodeURIComponent(key), { method: 'DELETE' })
          .then(function (r) { return r.json().catch(function () { return null }) })
          .then(function (d) {
            if (wSeq !== spWriteSeq || curSessionKeyForSp() !== key || curNsForSp() !== reqNs) return
            if (d && d.ok) {
              // ★ 兔子 Minor：**先取旧基线**（下一行就把 entry 换成 null 了）
              var prevEntry = (state.sessionPrompt && state.sessionPrompt.key === key && state.sessionPrompt.ns === reqNs)
                ? state.sessionPrompt.entry : null
              state.sessionPrompt = { key: key, ns: reqNs, loaded: true, entry: null, maxChars: (state.sessionPrompt && state.sessionPrompt.maxChars) || 2000 }
              var edited = (spTextVer !== snapText || spModeVer !== snapMode)
              if (!edited) {
                if (currentSpDraft(key, reqNs)) state.spDraft = null
              } else {
                // ★ 兔子 Minor：DELETE 把基线换成了 null，而草稿可能只标了一半脏 ——
                //   只改正文时 modeDirty=false，重绘会从 null 读成「跟随全局」并禁用输入框；
                //   只切模式时 textDirty=false，未标脏的正文会被清空。
                //   ⇒ 在这里把「旧基线 + 当前草稿」合成为**完整草稿**（两侧都标脏），
                //     重绘后仍显示用户最后看到的模式与正文，文本保持可编辑。
                var prevDraft = currentSpDraft(key, reqNs)
                var prevFollow = !prevEntry || prevEntry.enabled === false
                var baseMode = prevFollow ? 'follow' : (prevEntry.mode === 'override' ? 'override' : 'append')
                var baseText = (prevEntry && typeof prevEntry.text === 'string') ? prevEntry.text : ''
                state.spDraft = {
                  key: key,
                  ns: reqNs,
                  modeDirty: true,
                  mode: (prevDraft && prevDraft.modeDirty) ? prevDraft.mode : baseMode,
                  textDirty: true,
                  text: (prevDraft && prevDraft.textDirty) ? String(prevDraft.text || '') : baseText,
                }
              }
              syncSpDom(edited ? '✓ 已恢复跟随全局（框内草稿未保存）' : '✓ 已恢复跟随全局', false, { syncText: !edited, syncMode: !edited })
            } else {
              setSpHint('✗ 恢复失败' + (d && d.error ? ': ' + d.error : ''), true)
            }
          }).catch(function () {
            if (wSeq !== spWriteSeq || curSessionKeyForSp() !== key || curNsForSp() !== reqNs) return
            setSpHint('✗ 网络异常', true)
          })
      })
    }
    function loadCtxless() {
      var on = panel ? panel.querySelector('#dk-ctxless-on') : null
      // ⚠️ 绑定不在这里做 —— 面板每次重绘 DOM 都是新的，直接绑会"第二次按不动"。
      //    改由【面板级事件委托】统一处理（见 startQqDock 里的 installCtxlessDelegates）。
      var win = panel ? panel.querySelector('#dk-ctxless-win') : null
      var hint = panel ? panel.querySelector('#dk-ctxless-hint') : null
      var key = ctxlessKey()
      if (!key) { if (hint) hint.textContent = '先选一个群/私聊'; return }
      // ★ 2026-12-05：刚加载 ⇒ 模式还没被用户动过，保存时**不要**提交 smart（否则会把"继承全局"写成显式 false）。
      state.ctxlessSmartTouched = false
      // ★ 2026-12-05（外部审查 P2）：touched 必须绑到"这次加载的会话" ——
      //   切会话后如果面板还没重绘就点保存，旧的 touched 会被写到新会话上。
      state.ctxlessTouchedKey = key
      api('contextless?sessionKey=' + encodeURIComponent(key) + '&ns=' + encodeURIComponent(state.ns || ''))
        .then(function (d) {
          state.ctxless = d || null
          if (on) on.checked = !!(d && d.enabled)
          if (win && d && typeof d.window === 'number') win.value = String(d.window)
          // ★ 2026-12-05（外部审查 P0）：`segmentKeep` / `segmentScoreMin` 也要回填！
          //   原来只回填了勾选、没回填这两个输入框：首次打开面板（DOM 是默认 3 / 0）→
          //   用户只改启用开关就保存 ⇒ 把会话里已存的 8 / 0.78 **静默覆盖**成 3 / 0。
          try {
            var _skEl = document.getElementById('dk-ctxless-segkeep')
            if (_skEl) _skEl.value = String(typeof (d && d.segmentKeep) === 'number' ? d.segmentKeep : 3)
            var _ssEl = document.getElementById('dk-ctxless-segscore')
            if (_ssEl) _ssEl.value = String(typeof (d && d.segmentScoreMin) === 'number' ? d.segmentScoreMin : 0)
          } catch (e) { /* ignore */ }
          try { var _mmEl = document.getElementById('dk-ctxless-memomax'); if (_mmEl) _mmEl.value = String((d && typeof d.memoMax === 'number') ? d.memoMax : 20) } catch (e) { /* ignore */ }
          // ★ 2026-12-05：按**生效值**回填勾选。原来只同步过 `input[name=dk-ctxless-mode]`（radio），
          //   而现在的渲染是 checkbox 版 ⇒ 继承全局的智能判断在面板上根本看不见勾选。
          try {
            // ★ 2026-12-05（外部审查 P2）：兼容没有 `effectiveSmart` 的旧后端 ——
            //   原来只认这一个字段，host 没重启时会话明明 smart:true 也会被算成未勾选。
            var _isSmart = (d && typeof d.effectiveSmart === 'boolean')
              ? d.effectiveSmart
              : !!(d && d.smart === true)
            var _smartEl = document.getElementById('dk-ctxless-smart')
            if (_smartEl) _smartEl.checked = _isSmart
            var _segEl = document.getElementById('dk-ctxless-segment')
            if (_segEl) _segEl.checked = !!(d && d.segment === true)
            var _winOnEl = document.getElementById('dk-ctxless-win-on')
            if (_winOnEl) _winOnEl.checked = !_isSmart && !(d && d.segment === true)
            // 「按条数」输入框能不能编辑，跟 checkbox 走 —— 别再按 _isSmart 算（两处口径会打架）。
            if (win) win.disabled = !(_winOnEl && _winOnEl.checked)
          } catch (e) { /* ignore */ }
          if (hint) {
            var _h = (d && d.enabled) ? '已开启(本会话)' : ''
            // 继承态必须说出来：否则用户以为"智能判断没开"，其实是跟全局走。
            if (d && d.smartInherited) _h += (_h ? ' · ' : '') + '智能判断：跟随全局(' + (d.globalSmart ? '开' : '关') + ')'
            hint.textContent = _h
          }
          // ★ 2026-12-05：数据回来、勾选回填之后，把输入框的 disabled 也重算一遍
          //   （`sync()` 在 load 之前就跑完了，不复算的话"灰框"会一直灰着）。
          try { if (syncCtxlessMode) syncCtxlessMode() } catch (e) { /* ignore */ }
        })
        .catch(function () { if (hint) hint.textContent = '读取失败(面板需刷新/重启后重试)' })
    }
    function saveCtxless() {
      var on = panel ? panel.querySelector('#dk-ctxless-on') : null
      var win = panel ? panel.querySelector('#dk-ctxless-win') : null
      var hint = panel ? panel.querySelector('#dk-ctxless-hint') : null
      // ⚠️ 保存前先刷新"当前会话命中"（2026-09-27）：detectedHit 只在面板打开时刷过一次，
      //    切 web 会话后不更新 → 会把状态存到"上一个会话所在的群"上（表现为"换会话也显示勾选"）。
      if (hint) hint.textContent = '读取当前会话…'
      lookupCurrentSession(function (_hit, meta) {
        if (meta && !meta.ok) {
          if (hint) hint.textContent = meta.stale ? '当前会话已切换，已取消本次保存，请重试' : '识别当前会话失败，未写入设置，请重试'
          return
        }
        var key = ctxlessKey()
        if (!key) { if (hint) hint.textContent = '未命中 QQ 会话 —— 先和 bot 在群里或私聊里聊一句（让它成为活跃会话），再回来保存'; return }
        // 2026-10-01: 模式单选 → smart；smart=true 时 window 不生效（互斥）
        var _winOnEl = document.getElementById('dk-ctxless-win-on')
        var _smartEl = document.getElementById('dk-ctxless-smart')
        var _segChkEl = document.getElementById('dk-ctxless-segment')
        var _winOn = !!(_winOnEl && _winOnEl.checked)
        var _smartChk = !!(_smartEl && _smartEl.checked)
        var _segChk = !!(_segChkEl && _segChkEl.checked)
        var _mmEl2 = document.getElementById('dk-ctxless-memomax')
        var _segEl = document.getElementById('dk-ctxless-segkeep')
        var _segScoreEl = document.getElementById('dk-ctxless-segscore')
        // 互斥：勾了「按条数保留」就把方框内两项都关掉（方框内部两项**可以同时开** —— 主人 2026-12-05 确认：
        // 智能判断管"历史怎么筛"、分段压缩管"上回合那段怎么压"，是两件事）
        if (_winOn) { _smartChk = false; _segChk = false; }
        var body = { sessionKey: key, ns: state.ns || '', enabled: !!(on && on.checked), window: win ? (parseInt(win.value, 10) || 0) : 5, memoMax: _mmEl2 ? (parseInt(_mmEl2.value, 10) || 20) : 20, segment: _segChk, segmentKeep: _segEl ? (parseInt(_segEl.value, 10) || 3) : 3, segmentScoreMin: _segScoreEl ? (parseFloat(_segScoreEl.value) || 0) : 0 }
        // ★ 2026-12-05：只有用户**动过**模式才提交 smart。
        //   不提交 ⇒ 后端保留原值（undefined = 继续继承全局）；无条件提交 `smart:false`
        //   会把"继承"写成"显式关闭"，全局 contextlessSmart=true 对这会话永久失效
        //   —— CodeRabbit #123 Minor 指的就是这个。
        // ★ 2026-12-05（外部审查 P2）：touched 只在"同一个会话"里算数 ——
        //   切会话后未重绘就保存时，旧会话的 touched 不能污染新会话。
        var _sentSmart = !!(state.ctxlessSmartTouched && state.ctxlessTouchedKey === key)
        if (_sentSmart) body.smart = _smartChk
        // 联动交给渲染时挂的 wireCtxlessMode（checkbox 版），这里不再重复挂
        if (hint) hint.textContent = '保存中…'
        apiPost('contextless', body).then(function (d) {
          if (!d || !d.ok) { if (hint) hint.textContent = '保存失败: ' + JSON.stringify(d); return }
          state.ctxlessSmartTouched = false
          // ★ 保存后【回读】验证（这样"到底存进去没有"一眼可见，不用猜）
          api('contextless?sessionKey=' + encodeURIComponent(key) + '&ns=' + encodeURIComponent(state.ns || '')).then(function (back) {
            var _backSmart = !!(back && (back.smart === true || (back.smartInherited && back.globalSmart)))
            var same = back && back.enabled === body.enabled && Number(back.window) === Number(body.window)
              && (_sentSmart ? (back.smart === true) === (body.smart === true) : true)
              && (back.segment === true) === (body.segment === true)
              && Number(back.segmentKeep || 3) === Number(body.segmentKeep || 3)
              && Number(back.segmentScoreMin || 0) === Number(body.segmentScoreMin || 0)
              && Number(back.memoMax || 20) === Number(body.memoMax || 20)
            if (hint) {
              hint.textContent = same
                ? ('✅ 已保存并回读确认: ' + (back.enabled ? '开启' : '关闭') + ' / ' + (back.segment ? ('分段压缩·留 ' + (back.segmentKeep || 3) + ' 条') : (_backSmart ? '智能判断' : ('带 ' + back.window + ' 条'))) + (_backSmart && back.segment ? ' + 智能判断' : ''))
                : ('⚠️ 返回 ok 但回读不一致: ' + JSON.stringify(back) + ' (提交: ' + JSON.stringify(body) + ')')
            }
            if (same) { state.ctxless = back }
          }).catch(function () { if (hint) hint.textContent = '已保存, 但回读失败(不影响)' })
        }).catch(function () { if (hint) hint.textContent = '保存异常(网络/桥未加载?)' })
      })
    }
      // ⚙ 单会话设置 · 智能回复(本地小模型; 2026-09-13 主人定, 15:2x 改名)
      // 📊 评分列表 HTML(单独抽出: 供"局部刷新"只替换内容, 不整块重绘)
      function scoreListHtml(vs) {
        if (vs === undefined || vs === null) return '<div class="dk-empty" style="padding:8px 0">读取中…</div>'
        if (!vs.items || !vs.items.length) return '<div class="dk-empty" style="padding:8px 0">还没有记录 —— 群里有人说句话之后, 这里会列出每条消息的分数</div>'
        var out = '<div style="max-height:230px;overflow:auto;border:1px solid #eee;border-radius:6px">'
        vs.items.slice().reverse().forEach(function (it) {
          var tt = new Date(it.ts || 0)
          var hh = ('0' + tt.getHours()).slice(-2) + ':' + ('0' + tt.getMinutes()).slice(-2) + ':' + ('0' + tt.getSeconds()).slice(-2)
          var col = it.worth ? '#2f9e44' : '#c23131'
          out += '<div style="padding:4px 8px;border-bottom:1px solid #f5f5f5;font-size:var(--qqs-fs-sm,12px)">'
            + '<span style="color:#999">' + hh + '</span> '
            // 显示"判定真正用的那个分"：优先 scoreAdj（好感偏移 / 加权综合后的结果），没有才退回原始分；
            // 两者都没有（纯图、且窗口里也没人说过话）才显示 📷
            // —— 2026-09-14 修：原来只看 it.score，导致"📷"和"[合·加权]"同时出现
            + '<b style="color:' + col + '">' + (function () {
                var shown = typeof it.scoreAdj === 'number' ? it.scoreAdj : (typeof it.score === 'number' ? it.score : undefined)
                return shown === undefined ? (it.img ? '📷' : '-') : Number(shown).toFixed(2)
              })() + '</b>'
            // 好感偏移标记（2026-09-14：**偏移加在分数上，门槛不动**）—— 文案给普通用户看，写成"基础评分＋好感偏移"
            + (it.aggWeighted && Array.isArray(it.aggParts) && it.aggParts.length
              // 聚合加权（2026-09-14 主人定）：判定分是**加权平均**，这里把每一票摊开给人看，
              //   不然"1.06 是哪来的"没法核对。格式：昵称 价值分×权重(好感占比)
              ? ' <span style="color:#e8590c;cursor:help" title="' + esc(
                  '综合分 ' + Number(it.scoreAdj).toFixed(2) + ' ＝ 窗口里 ' + it.aggParts.length + ' 条消息的加权平均'
                  + '（价值越高、好感越高，权重越大）\n'
                  + it.aggParts.map(function (p, i) {
                      return (i + 1) + '. ' + p.n + '：价值 ' + Number(p.s).toFixed(2)
                        + ' × 权重 ' + Number(p.w).toFixed(2)
                        + '（好感占比 ' + (Number(p.r) > 0 ? '+' : '') + Number(p.r).toFixed(2) + '）'
                    }).join('\n')
                  + '\n记在谁头上：权重最大的那位（当前是 ' + String(it.sender || '?') + '）'
                ) + '">[合' + it.aggParts.length + '·加权]</span>'
              : (it.attOff && typeof it.score === 'number'
                ? ' <span style="color:#e8590c;cursor:help" title="' + esc('基础评分 ' + Number(it.score).toFixed(2) + ' ＋ 好感偏移 ' + (it.attOff > 0 ? '+' : '−') + Math.abs(Number(it.attOff)).toFixed(2) + ' ＝ 有效分 ' + Number(it.score + it.attOff).toFixed(2) + '（好感档位：' + (it.attTier || '?') + '）') + '">[' + (it.attOff > 0 ? '+' : '−') + Math.abs(Number(it.attOff)).toFixed(2) + ']</span>'
                : ''))
            // 门槛（用户设置的基础评分门槛，好感度不改它）
            + (typeof it.min === 'number'
              ? ' <span style="color:#888" title="' + esc('基础评分门槛 ' + Number(it.min).toFixed(2) + '（你设置的判定线）；好感度以「好感偏移」加减在消息分数上（亲近加分、冷淡减分），不改动门槛') + '">门槛' + Number(it.min).toFixed(2) + '</span>'
              : '')
            + (it.img ? ' <span style="color:#999" title="' + esc(it.lib
                ? (it.libText
                  ? '图片消息：已在库 → 借它的标签/描述当文字评分'
                  : '图片消息：在库里但还没打标签（待整理区）→ 借不到文字，所以没有分数（图片消息默认不拦）')
                : '图片消息：无文字，不可评分（默认不拦）') + '">'
              + (it.lib ? (it.libText ? '[库内]' : '[库内·未打标]') : '[无文字]') + '</span>' : '')
            + (it.mention ? ' <span style="color:#1c7ed6" title="' + esc(it.mentionForced && !it.worth ? '被@ → 必回（分数没到门槛也回）' : '被@, 必回') + '">[@]</span>' : '')
            + (it.conf !== undefined && it.conf < 0.5 ? ' <span style="color:#999" title="低置信: 最近邻居相似度只有 ' + it.conf + ', 地图上没这类样本 —— 仅作补样本提示, 不再影响拦截">[?]</span>' : '')
            // 聚合标记：加权模式左边已经有 [合N·加权] 了，这里**不再重复**一个 [合N]
            //   （2026-09-14 主人截图里两个并排，看着像两条记录）
            + (it.agg && !it.aggWeighted ? ' <span style="color:#e8590c" title="聚合了 ' + it.agg + ' 条消息, 取其中最高分">[合' + it.agg + ']</span>' : '')
            + ' <span style="color:#555">' + esc(String(it.sender || '?')) + ':</span> '
            + esc(String(it.text || '').slice(0, 56))
            + '<div style="color:#bbb;font-size:var(--qqs-fs-xs,11px);margin-left:14px">近邻: ' + esc((it.top || []).join(' · ')) + '</div>'
            + '</div>'
        })
        out += '</div>'
        out += '<div class="dk-msg" style="font-size:var(--qqs-fs-xs,11px);color:#888">共 ' + (vs.total || 0) + ' 条 · 明细文件: {数据根}/.qqbot/value-scores.jsonl</div>'
        return out
      }
      // 局部刷新评分列表(不调 paintBody → 不闪、不打断滚动、不丢输入框焦点)
      // 熟识度 + 好感度(2026-09-14 主人"直接推进"后分两列展示, 两个维度别混)
      // ── 分列 + 图标(2026-09-14 主人:"好感度的文字太多了, 改成有分列, 图标显示") ──
      //   列: # ｜ 群友 ｜ 熟识度 ｜ 好感度 ｜ 这次 ｜ 活跃
      //   原来一行塞着"(内心亲近 +0.5 / 两好相凑 ×1.2)(来过2天/消息65/点名35/接话3 · 3分钟前)"两串中文,
      //   现在压成图标 + 数字,**全文退进 title 悬浮提示** —— 想细看还看得到, 只是不再堵眼睛。
      var AFF_TIER_ICON = { '陌生人': '👤', '眼熟': '👋', '熟人': '🤝' };
      var AFF_TIER_COLOR = { '陌生人': '#868e96', '眼熟': '#1c7ed6', '熟人': '#2f9e44' };
      var ATT_TIER_ICON = { '很亲近': '💖', '亲近': '💗', '中立': '😐', '冷淡': '🧊', '疏远': '❄️' };
      var ATT_TIER_COLOR = { '很亲近': '#e64980', '亲近': '#f06595', '中立': '#868e96', '冷淡': '#4c6ef5', '疏远': '#364fc7' };
      var DELTA_ICON = {
        'near': ['💗', '内心亲近 +0.5'],
        'refuse': ['🚫', '内心拒绝 −0.5'],
        'yield': ['🕊️', '让步(心里不肯仍照顾) +0.8'],
        'harsh': ['🥶', '又烦又冷(重罚) −0.5'],
        'amp:cold-praise': ['❗×1.5', '对方夸她还掉好感(不领情) ×1.5'],
        'amp:flatter': ['🎁×1.5', '对方冷她还涨好感(讨好) ×1.5'],
        'amp:both-warm': ['➕×1.2', '两好相凑 ×1.2'],
        'amp:both-cold': ['❄️×1.2', '两冷相叠 ×1.2']
      };
      var AFF_COLS = { n: 20, aff: 76, att: 92, why: 104, act: 150 };
      function affinityHeadHtml() {
        var s = function (w, t) { return '<span style="flex:0 0 ' + w + 'px">' + t + '</span>' }
        return '<div style="display:flex;gap:8px;align-items:center;font-size:var(--qqs-fs-xs,11px);color:#adb5bd;padding-bottom:3px;border-bottom:1px solid #e9ecef">'
          + '<span style="flex:0 0 ' + AFF_COLS.n + 'px;text-align:right">#</span>'
          + '<span style="flex:1 1 auto;min-width:0">群友</span>'
          + s(AFF_COLS.aff, '熟识度') + s(AFF_COLS.att, '好感度') + s(AFF_COLS.why, '这次') + s(AFF_COLS.act, '活跃')
          + '</div>'
      }
      function affinityRowHtml(i, x, a) {
        var age = x.lastAt ? Math.round((Date.now() - x.lastAt) / 60000) : 0
        var tier = x.tier || '陌生人'
        var color = AFF_TIER_COLOR[tier] || '#868e96'
        var affTip = '熟识度 ' + (x.score != null ? x.score : '-') + '/100 · 档位: ' + tier
          + '(来过 ' + (x.reviews || 0) + ' 天 / 消息 ' + x.msgs + ' / 被点名 ' + x.mentions + ' / 接话 ' + x.replies + ')'
        var affCell = '<span style="flex:0 0 ' + AFF_COLS.aff + 'px" title="' + esc(affTip) + '">'
          + '<b style="color:' + color + '">' + (x.score != null ? x.score : '-') + '</b> <span>' + (AFF_TIER_ICON[tier] || '👤') + '</span></span>'
        var at = (a && a.tier) || ''
        var aNum = a ? (a.a >= 0 ? '+' : '') + Number(a.a).toFixed(2) : '—'
        var aColor = !a ? '#adb5bd' : (a.a > 0.0001 ? '#2f9e44' : (a.a < -0.0001 ? '#e03131' : '#868e96'))
        var aTip = a
          ? ('好感度 ' + a.a + '(占范围 ' + (a.ratio != null ? (a.ratio * 100).toFixed(1) + '%' : '?') + ') · 档位: ' + (at || '中立')
            + (a.why ? '；最近一次: ' + a.why : ''))
          : '还没有好感度记录(她还没对他形成态度)'
        var aCell = '<span style="flex:0 0 ' + AFF_COLS.att + 'px" title="' + esc(aTip) + '">'
          + '<b style="color:' + aColor + '">' + aNum + '</b> <span style="color:' + (ATT_TIER_COLOR[at] || '#adb5bd') + '">' + (ATT_TIER_ICON[at] || '⚪') + '</span></span>'
        var codes = (a && a.codes && a.codes.length) ? a.codes : []
        var marks = codes.map(function (c) {
          var d = DELTA_ICON[c]
          return d ? '<span title="' + esc(d[1]) + '">' + d[0] + '</span>' : ''
        }).filter(Boolean)
        var whyCell = '<span style="flex:0 0 ' + AFF_COLS.why + 'px" title="' + esc((a && a.why) || '暂无拆解') + '">'
          + (marks.length ? marks.join(' ') : '<span style="color:#ced4da">—</span>') + '</span>'
        var actTip = '来过 ' + (x.reviews || 0) + ' 天 · 消息 ' + x.msgs + ' · 被点名 ' + x.mentions + ' 次 · 接她的话 ' + x.replies + ' 次'
          + (age < 120 ? ' · 最近 ' + age + ' 分钟前' : '')
        var actCell = '<span style="flex:0 0 ' + AFF_COLS.act + 'px;color:#adb5bd;font-size:var(--qqs-fs-xs,11px)" title="' + esc(actTip) + '">'
          + '📅' + (x.reviews || 0) + ' 💬' + x.msgs + ' 📣' + x.mentions + ' ↩' + x.replies
          + (age < 120 ? ' <span style="color:#868e96">🕐' + age + '分</span>' : '') + '</span>'
        return '<div style="display:flex;gap:8px;align-items:center;font-size:var(--qqs-fs-sm,12px);color:#495057;padding:2px 0;border-bottom:1px dashed #f1f3f5">'
          + '<span style="flex:0 0 ' + AFF_COLS.n + 'px;text-align:right;color:#adb5bd">' + (i + 1) + '</span>'
          + '<span style="flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#343a40" title="' + esc(x.key) + '">' + esc(x.name || x.key) + '</span>'
          + affCell + aCell + whyCell + actCell + '</div>'
      }
      function loadAffinity() {
        if (!open || state.tab !== 'session') return Promise.resolve()
        var q = state.ns ? '?' + outNsQ() : ''
        return Promise.all([
          fetch('api/qqbot-settings/affinity' + q).then(function (r) { return r.json() }).catch(function () { return {} }),
          fetch('api/qqbot-settings/attitude' + q + (q ? '&' : '?') + 'all=1&limit=50').then(function (r) { return r.json() }).catch(function () { return {} })
        ]).then(function (rs) {
          var aff = (rs[0] && rs[0].items) || []
          var att = (rs[1] && rs[1].items) || []
          var attBy = {}
          att.forEach(function (x) { attBy[x.key] = x })
          if (aff.length === 0) { state.affHtml = '还没有数据 —— 群里聊几句就出来了'; }
          else {
            state.affHtml = affinityHeadHtml() + aff.map(function (x, i) {
              return affinityRowHtml(i, x, attBy[x.key])
            }).join('')
          }
          var liveBox = panel ? panel.querySelector('#dk-aff-box') : null
          if (liveBox) liveBox.innerHTML = state.affHtml
        }).catch(function () {
          var liveBox = panel ? panel.querySelector('#dk-aff-box') : null
          if (liveBox) liveBox.textContent = '熟识度/好感度读取失败'
        })
      }
      function refreshScoreList() {
        if (!open || state.tab !== 'session') {
          qqsTicker.remove('dock:scores')
          return Promise.resolve()
        }
        return fetch('api/qqbot-settings/value-scores' + scoreQuery())
          .then(function (r) { return r.json() })
          .then(function (d) {
            var next = d && d.ok ? d : { items: [], total: 0 }
            // ⚠️ 2026-09-13 修(主人反馈"一直被重绘"): 原来每 10 秒**无条件**替换 innerHTML →
            //    内容没变也会闪一下。现在比较签名(最后3条+总数), 一样就完全不碰 DOM。
            var sig = (next.total || 0) + '|' + JSON.stringify((next.items || []).slice(-3))
            if (sig === state.vsSig) { state.valueScores = next; return }
            state.vsSig = sig
            state.valueScores = next
            var box = panel ? panel.querySelector('#dk-vs-box') : null
            if (box) box.innerHTML = scoreListHtml(state.valueScores)
          })
          .catch(function () { /* 静默: 拉取失败保持原样 */ })
      }
      // 当前会话命中的 QQ 目标(2026-09-13 主人要求: 评分/操作要跟随"当前会话", 与群管理页一致)
      function curHitGid() {
        var hit = state.detectedHit
        if (!hit || !hit.peerId) return ''
        // ★ 2026-10-16 c2c 修复: 原来私聊一律返回 ''(不带 gid) ⇒ 面板"最近评分"在私聊下变成
        //   "全局最近 20 条"(全是群里的), 看起来就是"私聊的消息不显示"。
        //   私聊记录在 value-scores.jsonl 里 gid 记的就是 'c2c'(见 transport/inbound 的注册),
        //   这里返回 'c2c' 让面板按当前私聊过滤, 口径与写入端对齐。
        return hit.scope === 'c2c' ? 'c2c' : hit.peerId
      }
      function curHitLabel() {
        var hit = state.detectedHit
        if (!hit || !hit.peerId) return '（当前会话不是 QQ 会话）'
        return (hit.scope === 'group' ? '群「' + (hit.name || '…') + '」' : '私聊「' + (hit.name || '…') + '」')
      }
      function scoreQuery() {
        var q = []
        if (state.ns) q.push(outNsQ())
        var g = curHitGid()
        if (g) q.push('gid=' + encodeURIComponent(g))
        q.push('limit=20')
        return '?' + q.join('&')
      }
      // ✍️ 样例库编辑: 读现有内容(展开时才拉)
      function loadValueSamplesEditor() {
        fetch('api/qqbot-settings/value-samples' + (state.ns ? '?' + outNsQ() : ''))
          .then(function (r) { return r.json() })
          .then(function (d) {
            var stat = panel ? panel.querySelector('#dk-vs-stat') : null
            var ta = panel ? panel.querySelector('#dk-vs-text') : null
            if (d && d.ok) {
              if (stat) stat.textContent = '共 ' + d.total + ' 条(她会接 ' + d.pos + ' / 不会理 ' + d.neg + ')' + (d.isDefault ? ' · 暂用内置默认, 保存后自建' : '')
              if (ta) ta.value = d.text || ''
            } else if (stat) stat.textContent = (d && d.error) || '读取失败'
          })
          .catch(function () { /* 静默 */ })
      }
      function saveValueSamplesEditor() {
        var ta = panel ? panel.querySelector('#dk-vs-text') : null
        var hint = panel ? panel.querySelector('#dk-vs-hint') : null
        if (!ta) return
        if (hint) hint.textContent = '保存中…'
        fetch('api/qqbot-settings/value-samples', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ns: state.ns, text: ta.value }),
        }).then(function (r) { return r.json() }).then(function (d) {
          if (d && d.ok) {
            if (hint) hint.textContent = '已保存 ✓ ' + d.saved + ' 条(她会接 ' + d.pos + ' / 不会理 ' + d.neg + ') · 下一条群消息生效'
            loadValueSamplesEditor()
          } else if (hint) hint.textContent = '保存失败: ' + ((d && d.error) || '未知')
        }).catch(function (e) { if (hint) hint.textContent = '异常: ' + e.message })
      }
      function loadLocalModel(opts) {
        if (!open || state.tab !== 'session') return
        if (state.lmBusy) return
        state.lmBusy = true
        var nsq = state.ns ? '?' + outNsQ() : ''
        state.valueScores = null
        var resetP = (opts && opts.reset === true)
          ? fetch('api/qqbot-settings/local-model/reset', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(function () { /* reset 失败也继续查 */ })
          : Promise.resolve()
        Promise.all([
          resetP.then(function () { return fetch('api/qqbot-settings/local-model/status' + nsq) })
            .then(function (r) { return r.json() })
            .then(function (d) { state.localModel = d && d.ok ? d : null })
            .catch(function () { state.localModel = null }),
          fetch(READ + (state.ns ? '?' + outNsQ() : ''))
            .then(function (r) { return r.json() })
            .then(function (d) { state.lmCfg = (d && d.value && d.value.localModel) || null })
            .catch(function () { state.lmCfg = null }),
          fetch('api/qqbot-settings/value-scores' + scoreQuery())
            .then(function (r) { return r.json() })
            .then(function (d) { state.valueScores = d && d.ok ? d : { items: [], total: 0 } })
            .catch(function () { state.valueScores = { items: [], total: 0 } }),
        ]).then(function () { return loadAffinity() })
          .then(function () { state.lmBusy = false; if (open && state.tab === 'session') paintBody() })
          .catch(function () { state.lmBusy = false; if (open && state.tab === 'session') paintBody() })
        // 每 10 秒局部刷新一次评分列表(只换 #dk-vs-box 内容, 不整块重绘 → 不闪；经 qqsTicker 统一调度，已注册时不重置倒计时)
        if (!qqsTicker.has('dock:scores')) {
          qqsTicker.add('dock:scores', 10000, refreshScoreList, function () { return open && state.tab === 'session' })
        }
        if (state.vsOpen) loadValueSamplesEditor()   // 重绘后把编辑区内容补回来(展开状态已存 state)
      }
      // 保存(全量 patch 合并: settings update 是全量语义, 不能只发单字段)
      /** 当前会话的覆盖键: "group:<gid>" / "c2c:<openid>"; 未命中(非 QQ 会话) → '' */
      function curOvKey() {
        var hit = state.detectedHit
        return (hit && hit.peerId) ? (hit.scope + ':' + hit.peerId) : ''
      }
      function saveLocalModel() {
        var hint = panel ? panel.querySelector('#dk-lm-hint') : null
        var onEl = panel ? panel.querySelector('#dk-lm-on') : null
        var dirEl = panel ? panel.querySelector('#dk-lm-dir') : null
        var gateEl = panel ? panel.querySelector('input[name="dk-lm-gate"]:checked') : null
        var minEl = panel ? panel.querySelector('#dk-lm-min') : null
        var ovKey = curOvKey()
        // ⚠️ 2026-09-13 会话级(主人要求): 评分模式/门槛/启用 存进 **当前会话** 的覆盖项;
        //    模型目录是账号级(模型只有一份), 仍写账号默认。
        if (!ovKey) {
          if (hint) hint.textContent = '✗ 当前会话不是 QQ 会话 —— 单会话设置需先切到与 bot 的群/私聊(顶栏「当前会话」要命中)'
          return
        }
        var ovNext = {
          enabled: onEl ? !!onEl.checked : true,
          valueGate: gateEl ? gateEl.value : 'log',
          valueMinScore: minEl ? (parseFloat(minEl.value) || 0.5) : 0.5,
        }
        var apNext = null   // 附件唤醒新值(账号级): 保存成功后立刻写回本地缓存, 不等接口回读
        if (hint) hint.textContent = '保存中…'
        fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (d) {
          var cur = (d && d.value) || {}
          var lm = Object.assign({}, cur.localModel || {})
          if (dirEl) lm.modelDir = String(dirEl.value || '').trim()      // 账号级
          {
            var fbEl = panel ? panel.querySelector('#dk-lm-fb') : null
            if (fbEl) lm.lexicalFallback = !!fbEl.checked                  // 账号级(程序兜底开关)
          }
          // 附件唤醒开关（账号级，2026-09-15）：勾了 = 该类附件无视分数直接唤醒
          {
            var apEls = panel ? panel.querySelectorAll('.dk-lm-ap') : []
            if (apEls.length) {
              lm.attachmentPassthrough = {}
              apEls.forEach(function (el) { lm.attachmentPassthrough[el.getAttribute('data-kind')] = !!el.checked })
              apNext = lm.attachmentPassthrough
            }
          }
          lm.overrides = Object.assign({}, (lm.overrides || {}))
          lm.overrides[ovKey] = ovNext                                    // 会话级
          var patch = Object.assign({}, cur, { localModel: lm })
          return fetch(UPDATE, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ns: state.ns || undefined, patch: patch, expectedRevision: d && d.revision }),
          }).then(function (r2) { return r2.json() })
        }).then(function (res) {
          if (res && !res.error) {
            if (hint) hint.textContent = '已保存 ✓(仅对本会话生效, live)'
            // 立刻把新值写进本地缓存并渲染(不等接口回读)
            var lm2 = Object.assign({}, state.lmCfg || {})
            lm2.overrides = Object.assign({}, (lm2.overrides || {}))
            lm2.overrides[ovKey] = ovNext
            if (dirEl) lm2.modelDir = String(dirEl.value || '').trim()
            if (apNext) lm2.attachmentPassthrough = apNext   // 附件唤醒(账号级): 保存后立刻回填, 否则重绘又跳回默认勾选
            state.lmCfg = lm2
            paintBody()
            if (state.lmReloadTimer) clearTimeout(state.lmReloadTimer)
            state.lmReloadTimer = setTimeout(function () { state.lmReloadTimer = null; loadLocalModel() }, 2000)
          } else if (hint) hint.textContent = '保存失败: ' + ((res && res.error) || '未知响应')
        }).catch(function (e) { if (hint) hint.textContent = '保存异常: ' + e.message })
      }
      function bindLocalModel() {
        if (state.tab !== 'session' || !panel) return
        var hint = function (t) { var el = panel.querySelector('#dk-lm-hint'); if (el) el.textContent = t }
        var onEl = panel.querySelector('#dk-lm-on')
        if (onEl) onEl.onchange = function () { saveLocalModel() }
        // 评分模式 + 门槛: 改动即自动保存
        // ⚠️ 2026-09-13 修(主人反馈"低分不唤醒怎么保存不了"): 原来只有"启用"开关绑了 onchange,
        //    点三个评分模式单选按钮不会保存 → 看着像"选不了"; 现在 radio 与门槛都自动保存。
        panel.querySelectorAll('input[name="dk-lm-gate"]').forEach(function (r) {
          r.onchange = function () { saveLocalModel() }
        })
        var minInput = panel.querySelector('#dk-lm-min')
        if (minInput) minInput.onchange = function () { saveLocalModel() }
        // ↩ 恢复继承: 删掉本会话的覆盖项(2026-09-13 会话级)
        var resetBtn = panel.querySelector('#dk-lm-reset')
        if (resetBtn) resetBtn.onclick = function () {
          var h = panel.querySelector('#dk-lm-hint')
          var ovKey = curOvKey()
          if (!ovKey) return
          if (h) h.textContent = '恢复继承中…'
          fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (d) {
            var cur = (d && d.value) || {}
            var lm = Object.assign({}, cur.localModel || {})
            var ovs = Object.assign({}, (lm.overrides || {}))
            delete ovs[ovKey]
            lm.overrides = ovs
            var patch = Object.assign({}, cur, { localModel: lm })
            return fetch(UPDATE, {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ ns: state.ns || undefined, patch: patch, expectedRevision: d && d.revision }),
            }).then(function (r2) { return r2.json() })
          }).then(function (res) {
            if (res && !res.error) {
              if (h) h.textContent = '已恢复继承账号默认 ✓'
              if (state.lmCfg && state.lmCfg.overrides) {
                var o2 = Object.assign({}, state.lmCfg.overrides)
                delete o2[ovKey]
                state.lmCfg = Object.assign({}, state.lmCfg, { overrides: o2 })
              }
              paintBody()
              if (state.lmReloadTimer) clearTimeout(state.lmReloadTimer)
              state.lmReloadTimer = setTimeout(function () { state.lmReloadTimer = null; loadLocalModel() }, 2000)
            } else if (h) h.textContent = '恢复失败: ' + ((res && res.error) || '未知')
          }).catch(function (e) { if (h) h.textContent = '异常: ' + e.message })
        }
        var saveBtn = panel.querySelector('#dk-lm-save')
        if (saveBtn) saveBtn.onclick = function () { saveLocalModel() }
        var chkBtn = panel.querySelector('#dk-lm-check')
        if (chkBtn) chkBtn.onclick = function () { state.localModel = null; paintBody(); loadLocalModel({ reset: true }) }   // ★ Batch 2.7①：只有这里才真 reset
        var vsBtn = panel.querySelector('#dk-vs-reload')
        if (vsBtn) vsBtn.onclick = function () { refreshScoreList() }
        // ✍️ 样例库编辑区
        var vsToggle = panel.querySelector('#dk-vs-edit-toggle')
        if (vsToggle) vsToggle.onclick = function () {
          var box = panel.querySelector('#dk-vs-editor')
          if (!box) return
          state.vsOpen = !state.vsOpen            // 存进 state: 重绘后不缩回
          box.style.display = state.vsOpen ? 'block' : 'none'
          vsToggle.textContent = state.vsOpen ? '收起' : '展开编辑'
          if (state.vsOpen) loadValueSamplesEditor()
        }
        // 📊 最近评分 折叠（2026-09-14 主人要求：这两块默认收起，别占地方）
        var vsViewToggle = panel.querySelector('#dk-vs-view-toggle')
        if (vsViewToggle) vsViewToggle.onclick = function () {
          state.vsViewOpen = !state.vsViewOpen
          var b = panel.querySelector('#dk-vs-box')
          if (b) b.style.display = state.vsViewOpen ? 'block' : 'none'
          vsViewToggle.textContent = state.vsViewOpen ? '收起' : '展开'
        }
        // 🧠 熟识度 / 💗 好感度 折叠
        var affToggle = panel.querySelector('#dk-aff-toggle')
        if (affToggle) affToggle.onclick = function () {
          state.affOpen = !state.affOpen
          var b = panel.querySelector('#dk-aff-box')
          if (b) b.style.display = state.affOpen ? 'block' : 'none'
          affToggle.textContent = state.affOpen ? '收起' : '展开'
        }
        // 📊 导出 Excel（2026-09-14 主人要"一键导出分享"）—— 直接走 GET，让浏览器下载
        var affExport = panel.querySelector('#dk-aff-export')
        if (affExport) affExport.onclick = function () {
          var url = 'api/qqbot-settings/export.xlsx' + (state.ns ? '?' + outNsQ() : '')
          var a = document.createElement('a')
          a.href = url
          a.download = ''
          document.body.appendChild(a)
          a.click()
          document.body.removeChild(a)
          affExport.textContent = '📊 已导出'
          setTimeout(function () { affExport.textContent = '📊 导出 Excel' }, 2500)
        }
        var vsSaveBtn = panel.querySelector('#dk-vs-save')
        if (vsSaveBtn) vsSaveBtn.onclick = function () { saveValueSamplesEditor() }
        // 🤖 让ai写(2026-09-13 主人要的): 模拟一条用户消息唤醒她 → 她自己读聊天记录写样例
        // 目标 = 面板「当前会话」命中的群/私聊(与群管理页一致); 未命中 QQ 会话则明确提示
        var aiWriteBtn = panel.querySelector('#dk-vs-aiwrite')
        if (aiWriteBtn) aiWriteBtn.onclick = function () {
          var h = panel.querySelector('#dk-vs-hint')
          var hit = state.detectedHit
          if (!hit || !hit.peerId) {
            if (h) h.textContent = '✗ 当前会话不是 QQ 会话(顶栏「当前会话」未命中群/私聊) —— 请先切到与 bot 的群/私聊会话'
            return
          }
          if (h) h.textContent = '发给 AI 中…(' + (hit.scope === 'group' ? '群' : '私聊') + '「' + (hit.name || '') + '」)'
          fetch('api/qqbot-settings/value-samples/let-ai-write', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ns: hit.ns || state.ns, scope: hit.scope, peerId: hit.peerId }),
          }).then(function (r) { return r.json() }).then(function (d) {
            if (h) h.textContent = d && d.ok ? ('✓ ' + d.msg) : ('失败: ' + ((d && d.error) || (d && d.msg) || '未知'))
          }).catch(function (e) { if (h) h.textContent = '异常: ' + e.message })
        }
        // ⚙ 单会话设置: 次级标签切换(🧠 智能回复 / 📄 空白样板)
        panel.querySelectorAll('[data-sttab]').forEach(function (sb) {
          sb.onclick = function () {
            var v = sb.getAttribute('data-sttab')
            state.stTab = v
            paintBody()
            if (v === 'lm') loadLocalModel()
            if (v === 'cl') loadCtxless()
          }
        })
        var dlBtn = panel.querySelector('#dk-lm-dl')
        if (dlBtn) dlBtn.onclick = function () {
          dlBtn.disabled = true
          hint('下载中…(约 23MB, 1~2 分钟, 面板别关)')
          fetch('api/qqbot-settings/local-model/download', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ns: state.ns }),
          }).then(function (r) { return r.json() }).then(function (d) {
            if (d && d.ok) { hint('下载完成 ✓'); state.localModel = null; paintBody(); loadLocalModel({ reset: true }) }
            else { hint('下载失败: ' + ((d && d.error) || JSON.stringify(d))); dlBtn.disabled = false }
          }).catch(function (e) { hint('下载异常: ' + e.message); dlBtn.disabled = false })
        }
      }
      // ⚙️ 出站方式: 读当前账号(ns)配置
      function loadOutMode() {
        if (state.tab !== 'out') return
        fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (d) {
          if (d && d.value) {
            state.outMode = (d.value.outboundMode === 'detail' || d.value.outboundMode === 'passive' || d.value.outboundMode === 'silent' || d.value.outboundMode === 'nothink' ? d.value.outboundMode : 'adaptive');
            // ★ 2026-11-05：web 回合静默（出站方式的附加勾选）
            state.webSilent = d.value.webTurnSilent === true;
            state.outRev = d.revision;
            paintBody()
          }
        }).catch(function () {})
      }
      /**
       * ★ 2026-11-05：保存「web 回合静默」勾选。
       *   与 saveOutMode 同款流程（先读最新 revision 再全量 patch，避免 stale revision）。
       */
      function saveWebSilent(on) {
        var hintOf = function () { return panel ? panel.querySelector('#dk-out-hint') : null }
        var trySave = function (curVal, curRev) {
          var h = hintOf(); if (h) h.textContent = '保存中…'
          var patch = Object.assign({}, curVal || {}, { webTurnSilent: !!on })
          return fetch(UPDATE, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ns: state.ns || undefined, patch: patch, expectedRevision: curRev }),
          }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (d) {
            if (d && d.value) {
              state.webSilent = d.value.webTurnSilent === true
              state.outRev = d.revision
              var h2 = hintOf(); if (h2) h2.textContent = '已保存 ✓ live 热更新已生效(不用重启)'
              paintBody()
            } else {
              var conflicted = !!(d && d.error && String(d.error).indexOf('changed since it was read') >= 0)
              if (conflicted) {
                fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (dd) {
                  if (dd && dd.value) trySave(dd.value, dd.revision)
                  else { var h3 = hintOf(); if (h3) h3.textContent = '保存失败: 无法重新读取最新设置' }
                }).catch(function () { var h4 = hintOf(); if (h4) h4.textContent = '保存失败: 读取异常' })
              } else {
                var h5 = hintOf(); if (h5) h5.textContent = '保存失败: ' + ((d && d.error) || '未知错误')
              }
            }
          }).catch(function () { var h6 = hintOf(); if (h6) h6.textContent = '保存异常' })
        }
        fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (d0) {
          if (d0 && d0.value) trySave(d0.value, d0.revision)
          else { var h7 = hintOf(); if (h7) h7.textContent = '保存失败: 无法读取当前设置' }
        }).catch(function () { var h8 = hintOf(); if (h8) h8.textContent = '保存失败: 读取异常' })
      }
      // ⚙️ 出站方式: 保存(全量 patch 只带 outboundMode; settings.update 部分合并)
      function saveOutMode(m, attempt) {
        var hint = panel ? panel.querySelector('#dk-out-hint') : null
        var trySave = function (curVal, curRev) {
          if (hint) hint.textContent = '保存中…'
          // 合并当前全量 value + 新 outboundMode(settings update 是全量语义, 不能只发单字段)
          var patch = Object.assign({}, curVal || {}, { outboundMode: m })
          return fetch(UPDATE, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ns: state.ns || undefined, patch: patch, expectedRevision: curRev }),
          }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (d) {
            if (d && d.value) { state.outMode = (d.value.outboundMode === 'detail' || d.value.outboundMode === 'passive' || d.value.outboundMode === 'silent' || d.value.outboundMode === 'nothink' ? d.value.outboundMode : 'adaptive'); state.outRev = d.revision; var h2 = panel ? panel.querySelector('#dk-out-hint') : null; if (h2) h2.textContent = '已保存 ✓ live 热更新已生效(不用重启)' }
            else {
              var conflicted = !!(d && d.error && String(d.error).indexOf('changed since it was read') >= 0)
              if (conflicted && !attempt) { refreshOutModeAndRetry(m) }
              else { var h3 = panel ? panel.querySelector('#dk-out-hint') : null; if (h3) h3.textContent = '保存失败: ' + ((d && d.error) || '未知错误') }
            }
          }).catch(function () { var h4 = panel ? panel.querySelector('#dk-out-hint') : null; if (h4) h4.textContent = '保存异常' })
        }
        var refreshOutModeAndRetry = function (mm) {
          fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (dd) {
            if (dd && dd.value) { trySave(dd.value, dd.revision) }
            else { var h5 = panel ? panel.querySelector('#dk-out-hint') : null; if (h5) h5.textContent = '保存失败: 无法重新读取最新设置'; }
          }).catch(function () { var h6 = panel ? panel.querySelector('#dk-out-hint') : null; if (h6) h6.textContent = '保存失败: 读取异常' })
        }
        // 首次: 先读最新 revision 再保存(避免 stale revision)
        fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (d0) {
          if (d0 && d0.value) { trySave(d0.value, d0.revision) }
          else { var h7 = panel ? panel.querySelector('#dk-out-hint') : null; if (h7) h7.textContent = '保存失败: 无法读取当前设置' }
        }).catch(function () { var h8 = panel ? panel.querySelector('#dk-out-hint') : null; if (h8) h8.textContent = '保存失败: 读取异常' })
      }
      var _groupsReqSeq = 0, _c2csReqSeq = 0, _joinsReqSeq = 0, _mutesReqSeq = 0, _qunMemReqSeq = 0
      function refreshAll(force) {
        loadGroups(force); loadC2cs(force)
      }
      function loadGroups(force) {
        var reqSeq = ++_groupsReqSeq
        var reqNs = state.ns || ''
        state.groups = []
        state.groupsErrObj = null
        var q = reqNs ? 'ns=' + encodeURIComponent(reqNs) : ''
        apiR('group/accounts', q, force ? { ttl: 0 } : undefined).then(function (r) {
          if (reqSeq !== _groupsReqSeq || (state.ns || '') !== reqNs) return
          if (!r.ok || !r.data || r.data.ok === false) {
            state.groupsErrObj = !r.ok ? r : bizErrObj(r.data, '查询群列表失败', 'group/accounts')
            state.groups = []
            paintBody()
            return
          }
          state.groupsErrObj = null
          var d = r.data
          state.groups = (d && Array.isArray(d.groups) ? d.groups : []).map(function (g) { return { gid: g.gid, name: g.name || '', from: g.from || '', lastAt: (g && g.lastAt) || 0 } })
          // 期望目标(wantPeer)命中则选中它, 否则回落第一个
          var prevKeyG = curChatPeerKey()
          var prevGid = state.gid
          var wantGid = (state.wantPeer && state.wantPeer.scope === 'group') ? state.wantPeer.peerId : ''
          if (state.groups.some(function (g) { return g.gid === state.gid })) { /* 保持现选 */ }
          else if (wantGid && state.groups.some(function (g) { return g.gid === wantGid })) state.gid = wantGid
          else if (state.groups.length) state.gid = state.groups[0].gid
          else state.gid = ''
          if (state.gid !== prevGid) {
            state.memberQ = ''; state.muteSecsBy = {}
            var nextKeyG = curChatPeerKey()
            if (nextKeyG !== prevKeyG) {
              switchChatDraft(prevKeyG, nextKeyG)
              invalidateChat()
            }
          }
          paintBody()
        })
      }
      function loadC2cs(force) {
        var reqSeq = ++_c2csReqSeq
        var reqNs = state.ns || ''
        var dd = curDataDir()
        state.c2cs = []
        state.c2csErrObj = null
        if (!dd) { paintBody(); return }
        // 目标候选 = 真·私聊台账(known-chats scope=c2c, 即"与该机器人私聊过/开过会话"的人)。
        // ⚠️ 不能混入 group-members(群成员≠私聊对象: 群 member_openid 与 c2c openid 不同域,
        //    且 dsh 里一个 QQ 会话只绑定一个对象, 仅群里见过的人没有可私聊会话 → 发不出去)。
        var qNs = reqNs ? ('?ns=' + encodeURIComponent(reqNs)) : ''
        var qDD = dd ? ('?dataDir=' + encodeURIComponent(dd)) : ''
        var opt = force ? { ttl: 0 } : undefined
        Promise.all([
          apiR('known-chats', qDD.replace('?', ''), opt),
          apiR('group/members_local', qNs.replace('?', ''), opt),
        ]).then(function (resList) {
          if (reqSeq !== _c2csReqSeq || (state.ns || '') !== reqNs) return
          var r0 = resList[0], r1 = resList[1]
          if (!r0.ok || !r0.data || r0.data.ok === false) {
            state.c2csErrObj = !r0.ok ? r0 : bizErrObj(r0.data, '查询私聊台账失败', 'known-chats')
          } else {
            state.c2csErrObj = null
          }
          var known = ((r0.ok && r0.data && r0.data.chats) || [])
          // 群成员表仅用于给同 id 的私聊对象补昵称(不同域通常不命中, 无副作用)
          var nameByMid = {}
          ;((r1.ok && r1.data && r1.data.members) || []).forEach(function (m) {
            if (m.mid && m.name) {
              var old = nameByMid[m.mid]
              if (!old || m.lastSeen > old.ts) nameByMid[m.mid] = { name: m.name, ts: m.lastSeen || 0 }
            }
          })
          var c2c = []
          var seen = {}
          known.forEach(function (c) {
            if (c.scope !== 'c2c' || !c.id || seen[c.id]) return
            seen[c.id] = 1
            var nm = c.name || (nameByMid[c.id] && nameByMid[c.id].name) || ''
            c2c.push({ id: c.id, name: nm, lastSeen: c.lastSeen || 0, count: c.count || 0 })
          })
          c2c.sort(function (a, b) { return (b.lastSeen || 0) - (a.lastSeen || 0) })
          state.c2cs = c2c
          // 期望目标(wantPeer)是私聊 → 自动选中该对象
          var prevKeyC = curChatPeerKey()
          var prevSendTo = state.sendTo
          if (state.wantPeer && state.wantPeer.scope === 'c2c') {
            var hit = null
            state.c2cs.forEach(function (c) { if (c.id === state.wantPeer.peerId) hit = c })
            if (hit) { state.sendTo = hit.id; state.sendName = hit.name || '' }
            else if (state.wantPeer.peerId) { state.sendTo = state.wantPeer.peerId; state.sendName = state.wantPeer.peerId }
          } else if (!state.sendTo && state.c2cs.length && state.sendScope === 'c2c') {
            state.sendTo = state.c2cs[0].id; state.sendName = state.c2cs[0].name || ''
          }
          var nextKeyC = curChatPeerKey()
          if (state.sendTo !== prevSendTo && nextKeyC !== prevKeyC) {
            switchChatDraft(prevKeyC, nextKeyC)
            invalidateChat()
          }
          paintBody()
        })
      }
      function fmtDeadline(ts) {
        var left = Math.max(0, Math.ceil((ts - Date.now()) / 1000))
        return left > 60 ? Math.ceil(left / 60) + ' 分钟' : left + ' 秒'
      }
      function groupSelName() {
        var g = null; state.groups.forEach(function (x) { if (x.gid === state.gid) g = x })
        if (g) return g.name || state.gid.slice(0, 10)
        // 2026-10-01: gid 有值但没在台账里(群未登记/刚切实例还没拉到列表)时, 别硬显示"(未选群)"
        //   —— 那会让人以为没选中目标; 退化成 gid 前段更好定位
        return state.gid ? state.gid.slice(0, 10) : '(未选群)'
      }
      function c2cSelName() {
        if (state.sendName) return state.sendName
        var c = null; state.c2cs.forEach(function (x) { if (x.id === state.sendTo) c = x })
        return c ? (c.name || c.id.slice(0, 10)) : '(未选)'
      }
      // ── 📇 群组管理 M1: 会话台账勾选(群 = 群会话; 个人 = 真私聊过的人(c2c 会话), 复用 state.groups+state.c2cs) ──
      function rosterRows() {
        var rows = []
        state.groups.forEach(function (g) { rows.push({ key: 'group:' + g.gid, scope: 'group', id: g.gid, name: g.name || '', lastSeen: (g && g.lastAt) || 0, count: 0 }) })
        state.c2cs.forEach(function (c) { rows.push({ key: 'c2c:' + c.id, scope: 'c2c', id: c.id, name: c.name || '', lastSeen: (c && c.lastSeen) || 0, count: (c && c.count) || 0 }) })
        var sel = state.rosterScope
        var q = String(state.rosterQ || '').trim().toLowerCase()
        return rows.filter(function (r) {
          if (sel !== 'all' && r.scope !== sel) return false
          if (!q) return true
          return (r.name || '').toLowerCase().indexOf(q) >= 0 || r.id.toLowerCase().indexOf(q) >= 0
        }).sort(function (a, b) { return (b.lastSeen || 0) - (a.lastSeen || 0) })
      }
      function fmtRosterTime(ts) {
        if (!ts) return ''
        try { var d = new Date(ts); var mm = d.getMonth() + 1; var hh = d.getHours() < 10 ? '0' + d.getHours() : d.getHours(); var mi = d.getMinutes() < 10 ? '0' + d.getMinutes() : d.getMinutes(); return mm + '/' + d.getDate() + ' ' + hh + ':' + mi } catch (e) { return '' }
      }
      function rosterSelN() { var n = 0; for (var k in state.rosterSel) { if (state.rosterSel[k]) n++ } return n }
      function renderRosterList() {
        if (!panel || !open) return
        var box = qPane('#dk-roster-list')
        if (!box) return
        var rows = rosterRows()
        // 🗂 分组筛选(仅"选目标"页生效): 选中某分组 → 只列该组成员(2026-09-10)
        if (state.tab === 'send' && state.tgCur) {
          var curG = (state.tgGroups || []).filter(function (g2) { return g2 && g2.id === state.tgCur })[0]
          var mem = (curG && curG.members) || []
          rows = rows.filter(function (r) { return mem.indexOf(r.key) >= 0 })
        }
        var stat = qPane('#dk-roster-stat')
        if (stat) stat.textContent = '共 ' + rows.length + ' 条 · 已选 ' + rosterSelN()
        if (!rows.length) {
          box.__isMorph = false
          var rErr = state.rosterScope === 'c2c'
            ? state.c2csErrObj
            : (state.rosterScope === 'group' ? state.groupsErrObj : (state.groupsErrObj || state.c2csErrObj))
          if (rErr) {
            box.innerHTML = errStateBox(rErr, 'group/accounts', '加载群组台账失败')
            return
          }
          var isEmptyAll = (state.rosterScope === 'all' && !String(state.rosterQ || '').trim())
          box.innerHTML = stateBox('empty', {
            icon: isEmptyAll ? '📇' : '🔍',
            title: isEmptyAll ? '还没有会话记录' : '没有匹配项',
            sub: isEmptyAll ? '机器人被拉进群或有人私聊过后会自动累积' : '换个关键词或切换筛选范围试试',
            v1Text: isEmptyAll ? '没有会话记录: 机器人被拉进群/有人私聊过后会自动累积(仅这些对象可被直接投递)。' : '没有匹配项。',
          })
          return
        }
        morphList(box, rows, function (r) { return r.key }, function (r) {
          var on = !!state.rosterSel[r.key]
          var tail = r.id.length > 10 ? '…' + r.id.slice(-6) : r.id
          var nm = r.name || '(未知名)'
          return '<label class="dk-item" style="cursor:pointer;background:' + (on ? '#f1ecff' : 'transparent') + '">'
            + '<input type="checkbox" data-rkey="' + esc(r.key) + '"' + (on ? ' checked' : '') + ' style="accent-color:#7c6cf0;flex:none">'
            + '<span style="flex:1;min-width:0;display:flex;gap:6px;align-items:baseline;flex-wrap:wrap"><b>' + esc(nm) + '</b>'
            + '<span style="color:#aaa;font-size:var(--qqs-fs-xs,11px)">' + (r.scope === 'group' ? '👥 群' : '👤 私聊') + ' · ' + esc(tail) + '</span></span>'
            + '<span style="color:#9aa0a8;font-size:var(--qqs-fs-xs,11px);flex:none">' + fmtRosterTime(r.lastSeen) + '</span></label>'
        })
      }
      function rosterToggle(key) {
        if (!key) return
        if (state.rosterSel[key]) delete state.rosterSel[key]
        else state.rosterSel[key] = true
        try { localStorage.setItem('qqs-roster-sel', JSON.stringify(state.rosterSel)) } catch (e) {}
        renderRosterList()
      }
      function bindRosterEvents() {
        if (!panel) return
        var qEl = qPane('#dk-roster-q')
        if (qEl) qEl.oninput = function (e) { state.rosterQ = e.target.value; renderRosterList() }
        var scopes = qPaneAll('input[name="dk-rscope"]')
        scopes.forEach(function (r) { r.onchange = function () { state.rosterScope = r.value; renderRosterList() } })
        var ref = qPane('#dk-roster-refresh')
        if (ref) ref.onclick = function () {
          var q2 = qPane('#dk-roster-q'); if (q2) q2.value = ''
          state.rosterQ = ''; refreshAll(true); loadHubState()
        }
        var allB = qPane('#dk-roster-all')
        if (allB) allB.onclick = function () {
          rosterRows().forEach(function (r) { state.rosterSel[r.key] = true })
          try { localStorage.setItem('qqs-roster-sel', JSON.stringify(state.rosterSel)) } catch (e) {}
          renderRosterList()
        }
        var clr = qPane('#dk-roster-clear')
        if (clr) clr.onclick = function () {
          state.rosterSel = {}
          try { localStorage.setItem('qqs-roster-sel', JSON.stringify(state.rosterSel)) } catch (e) {}
          renderRosterList()
        }
        var box = qPane('#dk-roster-list')
        if (box) box.onclick = function (e) {
          var cb = e.target
          while (cb && cb !== box && !(cb.tagName === 'INPUT' && cb.type === 'checkbox')) cb = cb.parentNode
          if (!cb || cb === box) return
          rosterToggle(cb.getAttribute('data-rkey'))
        }
        // 🗂 分组管理(仿 QQ 分组, 2026-09-10 主人要求; 选择器页专属元素, 不在时自动跳过)
        var tgCurGroup = function () { return (state.tgGroups || []).filter(function (g2) { return g2 && g2.id === state.tgCur })[0] }
        var tgPersistSel = function () { try { localStorage.setItem('qqs-roster-sel', JSON.stringify(state.rosterSel)) } catch (e) {} }
        var tgSel = qPane('#dk-tg-sel')
        if (tgSel) tgSel.onchange = function () { state.tgCur = tgSel.value; paintBodyNow() }
        var tgNew = qPane('#dk-tg-new')
        if (tgNew) tgNew.onclick = function () {
          var nm = window.prompt('新建分组名称:', '新分组')
          if (!nm) return
          var id = 'tg' + Date.now().toString(36).slice(-5)
          state.tgGroups.push({ id: id, name: String(nm).slice(0, 20), members: [] })
          state.tgCur = id
          saveTgGroups(); paintBodyNow()
        }
        var tgRen = qPane('#dk-tg-rename')
        if (tgRen) tgRen.onclick = function () {
          var cur = tgCurGroup(); if (!cur) return
          var nm = window.prompt('改名:', cur.name || '')
          if (!nm) return
          cur.name = String(nm).slice(0, 20)
          saveTgGroups(); paintBodyNow()
        }
        var tgDel = qPane('#dk-tg-del')
        if (tgDel) tgDel.onclick = function () {
          var cur = tgCurGroup(); if (!cur) return
          if (!window.confirm('删除分组「' + (cur.name || '') + '」? (只删分组, 不影响目标本身)')) return
          state.tgGroups = (state.tgGroups || []).filter(function (g2) { return g2.id !== state.tgCur })
          state.tgCur = ''
          saveTgGroups(); paintBodyNow()
        }
        var tgAdd = qPane('#dk-tg-add')
        if (tgAdd) tgAdd.onclick = function () {
          var cur = tgCurGroup(); if (!cur) return
          var sel = Object.keys(state.rosterSel || {}).filter(function (k) { return state.rosterSel[k] })
          if (!sel.length) { window.alert('先在下面勾选目标, 再点加入本组'); return }
          var mem = cur.members || (cur.members = [])
          var n = 0
          sel.forEach(function (k) { if (mem.indexOf(k) < 0) { mem.push(k); n++ } })
          saveTgGroups(); paintBodyNow()
          window.alert('已加入 ' + n + ' 个(本组共 ' + mem.length + ' 个)')
        }
        var tgRm = qPane('#dk-tg-remove')
        if (tgRm) tgRm.onclick = function () {
          var cur = tgCurGroup(); if (!cur) return
          var sel = Object.keys(state.rosterSel || {}).filter(function (k) { return state.rosterSel[k] })
          var before = (cur.members || []).length
          cur.members = (cur.members || []).filter(function (k) { return sel.indexOf(k) < 0 })
          saveTgGroups(); paintBodyNow()
          window.alert('已移出 ' + (before - cur.members.length) + ' 个')
        }
        var tgPickAll = qPane('#dk-tg-pickall')
        if (tgPickAll) tgPickAll.onclick = function () {
          var cur = tgCurGroup(); if (!cur) return
          ;(cur.members || []).forEach(function (k) { state.rosterSel[k] = true })
          tgPersistSel(); paintBodyNow()
        }
        var tgGoto = qPane('#dk-pick-goto')
        if (tgGoto) tgGoto.onclick = function () { state.tab = 'broadcast'; paintBodyNow() }
        // 🎯 群组管理器: 设本会话/取消(走 settings groupAdmin.hubSessionId, live 热更)
        var hubSet = panel.querySelector('#dk-hub-set')
        if (hubSet) hubSet.onclick = function () {
          var sid = readCurrentSessionId()
          if (!sid) { hubHint('未识别到当前 web 会话(稍后再试)'); return }
          saveHub(sid)
        }
        var hubClr = panel.querySelector('#dk-hub-clear')
        if (hubClr) hubClr.onclick = function () { saveHub('') }
        // ⚙ 群组设置(轮询等): 读控件 → 保存到 settings groupAdmin(live 热更)
        var gaSave = panel.querySelector('#dk-ga-save')
        if (gaSave) gaSave.onclick = function () {
          var read = function (id) { var el = panel.querySelector(id); return el ? el.checked : false }
          var num = function (id, dft) {
            var el = panel.querySelector(id)
            var v = parseInt(el ? el.value : '', 10)
            return isNaN(v) || v < 1 ? dft : v
          }
          state.gaEnabled = read('#dk-ga-enabled')
    state.gaWatch = read('#dk-ga-watch')
          state.gaPoll = read('#dk-ga-poll')
          state.gaPollWake = read('#dk-ga-pollwake')
          state.gaHubNotify = read('#dk-ga-hubnotify')
          state.gaNotifyGroup = read('#dk-ga-notifygroup')
          state.gaWakeGroup = read('#dk-ga-wakegroup')
          state.gaInterval = num('#dk-ga-interval', 5)
          state.gaMinCount = num('#dk-ga-mincount', 1)
          saveGroupAdmin()
        }
        // M3 群发(自动审批策略已按主人要求移除 2026-09-10)
        bindBroadcastEvents()
      }
      function hubStatusText() {
        if (state.hubSid) return '已设: 会话 ' + esc(String(state.hubSid).slice(0, 8)) + '… ← 各群群事件(入群申请/新成员/被拉群)汇总注入这里'
        return '未设置: 群事件只在原群内提醒'
      }
      function hubHint(t) {
        state.hubMsg = t || ''
        var el = panel && panel.querySelector('#dk-hub-hint')
        if (el) el.textContent = state.hubMsg
      }
      function loadHubState() {
        fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (d) {
          if (!d || !d.value) return
          var ga = d.value.groupAdmin || {}
          state.hubSid = ga.hubSessionId || ''
          state.hubRev = d.revision
          var st = panel && panel.querySelector('#dk-hub-status')
          if (st) st.textContent = hubStatusText()
          var clr = panel && panel.querySelector('#dk-hub-clear')
          if (clr) clr.disabled = !state.hubSid
          // ⚙ 群组设置: 载入轮询/开关当前值
          var poll = ga.pollJoinRequests || {}
          state.gaEnabled = ga.enabled === true
      state.gaWatch = ga.watchJoinRequests === true   // 实时入群事件（需平台开通，重启生效）
          state.gaPoll = poll.enabled === true
          state.gaPollWake = poll.wakeLlm !== false
          state.gaHubNotify = ga.hubNotify !== undefined ? ga.hubNotify !== false : (poll.hubNotify !== false)   // Batch 2.4: top-level first
          state.gaNotifyGroup = ga.notifyInGroup !== undefined ? ga.notifyInGroup !== false : (poll.notifyGroup !== false)
          state.gaWakeGroup = ga.wakeGroup !== undefined ? ga.wakeGroup === true : (poll.wakeGroup === true)
          state.gaInterval = poll.intervalMin || 5
          state.gaMinCount = poll.minCount || 1
          var e1 = panel && panel.querySelector('#dk-ga-enabled'); if (e1) e1.checked = state.gaEnabled
      var ew = panel && panel.querySelector('#dk-ga-watch'); if (ew) ew.checked = state.gaWatch
          var e2 = panel && panel.querySelector('#dk-ga-poll'); if (e2) e2.checked = state.gaPoll
          var e3 = panel && panel.querySelector('#dk-ga-pollwake'); if (e3) e3.checked = state.gaPollWake
          var e4 = panel && panel.querySelector('#dk-ga-hubnotify'); if (e4) e4.checked = state.gaHubNotify
          var e4b = panel && panel.querySelector('#dk-ga-notifygroup'); if (e4b) e4b.checked = state.gaNotifyGroup
          var e4c = panel && panel.querySelector('#dk-ga-wakegroup'); if (e4c) e4c.checked = state.gaWakeGroup
          var e5 = panel && panel.querySelector('#dk-ga-interval'); if (e5) e5.value = state.gaInterval
          var e6 = panel && panel.querySelector('#dk-ga-mincount'); if (e6) e6.value = state.gaMinCount
          // 🔨 自动撤回(2026-10-20): 载入 autoRecall 当前值
          var ar = ga.autoRecall || {}
          state.arOn = ar.enabled === true
          state.arMode = ar.mode === 'drop' ? 'drop' : 'keep'
          state.arKws = (ar.keywords || []).join('\n')
          state.arKinds = (ar.kinds || []).slice()
          state.arMute = Number(ar.muteSeconds) || 0
          state.arDry = ar.dryRun === true
          var a1 = panel && panel.querySelector('#dk-ar-on'); if (a1) a1.checked = state.arOn
          var a2 = panel && panel.querySelector('#dk-ar-mode'); if (a2) a2.value = state.arMode
          var a3 = panel && panel.querySelector('#dk-ar-kws'); if (a3) a3.value = state.arKws
          var a4 = panel && panel.querySelector('#dk-ar-mute'); if (a4) a4.value = state.arMute
          var a5 = panel && panel.querySelector('#dk-ar-dry'); if (a5) a5.checked = state.arDry
          ;['text', 'image', 'voice', 'video', 'file'].forEach(function (k) {
            var el = panel && panel.querySelector('#dk-ar-k-' + k)
            if (el) el.checked = state.arKinds.indexOf(k) >= 0
          })
        }).catch(function () {})
      }
      function gaHint(t) {
        state.gaMsg = t || ''
        var el = panel && panel.querySelector('#dk-ga-hint')
        if (el) el.textContent = state.gaMsg
      }
      // 自动撤回页自己的提示行（保存反馈也写这里，2026-10-20）
      function arHint(t) {
        state.arMsg = t || ''
        var el = panel && panel.querySelector('#dk-ar-hint')
        if (el) el.textContent = state.arMsg
      }
      /**
       * 只保存 autoRecall（2026-10-20 修 BUG）:
       * 之前复用 saveGroupAdmin，会把 enabled/轮询这些**不在本页的字段**用 state 旧值一起提交（state.gaEnabled 本页无控件回读）
       * → 保存自动撤回时顺手把「群管理」关掉了。改为只 patch 本页字段。
       */
      function saveAutoRecallOnly() {
        arHint('保存中…')
        fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (d) {
          if (!d || !d.value) { arHint('✗ 保存失败: 读取当前设置失败'); return }
          var cur = d.value
          var patch = Object.assign({}, cur)
          patch.groupAdmin = Object.assign({}, cur.groupAdmin || {}, {
            autoRecall: {
              enabled: state.arOn === true,
              mode: state.arMode === 'drop' ? 'drop' : 'keep',
              keywords: String(state.arKws || '').split(String.fromCharCode(10)).map(function (x) { return x.trim() }).filter(Boolean),
              kinds: (state.arKinds || []).slice(),
              muteSeconds: Math.max(0, parseInt(state.arMute, 10) || 0),
              dryRun: state.arDry === true,
            },
          })
          return fetch(UPDATE, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ns: state.ns || undefined, patch: patch, expectedRevision: d.revision }),
          }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (d2) {
            if (d2 && d2.value) { state.hubRev = d2.revision; arHint('✓ 自动撤回已保存(live 生效，立刻按新规则执行)') }
            else arHint('✗ 保存失败: ' + ((d2 && d2.error) || '未知错误'))
          }).catch(function () { arHint('✗ 保存异常') })
        }).catch(function () { arHint('✗ 读取当前设置失败') })
      }
      function saveGroupAdmin() {
        state.gaBusy = 'ga'; gaHint('保存中…')
        var doSave = function () {
          var trySave = function (cur, rev) {
            var ga = Object.assign({}, (cur && cur.groupAdmin) || {}, {
              enabled: state.gaEnabled,
              watchJoinRequests: state.gaWatch === true,
              pollJoinRequests: {
                enabled: state.gaPoll,
                intervalMin: state.gaInterval,
                minCount: state.gaMinCount,
                wakeLlm: state.gaPollWake,
              },
              hubNotify: state.gaHubNotify,
              notifyInGroup: state.gaNotifyGroup,
              wakeGroup: state.gaWakeGroup,
            })
            var patch = { groupAdmin: ga }
            return fetch(UPDATE, {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ ns: state.ns || undefined, patch: patch, expectedRevision: rev }),
            }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (d2) {
              state.gaBusy = ''
              if (d2 && d2.value) {
                state.hubRev = d2.revision
                gaHint('✓ 群组设置已保存(live 生效, 轮询无需重启)')
              } else {
                gaHint('保存失败: ' + ((d2 && d2.error) || '未知错误') + (d2 && String(d2.error || '').indexOf('changed since') >= 0 ? '(冲突, 请重试)' : ''))
                arHint('✗ 保存失败: ' + ((d2 && d2.error) || '未知错误'))
              }
            }).catch(function () { state.gaBusy = ''; gaHint('保存异常'); arHint('✗ 保存异常') })
          }
          fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (d) {
            if (d && d.value) trySave(d.value, d.revision)
            else { state.gaBusy = ''; gaHint('保存失败: 无法读取当前设置') }
          }).catch(function () { state.gaBusy = ''; gaHint('保存异常: 读取失败') })
        }
        doSave()
      }
      function saveHub(sid) {
        state.hubBusy = 'hub'; hubHint('保存中…')
        var doSave = function () {
          var trySave = function (cur, rev) {
            var patch = Object.assign({}, cur || {})
            var ga = Object.assign({}, (cur && cur.groupAdmin) || {}, { hubSessionId: sid || '' })
            patch.groupAdmin = ga
            return fetch(UPDATE, {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ ns: state.ns || undefined, patch: patch, expectedRevision: rev }),
            }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (d2) {
              state.hubBusy = ''
              if (d2 && d2.value) {
                var ga2 = d2.value.groupAdmin || {}
                state.hubSid = ga2.hubSessionId || ''
                state.hubRev = d2.revision
                hubHint(sid ? '✓ 已设为本会话为群组管理器(live 生效): 各群群事件将注入此会话' : '✓ 已取消群组管理器')
                var st = panel && panel.querySelector('#dk-hub-status')
                if (st) st.textContent = hubStatusText()
                var clr = panel && panel.querySelector('#dk-hub-clear')
                if (clr) clr.disabled = !state.hubSid
              } else {
                hubHint('保存失败: ' + ((d2 && d2.error) || '未知错误') + (d2 && String(d2.error || '').indexOf('changed since') >= 0 ? '(冲突, 请重试)' : ''))
              }
            }).catch(function () { state.hubBusy = ''; hubHint('保存异常') })
          }
          // 先读最新 revision 再存(避免陈旧冲突)
          fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (d) {
            if (d && d.value) trySave(d.value, d.revision)
            else { state.hubBusy = ''; hubHint('保存失败: 无法读取当前设置') }
          }).catch(function () { state.hubBusy = ''; hubHint('保存异常: 读取失败') })
        }
        // 预校验(防呆): 群事件按 hubSessionId 反查本 bot 的 QQ 会话——纯 web(未绑群/私聊)的会话注不进去
        if (!sid) { doSave(); return }
        api('session-lookup', 'sessionId=' + encodeURIComponent(sid)).then(function (d) {
          var hits = (d && d.ok && Array.isArray(d.hits)) ? d.hits : []
          if (!hits.length) {
            state.hubBusy = ''
            hubHint('⚠️ 当前会话未绑定任何 QQ 群/私聊: 群事件注入不进去。请先切到与 bot 的某个群/私聊会话(顶栏「当前会话」会显示命中)再点设置')
            return
          }
          doSave()
        }).catch(function () { doSave() })
      }
      // ── M3 群发(勾选集合 → 草稿 → 二次确认 → 任务列表) ──
      function rosterSelectedTargets() {
        var out = []
        rosterRows().forEach(function (r) {
          if (state.rosterSel[r.key]) out.push({ scope: r.scope, peerId: r.id, name: r.name || '' })
        })
        return out
      }
      function openBroadcastDraft(text) {
        var tg = rosterSelectedTargets()
        if (!tg.length) { state.msg = '请先勾选至少一个目标'; paintBodyNow(); return }
        state.bcDraft = { text: text || '', targets: tg }
        paintBodyNow()
        var ta = qPane('#dk-bc-text')
        if (ta) ta.focus()
      }
      /**
       * 撤回"勾选目标"最近一条广播消息(2026-09-12 主人要求): **不必去任务列表翻 task_id** ——
       * 服务端自己找该目标最新的、已成功且有 message_id 的广播记录(2 分钟窗口内)。
       * 主人原话: "直接在勾选里面加撤回按钮, 无条件发送撤回"。
       */
      function recallSelectedLast() {
        var tg = rosterSelectedTargets()
        if (!tg.length) { rosterHint('先勾选要撤回的目标'); return }
        if (!window.confirm('撤回这些目标**最近一条广播消息**?\n\n' + tg.slice(0, 8).map(function (t) { return '· ' + (t.name || t.peerId) }).join('\n') + (tg.length > 8 ? '\n…' : '') + '\n\n(发出超过 2 分钟的会失败)')) return
        rosterHint('撤回中…')
        apiPost('group/recall-last', { ns: state.ns || undefined, targets: tg.map(function (t) { return { scope: t.scope, peerId: t.peerId } }) }).then(function (d) {
          if (!d || !d.ok) { rosterHint('❌ ' + ((d && d.error) || '撤回失败')); return }
          var rs = d.results || []
          var okN = rs.filter(function (r) { return r.ok }).length
          var fails = rs.filter(function (r) { return !r.ok })
          rosterHint('✅ 已撤回 ' + okN + '/' + rs.length + ' 个' + (fails.length ? '；失败 ' + fails.length + ' 个: ' + fails.slice(0, 2).map(function (r) { return (r.err || '未知') }).join(' / ') : ''))
        }).catch(function () { rosterHint('❌ 撤回异常') })
      }
      /** 选目标页的提示行(与 bcHint 同款, 元素 id 不同) */
      function rosterHint(t) {
        state.msg = t || ''
        var el = qPane('#dk-roster-hint')
        if (el) el.textContent = t || ''
      }
      function bcHint(t) {
        state.msg = t || ''
        var el = qPane('.dk-msg#dk-bc-hint')
        if (el) el.textContent = t || ''
      }
      /**
       * 拉取群发任务列表。
       * ⚠️ 2026-09-10 修复死循环: 本函数原本无条件 paintBody(), 而 paintBody() 内又会调用本函数
       *    (roster / broadcast 两个 tab) → 请求返回即重绘、重绘又请求 → 无限重建 DOM,
       *    表现为 dock 卡死、按钮刚绑定就被替换掉点不动。
       * 现: ①防重入(bcTaskLoading); ②silent=true 时只更新 state 不重绘(paintBody 内一律用 silent)。
       */
      var bcTaskLoading = false
      function syncBroadcastTasksDom() {
        if (!panel || !open) return false
        var box = qPane('#dk-bc-tasks')
        if (!box) return false
        box.innerHTML = broadcastTasksHtml()
        return true
      }
      function loadBroadcastTasks(advance, silent, targetNs) {
        // advance=true 是"推进任务"(会真的发消息), 必须执行, 不被防重入挡
        // (2026-09-10 修复: 原实现一律挡, paintBody 的静默请求在飞时用户点"确认群发"会被吞 → 任务一直 queued 发不出去)
        if (bcTaskLoading && !advance) return Promise.resolve(null)
        bcTaskLoading = true
        var reqNs = targetNs != null ? String(targetNs) : (state.ns || '')
        var qParts = []
        if (reqNs) qParts.push('ns=' + encodeURIComponent(reqNs))
        if (!advance) qParts.push('noadvance=1')
        return api('group/broadcast/list', qParts.join('&')).then(function (d) {
          var tasks = (d && d.ok && Array.isArray(d.tasks)) ? d.tasks : null
          if (tasks && (state.ns || '') === reqNs) {
            state.bcTasks = tasks
            state.bcTasksNs = reqNs
            // 新快照包含活动任务时按需启动轮询（避免确认新广播时 startBroadcastAdvance 读到旧 done 快照提前返回）
            if (tasks.some(function (t) { return t.state === 'queued' || t.state === 'sending' })) {
              startBroadcastAdvance()
            }
            // 纯 DOM 局部刷新任务列表，不整块 paintBody()，避免把台账/广播页正在输入的 #dk-bc-text 草稿和焦点冲掉
            if (silent !== true && open && (state.tab === 'broadcast' || state.tab === 'roster')) {
              if (!syncBroadcastTasksDom() && !state.bcDraft) paintBody()
            }
          }
          return tasks
        }).catch(function () { return null }).then(function (tasks) { bcTaskLoading = false; return tasks })
      }
      // 广播子页: 有活跃任务时自动推进(按发起账号绑定 ns 与快照归属，不串推其他账号；关 dock 后若仍有活跃任务仍继续推进；全部结束后自动摘除)
      function startBroadcastAdvance() {
        var advNs = state.ns || ''
        var tid = 'dock:broadcast:' + (advNs || 'default')
        if (qqsTicker.has(tid)) return
        // 只消费属于本账号的 bcTasks 快照，防止切号后把旧账号 A 的活跃任务误当成 B 的活跃任务
        var ownTasks = (state.bcTasksNs == null || state.bcTasksNs === '' || state.bcTasksNs === advNs) && Array.isArray(state.bcTasks)
          ? state.bcTasks.slice() : []
        if (!ownTasks.some(function (t) { return t.state === 'queued' || t.state === 'sending' })) return
        var lastTasks = ownTasks
        qqsTicker.add(tid, 3000, function () {
          var tasks = ((state.ns || '') === advNs && state.bcTasksNs === advNs && Array.isArray(state.bcTasks)) ? state.bcTasks : lastTasks
          var active = tasks.some(function (t) { return t.state === 'queued' || t.state === 'sending' })
          if (!active) { qqsTicker.remove(tid); return Promise.resolve() }
          var needSync = open && (state.ns || '') === advNs && (state.tab === 'broadcast' || state.tab === 'roster')
          return Promise.resolve(loadBroadcastTasks(true, !needSync, advNs)).then(function (next) {
            if (Array.isArray(next)) lastTasks = next
            var cur = Array.isArray(next) ? next : lastTasks
            if (!cur.some(function (t) { return t.state === 'queued' || t.state === 'sending' })) {
              qqsTicker.remove(tid)
            }
          })
        })
      }
      function bindBroadcastEvents() {
        if (!panel) return
        var sendB = qPane('#dk-roster-send')
        if (sendB) sendB.onclick = function () { openBroadcastDraft('') }
        // ↩ 撤回勾选项最近消息(2026-09-12): 选目标页与广播页共用同一个按钮 id(tab 互斥渲染)
        var recallB = qPane('#dk-roster-recall')
        if (recallB) recallB.onclick = function () { recallSelectedLast() }
        // 广播子页: 跳去「📇 群组管理」勾选目标(2026-09-10)
        var gotoB = qPane('#dk-bc-goto')
        if (gotoB) gotoB.onclick = function () { state.tab = 'roster'; paintBodyNow() }
        var cc = qPane('#dk-bc-cancel')
        if (cc) cc.onclick = function () { state.bcDraft = null; paintBodyNow() }
        var cf = qPane('#dk-bc-confirm')
        if (cf) cf.onclick = function () {
          if (!state.bcDraft) return
          var ta = qPane('#dk-bc-text')
          var text = ta ? ta.value.trim() : state.bcDraft.text
          if (!text) { bcHint('内容不能为空'); return }
          var targets = state.bcDraft.targets
          bcHint('发送中…')
          apiPost('group/broadcast/create', { ns: state.ns || undefined, type: 'text', text: text, targets: targets }).then(function (d) {
            if (!d || !d.ok || !d.task) { bcHint('❌ ' + ((d && d.error) || '创建失败')); return }
            // 二次确认: 已弹「确认群发」按钮, 这里直接 confirm 入队
            return apiPost('group/broadcast/confirm', { ns: state.ns || undefined, task_id: d.task.task_id }).then(function (d2) {
              state.bcDraft = null
              if (d2 && d2.ok) {
                // 2026-09-12 修: 确认后**切到「📢 广播」子页** —— 任务列表(含逐目标撤回)只在该页渲染,
                // 以前留在「🎯 选目标」页: 界面毫无变化(主人以为没反应/是 bug), 也从来没见过撤回按钮。
                state.tab = 'broadcast'
                state.msg = '✅ 已确认群发 ' + targets.length + ' 个目标(逐目标发送中, 2 分钟内可逐目标撤回)'
                paintBodyNow()
                loadBroadcastTasks(true)
                startBroadcastAdvance()
              } else { bcHint('❌ ' + ((d2 && (d2.msg || d2.error)) || '确认失败')) }
            })
          }).catch(function () { bcHint('❌ 创建异常') })
        }
        var tlist = qPane('#dk-bc-tasks')
        if (tlist) tlist.onclick = function (e) {
          var b = e.target
          if (b && b.closest && b.closest('#dk-bc-refresh')) { loadBroadcastTasks(true); return }
          var cnEl = b && b.closest ? b.closest('[data-bccancel]') : null
          var cn = cnEl ? cnEl.getAttribute('data-bccancel') : (b && b.getAttribute && b.getAttribute('data-bccancel'))
          if (cn) { apiPost('group/broadcast/cancel', { ns: state.ns || undefined, task_id: cn }).then(function () { loadBroadcastTasks(true) }); return }
          // 逐目标撤回(2026-09-12 重做): 任务卡片里每个"已发出"的目标自带「↩ 撤回」按钮, 点一下直接撤 ——
          // 不再弹 window.prompt 让主人手填 peerId 后 6 位(旧交互隐蔽又别扭, 主人根本没找到过)。
          var r1El = b && b.closest ? b.closest('[data-bcrecall1]') : null
          var r1 = r1El ? r1El.getAttribute('data-bcrecall1') : (b && b.getAttribute && b.getAttribute('data-bcrecall1'))
          if (r1) {
            var parts = String(r1).split('|')
            var t1 = (state.bcTasks || []).find(function (x) { return x.task_id === parts[0] })
            var who = t1 && t1.targets.find(function (t2) { return t2.peerId === parts[1] })
            bcHint('撤回中…')
            apiPost('group/broadcast/recall', { ns: state.ns || undefined, task_id: parts[0], peerId: parts[1] }).then(function (d) {
              bcHint(d && d.ok ? ('✅ 已撤回 ' + ((who && who.name) || parts[1])) : ('❌ ' + ((d && d.err) || '撤回失败')))
              loadBroadcastTasks(false)
            })
            return
          }
        }
      }
      // ── 📝 Markdown 卡片编辑器(2026-09-10): 源码+实时预览+按钮 → send-card 发送 ──
      function mdEscapeHtml(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') }
      function mdRender(src) {
        var s = String(src || '')
        // 代码块(先保护)
        var codeBlocks = []
        s = s.replace(/```([\s\S]*?)```/g, function (_, c) { codeBlocks.push(c); return '\u0000CODE' + (codeBlocks.length - 1) + '\u0000' })
        var lines = s.split('\n')
        var html = '', inList = false, inTable = false, table = []
        function closeList() { if (inList) { html += '</ul>'; inList = false } }
        function closeTable() { if (inTable) { html += '</table>'; inTable = false } }
        lines.forEach(function (line) {
          var t = line.trim()
          if (t === '') { closeList(); closeTable(); html += '<div style="height:6px"></div>'; return }
          if (/^```/.test(t)) return
          if (/^\u0000CODE\d+\u0000$/.test(t)) { closeList(); closeTable(); var i = parseInt(t.replace(/\D/g, ''), 10); html += '<pre style="background:#f6f8fa;border-radius:4px;padding:6px;font-size:var(--qqs-fs-xs,11px);overflow:auto;margin:2px 0">' + mdEscapeHtml(codeBlocks[i]) + '</pre>'; return }
          var inline = function (x) {
            x = x.replace(/!\[([^\]]*)\]\(([^)\s]+)(?: #(\d+)px #(\d+)px)?\)/g, function (_, alt, url, w, h) { var st = w ? ' style="width:' + w + 'px;height:' + (h || 'auto') + 'px"' : ''; return '<img src="' + mdEscapeHtml(url) + '" alt="' + mdEscapeHtml(alt || '') + '"' + st + ' style="max-width:100%;border-radius:6px;margin:2px 0">' })
            x = x.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="' + '$2' + '" target="_blank" style="color:#4b7bec">$1</a>')
            x = x.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/\*([^*]+)\*/g, '<i>$1</i>').replace(/`([^`]+)`/g, '<code style="background:#f1f3f5;border-radius:3px;padding:0 3px">$1</code>')
            return x
          }
          if (/^###\s+/.test(t)) { closeList(); closeTable(); html += '<div style="font-weight:700;font-size:var(--qqs-fs-md,13px);margin:4px 0 2px">' + inline(t.replace(/^###\s+/, '')) + '</div>' }
          else if (/^##\s+/.test(t)) { closeList(); closeTable(); html += '<div style="font-weight:700;font-size:var(--qqs-fs-lg,15px);margin:4px 0 2px">' + inline(t.replace(/^##\s+/, '')) + '</div>' }
          else if (/^#\s+/.test(t)) { closeList(); closeTable(); html += '<div style="font-weight:700;font-size:var(--qqs-fs-xl,17px);margin:4px 0 2px">' + inline(t.replace(/^#\s+/, '')) + '</div>' }
          else if (/^>\s*/.test(t)) { closeList(); closeTable(); html += '<div style="border-left:3px solid #4b7bec;padding:2px 8px;color:#666;background:#f4f7ff;border-radius:0 4px 4px 0;margin:2px 0">' + inline(t.replace(/^>\s*/, '')) + '</div>' }
          else if (/^[-*]\s+/.test(t)) { closeTable(); if (!inList) { inList = true; html += '<ul style="margin:2px 0;padding-left:18px">' } html += '<li>' + inline(t.replace(/^[-*]\s+/, '')) + '</li>' }
          else if (/^\d+\.\s+/.test(t)) { closeTable(); if (!inList) { inList = true; html += '<ul style="margin:2px 0;padding-left:18px">' } html += '<li>' + inline(t.replace(/^\d+\.\s+/, '')) + '</li>' }
          else if (/^\|/.test(t)) {
            closeList()
            var cells = t.replace(/^\||\|$/g, '').split('|').map(function (c) { return c.trim() })
            if (/^[-:]+$/.test(cells.join('')) && table.length) { return } // 分隔行跳过
            if (!inTable) { inTable = true; table = []; html += '<table style="border-collapse:collapse;font-size:var(--qqs-fs-xs,11px);margin:2px 0"><tr>' }
            html += '<tr>' + cells.map(function (c) { return '<td style="border:1px solid #dde;padding:2px 6px">' + inline(c) + '</td>' }).join('') + '</tr>'
          }
          else { closeList(); closeTable(); html += '<div style="margin:2px 0">' + inline(t) + '</div>' }
        })
        closeList(); closeTable()
        return html
      }
      // 按钮动作判定(2026-09-10 主人要求: 卡片按钮要能写「回文本 / 跳链接 / 执行命令」):
      //   第三段显式指定 → url/链接 | cmd/命令 | text/回复; 不写则智能判断:
      //     以 http(s) 开头 = 跳链接; 以 / 开头 = 执行命令; 其余 = 回文本
      function cardBtnAction(typeRaw, data, hasType) {
        var t = String(typeRaw || '').toLowerCase()
        if (hasType) {
          if (t === 'url' || t === 'link' || t === '跳转') return 'url'
          if (t === 'cmd' || t === 'command' || t === '命令') return 'cmd'
          if (t === 'text' || t === 'reply' || t === '文本') return 'text'
        }
        if (/^https?:\/\//i.test(data)) return 'url'
        if (String(data).charAt(0) === '/') return 'cmd'
        return 'text'
      }
      function parseCardButtons(text) {
        // 每行: 文字|内容 或 文字|内容|url|cmd|text
        var out = []
        var rows = String(text || '').split('\n').map(function (s) { return s.trim() }).filter(Boolean)
        for (var i = 0; i < rows.length; i++) {
          var parts = rows[i].split('|').map(function (s) { return s.trim() })
          if (parts.length < 2 || !parts[0]) continue
          var label = parts[0], data = parts[1]
          var action = cardBtnAction(parts.length >= 3 ? parts[2] : '', data, parts.length >= 3)
          out.push({ id: 'btn' + (i + 1), label: label, data: data, action: action, isUrl: action === 'url' })
        }
        return out
      }
      function bindCardEvents() {
        if (!panel) return
        var q = function (sel) { return panel.querySelector(sel) }
        var mdEl = q('#dk-card-md')
        var prevEl = q('#dk-card-preview')
        var render = function () { if (mdEl && prevEl) prevEl.innerHTML = mdRender(mdEl.value) }
        if (mdEl) mdEl.oninput = function () { state.cardMd = mdEl.value; render() }
        var btnsEl = q('#dk-card-btns')
        if (btnsEl) btnsEl.oninput = function () { state.cardBtns = btnsEl.value }
        var gsel = q('#dk-card-gid')
        if (gsel) {
          // 默认目标同步: 避免"没手动选过"就报未选目标(2026-09-10 修复)
          if (gsel.value && !state.cardGid) state.cardGid = gsel.value
          gsel.onchange = function () { state.cardGid = gsel.value }
        }
        // 目标搜索(2026-09-10 主人要求): 输入即过滤群/私聊列表
        var cq = q('#dk-card-q')
        if (cq) {
          cq.value = state.cardQ || ''
          cq.oninput = function () { state.cardQ = cq.value }
          cq.onchange = function () { state.cardQ = cq.value; paintBody() }
          cq.onkeydown = function (e) { if (e && e.key === 'Enter') { state.cardQ = cq.value; paintBody() } }
        }
        render()
        var chHint = function (t) { var h = q('#dk-card-hint'); if (h) h.textContent = t || '' }
        // 实时读当前值: DOM 可能被 paintBody 重建, 不能依赖绑定时捕获的引用(2026-09-10 修复发送无反应)
        var readCard = function () {
          var m = q('#dk-card-md'), b = q('#dk-card-btns'), g = q('#dk-card-gid')
          var md = m ? m.value.trim() : String(state.cardMd || '').trim()
          var btns = parseCardButtons(b ? b.value : (state.cardBtns || ''))
          var raw = String((g && g.value) || state.cardGid || '')
          var isC2c = raw.indexOf('c2c:') === 0
          return { md: md, btns: btns, raw: raw, gid: isC2c ? '' : raw, openid: isC2c ? raw.slice(4) : '' }
        }
        var sendB = q('#dk-card-send')
        if (sendB) sendB.onclick = function () {
          var v = readCard()
          if (!v.md) { chHint('markdown 内容不能为空'); return }
          if (!v.raw) { chHint('请先选目标(群或私聊)'); return }
          state.cardBusy = 'card'; sendB.disabled = true; chHint(v.openid ? '发送中(私聊)…' : '发送中(群)…')
          // 按钮走结构化路径交给 host: host 生成 cardId + 回调表(回文本/执行命令靠它), 并编好 bpk: 键盘
          var cardButtons = v.btns.map(function (b) { return { label: b.label, action: b.action, payload: b.data } })
          apiPost('chat/send-card', { ns: state.ns || undefined, gid: v.gid || undefined, openid: v.openid || undefined, markdown: v.md, cardButtons: cardButtons.length ? cardButtons : undefined }).then(function (d) {
            state.cardBusy = ''; sendB.disabled = false
            chHint(d && d.ok ? ((d.msg || '✅ 卡片已发送!')) : ((d && d.err && d.err.human) || (d && d.error) || '发送失败'))
          }).catch(function () { state.cardBusy = ''; sendB.disabled = false; chHint('发送异常') })
        }
        // 💾 存为事件: 当前 markdown+按钮 → botplay 事件(独立文件, /botplay 一键发卡)
        var saveB = q('#dk-card-save')
        if (saveB) saveB.onclick = function () {
          var v = readCard()
          if (!v.md) { chHint('markdown 内容不能为空'); return }
          if (!v.btns.length) { chHint('请至少配一个按钮(存为事件需要按钮)'); return }
          state.cardBusy = 'save'; saveB.disabled = true; chHint('保存中…')
          api('group/botplay-events', state.ns ? 'ns=' + encodeURIComponent(state.ns) : '').then(function (d) {
            var events = (d && d.ok && Array.isArray(d.events)) ? d.events : []
            var ev = {
              id: 'card' + Date.now().toString(36).slice(-6),
              name: v.md.replace(/^#+\s*/, '').split('\n')[0].slice(0, 12) || '卡片',
              contentText: v.md, maxClicks: 0, expireSec: 600, buttonsPerRow: 1,
              perm: { type: 'all', userIds: [] },
              buttons: v.btns.map(function (b, i) {
                // 三型动作 → botplay 的 botAction(回文本/命令/跳转), 与卡片发送行为一致
                var act = b.action === 'url' ? { type: 'jump_url', text: '', url: b.data }
                  : (b.action === 'cmd' ? { type: 'command', text: b.data.replace(/^\//, ''), url: '' }
                    : { type: 'reply_text', text: b.data, url: '' })
                return { id: 'b' + (i + 1), label: b.label, style: 1, botAction: act, llmEffect: { mode: 'no_append', contextText: '' } }
              }),
            }
            events.push(ev)
            return apiPost('group/botplay-events', { ns: state.ns || 'im-qqbot', events: events }).then(function (d2) {
              state.cardBusy = ''; saveB.disabled = false
              chHint(d2 && d2.ok ? ('✅ 已存为事件「' + ev.name + '」(id=' + ev.id + '), 群内发 /botplay ' + ev.id + ' 可一键发卡') : '保存失败: ' + ((d2 && (d2.error || d2.msg)) || '未知错误'))
            })
          }).catch(function () { state.cardBusy = ''; saveB.disabled = false; chHint('保存异常') })
        }
        // 📤 卡片群发(2026-09-10 主人要求): 把当前卡片群发到「🎯 选目标」勾选的全部目标(二次确认)
        var bcB = q('#dk-card-broadcast')
        if (bcB) bcB.onclick = function () {
          var v = readCard()
          if (!v.md) { chHint('markdown 内容不能为空'); return }
          var tg = (typeof rosterSelectedTargets === 'function') ? rosterSelectedTargets() : []
          if (!tg.length) { chHint('先在「🎯 选目标」里勾选要群发的目标'); return }
          if (!window.confirm('确认把这卡片群发到 ' + tg.length + ' 个目标?\n\n' + tg.slice(0, 8).map(function (t2) { return '· ' + (t2.name || t2.peerId) }).join('\n') + (tg.length > 8 ? '\n…' : '') + '\n\n(高影响操作, 发送后 2 分钟内可逐目标撤回)')) return
          state.cardBusy = 'bc'; bcB.disabled = true; chHint('创建群发任务…')
          var cardButtons2 = v.btns.map(function (b) { return { label: b.label, action: b.action, payload: b.data } })
          apiPost('group/broadcast/create', { ns: state.ns || undefined, type: 'card', text: v.md, cardButtons: cardButtons2.length ? cardButtons2 : undefined, targets: tg }).then(function (d) {
            if (!d || !d.ok || !d.task) { state.cardBusy = ''; bcB.disabled = false; chHint((d && d.error) || '创建失败'); return }
            return apiPost('group/broadcast/confirm', { ns: state.ns || undefined, task_id: d.task.task_id }).then(function (d2) {
              state.cardBusy = ''; bcB.disabled = false
              chHint(d2 && d2.ok ? ('✅ 已确认群发卡片到 ' + tg.length + ' 个目标(后台逐条发送)') : ((d2 && (d2.msg || d2.error)) || '确认失败'))
              loadBroadcastTasks(false, true)
            })
          }).catch(function () { state.cardBusy = ''; bcB.disabled = false; chHint('群发异常') })
        }
      }
      function sendNow() {
        var t = (state.sendText || '').trim()
        if (!t) { state.msg = '先输入内容'; paintBody(); return }
        state.busy = 'send'; paintBody()
        var body = { text: t, ns: state.ns || undefined, insertContext: state.insertCtx === true }
        if (state.sendScope === 'c2c') {
          if (!state.sendTo) { state.msg = '先选私聊对象'; state.busy = ''; paintBody(); return }
          body.openid = state.sendTo
        } else {
          if (!state.gid) { state.msg = '先选群'; state.busy = ''; paintBody(); return }
          body.gid = state.gid
        }
        apiPost(state.sendScope === 'c2c' ? 'chat/send' : 'group/send', body).then(function (d) {
          state.busy = ''
          state.msg = (d && (d.msg || (d.err && d.err.human))) || (d && d.error) || '发送结果未知'
          if (d && d.ok) state.sendText = ''
          paintBody()
        })
      }
      function loadJoins(force) {
        var reqSeq = ++_joinsReqSeq
        var reqNs = state.ns || ''
        var reqGid = state.gid || ''
        state.joins = null; state.joinsErrObj = null; paintBody()
        if (!reqGid) { state.joins = []; paintBody(); return }
        var q = 'gid=' + encodeURIComponent(reqGid) + (reqNs ? '&ns=' + encodeURIComponent(reqNs) : '')
        apiR('group/join_requests', q, { ttl: 0 }).then(function (r) {
          if (reqSeq !== _joinsReqSeq || (state.ns || '') !== reqNs || (state.gid || '') !== reqGid) return
          var d = r.data
          if (!r.ok || !d || d.ok === false) {
            state.joinsErrObj = !r.ok ? r : bizErrObj(d, '查询入群申请失败', 'group/join_requests')
            state.joins = []
            paintBody()
            return
          }
          state.joinsErrObj = null
          state.joins = (Array.isArray(d.list) ? d.list : []).map(function (j) { return { member_openid: j.member_openid, username: j.username || '(未知昵称)', verify: j.verify_human || (j.verify_info && (j.verify_info.verify_message || j.verify_info.method)) || '', risk: j.risk_tips || '', source: j.apply_source === 'invited' ? '被邀请' : '主动申请' } })
          paintBody()
        })
      }
      function doApprove(mid, op) {
        var reason = op === 'decline' ? window.prompt('拒绝理由(可留空)') : '-'
        if (op === 'decline' && reason === null) return
        state.busy = 'ap-' + mid; paintBody()
        apiPost('group/approve', { ns: state.ns || undefined, gid: state.gid, member_openid: mid, op: op, reason: reason || '' }).then(function (d) {
          state.busy = ''
          state.msg = (d && (d.msg || (d.err && d.err.human))) || '审批结果未知'
          refreshBadge(); loadJoins(true)
        })
      }
      function loadMutes(force) {
        var reqSeq = ++_mutesReqSeq
        var reqNs = state.ns || ''
        var reqGid = state.gid || ''
        state.mutes = null; state.members = null; state.mutesErrObj = null; state.membersErrObj = null; paintBody()
        if (!reqGid) { state.mutes = []; state.members = []; state.membersLoading = false; paintBody(); return }
        var q = 'gid=' + encodeURIComponent(reqGid) + (reqNs ? '&ns=' + encodeURIComponent(reqNs) : '')
        apiR('group/mute_state', q, { ttl: 0 }).then(function (r) {
          if (reqSeq !== _mutesReqSeq || (state.ns || '') !== reqNs || (state.gid || '') !== reqGid) return
          var d = r.data
          if (!r.ok || !d || d.ok === false) {
            state.mutesErrObj = !r.ok ? r : bizErrObj(d, '查询禁言状态失败', 'group/mute_state')
            state.mutes = []
            paintBody()
            return
          }
          state.mutesErrObj = null
          var ms = (d.data && Array.isArray(d.data.members) ? d.data.members : [])
          state.mutes = ms.map(function (m) { return { member_openid: m.member_openid, username: m.username || '', expire: m.mute_expire_at || '' } })
          paintBody()
        })
        apiR('group/members_local', q, force ? { ttl: 0 } : undefined).then(function (r) {
          if (reqSeq !== _mutesReqSeq || (state.ns || '') !== reqNs || (state.gid || '') !== reqGid) return
          var d = r.data
          if (!r.ok || !d || d.ok === false) {
            state.membersErrObj = !r.ok ? r : bizErrObj(d, '查询成员列表失败', 'group/members_local')
            state.members = []
            state.membersLoading = false
            paintBody()
            return
          }
          state.membersErrObj = null
          state.members = (Array.isArray(d.members) ? d.members : []).map(function (m) { return { mid: m.mid, name: m.name || '' } })
          state.membersLoading = false
          paintBody()
        }).catch(function () {
          if (reqSeq !== _mutesReqSeq || (state.ns || '') !== reqNs || (state.gid || '') !== reqGid) return
          state.membersLoading = false
          paintBody()
        })
      }
      function doMute(mid, action, seconds) {
        var secs = action === 'mute' ? Math.max(1, Math.round(Number(seconds || 600))) : 0
        state.busy = 'm-' + mid; paintBody()
        apiPost('group/mute', { ns: state.ns || undefined, gid: state.gid, member_openid: mid, action: action, seconds: secs }).then(function (d) {
          state.busy = ''
          state.msg = (d && (d.msg || (d.err && d.err.human))) || '操作结果未知'
          loadMutes(); refreshBadge()
        })
      }
      function doBind() {
        var g = (state.bindGid || '').trim()
        if (!g) { state.msg = '先粘贴 group_openid'; paintBody(); return }
        apiPost('group/bind', { ns: state.ns || undefined, gid: g, name: (state.bindName || '').trim() }).then(function (d) {
          if (d && d.ok) { state.msg = '已登记群 ✓'; state.bindGid = ''; state.bindName = ''; syncFooterInputs(); loadGroups() }
          else state.msg = (d && d.error) || '绑定失败'
          paintBody()
        })
      }

      /** 清空群管理（登录态/群/成员/二维码/轮询）；提升到 startQqDock 作用域供下拉切换与重查切账号共用 */
      var _qunPollNs = ''
      function clearQunState() {
        try { qqsTicker.remove('dock:qun-poll') } catch (err) { /* ignore */ }
        _qunPollNs = ''
        _qunMemReqSeq += 1
        state.qunLogged = null; state.qunUin = ''; state.qunGroups = []
        state.qunGc = ''; state.qunMembers = []; state.qunCount = 0
        state.qunQr = false; state.qunQrNs = ''; state.qunMsg = ''; state.qunBusy = false
        state.qunLoading = false; state.qunMembersErrObj = null
      }
      function curDockAcct() {
        var list = state.accts || []
        for (var i = 0; i < list.length; i++) {
          if (list[i] && list[i].ns === state.ns) return list[i]
        }
        return null
      }
      function dockPlatLabel(p) { return formatOfficialPlatLabel(p, false) }
      function paintHead() {
        if (!panel || !open) return
        var h = panel.querySelector('.dk-h')
        if (!h) return
        var curAc = curDockAcct()
        var isOff = !!(curAc && curAc.transport === 'official-im')
        var opts = state.accts.map(function (a) {
          var lbl = a.transport === 'official-im'
            ? ('[' + dockPlatLabel(a.platform) + '] ' + (a.officialLabel && a.officialLabel !== a.officialSatoriId ? a.officialLabel + ' · ' : '') + a.ns + (a.disabled ? ' [停用]' : ''))
            : (a.ns + (a.appId ? ' (' + a.appId + ')' : '') + (a.disabled ? ' [停用]' : ''))
          return '<option value="' + esc(a.ns) + '"' + (a.ns === state.ns ? ' selected' : '') + '>' + esc(lbl) + '</option>'
        }).join('')
        h.innerHTML = (QQS_V2 ? '<div class="dk-grip" aria-label="下拉收起"></div>' : '')
          + '<span class="dk-title">' + (isOff ? '🔗 官方 IM 管理台' : '🛡 QQ 群管理台') + '</span>'
          + '<select class="qqs-sel" id="dk-ns" style="max-width:220px">' + (opts || '<option value="">无账号(去账号页添加)</option>') + '</select>'
          + '<span class="dk-sp" style="flex:1"></span>'
          + '<span class="dk-msg" id="dk-headmsg" style="color:#888;font-size:var(--qqs-fs-sm,12px)">' + (isOff ? ('官方 IM 接管（' + esc(dockPlatLabel(curAc.platform)) + '） · 面板操作 = 主人直发') : '直连 QQ 官方 · 面板操作 = 主人直发') + '</span>'
          // ★ 2026-12-13 入口 B：手机上会话页签「QQ 扩展功能」点不到 → 这里直达设置页「扩展」页签（拿不到 pluginNavigation 就不显示）
          + (qqsPluginNav() ? '<button class="dk-btn" id="dk-extnav" title="扩展功能（打开设置页「扩展」页签）">🧩</button>' : '')
          + '<button class="dk-btn" id="dk-full" title="全屏/还原">⛶</button>'
          + '<button class="dk-btn" id="dk-close" title="收回成球">➖</button>'
        // ★ P1-5：窄屏抽屉拖拽条（仅 .dk-grip 响应下拉手势，不影响标题栏下拉框和按钮）
        var grip = h.querySelector('.dk-grip')
        if (grip) {
          var _gDrag = null
          grip.addEventListener('pointerdown', function (e) {
            if (e.button && e.button !== 0) return
            e.stopPropagation()
            _gDrag = { y0: e.clientY, dy: 0, id: e.pointerId }
            panel.classList.add('dk-dragging')
            try { if (grip.setPointerCapture) grip.setPointerCapture(e.pointerId) } catch (err) {}
          })
          grip.addEventListener('pointermove', function (e) {
            if (!_gDrag || (e.pointerId != null && _gDrag.id != null && e.pointerId !== _gDrag.id)) return
            _gDrag.dy = Math.max(0, Math.round(e.clientY - _gDrag.y0))
            panel.style.setProperty('--qqs-sheet-dy', _gDrag.dy + 'px')
          })
          var _gEnd = function (e, cancel) {
            if (!_gDrag) return
            if (e && e.pointerId != null && _gDrag.id != null && e.pointerId !== _gDrag.id) return
            var dy = _gDrag.dy
            _gDrag = null
            panel.classList.remove('dk-dragging')
            panel.style.setProperty('--qqs-sheet-dy', '0px')
            if (!cancel && dy > 120) { closePanel(); ball.style.display = 'block' }
          }
          grip.addEventListener('pointerup', function (e) { _gEnd(e, false) })
          grip.addEventListener('pointercancel', function (e) { _gEnd(e, true) })
        }
        var xb = h.querySelector('#dk-extnav')
        if (xb) xb.onclick = function (e) {
          e.stopPropagation()
          try { localStorage.setItem('qqs-home-tab', 'extpanel') } catch (e1) { /* ignore */ }
          try { qqsPluginNav().openBundle('@zaofan/dsh-qqbot'); closePanel(); ball.style.display = 'block' } catch (e2) { try { console.warn('[qqbot-settings] openBundle failed', e2) } catch (e3) {} }
        }
        var fb = h.querySelector('#dk-full')
        if (fb) fb.onclick = function (e) { e.stopPropagation(); var fs = panel.classList.toggle('dk-full'); fb.textContent = fs ? '🗗' : '⛶'; setTimeout(layoutPanel, 0) }
        h.querySelector('#dk-close').onclick = function () { closePanel(); ball.style.display = 'block' }
        h.querySelector('#dk-ns').onchange = function (e) {
          if (isChatSendingNow()) {
            e.target.value = state.ns || ''
            flashStatus('正在发送中，请等待发送完成后再切换账号')
            return
          }
          var prevKeyNs = curChatPeerKey()
          apiClearCache()
          _mutesReqSeq += 1
          state.membersLoading = false
          state.bcTasks = null; state.bcTasksNs = e.target.value || ''; state.bcDraft = null
          state.ns = e.target.value; state.gid = ''; state.sendTo = ''; state.sendName = ''; state.wantPeer = null; state.msg = ''
          state.memberQ = ''; state.muteSecsBy = {}; state.bindGid = ''; state.bindName = ''
          switchChatDraft(prevKeyNs, curChatPeerKey())
          invalidateChat(); syncFooterInputs()
          // ★ 2026-12-14 复审修（兔子 Major #1）：切账号必须清掉**命中归属**和 sp 状态 ——
          //   否则拿 B 的 appId 拼 A 的 peerId，保存会写进 B 的文件。
          state.detectedHit = null; state.detectedHitNs = ''; state.detectedHitSid = ''; state.sessionPrompt = null; state.spDraft = null; state.sessionSlim = null; state.tlDraft = null
          // ★★ 4.4（第二版修正）：**切账号必须清空群管理状态** ——
          //   原来只清 gid/sendTo，而 qunLogged / qunGc / qunMembers 全留着 ⇒
          //   面板在 B 账号名下继续显示 A 的"已登录"、A 的群、A 的成员表；
          //   更危险的是踢人请求会提交 **B 的 ns + A 的群号**（B 已登录时以 B 的身份踢人）。
          clearQunState()
          refreshAll(); paintHead()
        }
      }
      function applyTargetFilter(panel, state) {
        var q = String(state.targetQ || '').trim().toLowerCase()
        var scope = state.sendScope
        var sel = scope === 'c2c' ? panel.querySelector('#dk-c2c') : panel.querySelector('#dk-gid')
        if (!sel) return
        var selVal = scope === 'c2c' ? state.sendTo : state.gid
        var opts = sel.querySelectorAll('option')
        var shown = 0, total = 0
        for (var i = 0; i < opts.length; i++) {
          var o = opts[i]
          total++
          var keep = !q || o.textContent.toLowerCase().indexOf(q) >= 0 || o.value === selVal
          o.hidden = !keep
          if (keep) shown++
        }
        var cnt = panel.querySelector('#dk-target-count')
        if (cnt) cnt.textContent = q ? ('匹配 ' + shown + '/' + total) : ''
      }
      // 📤 群发 次级标签栏(2026-09-10 主人要求: 互动事件/卡片并入主级「群发」)
      // 四个子页共享此栏: ✉️发送消息(send) / 📢广播(broadcast) / 🎮互动事件(bp) / 📝卡片(card)
      function sendSubTabs() {
        return '<div class="dk-row" style="gap:4px;margin:4px 0 6px;flex-wrap:wrap;border-bottom:1px dashed #e2d9ff;padding-bottom:6px">'
          + [['send', '🎯 选目标'], ['broadcast', '📢 广播'], ['bp', '🎮 互动事件'], ['card', '📝 卡片']]
            .map(function (s) {
              return '<button class="dk-btn' + (state.tab === s[0] ? ' on' : '') + '" data-subtab="' + s[0] + '">' + s[1] + '</button>'
            }).join('')
          + '</div>'
      }
      // ⚙ 单会话设置 · 次级标签栏(2026-09-13 主人要求: 智能回复独立成子标签, 另留一个空标签当样板)
      function sessionSubTabs() {
        var ac0 = curDockAcct()
        var isOff0 = !!(ac0 && ac0.transport === 'official-im')
        if (isOff0 && state.stTab === 'pm') state.stTab = 'lm'
        var st = state.stTab || 'lm'
        return '<div class="dk-row" style="gap:4px;margin:4px 0 6px;flex-wrap:wrap;border-bottom:1px dashed #e2d9ff;padding-bottom:6px">'
          + [['lm', '🧠 智能回复'], ['cl', '🚫 无上下文'], ['sp', '📝 群守则'], ['tl', '🧩 工具精简'], ['pm', '🎛 指令面板'], ['blank', '📄 空白样板(备用)']]
            .filter(function (s) { return !(isOff0 && s[0] === 'pm') })
            .map(function (s) {
              return '<button class="dk-btn' + (st === s[0] ? ' on' : '') + '" data-sttab="' + s[0] + '">' + s[1] + '</button>'
            }).join('')
          + '</div>'
      }
      function broadcastTasksHtml() {
        if (!(state.bcTasks && state.bcTasks.length)) return ''
        var out = '<div class="dk-row"><b style="font-size:var(--qqs-fs-sm,12px)">📋 群发任务</b>'
          + '<button class="dk-btn" id="dk-bc-refresh" style="margin-left:auto">🔄 刷新进度</button></div>'
        state.bcTasks.forEach(function (tk) {
          var stc = { draft: '#888', queued: '#1971c2', sending: '#f08c00', partial_failed: '#e03131', done: '#2f9e44', cancelled: '#868e96' }[tk.state] || '#888'
          var okN = tk.targets.filter(function (t2) { return tk.results[t2.peerId] && tk.results[t2.peerId].ok }).length
          // 2 分钟撤回窗口(以服务端为准): 从任务完成时刻起算的剩余秒数
          var left = ''
          if ((tk.state === 'done' || tk.state === 'partial_failed') && tk.done_at) {
            var sec = Math.floor((tk.done_at + 120000 - Date.now()) / 1000)
            left = sec > 0 ? ('可撤 ' + sec + 's') : '已过撤回窗口'
          }
          out += '<div class="dk-item" style="border:1px solid #eee;border-radius:6px;margin:2px 0;padding:4px 6px;display:block">'
            + '<div style="display:flex;align-items:center;gap:6px">'
            + '<span style="font-size:var(--qqs-fs-xs,11px);font-weight:700;color:' + stc + '">' + ({ draft: '草稿', queued: '排队中', sending: '发送中', partial_failed: '部分失败', done: '已完成', cancelled: '已中止' }[tk.state] || tk.state) + '</span>'
            + '<span style="flex:1;font-size:var(--qqs-fs-xs,11px);color:#555;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"> ' + esc(String(tk.payload.content || '').slice(0, 30)) + '</span>'
            + '<span style="font-size:var(--qqs-fs-xs,11px);color:#666">' + okN + '/' + tk.targets.length + (left ? ' · ' + left : '') + '</span>'
            + (tk.state === 'queued' || tk.state === 'sending' ? '<button class="dk-btn no" data-bccancel="' + esc(tk.task_id) + '" style="margin-left:6px">⏹ 中止</button>' : '')
            + '</div>'
          // 逐目标明细 + 该目标的「↩ 撤回」(2026-09-12): 谁发出去了、谁失败了、谁能撤, 一眼看清
          tk.targets.forEach(function (t2) {
            var r2 = tk.results && tk.results[t2.peerId]
            var mark = !r2 ? '⏳ 待发' : (r2.ok ? '✅ 已发' : ('❌ ' + esc(String(r2.err || '失败'))))
            out += '<div style="display:flex;align-items:center;gap:6px;font-size:var(--qqs-fs-xs,11px);color:#555;padding-left:6px">'
              + '<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + (t2.scope === 'group' ? '👥' : '👤') + ' ' + esc(t2.name || String(t2.peerId).slice(0, 12)) + ' <span style="color:#aaa">…' + esc(String(t2.peerId).slice(-4)) + '</span> ' + mark + '</span>'
              + (r2 && r2.ok ? '<button class="dk-btn no" data-bcrecall1="' + esc(tk.task_id) + '|' + esc(t2.peerId) + '" style="font-size:var(--qqs-fs-xs,11px)">↩ 撤回</button>' : '')
              + '</div>'
          })
          out += '</div>'
        })
        return out
      }
      // 🚀 M3 群发面板(确认草稿 + 任务列表); 「📇群组管理」与「📤群发·广播」共用(2026-09-10 抽函数)
      function broadcastPanel() {
        if (!state.bcDraft && !(state.bcTasks && state.bcTasks.length)) return ''
        var out = '<div style="border:1px solid #d3f0d3;border-radius:8px;padding:6px 8px;margin:6px 0;background:#f6fdf6">'
        if (state.bcDraft) {
          var bc = state.bcDraft
          out += '<div class="dk-row"><b style="font-size:var(--qqs-fs-md,13px)">🚀 群发确认(M3)</b>'
            + '<span class="dk-msg" style="flex:1;text-align:right;color:#666;font-size:var(--qqs-fs-xs,11px)">' + bc.targets.length + ' 个目标</span></div>'
          out += '<textarea class="qqs-txt" id="dk-bc-text" style="width:100%;box-sizing:border-box;min-height:64px;font-size:var(--qqs-fs-sm,12px);margin:2px 0" placeholder="要群发的内容…">' + esc(bc.text) + '</textarea>'
          out += '<div class="dk-item" style="border:1px solid #eef7ee;border-radius:6px;margin:1px 0;padding:3px 6px;max-height:14vh;overflow:auto">'
          bc.targets.forEach(function (t2) {
            out += '<div style="font-size:var(--qqs-fs-xs,11px);color:#555;line-height:1.5">' + (t2.scope === 'group' ? '👥' : '👤') + ' ' + esc(t2.name || String(t2.peerId).slice(0, 12)) + ' <span style="color:#aaa">…' + esc(String(t2.peerId).slice(-6)) + '</span></div>'
          })
          out += '</div>'
          out += '<div class="dk-row" style="gap:8px">'
            + '<button class="dk-btn no" id="dk-bc-cancel">✕ 取消</button>'
            + '<button class="dk-btn ok" id="dk-bc-confirm">✅ 确认群发(发 ' + bc.targets.length + ' 个目标)</button>'
            + '<span class="dk-msg" style="flex:1;text-align:right;font-size:var(--qqs-fs-xs,11px);color:#c23131">⚠️ 高影响操作: 发送后 2 分钟内可逐目标撤回</span></div>'
        }
        // 反馈行(2026-09-12 修): bcHint() 一直在找 `#dk-bc-hint`, 但本面板从未渲染过这个元素
        // → 点「确认群发」后界面**零反馈**(消息其实已经发出去了, 主人以为没反应/是 bug)。
        out += '<div class="dk-row"><span class="dk-msg" id="dk-bc-hint" style="color:#2f9e44;font-size:var(--qqs-fs-sm,12px);margin:2px 0"></span></div>'
        out += '<div id="dk-bc-tasks">' + broadcastTasksHtml() + '</div>'
        out += '</div>'
        return out
      }
      function paintBody() {
        if (!panel || !open) return
        if (_paintQueued) return
        _paintQueued = true
        Promise.resolve().then(function () {
          if (!_paintQueued) return
          _paintQueued = false
          paintBodyNow()
        })
      }
      function paintBodyNow() {
        _paintQueued = false
        if (!panel || !open) return
        _paintCount += 1
        if (state.tab !== 'session') {
          qqsTicker.remove('dock:scores')
          if (state.lmReloadTimer) { clearTimeout(state.lmReloadTimer); state.lmReloadTimer = null }
        }
        if (state.tab !== 'mute' || state.hammerSub !== 'kick') {
          qqsTicker.remove('dock:qun-poll')
          _qunPollNs = ''
        } else if (state.qunQr && !state.qunLogged && state.qunQrNs === (state.ns || '')) {
          // 切回「群成员信息」或重开 Dock 时，若当前账号二维码仍在等待扫描，恢复轮询
          startQunPoll()
        }
        // 让模块级的 ensureDockExtTabs 能触发重绘（它拿不到这个闭包）
        try { window.__qqsPaintBody = paintBody } catch (e) { /* ignore */ }
        // ★ 2026-10-27 修（主人问：上方明明已命中当前会话，为什么扩展还拿不到）：
        //   `state` 是**每次渲染新建的对象** —— 只在初始化时赋一次 window.__qqsDockState 指针，
        //   后续 render 换了新 state，window 上那个还指着旧对象（detectedHit 永远是 null）。
        //   每次都刷新指针，扩展卡片才能读到当前的 detectedHit / ns / gid。
        try { window.__qqsDockState = state } catch (e) { /* ignore */ }
        // ★ 2026-10-27：每次重绘都确保滚轮/拖拽监听已装（幂等）。
        //   不能只靠"挂扩展卡片时"装 —— 那样不开扩展页签就永远是死的。
        try { extUiEnsureCss() } catch (e) { /* ignore */ }
        var b = panel.querySelector('.dk-b')
        if (!b) return
        var groupOpts = state.groups.map(function (g) {
          var tail = g.gid.length > 8 ? '…' + g.gid.slice(-6) : g.gid
          var label = g.name ? (g.name + ' (' + tail + ')') : ('群 ' + tail)
          return '<option value="' + esc(g.gid) + '"' + (g.gid === state.gid ? ' selected' : '') + '>' + esc(label) + (g.from ? ' [' + g.from + ']' : '') + '</option>'
        }).join('')
        var groupSelHtml = '<select class="qqs-sel" id="dk-gid" style="min-width:220px">' + (groupOpts || '<option value="">暂无群(可于下方登记)</option>') + '</select>'
        var c2cOpts = state.c2cs.map(function (c) {
          var tail = c.id.length > 8 ? '…' + c.id.slice(-6) : c.id
          var label = c.name ? (c.name + ' (' + tail + ')') : ('私聊 ' + tail)
          return '<option value="' + esc(c.id) + '"' + (c.id === state.sendTo ? ' selected' : '') + '>' + esc(label) + '</option>'
        }).join('')
        ensureDockExtTabs()
        // ★ 2026-11-26（issue #94 / 审核 P0-2）：
        //   内置标签按 visibility.dock 过滤；**自定义扩展标签一个字都不动** ——
        //   那是用户自己装的，不该被内置开关连坐。
        //   判定与 src/channel-tools.ts 的 toolVisible **逐行同源**：overrides → classes → true。
        var visOf = function (bucket, cls, key) {
          var v = (window.__qqsVisibility || {})[bucket] || {}
          var ov = v.overrides || {}
          if (typeof ov[key] === 'boolean') return ov[key]
          // ⚠️ 2026-12-05（外部审查二轮）：本函数**只服务 dock 标签**（`dockOn()` 调用时 bucket 恒为 'dock'）。
          //   `text_break → text_wait` 的旧开关回落不在这里，在 `VisibilityPage.isOn()` ——
          //   上一轮加在这里是**死分支**（bucket === 'tools' 永远不成立），已移除。
          var cs = v.classes || {}
          if (typeof cs[cls] === 'boolean') return cs[cls]
          return true
        }
        var _dockAc = curDockAcct()
        var _isOffDock = !!(_dockAc && _dockAc.transport === 'official-im')
        var dockOn = function (key, cap) {
          if (_isOffDock && cap === 'group') return false
          return visOf('dock', cap, key)
        }
        // ★ 复审 D：当前 tab 被隐藏时要回落，否则顶上没有激活标签、下面却还在渲染那个面板
        // ★ 审核 D 补完：子 tab（broadcast/bp/card 是 send 的子页）也要映射，否则停在子页时
        //   第一个 if 直接短路、不回落 → 顶部没有发送按钮、下面还在渲染广播面板。
        var TAB_CAP = {
          roster: 'group', join: 'group', mute: 'group',
          send: 'cross', broadcast: 'cross', bp: 'cross', card: 'cross',
          chat: 'base', out: 'base', session: 'base',
        }
        var MAIN_TABS = ['chat', 'roster', 'join', 'mute', 'out', 'send', 'session']
        // ★ 审核 P1-1：`state.tab === ''` 之后**不会自己恢复** —— 因为 `TAB_CAP['']` 是 undefined，
        //   `undefined && ...` 直接短路，第一个 if 永不进入。于是用户把标签全关掉、再打开几个、
        //   切回 dock 时仍停在"没有可见标签"的提示上（看起来像设置没保存）。
        //   所以要把「当前 tab 为空」也当作需要重新挑一个的情形。
        if (!state.tab || (TAB_CAP[state.tab] && !dockOn(state.tab, TAB_CAP[state.tab]))) {
          state.tab = MAIN_TABS.filter(function (k) { return dockOn(k, TAB_CAP[k]) })[0] || ''
        }
        var tabs = '<div class="dk-tab">'
          + (dockOn('roster', 'group') ? '<button data-t="roster" class="' + (state.tab === 'roster' ? 'on' : '') + '">📇 群组管理</button>' : '')
          + (dockOn('chat', 'base') ? '<button data-t="chat" class="' + (state.tab === 'chat' ? 'on' : '') + '">💬 聊天</button>' : '')
          + (dockOn('join', 'group') ? '<button data-t="join" class="' + (state.tab === 'join' ? 'on' : '') + '">📥 入群审批<span class="dk-join-badge" style="display:none;background:#ff4d4f;color:#fff;border-radius:8px;font-size:var(--qqs-fs-xs,11px);padding:0 5px;margin-left:4px">0</span></button>' : '')
          + (dockOn('mute', 'group') ? '<button data-t="mute" class="' + (state.tab === 'mute' ? 'on' : '') + '">🔨 锤子</button>' : '')
          + (dockOn('out', 'base') ? '<button data-t="out" class="' + (state.tab === 'out' ? 'on' : '') + '">⚙️ 出站</button>' : '')
          + (dockOn('send', 'cross') ? '<button data-t="send" class="' + (['send','broadcast','bp','card'].indexOf(state.tab) >= 0 ? 'on' : '') + '">📤 群发</button>' : '')
          + (dockOn('session', 'base') ? '<button data-t="session" class="' + (state.tab === 'session' ? 'on' : '') + '">⚙ 单会话设置</button>' : '')
          // ★ 2026-10-26 扩展页签（slot=dock）：只收数据根下的 ui/<id>/，每个实例各一份
          + (window.__qqsDockTabs || []).map(function (x) {
              return '<button data-t="ext:' + esc(x.extId) + '" class="' + (state.tab === 'ext:' + x.extId ? 'on' : '') + '">' + esc(x.title || x.extId) + '</button>'
            }).join('')
          + '</div>'
        var body = ''
        // ★ 审核 D 补完：一个标签都不剩时，别再往下渲染某个面板（顶部空条 + 下面有内容 = 看起来像坏了）
        if (!state.tab) {
          b.innerHTML = tabs
            + '<div class="dk-empty">悬浮球里没有可见标签了。<br>去「设置 → 工具与界面 → 悬浮球标签」打开几个（自定义扩展的标签不受影响）。</div>'
          _activePane = b
          return
        }
        var status = state.msg ? '<div class="dk-msg" style="color:#2f9e44;margin:4px 0">' + esc(state.msg) + '</div>' : ''
        if (!state.ns || state.accts.length === 0) {
          body += '<div class="dk-empty">还没有配置机器人账号 → 到「账号与预设」页添加后再回来</div>'
        } else if (state.tab === 'send') {
          // 🎯 选目标(2026-09-10 主人要求): 把原「发送消息」改成勾选式的目标选择器,
          // 分组(群/私聊)+搜索, 与「📇 群组管理」共用同一份勾选(state.rosterSel) → 供 📢 广播 群发。
          body += sendSubTabs()
          body += '<div class="dk-row" style="font-weight:700;font-size:var(--qqs-fs-md,13px);margin:4px 0 2px">🎯 选目标(勾选后到「📢 广播」群发)</div>'
          body += '<div class="dk-row"><span class="dk-msg" style="flex:1;line-height:1.5">勾选要群发的 <b>👥群 / 👤私聊</b> 对象(与「📇 群组管理」共用同一份勾选)。可用 <b>🗂 分组</b> 把常用目标归组(仿 QQ 分组), 选好切到 <b>📢 广播</b> 发送。</span></div>'
          // 🗂 分组栏(仿 QQ 下拉分组 + 编辑, 2026-09-10 主人要求)
          var tg = (state.tgGroups || []).filter(function (g2) { return g2 && g2.id })
          body += '<div class="dk-row" style="gap:6px;margin:2px 0;flex-wrap:wrap">'
            + '<span style="font-size:var(--qqs-fs-sm,12px);color:#666;flex:none">🗂 分组:</span>'
            + '<select class="qqs-sel" id="dk-tg-sel" style="min-width:140px">'
            + '<option value="">全部目标</option>'
            + tg.map(function (g2) { return '<option value="' + esc(g2.id) + '"' + (state.tgCur === g2.id ? ' selected' : '') + '>' + esc(g2.name || g2.id) + '（' + ((g2.members || []).length) + '）</option>' }).join('')
            + '</select>'
            + '<button class="dk-btn" id="dk-tg-new">➕ 新建分组</button>'
            + '<button class="dk-btn" id="dk-tg-rename"' + (state.tgCur ? '' : ' disabled') + '>✏️ 改名</button>'
            + '<button class="dk-btn no" id="dk-tg-del"' + (state.tgCur ? '' : ' disabled') + '>🗑 删除</button>'
            + '</div>'
          body += '<div class="dk-row" style="gap:6px;margin:0 0 4px;flex-wrap:wrap">'
            + '<button class="dk-btn ok" id="dk-tg-add"' + (state.tgCur ? '' : ' disabled') + ' title="把上面勾选的目标加入当前分组">➕ 勾选的加入本组</button>'
            + '<button class="dk-btn" id="dk-tg-remove"' + (state.tgCur ? '' : ' disabled') + ' title="把勾选的从当前分组移出">➖ 从本组移出</button>'
            + '<button class="dk-btn" id="dk-tg-pickall"' + (state.tgCur ? '' : ' disabled') + ' title="勾选当前分组的全部成员">☑ 选中本组</button>'
            + '<span class="dk-msg" style="font-size:var(--qqs-fs-xs,11px);color:#888">分组已存到 host(与 AI 共用): 直接说"发给【分组名】"即可群发</span>'
            + '</div>'
          body += '<div class="dk-row">范围: '
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-sm,12px)"><input type="radio" name="dk-rscope" value="all"' + (state.rosterScope === 'all' ? ' checked' : '') + '> 全部</label>'
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-sm,12px)"><input type="radio" name="dk-rscope" value="c2c"' + (state.rosterScope === 'c2c' ? ' checked' : '') + '> 👤 私聊过的人</label>'
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-sm,12px)"><input type="radio" name="dk-rscope" value="group"' + (state.rosterScope === 'group' ? ' checked' : '') + '> 👥 群</label>'
            + '<span style="flex:1"></span>'
            + '<button class="dk-btn" id="dk-roster-refresh" title="重新拉取群注册表+聊天台账">🔄 刷新</button></div>'
          body += '<div class="dk-row" style="margin:2px 0 4px">'
            + '<input class="qqs-txt" id="dk-roster-q" placeholder="🔍 搜群名/昵称/ID…" value="' + esc(state.rosterQ || '') + '" style="flex:1;box-sizing:border-box;font-size:var(--qqs-fs-sm,12px);padding:4px 8px">'
            + '<span class="dk-msg" id="dk-roster-stat" style="white-space:nowrap"></span></div>'
          body += '<div class="dk-row" style="margin:0 0 4px">'
            + '<button class="dk-btn" id="dk-roster-all">全选(当前范围)</button>'
            + '<button class="dk-btn" id="dk-roster-clear">清空</button>'
            + '<span class="dk-msg" style="flex:1;text-align:right;color:#2f9e44">已选 ' + rosterSelN() + ' 个</span>'
            + '<button class="dk-btn ok" id="dk-pick-goto">📢 去广播 →</button></div>'
          body += '<div class="dk-list" id="dk-roster-list"></div>'
        } else if (state.tab === 'chat') {
          if (QQS_V2) {
            body += '<aside class="dk-chat-side">'
              + '<input class="qqs-txt" id="dk-chat-side-q" placeholder="🔍 搜群/私聊…" value="' + esc(state.chatSideQ || '') + '" style="width:100%;box-sizing:border-box;font-size:var(--qqs-fs-sm,12px);padding:4px 8px">'
              + '<div class="dk-chat-side-list" id="dk-chat-side-list"></div>'
              + '</aside>'
          }
          body += '<div class="dk-chat-main">'
          body += '<div class="dk-chat-top-picker">'
          body += '<div class="dk-row">目标类型: '
            + '<label style="display:inline-flex;align-items:center;gap:4px"><input type="radio" name="dk-scope" value="group"' + (state.sendScope !== 'c2c' ? ' checked' : '') + '> 群聊</label> '
            + '<label style="display:inline-flex;align-items:center;gap:4px"><input type="radio" name="dk-scope" value="c2c"' + (state.sendScope === 'c2c' ? ' checked' : '') + '> 私聊</label></div>'
          body += '<div class="dk-row" style="margin:2px 0 4px">'
            + '<input class="qqs-txt" id="dk-target-search" placeholder="' + (state.sendScope === 'c2c' ? '🔍 搜私聊对象(昵称/ID)…' : '🔍 搜群(备注/昵称/ID)…') + '" value="' + esc(state.targetQ || '') + '" style="width:100%;box-sizing:border-box;font-size:var(--qqs-fs-sm,12px);padding:4px 8px">'
            + '<span class="dk-msg" id="dk-target-count"></span></div>'
          var chatTargetSel = state.sendScope === 'c2c'
            ? '<select class="qqs-sel" id="dk-c2c" style="min-width:220px">' + (c2cOpts || '<option value="">暂无私聊对象</option>') + '</select>'
            : groupSelHtml
          body += '<div class="dk-row" id="dk-target-row">' + chatTargetSel + '</div>'
          body += '</div>'
          body += '<div class="dk-chat-wrap">'
            + '<div class="dk-chat-head">'
            + '<button class="dk-btn ok" id="dk-chat-refresh">🔄 刷新</button>'
            + '<span class="dk-msg" id="dk-chat-status" style="flex:1">QQ 会话记录(注入/系统文本已滤)</span>'
            + '</div>'
            + '<div class="dk-chat-box" id="dk-chat-box"></div>'
            + '<button class="dk-jump-latest" id="dk-jump-latest" title="跳到最新消息">↓ 最新</button>'
            + '</div>'
          // QQ 风格输入栏: 文本发送; bbcode [MEDIA:图片|路径/链接] 支持本地图与网络图
          body += '<div class="dk-composer">'
            + '<div class="dk-at-pop" id="dk-at-pop"></div>'
            + '<textarea id="dk-chat-input" rows="2" placeholder="输入文字发送(群聊敲 @ 可搜成员); 📷插图/📎文件 把本地路径或网络链接变成 [MEDIA:图片|来源]">' + esc(state.chatText) + '</textarea>'
            + '<div class="dk-cbar">'
            + '<button class="dk-btn" id="dk-chat-ins" title="发送后写一条「用户代你发送」模拟消息进 bot 上下文(web 流可见)">🧠 ' + (state.chatIns ? '记入上下文' : '不记上下文') + '</button>'
            + '<span class="dk-msg" id="dk-chat-cnt" style="color:#b3b7bd">0/2000</span>'
            + '<span style="flex:1"></span>'
            + '<input type="file" id="dk-chat-file" multiple hidden>'
            + '<button class="dk-btn" id="dk-chat-add-file" title="选择本机文件(小文件自动上传, 大文件请直接输入本机路径)">📎 文件</button>'
            + '<button class="dk-btn" id="dk-chat-add-img" title="插入图片: 弹窗输入本机路径或网络图片地址 → 自动变成 [MEDIA:图片|来源]">📷 插图</button>'
            + '<button class="dk-send" id="dk-chat-send">发送</button>'
            + '</div>'
            + '</div>'
          body += '</div>'
        } else if (state.tab === 'join') {
          body += '<div class="dk-row">目标群: ' + groupSelHtml
            + '<button class="dk-btn" id="dk-refresh-join">🔄 刷新</button>'
            + '<span class="dk-msg">机器人需为群管理员; 通过/拒绝直接生效</span></div>'
          body += '<div class="dk-list" id="dk-join-list"></div>'
        } else if (state.tab === 'mute') {
          // 🔨 锤子（2026-10-02 主人定）：原「禁言」升级成一个锤子，下面分两个子标签
          var hsub = state.hammerSub || 'mute'
          body += '<div class="dk-row" style="gap:6px;margin:2px 0">'
            + '<button class="dk-btn' + (hsub === 'mute' ? ' ok' : '') + '" data-hsub="mute">🔇 禁言</button>'
            + '<button class="dk-btn' + (hsub === 'kick' ? ' ok' : '') + '" data-hsub="kick" title="走 QQ 群官网(扫码登录)：能看到 QQ 号/昵称/头衔，按 QQ 号踢">📋 群成员信息</button>'
            + '<button class="dk-btn' + (hsub === 'apikick' ? ' ok' : '') + '" data-hsub="apikick" title="走官方 API(机器人凭据，不用扫码)：只认 openid">🥾 官方踢人</button>'
            + '<button class="dk-btn' + (hsub === 'auto' ? ' ok' : '') + '" data-hsub="auto">♻️ 自动撤回</button>'
            + '</div>'
          if (hsub === 'mute') {
            body += '<div class="dk-row">目标群: ' + groupSelHtml
              + '<button class="dk-btn" id="dk-refresh-mute">🔄 刷新</button></div>'
            body += '<div class="dk-msg">全员禁言: 官方接口未开放 · 只能操作普通成员(群主/管理员不可禁)</div>'
            body += '<div style="font-weight:700;font-size:var(--qqs-fs-md,13px);margin:8px 0 4px">① 禁言成员(机器人见过的)</div>'
            body += '<div class="dk-row" style="margin:2px 0 4px">'
              + '<input class="qqs-txt" id="dk-member-q" placeholder="🔍 搜群成员(昵称/ID)…" value="' + esc(state.memberQ || '') + '" style="flex:1;box-sizing:border-box;font-size:var(--qqs-fs-sm,12px);padding:4px 8px">'
              + '<span class="dk-msg" id="dk-member-stat" style="white-space:nowrap"></span></div>'
            body += '<div class="dk-list" id="dk-member-list"></div>'
            body += '<div style="font-weight:700;font-size:var(--qqs-fs-md,13px);margin:8px 0 4px">② 正在禁言中</div>'
            body += '<div class="dk-list" id="dk-mute-list"></div>'
          } else if (hsub === 'kick') {
            body += hammerKickHtml()
          } else if (hsub === 'apikick') {
            body += hammerApiKickHtml()
          } else {
            body += hammerAutoRecallHtml()
          }
        } else if (state.tab === 'roster') {
          body += '<div class="dk-row" style="font-weight:700;font-size:var(--qqs-fs-md,13px);margin:2px 0">📇 会话台账:机器人聊过的对象</div>'
          body += '<div class="dk-row"><span class="dk-msg" style="flex:1;line-height:1.5">👤 = 私聊过的人(有 c2c 会话,可直接发消息) · 👥 = 群(群成员≠私聊对象: 群里见过≠能私聊,只能群内@)</span></div>'
          body += '<div style="border:1px solid #e2d9ff;border-radius:8px;padding:6px 8px;margin:2px 0 6px;background:#faf8ff">'
            + '<div class="dk-row" style="margin:0"><b style="font-size:var(--qqs-fs-md,13px)">🎯 群组管理器(M2)</b>'
            + '<span class="dk-msg" style="flex:1" id="dk-hub-status">' + hubStatusText() + '</span>'
            + '<button class="dk-btn ok" id="dk-hub-set"' + (state.hubBusy ? ' disabled' : '') + ' title="把当前 web 会话设为群组管理器: 各群群事件(入群申请/新成员加入/被拉群)将汇总注入此会话">📌 设为本会话</button>'
            + '<button class="dk-btn" id="dk-hub-clear"' + (state.hubSid ? '' : ' disabled') + '>取消</button></div>'
            + '<div class="dk-msg" id="dk-hub-hint" style="color:#2f9e44"></div></div>'
          // ⚙ 群组设置(热更新): 群管理开关 + 入群申请轮询 —— 集中在此, 保存即 live 生效
          body += '<div style="border:1px solid #e2d9ff;border-radius:8px;padding:6px 8px;margin:2px 0 6px;background:#faf8ff">'
            + '<div class="dk-row" style="margin:0"><b style="font-size:var(--qqs-fs-md,13px)">⚙ 群组设置(热更新)</b>'
            + '<span class="dk-msg" style="flex:1" id="dk-ga-hint"></span></div>'
            + '<div class="dk-row" style="gap:8px;flex-wrap:wrap">'
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-sm,12px)"><input type="checkbox" id="dk-ga-enabled"' + (state.gaEnabled ? ' checked' : '') + '> 群管理</label>'
  + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-sm,12px)" title="实时接收入群申请事件(GROUP_JOIN_REQUEST)；需先在 QQ 开放平台开通该事件，否则机器人会连不上；打开后需重启生效"><input type="checkbox" id="dk-ga-watch"' + (state.gaWatch ? ' checked' : '') + '>实时入群事件(需平台开通·重启生效)</label>'
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-sm,12px)"><input type="checkbox" id="dk-ga-poll"' + (state.gaPoll ? ' checked' : '') + '> 轮询审批</label>'
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-sm,12px)"><input type="checkbox" id="dk-ga-pollwake"' + (state.gaPollWake ? ' checked' : '') + '> 唤醒AI</label>'
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-sm,12px)"><input type="checkbox" id="dk-ga-hubnotify"' + (state.gaHubNotify ? ' checked' : '') + '> 注入群管会话</label>'
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-sm,12px)" title="取消勾选=只注入群组管理器会话, 普通群会话不再收到审批提醒"><input type="checkbox" id="dk-ga-notifygroup"' + (state.gaNotifyGroup ? ' checked' : '') + '> 通知普通群</label>'
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-sm,12px)" title="唤醒申请所在群会话的AI处理审批(与「唤醒AI」分开设置, 2026-09-11 主人要求)"><input type="checkbox" id="dk-ga-wakegroup"' + (state.gaWakeGroup ? ' checked' : '') + '> 唤醒普通群AI</label>'
            + '</div>'
            + '<div class="dk-row" style="gap:8px;flex-wrap:wrap">'
            + '<span style="font-size:var(--qqs-fs-sm,12px);color:#666;display:inline-flex;align-items:center;gap:4px">间隔 <input type="number" id="dk-ga-interval" min="1" value="' + (state.gaInterval || 5) + '" style="width:52px;font-size:var(--qqs-fs-sm,12px);padding:2px 4px"> 分钟</span>'
            + '<span style="font-size:var(--qqs-fs-sm,12px);color:#666;display:inline-flex;align-items:center;gap:4px">攒够<input type="number" id="dk-ga-mincount" min="1" value="' + (state.gaMinCount || 1) + '" style="width:44px;font-size:var(--qqs-fs-sm,12px);padding:2px 4px">个才提醒</span>'
            + '<button class="dk-btn ok" id="dk-ga-save" style="margin-left:auto">💾 保存设置</button>'
            + '</div>'
            + '<div class="dk-msg" style="line-height:1.5;color:#888">轮询=定时拉各群审批列表, 有新增就唤醒AI提醒你(默认1个也报, 不攒死); 大量申请靠轮询周期自然攒批。保存即热更新, 不用重启。</div>'
            + '</div>'
          body += '<div class="dk-row">范围: '
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-sm,12px)"><input type="radio" name="dk-rscope" value="all"' + (state.rosterScope === 'all' ? ' checked' : '') + '> 全部</label>'
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-sm,12px)"><input type="radio" name="dk-rscope" value="c2c"' + (state.rosterScope === 'c2c' ? ' checked' : '') + '> 👤 私聊过的人</label>'
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-sm,12px)"><input type="radio" name="dk-rscope" value="group"' + (state.rosterScope === 'group' ? ' checked' : '') + '> 👥 群</label>'
            + '<span style="flex:1"></span>'
            + '<button class="dk-btn" id="dk-roster-refresh" title="重新拉取群注册表+聊天台账">🔄 刷新</button></div>'
          body += '<div class="dk-row" style="margin:2px 0 4px">'
            + '<input class="qqs-txt" id="dk-roster-q" placeholder="🔍 搜昵称/群名/ID…" value="' + esc(state.rosterQ || '') + '" style="flex:1;box-sizing:border-box;font-size:var(--qqs-fs-sm,12px);padding:4px 8px">'
            + '<span class="dk-msg" id="dk-roster-stat" style="white-space:nowrap"></span></div>'
          body += '<div class="dk-row" style="margin:0 0 4px">'
            + '<button class="dk-btn" id="dk-roster-all">全选(当前范围)</button>'
            + '<button class="dk-btn" id="dk-roster-clear">清空</button>'
            + '<span class="dk-msg" style="flex:1;text-align:right;color:#2f9e44">已选 ' + rosterSelN() + ' 个</span>'
            + '<button class="dk-btn ok" id="dk-roster-send">🚀 群发勾选项</button>'
            + '<button class="dk-btn no" id="dk-roster-recall" title="撤回这些目标最近一条广播消息(2 分钟内有效); 不用去任务列表翻 task_id">↩ 撤回勾选项最近消息</button></div>'
          body += '<div class="dk-row"><span class="dk-msg" id="dk-roster-hint" style="color:#2f9e44;font-size:var(--qqs-fs-sm,12px)"></span></div>'
          body += '<div class="dk-list" id="dk-roster-list"></div>'
          // ── M3 群发面板(与「📤 群发 · 广播」子页共用, 2026-09-10 抽成 broadcastPanel) ──
          body += broadcastPanel()
        } else if (state.tab === 'broadcast') {
          // 📢 广播子页(2026-09-10 主人要求: 群发并入「📤 群发」主标签; 目标复用 📇群组管理 的勾选)
          body += sendSubTabs()
          body += '<div class="dk-row" style="font-weight:700;font-size:var(--qqs-fs-md,13px);margin:4px 0 2px">📢 群发广播</div>'
          var btg = rosterSelectedTargets()
          body += '<div class="dk-row"><span class="dk-msg" style="flex:1;line-height:1.5">目标来自「📇 群组管理」里勾选的对象(当前已选 <b>' + btg.length + '</b> 个)。群发<b>一律二次确认</b>, 发送后 2 分钟内可逐目标撤回; 任务后台串行推进(天然限频)。</span></div>'
          body += '<div class="dk-row" style="gap:6px;flex-wrap:wrap">'
            + '<button class="dk-btn" id="dk-bc-goto">📇 去勾选目标</button>'
            + '<button class="dk-btn ok" id="dk-roster-send"' + (btg.length ? '' : ' disabled') + ' title="把勾选的目标纳入群发">🚀 群发勾选项</button>'
            + '<button class="dk-btn no" id="dk-roster-recall" title="撤回这些目标最近一条广播消息(2 分钟内有效)">↩ 撤回勾选项最近消息</button>'
            + '</div>'
          body += '<div class="dk-row"><span class="dk-msg" id="dk-roster-hint" style="color:#2f9e44;font-size:var(--qqs-fs-sm,12px)"></span></div>'
          if (btg.length) {
            body += '<div class="dk-item" style="border:1px solid #eef7ee;border-radius:6px;margin:4px 0;padding:3px 6px;max-height:16vh;overflow:auto">'
            btg.forEach(function (t2) {
              body += '<div style="font-size:var(--qqs-fs-xs,11px);color:#555;line-height:1.5">' + (t2.scope === 'group' ? '👥' : '👤') + ' ' + esc(t2.name || String(t2.peerId).slice(0, 12)) + ' <span style="color:#aaa">…' + esc(String(t2.peerId).slice(-6)) + '</span></div>'
            })
            body += '</div>'
          }
          body += broadcastPanel()
        } else if (state.tab === 'out') {
          var om = state.outMode || 'adaptive'
          if (om === 'nothink') body += '<div class="dk-msg" style="color:#c23131;margin:2px 0">⚠️ 当前为「完全不思考」(设置页开启): QQ 入站不唤醒 AI。发 /outmode adaptive 可唤醒。</div>'
          body += '<div class="dk-row" style="font-weight:700;font-size:var(--qqs-fs-md,13px);margin:4px 0 2px">⇄ 出站方式(保存即热更新,不用重启)</div>'
          body += '<div class="dk-row">'
            + ['adaptive','detail','passive','silent'].map(function (m2) { return '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-sm,12px);color:#333"><input type="radio" name="dk-outmode" value="' + m2 + '"' + (om === m2 ? ' checked' : '') + '> ' + (m2==='adaptive' ? '适配主动(推荐默认)' : (m2==='detail' ? '详细主动(连工具调用一起推)' : (m2==='passive' ? '被动(只回最后一句)' : '完全不出站(静默)'))) + '</label>' }).join('')
            + '</div>'
          body += '<div class="dk-msg" style="line-height:1.6">适配主动=和QQ有关的会话回复都发到QQ: 刚收到真人消息时前5条带引用回你(能看到回的是哪句), 第6条起自动转独立新消息, 连发不被QQ吞; 定时/后台等没有新真人消息的主动推送也走独立消息。'
          body += '详细主动=聊天行为与适配主动完全一样, 但额外把 AI 的工具调用(🔧 工具调用)与工具结果也推到 QQ —— 能在 QQ 上看她正在干什么; 消息会明显变多, 看完记得切回适配主动。'
          body += '被动=始终以「回复你那条」发出, 连发约4~5条后会被QQ吞掉。完全不出站=本机静默, 不向QQ发任何回复(AI 可用工具随时切回)。本开关对纯web(没绑QQ)的会话不生效。</div>'
          // ★ 2026-11-05（主人定）：**web 回合静默**（出站方式的附加勾选，只放这里）
          body += '<div class="dk-row" style="margin-top:8px;padding-top:6px;border-top:1px dashed #e3e6ea">'
            + '<label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:var(--qqs-fs-sm,12px);color:#333">'
            + '<input type="checkbox" id="dk-websilent"' + (state.webSilent ? ' checked' : '') + '> '
            + '<b>web 回合静默</b>（附加开关，不管上面选哪种）</label>'
            + '</div>'
          body += '<div class="dk-msg" style="line-height:1.6;color:#666">勾上后：只有「由 QQ 消息触发」的回合才把正文发到 QQ；你在 web／桌面界面里打的字，正文只留在 DSH，群里看不到。'
            + '例外：① 该回合中途 QQ 有人<b>插话</b> → 从插话那步起<b>全部放行</b>直到回合结束；② <b>图片／文件／视频／语音与工具调用不受影响</b>，照常发。</div>'
          body += '<div class="dk-msg" style="line-height:1.6;color:#999;font-size:var(--qqs-fs-xs,11px)">注：例外①只在会出站的模式下成立（适配主动／详细主动／被动）。'
            + '<b>完全不出站</b>与<b>完全不思考</b>这两档本身就不往 QQ 发东西，插话放行对它们没有意义。</div>'
          body += '<span class="dk-msg" id="dk-out-hint" style="color:#2f9e44;margin:4px 0"></span>'
        } else if (String(state.tab || '').indexOf('ext:') === 0) {
          // ★ 2026-10-26 扩展页签（slot=dock）：把卡片用 Shadow DOM 挂进面板，
          //   并带上当前实例/会话上下文（dock.* 那套数据能力就靠它）。
          body += '<div id="qqs-dock-ext-host" style="padding:2px 0"></div>'
        } else if (state.tab === 'session') {
          // ⚙ 单会话设置(2026-09-13 主人定): 放"每个会话单独生效"的设置。
          // 次级标签: 🧠 智能回复 / 📄 空白样板(留作以后加新设置的模板)。
          body += sessionSubTabs()
          var st = state.stTab || 'lm'
          if (st === 'cl') {
            // ── 🚫 无上下文模式(2026-09-27 主人定): 每个会话单独生效 ──
            //    开启后该会话每轮**丢掉历史对话**(系统规则照旧)，只带「@ 之前 N 条群消息」。
            var ctxHit = curHitLabel()
            body += '<div class="dk-msg" style="line-height:1.6">开启后, 本会话每轮<b>不继承历史对话</b>(系统规则照旧), 只带上「@ 之前 N 条群消息」—— 群聊省 token 的利器。</div>'
            body += '<div class="dk-msg" style="color:#888;font-size:var(--qqs-fs-sm,12px);margin:2px 0 6px">作用对象: <b>' + (ctxHit || '（当前会话不是 QQ 会话）') + '</b></div>'
            var _smartOn = !!(state.ctxless && (state.ctxless.smart === true || (state.ctxless.smartInherited && state.ctxless.globalSmart)))
            var _segOn = !!(state.ctxless && state.ctxless.segment === true)
            var _segKeep = (state.ctxless && typeof state.ctxless.segmentKeep === 'number') ? state.ctxless.segmentKeep : 3
            var _segScore = (state.ctxless && typeof state.ctxless.segmentScoreMin === 'number') ? state.ctxless.segmentScoreMin : 0
            var _winVal = (state.ctxless && typeof state.ctxless.window === 'number') ? state.ctxless.window : 5
            body += '<div class="dk-row" style="gap:8px;flex-wrap:wrap;align-items:center">'
              + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-md,13px)"><input type="checkbox" id="dk-ctxless-on"' + (state.ctxless && state.ctxless.enabled ? ' checked' : '') + '>无上下文模式</label>'
              + '<button class="dk-btn ok" id="dk-ctxless-save" style="margin-left:auto">💾 保存(本会话)</button>'
              + '<span class="dk-msg" id="dk-ctxless-hint" style="color:#2f9e44"></span></div>'
            // ★ 2026-11-08 主人定：**分段压缩 与 智能判断 可以共存**（一个是"只压尾巴"，一个是"整段压/丢"，
            //   本质不冲突）；两者一起用「方框」框起来，**整框与上面的「按条数保留」互斥**。
            var _winOn = !_smartOn && !_segOn
            body += '<div style="margin:4px 0 0 22px;display:flex;flex-direction:column;gap:8px">'
              // ① 按条数保留（独占）
              + '<label style="display:flex;align-items:flex-start;gap:6px;cursor:pointer;font-size:var(--qqs-fs-md,13px)">'
                + '<input type="checkbox" id="dk-ctxless-win-on"' + (_winOn ? ' checked' : '') + ' style="margin-top:3px">'
                + '<span>按条数保留&nbsp;<span style="font-size:var(--qqs-fs-sm,12px);color:#666">带 @ 前 <input type="number" id="dk-ctxless-win" min="0" value="' + _winVal + '"' + (_winOn ? '' : ' disabled') + ' style="width:56px"> 条</span>'
                + '<div style="font-size:var(--qqs-fs-sm,12px);color:#888;line-height:1.4">不管在聊什么，每轮都只带「@ 前 N 条」。简单、可预期；但<b>同一话题接着聊可能断片</b>，<b>换了话题又会多带</b>。<b>与下面方框互斥。</b></div></span></label>'
              // ② 方框：智能判断 + 分段压缩（可同时勾）
              + '<div style="border:1px solid #d9d2f5;border-radius:8px;padding:8px 10px;display:flex;flex-direction:column;gap:8px">'
                + '<div style="font-size:var(--qqs-fs-sm,12px);color:#7a6fb0">下面两项<b>可以同时开</b>（做的是不同的事）；<b>与上面的「按条数保留」互斥</b>。</div>'
                + '<label style="display:flex;align-items:flex-start;gap:6px;cursor:pointer;font-size:var(--qqs-fs-md,13px)">'
                  + '<input type="checkbox" id="dk-ctxless-smart"' + (_smartOn ? ' checked' : '') + ' style="margin-top:3px">'
                  + '<span>智能判断'
                  + '<div style="font-size:var(--qqs-fs-sm,12px);color:#888;line-height:1.4">由 AI <b>每轮自己判断话题是否结束</b>：结束了它就压缩旧历史（可留最近几条）或整段丢弃，<b>只留下自己总结的要点</b> —— 省 token 最狠，也不容易断片。要点存在独立文件里，<b>压缩永远碰不到</b>。</div></span></label>'
                + '<label style="display:flex;align-items:flex-start;gap:6px;cursor:pointer;font-size:var(--qqs-fs-md,13px)">'
                  + '<input type="checkbox" id="dk-ctxless-segment"' + (_segOn ? ' checked' : '') + ' style="margin-top:3px">'
                  + '<span>分段压缩（保住缓存）'
                  + '<div style="font-size:var(--qqs-fs-sm,12px);color:#888;line-height:1.4">消息照常入站，<b>只压「上回合结束 → 本回合开始」这一段</b>：保留最近 <input type="number" id="dk-ctxless-segkeep" min="1" max="50" value="' + _segKeep + '"' + (_segOn ? '' : ' disabled') + ' style="width:56px"> 条，更旧的压成一行占位。<b>更早的历史一个字都不动</b> —— 前缀不变，缓存照样命中，这才是真省。'
                  + '<div style="margin-top:4px">价值分 ≥ <input type="number" id="dk-ctxless-segscore" min="0" max="1" step="0.01" value="' + _segScore + '"' + (_segOn ? '' : ' disabled') + ' style="width:64px"> 的也保留（0 = 关闭；复用入站时的价值评分）</div></div></span></label>'
              + '</div>'
              + '</div>'
            // 备忘条数上限（面板可设；超出自动丢最旧）
            body += '<div class="dk-row" style="gap:6px;align-items:center;margin:4px 0 2px 22px;font-size:var(--qqs-fs-md,13px)">'
              + '<span>备忘条数上限 <input type="number" id="dk-ctxless-memomax" min="1" max="500" value="' + ((state.ctxless && typeof state.ctxless.memoMax === 'number') ? state.ctxless.memoMax : 20) + '" style="width:60px"> 条</span>'
              + '<span style="font-size:var(--qqs-fs-sm,12px);color:#888">（超出自动丢最旧的；AI 每轮的提示已要求它写精简）</span></div>'
            body += '<div class="dk-msg" style="line-height:1.5;color:#888">0 条 = 完全不带群消息(只剩系统规则 + 当前这句)。智能判断模式下条数不生效。开关存在插件数据目录, 重启不丢；<b>面板保存即时生效</b>，直接改文件则需重启。</div>'
          } else if (st === 'sp') {
            // ── 📝 单会话群守则(2026-12-14 需求 B): 每个会话单独生效 ──
            //    全局 groupPrompt 在「设置 → QQ 机器人」里；这里只是在它上面叠一层会话级覆盖。
            //    ⚠️ 只覆盖 groupPrompt，不动 FIXED_CHANNEL_CONTEXT / refCtx（渠道基础协议）。
            var spHit = curHitLabel()
            body += '<div class="dk-msg" style="line-height:1.6">给<b>本会话</b>单独设一份群守则：可以<b>追加</b>在全局守则后面，也可以<b>完全覆盖</b>它。没单独设置过的群照旧用全局那份。</div>'
            body += '<div class="dk-msg" style="color:#888;font-size:var(--qqs-fs-sm,12px);margin:2px 0 6px">作用对象: <b>' + esc(spHit) + '</b></div>'
            // ★ 2026-12-14 复审修（Gemini Major #2）：只渲染**当前会话**那一份。
            //   否则从群 A 切到群 B 时，若 B 的 GET 还没回来（或失败），
            //   界面会一直显示 A 的守则 ⇒ 用户误点保存就把 A 的守则写到 B 上。
            var spKeyNow = curSessionKeyForSp()
            var spNsNow = curNsForSp()
            var sp = (state.sessionPrompt && spKeyNow && state.sessionPrompt.key === spKeyNow && state.sessionPrompt.ns === spNsNow) ? state.sessionPrompt : null
            var spMax = (sp && sp.maxChars) || 2000
            var spEntry = (sp && sp.entry) || null
            var spMode = (spEntry && spEntry.mode) === 'override' ? 'override' : 'append'
            var spText = (spEntry && typeof spEntry.text === 'string') ? spEntry.text : ''
            // ★ enabled:false 的条目后端实际走全局守则 ⇒ UI 必须显示为「跟随全局」（Gemini Major #3）
            var spFollow = !spEntry || spEntry.enabled === false
            // ★ 优先用正在编辑的草稿（否则别的异步重绘会把用户的输入冲掉）
            var spDraft = state.spDraft
            if (spDraft && spKeyNow && spDraft.key === spKeyNow && spDraft.ns === spNsNow) {
              // ★ 兔子 Minor：分别按脏标记覆盖 —— 只改过模式时仍要显示服务端的正文
              if (spDraft.modeDirty) {
                spMode = (spDraft.mode === 'override') ? 'override' : 'append'
                spFollow = (spDraft.mode === 'follow')
              }
              if (spDraft.textDirty) spText = String(spDraft.text || '')
            }
            // ★ 兔子 Minor：正文不放标签体（HTML 会吃掉 textarea 起始标签后的首个换行）
            spRenderText = spText
            // 三选一：跟随全局 / 追加 / 覆盖
            body += '<div class="dk-row" style="gap:12px;flex-wrap:wrap;align-items:center;margin:4px 0">'
              + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-md,13px)"><input type="radio" name="dk-sp-mode" value="follow"' + (spFollow ? ' checked' : '') + '>跟随全局</label>'
              + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-md,13px)"><input type="radio" name="dk-sp-mode" value="append"' + (!spFollow && spMode === 'append' ? ' checked' : '') + '>追加到全局</label>'
              + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-md,13px)"><input type="radio" name="dk-sp-mode" value="override"' + (!spFollow && spMode === 'override' ? ' checked' : '') + '>完全覆盖全局</label>'
              + '</div>'
            body += '<div style="font-size:var(--qqs-fs-sm,12px);color:#888;line-height:1.5;margin:2px 0 6px">'
              + '<b>追加</b> = 全局守则 + 你写的这段（推荐：只补本群的特殊要求）；<br>'
              + '<b>覆盖</b> = 只用你写的这段，全局守则对本群完全不生效（留空 = 本群不要群守则，渠道协议仍在）。'
              + '</div>'
            body += '<textarea class="qqs-txt" id="dk-sp-text" style="width:100%;box-sizing:border-box;min-height:110px;font-size:var(--qqs-fs-md,13px);line-height:1.6"'
              + ' maxlength="' + spMax + '"'
              + ' placeholder="例：本群是技术交流群，回答简洁，不要卖萌。不要主动发表情包。"'
              + (spFollow ? ' disabled' : '') + '></textarea>'
            body += '<div class="dk-row" style="gap:8px;align-items:center;margin:4px 0">'
              + '<span class="dk-msg" id="dk-sp-count" style="color:#888;font-size:var(--qqs-fs-sm,12px)">' + spText.length + ' / ' + spMax + ' 字</span>'
              + '<button class="dk-btn ok" id="dk-sp-save" style="margin-left:auto"' + (isSpReadyFor(spKeyNow, curNsForSp()) ? '' : ' disabled title="正在读取本会话配置…"') + '>💾 保存(本会话)</button>'
              + '<button class="dk-btn" id="dk-sp-clear">🗑 恢复跟随全局</button>'
              + '<span class="dk-msg" id="dk-sp-hint" style="color:#2f9e44"></span></div>'
            body += '<div class="dk-msg" style="line-height:1.5;color:#888">存在插件数据目录（按机器人实例分文件，重启不丢）。'
              + '<b>保存后下一个回合就生效</b> —— pre-step 的去重已改成「完整文本倒序比对」，'
              + '老会话下一回合会自动重注新守则（只是不会改写已经发出去的历史消息）。</div>'
          } else if (st === 'tl') {
            // ── 🧩 单会话工具精简（需求 A 正式版）：每个会话可单独选性格 / 覆盖全局 ──
            var tlKeyNow = curSessionKeyForSp()
            var tlNsNow = curNsForSp()
            var tlState = (state.sessionSlim && state.sessionSlim.key === tlKeyNow && state.sessionSlim.ns === tlNsNow) ? state.sessionSlim : null
            var tlLoaded = !!(tlState && tlState.loaded)
            var tlChoice = (tlState && tlState.choice) ? tlState.choice : null
            var tlAvail = !tlState || tlState.available !== false
            var tlDraft = (state.tlDraft && state.tlDraft.key === tlKeyNow && state.tlDraft.ns === tlNsNow) ? state.tlDraft : null
            var tlMode = tlDraft ? tlDraft.mode : (!tlChoice ? 'follow' : (tlChoice.enabled === false ? 'off' : 'custom'))
            var tlTone = tlDraft ? tlDraft.tone : (tlChoice && tlChoice.tone ? tlChoice.tone : 'minimal')
            var tlScope = tlDraft ? tlDraft.toneScope : (tlChoice && tlChoice.toneScope === 'full' ? 'full' : 'guidance')
            var tlBase = tlDraft ? tlDraft.injectBaseTone : (tlChoice ? tlChoice.injectBaseTone !== false : true)
            body += '<div class="dk-msg" style="line-height:1.6">给<b>本会话</b>单独定「工具提示词精简」：可 <b>跟随全局</b>、<b>自定义</b>一档性格、或在本会话 <b>关掉</b>（用原版）。没单独设置过的会话照旧跟随全局。</div>'
            body += '<div class="dk-msg" style="color:#888;font-size:var(--qqs-fs-sm,12px);margin:2px 0 6px">作用对象: <b>' + esc(curHitLabel()) + '</b></div>'
            body += '<div class="dk-msg" id="dk-tl-unavail" style="color:#c23131;display:' + (tlLoaded && !tlAvail ? 'block' : 'none') + '">该机器人实例没有可用的 appId / ns，无法保存单会话精简设置。</div>'
            body += '<div class="dk-msg" id="dk-tl-loading" style="color:#888;font-size:var(--qqs-fs-sm,12px);display:' + (tlLoaded ? 'none' : 'block') + '">正在读取本会话配置…（读到前保存按钮是灰的）</div>'
            body += '<div class="dk-row" style="gap:12px;flex-wrap:wrap;align-items:center;margin:4px 0">'
              + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-md,13px)"><input type="radio" name="dk-tl-mode" value="follow"' + (tlMode === 'follow' ? ' checked' : '') + '> 跟随全局</label>'
              + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-md,13px)"><input type="radio" name="dk-tl-mode" value="custom"' + (tlMode === 'custom' ? ' checked' : '') + '> 自定义</label>'
              + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-md,13px)"><input type="radio" name="dk-tl-mode" value="off"' + (tlMode === 'off' ? ' checked' : '') + '> 关闭精简（本会话用原版）</label>'
              + '</div>'
            body += '<div style="font-size:var(--qqs-fs-sm,12px);color:#888;line-height:1.5;margin:2px 0 4px">性格档位：</div>'
            body += '<div class="dk-row" style="gap:10px;flex-wrap:wrap;align-items:center;margin:2px 0">'
            ;[['minimal', '极简电报'], ['cute', '元气软萌'], ['tsundere', '真·傲娇'], ['butler', '优雅执事'], ['lazy', '慵懒摆烂'], ['queen', '高冷御姐']].forEach(function (it) {
              body += '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-md,13px)"><input type="radio" name="dk-tl-tone" value="' + it[0] + '"' + (tlTone === it[0] ? ' checked' : '') + '> ' + it[1] + '</label>'
            })
            body += '</div>'
            body += '<div class="dk-row" style="gap:10px;flex-wrap:wrap;align-items:center;margin:2px 0">'
              + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-md,13px)"><input type="radio" name="dk-tl-scope" value="guidance"' + (tlScope === 'guidance' ? ' checked' : '') + '> 指导段分性格（参数说明极简）</label>'
              + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-md,13px)"><input type="radio" name="dk-tl-scope" value="full"' + (tlScope === 'full' ? ' checked' : '') + '> 全套分性格</label>'
              + '</div>'
            body += '<div class="dk-row" style="gap:8px;align-items:center;margin:2px 0">'
              + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-md,13px)"><input type="checkbox" id="dk-tl-base"' + (tlBase ? ' checked' : '') + '> 注入性格底色段</label>'
              + '</div>'
            var tlDisabled = !tlLoaded || !tlAvail
            body += '<div class="dk-row" style="gap:8px;align-items:center;margin:4px 0">'
              + '<button class="dk-btn ok" id="dk-tl-save"' + (tlDisabled ? ' disabled' : '') + '>💾 保存</button>'
              + '<button class="dk-btn" id="dk-tl-clear"' + (tlDisabled ? ' disabled' : '') + '>🗑 恢复跟随全局</button>'
              + '<span class="dk-msg" id="dk-tl-hint" style="color:#2f9e44"></span></div>'
            body += '<div class="dk-msg" style="line-height:1.5;color:#888">⚠️ 只对<b>新开</b>的会话生效：已存在的老会话（哪怕同群）保持它建档时的设置（不改它的缓存）。</div>'
          } else if (st === 'pm') {
            var pmTarget = curPeerForPm()
            var pmScopeLabel = pmTarget.scope === 'c2c' ? '私聊' : '群聊'
            var pmKeyNow = (curNsForSp() || '') + '|' + pmTarget.scope + '|' + (pmTarget.peerId || '')
            var aiBusyNow = !!(state.pmAiBusy && state.pmAiBusy.key === pmKeyNow && state.pmAiBusy.busy)
            var aiMsgNow = (state.pmAiBusy && state.pmAiBusy.key === pmKeyNow) ? (state.pmAiBusy.msg || '') : ''
            var aiErrNow = !!(state.pmAiBusy && state.pmAiBusy.key === pmKeyNow && state.pmAiBusy.err)
            var bindMsgNow = (state.pmBindMsg && state.pmBindMsg.key === pmKeyNow) ? (state.pmBindMsg.msg || '') : ''
            var bindErrNow = !!(state.pmBindMsg && state.pmBindMsg.key === pmKeyNow && state.pmBindMsg.err)
            body += '<div class="dk-row" style="font-weight:700;font-size:var(--qqs-fs-md,13px);margin:4px 0 2px">🎛 本会话指令面板（specific 定向绑定）</div>'
            body += '<div class="dk-row" style="gap:6px;align-items:center;flex-wrap:wrap">'
              + '<span class="dk-msg" id="dk-pm-target-label" style="flex:1">作用对象：<b>' + esc(pmTarget.label) + '</b>（仅展示 <b>' + pmScopeLabel + '</b> 场景的 specific 面板）</span>'
              + '<button class="dk-btn" id="dk-pm-refresh">🔄 刷新</button></div>'
            body += '<div id="dk-pm-bs">' + renderDockBotStateBoxHtml(pmTarget) + '</div>'
            body += '<div id="dk-pm-body">' + renderDockPanelsBodyHtml(pmTarget) + '</div>'
            body += '<div class="dk-msg" id="dk-pm-hint" style="color:' + (bindErrNow ? '#c23131' : '#2f9e44') + ';margin:2px 0">' + esc(bindMsgNow) + '</div>'
            var aiReqNow = (state.pmAiReqByKey && state.pmAiReqByKey[pmKeyNow]) || ''
            body += '<div style="border-top:1px dashed #e2d9ff;margin-top:8px;padding-top:8px">'
              + '<div class="dk-row" style="font-weight:700;font-size:var(--qqs-fs-sm,12px);color:#4a3a9f">🤖 让 AI 帮配指令面板（同时给本会话注册 qq_panel_manage 工具）</div>'
              + '<div class="dk-row" style="margin:3px 0"><textarea id="dk-pm-req" data-pmkey="' + esc(pmKeyNow) + '" rows="2" placeholder="可选：直接写需求（如：帮我给本群配个群友常用面板，含 /help /botplay /ping，管理员多加 /model）；留空则让 AI 先给出推荐方案。" style="flex:1;box-sizing:border-box;font-size:var(--qqs-fs-sm,12px);padding:5px 7px;border:1px solid #ddd;border-radius:6px;resize:vertical">' + esc(aiReqNow) + '</textarea></div>'
              + '<div class="dk-row" style="gap:8px;align-items:center">'
              + '<button class="dk-btn ok" id="dk-pm-ai"' + ((!pmTarget.peerId || pmTarget.stale || pmTarget.nsMismatch || pmTarget.lookupErr || aiBusyNow) ? ' disabled' : '') + '>' + (aiBusyNow ? '唤醒中…' : '🤖 让 AI 帮配指令面板') + '</button>'
              + '<span class="dk-msg" style="flex:1;font-size:var(--qqs-fs-xs,11px);color:#888">等效斜杠命令：群/私聊直接发 <code>/panel [需求]</code>（仅主人）</span></div>'
              + '<div class="dk-msg" id="dk-pm-aihint" style="color:' + (aiErrNow ? '#c23131' : '#2f9e44') + ';margin:2px 0">' + esc(aiMsgNow) + '</div>'
              + '</div>'
          } else if (st === 'blank') {
            body += '<div style="border:1px dashed #cfc7ee;border-radius:8px;padding:20px 14px;margin:8px 0;text-align:center;line-height:2">'
              + '<div style="font-size:var(--qqs-fs-lg,15px);font-weight:700">📄 空白样板</div>'
              + '<div style="font-size:var(--qqs-fs-sm,12px);color:#888">这块先空着 —— 以后要加"每个会话单独生效"的设置, 照这个子标签加就行。<br>'
              + '(做法: 加一个子标签值 + 一段渲染分支 + 需要的 host API, 就能长出一个新的子页)</div>'
              + '</div>'
          } else {
          var lm = state.localModel
          body += '<div class="dk-msg" style="line-height:1.6">让机器人在本机跑一个 23MB 的中文小模型(<b>零 token</b>): 价值评分(她该不该开口) + 表情包语义搜索 —— <b>模型缺失时自动关闭, 不影响任何现有功能</b>。</div>'
          if (!lm) {
            body += '<div class="dk-empty">读取中…(若长时间不动, 点「🔄 重新检测」)</div>'
          } else {
            var lmMb = lm.bytes ? (Math.round((lm.bytes / 1048576) * 10) / 10) : 0
            var lmState = lm.available ? ('✅ 已就绪' + (lmMb ? ' · ' + lmMb + ' MB' : '')) : ('⚠️ 未安装(缺 ' + (lm.missing || []).length + ' 个文件) —— 点右边「⬇️ 下载模型」即可')
            // ⚠️ 2026-09-13 会话级: 评分模式/门槛/启用 **优先取当前会话的覆盖项**(overrides[group:xxx]),
            //    没有则继承账号级默认; 界面用"继承/已单独设置"标出来。
            var lmCfg = state.lmCfg || {}
            var ovKeyV = curOvKey()
            var ov = (ovKeyV && lmCfg.overrides && lmCfg.overrides[ovKeyV]) || {}
            var hasOv = !!(typeof ov.enabled === 'boolean' || ov.valueGate || typeof ov.valueMinScore === 'number')
            var pickGate = function (v) { return (v === 'off' || v === 'log' || v === 'block') ? v : '' }
            var gateV = pickGate(ov.valueGate) || pickGate(lmCfg.valueGate) || pickGate(lm.valueGate) || 'log'
            var minV = (typeof ov.valueMinScore === 'number') ? ov.valueMinScore
              : ((typeof lmCfg.valueMinScore === 'number') ? lmCfg.valueMinScore
                : (typeof lm.valueMinScore === 'number' ? lm.valueMinScore : 0.5))
            var fbV = (lmCfg.lexicalFallback === true) || (lm.lexicalFallback === true)
            var onV = (typeof ov.enabled === 'boolean') ? ov.enabled
              : ((typeof lmCfg.enabled === 'boolean') ? lmCfg.enabled : (lm.enabled !== false))
            body += '<div class="dk-row" style="font-weight:700;font-size:var(--qqs-fs-md,13px);margin:10px 0 2px">🧠 智能回复（本地小模型） · bge-small-zh-v1.5</div>'
            // 本会话标识 + 继承状态(让"单会话"名副其实: 一眼看出这套值是谁的)
            body += '<div class="dk-row" style="gap:8px;align-items:center;flex-wrap:wrap;margin:0 0 4px">'
              + '<span class="dk-msg" style="font-size:var(--qqs-fs-sm,12px);color:#7c6bd6">本会话: ' + esc(curHitLabel()) + '</span>'
              + '<span class="dk-msg" style="font-size:var(--qqs-fs-xs,11px);color:' + (hasOv ? '#2f9e44' : '#999') + '">'
              + (hasOv ? '✔ 已单独设置' : '（暂用账号默认）') + '</span>'
              + (hasOv ? '<button class="dk-btn" id="dk-lm-reset" style="font-size:var(--qqs-fs-xs,11px);padding:1px 6px" title="删除本会话的单独设置, 恢复继承账号默认">↩ 恢复继承</button>' : '')
              + '</div>'
            body += '<div class="dk-row" style="gap:8px;flex-wrap:wrap;align-items:center">'
              + '<label style="display:inline-flex;align-items:center;gap:4px;font-size:var(--qqs-fs-sm,12px);cursor:pointer"><input type="checkbox" id="dk-lm-on"' + (onV ? ' checked' : '') + '> 启用智能回复(省 token)</label>'
              + '<label style="display:inline-flex;align-items:center;gap:4px;font-size:var(--qqs-fs-sm,12px);cursor:pointer" title="本地小模型跑不起来时(例如安卓缺 ONNX 原生后端)的兜底: 用纯程序按字符 n-gram 算向量 —— 零依赖、微秒级; 只衡量字面相似(不是真语义), 门槛建议先用「只记录」观察"><input type="checkbox" id="dk-lm-fb"' + (fbV ? ' checked' : '') + '> 🧮 程序兜底(不依赖小模型)</label>'
              + '<span class="dk-msg" style="font-size:var(--qqs-fs-sm,12px);color:' + (lm.available ? '#2f9e44' : '#c23131') + '">' + esc(lmState) + '</span>'
              + '</div>'
            body += '<div class="dk-row" style="gap:6px;margin:4px 0;flex-wrap:wrap">'
              + '<input class="qqs-inp" id="dk-lm-dir" style="flex:1;min-width:200px" placeholder="模型目录(留空=默认 ~/.dsh/models/bge-small-zh)" value="' + esc(lm.modelDir || '') + '">'
              + '<button class="dk-btn" id="dk-lm-save">💾 保存</button>'
              + '<button class="dk-btn" id="dk-lm-check">🔄 重新检测</button>'
              + (lm.available ? '' : '<button class="dk-btn ok" id="dk-lm-dl">⬇️ 下载模型(自动)</button>')
              + '</div>'
            // 评分模式 + 门槛(2026-09-13): off=不评分 / log=只记录(默认观察期) / block=低分不唤醒
            body += '<div class="dk-row" style="gap:8px;flex-wrap:wrap;align-items:center;margin:6px 0 2px">'
              + '<span style="font-size:var(--qqs-fs-sm,12px);color:#666">评分模式:</span>'
              + [['off', '不评分'], ['log', '只记录(先观察)'], ['block', '低分不唤醒']].map(function (m2) {
                return '<label style="display:inline-flex;align-items:center;gap:4px;font-size:var(--qqs-fs-sm,12px);cursor:pointer"><input type="radio" name="dk-lm-gate" value="' + m2[0] + '"' + (gateV === m2[0] ? ' checked' : '') + '> ' + m2[1] + '</label>'
              }).join('')
              + '<span style="font-size:var(--qqs-fs-sm,12px);color:#666">门槛:</span>'
              + '<input class="qqs-inp" id="dk-lm-min" type="number" step="0.01" min="0" max="1" style="width:78px" value="' + minV + '">'
              + '</div>'
            // 🎬 附件唤醒开关（2026-09-15 主人定）：按类型决定"是否**无视分数**直接唤醒"
            //   勾上 = 该类附件不管分多低都唤醒；没勾 = 交给评分决定（没文字没分 → 不唤醒）
            {
              // ⚠️ 2026-09-15 修(主人反馈"关掉图片唤醒, 保存后又跳回勾选"):
              //   根因=这里只读 status 接口(lm)的字段, 而该接口的 bot.cfg 解析不到实例配置(实测一律
              //   fallback: valueGate=log / 无 attachmentPassthrough) → 永远按默认渲染 → 看着像没保存。
              //   实际 settings 里早就是 image:false(读接口 ?ns= 已证实)。所以**以 lmCfg(直读配置)为准**,
              //   status 只兜底 —— 与 09-13 修 valueGate 同一个教训: 前端别依赖需要重启才对的 host 字段。
              var apCfg = ((lmCfg && lmCfg.attachmentPassthrough) || lm.attachmentPassthrough || {})
              var apDef = { image: true, video: false, voice: false, file: false }
              body += '<div class="dk-row" style="gap:12px;flex-wrap:wrap;align-items:center;margin:4px 0 2px">'
                + '<span style="font-size:var(--qqs-fs-sm,12px);color:#666" title="勾上的类型：不管分数都唤醒她；没勾的按评分判（没文字就没分 → 不唤醒）">附件唤醒:</span>'
                + [['image', '🖼 图片'], ['video', '🎬 视频'], ['voice', '🎤 语音'], ['file', '📎 文件']].map(function (k) {
                    var on = apCfg[k[0]] === undefined ? apDef[k[0]] : apCfg[k[0]] === true
                    return '<label style="display:inline-flex;align-items:center;gap:4px;font-size:var(--qqs-fs-sm,12px);cursor:pointer"><input type="checkbox" class="dk-lm-ap" data-kind="' + k[0] + '"' + (on ? ' checked' : '') + '> ' + k[1] + '</label>'
                  }).join('')
                + '</div>'
            }
            body += '<span class="dk-msg" id="dk-lm-hint" style="color:#2f9e44;margin:2px 0"></span>'
            // 📊 最近评分(观察期): 让主人直接看到"她是怎么被叫醒的"
            // 2026-09-13 二次修: 列表抽成 scoreListHtml + 独立 div, 由 refreshScoreList 做**局部刷新**
            // (只换这个 div 的内容, 不整块 paintBody) → 既不闪, 又能自动更新。
            body += '<div class="dk-row" style="font-weight:700;font-size:var(--qqs-fs-md,13px);margin:10px 0 2px;gap:8px;align-items:center;flex-wrap:wrap">'
              + '<span>📊 最近评分(观察期)</span>'
              + '<button class="dk-btn" id="dk-vs-view-toggle" style="font-size:var(--qqs-fs-sm,12px);padding:1px 8px">' + (state.vsViewOpen ? '收起' : '展开') + '</button>'
              + '<span class="dk-msg" style="font-size:var(--qqs-fs-xs,11px);color:#7c6bd6" id="dk-vs-scope">' + esc(curHitLabel()) + '</span>'
              + '<button class="dk-btn" id="dk-vs-reload" style="font-size:var(--qqs-fs-sm,12px);padding:1px 8px">🔄 刷新</button>'
              + '<span class="dk-msg" style="font-size:var(--qqs-fs-xs,11px);color:#999">每 10 秒自动更新</span>'
              + '</div>'
            body += '<div id="dk-vs-box" style="display:' + (state.vsViewOpen ? 'block' : 'none') + '">' + scoreListHtml(state.valueScores) + '</div>'
            // 💗 熟识度(她记你多牢) + 好感度(她对你什么态度) —— 两个维度分两列, 别混
            //   熟识度: {dataRoot}/.qqbot/affinity.json ｜ 好感度: {dataRoot}/.qqbot/attitude.json
            body += '<div class="dk-row" style="font-weight:700;font-size:var(--qqs-fs-md,13px);margin:10px 0 2px;gap:8px;align-items:center;flex-wrap:wrap">'
              + '<span>🧠 熟识度(记你多牢) ｜ 💗 好感度(对你什么态度)(观察期·只统计)</span>'
              + '<button class="dk-btn" id="dk-aff-export" style="font-size:var(--qqs-fs-sm,12px);padding:1px 8px" title="导成 Excel（三张表：熟识度 / 好感度 / 口径说明），可以直接转发给别人">📊 导出 Excel</button>'
              + '<button class="dk-btn" id="dk-aff-toggle" style="font-size:var(--qqs-fs-sm,12px);padding:1px 8px">' + (state.affOpen ? '收起' : '展开') + '</button>'
              + '</div>'
            // 分列 + 图标(2026-09-14): 注意这里**不能**再加 white-space:pre-wrap —— 现在是逐行的 flex 布局 HTML
            body += '<div class="dk-msg" id="dk-aff-box" style="font-size:var(--qqs-fs-sm,12px);color:#666;display:' + (state.affOpen ? 'block' : 'none') + '">' + (state.affHtml || '加载中…') + '</div>'
            // ✍️ 样例库编辑(2026-09-13 主人问"哪里写样本"): 直接改 jsonl, 保存后下一条消息生效
            body += '<div class="dk-row" style="font-weight:700;font-size:var(--qqs-fs-md,13px);margin:12px 0 2px;gap:8px;align-items:center;flex-wrap:wrap">'
              + '<span>✍️ 样例库(决定她的开口标准)</span>'
              + '<button class="dk-btn" id="dk-vs-edit-toggle" style="font-size:var(--qqs-fs-sm,12px);padding:1px 8px">' + (state.vsOpen ? '收起' : '展开编辑') + '</button>'
              + '<button class="dk-btn ok" id="dk-vs-aiwrite" style="font-size:var(--qqs-fs-sm,12px);padding:1px 8px" title="模拟一条用户消息唤醒她, 让她自己读聊天记录写样例(样例库位置+写法一起发过去)">🤖 让ai写(有聊天记录最好)</button>'
              + '<span class="dk-msg" style="font-size:var(--qqs-fs-xs,11px);color:#999" id="dk-vs-stat"></span>'
              + '</div>'
            body += '<div id="dk-vs-editor" style="display:' + (state.vsOpen ? 'block' : 'none') + '">'
              + '<textarea class="qqs-area" id="dk-vs-text" style="width:100%;min-height:170px;font-family:monospace;font-size:var(--qqs-fs-xs,11px)" placeholder=\'一行一条 JSON: {"m":"群消息文本","y":1}   (y=1 她会想接话 / y=0 她不会理)\'></textarea>'
              + '<div class="dk-row" style="gap:6px;margin-top:4px;align-items:center;flex-wrap:wrap">'
              + '<button class="dk-btn ok" id="dk-vs-save">💾 保存样例库</button>'
              + '<span class="dk-msg" id="dk-vs-hint" style="color:#2f9e44"></span>'
              + '</div>'
              + '<div class="dk-msg" style="font-size:var(--qqs-fs-xs,11px);color:#888;line-height:1.6">一行一条 JSON。保存后<b>下一条群消息</b>就按新样例判断(自动重载, 约 0.3 秒)。'
              + '想让她自己学 —— 群里说一句「<b>从最近的聊天记录总结一批样本</b>」, 她会读真实聊天记录提炼后写进来 ✧</div>'
              + '</div>'
            body += '<div class="dk-msg" style="font-size:var(--qqs-fs-sm,12px);color:#888;line-height:1.6">'
              + (lm.available
                ? '模型加载是懒加载: 第一次用到(有群消息需要评分)才载入, 约 0.3 秒, 之后常驻内存(~150MB)。'
                : '点「⬇️ 下载模型」自动拉取(约 23MB, hf-mirror 优先/官方兜底, 1~2 分钟); 也可以自己下载后放进上面目录: '
                  + '<code>onnx/model_quantized.onnx</code> · <code>tokenizer.json</code> · <code>tokenizer_config.json</code> · <code>config.json</code>')
              + '</div>'
          }
          }
        } else if (state.tab === 'card') {
          // 📝 自定义 markdown 卡片(2026-09-10): 源码 + 实时预览 + 按钮配置 → 发送到选中群/私聊
          body += sendSubTabs()
          body += '<div class="dk-row" style="font-weight:700;font-size:var(--qqs-fs-md,13px);margin:4px 0 2px">📝 Markdown 卡片编辑器(自定义互动卡)</div>'
          body += '<div class="dk-row"><span class="dk-msg" style="flex:1;line-height:1.5">写 markdown(支持 <b>![图 #宽px #高px](网络图URL)</b> 嵌图) → 加按钮(每行一个, 格式 <b>文字|指令</b> 或 <b>文字|url|跳转</b>) → 选目标发送。markdown 图只能用<b>公网直链图</b>(带扩展名/有 Content-Length 的图床最稳)。</span></div>'
          // 目标: 群 + 私聊(c2c: 前缀) + 搜索过滤(2026-09-10 主人要求)
          // ⚠️ 字段名: 群对象用 gid(state.groups = {gid,name,from,lastAt}), 私聊对象用 id(state.c2cs)。
          //    2026-09-10 修复: 原写成 g.id → String(undefined)="undefined" → 请求打到
          //    /v2/groups/undefined/messages → 11255 invalid request(群里发不出去)。
          var cTargets = (state.groups || []).map(function (g) {
            var gid = String((g && (g.gid || g.id)) || '')
            return { v: gid, n: (g && g.name) || gid.slice(0, 8), kind: 'group' }
          }).filter(function (t) { return t.v && t.v !== 'undefined' && t.v !== 'null' })
          ;(state.c2cs || []).forEach(function (c) {
            var cid = String((c && (c.id || c.peerId || c.openid)) || '')
            if (!cid || cid === 'undefined' || cid === 'null') return
            cTargets.push({ v: 'c2c:' + cid, n: (c.name || ('私聊 ' + cid.slice(0, 8))) + '（私聊）', kind: 'c2c' })
          })
          var cq = String(state.cardQ || '').toLowerCase()
          if (cq) cTargets = cTargets.filter(function (t) { return (t.n + ' ' + t.v).toLowerCase().indexOf(cq) >= 0 })
          if (!state.cardGid && cTargets.length) state.cardGid = cTargets[0].v   // 默认选中第一项, 避免"未选目标"
          body += '<div class="dk-row" style="gap:6px;margin:2px 0">目标: <select class="qqs-sel" id="dk-card-gid" style="flex:1;min-width:0">'
          body += cTargets.map(function (t) { return '<option value="' + esc(t.v) + '"' + (t.v === state.cardGid ? ' selected' : '') + '>' + esc(t.n) + '</option>' }).join('')
            || '<option value="">(无可选目标)</option>'
          body += '</select>'
            + '<input class="qqs-txt" id="dk-card-q" placeholder="🔍 搜群/私聊…" value="' + esc(state.cardQ || '') + '" style="width:120px;font-size:var(--qqs-fs-sm,12px);padding:3px 6px">'
            + '</div>'
          body += '<div style="display:flex;gap:6px;margin:2px 0">'
            + '<textarea id="dk-card-md" placeholder="# 标题&#10;&#10;正文 **加粗**&#10;&#10;![图 #208px #160px](https://example.com/img.png)" style="flex:1;min-height:140px;font-size:var(--qqs-fs-sm,12px);font-family:monospace;box-sizing:border-box;padding:6px;border:1px solid #ddd;border-radius:6px;resize:vertical">' + esc(state.cardMd) + '</textarea>'
            + '<div id="dk-card-preview" style="flex:1;min-height:140px;max-height:200px;overflow:auto;border:1px dashed #c9d8ff;border-radius:6px;padding:6px;font-size:var(--qqs-fs-sm,12px);background:#fafbff;box-sizing:border-box"></div>'
            + '</div>'
          body += '<div class="dk-row" style="gap:6px;margin:2px 0 0"><span style="font-size:var(--qqs-fs-sm,12px);color:#888;flex:none">按钮:</span>'
            + '<textarea id="dk-card-btns" placeholder="每行一个: 文字|内容|类型&#10;先回文本: ✅ 签到|✅ 签到成功 +1 🎉&#10;执行命令: 查天气|/weather|cmd&#10;跳转链接: 🔗官网|https://qq.com|url" style="flex:1;min-height:72px;font-size:var(--qqs-fs-sm,12px);font-family:monospace;box-sizing:border-box;padding:6px;border:1px solid #ddd;border-radius:6px;resize:vertical">' + esc(state.cardBtns) + '</textarea></div>'
          // 常显格式说明(2026-09-10 主人要求: 文本怎么写按钮要有说明; 三型动作 2026-09-10 晚扩充)
          body += '<div class="dk-msg" style="font-size:var(--qqs-fs-xs,11px);line-height:1.6;color:#666;background:#f8f6ff;border:1px solid #eee7ff;border-radius:6px;padding:4px 8px;margin:2px 0">'
            + '<b>按钮写法</b>(上面框里一行一个, 竖线 <code>|</code> 分隔, 第三段可省):<br>'
            + '· <b>回文本</b> — <code>文字|要回的文本</code>　例: <code>✅ 签到|✅ 签到成功 +1 🎉</code>(点击后机器人直接回这句, 不吵 AI)<br>'
            + '· <b>执行命令</b> — <code>文字|/指令</code>　例: <code>查天气|/weather</code>(点击后执行该斜杠命令)<br>'
            + '· <b>跳转链接</b> — <code>文字|网址</code>　例: <code>🔗官网|https://qq.com</code>(点击直接跳网页)<br>'
            + '· 想写死类型就加第三段: <code>|text</code>(回文本) / <code>|cmd</code>(命令) / <code>|url</code>(跳转)<br>'
            + '· 每行一个按钮, 最多 50 个(5行×10列, 超过 5 个自动按最多 10 列折行; 10列时按钮极窄建议每键仅填1字)</div>'
          body += '<div class="dk-row" style="gap:8px">'
            + '<button class="dk-btn ok" id="dk-card-send"' + (state.cardBusy ? ' disabled' : '') + '>🚀 发送卡片</button>'
            + '<button class="dk-btn" id="dk-card-save"' + (state.cardBusy ? ' disabled' : '') + '>💾 存为事件</button>'
            + '<button class="dk-btn" id="dk-card-broadcast"' + (state.cardBusy ? ' disabled' : '') + ' title="群发到「🎯 选目标」里勾选的全部目标(二次确认)">📤 群发到勾选目标(' + rosterSelN() + ')</button>'
            + '<span class="dk-msg" style="flex:1;text-align:right;font-size:var(--qqs-fs-xs,11px);color:#888">最多 50 按钮(5行×10列)</span></div>'
          body += '<div class="dk-msg" id="dk-card-hint" style="color:#2f9e44;margin:2px 0"></div>'
        } else if (state.tab === 'bp') {
          body += sendSubTabs()
          body += '<div class="dk-row" style="font-weight:700;font-size:var(--qqs-fs-md,13px);margin:4px 0 2px">🎮 互动事件装配器(/botplay 触发)</div>'
          body += '<div class="dk-row"><span class="dk-msg" style="flex:1">定义事件与按钮 → 保存即热更 → QQ 里发 <b>/botplay 事件名</b> 发卡。点击按钮走 bot 行为(回文本等)并可选影响 AI。</span></div>'
          // 事件列表
          body += '<div class="dk-list" id="dk-bp-list" style="max-height:16vh">'
          if (!state.bpEvents.length) body += '<div class="dk-empty">还没有事件。点「➕ 新建事件」开始装配。</div>'
          state.bpEvents.forEach(function (ev, i) {
            var sel = state.bpSel === i
            var btnN = (ev.buttons || []).length
            var rowc = bpRowCount(ev)
            var overL = rowc.rows > 5
            // 🤖 自定义事件(带 file): 编辑器不适用 → 列表上标出来, 并显示模块文件与加载状态
            var isExt = !!(ev.file && String(ev.file).trim())
            var extSt = isExt ? bpExtOf(ev.file) : null
            var extBad = extSt && extSt.error
            body += '<div class="dk-item" style="cursor:pointer;background:' + (sel ? '#f1ecff' : 'transparent') + '" data-bpidx="' + i + '">'
              + '<span style="flex:1"><b>' + (isExt ? '🤖 ' : '') + esc(ev.name || '(未命名)') + '</b> <span style="color:#888;font-size:var(--qqs-fs-xs,11px)">/ ' + esc(ev.id || '?') + ' · ' + (isExt
                ? ('AI 模块 ' + esc(String(ev.file)) + (extSt ? (extSt.exists === false ? ' <b style="color:#e03131">文件缺失</b>' : (extBad ? ' <b style="color:#e03131">加载失败</b>' : ' <b style="color:#2f9e44">OK</b>')) : ''))
                : (btnN + ' 按钮·每行' + rowc.per + ' → ' + rowc.rows + '行' + (overL ? ' <b style="color:#e03131">⚠超限</b>' : ''))) + ' · ' + (ev.perm && ev.perm.type ? esc(ev.perm.type) : 'all') + ' · ' + (ev.expireSec || 600) + 's</span></span>'
              + '<button class="dk-btn" data-bp2card="' + i + '" title="把此事件的卡片预设(正文+按钮)复制进「📝 卡片」编辑器">📋</button>'
              + '<button class="dk-btn no" data-bpdel="' + i + '">🗑</button></div>'
          })
          body += '</div>'
          body += '<div class="dk-row"><button class="dk-btn ok" id="dk-bp-new">➕ 新建事件</button>'
          body += '<button class="dk-btn ok" id="dk-bp-save">💾 保存全部(live 热更)</button>'
          body += '<span class="dk-msg" id="dk-bp-hint" style="color:#2f9e44"></span></div>'
          // 🤖🤖 让 AI 写(2026-10-05 主人要求): 描述需求 → 拼成一条消息唤醒当前会话的 AI,
          // 它按契约把模块写进 {dataRoot}/.qqbot-extensions/botplay/ 并登记事件。
          // 走面板既有的"用户代你发送/唤醒 AI"通道(与「让ai写样例库」同一条路, 不新开渠道)。
          body += '<div style="border-top:1px dashed #e2d9ff;margin-top:8px;padding-top:8px">'
          body += '<div class="dk-row" style="font-weight:700;font-size:var(--qqs-fs-md,13px);margin:2px 0 2px;color:#4a3a9f">🤖 让 AI 写自定义事件</div>'
          body += '<div class="dk-row"><span class="dk-msg" style="flex:1;font-size:var(--qqs-fs-xs,11px);color:#777">直接用大白话描述你想要的互动事件(谁点、点了干什么、谁能点、要不要统计…)，'
            + '点下面按钮就会把你的需求 + QQ 官方接口文档 + 自定义事件契约一起发给<b>当前会话的 AI</b>，由它写成一个模块并登记成 botplay 事件。</span></div>'
          body += '<div class="dk-row" style="align-items:flex-start"><textarea id="dk-bp-req" placeholder="例：我要一个签到人数统计。按钮1 签到，所有人都能点，每人只能点一次；按钮2 结束，只有我能点。我点结束后 bot 在群里发消息，列出签到人数和所有签到者的名字。" style="flex:1;min-height:72px;font-size:var(--qqs-fs-sm,12px);font-family:inherit;box-sizing:border-box;padding:6px;border:1px solid #ddd;border-radius:6px;resize:vertical">' + esc(state.bpReq || '') + '</textarea></div>'
          body += '<div class="dk-row"><button class="dk-btn ok" id="dk-bp-aiwrite">🤖 让 AI 写</button>'
            + '<span class="dk-msg" style="flex:1;font-size:var(--qqs-fs-xs,11px);color:#888">'
            + (state.detectedHit && state.detectedHit.peerId
              ? ('目标: ' + (state.detectedHit.scope === 'group' ? '群' : '私聊') + '「' + esc(state.detectedHit.name || state.detectedHit.peerId.slice(-6)) + '」(顶栏「当前会话」)')
              : '⚠ 请先把顶栏「当前会话」切到与 bot 的群/私聊 —— 不然不知道把需求发给谁')
            + '</span></div>'
          body += '<div class="dk-msg" id="dk-bp-aihint" style="color:#2f9e44;margin:2px 0 2px">' + esc(state.bpReqHint || '') + '</div>'
          body += '</div>'
          // 编辑器
          if (state.bpDraft) {
            var D = state.bpDraft
            var DIsExt = !!(D.file && String(D.file).trim())
            body += '<div style="border-top:1px dashed #e2d9ff;margin-top:8px;padding-top:8px">'
            if (DIsExt) {
              // ── 自定义事件: **不显示**下面的编辑表单(那些字段对模块驱动的卡片没有意义), 换成模块提示区 ──
              var st = bpExtOf(D.file)
              var mt = st && st.exists && st.mtime ? new Date(st.mtime) : null
              var mtStr = mt ? (mt.getFullYear() + '-' + String(mt.getMonth() + 1).padStart(2, '0') + '-' + String(mt.getDate()).padStart(2, '0') + ' ' + String(mt.getHours()).padStart(2, '0') + ':' + String(mt.getMinutes()).padStart(2, '0') + ':' + String(mt.getSeconds()).padStart(2, '0')) : ''
              body += '<div style="font-weight:700;font-size:var(--qqs-fs-sm,12px);margin:2px 0 4px;color:#4a3a9f">🤖 自定义事件（由 AI 写的模块驱动）</div>'
              body += '<div class="dk-row"><span class="dk-msg" style="flex:1;font-size:var(--qqs-fs-sm,12px);color:#555">此事件由 AI 编写的 JS 模块驱动，编辑器不适用。'
                + '模块文件位于数据根下的 .qqbot-extensions 目录（插件升级/重装不会覆盖）。</span></div>'
              body += '<div class="dk-row"><span class="dk-msg" style="flex:1;font-size:var(--qqs-fs-xs,11px);color:#333;word-break:break-all">'
                + '<b>事件名</b> ' + esc(D.name || '(未命名)') + '　<b>id</b> ' + esc(D.id || '?') + '<br>'
                + '<b>模块文件</b> <code>' + esc(pickPath(st && st.path, state) || '(路径待取)') + '</code><br>'
                + '<b>状态</b> ' + (st
                  ? ((st.exists === false ? '<b style="color:#e03131">文件不存在</b>' : '<b style="color:#2f9e44">文件存在</b>')
                    + (mtStr ? '　最后修改 ' + mtStr : '')
                    + (st.size ? '　' + st.size + ' 字节' : '')
                    + (st.hooks && st.hooks.length ? '　导出: ' + esc(st.hooks.join(',')) : '')
                    + (st.loadedMtime && st.mtime && st.loadedMtime === st.mtime ? '　<b style="color:#2f9e44">已加载</b>' : (st.loadedMtime ? '　<b style="color:#e8590c">已改动, 需重载</b>' : '　<b style="color:#868e96">尚未加载</b>')))
                  : '(插件未就绪或正在读取…)')
                + '</span></div>'
              // 加载失败 / 目录不存在 / 插件未就绪 的错误摘要(红色)
              if (st && st.error) body += '<div class="dk-msg" style="color:#e03131;font-size:var(--qqs-fs-xs,11px);word-break:break-all">✗ 模块加载失败: ' + esc(st.error) + '</div>'
              if (state.bpExt && state.bpExt.dirExists === false && state.bpExt.dir) body += '<div class="dk-msg" style="color:#e8590c;font-size:var(--qqs-fs-xs,11px)">⚠ 扩展目录还不存在: ' + esc(state.bpExt.dir) + '（让 AI 写一个模块时它会自动创建）</div>'
              if (state.bpExt && state.bpExt.note) body += '<div class="dk-msg" style="color:#e8590c;font-size:var(--qqs-fs-xs,11px)">⚠ ' + esc(state.bpExt.note) + '</div>'
              body += '<div class="dk-row" style="gap:8px">'
                + '<button class="dk-btn ok" id="dk-bp-extreload"' + (state.bpExtBusy ? ' disabled' : '') + ' title="热重载模块: 清掉插件内存里的缓存, 下次发卡/点击就用新代码(不用重启宿主)">🔄 重载模块</button>'
                + '<button class="dk-btn" id="dk-bp-extsrc" title="读取该模块源码(在下面文本域里显示, 可全选复制)">📄 查看源码</button>'
                + '<button class="dk-btn" id="dk-bp-extdir" title="把扩展目录路径复制到剪贴板(方便用编辑器/VSCode 打开)">📁 复制路径</button>'
                + '</div>'
              body += '<div class="dk-msg" id="dk-bp-exthint" style="color:#2f9e44;font-size:var(--qqs-fs-xs,11px);margin:2px 0">' + esc(state.bpExtBusy || '') + '</div>'
              if (state.bpSrcText !== undefined && state.bpSrcText !== null) {
                body += '<div class="dk-row" style="align-items:flex-start"><textarea id="dk-bp-src" readonly style="flex:1;min-height:150px;font-size:var(--qqs-fs-xs,11px);font-family:monospace;box-sizing:border-box;padding:6px;border:1px solid #ddd;border-radius:6px;resize:vertical">' + esc(state.bpSrcText) + '</textarea></div>'
                body += '<div class="dk-row"><span class="dk-msg" style="flex:1;font-size:var(--qqs-fs-xs,11px);color:#888">' + esc(state.bpSrcPath || '') + '　(只读; 想改就让 AI 改, 或自己用编辑器打开)</span><button class="dk-btn" id="dk-bp-srcclose">收起</button></div>'
              }
              body += '<div class="dk-row"><span class="dk-msg" style="flex:1;font-size:var(--qqs-fs-xs,11px);color:#777">想让这个事件回到普通编辑器？把事件 JSON 里的 <code>file</code> 字段删掉即可（或让 AI 改）。</span></div>'
              body += '<div class="dk-row"><button class="dk-btn" id="dk-bp-extevents" title="打开 botplay-events.json 所在目录路径(复制到剪贴板)">📋 复制事件文件路径</button>'
                + '<span class="dk-msg" style="flex:1;font-size:var(--qqs-fs-xs,11px);color:#888">事件登记: botplay-events.json 里的 <code>' + esc(D.id || '?') + '</code> → file <code>' + esc(String(D.file)) + '</code></span></div>'
              body += '</div>'
            } else {
            body += '<div class="dk-row"><label style="font-size:var(--qqs-fs-sm,12px);color:#555;width:56px">事件名</label><input class="qqs-txt" id="dk-bp-name" value="' + esc(D.name) + '" style="flex:1" placeholder="如: 签到"></div>'
            body += '<div class="dk-row"><label style="font-size:var(--qqs-fs-sm,12px);color:#555;width:56px">id</label><input class="qqs-txt" id="dk-bp-id" value="' + esc(D.id) + '" style="flex:1" placeholder="英文/数字/_- (触发用)"></div>'
            body += '<div class="dk-row" style="align-items:flex-start"><label style="font-size:var(--qqs-fs-sm,12px);color:#555;width:56px;padding-top:4px">卡片正文</label>'
              + '<textarea id="dk-bp-content" placeholder="markdown 模板(可嵌网络图 ![text #宽px #高px](url)); 留空=默认模板(## 🎮 事件名 + 引导)。支持 {name} 占位。" style="flex:1;min-height:64px;font-size:var(--qqs-fs-sm,12px);font-family:monospace;box-sizing:border-box;padding:6px;border:1px solid #ddd;border-radius:6px;resize:vertical">' + esc(D.contentText || '') + '</textarea></div>'
            body += '<div class="dk-row"><label style="font-size:var(--qqs-fs-sm,12px);color:#555;width:56px">权限</label>'
              + '<select class="qqs-sel" id="dk-bp-perm">' + ['all','triggerer','owner','users'].map(function (p) { return '<option value="' + p + '"' + (D.perm && D.perm.type === p ? ' selected' : '') + '>' + ({ all: '所有人', triggerer: '仅触发者本人(推荐)', owner: '主人白名单', users: '指定openid' }[p]) + '</option>' }).join('') + '</select>'
              + (D.perm && D.perm.type === 'users'
                ? '<input class="qqs-txt" id="dk-bp-users" value="' + esc(((D.perm.userIds) || []).join(', ')) + '" placeholder="指定 openid(逗号分隔)" style="flex:1;min-width:160px">'
                : '')
              + '<label style="font-size:var(--qqs-fs-sm,12px);color:#555">有效期(s)</label><input class="qqs-txt" id="dk-bp-expire" type="number" min="30" value="' + (D.expireSec || 600) + '" style="width:70px">'
              + '<label style="font-size:var(--qqs-fs-sm,12px);color:#555">总次数(0不限)</label><input class="qqs-txt" id="dk-bp-max" type="number" min="0" value="' + (D.maxClicks || 0) + '" style="width:60px">'
              + '<label style="font-size:var(--qqs-fs-sm,12px);color:#555">每行按钮</label><input class="qqs-txt" id="dk-bp-perrow" type="number" min="1" max="10" value="' + (D.buttonsPerRow || 1) + '" style="width:50px" title="每行几个按钮(1~10); QQ 键盘≤5行×每行≤10(10列时字会被截断, 建议每键仅填1字), 行数=按钮数÷每行"></div>'
            var rowc2 = bpRowCount(D)
            body += '<div style="font-weight:700;font-size:var(--qqs-fs-sm,12px);margin:6px 0 2px;color:#4a3a9f">按钮 <span id="dk-bp-layout" style="font-weight:400;color:' + (rowc2.rows > 5 ? '#e03131' : '#2f9e44') + '">共 ' + rowc2.n + ' 个 · 每行 ' + rowc2.per + ' 个 → ' + rowc2.rows + ' 行' + (rowc2.rows > 5 ? '(超 QQ 上限 5 行, 发卡会报错!)' : '(≤5 行 ✅)') + '</span></div>'
            ;(D.buttons || []).forEach(function (b, bi) {
              var bt = (b.botAction && b.botAction.type) || 'reply_text'
              var md = (b.llmEffect && b.llmEffect.mode) || 'no_append'
              var ctx = (b.llmEffect && b.llmEffect.contextText) || ''
              // 视觉隔离: 每加一个按钮, 与上一个之间加一条虚线 + 按钮序号, 一眼分清几组配置
              body += '<div style="font-size:var(--qqs-fs-xs,11px);color:#8b7cc7;margin:' + (bi > 0 ? '6px 0 0' : '2px 0 0') + '">── 按钮 ' + (bi + 1) + '</div>'
              body += '<div class="dk-item" style="border:1px solid #f0ecff;border-radius:8px;margin:1px 0;padding:4px 6px">'
                + '<input class="qqs-txt" data-bplabel="' + bi + '" value="' + esc(b.label) + '" placeholder="按钮文字" style="flex:1;min-width:90px">'
                + '<select class="qqs-sel" data-bpact="' + bi + '">' + ['reply_text','jump_url','callback','command'].map(function (t) { return '<option value="' + t + '"' + (bt === t ? ' selected' : '') + '>' + ({ reply_text: '回文本', jump_url: '跳链接', callback: '仅结算', command: '执行命令' }[t]) + '</option>' }).join('') + '</select>'
                + '<select class="qqs-sel" data-bpmode="' + bi + '">' + ['no_append','append_silent','append_wake'].map(function (m) { return '<option value="' + m + '"' + (md === m ? ' selected' : '') + '>' + ({ no_append: '不影响AI', append_silent: '记录不唤醒', append_wake: '记录并唤醒AI' }[m]) + '</option>' }).join('') + '</select>'
                + '<button class="dk-btn no" data-bpdelbtn="' + bi + '">✕</button></div>'
                // 动作参数行: 按类型给出对应输入(jump_url → 链接 URL; command → 命令名; 其余 → 回复文本)
                + (bt === 'jump_url'
                  ? '<input class="qqs-txt" data-bpurl="' + bi + '" value="' + esc((b.botAction && b.botAction.url) || '') + '" placeholder="🔗 链接地址, 如 https://www.baidu.com(QQ 点按钮直接跳转)" style="width:calc(100% - 8px);box-sizing:border-box;margin:0 0 4px 4px">'
                  : '<input class="qqs-txt" data-bpacttext="' + bi + '" value="' + esc((b.botAction && b.botAction.text) || '') + '" placeholder="' + ({ reply_text: '点按钮后 bot 回复的内容', command: '执行的命令名(如 bot-status, 不带/)', callback: '(仅结算, 无需文本)' }[bt] || '') + '" style="width:calc(100% - 8px);box-sizing:border-box;margin:0 0 4px 4px">')
                + '<input class="qqs-txt" data-bpctx="' + bi + '" value="' + esc(ctx) + '" placeholder="(记录/唤醒AI时)对AI说的话, 支持 {name} 事件名 {label} 按钮名; 空=默认" style="width:calc(100% - 8px);box-sizing:border-box;margin:0 0 2px 4px">'
            })
            body += '<div class="dk-row"><button class="dk-btn" id="dk-bp-addbtn">➕ 加按钮</button>'
              + '<span class="dk-msg" id="dk-bp-addmsg">每行 ' + rowc2.per + ' 个 × 最多 5 行 = 上限 ' + (rowc2.per * 5) + ' 个(QQ 键盘: ≤5行 × 每行≤10, 10列建议每键仅填1字)</span></div>'
            body += '</div>'
            }
          }
        }
        var bindBarHtml = '<div class="dk-row" style="border-top:1px solid #f0ecff;padding-top:8px;margin-top:8px"><span class="dk-msg">登记群(官方无群列表,手动粘贴):</span>'
          + '<input class="qqs-txt" id="dk-bindgid" placeholder="group_openid" value="' + esc(state.bindGid) + '" style="width:200px">'
          + '<input class="qqs-txt" id="dk-bindname" placeholder="备注(可选)" value="' + esc(state.bindName) + '" style="width:110px">'
          + '<button class="dk-btn" id="dk-bind">绑定</button></div>'
        var prevTab = b.getAttribute('data-tab') || ''
        var curTab = String(state.tab)
        var _keepTop = prevTab === curTab ? b.scrollTop : 0
        var usePanes = dockPaneMode()
        var paneRebuilt = true
        if (usePanes) {
          var tabsHost = b.querySelector(':scope > .dk-tabs-host')
          var panesHost = b.querySelector(':scope > .dk-panes-host')
          var footerHost = b.querySelector(':scope > .dk-footer-host')
          if (!tabsHost || !panesHost || !footerHost) {
            b.innerHTML = '<div class="dk-tabs-host"></div><div class="dk-panes-host"></div><div class="dk-footer-host"></div>'
            tabsHost = b.querySelector(':scope > .dk-tabs-host')
            panesHost = b.querySelector(':scope > .dk-panes-host')
            footerHost = b.querySelector(':scope > .dk-footer-host')
            _activePane = null
            _lastPaneNs = state.ns || ''
          }
          // 切账号或无账号时清掉旧账号的缓存 pane，并重置页脚绑定表单，避免账号 A 未提交内容串给账号 B
          var curNsPane = (state.accts.length === 0 ? '__noacct__' : (state.ns || ''))
          if (_lastPaneNs !== curNsPane) {
            panesHost.innerHTML = ''
            _activePane = null
            _lastPaneNs = curNsPane
            state.bindGid = ''; state.bindName = ''
            syncFooterInputs()
          }
          // 页签栏：仅在 HTML 变化时局部重绘（保横滑 scrollLeft + 委托点击一次绑定）
          if (tabsHost.__html !== tabs) {
            var oldTabBar = tabsHost.querySelector('.dk-tab')
            var prevTabScroll = oldTabBar ? oldTabBar.scrollLeft : 0
            tabsHost.innerHTML = tabs
            tabsHost.__html = tabs
            var newTabBar = tabsHost.querySelector('.dk-tab')
            if (newTabBar && prevTabScroll) newTabBar.scrollLeft = prevTabScroll
          }
          if (!tabsHost.__delegated) {
            tabsHost.__delegated = true
            tabsHost.addEventListener('click', function (e) {
              var btn = e.target && e.target.closest ? e.target.closest('.dk-tab button[data-t]') : null
              if (!btn) return
              var nextTab = btn.getAttribute('data-t')
              if (!nextTab) return
              var wasChat = (state.tab === 'chat')
              state.tab = nextTab; state.msg = ''
              if (state.tab === 'join') loadJoins()
              else if (state.tab === 'mute') loadMutes()
              else if (state.tab === 'out') loadOutMode()
              else if (state.tab === 'session') { loadLocalModel(); bindLocalModel() }
              else if (state.tab === 'bp') loadBotplay()
              else if (state.tab === 'chat') {
                var existingChatPane = panesHost.querySelector('section.dk-pane[data-pane="chat"]')
                var samePeer = !!(state.chatPeerKey && state.chatPeerKey === curChatPeerKey())
                if (existingChatPane && state.chatItems && state.chatItems.length > 0 && samePeer && !wasChat) {
                  try { if (!state.chatBusy) loadChatNewer() } catch (eN) {}
                } else if (!samePeer || !existingChatPane) {
                  invalidateChat()
                }
              }
              paintBodyNow()
            })
          }
          // 切走旧 pane 前记下其滚动位置（聊天页同时记录 #dk-chat-box 的阅读锚点，避免隐藏期间增量更新拉回底部）
          if (_activePane && _activePane.getAttribute('data-pane') !== curTab) {
            _activePane.__scrollTop = b.scrollTop
            if (_activePane.getAttribute('data-pane') === 'chat') {
              var prevChatBox = _activePane.querySelector('#dk-chat-box')
              if (prevChatBox) {
                var distBtm = prevChatBox.scrollHeight - prevChatBox.scrollTop - prevChatBox.clientHeight
                _activePane.__chatAtBottom = distBtm <= 40
                _activePane.__chatSavedTop = prevChatBox.scrollTop
              }
            }
          }
          // 隐藏其他 pane（摘除隐藏 pane 内的 id 与 name 到 data-stash-id / data-stash-name，
          // 确保全文档零重复 id 且同名单选组 dk-rscope / dk-scope 等绝不跨 pane 互相取消选中）
          var pane = null
          Array.prototype.forEach.call(panesHost.children, function (el) {
            if (el.getAttribute && el.getAttribute('data-pane') === curTab) {
              pane = el
            } else {
              if (!el.hidden) {
                el.querySelectorAll('[id]').forEach(function (n) {
                  n.setAttribute('data-stash-id', n.id)
                  n.removeAttribute('id')
                })
                el.querySelectorAll('[name]').forEach(function (n) {
                  n.setAttribute('data-stash-name', n.getAttribute('name') || '')
                  n.removeAttribute('name')
                })
              }
              el.hidden = true
            }
          })
          if (!pane) {
            pane = document.createElement('section')
            pane.className = 'dk-pane'
            pane.setAttribute('data-pane', curTab)
            panesHost.appendChild(pane)
          }
          var paneActivated = false
          if (pane.hidden) {
            pane.hidden = false
            paneActivated = true
            pane.querySelectorAll('[data-stash-id]').forEach(function (n) {
              n.id = n.getAttribute('data-stash-id')
              n.removeAttribute('data-stash-id')
            })
            pane.querySelectorAll('[data-stash-name]').forEach(function (n) {
              n.setAttribute('name', n.getAttribute('data-stash-name') || '')
              n.removeAttribute('data-stash-name')
            })
          }
          _activePane = pane
          var isExtTab = curTab.indexOf('ext:') === 0
          if (isExtTab) {
            // 纳入当前会话坐标（sid + detectedHit + peerKey），同会话切页签保活 Shadow DOM，会话/命中变化时重新挂载同步 dock.peer
            var hitKey = state.detectedHit ? ((state.detectedHit.scope || '') + ':' + (state.detectedHit.peerId || '')) : ''
            var extKey = curTab + '@' + (state.ns || '') + '|' + ((state.detected && state.detected.sid) || '') + '|' + hitKey + '|' + curChatPeerKey()
            if (pane.__extKey !== extKey || !pane.querySelector('#qqs-dock-ext-host')) {
              pane.innerHTML = body
              pane.__extKey = extKey
              paneRebuilt = true
              try {
                var extHost = pane.querySelector('#qqs-dock-ext-host')
                if (extHost) mountDockCard(extHost, curTab.slice(4))
              } catch (e) { /* 扩展崩了不该影响面板 */ }
            } else {
              paneRebuilt = false
            }
          } else {
            // 统一剥离各页签纯前端搜索/草稿输入框的值，避免输入期间任意后台 paintBody() 重建 pane 导致失焦与滚位丢失
            var sig = body
              .replace(/(<textarea[^>]*id="dk-chat-input"[^>]*>)[\s\S]*?(<\/textarea>)/, '$1$2')
              .replace(/(<input[^>]*id="(?:dk-chat-side-q|dk-member-q|dk-roster-q|dk-target-search)"[^>]*value=")[^"]*(")/g, '$1$2')
            if (pane.__lastSig !== sig || !pane.childNodes.length) {
              if (curTab === 'chat') {
                var liveIn = pane.querySelector('#dk-chat-input')
                if (liveIn && typeof liveIn.value === 'string' && !state._chatTextDirty) {
                  state.chatText = liveIn.value
                }
              }
              pane.innerHTML = body
              pane.__lastSig = sig
              paneRebuilt = true
              // 用 .value 显式回填输入框，避免 $&/$' 替换展开或吃掉首行换行
              if (curTab === 'chat') {
                var newTa = pane.querySelector('#dk-chat-input')
                if (newTa) { newTa.value = state.chatText || ''; state._chatTextDirty = false }
                var newSq = pane.querySelector('#dk-chat-side-q')
                if (newSq) newSq.value = state.chatSideQ || ''
                var newTq = pane.querySelector('#dk-target-search')
                if (newTq) newTq.value = state.targetQ || ''
              } else if (curTab === 'mute') {
                var newMq = pane.querySelector('#dk-member-q')
                if (newMq) newMq.value = state.memberQ || ''
              } else if (curTab === 'roster' || curTab === 'send') {
                var newRq = pane.querySelector('#dk-roster-q')
                if (newRq) newRq.value = state.rosterQ || ''
              }
            } else {
              paneRebuilt = false
            }
          }
          // 底部状态行 + 登记群（只初始化一次，保输入框焦点与草稿；成功提交与切号时由 syncFooterInputs 同步清空）
          if (!footerHost.__init) {
            footerHost.__init = true
            footerHost.innerHTML = '<div class="dk-status-slot"></div>' + bindBarHtml
            footerHost.addEventListener('click', function (e) {
              var bdBtn = e.target && e.target.closest ? e.target.closest('#dk-bind') : null
              if (!bdBtn) return
              state.bindGid = (footerHost.querySelector('#dk-bindgid') || {}).value || ''
              state.bindName = (footerHost.querySelector('#dk-bindname') || {}).value || ''
              doBind()
            })
          }
          var stSlot = footerHost.querySelector('.dk-status-slot')
          if (stSlot && stSlot.__html !== status) { stSlot.innerHTML = status; stSlot.__html = status }
          b.setAttribute('data-tab', curTab)
          b.scrollTop = (prevTab === curTab) ? _keepTop : (pane.__scrollTop || 0)
        } else {
          // 回退开关 localStorage['qqs-dock-pane']==='0'：退回整块重画
          b.innerHTML = tabs + body + status + bindBarHtml
          b.setAttribute('data-tab', curTab)
          if (_keepTop) b.scrollTop = _keepTop
          _activePane = b
          if (curTab === 'chat') {
            var fbTa = b.querySelector('#dk-chat-input')
            if (fbTa) { fbTa.value = state.chatText || ''; state._chatTextDirty = false }
          }
          if (curTab.indexOf('ext:') === 0) {
            try {
              var extHostFb = b.querySelector('#qqs-dock-ext-host')
              if (extHostFb) mountDockCard(extHostFb, curTab.slice(4))
            } catch (e) { /* 扩展崩了不该影响面板 */ }
          }
        }
        if (paneRebuilt || !usePanes) bindBodyEvents()
        bindPanelDrag()
        if (state.tab === 'send') applyTargetFilter(_activePane || panel, state)
        if (state.tab === 'chat') {
          // 目标变更校验：若当前 chatItems 不属于当前目标，立即作废待下方 loadChat(true) 重拉
          if (state.chatPeerKey && state.chatPeerKey !== curChatPeerKey()) invalidateChat()
          // 激活 chat pane 时同步发送控件可用态/按钮文案与程序化改写过的草稿（不冲掉用户未发输入）
          setSending(state._chatSending, state._chatSendLabel)
          if (state._chatTextDirty) {
            renderChatInput()
          } else {
            var cntEl = qPane('#dk-chat-cnt')
            var curTa = qPane('#dk-chat-input')
            if (cntEl && curTa) cntEl.textContent = (curTa.value || '').length + '/2000'
          }
          var cboxNow = qPane('#dk-chat-box')
          var sameRenderedPeer = !!(cboxNow && cboxNow.__chatKey && cboxNow.__chatKey === curChatPeerKey())
          var restoreReadingTop = paneActivated && !state._chatWantBottom && sameRenderedPeer && _activePane && _activePane.__chatAtBottom === false && typeof _activePane.__chatSavedTop === 'number'
            ? _activePane.__chatSavedTop
            : null
          if (paneActivated && _activePane) {
            delete _activePane.__chatSavedTop
            delete _activePane.__chatAtBottom
          }
          if (paneRebuilt || !usePanes || !cboxNow || state._chatDirty || cboxNow.__chatVer !== state._chatVer || cboxNow.__chatKey !== curChatPeerKey()) {
            if (restoreReadingTop != null && !paneRebuilt && usePanes && state.chatItems && state.chatItems.length > 0) {
              renderChatList(null, { keepTop: restoreReadingTop })
            } else {
              renderChatList()
            }
          } else if (restoreReadingTop != null && cboxNow) {
            cboxNow.scrollTop = Math.min(restoreReadingTop, Math.max(0, cboxNow.scrollHeight - cboxNow.clientHeight))
            syncJumpLatest(cboxNow)
          }
          if (typeof renderChatSide === 'function') renderChatSide()
        }
        if (state.tab === 'join') renderJoinList()
        if (state.tab === 'mute') {
          if ((state.hammerSub || 'mute') === 'kick') {
            // 首次进踢人页：先查一次登录状态（qunLogged 为 null 表示还没查过，查完会被置成 true/false，不会循环）
            if (state.qunLogged === null) loadQunStatus(true)
            renderQunMemberList()
          } else {
            renderMemberList(); renderMuteList()
          }
        }
        if (state.tab === 'roster' || state.tab === 'send') {
          renderRosterList()
          if (paneRebuilt || !usePanes) bindRosterEvents()
          loadHubState()
          loadBroadcastTasks(false, true)
        }
        // 📝 卡片: 必须在 paintBody 内绑定(2026-09-10 修复: 原在 tab 点击处先 bind 后 paintBody,
        // 绑的是即将被替换的旧 DOM → 发送/存为事件无反应、预览不渲染)
        if (state.tab === 'card' && (paneRebuilt || !usePanes)) bindCardEvents()
        if (state.tab === 'session' && (paneRebuilt || !usePanes)) bindLocalModel()   // ⚠️ 只绑定: 加载由切 tab 时触发(防重绘循环)
        // 📤 广播子页: 绑定群发按钮 + 刷新任务列表(任务列表静默拉取, 不重绘 → 防死循环)
        if (state.tab === 'broadcast') {
          if (paneRebuilt || !usePanes) bindBroadcastEvents()
          else syncBroadcastTasksDom()
          loadBroadcastTasks(false, true)
          startBroadcastAdvance()
        }
        if (state.tab === 'roster' && !paneRebuilt && usePanes) syncBroadcastTasksDom()
        // 分组(host 持久化, 与 AI 共用): 进选目标/广播页时拉一次, 保证多浏览器与 AI 侧看到的是同一份
        // ★ 2026-12-13：原来每次重绘都拉，且拉完必重绘 → 无限循环（手机上表现为「一滑就弹回顶部」）
        if (state.tab === 'roster' || state.tab === 'broadcast') {
          var _tgKey = (state.ns || '') + '|' + state.tab
          if (state._tgPullKey !== _tgKey || Date.now() - (state._tgPullAt || 0) > 30000) { state._tgPullKey = _tgKey; state._tgPullAt = Date.now(); loadTgGroupsFromHost() }
        }
        // 注: 📤 群发子标签栏的点击绑定由上面 bindBodyEvents() 统一处理(它含 [data-subtab])
        // 首次进入聊天 tab 自动拉最新一页
        if (state.tab === 'chat' && !state.chatItems.length && !state.chatBusy) loadChat(true)
        setTimeout(layoutPanel, 0)
      }
      // ── 🔨 锤子 · 踢人（2026-10-02 主人定）──
      //   登录态与 AI **共享**：两边读写同一个 {dataRoot}/qun-cookie.json，
      //   所以面板登录完 AI 立刻能用、AI 登录完面板也立刻显示已登录。
      // ── 🔨 锤子 · 自动撤回（2026-10-20 主人定）──
      function hammerAutoRecallHtml() {
        var kinds = [['text', '文本'], ['image', '图片'], ['voice', '语音'], ['video', '视频'], ['file', '文件']]
        var box = kinds.map(function (k) {
          return '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-sm,12px)"><input type="checkbox" id="dk-ar-k-' + k[0] + '"' + (state.arKinds.indexOf(k[0]) >= 0 ? ' checked' : '') + '> ' + k[1] + '</label>'
        }).join('')
        return '<div class="dk-row" style="gap:8px;flex-wrap:wrap">'
          + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-sm,12px)"><input type="checkbox" id="dk-ar-on"' + (state.arOn ? ' checked' : '') + '> 启用自动撤回</label>'
          + '<span style="font-size:var(--qqs-fs-sm,12px);color:#666">命中后:</span>'
          + '<select id="dk-ar-mode" style="font-size:var(--qqs-fs-sm,12px);padding:2px 4px">'
          + '<option value="keep"' + (state.arMode !== 'drop' ? ' selected' : '') + '>仍进 AI（只撤回聊天记录）</option>'
          + '<option value="drop"' + (state.arMode === 'drop' ? ' selected' : '') + '>直接吞掉（AI 也不看）</option>'
          + '</select>'
          + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--qqs-fs-sm,12px)" title="只记日志, 不真撤"><input type="checkbox" id="dk-ar-dry"' + (state.arDry ? ' checked' : '') + '> 演练</label>'
          + '</div>'
          + '<div style="font-weight:700;font-size:var(--qqs-fs-md,13px);margin:8px 0 4px">① 关键词（一行一个，命中任一即撤）</div>'
          + '<textarea id="dk-ar-kws" rows="4" style="width:100%;box-sizing:border-box;font-size:var(--qqs-fs-sm,12px);padding:6px;border:1px solid #e2d9ff;border-radius:6px" placeholder="例如：加我微信">' + esc(state.arKws || '') + '</textarea>'
          + '<div style="font-weight:700;font-size:var(--qqs-fs-md,13px);margin:8px 0 4px">② 按附件类型（勾上=这类消息直接被撤）</div>'
          + '<div class="dk-row" style="gap:10px;flex-wrap:wrap">' + box + '</div>'
          + '<div class="dk-row" style="gap:8px;margin-top:8px;align-items:center">'
          + '<span style="font-size:var(--qqs-fs-sm,12px);color:#666">顺带禁言 <input type="number" id="dk-ar-mute" min="0" value="' + (state.arMute || 0) + '" style="width:64px;font-size:var(--qqs-fs-sm,12px);padding:2px 4px"> 秒（0=不禁言）</span>'
          + '<button class="dk-btn ok" id="dk-ar-save" style="margin-left:auto">💾 保存</button>'
          + '</div>'
          + '<div class="dk-msg" style="line-height:1.5;color:#888">执行点在「入站扩展之后」：选"仍进 AI"=扩展与 AI 都照常收到、只是聊天记录里消失；选"直接吞掉"=扩展照常执行、但这条不进 AI。机器人需为群管理员，且官方撤回窗口只有 2 分钟。</div>'
          + '<div class="dk-msg" id="dk-ar-hint" style="color:#2f9e44">' + esc(state.arMsg || '') + '</div>'
      }
      /** 「官方踢人」里显示的目标群名字（拿不到名字就显示 openid 前缀） */
      function apiKickGroupLabel() {
        var gid = state.gid || state.apiKickGid || ''
        if (!gid) return '（未选群，先在「禁言」页选一个）'
        var hit = (state.groups || []).filter(function (g) {
          return (g.gid || g.group_openid || '') === gid
        })[0]
        var nm = hit ? (hit.group_name || hit.name || '') : ''
        return nm ? (nm + ' · ' + String(gid).slice(0, 10) + '…') : (String(gid).slice(0, 16) + '…')
      }

      /**
       * 🥾 官方踢人（2026-11-17）
       *
       * **复用「禁言」页那份成员名单**（本地台账，有名字），照它的样式一行一个人，
       * 点「踢」立刻生效 —— 不用手打 openid。
       *
       * 和左边「群成员信息」的分工：
       *   · 那边走 QQ 群官网（扫码），能在**群里拉全量**、能看到 QQ 号/头衔
       *   · 这边走机器人自己的官方接口（不用扫码），但名单只有**台账里见过的**人
       */
      function hammerApiKickHtml() {
        var out = '<div class="dk-msg" style="line-height:1.6">'
          + '走<b>机器人自己的官方接口</b>（批量移除，一次 ≤20），<b>不用扫码</b>。'
          + '名单是<b>台账里见过的人</b>（发过言 / 入过群）；要全量名单和 QQ 号，去「群成员信息」扫码拉。'
          + '</div>'
        out += '<div class="dk-row" style="gap:6px;align-items:center">'
          + '<span style="font-size:var(--qqs-fs-sm,12px);color:#666">目标群:</span>'
          + '<span style="font-size:var(--qqs-fs-md,13px);font-weight:600">' + esc(apiKickGroupLabel()) + '</span>'
          + '<span style="flex:1"></span>'
          + '<input class="qqs-txt" id="dk-apikick-kw" placeholder="🔍 名字或 openid（留空=全部，' + ((state.members || []).length) + ' 人）" '
          + 'value="' + esc(state.apiKickKw || '') + '" style="width:250px">'
          + '<button class="dk-btn" id="dk-apikick-refresh">🔄 刷新名单</button>'
          + '</div>'
        out += '<div class="dk-list" id="dk-apikick-list"></div>'
        out += '<div class="dk-msg" id="dk-apikick-msg" style="flex:1;line-height:1.5;color:#2f9e44">' + esc(state.apiKickMsg || '') + '</div>'
        out += '<details' + (state.apiKickOpen || String(state.apiKickIds || '').trim() ? ' open' : '') + ' style="margin-top:6px">'
          + '<summary style="cursor:pointer;font-size:var(--qqs-fs-sm,12px);color:#666">'
          + '批量踢（点上面的「➕ 加入」会自动追加到这里）'
          + (String(state.apiKickIds || '').trim() ? ' · <b style="color:#d6336c">已选 '
            + String(state.apiKickIds || '').split(/[\s,，、]+/).filter(Boolean).length + ' 个</b>' : '')
          + '</summary>'
          + '<textarea class="qqs-txt" id="dk-apikick-ids" placeholder="每行一个 member_openid，或用空格/逗号分隔（最多 20 个）" '
          + 'style="width:100%;min-height:64px;font-size:var(--qqs-fs-sm,12px);margin:4px 0">' + esc(state.apiKickIds || '') + '</textarea>'
          + '<div class="dk-row" style="gap:6px;align-items:center">'
          + '<button class="dk-btn no" id="dk-apikick-go"' + (state.apiKickBusy ? ' disabled' : '') + '>'
          + (state.apiKickBusy ? '⏳ 提交中…' : '🥾 批量移除') + '</button>'
          + '<button class="dk-btn" id="dk-apikick-clear">清空</button>'
          + '</div>'
          + '</details>'
        out += '<div class="dk-msg" style="color:#888;line-height:1.5">'
          + '常见报错：<b>40103011</b> 机器人关了「移除群成员」→ 去 QQ 开放平台 WEB 管理端打开；'
          + '<b>40103012</b> 群主关了操作权限 → 让群主在群设置里给机器人打开。'
          + '</div>'
        return out
      }

      /** 渲染「官方踢人」的成员列表（照 renderMemberList 的样式，一行一个人 + 一个加入按钮） */
      function renderApiKickList() {
        var box = panel.querySelector('#dk-apikick-list')
        if (!box) return
        if (state.members === null) { box.innerHTML = stateBox('loading', { v1Text: '加载中…' }); return }
        if (state.membersErrObj) {
          box.innerHTML = errStateBox(state.membersErrObj, 'group/members_local', '加载成员列表失败')
          return
        }
        if (state.members.length === 0) {
          box.innerHTML = stateBox('empty', { icon: '👥', title: '名单是空的', sub: '群友发言 / 入群后自动出现（官方成员列表未开放）', v1Text: '名单是空的 —— 群友发言 / 入群后自动出现（官方成员列表未开放）' })
          return
        }
        // 搜索过滤（2026-11-17 主人要求：像「群成员信息」那样能搜）
        //   本地名单是前端过滤就够——数据量就几十条，没必要走后端
        var kw = String(state.apiKickKw || '').trim().toLowerCase()
        var list = kw
          ? state.members.filter(function (m) {
            return (String(m.name || '') + ' ' + String(m.mid || '')).toLowerCase().indexOf(kw) >= 0
          })
          : state.members
        if (list.length === 0) {
          box.innerHTML = '<div class="dk-empty">没有匹配「' + esc(state.apiKickKw) + '」的成员</div>'
          return
        }
        box.innerHTML = list.map(function (m) {
          var added = String(state.apiKickIds || '').indexOf(m.mid) >= 0
          return '<div class="dk-item">'
            + '<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'
            + esc(m.name || '(未知名)') + ' · ' + esc(String(m.mid).slice(0, 10)) + '…</span>'
            + '<button class="dk-btn' + (added ? ' ok' : '') + '" data-addmid="' + esc(m.mid) + '" title="把 openid 追加到下面的批量框">'
            + (added ? '✓ 已加' : '➕ 加入') + '</button>'
            + '</div>'
        }).join('')
        box.querySelectorAll('button[data-addmid]').forEach(function (btn) {
          btn.onclick = function () { addToKickBatch(btn.getAttribute('data-addmid')) }
        })
      }

      /**
       * 把一个人的 openid 追加到下方「批量踢」文本框（2026-11-17 主人要求）
       *
       * 只追加、不执行 —— 攒够了再点「批量移除」。
       * 已经在框里的不重复加（按钮会变成 ✓ 已加）。
       * 顺手把 <details> 展开，让人看得见自己在往哪加。
       */
      function addToKickBatch(mid) {
        var id = String(mid || '').trim()
        if (!id) return
        var cur = String(state.apiKickIds || '')
        var exists = cur.split(/[\s,，、]+/).filter(Boolean).indexOf(id) >= 0
        if (!exists) {
          state.apiKickIds = (cur && !/\n$/.test(cur) ? cur + '\n' : cur) + id
        }
        state.apiKickOpen = true          // 展开批量框
        state.apiKickMsg = '已加入 1 个'; // 轻微反馈（会显示在列表下方）
        paintBodyNow()
        // 展开后把光标放到文本框末尾
        var ta = document.getElementById('dk-apikick-ids')
        if (ta) {
          ta.focus()
          try { ta.setSelectionRange(ta.value.length, ta.value.length) } catch (e) { /* ignore */ }
        }
      }

      function hammerKickHtml() {
        if (state.qunLogged !== true) {
          var h = '<div class="dk-msg">踢人需要先登录 QQ 群管理（扫码一次，之后长期免扫；登录态与 AI 共享）。</div>'
          h += '<div class="dk-row" style="gap:6px;align-items:center">'
            + '<button class="dk-btn ok" id="dk-qun-login"' + (state.qunBusy ? ' disabled' : '') + '>'
            + (state.qunBusy ? '⏳ 处理中…' : '📱 刷新二维码') + '</button>'
            + '<button class="dk-btn" id="dk-qun-status">🔄 查登录状态</button>'
            + '</div>'
          if (state.qunQr) {
            h += '<div class="dk-row" style="justify-content:center;margin:8px 0">'
              + '<img src="api/qqbot-settings/qun-qr?t=' + Date.now() + (state.ns ? '&ns=' + encodeURIComponent(state.ns) : '') + '" alt="二维码" '
              + 'style="width:230px;height:230px;border:1px solid #e2d9ff;border-radius:8px;background:#fff;object-fit:contain">'
              + '</div>'
              + '<div class="dk-msg" style="text-align:center">用手机 QQ「扫一扫」，摄像头对着<b>这块屏幕</b>扫'
              + '（腾讯只认摄像头；相册 / 长按识别会被拒）</div>'
          }
          if (state.qunMsg) h += '<div class="dk-msg">' + esc(state.qunMsg) + '</div>'
          return h
        }
        var groups = state.qunGroups || []
        var opts = groups.map(function (g) {
          return '<option value="' + esc(g.gc) + '"' + (g.gc === state.qunGc ? ' selected' : '') + '>'
            + esc(g.gn || g.gc) + '（' + esc(g.role || '') + '）</option>'
        }).join('')
        var out = '<div class="dk-row" style="gap:6px;flex-wrap:wrap;align-items:center">'
          + '<span style="font-size:var(--qqs-fs-sm,12px);color:#666">群:</span>'
          + '<select class="qqs-sel" id="dk-qun-gc" style="min-width:200px">' + (opts || '<option value="">（没有可管理的群）</option>') + '</select>'
          + '<input class="qqs-txt" id="dk-qun-kw" placeholder="uin 或昵称（留空=全量）" value="' + esc(state.qunKw || '') + '" style="width:170px">'
          + '<button class="dk-btn" id="dk-qun-search">🔍 搜索成员</button>'
          + '<button class="dk-btn no" id="dk-qun-logout" title="清掉本地凭据（下次要重新扫码）">🚪 退出登录</button>'
          + '</div>'
        out += '<div class="dk-msg">✅ 已登录 uin=' + esc(state.qunUin || '?')
          + (state.qunCount ? ' · 该群共 ' + state.qunCount + ' 人' : '') + '</div>'
        out += '<div class="dk-list" id="dk-qun-member-list"></div>'
        return out
      }
      function renderQunMemberList() {
        var box = qPane('#dk-qun-member-list')
        if (!box) return
        if (!box.__qunDelegated) {
          box.__qunDelegated = true
          box.addEventListener('click', function (e) {
            var btn = e.target && e.target.closest ? e.target.closest('button[data-kick]') : null
            if (!btn) return
            var uin = btn.getAttribute('data-kick')
            var nick = btn.getAttribute('data-knick') || uin
            if (!window.confirm('确定把「' + nick + '」(uin ' + uin + ') 移出群 ' + state.qunGc + ' ？')) return
            doQunKick([uin])
          })
        }
        var ms = state.qunMembers || []
        if (state.qunLoading) { clearVlist(box); box.__isMorph = false; box.innerHTML = stateBox('loading', { v1Text: '加载中…' }); return }
        if (state.qunMembersErrObj) {
          clearVlist(box); box.__isMorph = false
          box.innerHTML = errStateBox(state.qunMembersErrObj, 'qun/members', state.qunMsg || '加载失败')
          return
        }
        if (!ms.length) {
          clearVlist(box); box.__isMorph = false
          box.innerHTML = stateBox('empty', { icon: '🔍', title: '还没有成员数据', sub: '点「🔍 搜索成员」拉取当前群成员', v1Text: '还没有成员数据 —— 点「🔍 搜索成员」拉取' })
          return
        }
        var rowHtml = function (m) {
          return '<div style="display:flex;align-items:center;gap:8px;padding:4px 2px;border-bottom:1px solid #f0ebff;width:100%;box-sizing:border-box">'
            + '<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(m.nick || '(无昵称)') + '</span>'
            + '<span style="flex:none;font-family:monospace;font-size:var(--qqs-fs-xs,11px);color:#888">' + esc(m.uin) + '</span>'
            + '<button class="dk-btn no" style="flex:none" data-kick="' + esc(m.uin) + '" data-knick="' + esc(m.nick || '') + '">👢 踢</button>'
            + '</div>'
        }
        if (ms.length > 200) {
          vlist(box, ms, memberRowH(), rowHtml)
        } else {
          clearVlist(box)
          morphList(box, ms, function (m) { return m.uin }, rowHtml)
        }
      }
      function loadQunStatus(repaint) {
        // ★ 4.4（第三版修正）：**记下请求发起时的 ns**，回调里校验 ——
        //   快切账号 A→B 时，A 的慢响应会把 B 的登录态/群列表盖脏。
        var reqNs = state.ns
        api('qun/status', nsQ()).then(function (d) {
          if (state.ns !== reqNs) return   // 已切到别的账号 → 丢弃这次结果
          state.qunLogged = !!(d && d.logged)
          if (d && d.uin) state.qunUin = d.uin
          if (d && d.groups && d.groups.length) {
            state.qunGroups = d.groups
            var has = d.groups.some(function (g) { return g.gc === state.qunGc })
            if (!state.qunGc || !has) state.qunGc = d.groups[0].gc
          }
          if (repaint) paintBody()
        }).catch(function () { if (state.ns !== reqNs) return; state.qunLogged = false; if (repaint) paintBody() })
      }
      function doQunLogin() {
        var reqNs = state.ns
        state.qunBusy = true; state.qunMsg = ''
        paintBody()
        apiPost('qun/login', nsBody({})).then(function (d) {
          if (state.ns !== reqNs) return
          state.qunBusy = false
          if (d && d.logged) {
            state.qunLogged = true; state.qunUin = d.uin || ''
            state.qunMsg = '✅ 已登录（免扫码）'
            loadQunStatus(false); paintBody()
            return
          }
          state.qunQr = !!(d && d.needScan)
          state.qunQrNs = state.qunQr ? (reqNs || '') : ''
          state.qunMsg = (d && d.msg) || (state.qunQr ? '' : '没能生成二维码')
          paintBody()
          if (state.qunQr) startQunPoll()
        }).catch(function (e) { if (state.ns !== reqNs) return; state.qunBusy = false; state.qunMsg = '异常: ' + e.message; paintBody() })
      }
      function startQunPoll() {
        var pollNs = state.ns || ''
        if (qqsTicker.has('dock:qun-poll') && _qunPollNs === pollNs) return
        qqsTicker.remove('dock:qun-poll')
        _qunPollNs = pollNs
        qqsTicker.add('dock:qun-poll', 2500, function () {
          // ★ 4.4：账号已切走 → 立刻停轮询（否则 A 的扫码结果写进 B 的状态）
          if ((state.ns || '') !== pollNs || !state.qunQr) {
            qqsTicker.remove('dock:qun-poll')
            if (_qunPollNs === pollNs) _qunPollNs = ''
            return Promise.resolve()
          }
          return api('qun/poll', nsQ()).then(function (d) {
            if ((state.ns || '') !== pollNs) return
            if (d && d.logged) {
              qqsTicker.remove('dock:qun-poll')
              if (_qunPollNs === pollNs) _qunPollNs = ''
              state.qunLogged = true; state.qunUin = d.uin || ''
              state.qunQr = false; state.qunQrNs = ''; state.qunMsg = '✅ 登录成功'
              loadQunStatus(false); paintBody()
            }
          }).catch(function () { /* ignore */ })
        }, function () { return open && state.tab === 'mute' && state.hammerSub === 'kick' && state.qunQr && (state.ns || '') === pollNs })
      }
      /**
       * 🥾 官方踢人的提交（2026-11-17）
       *
       * 和 doQunKick 的区别：这个走机器人自己的 appId+appSecret，不用扫码；
       * 只认 openid；错误码 40103011/40103012 是"开关没开"，直接说去哪开。
       *
       * `directIds` 给了就直接踢这些（列表里的「踢」按钮用），
       * 不给就读文本框（批量粘贴用）。
       */
      function doApiKick(directIds) {
        var ids
        var raw = ''
        if (Array.isArray(directIds) && directIds.length) {
          ids = directIds.map(function (s) { return String(s).trim() }).filter(Boolean)
        } else {
          var ta = document.getElementById('dk-apikick-ids')
          raw = ta && ta.value ? ta.value : ''
          ids = raw.split(/[\s,，、]+/).map(function (s) { return s.trim() }).filter(Boolean)
        }
        var gid = state.gid || state.apiKickGid || ''
        if (raw) state.apiKickIds = raw
        state.apiKickGid = gid
        if (!gid) { state.apiKickMsg = '❌ 先选一个目标群'; paintBody(); return }
        if (!ids.length) { state.apiKickMsg = '❌ 请填至少一个 member_openid'; paintBody(); return }
        if (ids.length > 20) { state.apiKickMsg = '❌ 一次最多 20 个，你给了 ' + ids.length + ' 个'; paintBody(); return }
        state.apiKickBusy = ids.length === 1 ? ids[0] : true
        state.apiKickMsg = '正在提交…'
        paintBody()
        // ★ 必须带 ns —— 面板可能操作第二个实例的群，后端按 ns 解析实例取凭据
        //   （不带的话会固定用第一个实例，第二个实例的群永远踢不动）
        apiPost('qun/api-kick', { gid: gid, openids: ids, ns: state.ns || '' }).then(function (d) {
          state.apiKickBusy = false
          if (d && d.ok) {
            state.apiKickMsg = '✅ ' + ((d && d.msg) || '已提交') + '（共 ' + ids.length + ' 个）'
            if (raw) state.apiKickIds = ''
            // 踢掉的人从本地列表里移除，免得看着还在
            var gone = {}
            ids.forEach(function (x) { gone[x] = 1 })
            if (Array.isArray(state.members)) {
              state.members = state.members.filter(function (m) { return !gone[m.mid] })
            }
          } else {
            var e = (d && d.error) || '未知错误'
            var c = (d && d.code) ? ' [' + d.code + ']' : ''
            state.apiKickMsg = '❌ ' + e + c
          }
          paintBody()
        }).catch(function (e) {
          state.apiKickBusy = false
          state.apiKickMsg = '❌ 异常: ' + e.message
          paintBody()
        })
      }

      function doQunKick(uins) {
        state.qunMsg = '正在踢…'
        paintBody()
        apiPost('qun/kick', nsBody({ gc: state.qunGc, uins: uins })).then(function (d) {
          var rs = (d && d.results) || []
          state.qunMsg = (d && d.msg ? d.msg : '完成') + '：' + rs.map(function (x) {
            return x.uin + (x.ec === 0 ? ' ✅' : ' ❌' + x.msg)
          }).join('；')
          loadQunMembers()
        }).catch(function (e) { state.qunMsg = '踢人异常: ' + e.message; paintBody() })
      }
      function loadQunMembers(force) {
        if (!state.qunGc) { state.qunMsg = '先选一个群'; paintBody(); return }
        var reqSeq = ++_qunMemReqSeq
        var reqNs = state.ns || ''
        var reqGc = state.qunGc
        state.qunLoading = true
        state.qunMembersErrObj = null
        paintBody()
        // ⚠️ api(path, q) 的 q 是**字符串 query**，不是对象（传对象会变成 ?[object Object]）
        var qs = 'gc=' + encodeURIComponent(reqGc) + '&q=' + encodeURIComponent(state.qunKw || '') + (reqNs ? '&ns=' + encodeURIComponent(reqNs) : '')
        apiR('qun/members', qs, force ? { ttl: 0 } : undefined).then(function (r) {
          if (reqSeq !== _qunMemReqSeq || (state.ns || '') !== reqNs || state.qunGc !== reqGc) return
          state.qunLoading = false
          var d = r.data
          if (!r.ok || !d || d.ok === false) {
            state.qunMembersErrObj = !r.ok ? r : bizErrObj(d, '加载失败', 'qun/members')
            state.qunMembers = []
            state.qunMsg = !r.ok
              ? (r.err === 'network' ? '网络错误' : r.err === 'auth' ? '登录状态已失效' : ('加载失败（HTTP ' + r.status + '）'))
              : ((d && (d.error || d.msg)) || '加载失败')
            paintBody()
            return
          }
          state.qunMembersErrObj = null
          state.qunMembers = d.members || []
          state.qunCount = d.count || 0
          state.qunMsg = '共拉取 ' + state.qunMembers.length + ' 人' + (d.note ? '（' + d.note + '）' : '')
          paintBody()
        }).catch(function (e) {
          if (reqSeq !== _qunMemReqSeq || (state.ns || '') !== reqNs || state.qunGc !== reqGc) return
          state.qunLoading = false; state.qunMsg = '异常: ' + e.message; paintBody()
        })
      }

      // ── 🧩 单会话工具精简（需求 A 正式版）：跟「📝 群守则」同款保护（就绪锁 / 序号 / 写链 / 草稿）──
      var tlLoadSeq = 0
      var tlWriteSeq = 0
      var tlEditVer = 0
      function tlDraftOf(key, ns) {
        var d = state.tlDraft
        return (d && d.key === key && d.ns === ns) ? d : null
      }
      function setTlHint(text, isErr) {
        var h = panel ? panel.querySelector('#dk-tl-hint') : null
        if (h) { h.style.color = isErr ? '#c23131' : '#2f9e44'; h.textContent = text }
      }
      function tlSnap(key, ns) {
        var modeSel = panel ? panel.querySelector('input[name="dk-tl-mode"]:checked') : null
        var toneSel = panel ? panel.querySelector('input[name="dk-tl-tone"]:checked') : null
        var scopeSel = panel ? panel.querySelector('input[name="dk-tl-scope"]:checked') : null
        var baseEl = panel ? panel.querySelector('#dk-tl-base') : null
        return {
          key: key, ns: ns,
          mode: modeSel ? modeSel.value : 'follow',
          tone: toneSel ? toneSel.value : 'minimal',
          toneScope: (scopeSel && scopeSel.value === 'full') ? 'full' : 'guidance',
          injectBaseTone: baseEl ? !!baseEl.checked : true,
        }
      }
      function rememberTlDraft() {
        var key = curSessionKeyForSp(); var ns = curNsForSp()
        if (!key) return
        var st = state.sessionSlim
        if (!(st && st.key === key && st.ns === ns && st.loaded)) return   // ★ 复审修：读到之前不写草稿（占位默认值会盖掉远端真值）
        tlEditVer += 1
        state.tlDraft = tlSnap(key, ns)
      }
      function applyTlModeEnabled() {
        if (!panel) return
        var sel = panel.querySelector('input[name="dk-tl-mode"]:checked')
        var follow = !sel || sel.value === 'follow' || sel.value === 'off'
        Array.prototype.forEach.call(panel.querySelectorAll('input[name="dk-tl-tone"]'), function (r) { r.disabled = follow })
        Array.prototype.forEach.call(panel.querySelectorAll('input[name="dk-tl-scope"]'), function (r) { r.disabled = follow })
        var b = panel.querySelector('#dk-tl-base'); if (b) b.disabled = follow
      }
      function syncSessionSlimDom() {
        if (!panel || !open || state.tab !== 'session' || (state.stTab || 'lm') !== 'tl') return
        var key = curSessionKeyForSp(); var nsNow = curNsForSp()
        var st = (state.sessionSlim && state.sessionSlim.key === key && state.sessionSlim.ns === nsNow) ? state.sessionSlim : null
        var ch = (st && st.choice) || null
        var draft = tlDraftOf(key, nsNow)
        var mode = draft ? draft.mode : (!ch ? 'follow' : (ch.enabled === false ? 'off' : 'custom'))
        var tone = draft ? draft.tone : (ch && ch.tone ? ch.tone : 'minimal')
        var scope = draft ? draft.toneScope : (ch && ch.toneScope === 'full' ? 'full' : 'guidance')
        var base = draft ? draft.injectBaseTone : (ch ? ch.injectBaseTone !== false : true)
        Array.prototype.forEach.call(panel.querySelectorAll('input[name="dk-tl-mode"]'), function (r) { r.checked = (r.value === mode) })
        Array.prototype.forEach.call(panel.querySelectorAll('input[name="dk-tl-tone"]'), function (r) { r.checked = (r.value === tone) })
        Array.prototype.forEach.call(panel.querySelectorAll('input[name="dk-tl-scope"]'), function (r) { r.checked = (r.value === scope) })
        var b = panel.querySelector('#dk-tl-base'); if (b) b.checked = !!base
        var sb = panel.querySelector('#dk-tl-save')
        if (sb) sb.disabled = !(st && st.loaded) || st.available === false
        var clr = panel.querySelector('#dk-tl-clear')
        if (clr) clr.disabled = !(st && st.loaded) || st.available === false
        var ld = panel.querySelector('#dk-tl-loading'); if (ld) ld.style.display = (st && st.loaded) ? 'none' : 'block'
        var uv = panel.querySelector('#dk-tl-unavail'); if (uv) uv.style.display = (st && st.loaded && st.available === false) ? 'block' : 'none'
        applyTlModeEnabled()
      }
      function loadSessionSlim() {
        var key = curSessionKeyForSp(); var reqNs = curNsForSp()
        var lSeq = ++tlLoadSeq; var wSnap = tlWriteSeq
        if (!key) {
          state.sessionSlim = null
          setTlHint('✗ 当前会话不是 QQ 会话', true)
          syncSessionSlimDom()
          return
        }
        var q = 'ns=' + encodeURIComponent(reqNs) + '&sessionKey=' + encodeURIComponent(key)
        var chainKey = reqNs + '|' + key
        var pending = spWriteChains[chainKey] || Promise.resolve()
        pending.catch(function () {}).then(function () {
          if (lSeq !== tlLoadSeq || wSnap !== tlWriteSeq || curSessionKeyForSp() !== key || curNsForSp() !== reqNs) return
          return api('session-slim', q).then(function (d) {
            if (lSeq !== tlLoadSeq || wSnap !== tlWriteSeq || curSessionKeyForSp() !== key || curNsForSp() !== reqNs) return
            if (!d || d.error) {
              state.sessionSlim = null
              setTlHint('✗ 读取失败: ' + ((d && d.error) || '未知错误'), true)
              var sbErr = panel ? panel.querySelector('#dk-tl-save') : null
              if (sbErr) sbErr.disabled = true
              var clrErr = panel ? panel.querySelector('#dk-tl-clear') : null
              if (clrErr) clrErr.disabled = true
              var ldErr = panel ? panel.querySelector('#dk-tl-loading') : null
              if (ldErr) ldErr.style.display = 'none'
              return
            }
            state.sessionSlim = { key: key, ns: reqNs, loaded: true, choice: d.choice || null, available: d.available !== false }
            if (d.available === false) setTlHint('✗ 该实例没有可用的 appId / ns，无法保存', true)
            syncSessionSlimDom()
          })
        }).catch(function () {
          if (lSeq !== tlLoadSeq || wSnap !== tlWriteSeq || curSessionKeyForSp() !== key || curNsForSp() !== reqNs) return
          state.sessionSlim = null
          setTlHint('✗ 网络错误', true)
          syncSessionSlimDom()
        })
      }
      function saveSessionSlim() {
        var key = curSessionKeyForSp(); var reqNs = curNsForSp()
        if (!key) { setTlHint('✗ 当前会话不是 QQ 会话', true); return }
        var st = state.sessionSlim
        if (!(st && st.key === key && st.ns === reqNs && st.loaded)) { setTlHint('✗ 还没读到本会话配置，稍等或重进页签', true); return }
        if (st.available === false) { setTlHint('✗ 该实例没有 appId / ns，无法保存', true); return }
        var snap = tlSnap(key, reqNs)
        if (snap.mode === 'follow') { clearSessionSlim(); return }
        var choice = { enabled: snap.mode === 'custom', tone: snap.tone, toneScope: snap.toneScope, injectBaseTone: snap.injectBaseTone }
        var snapVer = tlEditVer
        var wSeq = ++tlWriteSeq; tlLoadSeq += 1
        setTlHint('保存中…', false)
        enqueueSpWrite(reqNs + '|' + key, function () {
          return apiPost('session-slim', { ns: reqNs, sessionKey: key, choice: choice }).then(function (d) {
            if (wSeq !== tlWriteSeq || curSessionKeyForSp() !== key || curNsForSp() !== reqNs) return
            if (!d || !d.ok) { setTlHint('✗ 保存失败' + (d && d.error ? ': ' + d.error : ''), true); return }
            state.sessionSlim = { key: key, ns: reqNs, loaded: true, choice: d.choice || choice, available: true }
            var edited = (tlEditVer !== snapVer)
            if (!edited) state.tlDraft = null   // ★ 复审修：写期间又改过 ⇒ 保留新草稿
            syncSessionSlimDom()
            setTlHint(edited ? '✓ 已保存（新改动未保存）' : '✓ 已保存（新会话生效）', false)
          })
        }).catch(function () {
          if (wSeq !== tlWriteSeq || curSessionKeyForSp() !== key || curNsForSp() !== reqNs) return
          setTlHint('✗ 网络错误', true)
        })
      }
      function clearSessionSlim() {
        var key = curSessionKeyForSp(); var reqNs = curNsForSp()
        if (!key) return
        var st = state.sessionSlim
        if (!(st && st.key === key && st.ns === reqNs && st.loaded)) { setTlHint('✗ 还没读到本会话配置，稍等或重进页签', true); return }
        var snapVer = tlEditVer
        var wSeq = ++tlWriteSeq; tlLoadSeq += 1
        setTlHint('删除中…', false)
        enqueueSpWrite(reqNs + '|' + key, function () {
          return fetch('api/qqbot-settings/session-slim?ns=' + encodeURIComponent(reqNs) + '&sessionKey=' + encodeURIComponent(key), { method: 'DELETE' })
            .then(function (r) { return r.json().catch(function () { return null }) })
            .then(function (d) {
              if (wSeq !== tlWriteSeq || curSessionKeyForSp() !== key || curNsForSp() !== reqNs) return
              if (!d || !d.ok) { setTlHint('✗ 删除失败', true); return }
              state.sessionSlim = { key: key, ns: reqNs, loaded: true, choice: null, available: true }
              var edited = (tlEditVer !== snapVer)
              if (!edited) state.tlDraft = null   // ★ 复审修：写期间又改过 ⇒ 保留新草稿
              syncSessionSlimDom()
              setTlHint(edited ? '✓ 已恢复（新改动未保存）' : '✓ 已恢复跟随全局', false)
            })
        }).catch(function () {
          if (wSeq !== tlWriteSeq || curSessionKeyForSp() !== key || curNsForSp() !== reqNs) return
          setTlHint('✗ 网络错误', true)
        })
      }

      // ── 🎛 单会话指令面板（specific 定向绑定 + 群内状态体检 + 让 AI 帮配）──
      //   全程局部 DOM 同步（syncDockPanelsDom / syncDockBotStateDom），绝不在 loader 回调里调 paintBody() 冲掉需求输入焦点；
      //   严格校验 detectedHitSid + 账号归属（与 curSessionKeyForSp 同口径），切会话/切号绝不误操作旧群。
      var _pmReqSeq = 0
      var _bsReqSeq = 0
      var _pmBindSeq = 0
      var _pmAiSeq = 0
      var _pmLookupDoneKey = ''
      var _pmLookupErrKey = ''
      var _pmLookupInFlightKey = ''
      function curPeerForPm() {
        var targetNs = curNsForSp()
        var curSid = ''
        try { curSid = readCurrentSessionId() || '' } catch (e) {}
        var lkKey = targetNs + '|' + curSid
        var hit = state.detectedHit
        // 只要 Web 当前打开了具体会话 curSid，就绝不回退到聊天页手动选中的 state.gid（防重查在途误操作错群）
        if (curSid) {
          if (hit && hit.peerId && state.detectedHitSid === curSid) {
            var hitNs = String(hit.ns || state.detectedHitNs || '')
            if (hitNs && targetNs && hitNs !== targetNs) {
              return { scope: 'group', peerId: '', stale: false, nsMismatch: true, lookupErr: false, hitNs: hitNs, sid: curSid, label: '当前会话属于账号「' + hitNs + '」' }
            }
            var sc = hit.scope === 'c2c' ? 'c2c' : 'group'
            var nm = hit.name || ('…' + String(hit.peerId).slice(-6))
            return { scope: sc, peerId: String(hit.peerId), stale: false, nsMismatch: false, lookupErr: false, sid: curSid, label: (sc === 'c2c' ? '私聊「' : '群「') + nm + '」' }
          }
          if (_pmLookupErrKey === lkKey) {
            return { scope: 'group', peerId: '', stale: false, nsMismatch: false, lookupErr: true, sid: curSid, label: '(识别当前会话失败)' }
          }
          if (_pmLookupDoneKey !== lkKey) {
            return { scope: 'group', peerId: '', stale: true, nsMismatch: false, lookupErr: false, sid: curSid, label: '正在识别当前会话…' }
          }
          return { scope: 'group', peerId: '', stale: false, nsMismatch: false, lookupErr: false, sid: curSid, label: '(当前为非 QQ 会话)' }
        }
        // 仅当 Web 当前未打开任何会话（!curSid）时，才回退到聊天页选中的群
        var gid = ''
        try { gid = curHitGid() || '' } catch (e) {}
        if (!gid) gid = state.gid || ''
        if (gid) return { scope: 'group', peerId: String(gid), stale: false, nsMismatch: false, lookupErr: false, sid: '', label: '群「…' + String(gid).slice(-6) + '」' }
        return { scope: 'group', peerId: '', stale: false, nsMismatch: false, lookupErr: false, sid: '', label: '(未选中会话)' }
      }
      function pmSessionKeyOf(nsVal, target) {
        return (nsVal || '') + '|' + (target.scope || 'group') + '|' + (target.peerId || '')
      }
      function formatDockBotStateHtml(s) {
        if (!s || typeof s !== 'object') return ''
        var roleMap = { owner: '群主', admin: '管理员', member: '普通成员' }
        var recvMap = { all: '全量消息', only_mention: '仅@机器人', mention_and_context: '@及上下文' }
        var permMap = { remove_member: '移除成员', recall_others_message: '撤回他人', at_all_members: '@全体' }
        var parts = []
        if (s.member_role) parts.push('角色=' + esc(roleMap[s.member_role] || s.member_role))
        if (Array.isArray(s.admin_permissions) && s.admin_permissions.length) {
          var ps = s.admin_permissions.map(function (p) {
            return esc(permMap[p.permission] || p.permission) + '=' + (p.group_authorized ? '开' : '关')
          })
          parts.push('授权[' + ps.join(' / ') + ']')
        }
        if (s.recv_msg_setting) parts.push('收消息=' + esc(recvMap[s.recv_msg_setting] || s.recv_msg_setting))
        if (typeof s.allow_proactive_msg === 'boolean') parts.push('主动推送=' + (s.allow_proactive_msg ? '开' : '关'))
        return parts.join(' · ') || '已查询'
      }
      function renderDockBotStateBoxHtml(pmTarget) {
        if (!pmTarget || pmTarget.scope !== 'group' || !pmTarget.peerId || pmTarget.stale || pmTarget.nsMismatch) return ''
        var bsKeyNow = (curNsForSp() || '') + '|' + pmTarget.peerId
        var bsData = (state.dockBotState && state.dockBotState.key === bsKeyNow) ? state.dockBotState : null
        return '<div style="background:var(--qqs-card-hi,#f8f6ff);border:1px solid var(--qqs-border,#e6ddff);border-radius:8px;padding:6px 8px;margin:4px 0;font-size:var(--qqs-fs-xs,11px);line-height:1.6">'
          + '<b>🩺 机器人本群状态：</b>'
          + (bsData && bsData.state ? formatDockBotStateHtml(bsData.state) : (bsData && bsData.err ? '<span style="color:#c23131">' + esc(bsData.err) + '</span>' : '<span style="color:#888">读取中…</span>'))
          + ' <button class="dk-btn" id="dk-pm-bs-refresh" style="padding:1px 6px;font-size:11px;margin-left:4px">刷新状态</button></div>'
      }
      function renderDockPanelsBodyHtml(pmTarget) {
        var pmScopeLabel = pmTarget.scope === 'c2c' ? '私聊' : '群聊'
        var pmKeyNow = pmSessionKeyOf(curNsForSp(), pmTarget)
        var pmData = (state.dockPanels && state.dockPanels.key === pmKeyNow) ? state.dockPanels : null
        var targetBindBusy = !!(state.pmBindBusy && state.pmBindBusy.key === pmKeyNow)
        var busyPid = targetBindBusy ? state.pmBindBusy.pid : ''
        if (pmTarget.stale) {
          return '<div class="dk-empty">正在识别当前 Web 会话与账号归属，识别完成后自动加载面板…</div>'
        }
        if (pmTarget.lookupErr) {
          return '<div class="dk-empty" style="color:#c23131">⚠️ 识别当前会话失败（网络或宿主暂不可达），请点上方「🔄 刷新」重试。</div>'
        }
        if (pmTarget.nsMismatch) {
          return '<div class="dk-empty">当前 Web 会话属于账号「<b>' + esc(pmTarget.hitNs || '') + '</b>」，与顶部选中的账号不一致；请把顶部下拉框切回对应账号，或切换到本账号的会话。</div>'
        }
        if (!pmTarget.peerId) {
          return '<div class="dk-empty">未命中当前 QQ 会话：请把顶栏切到对应群/私聊，或先在聊天页选一个群。</div>'
        }
        if (!pmData || pmData.loading) {
          return '<div class="dk-empty">正在拉取 ' + pmScopeLabel + ' 指令面板…</div>'
        }
        if (pmData.err) {
          return '<div class="dk-empty" style="color:#c23131">❌ ' + esc(pmData.err) + '</div>'
        }
        var html = ''
        var allScopePanels = (pmData.panels || []).filter(function (p) { return p && p.scope === pmTarget.scope })
        var globalPanels = allScopePanels.filter(function (p) { return p.target_type === 'all' })
        var specPanels = allScopePanels.filter(function (p) { return p.target_type === 'specific' })
        if (globalPanels.length) {
          html += '<div class="dk-msg" style="font-size:var(--qqs-fs-xs,11px);color:#6b7280;margin:2px 0">ℹ️ 当前有 ' + globalPanels.length + ' 个全局（all）' + pmScopeLabel + '面板默认生效：'
            + globalPanels.map(function (p) { return esc((p.panel && p.panel.remark) || p.panel_id) }).join('、') + '</div>'
        }
        if (!specPanels.length) {
          html += '<div class="dk-empty">还没有 ' + pmScopeLabel + ' 的 specific 指令面板。<br>可到「QQ 机器人设置 → 🎛️ 指令面板」创建，或直接点下方「🤖 让 AI 帮配指令面板」。</div>'
        } else {
          html += '<div class="dk-list" style="max-height:28vh;margin:4px 0">'
          specPanels.forEach(function (p) {
            var targetsKnown = p._targetsOk !== false && (pmTarget.scope === 'group' ? Array.isArray(p.group_openids) : Array.isArray(p.user_openids))
            var list = targetsKnown ? (pmTarget.scope === 'group' ? p.group_openids : p.user_openids) : []
            var bound = targetsKnown && list.indexOf(pmTarget.peerId) >= 0
            var items = (p.panel && Array.isArray(p.panel.items)) ? p.panel.items : []
            var preview = items.slice(0, 6).map(function (it) { return esc(it.name) + (it.only_admin ? '(管)' : '') }).join(' · ') + (items.length > 6 ? ' …' : '')
            var isBusy = busyPid === p.panel_id
            html += '<div class="dk-item" style="align-items:flex-start;gap:8px;padding:6px 8px;border:1px solid ' + (bound ? '#86efac' : 'var(--qqs-border,#ece8fb)') + ';border-radius:8px;margin-bottom:4px;background:' + (bound ? 'var(--qqs-success-bg,#f0fdf4)' : 'transparent') + '">'
              + '<div style="flex:1;min-width:0">'
              + '<div style="font-weight:700;font-size:var(--qqs-fs-sm,12px)">' + esc((p.panel && p.panel.remark) || p.panel_id)
              + (!targetsKnown ? ' <span style="color:#c23131">⚠️ 绑定状态未知</span>' : (bound ? ' <span style="color:#16a34a">✅ 已绑定本会话</span>' : '')) + '</div>'
              + '<div style="font-size:var(--qqs-fs-xs,11px);color:#666;margin-top:2px">' + items.length + ' 项：' + (preview || '(空)') + '</div>'
              + (!targetsKnown && p._targetsErr ? '<div style="font-size:var(--qqs-fs-xs,11px);color:#c23131;margin-top:2px">' + esc(p._targetsErr) + '（请刷新确认）</div>' : '')
              + '</div>'
              + (!targetsKnown
                ? '<button class="dk-btn" disabled title="详情拉取失败，无法确认当前是否已绑定">状态未知</button>'
                : '<button class="dk-btn ' + (bound ? 'no' : 'ok') + '" data-pmbind="' + esc(p.panel_id) + '" data-pmop="' + (bound ? 'del' : 'add') + '" data-pmkey="' + esc(pmKeyNow) + '"' + (targetBindBusy ? ' disabled' : '') + '>' + (isBusy ? '处理中…' : (bound ? '取消绑定' : '➕ 绑定本会话')) + '</button>')
              + '</div>'
          })
          html += '</div>'
        }
        return html
      }
      function syncDockBotStateDom() {
        if (!panel || !open || state.tab !== 'session' || (state.stTab || 'lm') !== 'pm') return
        var box = panel.querySelector('#dk-pm-bs')
        if (!box) return
        // #dk-pm-bs-refresh 已通过 bindDockPanelsEvents() 委托在外层 #dk-pm-bs 上，不再重复绑 onclick
        box.innerHTML = renderDockBotStateBoxHtml(curPeerForPm())
      }
      function syncDockPanelsDom() {
        if (!panel || !open || state.tab !== 'session' || (state.stTab || 'lm') !== 'pm') return
        var t = curPeerForPm()
        var pmScopeLabel = t.scope === 'c2c' ? '私聊' : '群聊'
        var lbl = panel.querySelector('#dk-pm-target-label')
        if (lbl) lbl.innerHTML = '作用对象：<b>' + esc(t.label) + '</b>（仅展示 <b>' + pmScopeLabel + '</b> 场景的 specific 面板）'
        var bodyBox = panel.querySelector('#dk-pm-body')
        if (bodyBox) bodyBox.innerHTML = renderDockPanelsBodyHtml(t)
        var pmKeyNow = pmSessionKeyOf(curNsForSp(), t)
        var aiB = panel.querySelector('#dk-pm-ai')
        var aiBusyNow = !!(state.pmAiBusy && state.pmAiBusy.key === pmKeyNow && state.pmAiBusy.busy)
        if (aiB) {
          aiB.disabled = !t.peerId || !!t.stale || !!t.nsMismatch || !!t.lookupErr || aiBusyNow
          aiB.textContent = aiBusyNow ? '唤醒中…' : '🤖 让 AI 帮配指令面板'
        }
        // 按账号+会话键隔离 AI 配置需求草稿：仅在真正切换目标会话时才同步 textarea.value，同会话刷新绝不打断输入光标与拼音
        var reqTa = panel.querySelector('#dk-pm-req')
        if (reqTa && reqTa.getAttribute('data-pmkey') !== pmKeyNow) {
          reqTa.setAttribute('data-pmkey', pmKeyNow)
          reqTa.value = (state.pmAiReqByKey && state.pmAiReqByKey[pmKeyNow]) || ''
        }
        var ah = panel.querySelector('#dk-pm-aihint')
        if (ah) {
          if (state.pmAiBusy && state.pmAiBusy.key === pmKeyNow) {
            ah.style.color = state.pmAiBusy.err ? '#c23131' : '#2f9e44'
            ah.textContent = state.pmAiBusy.msg || ''
          } else {
            ah.textContent = ''
          }
        }
        var hEl = panel.querySelector('#dk-pm-hint')
        if (hEl) {
          if (state.pmBindMsg && state.pmBindMsg.key === pmKeyNow) {
            hEl.style.color = state.pmBindMsg.err ? '#c23131' : '#2f9e44'
            hEl.textContent = state.pmBindMsg.msg || ''
          } else {
            hEl.textContent = ''
          }
        }
      }
      function ensureFreshPmIdentity() {
        var t = curPeerForPm()
        if (!t.stale) return t
        var reqKey = curNsForSp() + '|' + (t.sid || '')
        if (_pmLookupInFlightKey === reqKey || _pmLookupDoneKey === reqKey || _pmLookupErrKey === reqKey) return t
        _pmLookupInFlightKey = reqKey
        // 复用带请求序号与会话校验的 lookupCurrentSession（绝不调 paintBody()；网络失败记为 lookupErr 而非非 QQ 会话）
        lookupCurrentSession(function (_hit, meta) {
          if (_pmLookupInFlightKey === reqKey) _pmLookupInFlightKey = ''
          if (meta && meta.stale) return
          if (meta && meta.ok) {
            _pmLookupDoneKey = reqKey
            if (_pmLookupErrKey === reqKey) _pmLookupErrKey = ''
          } else {
            _pmLookupErrKey = reqKey
          }
          if (open && state.tab === 'session' && (state.stTab || 'lm') === 'pm') {
            syncDockPanelsDom(); syncDockBotStateDom()
            var nextT = curPeerForPm()
            if (!nextT.stale && !nextT.nsMismatch && !nextT.lookupErr && nextT.peerId) {
              loadDockPanels(false); loadDockBotState(false)
            }
          }
        })
        return t
      }
      function loadDockPanels(force) {
        var t = ensureFreshPmIdentity()
        if (t.stale || t.nsMismatch || !t.peerId) { syncDockPanelsDom(); return }
        var reqNs = curNsForSp()
        var key = pmSessionKeyOf(reqNs, t)
        if (!force && state.dockPanels && state.dockPanels.key === key && (state.dockPanels.loaded || state.dockPanels.loading)) return
        var seq = ++_pmReqSeq
        state.dockPanels = { key: key, seq: seq, loading: true, loaded: false, panels: [], err: '' }
        syncDockPanelsDom()
        var qs = (reqNs ? 'ns=' + encodeURIComponent(reqNs) + '&' : '') + 'scope=' + encodeURIComponent(t.scope) + '&withTargets=1'
        fetch('api/qqbot-settings/panels/overview?' + qs).then(function (r) { return r.json() }).then(function (d) {
          // 请求结算与界面更新分离：即使回包过期或已切会话，也先清理本请求自己写入的 loading 标记，防止回切时永久卡在 loading
          if (state.dockPanels && state.dockPanels.seq === seq) state.dockPanels.loading = false
          if (seq !== _pmReqSeq || curNsForSp() !== reqNs || pmSessionKeyOf(curNsForSp(), curPeerForPm()) !== key) return
          if (!d || !d.ok) {
            state.dockPanels = { key: key, seq: seq, loading: false, loaded: true, panels: [], err: (d && (d.error || (d.err && d.err.human))) || '拉取失败' }
          } else {
            state.dockPanels = { key: key, seq: seq, loading: false, loaded: true, panels: Array.isArray(d.panels) ? d.panels : [], err: '' }
          }
          syncDockPanelsDom()
        }).catch(function (e) {
          if (state.dockPanels && state.dockPanels.seq === seq) state.dockPanels.loading = false
          if (seq !== _pmReqSeq || curNsForSp() !== reqNs || pmSessionKeyOf(curNsForSp(), curPeerForPm()) !== key) return
          state.dockPanels = { key: key, seq: seq, loading: false, loaded: true, panels: [], err: e.message || '网络异常' }
          syncDockPanelsDom()
        })
      }
      function loadDockBotState(force) {
        var t = ensureFreshPmIdentity()
        if (t.stale || t.nsMismatch || t.scope !== 'group' || !t.peerId) { syncDockBotStateDom(); return }
        var reqNs = curNsForSp()
        var key = (reqNs || '') + '|' + t.peerId
        if (!force && state.dockBotState && state.dockBotState.key === key && (state.dockBotState.loaded || state.dockBotState.loading)) return
        var seq = ++_bsReqSeq
        state.dockBotState = { key: key, seq: seq, loading: true, loaded: false, state: null, err: '' }
        syncDockBotStateDom()
        var qs = (reqNs ? 'ns=' + encodeURIComponent(reqNs) + '&' : '') + 'gid=' + encodeURIComponent(t.peerId) + (force ? '&force=1' : '')
        fetch('api/qqbot-settings/group/bot-state?' + qs).then(function (r) { return r.json() }).then(function (d) {
          if (state.dockBotState && state.dockBotState.seq === seq) state.dockBotState.loading = false
          var curT = curPeerForPm()
          if (seq !== _bsReqSeq || curNsForSp() !== reqNs || curT.stale || curT.nsMismatch || curT.peerId !== t.peerId) return
          state.dockBotState = (d && d.ok && d.state)
            ? { key: key, seq: seq, loading: false, loaded: true, state: d.state, err: '' }
            : { key: key, seq: seq, loading: false, loaded: true, state: null, err: (d && d.error) || '暂不可查' }
          syncDockBotStateDom()
        }).catch(function () {
          if (state.dockBotState && state.dockBotState.seq === seq) state.dockBotState.loading = false
          var curT = curPeerForPm()
          if (seq !== _bsReqSeq || curNsForSp() !== reqNs || curT.stale || curT.nsMismatch || curT.peerId !== t.peerId) return
          state.dockBotState = { key: key, seq: seq, loading: false, loaded: true, state: null, err: '网络异常' }
          syncDockBotStateDom()
        })
      }
      function bindDockPanelsEvents() {
        if (!panel) return
        var refB = panel.querySelector('#dk-pm-refresh')
        if (refB) refB.onclick = function () { _pmLookupDoneKey = ''; _pmLookupErrKey = ''; loadDockPanels(true); loadDockBotState(true) }
        var bsBox = panel.querySelector('#dk-pm-bs')
        if (bsBox) bsBox.onclick = function (e) {
          var tgt = e && e.target
          if (tgt && tgt.closest && tgt.closest('#dk-pm-bs-refresh')) loadDockBotState(true)
        }
        // 事件委托在 #dk-pm-body 上：syncDockPanelsDom 局部替换内部 HTML 后按钮依然有效
        var bodyBox = panel.querySelector('#dk-pm-body')
        if (bodyBox) bodyBox.onclick = function (e) {
          var tgt = e && e.target
          var btn = tgt && tgt.closest ? tgt.closest('[data-pmbind]') : null
          if (!btn || btn.disabled) return
          var pid = btn.getAttribute('data-pmbind')
          var op = btn.getAttribute('data-pmop') || 'add'
          var btnKey = btn.getAttribute('data-pmkey') || ''
          var t = ensureFreshPmIdentity()
          if (t.stale || t.nsMismatch || t.lookupErr || !pid || !t.peerId) { syncDockPanelsDom(); return }
          var reqNs = curNsForSp()
          var reqKey = pmSessionKeyOf(reqNs, t)
          // 核对按钮渲染目标与当前目标一致，防止切换会话瞬间误操作旧按钮
          if (btnKey && btnKey !== reqKey) { syncDockPanelsDom(); return }
          // 同目标会话内串行互斥：已有写操作在途时拒绝并发点击，防撞 QQ 并发锁与状态覆盖
          if (state.pmBindBusy && state.pmBindBusy.key === reqKey) return
          var bSeq = ++_pmBindSeq
          state.pmBindBusy = { key: reqKey, pid: pid, seq: bSeq }
          state.pmBindMsg = { key: reqKey, err: false, msg: (op === 'add' ? '绑定' : '解绑') + '中…' }
          syncDockPanelsDom()
          var body = { op: op }
          if (t.scope === 'group') body.group_openids = [t.peerId]
          else body.user_openids = [t.peerId]
          fetch('api/qqbot-settings/qq/proxy', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ns: reqNs || undefined, method: 'PUT', path: '/v2/panels/' + encodeURIComponent(pid) + '/target', body: body }),
          }).then(function (r) { return r.json() }).then(function (d) {
            if (state.pmBindBusy && state.pmBindBusy.seq === bSeq) state.pmBindBusy = null
            if (!d || !d.ok) {
              state.pmBindMsg = { key: reqKey, err: true, msg: '❌ 失败：' + ((d && d.err && d.err.human) || (d && d.error) || '未知') }
              if (curNsForSp() === reqNs && pmSessionKeyOf(curNsForSp(), curPeerForPm()) === reqKey) syncDockPanelsDom()
              return
            }
            // 无论用户是否已切走，写入成功后立即作废该目标概览缓存，确保回切时拉取最新绑定状态
            if (state.dockPanels && state.dockPanels.key === reqKey) state.dockPanels.loaded = false
            state.pmBindMsg = { key: reqKey, err: false, msg: '✅ 已' + (op === 'add' ? '绑定到本会话' : '从本会话解绑') }
            if (curNsForSp() === reqNs && pmSessionKeyOf(curNsForSp(), curPeerForPm()) === reqKey) {
              syncDockPanelsDom()
              loadDockPanels(true)
            }
          }).catch(function (err) {
            if (state.pmBindBusy && state.pmBindBusy.seq === bSeq) state.pmBindBusy = null
            state.pmBindMsg = { key: reqKey, err: true, msg: '❌ 异常：' + err.message }
            if (curNsForSp() === reqNs && pmSessionKeyOf(curNsForSp(), curPeerForPm()) === reqKey) syncDockPanelsDom()
          })
        }
        var aiB = panel.querySelector('#dk-pm-ai')
        if (aiB) aiB.onclick = function () {
          var t = ensureFreshPmIdentity()
          var reqNs = curNsForSp()
          var reqKey = pmSessionKeyOf(reqNs, t)
          if (t.stale || t.nsMismatch || t.lookupErr || !t.peerId) {
            state.pmAiBusy = { key: reqKey, busy: false, err: true, msg: t.nsMismatch ? '当前会话属于另一账号，请先切换顶栏账号' : (t.lookupErr ? '识别当前会话失败，请先点刷新重试' : (t.stale ? '正在识别当前会话，请稍候重试' : '请先选中一个群或私聊会话')) }
            syncDockPanelsDom()
            return
          }
          var ta = panel.querySelector('#dk-pm-req')
          var taMatches = !!(ta && ta.getAttribute('data-pmkey') === reqKey)
          var reqText = taMatches ? String(ta.value || '').trim() : String((state.pmAiReqByKey && state.pmAiReqByKey[reqKey]) || '').trim()
          var aSeq = ++_pmAiSeq
          state.pmAiBusy = { key: reqKey, busy: true, err: false, msg: '正在给本会话注册面板工具并唤醒 AI…' }
          syncDockPanelsDom()
          fetch('api/qqbot-settings/panels/let-ai-configure', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ns: reqNs || undefined, scope: t.scope, peerId: t.peerId, requirement: reqText }),
          }).then(function (r) { return r.json() }).then(function (d) {
            if (aSeq !== _pmAiSeq) return
            state.pmAiBusy = {
              key: reqKey,
              busy: false,
              err: !(d && d.ok),
              msg: (d && d.ok) ? ('✓ ' + (d.msg || '已唤醒 AI')) : ('✗ ' + ((d && (d.msg || d.error)) || '唤醒失败')),
            }
            if (curNsForSp() === reqNs && pmSessionKeyOf(curNsForSp(), curPeerForPm()) === reqKey) syncDockPanelsDom()
          }).catch(function (err) {
            if (aSeq !== _pmAiSeq) return
            state.pmAiBusy = { key: reqKey, busy: false, err: true, msg: '✗ 异常：' + err.message }
            if (curNsForSp() === reqNs && pmSessionKeyOf(curNsForSp(), curPeerForPm()) === reqKey) syncDockPanelsDom()
          })
        }
      }

      function bindBodyEvents() {
        // ── 🎛 单会话指令面板绑定与 AI 唤醒（按账号+会话键保存草稿，切换会话绝不串需求）──
        var pmReq = panel.querySelector('#dk-pm-req')
        if (pmReq) pmReq.oninput = function (e) {
          var k = pmReq.getAttribute('data-pmkey') || pmSessionKeyOf(curNsForSp(), curPeerForPm())
          if (!state.pmAiReqByKey || typeof state.pmAiReqByKey !== 'object') state.pmAiReqByKey = {}
          state.pmAiReqByKey[k] = e.target.value
        }
        // ── 📝 单会话群守则（2026-12-14 需求 B）──
        // 照抄本文件既有模式：paintBody() 渲染完 → bindBodyEvents() 统一绑事件。
        var spSave = panel.querySelector('#dk-sp-save')
        if (spSave) spSave.onclick = function () { saveSessionPromptEntry() }
        var spClear = panel.querySelector('#dk-sp-clear')
        if (spClear) spClear.onclick = function () { clearSessionPromptEntry() }
        // 🧩 单会话工具精简（需求 A 正式版）
        ;(function wireSessionSlim () {
          var tlSave = panel.querySelector('#dk-tl-save')
          if (tlSave) tlSave.onclick = function () { saveSessionSlim() }
          var tlClear = panel.querySelector('#dk-tl-clear')
          if (tlClear) tlClear.onclick = function () { clearSessionSlim() }
          var tlModes = panel.querySelectorAll('input[name="dk-tl-mode"]')
          if (tlModes && tlModes.length) Array.prototype.forEach.call(tlModes, function (r) { r.onchange = function () { rememberTlDraft(); applyTlModeEnabled() } })
          ;['dk-tl-tone', 'dk-tl-scope'].forEach(function (nm) {
            Array.prototype.forEach.call(panel.querySelectorAll('input[name="' + nm + '"]'), function (r) { r.onchange = rememberTlDraft })
          })
          var tlBase = panel.querySelector('#dk-tl-base')
          if (tlBase) tlBase.onchange = rememberTlDraft
          applyTlModeEnabled()
        })()
        // 模式单选：切到「跟随全局」时禁用输入框并清字数提示（真正的删除由 save/clear 触发）
        ;(function wireSpMode () {
          var radios = panel.querySelectorAll('input[name="dk-sp-mode"]')
          if (!radios || !radios.length) return
          var sync = function () {
            var sel = panel.querySelector('input[name="dk-sp-mode"]:checked')
            var mode = sel ? sel.value : 'follow'
            var ta = panel.querySelector('#dk-sp-text')
            if (ta) ta.disabled = (mode === 'follow')
            var cnt = panel.querySelector('#dk-sp-count')
            if (cnt) cnt.style.opacity = (mode === 'follow') ? '0.4' : '1'
          }
          Array.prototype.forEach.call(radios, function (r) { r.onchange = function () { spModeVer += 1; sync(); rememberSpDraft('mode') } })
          sync()
        })()
        // 字数统计（保存时后端还会再截一次，这里只是让用户有感觉）
        var spText = panel.querySelector('#dk-sp-text')
        // ★ 兔子 Minor：用 .value 回填正文，避免首个换行被 <textarea> 标签体吃掉
        if (spText) spText.value = spRenderText
        if (spText) spText.oninput = function () {
          spTextVer += 1   // ★ 记编辑版本（回包时据此决定要不要回填）
          rememberSpDraft('text')
          var cnt = panel.querySelector('#dk-sp-count')
          var max = (state.sessionPrompt && state.sessionPrompt.maxChars) || 2000
          if (cnt) cnt.textContent = String(spText.value || '').length + ' / ' + max + ' 字'
        }

        // ── 🚫 无上下文模式（2026-09-27）──
        // 照抄本文件既有模式：paintBody() 渲染完 → 调 bindBodyEvents() 统一绑事件
        // （DOM 每次重绘都是新的，所以必须绑在"渲染后"，而不是 loadCtxless 里）。
        var ctxSaveBtn = panel.querySelector('#dk-ctxless-save')
        if (ctxSaveBtn) ctxSaveBtn.onclick = function () { saveCtxless() }
        var ctxOnBox = panel.querySelector('#dk-ctxless-on')
        if (ctxOnBox) ctxOnBox.onchange = function () { saveCtxless() }
        // ★ 2026-11-06 修（主人实测："价值分那个框不让我编辑"）：
        //   原来这几个输入框的 disabled 只由 saveCtxless 里挂的 onchange 切换 —— 也就是**保存过一次之后**才灵。
        //   刚点开面板直接切模式时，框还是灰的。这里在**渲染时**就把联动挂上。
        ;(function wireCtxlessMode () {
          var q = function (id) { return panel.querySelector('#' + id) }
          var sync = function () {
            var winOn = q('dk-ctxless-win-on')
            var smart = q('dk-ctxless-smart')
            var seg = q('dk-ctxless-segment')
            var w = q('dk-ctxless-win')
            var sk = q('dk-ctxless-segkeep')
            var ssc = q('dk-ctxless-segscore')
            var segOn = !!(seg && seg.checked)
            if (w) w.disabled = !(winOn && winOn.checked)
            if (sk) sk.disabled = !segOn
            if (ssc) ssc.disabled = !segOn
            void smart
          }
          // 勾「按条数」→ 取消方框内两项；勾方框内任一项 → 取消「按条数」
          var winOnEl = q('dk-ctxless-win-on')
          if (winOnEl) winOnEl.onchange = function () {
            if (winOnEl.checked) {
              var sm = q('dk-ctxless-smart'); if (sm) sm.checked = false
              var sg = q('dk-ctxless-segment'); if (sg) sg.checked = false
            }
            // ★ 2026-12-05（子代理第二轮审查 + 外部审查 P0 修正）：**单调置位**。
            //   · 勾上 = 用户主动选「按条数」⇒ 对 smart 表态（应为 false），置位；
            //   · 取消勾选 = 只是离开该模式，**不能**把之前的 true 覆盖回 false
            //     （否则"先取消 smart、再点一下按条数又取消"会把显式关闭丢掉）。
            // ★ 2026-12-05（外部审查二轮）：`ctxlessTouchedKey` 兜底 ——
            //   打开子页时若 `ctxlessKey()` 为空（loadCtxless 早退，没设过 key），
            //   用户直接勾 smart 再保存，会因为 key 对不上而**跳掉**这次提交。
            if (winOnEl.checked) state.ctxlessSmartTouched = true
            if (!state.ctxlessTouchedKey) { try { state.ctxlessTouchedKey = ctxlessKey() } catch (e) { /* ignore */ } }
            sync()
          }
          ;['dk-ctxless-smart', 'dk-ctxless-segment'].forEach(function (id) {
            var el = q(id)
            if (!el) return
            el.onchange = function () {
              // ★ 2026-12-05（子代理审查抓到）：只有 **smart 自己**被改动才算"用户对智能判断表态"。
              //   原来这里两个 id 都置 touched ⇒ 只勾「分段压缩」也会顺手把 smart 提交成显式值，
              //   等于换条路又把"继承全局"焊死（正是本次要修的那个 bug）。
              if (id === 'dk-ctxless-smart') state.ctxlessSmartTouched = true
              // ★ 外部审查二轮：没 load 过（key 为空就早退了）时补一个 key，否则保存会跳过 smart。
              if (!state.ctxlessTouchedKey) { try { state.ctxlessTouchedKey = ctxlessKey() } catch (e) { /* ignore */ } }
              if (el.checked) { var wo = q('dk-ctxless-win-on'); if (wo) wo.checked = false }
              sync()
            }
          })
          sync()
          // 把 sync 暴露给 loadCtxless（见它开头的注释）：数据回填后要再算一次 disabled。
          syncCtxlessMode = sync
        })()
        if (state.tab === 'session' && (state.stTab || 'lm') === 'cl') loadCtxless()
        if (state.tab === 'session' && (state.stTab || 'lm') === 'sp') loadSessionPrompt()
        if (state.tab === 'session' && (state.stTab || 'lm') === 'tl') loadSessionSlim()
        if (state.tab === 'session' && (state.stTab || 'lm') === 'pm') { bindDockPanelsEvents(); loadDockPanels(false); loadDockBotState(false) }
        // 🔨 锤子 · 子标签 + 踢人页按钮（2026-10-02）
        panel.querySelectorAll('[data-hsub]').forEach(function (sb) {
          sb.onclick = function () {
            state.hammerSub = sb.getAttribute('data-hsub')
            paintBody()
          }
        })
        // 🔨 自动撤回 · 保存（2026-10-20）
        var arSaveBtn = panel.querySelector('#dk-ar-save')
        if (arSaveBtn) arSaveBtn.onclick = function () {
          var kv = panel.querySelector('#dk-ar-kws')
          state.arKws = kv ? kv.value : ''
          var on = panel.querySelector('#dk-ar-on'); state.arOn = on ? on.checked : false
          var md = panel.querySelector('#dk-ar-mode'); state.arMode = (md && md.value === 'drop') ? 'drop' : 'keep'
          var dr = panel.querySelector('#dk-ar-dry'); state.arDry = dr ? dr.checked : false
          var mu = panel.querySelector('#dk-ar-mute')
          state.arMute = Math.max(0, parseInt(mu ? mu.value : '0', 10) || 0)
          var arr = []
          ;['text', 'image', 'voice', 'video', 'file'].forEach(function (k) {
            var el = panel.querySelector('#dk-ar-k-' + k)
            if (el && el.checked) arr.push(k)
          })
          state.arKinds = arr
          state.arMsg = '保存中…'
          saveAutoRecallOnly()   // Batch 2.4: was saveGroupAdmin() - this page has no enabled controls
        }
        // 🥾 官方踢人（2026-11-17）：名单复用「禁言」页那份（本地台账，有名字）
        //   ⚠️ 两个坑都踩过了：
        //   ① 不能用 loadMembers() —— 那是 GroupAdminPanel 组件里的局部函数，这里拿不到
        //      （ReferenceError 直接把 dock 球炸了）
        //   ② 不能无脑 loadMutes() —— 它开头就 paintBody()，而 paintBody 会回到这里，
        //      于是 paintBody→loadMutes→paintBody 无限递归（Maximum call stack size exceeded）。
        //      用 membersLoading 标志兜住：只发起一次，加载完再重置。
        var apiKickBtn = panel.querySelector('#dk-apikick-go')
        if (apiKickBtn) apiKickBtn.onclick = function () { doApiKick() }
        var apiKickRefresh = panel.querySelector('#dk-apikick-refresh')
        if (apiKickRefresh) {
          apiKickRefresh.onclick = function () {
            if (state.membersLoading) return
            state.membersLoading = true
            loadMutes()
          }
        }
        // 搜索框：实时过滤（前端过滤，名单就几十条，不用走后端）
        var apiKickKw = panel.querySelector('#dk-apikick-kw')
        if (apiKickKw) {
          apiKickKw.oninput = function () {
            state.apiKickKw = apiKickKw.value
            renderApiKickList()   // 只重绘列表，不整页重绘（否则输入框会失焦）
          }
        }
        // 清空批量框
        var apiKickClear = panel.querySelector('#dk-apikick-clear')
        if (apiKickClear) {
          apiKickClear.onclick = function () { state.apiKickIds = ''; state.apiKickMsg = ''; paintBody() }
        }
        // 文本框里手动改动要同步进 state，否则重绘会把它冲掉
        var apiKickTa = panel.querySelector('#dk-apikick-ids')
        if (apiKickTa) apiKickTa.oninput = function () { state.apiKickIds = apiKickTa.value }
        if (state.members === null && !state.membersLoading) {
          state.membersLoading = true
          loadMutes()
        }
        renderApiKickList()

        var qLoginBtn = panel.querySelector('#dk-qun-login')
        if (qLoginBtn) qLoginBtn.onclick = function () { doQunLogin() }
        var qStatusBtn = panel.querySelector('#dk-qun-status')
        if (qStatusBtn) qStatusBtn.onclick = function () { state.qunMsg = '正在查询…'; paintBody(); loadQunStatus(true) }
        var qSearchBtn = panel.querySelector('#dk-qun-search')
        if (qSearchBtn) {
          qSearchBtn.onclick = function () {
            var kwEl = panel.querySelector('#dk-qun-kw')
            state.qunKw = kwEl ? kwEl.value : state.qunKw
            loadQunMembers()
          }
        }
        var qGcSel = panel.querySelector('#dk-qun-gc')
        if (qGcSel) {
          qGcSel.onchange = function () { state.qunGc = qGcSel.value; loadQunMembers() }
        }
        var qLogoutBtn = panel.querySelector('#dk-qun-logout')
        if (qLogoutBtn) {
          qLogoutBtn.onclick = function () {
            if (!window.confirm('清掉本地登录凭据？下次要重新扫码。')) return
            apiPost('qun/logout', nsBody({})).then(function () {
              state.qunLogged = false; state.qunUin = ''; state.qunMembers = []
              state.qunGroups = []; state.qunGc = ''; state.qunMsg = '已退出登录'
              paintBody()
            }).catch(function () { state.qunLogged = false; paintBody() })
          }
        }
        if (!dockPaneMode()) {
          var tbs = panel.querySelectorAll('.dk-tab button')
          tbs.forEach(function (btn) {
            btn.onclick = function () {
              state.tab = btn.getAttribute('data-t'); state.msg = ''
              if (state.tab === 'join') loadJoins(); else if (state.tab === 'mute') loadMutes()
              else if (state.tab === 'out') loadOutMode()
              else if (state.tab === 'session') { loadLocalModel(); bindLocalModel() }   // ★ 2.7② 该 tab 自己起轮询，切走时由 paintBody 顶部统一清
              else if (state.tab === 'bp') loadBotplay()
              else if (state.tab === 'chat') { state.chatItems = []; state.chatErr = ''; }
              paintBodyNow()
            }
          })
        }
        // 📤 群发 · 次级标签切换(2026-09-10)
        qPaneAll('[data-subtab]').forEach(function (sb) {
          sb.onclick = function () {
            var v = sb.getAttribute('data-subtab')
            state.tab = v; state.msg = ''
            if (v === 'bp') loadBotplay()
            paintBodyNow()
          }
        })
        var gsel = qPane('#dk-gid')
        if (gsel) gsel.onchange = function (e) {
          if (isChatSendingNow() && state.sendScope !== 'c2c') {
            e.target.value = state.gid || ''
            flashStatus('正在发送中，请等待发送完成后再切换会话')
            return
          }
          var prevKeyG = curChatPeerKey()
          var prevG = state.gid
          state.gid = e.target.value; state.wantPeer = null; state.msg = ''
          if (state.gid !== prevG) {
            state.memberQ = ''; state.muteSecsBy = {}
            if (state.sendScope !== 'c2c') {
              switchChatDraft(prevKeyG, curChatPeerKey())
              invalidateChat()
            }
          }
          if (state.tab === 'join') loadJoins(); else if (state.tab === 'mute') loadMutes()
          else if (state.tab === 'chat') { paintBodyNow(); loadChat(true) }
          else paintBody()
        }
        var rads = qPaneAll('input[name="dk-scope"]')
        rads.forEach(function (r) {
          r.onchange = function () {
            if (state.tab === 'chat' && isChatSendingNow()) {
              rads.forEach(function (x) { x.checked = (x.value === (state.sendScope === 'c2c' ? 'c2c' : 'group')) })
              flashStatus('正在发送中，请等待发送完成后再切换会话')
              return
            }
            var prevKeyS = curChatPeerKey()
            state.sendScope = r.value; state.wantPeer = null; state.msg = ''
            if (r.value !== 'c2c') state.sendTo = ''
            switchChatDraft(prevKeyS, curChatPeerKey())
            invalidateChat()
            if (state.tab === 'chat') { paintBodyNow(); loadChat(true) }
            else paintBody()
          }
        })
        var c2c = qPane('#dk-c2c')
        if (c2c) c2c.onchange = function (e) {
          if (state.tab === 'chat' && isChatSendingNow()) {
            e.target.value = state.sendTo || ''
            flashStatus('正在发送中，请等待发送完成后再切换会话')
            return
          }
          var prevKeyC = curChatPeerKey()
          state.sendTo = e.target.value; state.wantPeer = null; state.msg = ''
          switchChatDraft(prevKeyC, curChatPeerKey())
          invalidateChat()
          if (state.tab === 'chat') { paintBodyNow(); loadChat(true) }
          else paintBody()
        }
        var srch = qPane('#dk-target-search')
        if (srch) srch.oninput = function (e) { state.targetQ = e.target.value; applyTargetFilter(_activePane || panel, state) }
        var sideQ = qPane('#dk-chat-side-q')
        if (sideQ) sideQ.oninput = function (e) { state.chatSideQ = e.target.value; renderChatSide() }
        var txt = qPane('#dk-text')
        if (txt) { txt.oninput = function (e) { state.sendText = e.target.value; var n = qPane('.dk-msg'); if (n) n.textContent = '已输 ' + state.sendText.length + '/2000' } }
        var ins = panel.querySelector('#dk-insctx')
        if (ins) { ins.onchange = function (e) { state.insertCtx = !!e.target.checked } }
        var omrad = panel.querySelectorAll('input[name="dk-outmode"]')
        if (omrad) omrad.forEach(function (r2) { r2.onchange = function () { saveOutMode(r2.value) } })
        // ★ 2026-11-05：web 回合静默勾选框（出站方式的附加开关）
        var wsb = panel.querySelector('#dk-websilent')
        if (wsb) wsb.onchange = function () { saveWebSilent(wsb.checked) }
        var snd = panel.querySelector('#dk-send')
        if (snd) snd.onclick = sendNow
        var rj = qPane('#dk-refresh-join')
        if (rj) rj.onclick = function () { loadJoins(true) }
        var rm = qPane('#dk-refresh-mute')
        if (rm) rm.onclick = function () { loadMutes(true) }
        var mqEl = qPane('#dk-member-q')
        if (mqEl) mqEl.oninput = function (e) { state.memberQ = e.target.value; renderMemberList() }
        var crf = panel.querySelector('#dk-chat-refresh')
        if (crf) crf.onclick = function () { state.chatItems = []; state.chatErr = ''; state.chatBusy = ''; loadChat(true) }
        var cbox = panel.querySelector('#dk-chat-box')
        // 「↓ 最新」跳转按钮（2026-10-04 主人要求）：往上翻历史后一键回到最新。
        //   显示条件 = 距底部超过 40px；点一下滚到底、并顺手拉一次更新的消息。
        var jumpLatest = function () {
          var b = panel.querySelector('#dk-chat-box')
          var jb = panel.querySelector('#dk-jump-latest')
          if (jb) jb.classList.remove('on')
          if (state.tab === 'chat' && state.chatHasNewer && !state.chatBusy) {
            state.chatHasNewer = false
            loadChat(true)
            return
          }
          if (b) { b.scrollTop = b.scrollHeight }
          if (state.tab === 'chat' && !state.chatBusy) { try { loadChatNewer() } catch (e) { /* 还没加载过也没关系 */ } }
        }
        if (cbox) cbox.onscroll = function () {
          // ⚠️ 必须放在下面的 early return **之前** —— 否则 tab 不是 chat / 加载中就永远不显示按钮
          syncJumpLatest(cbox)
          if (state.tab !== 'chat' || state.chatBusy) return
          if (state.chatMore && cbox.scrollTop <= 4) { loadChat(false); return } // 顶部 → 加载更早
          if (state.chatHasNewer && (cbox.scrollHeight - cbox.scrollTop - cbox.clientHeight) <= 12) { loadChatNewer() } // 底部且曾裁掉较新端 → 续拉更新
        }
        var jbtn = panel.querySelector('#dk-jump-latest')
        if (jbtn) jbtn.onclick = jumpLatest
        // 2026-10-01 主人要求：「滚轮向下滚一次就刷新一下」——**不管有没有滚动成功**
        //   （已经停在底部也刷：方便随时确认有没有新消息，比每个来回点 🔄 刷新省事）。
        //   向上滚不拦（交给上面的"到顶部加载更早"，两个功能不打架）。
        //   ⚠️ 一次滚轮会连发多个 wheel 事件 → 按 400ms 时间窗合并成一次，避免刷爆；
        //   ⚠️ 加载中(busy)直接跳过，别打断正在进行的请求。
        if (cbox) cbox.onwheel = function (e) {
          if (state.tab !== 'chat') return
          if (e && e.deltaY <= 0) return
          var now = Date.now()
          if (now - (state.chatWheelAt || 0) < 400) return
          state.chatWheelAt = now
          if (state.chatBusy) return
          loadChatNewer()   // ★ 增量: 只把新消息接在下面, 不重绘不闪不跳位置
        }
        var cinput = panel.querySelector('#dk-chat-input')
        if (cinput) {
          cinput.oninput = function (e) {
            state.chatText = e.target.value
            if (!state.chatDraftsBy) state.chatDraftsBy = {}
            var ck = curChatPeerKey()
            if (ck) {
              if (state.chatText) state.chatDraftsBy[ck] = state.chatText
              else delete state.chatDraftsBy[ck]
            }
            var n = panel.querySelector('#dk-chat-cnt'); if (n) n.textContent = state.chatText.length + '/2000'
            if (state.sendScope !== 'c2c') chatAtScan() // 输入 @ 弹成员候选
          }
          cinput.onkeydown = function (e) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              if (atM.open) {
                e.preventDefault()
                var lst = chatAtList()
                if (lst.length) { atM.idx = (atM.idx + (e.key === 'ArrowDown' ? 1 : -1) + lst.length) % lst.length; chatAtRender() }
              }
              return
            }
            if (e.key === 'Enter') {
              if (atM.open) {
                var l2 = chatAtList()
                if (l2.length) { e.preventDefault(); chatAtPick(l2[atM.idx >= l2.length ? 0 : atM.idx].mid); return }
              }
              if (!e.shiftKey) { e.preventDefault(); chatSend('auto') }
              return
            }
            if (e.key === 'Escape' && atM.open) { chatAtClose(); return }
          }
          // 粘贴/拖拽图片 → 自动转 [MEDIA:kind|来源] 追加进文本框(有本机路径直用, 否则小文件上传到 dock-uploads)
          cinput.onpaste = function (e) {
            var files = (e.clipboardData && e.clipboardData.files) ? Array.from(e.clipboardData.files) : []
            // 截图/复制位图时 clipboardData.files 常为空 → 从 items 里捞图片
            if (!files.length && e.clipboardData && e.clipboardData.items) {
              for (var i = 0; i < e.clipboardData.items.length; i++) {
                var it = e.clipboardData.items[i]
                if (it.kind === 'file' || String(it.type).indexOf('image/') === 0) {
                  var f = (it.getAsFile && it.getAsFile()) || null
                  if (f) files.push(f)
                }
              }
            }
            if (files.length) { e.preventDefault(); chatIngestFiles(files) }
          }
          cinput.addEventListener('dragover', function (e) { e.preventDefault() })
          cinput.ondrop = function (e) {
            e.preventDefault()
            var files = (e.dataTransfer && e.dataTransfer.files) ? Array.from(e.dataTransfer.files) : []
            if (files.length) chatIngestFiles(files)
          }
        }
        // 群聊目标: 预热 @ 成员表(输入 @ 时已缓存)
        if (state.sendScope !== 'c2c' && state.gid) chatLoadAtMembers()
        else chatAtClose()
        var cins = panel.querySelector('#dk-chat-ins')
        if (cins) cins.onclick = function () { state.chatIns = !state.chatIns; cins.textContent = '🧠 ' + (state.chatIns ? '记入上下文' : '不记上下文') }
        var csend = panel.querySelector('#dk-chat-send')
        if (csend) csend.onclick = function () { chatSend('auto') }
        var fadd = panel.querySelector('#dk-chat-add-file')
        var fpick = panel.querySelector('#dk-chat-file')
        if (fadd && fpick) fadd.onclick = function () { fpick.value = ''; fpick.click() }
        if (fpick) fpick.onchange = function () { var files = Array.from(fpick.files || []); if (files.length) chatIngestFiles(files, true) }
        var iadd = panel.querySelector('#dk-chat-add-img')
        if (iadd) iadd.onclick = function () {
          // 弹小窗输入本机路径或网络图片 → 插入 [MEDIA:image|src](追加, 不清空已有文本)
          var src = window.prompt('输入图片来源: 本机绝对路径(D:\\xxx\\a.jpg) 或 http(s) 图片地址', '')
          if (src === null) return
          src = String(src || '').trim()
          if (!src) return
          chatInsertMedia('image', src)
        }
        if (!dockPaneMode()) {
          var bd = panel.querySelector('#dk-bind')
          if (bd) bd.onclick = function () { state.bindGid = (panel.querySelector('#dk-bindgid') || {}).value || ''; state.bindName = (panel.querySelector('#dk-bindname') || {}).value || ''; doBind() }
        }
        // ── 🎮 互动事件装配器: 列表选择/删除/新建/保存/编辑器字段 ──
        var bpList = panel.querySelector('#dk-bp-list')
        if (bpList) bpList.querySelectorAll('[data-bpidx]').forEach(function (it) {
          it.onclick = function () {
            var idx = Number(it.getAttribute('data-bpidx'))
            state.bpSel = idx
            state.bpDraft = JSON.parse(JSON.stringify(state.bpEvents[idx] || {}))
            paintBody()
          }
        })
        bpList && bpList.querySelectorAll('[data-bpdel]').forEach(function (b) {
          b.onclick = function (e) {
            e.stopPropagation()
            var idx = Number(b.getAttribute('data-bpdel'))
            state.bpEvents.splice(idx, 1)
            if (state.bpSel === idx) { state.bpSel = null; state.bpDraft = null }
            else if (state.bpSel !== null && state.bpSel > idx) state.bpSel -= 1
            paintBody()
          }
        })
        // 📋 事件 → 卡片编辑器(2026-09-10 主人要求): 把事件的正文预设+按钮复制进「📝 卡片」, 便于改完再发
        bpList && bpList.querySelectorAll('[data-bp2card]').forEach(function (b) {
          b.onclick = function (e) {
            e.stopPropagation()
            var idx = Number(b.getAttribute('data-bp2card'))
            var ev = state.bpEvents[idx]
            if (!ev) return
            // 正文: 事件自定义 contentText; 空则用事件默认模板
            state.cardMd = (ev.contentText && String(ev.contentText).trim())
              ? String(ev.contentText)
              : ('## 🎮 ' + (ev.name || '互动事件') + '\n\n点下方按钮完成互动 👇')
            // 按钮 → 卡片编辑器的文本格式(**显式带类型后缀**, 三种动作都能无损搬过来):
            //   jump_url → 文字|网址|url　command → 文字|指令|cmd　reply_text → 文字|文本|text
            state.cardBtns = (ev.buttons || []).map(function (bb) {
              var act = (bb && bb.botAction) || {}
              var label = (bb && bb.label) || '按钮'
              if (act.type === 'jump_url') return label + '|' + String(act.url || '') + '|url'
              if (act.type === 'command') return label + '|' + String(act.text || '').replace(/^\//, '') + '|cmd'
              return label + '|' + String(act.text || '') + '|text'
            }).join('\n')
            state.tab = 'card'
            paintBody()
            setTimeout(function () {
              var h = panel.querySelector('#dk-card-hint')
              if (h) h.textContent = '📋 已从事件「' + (ev.name || '') + '」载入预设(正文 ' + state.cardMd.length + ' 字 / 按钮 ' + (ev.buttons || []).length + ' 个) — 可直接发送, 也可改完再发'
            }, 0)
          }
        })
        var bpNew = panel.querySelector('#dk-bp-new')
        if (bpNew) bpNew.onclick = function () {
          state.bpSel = null
          state.bpDraft = { id: '', name: '', contentText: '', maxClicks: 0, expireSec: 600, buttonsPerRow: 1, perm: { type: 'all', userIds: [] }, buttons: [{ id: 'b1', label: '按钮', botAction: { type: 'reply_text', text: '' }, llmEffect: { mode: 'no_append', contextText: '' } }] }
          paintBody()
        }
        // 编辑器字段(名称/id/有效期/总次数/权限)
        var bpName = panel.querySelector('#dk-bp-name')
        if (bpName) bpName.oninput = function (e) { state.bpDraft.name = e.target.value }
        var bpId = panel.querySelector('#dk-bp-id')
        if (bpId) bpId.oninput = function (e) { state.bpDraft.id = e.target.value.trim() }
        var bpContent = panel.querySelector('#dk-bp-content')
        if (bpContent) bpContent.oninput = function (e) { state.bpDraft.contentText = e.target.value }
        var bpPerm = panel.querySelector('#dk-bp-perm')
        if (bpPerm) bpPerm.onchange = function (e) {
          state.bpDraft.perm = state.bpDraft.perm || {}
          state.bpDraft.perm.type = e.target.value
          paintBody() // users 档要显示 openid 输入框
        }
        var bpUsers = panel.querySelector('#dk-bp-users')
        if (bpUsers) bpUsers.oninput = function (e) {
          state.bpDraft.perm = state.bpDraft.perm || {}
          state.bpDraft.perm.userIds = String(e.target.value || '').split(/[,，\s]+/).map(function (s) { return s.trim() }).filter(Boolean)
        }
        var bpExpire = panel.querySelector('#dk-bp-expire')
        if (bpExpire) bpExpire.oninput = function (e) { state.bpDraft.expireSec = Math.max(30, Number(e.target.value) || 600) }
        var bpMax = panel.querySelector('#dk-bp-max')
        if (bpMax) bpMax.oninput = function (e) { state.bpDraft.maxClicks = Math.max(0, Number(e.target.value) || 0) }
        var bpPerRow = panel.querySelector('#dk-bp-perrow')
        if (bpPerRow) bpPerRow.oninput = function (e) { state.bpDraft.buttonsPerRow = Math.max(1, Math.min(10, Math.round(Number(e.target.value)) || 1)); bpLayoutHint() }
        // 按钮行编辑(label/botAction.type/llmEffect.mode/删除/回复文本/对AI说的话)
        var bpBtns = panel.querySelectorAll('[data-bplabel]')
        bpBtns.forEach(function (inp) {
          var bi = Number(inp.getAttribute('data-bplabel'))
          inp.oninput = function (e) {
            state.bpDraft.buttons[bi].label = e.target.value
            if (!state.bpDraft.buttons[bi].id) state.bpDraft.buttons[bi].id = 'b' + (bi + 1)
          }
        })
        var bpActs = panel.querySelectorAll('[data-bpact]')
        bpActs.forEach(function (sel) {
          var bi = Number(sel.getAttribute('data-bpact'))
          sel.onchange = function (e) {
            state.bpDraft.buttons[bi].botAction = state.bpDraft.buttons[bi].botAction || {}
            state.bpDraft.buttons[bi].botAction.type = e.target.value
          }
        })
        var bpModes = panel.querySelectorAll('[data-bpmode]')
        bpModes.forEach(function (sel) {
          var bi = Number(sel.getAttribute('data-bpmode'))
          sel.onchange = function (e) {
            state.bpDraft.buttons[bi].llmEffect = state.bpDraft.buttons[bi].llmEffect || {}
            state.bpDraft.buttons[bi].llmEffect.mode = e.target.value
          }
        })
        var bpTexts = panel.querySelectorAll('[data-bpacttext]')
        bpTexts.forEach(function (inp) {
          var bi = Number(inp.getAttribute('data-bpacttext'))
          inp.oninput = function (e) {
            state.bpDraft.buttons[bi].botAction = state.bpDraft.buttons[bi].botAction || {}
            state.bpDraft.buttons[bi].botAction.text = e.target.value
          }
        })
        // 跳链接按钮的 URL 输入
        var bpUrls = panel.querySelectorAll('[data-bpurl]')
        bpUrls.forEach(function (inp) {
          var bi = Number(inp.getAttribute('data-bpurl'))
          inp.oninput = function (e) {
            state.bpDraft.buttons[bi].botAction = state.bpDraft.buttons[bi].botAction || {}
            state.bpDraft.buttons[bi].botAction.url = e.target.value
          }
        })
        var bpCtxs = panel.querySelectorAll('[data-bpctx]')
        bpCtxs.forEach(function (inp) {
          var bi = Number(inp.getAttribute('data-bpctx'))
          inp.oninput = function (e) {
            state.bpDraft.buttons[bi].llmEffect = state.bpDraft.buttons[bi].llmEffect || {}
            state.bpDraft.buttons[bi].llmEffect.contextText = e.target.value
          }
        })
        var bpDelBtn = panel.querySelectorAll('[data-bpdelbtn]')
        bpDelBtn.forEach(function (b) {
          b.onclick = function () {
            state.bpDraft.buttons.splice(Number(b.getAttribute('data-bpdelbtn')), 1)
            paintBody()
          }
        })
        var bpAddBtn = panel.querySelector('#dk-bp-addbtn')
        if (bpAddBtn) bpAddBtn.onclick = function () {
          var cap = Math.max(1, Math.min(10, Math.round(Number(state.bpDraft.buttonsPerRow)) || 1)) * 5
          if (state.bpDraft.buttons.length >= cap) return
          state.bpDraft.buttons.push({ id: 'b' + (state.bpDraft.buttons.length + 1), label: '按钮', botAction: { type: 'reply_text', text: '' }, llmEffect: { mode: 'no_append', contextText: '' } })
          paintBody()
        }
        var bpSave = panel.querySelector('#dk-bp-save')
        if (bpSave) bpSave.onclick = saveBotplay

        // ── 🤖 让 AI 写(2026-10-05): 需求文本域 + 按钮 ──
        var bpReq = panel.querySelector('#dk-bp-req')
        if (bpReq) bpReq.oninput = function (e) { state.bpReq = e.target.value }
        var bpAi = panel.querySelector('#dk-bp-aiwrite')
        if (bpAi) bpAi.onclick = letAiWriteBotplay
        // ── 🤖 自定义事件: 重载模块 / 看源码 / 复制路径 ──
        var bpReload = panel.querySelector('#dk-bp-extreload')
        if (bpReload) bpReload.onclick = function () {
          var f = state.bpDraft && state.bpDraft.file ? String(state.bpDraft.file) : ''
          var eh = panel.querySelector('#dk-bp-exthint')
          state.bpExtBusy = '重载中…'
          if (eh) eh.textContent = '重载中…'
          apiPost('group/botplay-ext/reload', { ns: state.ns || 'im-qqbot', file: f }).then(function (d) {
            state.bpExtBusy = ''
            if (eh) eh.textContent = (d && d.ok) ? ('✓ ' + (d.msg || '已重载')) : ('✗ ' + ((d && (d.error || d.msg)) || '重载失败'))
            loadBotplayExt(true)
          }).catch(function (e) {
            state.bpExtBusy = ''
            if (eh) eh.textContent = '重载异常: ' + e.message
          })
        }
        var bpSrc = panel.querySelector('#dk-bp-extsrc')
        if (bpSrc) bpSrc.onclick = function () {
          var f = state.bpDraft && state.bpDraft.file ? String(state.bpDraft.file) : ''
          var eh = panel.querySelector('#dk-bp-exthint')
          if (!f) return
          if (eh) eh.textContent = '读取源码中…'
          api('group/botplay-ext/source', 'ns=' + encodeURIComponent(state.ns || 'im-qqbot') + '&file=' + encodeURIComponent(f)).then(function (d) {
            if (d && d.ok) { state.bpSrcText = d.text; state.bpSrcPath = d.path; paintBody() }
            else if (eh) eh.textContent = '✗ ' + ((d && (d.error || d.msg)) || '读取失败')
          }).catch(function (e) { if (eh) eh.textContent = '异常: ' + e.message })
        }
        var bpSrcClose = panel.querySelector('#dk-bp-srcclose')
        if (bpSrcClose) bpSrcClose.onclick = function () { state.bpSrcText = null; state.bpSrcPath = ''; paintBody() }
        var bpExtDir = panel.querySelector('#dk-bp-extdir')
        if (bpExtDir) bpExtDir.onclick = function () {
          var p = (state.bpExt && state.bpExt.dir) || ''
          if (!p) return
          copyText(p, '#dk-bp-exthint', '✓ 已复制扩展目录: ')
        }
        var bpExtEvents = panel.querySelector('#dk-bp-extevents')
        if (bpExtEvents) bpExtEvents.onclick = function () {
          var dr = (state.bpExt && state.bpExt.dataRoot) || ''
          if (!dr) return
          copyText(dr + '\\botplay-events.json', '#dk-bp-exthint', '✓ 已复制事件文件路径: ')
        }
      }
      // 复制文本到剪贴板(带老浏览器回落); hintSel 指定的元素里回显提示
      function copyText(text, hintSel, okPrefix) {
        var h = hintSel ? panel.querySelector(hintSel) : null
        var done = function () { if (h) h.textContent = (okPrefix || '已复制: ') + text }
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(done, function () { done() })
            return
          }
        } catch (e) { /* 回落 */ }
        done()
      }
      // 在 state.bpExt.mods 里按文件名找模块状态(插件未就绪时 bpExt 可能是 null)
      function bpExtOf(file) {
        if (!state.bpExt || !Array.isArray(state.bpExt.mods)) return null
        var f = String(file || '')
        for (var i = 0; i < state.bpExt.mods.length; i++) { if (state.bpExt.mods[i] && state.bpExt.mods[i].file === f) return state.bpExt.mods[i] }
        return null
      }
      // 路径优先用 host 报的绝对路径; host 没给就按数据根拼一个(至少让主人知道该去哪儿找)
      function pickPath(p, st) {
        if (p) return p
        var dr = (st && st.dataRoot) || (state.bpExt && state.bpExt.dataRoot) || ''
        return dr ? (dr + '\\.qqbot-extensions\\botplay\\' + String((state.bpDraft && state.bpDraft.file) || '')) : ''
      }
      // 🤖 让 AI 写自定义事件: 把需求文本域的内容交给 host 现拼提示词(附接口文档+契约), 再由它唤醒当前会话 AI
      function letAiWriteBotplay() {
        var h = panel.querySelector('#dk-bp-aihint')
        var reqEl = panel.querySelector('#dk-bp-req')
        var req = String((reqEl ? reqEl.value : state.bpReq) || '').trim()
        state.bpReq = req
        if (!req) { if (h) h.textContent = '✗ 先在输入框里写你要的事件需求(大白话就行)'; return }
        var hit = state.detectedHit
        if (!hit || !hit.peerId) { if (h) h.textContent = '✗ 顶栏「当前会话」不是 QQ 群/私聊 —— 先切到与 bot 的群或私聊会话, 才知道把需求发给谁'; return }
        var ns = hit.ns || state.ns
        // 顺手把"已占用的 id/文件名"一起带过去, 免得 AI 撞号(它自己也能读文件, 但这句更省事)
        var ids = (state.bpEvents || []).map(function (e) { return e.id }).filter(Boolean).join(', ')
        var files = (state.bpEvents || []).map(function (e) { return e.file }).filter(Boolean).join(', ')
        if (ids || files) req += '\n\n(小提示: 已经占用的事件 id: ' + (ids || '无') + '；已用模块文件: ' + (files || '无') + ' —— 请避开重名)'
        if (h) h.textContent = '发给 AI 中…(' + (hit.scope === 'group' ? '群' : '私聊') + '「' + (hit.name || '') + '」)'
        apiPost('group/botplay-ext/let-ai-write', { ns: ns || 'im-qqbot', scope: hit.scope, peerId: hit.peerId, requirement: req })
          .then(function (d) {
            if (h) h.textContent = (d && d.ok) ? ('✓ ' + d.msg + ' 写完记得点事件的「🔄 重载模块」') : ('✗ ' + ((d && (d.error || d.msg)) || '失败'))
          })
          .catch(function (e) { if (h) h.textContent = '异常: ' + e.message })
      }
      // QQ 键盘布局限制(实测): 键盘最多 5 行 × 每行最多 10 个按钮(10列时字会被截断, 建议每键仅填1字) → 行数=ceil(按钮数/每行数)≤5 才合法
      function bpRowCount(ev) {
        var per = Math.max(1, Math.min(10, Math.round(Number(ev.buttonsPerRow)) || 1))
        var n = (ev.buttons || []).length
        return { n: n, per: per, rows: Math.ceil(n / per) }
      }
      // 编辑器内实时刷新布局提示(改「每行按钮」时调用, 不重建 DOM 保输入焦点)
      function bpLayoutHint() {
        if (!state.bpDraft || !panel) return
        var el = panel.querySelector('#dk-bp-layout')
        if (!el) return
        var c = bpRowCount(state.bpDraft)
        var over = c.rows > 5
        el.textContent = '共 ' + c.n + ' 个 · 每行 ' + c.per + ' 个 → ' + c.rows + ' 行' + (over ? '(超 QQ 上限 5 行, 发卡会报错!)' : '(≤5 行 ✅)')
        el.style.color = over ? '#e03131' : '#2f9e44'
      }
      // 🎮 互动事件装配器: 读/存走独立文件路由(2026-09-10 M4.3: {dataRoot}/.qqbot/botplay-events.json)
      function loadBotplay() {
        if (state.tab !== 'bp') return
        api('group/botplay-events', state.ns ? 'ns=' + encodeURIComponent(state.ns) : '')
          .then(function (d) {
            if (d && d.ok && Array.isArray(d.events)) {
              state.bpEvents = JSON.parse(JSON.stringify(d.events))
              if (!state.bpDraft && state.bpEvents.length) { state.bpSel = 0; state.bpDraft = JSON.parse(JSON.stringify(state.bpEvents[0])) }
              else if (!state.bpEvents.length) { state.bpSel = null; state.bpDraft = null }
              paintBody()
            }
          }).catch(function () {})
        // 🤖 自定义事件模块状态(路径/是否存在/mtime/加载错误) —— 与事件列表并行拉, 不阻塞编辑器渲染
        loadBotplayExt(false)
      }
      // 🤖 自定义事件: 拉模块状态(有自定义事件才拉, 省一次请求)
      // repaint=true 时重绘(重载后要刷新"已加载/已改动"标记); 否则只更新 state, 不打断正在打字的主人
      function loadBotplayExt(repaint) {
        if (state.tab !== 'bp') return
        var hasExt = (state.bpEvents || []).some(function (e) { return !!(e && e.file && String(e.file).trim()) })
        if (!hasExt && !repaint) return
        api('group/botplay-ext/status', state.ns ? 'ns=' + encodeURIComponent(state.ns) : '')
          .then(function (d) {
            if (d && d.ok) { state.bpExt = d; if (repaint) paintBody() }
          }).catch(function () { /* 拉不到就按"未就绪"显示路径 */ })
      }
      function saveBotplay() {
        var hint = panel.querySelector('#dk-bp-hint')
        var ok = function (v) { if (hint) hint.textContent = v }
        // 草稿回写进列表(存在编辑中草稿时)
        if (state.bpDraft) {
          var draft = state.bpDraft
          if (!draft.id || !/^[A-Za-z0-9_-]+$/.test(draft.id)) { ok('⚠️ id 必填且只能 字母/数字/_/-'); return }
          if (!draft.name || !draft.name.trim()) { ok('⚠️ 事件名必填'); return }
          if (!Array.isArray(draft.buttons) || !draft.buttons.length) { ok('⚠️ 至少 1 个按钮'); return }
          var dupId = false
          state.bpEvents.forEach(function (ev, i) { if (ev.id === draft.id && i !== state.bpSel) dupId = true })
          if (dupId) { ok('⚠️ 事件 id 重复: ' + draft.id); return }
          var draftRow = bpRowCount(draft)
          if (draftRow.rows > 5) { ok('⚠️ 「' + draft.name + '」按钮布局超限: ' + draftRow.n + ' 个按钮 × 每行 ' + draftRow.per + ' 个 = ' + draftRow.rows + ' 行(QQ 键盘最多 5 行)'); return }
          if (state.bpSel !== null && state.bpEvents[state.bpSel]) state.bpEvents[state.bpSel] = JSON.parse(JSON.stringify(draft))
          else { state.bpEvents.push(JSON.parse(JSON.stringify(draft))); state.bpSel = state.bpEvents.length - 1 }
        }
        var badEv = null
        state.bpEvents.forEach(function (ev) { var c = bpRowCount(ev); if (c.rows > 5 && !badEv) badEv = { name: ev.name, per: c.per, rows: c.rows } })
        if (badEv) { ok('⚠️ 事件「' + badEv.name + '」每行 ' + badEv.per + ' 个 → ' + badEv.rows + ' 行, 超 QQ 5 行上限, 未保存'); return }
        if (hint) hint.textContent = '保存中…'
        apiPost('group/botplay-events', { ns: state.ns || 'im-qqbot', events: state.bpEvents }).then(function (d) {
          if (d && d.ok) { if (hint) hint.textContent = '✅ 已保存(共 ' + state.bpEvents.length + ' 个事件, live 热更已生效)' }
          else { if (hint) hint.textContent = '保存失败: ' + ((d && (d.error || d.msg)) || '未知错误') }
        }).catch(function () { if (hint) hint.textContent = '保存异常' })
      }
      // ── 💬 聊天视图: 数据拉取 / QQ 风格气泡渲染 / 顶部滚动分页 ──
      function chatPeerReady() {
        return state.sendScope === 'c2c' ? !!state.sendTo : !!state.gid
      }
      function chatPeerName() {
        return state.sendScope === 'c2c'
          ? ('私聊「' + (c2cSelName()) + '」')
          : ('群「' + (groupSelName()) + '」')
      }
      // 剥 Markdown 语法(移植自 gal-view transcript.mjs, 保留正文)让气泡像 QQ 纯文本
      function mdPlain(t) {
        if (typeof t !== 'string') return ''
        return t
          .replace(/^```[^\n]*$/gm, '')
          .replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, '')
          .replace(/\[([^\]\n]+)\]\([^)\n]*\)/g, '$1')
          .replace(/\*\*([^*\n]+)\*\*/g, '$1')
          .replace(/~~([^~\n]+)~~/g, '$1')
          .replace(/(^|[^*\w])\*([^*\n]+?)\*(?!\*)(?![*\w])/g, '$1$2')
          .replace(/`([^`\n]+)`/g, '$1')
          .replace(/^#{1,6}[ \t]+/gm, '')
          .replace(/^>[ \t]?/gm, '')
          .replace(/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, '')
          .replace(/^[-*+][ \t]+/gm, '')
          .replace(/^\d+\.[ \t]+/gm, '')
          .replace(/\r\n?/g, '\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim()
      }
      function chatTime(ts) {
        if (!ts) return ''
        var d = new Date(ts)
        if (isNaN(d.getTime())) return ''
        var p2 = function (n) { return String(n).padStart(2, '0') }
        var hm = p2(d.getHours()) + ':' + p2(d.getMinutes())
        var now = new Date()
        if (d.toDateString() === now.toDateString()) return hm
        return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm
      }
      // ★ P1-4：聊天 DOM 上限与按 seq 整组裁剪（绝不拆开同 seq 多行，防止 afterSeq/beforeSeq 游标永久跳过）
      var CHAT_CAP = 500
      function groupChatBySeq(items) {
        var groups = []
        for (var i = 0; i < items.length; i++) {
          var it = items[i]
          var s = it ? it.seq : undefined
          if (groups.length && groups[groups.length - 1].seq === s) groups[groups.length - 1].rows.push(it)
          else groups.push({ seq: s, rows: [it] })
        }
        return groups
      }
      function trimChatBySeq(items, cap, dropEnd) {
        if (!Array.isArray(items) || items.length <= cap) return { items: items || [], trimmed: false }
        var groups = groupChatBySeq(items)
        var total = items.length
        var trimmed = false
        while (total > cap && groups.length > 1) {
          var dropped = (dropEnd === 'oldest') ? groups.shift() : groups.pop()
          total -= dropped.rows.length
          trimmed = true
        }
        if (!trimmed) return { items: items, trimmed: false }
        var out = []
        for (var j = 0; j < groups.length; j++) {
          for (var k = 0; k < groups[j].rows.length; k++) out.push(groups[j].rows[k])
        }
        return { items: out, trimmed: true }
      }
      // reset=true 拉最新一页(清空重载); reset=false 用 chatOldest 加载更早并保持视口
      function loadChat(reset) {
        if (!state.ns) { renderChatList(); return }
        if (!chatPeerReady()) { invalidateChat(); state.chatErr = '先选一个群/私聊目标'; renderChatList(); return }
        if (state.chatBusy) return
        var reqSeq = ++_chatReqSeq
        var reqPeerKey = curChatPeerKey()
        var mode = reset ? 'chat' : 'more'
        state.chatBusy = mode
        state.chatErrObj = null
        if (reset) { state.chatItems = []; state.chatOldest = 0; state.chatNewest = 0; state.chatHasNewer = false; state.chatPeerKey = reqPeerKey }
        state._chatVer = (state._chatVer || 0) + 1
        var box = document.getElementById('dk-chat-box')
        var keep = 0
        var anchorInfo = null
        if (box && mode === 'more') {
          keep = box.scrollHeight - box.scrollTop
          var prevFirstSeq = state.chatItems.length ? state.chatItems[0].seq : 0
          if (prevFirstSeq) {
            var aEl = box.querySelector('.dk-crow[data-seq="' + String(prevFirstSeq) + '"]')
            anchorInfo = { seq: prevFirstSeq, offset: aEl ? (aEl.offsetTop - box.scrollTop) : 0, prepended: 0, trimmed: false }
          }
        }
        renderChatList() // 立即显示加载态
        var peerId = state.sendScope === 'c2c' ? state.sendTo : state.gid
        if (reset) state._chatWantBottom = true
        var q = 'ns=' + encodeURIComponent(state.ns) + '&scope=' + state.sendScope + '&peerId=' + encodeURIComponent(peerId) + '&limit=50'
        if (mode === 'more' && state.chatOldest > 0) q += '&beforeSeq=' + state.chatOldest
        apiR('chat/history', q, { ttl: 0 }).then(function (r) {
          if (reqSeq !== _chatReqSeq || reqPeerKey !== curChatPeerKey()) return
          state.chatBusy = ''
          if (!r.ok) {
            state.chatErrObj = r
            state.chatErr = r.err === 'network' ? '网络错误' : r.err === 'auth' ? '登录状态已失效' : ('加载失败（HTTP ' + r.status + '）')
            state._chatVer = (state._chatVer || 0) + 1
            renderChatList()
            return
          }
          var d = r.data
          try { state.chatDebug = (d && d.debug) || null } catch (e) { /* ignore */ }
          if (!d || !d.ok) { state.chatErr = (d && (d.error || d.msg)) || '加载失败'; state._chatVer = (state._chatVer || 0) + 1; renderChatList(); return }
          var list = (Array.isArray(d.items) ? d.items : []).filter(function (it) {
            return it && ((typeof it.text === 'string' && it.text) || (Array.isArray(it.images) && it.images.length))
          })
          if (mode === 'more') {
            var have = {}
            state.chatItems.forEach(function (x) { have[x.seq] = 1 })
            var prep = list.filter(function (x) { return !have[x.seq] })
            var merged = prep.concat(state.chatItems)
            var tr = trimChatBySeq(merged, CHAT_CAP, 'newest')
            state.chatItems = tr.items
            if (tr.trimmed) state.chatHasNewer = true
            if (anchorInfo) { anchorInfo.prepended = prep.length; anchorInfo.trimmed = tr.trimmed }
          } else {
            var tr0 = trimChatBySeq(list, CHAT_CAP, 'oldest')
            state.chatItems = tr0.items
            state.chatHasNewer = false
            if (tr0.trimmed) d.hasMore = true
          }
          state.chatPeerKey = reqPeerKey
          state.chatMore = d.hasMore === true
          state.chatErr = ''
          state.chatErrObj = null
          state.chatOldest = state.chatItems.length ? state.chatItems[0].seq : 0
          // 2026-10-01: 记住"已加载到的**最新事件 seq**" —— 滚轮增量刷新(loadChatNewer)的起点。
          //   ⚠️ 不能拿 d.tailSeq(= sess.seq = 下一个可用 seq): 正扫是 afterSeq+1 起, 记大会**漏一条/取不到**。
          var _maxSeq = 0
          state.chatItems.forEach(function (x) { var n = Number(x.seq); if (n > _maxSeq) _maxSeq = n })
          state.chatNewest = _maxSeq
          state._chatVer = (state._chatVer || 0) + 1
          renderChatList(mode === 'more' ? keep : null, mode === 'more' ? anchorInfo : null)
        }).catch(function () {
          if (reqSeq !== _chatReqSeq || reqPeerKey !== curChatPeerKey()) return
          state.chatBusy = ''
          state.chatErr = '网络错误'
          state.chatErrObj = { ok: false, err: 'network', status: 0, url: 'api/qqbot-settings/chat/history' }
          state._chatVer = (state._chatVer || 0) + 1
          renderChatList()
        })
      }
      // 文本里的 URL → 可点链接(2026-09-10 主人实测: "这个 jump_url 进不了 dock 聊天界面" ——
      // 卡片分享/ARK 里的 jump_url 在气泡里是纯文本, 点不动)。
      // ⚠️ 必须在 esc() 之后调用: 只对**已转义**的纯文本做替换, 拼进 href 的也是转义后的串 → 不开新的 XSS 面。
      function linkifyText(escaped) {
        return String(escaped || '').replace(/https?:\/\/[^\s<>"']+/g, function (u) {
          // 尾随标点不入链接(中文标点也剥), 避免把「。」「）」吃进 URL
          var trail = ''
          var m = u.match(/[.,;:!?，。；：！？、）)】」』"']+$/)
          if (m) { trail = m[0]; u = u.slice(0, u.length - trail.length) }
          if (!u) return trail
          return '<a class="dk-link" href="' + u + '" target="_blank" rel="noopener noreferrer" title="' + u + '">' + u + '</a>' + trail
        })
      }
      // ── 媒体地址归一(2026-09-13 主人要求: dock 聊天界面图片要**同时兼容 url 与本地路径/图库链接**) ──
      //   入站消息的图片已改为给**本地路径**(省 token、看图不用再下载), 浏览器直接拿 D:\… 当然加载不出来,
      //   于是统一转成同源直出 URL: /api/qqbot-settings/chat/raw-media?p=<本机路径>。
      //   http(s) / 已是 /api/... 的(含 sticker-img?id=xxx 图库链接) 一律原样。
      function chatMediaURL(u) {
        var s = String(u || '').trim()
        if (!s) return s
        if (/^(https?:|\/\/|\/api\/|data:|blob:)/i.test(s)) return s
        if (/^[A-Za-z]:[\\/]/.test(s) || /^\\\\/.test(s) || s.charAt(0) === '/') {
          return 'api/qqbot-settings/chat/raw-media?p=' + encodeURIComponent(s)
        }
        return s
      }
      // 图库兜底: 消息里记的本地路径是"当时"的(candidate→library 搬层后就失效),
      //   但文件名正是图库 id(12 位 sha1) → 加载失败时再用 sticker-img?id= 试一次(按 id 解析, 与层无关)
      function chatStickerFallback(src) {
        var s = String(src || '')
        if (s.indexOf('/chat/raw-media?p=') >= 0) {
          try { s = decodeURIComponent(s.split('p=')[1] || '') } catch (e) { /* 保持原样 */ }
        }
        var base = s.replace(/[?#].*$/, '').split(/[\\/]/).pop() || ''
        var idm = base.match(/^([0-9a-f]{12})\.([a-z0-9]{2,5})$/i)
        if (!idm) return ''
        var dd = ''
        try { dd = curDataDir() || '' } catch (e) { dd = '' }
        return 'api/qqbot-settings/sticker-img?id=' + encodeURIComponent(idm[1]) + (dd ? '&dataDir=' + encodeURIComponent(dd) : '')
      }
      // 2026-10-01: 状态行单独成函数 —— 增量追加新消息后只更新这行, 不重绘整个列表
      function updateChatStatus() {
        var st = document.getElementById('dk-chat-status')
        if (!st) return
        if (state.chatBusy === 'send') st.textContent = '发送中…'
        else if (chatFlash) st.textContent = chatFlash
        else if (state.chatBusy === 'new') st.textContent = '检查新消息…'
        else if (state.chatBusy) st.textContent = state.chatBusy === 'chat' ? '加载中…' : '加载更早…'
        else if (state.chatErr) st.textContent = state.chatErr
        else if (!state.chatItems.length) st.textContent = '暂无记录 —— 机器人和该目标聊过后会显示在这里'
        else st.textContent = '共 ' + state.chatItems.length + ' 条 · ' + chatPeerName() + (state.chatMore ? ' · 上滑加载更早' : ' · 已到最早')
          + (state.chatDebug ? ' ｜🔍 ' + state.chatDebug.seq + '/' + state.chatDebug.eventsLen + '/' + state.chatDebug.got : '')
        // 🔍 临时诊断（2026-10-04，定位"只显示最旧"用）：鼠标悬停看完整信息
        try { if (state.chatDebug) st.title = JSON.stringify(state.chatDebug) } catch (e) { /* ignore */ }
      }
      // 2026-10-01: 单条气泡 HTML 抽成函数 —— renderChatList 与"增量追加"共用同一套渲染
      function chatRowHTML(it) {
        {
          var isOut = it.dir === 'out'
          var who = isOut ? '我' : (it.sender || (state.sendScope === 'c2c' ? c2cSelName() : '群友'))
          var ava = isOut ? '🐳' : chatAvaOf(who)
          var meta = '<span>' + esc(who) + '</span>'
            + (it.tag ? '<span class="dk-ctag">' + esc(it.tag) + '</span>' : '')
            + '<span>' + esc(chatTime(it.time)) + '</span>'
          var imgs = (Array.isArray(it.images) ? it.images : []).map(function (m) {
            var u = typeof m === 'string' ? m : (m && m.url)
            var k = typeof m === 'string' ? 'image' : ((m && m.kind) || 'image')
            if (!u) return ''
            u = chatMediaURL(u) // 本机路径 → 同源直出 URL(兼容 url / 本地路径 / 图库链接)
            if (k === 'file') return '<a class="dk-file" href="' + esc(u) + '" target="_blank" rel="noopener" title="' + esc(u) + '">📎 ' + esc((m && m.name) || '文件') + '</a>'
            if (k === 'voice') return '<audio class="dk-audio" controls preload="metadata" src="' + esc(u) + '"></audio>'
            if (k === 'video') return '<video class="dk-video" controls preload="metadata" src="' + esc(u) + '"></video>'
            // 兜底链(按序试): ① 后端给的 QQ 链接(台账兜底, 本地文件被清了也能显示)
            //                      ② 图库 id 链接 sticker-img?id=(路径搬层后的旧路径救不回时用)
            var fbs = []
            if (m && m.fb && String(m.fb) !== String(u)) fbs.push(String(m.fb))
            var sf = chatStickerFallback(m, u)
            if (sf && sf !== u && fbs.indexOf(sf) < 0) fbs.push(sf)
            return '<img class="dk-img" loading="lazy" data-lb="' + esc(u) + '"' + (fbs.length ? ' data-fb="' + esc(JSON.stringify(fbs)) + '"' : '') + ' src="' + esc(u) + '" referrerpolicy="no-referrer" alt="[图片]">'
          }).join('')
          var txt = it.text ? chatRenderText(it.text) : ''
          return '<div class="dk-crow ' + (isOut ? 'out' : 'in') + '" data-seq="' + esc(it.seq) + '">'
            + '<div class="dk-ava">' + ava + '</div>'
            + '<div class="dk-cmain">'
            + '<div class="dk-cmeta">' + meta + '</div>'
            + '<div class="dk-cbubble">' + imgs + txt + '</div>'
            + '</div>'
            + '</div>'
        }
      }
      // ★ P1-4：改为在容器上单次事件委托（click / contextmenu / capture error），避免每次渲染 O(N) 重绑全部图片
      function bindChatImgs(root) {
        if (!root || root.__qqsImgDelegated) return
        root.__qqsImgDelegated = true
        var onImgOpen = function (e) {
          var img = e.target && e.target.closest ? e.target.closest('img.dk-img') : null
          if (!img || !root.contains(img)) return
          e.preventDefault(); e.stopPropagation()
          openLightbox(img.getAttribute('data-lb') || img.src)
        }
        root.addEventListener('click', onImgOpen)
        root.addEventListener('contextmenu', onImgOpen)
        // 加载失败 → 捕获阶段拦截 img error，按兜底链依次重试(QQ 链接 → 图库 id 链接)，全败才灰字提示
        root.addEventListener('error', function (e) {
          var img = e.target
          if (!img || img.tagName !== 'IMG' || !img.classList || !img.classList.contains('dk-img')) return
          var list = []
          try { list = JSON.parse(img.getAttribute('data-fb') || '[]') || [] } catch (err) { list = [] }
          var i = Number(img.getAttribute('data-fbi') || '0')
          if (Array.isArray(list) && i < list.length) {
            img.setAttribute('data-fbi', String(i + 1))
            img.setAttribute('data-lb', String(list[i]))
            img.src = String(list[i])
            return
          }
          img.outerHTML = '<span style="color:#888">[图加载失败]</span>'
        }, true)
      }
      function renderChatList(keepScrollOffset, anchorInfo) {
        var box = document.getElementById('dk-chat-box')
        if (!box) { state._chatDirty = true; return }
        bindChatImgs(box)
        updateChatStatus()
        box.__chatVer = state._chatVer
        box.__chatKey = curChatPeerKey()
        state._chatDirty = false
        state._chatWantBottom = false
        if (!state.chatItems.length) {
          if (state.chatBusy) {
            box.innerHTML = stateBox('loading', { v1Text: '加载中…' })
          } else if (!chatPeerReady()) {
            box.innerHTML = stateBox('noTarget', { v1Text: '先选一个群/私聊目标' })
          } else if (state.chatErrObj) {
            box.innerHTML = stateBox(state.chatErrObj.err, { status: state.chatErrObj.status, detail: errDetailOf(state.chatErrObj, 'chat/history'), v1Text: state.chatErr })
          } else if (state.chatErr) {
            box.innerHTML = stateBox('empty', { icon: '⚠️', title: state.chatErr, v1Text: state.chatErr })
          } else {
            box.innerHTML = stateBox('empty', { icon: '💬', title: '还没有聊天记录', sub: '该目标暂无活跃会话，发条消息开始聊天', v1Text: '还没有聊天记录(该目标暂无活跃会话)' })
          }
          return
        }
        var html = ''
        if (state.chatMore) html += '<div class="dk-chat-top">↑ 上滑加载更早消息</div>'
        html += state.chatItems.map(chatRowHTML).join('')
        html += state.chatHasNewer
          ? '<div class="dk-chat-bottom">↓ 继续加载更新的消息</div>'
          : '<div class="dk-chat-bottom">—— 会话尾部 · ' + esc(chatPeerName()) + ' ——</div>'
        box.innerHTML = html
        // 滚动: 刷新/切目标 → 滚到底; 上滚加载更早 / 同目标隐藏期间保留阅读位置 → 保持视口
        if (keepScrollOffset == null && !(anchorInfo && typeof anchorInfo.keepTop === 'number')) {
          // 2026-10-01 主人实测「打开 dock 显示的不是最新消息」：
          //   气泡里的图是 loading="lazy"，刚渲染时高度还没撑开 → 首次贴底其实只贴到"半截"，
          //   等图加载完内容变高，视口就停在中间了。
          // 2026-10-04 二次修复（主人又实测到：57 条带图的会话，打开后停在**最旧**那条）：
          //   原来的"定时补贴 4 次（最多 1.2 秒）"在图片加载慢时窗口早关了 ⇒ 之后图片撑开就再没人管。
          //   改**事件驱动**：① 未加载完的 img 在 load/error 后贴底；
          //                ② ResizeObserver 盯内容高度，一变高就贴底（覆盖懒加载/字体/视频等一切撑高）。
          //
          // 2026-10-04 三次修复（主人定位：**"自从记录滚动位置后，打开就不再默认最新了"**）：
          //   上一版用 wheel / touchstart / keydown 当"用户在滚"的判据 —— 太容易误触发
          //   （触控板轻点、焦点在面板里按键，甚至 image 的可聚焦元素都算），
          //   一旦被 cancel，`box.innerHTML = html` 后的新容器 scrollTop 就停在 0 = **最旧那条** ✗
          //   现在只看**真实滚动方向**：scrollTop 变小 = 用户主动往上翻 ⇒ 才停手。
          //   其他一律继续贴底，等于恢复"打开/刷新默认停在最新"的老行为。
          if (box.__stickCleanup) {
            try { box.__stickCleanup() } catch (e) {}
            box.__stickCleanup = null
          }
          var lastTop = box.scrollTop
          var userScrolledUp = false
          var disposedStick = false
          var rafId = 0
          var timers = []
          var onStickScroll = function () {
            var t = box.scrollTop
            if (t < lastTop - 6) userScrolledUp = true   // 往上翻 → 停手，别跟他抢
            else if (t + 6 >= box.scrollHeight - box.clientHeight) userScrolledUp = false  // 又回到底部 → 恢复跟随
            lastTop = t
          }
          try {
            box.addEventListener('scroll', onStickScroll, { passive: true })
          } catch (e) { /* 老浏览器忽略 */ }
          var stickBottom = function () { if (!disposedStick && !userScrolledUp) box.scrollTop = box.scrollHeight }
          box.scrollTop = box.scrollHeight
          // ① 图片加载完成 → 贴底
          try {
            var imgs = box.querySelectorAll('img')
            for (var ii = 0; ii < imgs.length; ii++) {
              if (imgs[ii].complete) continue
              imgs[ii].addEventListener('load', stickBottom, { once: true })
              imgs[ii].addEventListener('error', stickBottom, { once: true })
            }
          } catch (e) { /* ignore */ }
          // ② 内容高度变化 → 贴底（5 秒后停，重复渲染时先取消上一轮 rAF，避免叠加多个 60fps 回流循环）
          try {
            var t0 = Date.now()
            var lastH = box.scrollHeight
            var tick = function () {
              if (disposedStick || userScrolledUp) return
              var h = box.scrollHeight
              if (h !== lastH) {
                lastH = h
                box.scrollTop = box.scrollHeight
              }
              if (Date.now() - t0 < 5000) rafId = requestAnimationFrame(tick)
            }
            rafId = requestAnimationFrame(tick)
          } catch (e) { /* 没有 rAF 的环境忽略（下面还有定时补贴兜底） */ }
          // ③ 保底定时补贴（可随重渲染统一取消）
          ;[80, 240, 600, 1200, 2500].forEach(function (ms) {
            timers.push(setTimeout(stickBottom, ms))
          })
          box.__stickCleanup = function () {
            disposedStick = true
            try { box.removeEventListener('scroll', onStickScroll) } catch (e) {}
            if (rafId) { try { cancelAnimationFrame(rafId) } catch (e) {} rafId = 0 }
            timers.forEach(function (id) { try { clearTimeout(id) } catch (e) {} })
            timers.length = 0
          }
        }
        else if (anchorInfo && typeof anchorInfo.keepTop === 'number') {
          box.scrollTop = Math.min(Math.max(0, anchorInfo.keepTop), Math.max(0, box.scrollHeight - box.clientHeight))
        }
        else if (anchorInfo && anchorInfo.trimmed && anchorInfo.seq) {
          var newA = box.querySelector('.dk-crow[data-seq="' + String(anchorInfo.seq) + '"]')
          if (newA && newA.offsetTop > 0) box.scrollTop = Math.max(0, newA.offsetTop - (anchorInfo.offset || 0))
          else if (anchorInfo.prepended > 0 && box.scrollHeight > 0 && state.chatItems.length > 0) {
            box.scrollTop = Math.round((anchorInfo.prepended / state.chatItems.length) * box.scrollHeight)
          } else box.scrollTop = Math.max(0, box.scrollHeight - keepScrollOffset)
        }
        else box.scrollTop = Math.max(0, box.scrollHeight - keepScrollOffset)
        // 「↓ 最新」按钮：保留阅读位时按实际位置同步；其余渲染贴底默认收起；并按输入框实际高度重新定位
        //   （全屏 / 小屏 / textarea 变高时都不会压住输入区）
        try {
          var jbR = document.getElementById('dk-jump-latest')
          if (jbR) {
            if (state.chatHasNewer || (anchorInfo && typeof anchorInfo.keepTop === 'number')) syncJumpLatest(box)
            else jbR.classList.remove('on')
            var comp = document.querySelector('#qqs-dock-panel .dk-composer')
            jbR.style.bottom = (((comp && comp.offsetHeight) ? comp.offsetHeight : 66) + 10) + 'px'
          }
        } catch (e) { /* ignore */ }
      }
      // 2026-10-01 主人要求：滚轮向下 → **增量**追加新消息
      //   · 只 append 新气泡（不 box.innerHTML 重绘 → **不闪**）
      //   · **不动 scrollTop**（不跳位置；想看最新的自己继续滑）
      function appendChatRows(list) {
        var box = document.getElementById('dk-chat-box')
        if (!box || !Array.isArray(list) || !list.length) return
        var html = list.map(chatRowHTML).join('')
        var tail = box.querySelector('.dk-chat-bottom')
        if (tail) tail.insertAdjacentHTML('beforebegin', html)
        else box.insertAdjacentHTML('beforeend', html)
        box.__chatVer = state._chatVer
        box.__chatKey = curChatPeerKey()
        state._chatDirty = false
        bindChatImgs(box)
        // 追加内容**不会触发 scroll 事件** ⇒ 主动同步一次「↓ 最新」按钮的显隐
        //   （不含图片：图撑开导致的高度变化由上面 renderChatList 的 ResizeObserver 管）
        try { syncJumpLatest(box) } catch (e) { /* ignore */ }
      }
      // 滚轮触发的"取更新的消息"：afterSeq = 当前已加载的最新位置
      function loadChatNewer() {
        if (!state.ns || !chatPeerReady() || state.chatBusy) return
        var reqPeerKey = curChatPeerKey()
        if (state.chatPeerKey && state.chatPeerKey !== reqPeerKey) {
          invalidateChat(); loadChat(true); return
        }
        var after = Number(state.chatNewest || 0)
        if (!(after > 0)) { loadChat(true); return }   // 还没加载过 → 走整页首屏
        var reqSeq = ++_chatReqSeq
        state.chatBusy = 'new'
        updateChatStatus()
        var peerId = state.sendScope === 'c2c' ? state.sendTo : state.gid
        var q = 'ns=' + encodeURIComponent(state.ns) + '&scope=' + state.sendScope
          + '&peerId=' + encodeURIComponent(peerId) + '&afterSeq=' + after + '&limit=100'
        api('chat/history', q).then(function (d) {
          if (reqSeq !== _chatReqSeq || reqPeerKey !== curChatPeerKey()) return
          state.chatBusy = ''
          if (!d || !d.ok) { updateChatStatus(); return }
          var rawItems = Array.isArray(d.items) ? d.items : []
          var list = rawItems.filter(function (it) {
            return it && ((typeof it.text === 'string' && it.text) || (Array.isArray(it.images) && it.images.length))
          })
          // 去重键含 seq+方向+正文前缀 —— 群历史打包块里多条共用同一 seq, 只按 seq 去重会误删
          var keyOf = function (x) { return String(x.seq) + '|' + String(x.dir) + '|' + String(x.text || '').slice(0, 24) }
          var have = {}
          state.chatItems.forEach(function (x) { have[keyOf(x)] = 1 })
          // ⚠️ 2026-10-01 主人实测「向下滚后最新消息后面冒出历史消息」：
          //   群打包块([历史]…[/历史])会被拆成多条挂在**同一个新 seq** 上, 内容却是**更早**的消息;
          //   不过滤就会被当新事件整块接到列表尾部。只收"时间不早于列表尾部那条"的条目。
          var _tailT = state.chatItems.length ? (Number(state.chatItems[state.chatItems.length - 1].time) || 0) : 0
          var fresh = list.filter(function (x) {
            return !have[keyOf(x)] && (Number(x.time) || 0) >= _tailT
          })
          var reachedTail = d.hasMore !== true && rawItems.length < 100
          if (fresh.length) {
            var boxNow = document.getElementById('dk-chat-box')
            var atBottom = !!boxNow && (boxNow.scrollHeight - boxNow.scrollTop - boxNow.clientHeight) <= 40
            if (state.chatItems.length + fresh.length > CHAT_CAP) {
              if (!atBottom) {
                // 只要用户不在底部（或面板隐藏），无论 chatHasNewer 是否已为 true 都保护当前阅读位置，仅提示「↓ 最新」
                state.chatHasNewer = true
                state._chatVer = (state._chatVer || 0) + 1
                if (boxNow) {
                  var tailCap = boxNow.querySelector('.dk-chat-bottom')
                  if (tailCap) tailCap.textContent = '↓ 继续加载更新的消息'
                  boxNow.__chatVer = state._chatVer
                  boxNow.__chatKey = curChatPeerKey()
                } else {
                  state._chatDirty = true
                }
                try { var jbN = document.getElementById('dk-jump-latest'); if (jbN) jbN.classList.add('on') } catch (eJ) {}
                updateChatStatus()
                return
              }
              var trN = trimChatBySeq(state.chatItems.concat(fresh), CHAT_CAP, 'oldest')
              state.chatItems = trN.items
              if (trN.trimmed) {
                state.chatMore = true
                // ★ 必须把 chatOldest 更新为保留列表首条 seq，否则后续上翻会用旧游标跳过区间
                state.chatOldest = state.chatItems.length ? state.chatItems[0].seq : 0
              }
              if (reachedTail) state.chatHasNewer = false
              var _maxN = 0
              state.chatItems.forEach(function (x) { var n = Number(x.seq); if (n > _maxN) _maxN = n })
              state.chatNewest = _maxN
              state._chatVer = (state._chatVer || 0) + 1
              renderChatList()
              updateChatStatus()
              return
            }
            state.chatItems = state.chatItems.concat(fresh)
            if (reachedTail) state.chatHasNewer = false
            state._chatVer = (state._chatVer || 0) + 1
            if (document.getElementById('dk-chat-box')) appendChatRows(fresh)
            else state._chatDirty = true
          } else if (state.chatHasNewer && reachedTail) {
            state.chatHasNewer = false
            var tailEl = document.querySelector('#dk-chat-box .dk-chat-bottom')
            if (tailEl) tailEl.textContent = '—— 会话尾部 · ' + chatPeerName() + ' ——'
          }
          // 已加载位置 = 列表里最大的事件 seq（同 ①：不能用 tailSeq）
          state.chatItems.forEach(function (x) { var n = Number(x.seq); if (n > state.chatNewest) state.chatNewest = n })
          updateChatStatus()
        }).catch(function () { if (reqSeq !== _chatReqSeq) return; state.chatBusy = ''; updateChatStatus() })
      }
      // 聊天文本渲染(2026-09-13 引用消息功能): 把引用块渲染成"引用样式"气泡(左边框+灰底), 其余正文照常。
      //   2026-09-15 标记改短([引]…[/引][当前]) —— **新旧都认**, 否则老会话里的英文标记会显示成裸文本。
      function chatRenderText(t) {
        var src = String(t || '')
          .replace(/\[(?:当前|Current message)\]\s*/gi, '')
          // 2026-10-01: 历史块标记(新旧)一律剥掉 —— 后端已把历史段拆成独立气泡, 这里兜底老会话/异常残留
          .replace(/\[(?:\/?历史|\/?(?:Chat history begins|Chat history ends))\]/gi, '')
          // 后端把引用块折叠成 `[引用]` → 渲染成灰色提示文字, 别显示成裸方括号(也不该被当发送者)
          .replace(/\[引用\]/g, '↩ 引用上文')
          // 媒体标记残留兜底(后端已抽成缩略图/播放器): **只显文件名, 不把本机绝对路径暴露在气泡里**
          .replace(/\[(图片|附件|文件|语音|视频|音频|Image|Video|Voice|File|Attachment):\s*([^\]]*)\]/gi, function (all, tag, inner) {
            var s = String(inner || '').trim()
            if (!s) return ''
            var tg = String(tag).toLowerCase()
            var icon = (tg === '图片' || tg === 'image') ? '🖼'
              : (tg === '视频' || tg === 'video') ? '🎬'
                : (tg === '语音' || tg === '音频' || tg === 'voice') ? '🎵' : '📎'
            if (/^https?:/i.test(s)) return icon + ' 媒体'
            var nm = s.replace(/[?#].*$/, '').split(/[\\/]/).pop() || s
            return icon + ' ' + nm
          })
        var re = /\[(?:引|Quoted message begins)\]([\s\S]*?)\[\/(?:引|Quoted message ends)\]/g
        var parts = []
        var m, last = 0
        while ((m = re.exec(src)) !== null) {
          if (m.index > last) parts.push('<div>' + linkifyText(esc(mdPlain(src.slice(last, m.index)))) + '</div>')
          var q = (m[1] || '').replace(/^\s*\n/, '').replace(/\n\s*$/, '')
          parts.push('<div style="border-left:3px solid #5b7cfa;background:rgba(91,124,250,.10);padding:5px 9px;margin:2px 0 7px;border-radius:6px;color:#9fb0ff;font-size:var(--qqs-fs-sm,12px);white-space:pre-wrap">↩ ' + linkifyText(esc(mdPlain(q))) + '</div>')
          last = m.index + m[0].length
        }
        if (last < src.length) parts.push('<div>' + linkifyText(esc(mdPlain(src.slice(last)))) + '</div>')
        if (!parts.length) parts.push('<div>' + linkifyText(esc(mdPlain(src))) + '</div>')
        return parts.join('')
      }
      // 头像字符: 群友取昵称首字; 私聊/无名兜底
      function chatAvaOf(who) {
        var s = String(who || '').trim()
        if (!s) return '?'
        // 脏数据兜底(2026-10-01): 万一 sender 还是块标记/方括号壳, 别把 "[" 当头像字
        s = s.replace(/^[\[［(（【]+|[\]］)）】]+$/g, '').trim()
        if (!s || /^(?:历|历史|当前|引|引用|(?:Chat history|Quoted message|Current message)(?:\s+begins|\s+ends)?)$/i.test(s)) return '❔'
        try { return Array.from(s)[0] } catch (e) { return s[0] || '?' }
      }
      function setChatStatus(msg) {
        var st = document.getElementById('dk-chat-status')
        if (st) st.textContent = msg
      }
      // 结果提示: 短暂保留(列表刷新/计数不覆盖), 到期自动还原
      function flashStatus(msg, ms) {
        chatFlash = msg
        setChatStatus(msg)
        var hold = ms || 3500
        setTimeout(function () {
          if (chatFlash === msg) {
            chatFlash = ''
            var st = document.getElementById('dk-chat-status')
            if (st && st.textContent === msg) renderChatList()
          }
        }, hold)
      }
      var _lbKeyHandler = null
      function closeLightbox() {
        var ov = document.getElementById('qqs-lightbox')
        if (ov) ov.remove()
        if (_lbKeyHandler) {
          try { window.removeEventListener('keydown', _lbKeyHandler) } catch (e) {}
          _lbKeyHandler = null
        }
      }
      function openLightbox(url) {
        closeLightbox()
        var ov = document.createElement('div')
        ov.id = 'qqs-lightbox'
        ov.innerHTML = '<span class="lb-x">✕</span><img src="' + esc(url) + '" referrerpolicy="no-referrer" alt="图片">'
        document.body.appendChild(ov)
        ov.onclick = closeLightbox
        var x = ov.querySelector('.lb-x')
        if (x) x.onclick = function (e) { e.stopPropagation(); closeLightbox() }
        _lbKeyHandler = function (e) { if (e.key === 'Escape') closeLightbox() }
        window.addEventListener('keydown', _lbKeyHandler)
      }
      function chatUrls(text) {
        var out = []
        var re = /https?:\/\/[^\s]+/g
        var m
        while ((m = re.exec(String(text || ''))) !== null) {
          var u = m[0].replace(/[，。、；：,.;:!！?？)\]】》>」』]+$/, '')
          if (u) out.push(u)
        }
        return out
      }
      function chatKindOfMedia(fullText) {
        if (/\.(jpe?g|png|gif|webp|bmp)(\?|$)/i.test(fullText) || /\[(图片|img):/i.test(fullText)) return 'image'
        if (/\.(mp4|webm|mov|avi)(\?|$)/i.test(fullText) || /\[(视频|video):/i.test(fullText)) return 'video'
        if (/\.(mp3|wav|amr|silk|m4a|ogg)(\?|$)/i.test(fullText) || /\[(语音|voice|音频):/i.test(fullText)) return 'voice'
        return 'file'
      }
      function chatKindLbl(kind) {
        return kind === 'image' ? '图片' : kind === 'video' ? '视频' : kind === 'voice' ? '语音' : '文件'
      }
      // 把文本框里的 [MEDIA:kind|src] 拆出来(src 可为 http 链接或本机路径), 其余为纯文本段
      function chatSplitBbcode(t) {
        var medias = []
        var texts = []
        var re = /\[MEDIA:([^\]|]+)\|([^\]]+)\]/gi
        var m
        var last = 0
        while ((m = re.exec(String(t || ''))) !== null) {
          var pre = t.slice(last, m.index).trim()
          if (pre) texts.push(pre)
          medias.push({ kind: String(m[1]).toLowerCase(), src: String(m[2]).trim() })
          last = m.index + m[0].length
        }
        var tail = t.slice(last).trim()
        if (tail) texts.push(tail)
        // kind 中文兼容: [MEDIA:图片|…]
        medias.forEach(function (x) {
          if (x.kind === '图片' || x.kind === 'img') x.kind = 'image'
          else if (x.kind === '视频' || x.kind === 'video') x.kind = 'video'
          else if (x.kind === '语音' || x.kind === 'voice' || x.kind === '音频') x.kind = 'voice'
          else if (x.kind === '文件' || x.kind === 'file') x.kind = 'file'
          if (x.kind !== 'image' && x.kind !== 'video' && x.kind !== 'voice' && x.kind !== 'file') x.kind = 'file'
        })
        return { medias: medias, texts: texts }
      }
      // 冻结一次发送请求的收件人快照（避免多附件批次在途时切目标导致后续附件错发到另一会话）
      function captureChatTarget() {
        var sc = state.sendScope
        var pid = sc === 'c2c' ? state.sendTo : state.gid
        return {
          ns: state.ns || undefined,
          scope: sc,
          peerId: pid,
          insertContext: state.chatIns === true,
          peerKey: (state.ns || '') + '|' + sc + '|' + (pid || ''),
          sentText: state.chatText || '',
          _consumed: false,
        }
      }
      // 仅剥离本次实际发出的那段草稿，保留发送期间异步上传追加进来的新附件标签
      function consumeSentDraft(snap) {
        if (!snap || snap._consumed) return
        snap._consumed = true
        var sent = typeof snap.sentText === 'string' ? snap.sentText : null
        var stripSent = function (cur) {
          if (!cur) return ''
          if (sent == null || cur === sent) return ''
          if (sent && cur.indexOf(sent) === 0) return cur.slice(sent.length).replace(/^\n+/, '')
          return cur
        }
        var peerKey = snap.peerKey
        if (peerKey && state.chatDraftsBy && Object.prototype.hasOwnProperty.call(state.chatDraftsBy, peerKey)) {
          var nextStored = stripSent(state.chatDraftsBy[peerKey])
          if (nextStored) state.chatDraftsBy[peerKey] = nextStored
          else delete state.chatDraftsBy[peerKey]
        }
        if (peerKey === curChatPeerKey()) {
          var nextLive = stripSent(state.chatText || '')
          if (nextLive !== (state.chatText || '')) {
            state.chatText = nextLive
            if (peerKey && !/\|$/.test(peerKey)) {
              if (!state.chatDraftsBy) state.chatDraftsBy = {}
              if (nextLive) state.chatDraftsBy[peerKey] = nextLive
              else delete state.chatDraftsBy[peerKey]
            }
            state._chatTextDirty = true
            renderChatInput()
          }
        }
      }
      // 发送单条媒体: src 支持 http(s) 或本机绝对路径; 勾了🧠记入上下文时 host 写「用户代发」模拟消息
      function chatSendMediaOne(kind, src, targetSnap) {
        var snap = targetSnap || captureChatTarget()
        var body = { ns: snap.ns, scope: snap.scope, kind: kind }
        var peerId = snap.peerId
        if (!peerId) return Promise.resolve({ ok: false, msg: '未选目标' })
        body.peerId = peerId
        if (/^https?:\/\//i.test(src)) body.url = src
        else body.localPath = src
        body.insertContext = snap.insertContext === true
        body.relayText = src // 完整来源(路径/URL)进「用户代发」上下文, dock 可渲染/可读
        return apiPost('chat/media', body)
      }
      // 媒体来源的短描述(记入上下文用): 取文件名/链接尾
      function chatMediaDesc(src) {
        var s = String(src || '')
        var i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
        var base = i >= 0 ? s.slice(i + 1) : s
        base = base.replace(/[?&#].*$/, '')
        return base || '媒体'
      }
      // 发送中 UI: 禁用发送按钮/输入框/记入上下文开关(防连点与批次进行中误导切换), 按钮显示进度；同步记录状态供隐藏 pane 切回时恢复
      function setSending(on, label) {
        state._chatSending = !!on
        state._chatSendLabel = on ? (label || '发送中…') : ''
        var btn = document.getElementById('dk-chat-send')
        if (btn) { btn.disabled = !!on; btn.textContent = on ? (label || '发送中…') : '发送' }
        var ta = document.getElementById('dk-chat-input')
        if (ta) ta.disabled = !!on
        var insBtn = document.getElementById('dk-chat-ins')
        if (insBtn) insBtn.disabled = !!on
      }
      // 依次发送媒体列表, 全部成功后清空输入并刷新; 部分失败即停并提示（整批绑定发起时收件人快照）
      function chatSendMediaSeq(list, onDone, targetSnap) {
        if (!list.length) { if (onDone) onDone(); return }
        if (state.chatBusy) return // 防重入
        var snap = targetSnap || captureChatTarget()
        state.chatBusy = 'send'
        setSending(true, '发送中…')
        setChatStatus('正在发送 ' + list.length + ' 个媒体…')
        renderChatList()
        var i = 0
        var step = function () {
          setSending(true, '发送中 ' + (i + 1) + '/' + list.length)
          setChatStatus('正在发送' + chatKindLbl(list[i].kind) + ' ' + (i + 1) + '/' + list.length + '…(完成前勿再点发送)')
          chatSendMediaOne(list[i].kind, list[i].src, snap).then(function (d) {
            if (!d || !d.ok) {
              if (state.chatBusy === 'send') state.chatBusy = ''
              setSending(false)
              flashStatus('发送失败: ' + ((d && (d.msg || d.error)) || '未知') + '(输入已保留, 可改后重发)', 6000)
              if (snap.peerKey !== curChatPeerKey() && state.tab === 'chat') { paintBodyNow(); if (!state.chatBusy) loadChat(true) }
              return
            }
            i++
            if (i >= list.length) {
              consumeSentDraft(snap)
              if (state.chatBusy === 'send') state.chatBusy = ''
              setSending(false)
              flashStatus('已发送 ' + chatKindLbl(list[0].kind) + (list.length > 1 ? ' ×' + list.length : '') + ' ✓')
              if (onDone) onDone(snap)
              if (!state.chatBusy) {
                if (snap.peerKey === curChatPeerKey()) loadChat(true)
                else if (state.tab === 'chat') { paintBodyNow(); if (!state.chatBusy) loadChat(true) }
              }
            } else step()
          })
        }
        step()
      }
      // 发送入口(kindArg 保留兼容): 有 [MEDIA:…] → 逐条发媒体 + 剩余文字; 否则 纯链接自动判 / 纯文本
      function chatSend(kindArg) {
        if (state.chatBusy) { setChatStatus('正在发送中, 请稍候…'); return }
        if (!state.ns) { setChatStatus('先选账号实例(头部下拉)'); return }
        if (!chatPeerReady()) { setChatStatus('先选一个群/私聊目标'); return }
        var t = (state.chatText || '').trim()
        if (!t) { setChatStatus('先输入内容, 或用 📷插图/📎文件 加入媒体'); return }
        var snap = captureChatTarget()
        var blk = chatSplitBbcode(t)
        if (blk.medias.length) {
          chatSendMediaSeq(blk.medias, function (s) {
            if (blk.texts.length && !state.chatBusy) chatSendText(blk.texts.join('\n'), s)
          }, snap)
          return
        }
        var urls = chatUrls(t)
        if (!urls.length) { chatSendText(t, snap); return }
        var kind = chatKindOfMedia(t)
        // 纯链接: 自动当媒体发; 若有残留描述文字(去掉链接后), 媒体成功后补发
        var clean = t.replace(/https?:\/\/[^\s]+/g, '').replace(/\[(图片|附件|文件|语音|视频|音频):\s*\]/g, '').replace(/\[Attachment:[^\]]*\]/g, '').trim()
        chatSendMediaSeq([{ kind: kind, src: urls[0] }], function (s) { if (clean && !state.chatBusy) chatSendText(clean, s) }, snap)
      }
      function chatSendText(t, targetSnap) {
        if (state.chatBusy) return // 防重入(媒体后补发文本也要等空闲)
        var snap = targetSnap || captureChatTarget()
        // @ mention: 输入框里的 @<32hex> → QQ 高亮 <@openid>(先保护已手输的 <@…>)
        if (snap.scope === 'group') {
          t = String(t || '').replace(/<@([A-Za-z0-9]{32})>/g, '\u0001AT$1\u0001')
            .replace(/@([A-Za-z0-9]{32})(?![A-Za-z0-9])/g, '<@$1>')
            .replace(/\u0001AT([A-Za-z0-9]{32})\u0001/g, '<@$1>')
        }
        state.chatBusy = 'send'
        setSending(true, '发送中…')
        setChatStatus('正在发送文本…')
        renderChatList()
        var body = { text: t, ns: snap.ns, insertContext: snap.insertContext === true }
        if (snap.scope === 'c2c') body.openid = snap.peerId
        else body.gid = snap.peerId
        apiPost(snap.scope === 'c2c' ? 'chat/send' : 'group/send', body).then(function (d) {
          if (state.chatBusy === 'send') state.chatBusy = ''
          setSending(false)
          if (d && d.ok) {
            consumeSentDraft(snap)
            flashStatus(d.msg || '已发送 ✓')
            if (snap.peerKey === curChatPeerKey()) loadChat(true)
            else if (state.tab === 'chat') { paintBodyNow(); if (!state.chatBusy) loadChat(true) }
          } else {
            flashStatus((d && (d.msg || (d.err && d.err.human) || d.error)) || '发送结果未知', 6000)
            if (snap.peerKey !== curChatPeerKey() && state.tab === 'chat') { paintBodyNow(); if (!state.chatBusy) loadChat(true) }
          }
        })
      }
      // ── @ mention: 输入框敲 @ 自动弹成员候选, 支持继续输入过滤(昵称/ID) ──
      function chatAtKey() { return (state.ns || '') + ':' + (state.gid || '') }
      function chatLoadAtMembers() {
        if (state.sendScope === 'c2c' || !state.gid) { atM.members = []; chatAtClose(); return }
        var k = chatAtKey()
        if (atM.key === k && atM.members.length) return
        atM.key = k
        var q = 'gid=' + encodeURIComponent(state.gid) + (state.ns ? '&ns=' + encodeURIComponent(state.ns) : '')
        api('group/members_local', q).then(function (d) {
          if (atM.key !== chatAtKey()) return
          atM.members = (d && d.ok && Array.isArray(d.members) ? d.members : []).map(function (m) { return { mid: m.mid, name: m.name || '' } })
          if (atM.open) chatAtRender()
        })
      }
      // 光标前最近一个 @(到光标为止无空格/换行/@): 返回 {start, kw}
      function chatAtCtx(text, caret) {
        var head = String(text || '').slice(0, caret)
        var m = /@([^\s@]*)$/.exec(head)
        if (!m) return null
        return { start: caret - m[0].length, kw: m[1] }
      }
      function chatAtScan() {
        var ta = document.getElementById('dk-chat-input')
        if (!ta) return
        var v = ta.value || ''
        var c = ta.selectionStart == null ? v.length : ta.selectionStart
        var ctx = chatAtCtx(v, c)
        if (!ctx) { chatAtClose(); return }
        if (!atM.members.length) chatLoadAtMembers()
        atM.open = true
        atM.kw = String(ctx.kw).toLowerCase()
        atM.idx = 0
        atM.range = ctx
        chatAtRender()
      }
      function chatAtList() {
        if (!atM.open) return []
        var kw = atM.kw
        if (!kw) return atM.members
        return atM.members.filter(function (m) {
          return (m.name || '').toLowerCase().indexOf(kw) >= 0 || String(m.mid || '').indexOf(kw) >= 0
        })
      }
      function chatAtRender() {
        var pop = document.getElementById('dk-at-pop')
        if (!pop) return
        if (!atM.open) { pop.style.display = 'none'; return }
        var list = chatAtList()
        if (!list.length) { pop.style.display = 'block'; pop.innerHTML = '<div class="dk-at-empty">没有匹配的群成员(成员需先发过言)</div>'; return }
        pop.style.display = 'block'
        pop.innerHTML = list.map(function (m, i) {
          return '<div class="dk-at-item' + (i === atM.idx ? ' on' : '') + '" data-mid="' + esc(m.mid) + '">'
            + '<span>@' + esc(m.name || '(未知名)') + '</span>'
            + '<span style="color:#99a">' + esc(String(m.mid).slice(0, 6)) + '…</span></div>'
        }).join('')
        Array.prototype.forEach.call(pop.querySelectorAll('.dk-at-item'), function (el) {
          el.onmousedown = function (ev) { ev.preventDefault(); chatAtPick(el.getAttribute('data-mid')) }
        })
      }
      function chatAtPick(mid) {
        if (mid == null || !atM.range) return
        var ta = document.getElementById('dk-chat-input')
        if (!ta) return
        var v = state.chatText || ''
        var caret = ta.selectionStart == null ? v.length : ta.selectionStart
        if (caret < atM.range.start) caret = v.length
        state.chatText = v.slice(0, atM.range.start) + '@' + mid + ' ' + v.slice(caret)
        if (!state.chatDraftsBy) state.chatDraftsBy = {}
        var atCk = curChatPeerKey()
        if (atCk && !/\|$/.test(atCk)) state.chatDraftsBy[atCk] = state.chatText
        state._chatTextDirty = true
        chatAtClose()
        renderChatInput()
        ta.focus()
        var pos = atM.range.start + 1 + String(mid).length + 1
        try { ta.setSelectionRange(pos, pos) } catch (e) { /* 忽略 */ }
      }
      function chatAtClose() {
        atM.open = false
        var pop = document.getElementById('dk-at-pop')
        if (pop) pop.style.display = 'none'
      }
      function chatKindOfFile(f) {
        var t = String((f && f.type) || '').toLowerCase()
        var n = String((f && f.name) || '').toLowerCase()
        if (t.indexOf('image/') === 0 || /\.(jpe?g|png|gif|webp|bmp)$/.test(n)) return 'image'
        if (t.indexOf('video/') === 0 || /\.(mp4|webm|mov|avi)$/.test(n)) return 'video'
        if (t.indexOf('audio/') === 0 || /\.(mp3|wav|amr|silk|m4a|ogg)$/.test(n)) return 'voice'
        return 'file'
      }
      function chatFileExt(f) {
        var n = String((f && f.name) || '')
        var i = n.lastIndexOf('.')
        var e = i >= 0 ? n.slice(i + 1).toLowerCase() : ''
        if (/^[a-z0-9]{1,6}$/.test(e)) return e
        return 'bin'
      }
      // 把 [MEDIA:kind|src] 追加进目标会话草稿(不清空已有内容；支持异步上传完成后落回原发起会话)
      function chatInsertMedia(kind, src, targetKey) {
        var tag = '[MEDIA:' + chatKindLbl(kind) + '|' + src + ']'
        var curKey = curChatPeerKey()
        if (targetKey && targetKey !== curKey) {
          if (!/\|$/.test(targetKey)) {
            if (!state.chatDraftsBy) state.chatDraftsBy = {}
            var prevOther = state.chatDraftsBy[targetKey] || ''
            if (prevOther && !/\n$/.test(prevOther)) prevOther += '\n'
            state.chatDraftsBy[targetKey] = prevOther + tag
          }
          return false
        }
        var cur = state.chatText || ''
        if (cur && !/\n$/.test(cur)) cur += '\n'
        state.chatText = cur + tag
        if (!state.chatDraftsBy) state.chatDraftsBy = {}
        if (curKey && !/\|$/.test(curKey)) state.chatDraftsBy[curKey] = state.chatText
        state._chatTextDirty = true
        renderChatInput()
        var ta = document.getElementById('dk-chat-input')
        if (ta) { ta.focus(); ta.scrollTop = ta.scrollHeight }
        setChatStatus('已插入 ' + chatKindLbl(kind) + ', 点发送即可发出')
        return true
      }
      // 处理选中的文件: 有本机路径(Electron 场景)直接用; 否则流式上传到 bot 临时目录拿路径（绑定发起时的会话草稿）
      function chatIngestFiles(files, fromPicker) {
        var list = Array.isArray(files) ? files : []
        if (!list.length) return
        if (!state.ns || !chatPeerReady()) {
          if (fromPicker) { var fp0 = document.getElementById('dk-chat-file'); if (fp0) fp0.value = '' }
          setChatStatus(!state.ns ? '先选账号实例(头部下拉)' : '先选一个群/私聊目标再上传附件')
          return
        }
        var uploadKey = curChatPeerKey()
        var uploadNs = state.ns || ''
        var total = list.length
        var done = 0
        var finish = function () { done++; if (fromPicker && done >= total) { var fp = document.getElementById('dk-chat-file'); if (fp) fp.value = '' } }
        list.forEach(function (f) {
          var kind = chatKindOfFile(f)
          var directPath = ''
          try { if (f.path && /^[a-zA-Z]:[\\/]/.test(String(f.path))) directPath = String(f.path) } catch (e) { directPath = '' }
          if (directPath) { chatInsertMedia(kind, directPath, uploadKey); finish(); return }
          if (f.size > 300 * 1024 * 1024) { setChatStatus('「' + (f.name || '文件') + '」超过 300MB 上限, 请手动输入本机路径'); finish(); return }
          // 一律走流式上传(不限 ~5MB): 浏览器把 File 直接当 body 传, host 写盘后返回本机路径
          var ext = chatFileExt(f)
          setChatStatus('正在上传 ' + (f.name || '文件') + '…')
          var q = 'ns=' + encodeURIComponent(uploadNs) + '&ext=' + encodeURIComponent(ext)
          fetch('api/qqbot-settings/chat/upload-raw?' + q, {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream' },
            body: f,
          }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (d) {
            if (d && d.ok && d.path) {
              var samePeer = chatInsertMedia(kind, d.path, uploadKey)
              setChatStatus(samePeer
                ? ('已上传 ' + (f.name || '文件') + ', 点发送即可发出')
                : ('已上传 ' + (f.name || '文件') + ', 已存入原会话草稿'))
            }
            else setChatStatus('上传失败: ' + ((d && (d.error || d.msg)) || '未知'))
            finish()
          }).catch(function () { setChatStatus('上传失败(网络错误)'); finish() })
        })
      }
      // ★ P2-6：宽面板聊天双栏左栏（群 / 私聊对象列表 + 点击切换目标）
      function renderChatSide() {
        var box = qPane('#dk-chat-side-list')
        if (!box) return
        if (!box.__sideDelegated) {
          box.__sideDelegated = true
          box.addEventListener('click', function (e) {
            var btn = e.target && e.target.closest ? e.target.closest('button[data-cs-id]') : null
            if (!btn) return
            if (isChatSendingNow()) {
              flashStatus('正在发送中，请等待发送完成后再切换会话')
              return
            }
            var prevKeySide = curChatPeerKey()
            var sc = btn.getAttribute('data-cs-scope') || 'group'
            var id = btn.getAttribute('data-cs-id') || ''
            if (!id) return
            var changed = (state.sendScope !== sc) || (sc === 'c2c' ? state.sendTo !== id : state.gid !== id)
            state.sendScope = sc
            if (sc === 'c2c') state.sendTo = id
            else state.gid = id
            state.wantPeer = null
            state.msg = ''
            if (changed) {
              switchChatDraft(prevKeySide, curChatPeerKey())
              invalidateChat()
              paintBodyNow()
              loadChat(true)
            } else {
              renderChatSide()
            }
          })
        }
        var q = String(state.chatSideQ || '').trim().toLowerCase()
        var gs = (state.groups || []).filter(function (g) {
          if (!g || !g.gid) return false
          if (!q) return true
          return String(g.name || '').toLowerCase().indexOf(q) >= 0 || String(g.gid).toLowerCase().indexOf(q) >= 0
        })
        var cs = (state.c2cs || []).filter(function (c) {
          if (!c || !c.id) return false
          if (!q) return true
          return String(c.name || '').toLowerCase().indexOf(q) >= 0 || String(c.id).toLowerCase().indexOf(q) >= 0
        })
        var rowOf = function (sc, id, name, ts) {
          var on = (sc === 'c2c') ? (state.sendScope === 'c2c' && state.sendTo === id) : (state.sendScope !== 'c2c' && state.gid === id)
          var nm = name || (sc === 'c2c' ? ('私聊 ' + String(id).slice(-6)) : ('群 ' + String(id).slice(-6)))
          var ava = String(nm).trim().charAt(0) || (sc === 'c2c' ? '私' : '群')
          var sub = (ts ? fmtRosterTime(ts) + ' · ' : '') + (String(id).length > 8 ? '…' + String(id).slice(-6) : String(id))
          return '<button type="button" class="dk-chat-side-item' + (on ? ' is-on' : '') + '" data-cs-scope="' + sc + '" data-cs-id="' + esc(id) + '">'
            + '<span class="dk-chat-side-ava">' + esc(ava) + '</span>'
            + '<span class="dk-chat-side-meta"><span class="dk-chat-side-name">' + esc(nm) + '</span><span class="dk-chat-side-sub">' + esc(sub) + '</span></span>'
            + '</button>'
        }
        var html = ''
        if (gs.length) {
          html += '<div class="dk-chat-side-sec">👥 群（' + gs.length + '）</div>'
          gs.forEach(function (g) { html += rowOf('group', g.gid, g.name, g.lastAt) })
        }
        if (cs.length) {
          html += '<div class="dk-chat-side-sec">👤 私聊（' + cs.length + '）</div>'
          cs.forEach(function (c) { html += rowOf('c2c', c.id, c.name, c.lastSeen) })
        }
        if (!html) {
          html = '<div class="dk-msg" style="padding:12px 6px;text-align:center">' + (q ? '没有匹配的会话' : '暂无群/私聊对象') + '</div>'
        }
        if (box.__sideHtml !== html) {
          box.innerHTML = html
          box.__sideHtml = html
        }
      }
      function renderChatInput() {
        var ta = document.getElementById('dk-chat-input')
        if (ta) { ta.value = state.chatText || ''; state._chatTextDirty = false }
        var n = document.getElementById('dk-chat-cnt')
        if (n) n.textContent = (state.chatText || '').length + '/2000'
      }
      function renderJoinList() {
        var box = qPane('#dk-join-list')
        if (!box) return
        var badgeEl = panel.querySelector('.dk-join-badge')
        if (!box.__joinDelegated) {
          box.__joinDelegated = true
          box.addEventListener('click', function (e) {
            var btn = e.target && e.target.closest ? e.target.closest('button[data-ap]') : null
            if (!btn) return
            doApprove(btn.getAttribute('data-mid'), btn.getAttribute('data-ap'))
          })
        }
        if (!state.gid) { box.__isMorph = false; box.innerHTML = stateBox('noTarget', { v1Text: '请先选择目标群' }); return }
        if (state.joins === null) { box.__isMorph = false; box.innerHTML = stateBox('loading', { v1Text: '加载中…' }); return }
        if (state.joinsErrObj) {
          box.__isMorph = false
          box.innerHTML = errStateBox(state.joinsErrObj, 'group/join_requests', '加载入群申请失败')
          return
        }
        if (state.joins.length === 0) {
          box.__isMorph = false
          box.innerHTML = stateBox('empty', { icon: '✅', title: '当前没有待审批的入群申请', v1Text: '当前没有待审批的入群申请 ✓' })
          return
        }
        morphList(box, state.joins, function (j) { return j.member_openid }, function (j) {
          var busying = state.busy === 'ap-' + j.member_openid
          return '<div class="dk-item">'
            + '<span style="font-weight:600">' + esc(j.username) + '</span>'
            + '<span style="color:#999;font-size:var(--qqs-fs-sm,12px)">' + esc(j.source) + '</span>'
            + (j.verify ? '<span style="color:#666;font-size:var(--qqs-fs-sm,12px)">验证: ' + esc(j.verify) + '</span>' : '')
            + (j.risk ? '<span style="color:#c23131;font-size:var(--qqs-fs-sm,12px)">⚠ ' + esc(j.risk) + '</span>' : '')
            + '<span style="flex:1"></span>'
            + '<button class="dk-btn ok" data-ap="approve" data-mid="' + esc(j.member_openid) + '"' + (busying ? ' disabled' : '') + '>' + (busying ? '处理中…' : '通过') + '</button>'
            + '<button class="dk-btn no" data-ap="decline" data-mid="' + esc(j.member_openid) + '"' + (busying ? ' disabled' : '') + '>拒绝</button>'
            + '</div>'
        })
        if (badgeEl) { badgeEl.style.display = 'inline-block'; badgeEl.textContent = state.joins.length }
      }
      function renderMemberList() {
        var box = qPane('#dk-member-list')
        if (!box) return
        if (!box.__memDelegated) {
          box.__memDelegated = true
          box.addEventListener('input', function (e) {
            var inp = e.target && e.target.closest ? e.target.closest('input[data-min]') : null
            if (!inp) return
            var mid = inp.getAttribute('data-min')
            if (!state.muteSecsBy || typeof state.muteSecsBy !== 'object') state.muteSecsBy = {}
            if (mid) state.muteSecsBy[mid] = inp.value
          })
          box.addEventListener('click', function (e) {
            var btn = e.target && e.target.closest ? e.target.closest('button[data-mute]') : null
            if (!btn) return
            var mid = btn.getAttribute('data-mute')
            var row = btn.closest ? (btn.closest('.dk-item') || btn.closest('.dk-vrow')) : null
            var rowInp = row ? row.querySelector('input[data-min]') : null
            var liveVal = rowInp && rowInp.value != null && rowInp.value !== '' ? rowInp.value : null
            var byMap = state.muteSecsBy && state.muteSecsBy[mid]
            var mins = liveVal != null ? liveVal : ((byMap != null && byMap !== '') ? byMap : (state.muteSecs || 60))
            doMute(mid, 'mute', Number(mins || 60) * 60)
          })
        }
        var stat = qPane('#dk-member-stat')
        if (!state.gid) { clearVlist(box); box.__isMorph = false; if (stat) stat.textContent = ''; box.innerHTML = stateBox('noTarget', { v1Text: '请先选择目标群' }); return }
        if (state.members === null) { clearVlist(box); box.__isMorph = false; if (stat) stat.textContent = ''; box.innerHTML = stateBox('loading', { v1Text: '加载中…' }); return }
        if (state.membersErrObj) {
          clearVlist(box); box.__isMorph = false
          if (stat) stat.textContent = ''
          box.innerHTML = errStateBox(state.membersErrObj, 'group/members_local', '加载成员列表失败')
          return
        }
        if (state.members.length === 0) {
          clearVlist(box); box.__isMorph = false
          if (stat) stat.textContent = ''
          box.innerHTML = stateBox('empty', { icon: '👥', title: '暂无成员记录', sub: '群友发言后自动出现（官方成员列表未开放）', v1Text: '暂无成员记录 —— 群友发言后自动出现(官方成员列表未开放)' })
          return
        }
        var q = String(state.memberQ || '').trim().toLowerCase()
        var list = q
          ? state.members.filter(function (m) {
              return String(m.name || '').toLowerCase().indexOf(q) >= 0 || String(m.mid || '').toLowerCase().indexOf(q) >= 0
            })
          : state.members
        if (stat) stat.textContent = q ? ('匹配 ' + list.length + '/' + state.members.length + ' 人') : ('共 ' + state.members.length + ' 人')
        if (list.length === 0) {
          clearVlist(box); box.__isMorph = false
          box.innerHTML = stateBox('empty', { icon: '🔍', title: '没有匹配的群成员', sub: '换个昵称或 ID 关键词试试', v1Text: '没有匹配的群成员' })
          return
        }
        var rowHtml = function (m) {
          var busying = state.busy === 'm-' + m.mid
          var byMap = state.muteSecsBy && state.muteSecsBy[m.mid]
          var minsVal = (byMap != null && byMap !== '') ? byMap : state.muteSecs
          return '<div class="dk-item" style="width:100%;box-sizing:border-box">'
            + '<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(m.name || '(未知名)') + ' · ' + esc(String(m.mid).slice(0, 10)) + '…</span>'
            + '<input class="qqs-txt" data-min="' + esc(m.mid) + '" type="number" min="1" value="' + esc(minsVal) + '" style="width:64px">'
            + '<span style="color:#999;font-size:var(--qqs-fs-sm,12px)">分钟</span>'
            + '<button class="dk-btn no" data-mute="' + esc(m.mid) + '"' + (busying ? ' disabled' : '') + '>' + (busying ? '处理中…' : '禁言') + '</button>'
            + '</div>'
        }
        var vFilterKey = String(state.gid || '') + '|' + q
        if (box.__vFilterKey !== vFilterKey) {
          box.__vFilterKey = vFilterKey
          box.scrollTop = 0
        }
        if (list.length > 200) {
          vlist(box, list, memberRowH(), rowHtml)
        } else {
          clearVlist(box)
          morphList(box, list, function (m) { return m.mid }, rowHtml)
        }
      }
      function renderMuteList() {
        var box = qPane('#dk-mute-list')
        if (!box) return
        if (!box.__muteDelegated) {
          box.__muteDelegated = true
          box.addEventListener('click', function (e) {
            var btn = e.target && e.target.closest ? e.target.closest('button[data-um]') : null
            if (!btn) return
            doMute(btn.getAttribute('data-um'), 'unmute')
          })
        }
        if (!state.gid) { box.__isMorph = false; box.innerHTML = stateBox('noTarget', { v1Text: '请先选择目标群' }); return }
        if (state.mutes === null) { box.__isMorph = false; box.innerHTML = stateBox('loading', { v1Text: '加载中…' }); return }
        if (state.mutesErrObj) {
          box.__isMorph = false
          box.innerHTML = errStateBox(state.mutesErrObj, 'group/mute_state', '加载禁言列表失败')
          return
        }
        if (state.mutes.length === 0) {
          box.__isMorph = false
          box.innerHTML = stateBox('empty', { icon: '🔇', title: '没有正在禁言的成员', v1Text: '没有正在禁言的成员' })
          return
        }
        morphList(box, state.mutes, function (m) { return m.member_openid }, function (m) {
          var busying = state.busy === 'm-' + m.member_openid
          return '<div class="dk-item">'
            + '<span style="flex:1">' + esc(m.username || String(m.member_openid).slice(0, 12)) + '</span>'
            + '<span style="color:#999;font-size:var(--qqs-fs-sm,12px)">至 ' + esc(String(m.expire || '').replace('T', ' ').slice(0, 16)) + '</span>'
            + '<button class="dk-btn" data-um="' + esc(m.member_openid) + '"' + (busying ? ' disabled' : '') + '>' + (busying ? '处理中…' : '解除') + '</button>'
            + '</div>'
        })
      }
      function renderPanel() {
        panel.innerHTML = '<div class="dk-h"></div><div class="dk-detect"></div><div class="dk-b"></div>'
        _activePane = null
        paintHead(); paintDetect(); paintBodyNow()
        if (state.tab === 'join') loadJoins()
        // 每次展开都重查当前 web 会话(跟随主人切换会话; 不打断已有手动选择)
        if (sessionsSvc || true) { reDetectAndSelect() }
      }
      // 检测状态条: 显示 web 当前会话的 sessionId 与反查结果(悬浮球调试/自动选中依据)
      function paintDetect() {
        if (!panel || !open) return
        var d = panel.querySelector('.dk-detect')
        if (!d) return
        var det = state.detected
        var sids = (det && det.sid) || ''
        var srcLbl = det ? (det.src === 'sessions.list' ? 'sessions.list' : det.src === 'localStorage' ? 'localStorage' : '未检测到') : '检测中…'
        var hit = state.detectedHit
        var hitTxt = '未命中 QQ 会话'
        if (hit) {
          hitTxt = (hit.scope === 'group' ? '群「' : '私聊「') + esc((hit.name || '') + '」' + (hit.ns ? ' [' + hit.ns + ']' : '')) + (hit.peerId ? ' · ' + hit.peerId.slice(0, 10) + '…' : '')
        }
        d.innerHTML = '<div class="dk-det" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:6px 14px;background:#f4f0ff;border-bottom:1px solid #efe8ff;font-size:var(--qqs-fs-sm,12px);color:#4a3a9f">'
          + '<span style="font-weight:700">📡 当前会话</span>'
          + '<span class="dk-det-src" style="color:#666">来源:' + esc(srcLbl) + '</span>'
          + (sids ? '<code class="dk-sid" style="font-size:var(--qqs-fs-xs,11px);background:#fff;border:1px solid #e3d9ff;border-radius:5px;padding:1px 6px">' + esc(sids.slice(0, 36)) + (sids.length > 36 ? '…' : '') + '</code>' : '<span style="color:#999">(无)</span>')
          + '<span class="dk-det-hit" style="color:#2f9e44">→ ' + hitTxt + '</span>'
          + '<button class="dk-btn" id="dk-redetect" style="padding:1px 8px;font-size:var(--qqs-fs-xs,11px);margin-left:auto">🔄 重查</button>'
          + '</div>'
        var btn = d.querySelector('#dk-redetect')
        if (btn) btn.onclick = function () { reDetectAndSelect() }
      }
      // 重新检测当前 web 会话并自动选中对应 QQ 目标
      function reDetectAndSelect() {
        state.detected = null; state.detectedHit = null
        state.wantPeer = null
        paintDetect()
        lookupCurrentSession(function (hit) {
          // ⚠️ 2026-09-28 修：只滤 disabled 不够 —— 插件 bundle 自动注入的「幽灵实例」
          //   (id: im-qqbot，凭据是占位符 __FROM_ENV__) 的 disabled 是 false，
          //   它只是【没有 appId】。它一旦被当成"当前账号"，面板就会读它的空配置，
          //   于是评分模式等全部回落成 schema 默认值（看着像"设置全被重置"）。
          function realOnly(list) {
            return (Array.isArray(list) ? list : []).filter(function (a) {
              return a && !a.disabled && a.appId
            })
          }
          if (!state.accts.length) { api('accounts').then(function (dd) { var list = realOnly(dd && dd.instances); state.accts = list; applyHit(hit, list) }) }
          else applyHit(hit, realOnly(state.accts))
        })
      }
      function applyHit(hit, list) {
        var prevNs = state.ns || ''
        var prevPeerKey = curChatPeerKey()
        if (hit && list.length) {
          state.ns = hit.ns || list[0].ns || ''
          state.wantPeer = { scope: hit.scope, peerId: hit.peerId }
          if (hit.scope === 'c2c') { state.sendScope = 'c2c'; state.sendTo = hit.peerId; state.sendName = hit.name || '' }
          else { state.sendScope = 'group'; state.gid = hit.peerId }
        } else if (list.length && !state.ns) {
          // 反查不到（例如切到了非 QQ 会话）→ 回落到第一个【真实例】，
          // ⚠️ 绝不能落到幽灵实例，否则整个面板会显示成默认值。
          state.ns = list[0].ns || ''
        }
        if (prevNs && prevNs !== (state.ns || '')) {
          // 重查切到其他账号时同步清理旧账号的缓存、群管理扫码轮询、广播快照和成员加载锁，避免旧状态串到新账号
          apiClearCache()
          clearQunState()
          _mutesReqSeq += 1
          state.membersLoading = false
          state.memberQ = ''; state.muteSecsBy = {}; state.bindGid = ''; state.bindName = ''
          syncFooterInputs()
          state.bcTasks = null; state.bcTasksNs = state.ns || ''; state.bcDraft = null
        }
        if (prevPeerKey !== curChatPeerKey()) {
          switchChatDraft(prevPeerKey, curChatPeerKey())
          invalidateChat()
        }
        refreshAll(); paintHead(); paintDetect()
        // ★ 复审 C（补完）：ns 到这里才确定下来。首次 loadVisibility() 是在挂载时发的，
        //   那时 state.ns 还是 ''，多账号会读成主实例的可见性。
        //   loadVisibility 内部有"值没变就不重绘"的保护，这里再调一次是安全的。
        if (typeof loadVisibility === 'function') loadVisibility()
      }
      loadAccts()
      // 首次自动展开?不——保持球形态(审批/提问仍走打断弹出)。主人点开才展开。
      closePanel()
      // ★ P1-0（仅 qqs-debug=1 时启用）：暴露 dock 冒烟测试钩子与按路径网络计数，供自动化验收与优化前后对比
      try {
        if (typeof localStorage !== 'undefined' && localStorage.getItem('qqs-debug') === '1') {
          window.__qqsDockTest = {
            open: function () { if (!open) togglePanel() },
            close: function () { closePanel() },
            tab: function (t) { state.tab = t; paintBodyNow() },
            paint: function () { paintBodyNow() },
            schedulePaint: function () { paintBody() },
            paintCount: function () { return _paintCount },
            renderMemberList: renderMemberList,
            renderQunMemberList: renderQunMemberList,
            renderRosterList: renderRosterList,
            renderJoinList: renderJoinList,
            renderChatSide: renderChatSide,
            morphList: morphList,
            state: function () { return state },
            panel: function () { return panel },
            isOpen: function () { return open },
            ticker: qqsTicker,
            apiR: apiR,
            apiPost: apiPost,
            apiInvalidate: apiInvalidate,
            apiClearCache: apiClearCache,
            loadChat: loadChat,
            loadChatNewer: loadChatNewer,
            loadJoins: loadJoins,
            loadMutes: loadMutes,
            startQunPoll: startQunPoll,
            loadBroadcastTasks: loadBroadcastTasks,
            startBroadcastAdvance: startBroadcastAdvance,
            trimChatBySeq: trimChatBySeq,
            onVV: onVV,
          }
          if (typeof window.fetch === 'function' && !window.fetch.__qqsNetWrapped) {
            var _origFetch = window.fetch
            var _counts = {}
            var _wrapped = function (input, init) {
              try {
                var rawUrl = typeof input === 'string' ? input : (input && input.url ? String(input.url) : '')
                var key = rawUrl.split('?')[0] || '(unknown)'
                _counts[key] = (_counts[key] || 0) + 1
              } catch (eN) {}
              return _origFetch.apply(this, arguments)
            }
            _wrapped.__qqsNetWrapped = true
            _wrapped.__qqsOrigFetch = _origFetch
            window.fetch = _wrapped
            window.__qqsNet = {
              reset: function () { _counts = {} },
              dump: function () { return Object.assign({}, _counts) },
              total: function () {
                return Object.keys(_counts).reduce(function (s, k) { return s + (_counts[k] || 0) }, 0)
              },
            }
          }
        }
      } catch (eDbg) {}
    }


    // ═════════════════════════════════════════════════════════════════════════
    // 「QQ 扩展功能」会话页签（2026-10-24）
    //
    // 会话页顶部与「对话 / 轨迹 / 记忆 / 白板看板」并列，进会话就能看到当前工作区
    // 装了哪些扩展，不用切到设置页。数据来源 GET /api/qqbot-settings/extensions。
    //
    // 两块来源：
    //   · 内置扩展   {dataRoot}/.qqbot-extensions/{tools,commands,...}/
    //   · 扩展包     {dataRoot}/extension-packs/{包名}/{同样的子目录}/
    //     包目录里放 qqbot-pack.json 可声明 name/author/desc/version
    // ═════════════════════════════════════════════════════════════════════════
    var _lastCwd = ''
    var _lastSid = ''
    // 当前会话工作区（跟随 GUI 切换工作区）：与 dsh-auto-memory 的 currentWs() 同一套取法
    // 从 sessions.list 的当前会话投影读取 cwd（兼容 current / mainView）。
    // 旧宿主提供 current；DSH Desktop 0.2.1-rc.5 通过 mainView 引用标记当前会话。
    function sessionIdFromSnapshot(snap) {
      if (!snap) return ''
      if (snap.current) return String(snap.current)
      var rows = Object.values(snap.byId || {})
      var visible = rows.find(function (row) { return row && row.retainedBy && row.retainedBy.mainView > 0 })
      return visible && visible.id ? String(visible.id) : ''
    }

    /** 取当前会话 id（cwd 拿不到时后端靠它反查工作区） */
    function curSessionId() {
      try {
        var svc = _extSessionsSvc
        if (svc && svc.list && typeof svc.list.getSnapshot === 'function') {
          var snap = svc.list.getSnapshot()
          var sid = sessionIdFromSnapshot(snap)
          if (sid) return sid
        }
      } catch (e) {}
      try {
        var raw = localStorage.getItem('dsh.sessions.current')
        if (raw) { var o = JSON.parse(raw); if (o && o.sessionId) return String(o.sessionId) }
      } catch (e) {}
      return ''
    }

    /**
     * 当前会话是不是 QQ 会话（2026-10-28）。
     * 同一次查询在窗口内共享 —— 悬浮球显隐、扩展页签显隐都走这里，不重复打后端。
     * ⚠️ 否定结论只缓存 2 秒：宿主刚启动时后端可能还没就绪，长缓存会让悬浮球一直不出现。
     */
    function qqHitOf(sid, cb) {
      if (!sid) { try { cb(false) } catch (e0) {} ; return }
      var c = (window.__qqsHitCache = window.__qqsHitCache || {})
      var e = c[sid]
      if (e && Date.now() - e.at < (e.hit ? 10000 : 2000)) { try { cb(e.hit) } catch (e1) {} ; return }
      try {
        fetch('api/qqbot-settings/session-lookup?sessionId=' + encodeURIComponent(sid))
          .then(function (r) { return r.json() })
          .then(function (d) {
            var hit = !!(d && d.hits && d.hits.length)
            c[sid] = { at: Date.now(), hit: hit }
            try { cb(hit) } catch (e2) {}
          })
          .catch(function () { try { cb(false) } catch (e3) {} })
      } catch (e4) { try { cb(false) } catch (e5) {} }
    }

    // （2026-10-28）页签显隐不用 DOM 方案了 —— 见 apply() 里的 setExtTabVisible：
    //   `slots.inject` 的返回值是 disposer，注销后宿主自己会刷新页签列表。

    function curWorkspaceCwd() {
      try {
        var svc = _extSessionsSvc
        if (svc && svc.list && typeof svc.list.getSnapshot === 'function') {
          var snap = svc.list.getSnapshot()
          if (!snap) return ''
          var id = sessionIdFromSnapshot(snap)
          var row = snap.byId && snap.byId[id]
          if (row && typeof row.cwd === 'string') return row.cwd
        }
      } catch (e) {}
      // 兜底：宿主持久化镜像（dock 球也在用这个键）
      try {
        var raw = localStorage.getItem('dsh.sessions.current')
        if (raw) { var o = JSON.parse(raw); if (o && o.cwd) return String(o.cwd) }
      } catch (e) {}
      return ''
    }

    var EXT_KIND_META = [
      { key: 'tools',     label: '扩展工具', icon: '🔧', hint: '模型可调用的工具' },
      { key: 'commands',  label: '斜杠命令', icon: '⌘',  hint: '/ 开头的命令' },
      { key: 'botplay',   label: '游戏裁判', icon: '🎲', hint: '群内小游戏' },
      { key: 'hooks',     label: '事件钩子', icon: '🪝', hint: '生命周期回调' },
      { key: 'inbound',   label: '入站处理', icon: '📥', hint: '消息进模型前' },
      { key: 'outbound',  label: '出站处理', icon: '📤', hint: '模型输出后' },
    ]

    function ExtPanel() {
      var _a = useState(null), data = _a[0], setData = _a[1]
      var _b = useState(true), loading = _b[0], setLoading = _b[1]
      var _c = useState(''), err = _c[0], setErr = _c[1]
      var _d = useState('market'), tab = _d[0], setTab = _d[1]
      var _e = useState(0), tick = _e[0], setTick = _e[1]
      var _sel = useState(null), sel = _sel[0], setSel = _sel[1]   // 正在编辑哪个扩展的设置
      function openSettings(info) { setSel(info) }
      // 首次进市场页签 -> 拉一次索引
      useEffect(function () { if (tab === 'market' && !market && !loadingMarket) loadMarket() }, [tab])
      var _filter = useState(''), filter = _filter[0], setFilter = _filter[1]
      var _tog = useState(false), toggling = _tog[0], setToggling = _tog[1]
      function toggleExt(info) {
        setToggling(true)
        var body = { kind: info.kind, file: info.file, enabled: info.enabled }
        var cw = curWorkspaceCwd()
        if (cw) body.cwd = cw
        fetch('api/qqbot-settings/ext-toggle', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
          .then(function (r) { return r.json() })
          .then(function (d) {
            if (!d || d.ok === false) { console.warn('[ext-toggle] 失败', d); }
            else if (d.reloaded) {
              var r = d.reloaded
              var bits = []
              if (r.commands) bits.push('命令 ' + r.commands)
              if (r.inbound) bits.push('入站 ' + r.inbound)
              if (r.outbound) bits.push('出站 ' + r.outbound)
              var tail = r.tools ? '；工具' + r.tools : ''
              console.log('[ext-toggle] 热重载:', bits.join(' / ') + tail)
              if (typeof window !== 'undefined' && window.__qqsExtToast) window.__qqsExtToast(bits.join(' / ') + tail)
            }
            setTick(function (n) { return n + 1 })
          })
          .catch(function (e) { console.warn('[ext-toggle] 异常', e) })
          .then(function () { setToggling(false) })
      }
      // ── 插件市场（2026-10-24）──
      var _market = useState(null), market = _market[0], setMarket = _market[1]
      var _loadingMarket = useState(false), loadingMarket = _loadingMarket[0], setLoadingMarket = _loadingMarket[1]
      var _searchMarket = useState(''), searchMarket = _searchMarket[0], setSearchMarket = _searchMarket[1]
      var _busyId = useState(''), busyId = _busyId[0], setBusyId = _busyId[1]
      var marketCount = (market && market.index && market.index.plugins) ? market.index.plugins.length : 0

      function loadMarket() {
        setLoadingMarket(true)
        var cw = curWorkspaceCwd()
        var qs = cw ? ('?cwd=' + encodeURIComponent(cw)) : ''
        fetch('api/qqbot-settings/market' + qs, { credentials: 'same-origin' })
          .then(function (r) { return r.json() })
          .then(function (d) { if (d && d.ok) setMarket(d); else console.warn('[market] 读取失败', d) })
          .catch(function (e) { console.warn('[market] 异常', e) })
          .then(function () { setLoadingMarket(false) })
      }
      function marketPost(path, body) {
        var cw = curWorkspaceCwd()
        if (cw) body.cwd = cw
        return fetch(path, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })   // 返回原始 Response：调用方要看 r.ok 判断 HTTP 状态，并自己 r.text()
      }
      function onInstall(info) {
        setBusyId(info.id)
        marketPost('api/qqbot-settings/market/install', { id: info.id })
          .then(function (r) {
            return r.text().then(function (txt) {
              var d = null
              try { d = JSON.parse(txt) } catch (e) { d = { error: String(txt).slice(0, 200) } }
              if (!r.ok || !d || d.ok === false) {
                console.warn('[market] 安装失败 HTTP', r.status, d)
                var why = (d && (d.error || '')) || ('HTTP ' + r.status)
                var tag = (d && d.stage) ? ('［' + d.stage + '］') : ''
                if (window.__qqsExtToast) window.__qqsExtToast('安装失败' + tag + '：' + why)
                return
              }
              if (window.__qqsExtToast) window.__qqsExtToast('已安装 ' + info.id + '（' + d.written + '/' + d.total + ' 个文件）')
            })
          })
          .catch(function (e) { console.warn('[market] 安装异常', e); if (window.__qqsExtToast) window.__qqsExtToast('安装异常：' + e) })
          .then(function () { setBusyId(''); loadMarket(); setTick(function (n) { return n + 1 }) })
      }
      // ── 市场代理配置（2026-10-24 主人要求：墙内要能填代理）──
      var _proxyInput = useState(''), proxyInput = _proxyInput[0], setProxyInput = _proxyInput[1]
      var _savingProxy = useState(false), savingProxy = _savingProxy[0], setSavingProxy = _savingProxy[1]
      var _proxyInited = useState(false), proxyInited = _proxyInited[0], setProxyInited = _proxyInited[1]
      useEffect(function () {
        if (market && !proxyInited) { setProxyInput(market.proxy || ''); setProxyInited(true) }
      }, [market])
      function onSaveProxy() {
        setSavingProxy(true)
        var cw = curWorkspaceCwd()
        var body = { proxy: String(proxyInput || '').trim() }
        if (cw) body.cwd = cw
        fetch('api/qqbot-settings/market/config', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
          .then(function (r) { return r.json() })
          .then(function (d) {
            if (!d || d.ok === false) {
              if (window.__qqsExtToast) window.__qqsExtToast('代理保存失败：' + ((d && d.error) || '未知'))
            } else {
              if (window.__qqsExtToast) window.__qqsExtToast(body.proxy ? ('代理已设为 ' + body.proxy + '，重新拉索引…') : '已切回直连，重新拉索引…')
              setProxyInited(false)
              setMarket(null)
              loadMarket()
            }
          })
          .catch(function (e) { if (window.__qqsExtToast) window.__qqsExtToast('保存异常：' + e) })
          .then(function () { setSavingProxy(false) })
      }

      function onRemove(info) {
        setBusyId(info.id)
        marketPost('api/qqbot-settings/market/remove', { id: info.id })
          .then(function (r) {
            return r.text().then(function (txt) {
              var d = null
              try { d = JSON.parse(txt) } catch (e) { d = { error: String(txt).slice(0, 200) } }
              if (!r.ok || !d || d.ok === false) {
                var why = (d && (d.error || '')) || ('HTTP ' + r.status)
                if (window.__qqsExtToast) window.__qqsExtToast('卸载失败：' + why)
                return
              }
              if (window.__qqsExtToast) window.__qqsExtToast('已卸载 ' + info.id)
            })
          })
          .catch(function (e) { console.warn('[market] 卸载异常', e) })
          .then(function () { setBusyId(''); loadMarket(); setTick(function (n) { return n + 1 }) })
      }

      // 工作区切换后自动重载：cwd 一变就刷新
      useEffect(function () {
        var nowCwd = curWorkspaceCwd()
        var nowSid = curSessionId()
        if ((nowCwd && nowCwd !== _lastCwd) || (nowSid && nowSid !== _lastSid)) {
          _lastCwd = nowCwd; _lastSid = nowSid
          setTick(function (n) { return n + 1 })
        }
      })

      useEffect(function () {
        var dead = false
        setLoading(true)
        var _cwd = curWorkspaceCwd()
        var _sid = curSessionId()
        var _qs = []
        if (_cwd) _qs.push('cwd=' + encodeURIComponent(_cwd))
        if (_sid) _qs.push('sid=' + encodeURIComponent(_sid))
        var _url = 'api/qqbot-settings/extensions' + (_qs.length ? ('?' + _qs.join('&')) : '')
        fetch(_url, { credentials: 'same-origin' })
          .then(function (r) { return r.json() })
          .then(function (d) { if (!dead) { setData(d); setErr(d && d.ok === false ? (d.error || '未知错误') : ''); } })
          .catch(function (e) { if (!dead) setErr(String((e && e.message) || e)) })
          .then(function () { if (!dead) setLoading(false) })
        return function () { dead = true }
      }, [tick])

      var S = extStyles()

      if (loading && !data) return h('div', { style: S.wrap }, h('div', { style: S.hint }, '正在读取扩展…'))
      if (err) return h('div', { style: S.wrap },
        h('div', { style: S.errBox }, '读取失败：' + err),
        h('button', { style: S.btn, onClick: function () { setTick(tick + 1) } }, '重试'))
      if (!data) return h('div', { style: S.wrap }, h('div', { style: S.hint }, '暂无数据'))

      // 汇总计数
      var builtinTotal = data.builtin ? data.builtin.total : 0
      var packList = data.packs || []
      var packTotal = packList.reduce(function (n, p) { return n + (p.total || 0) }, 0)
      var settingsCount = (data.settingsPages || []).length

      // 当前 tab 的内容块列表
      var groups = []
      if (tab === 'builtin') {
        groups = [{ title: '内置扩展', subtitle: data.builtinRoot || '', kinds: (data.builtin || {}).kinds || {}, isPack: false }]
      } else if (tab === 'packs') {
        groups = packList.map(function (p) {
          var meta = p.meta || {}
          return {
            title: meta.name || p.dirName,
            subtitle: [
              meta.author ? ('作者 ' + meta.author) : '',
              meta.version ? ('v' + meta.version) : '',
              // 2026-10-25：扩展包可声明「需要的最低插件版本」，这里直接对照当前插件版本
              p.minPluginVersion
                ? ((p.versionOk === false)
                  ? ('⚠ 需要插件 ≥ v' + p.minPluginVersion + '（当前 v' + (data.pluginVersion || '?') + '）')
                  : ('需要插件 v' + p.minPluginVersion))
                : '',
              meta.desc || '',
            ].filter(Boolean).join(' · ') || p.dir,
            kinds: p.kinds || {},
            isPack: true,
            raw: p,
          }
        })
      } else {
        // 设置页 tab
        groups = []
      }

      function kindRows(kinds, kindMeta, onOpen) {
        var list = (kinds && kinds[kindMeta.key]) || []
        if (!list.length) return null
        return h('div', { key: kindMeta.key, style: S.kindBlock },
          h('div', { style: S.kindHead },
            h('span', { style: S.kindIcon }, kindMeta.icon),
            h('span', { style: S.kindLabel }, kindMeta.label),
            h('span', { style: S.kindCount }, String(list.length)),
            h('span', { style: S.kindHint }, kindMeta.hint)),
          h('div', { style: S.chipWrap },
            list.map(function (it) {
              return h('span', {
                key: it.id,
                style: it.hasSettings ? S.chipClickable : S.chip,
                title: it.name + '  ·  ' + Math.round(it.size / 102.4) / 10 + ' KB' + (it.hasSettings ? '（点击打开设置）' : ''),
                onClick: it.hasSettings ? function () { onOpen({ kind: kindMeta.key, file: it.name }) } : undefined,
              }, it.id, it.hasSettings ? h('span', { style: S.gear }, ' ⚙') : null)
            })))
      }

      return h('div', { className: 'qqs-root qqs-ext', style: S.wrap },
        // 头部
        h('div', { style: S.head },
          h('div', null,
            h('div', { style: S.title }, 'QQ 扩展功能'),
            h('div', { style: S.sub }, '把「市场」放第一位：想装扩展先看这里。下面也有怎么写自己的扩展')),
          h('button', { style: S.btn, onClick: function () { setTick(tick + 1) } }, loading ? '刷新中…' : '刷新')),


        // ★ 2026-11-16 主人要求：加一段「怎么写扩展」的提醒（可折叠，默认收起）
        h('details', {
          className: 'qqs-ext-tip',
          style: { margin: '0 0 12px', padding: '10px 12px', border: '1px solid var(--border-weak, #e5e5e5)', borderRadius: 8, background: 'var(--bg-weak, #fafafa)', fontSize: 'var(--qqs-fs-sm,12.5px)', lineHeight: 1.7 },
        },
          h('summary', { style: { cursor: 'pointer', fontWeight: 600, outline: 'none' } },
            '🧩 想要什么功能？先看看能不能自己写个扩展（契约 / 写法 / 上传）'),
          h('div', { style: { marginTop: 8, opacity: .92 } },
            h('div', null, h('b', null, '为什么写：'), '不用改插件本体，就能给它加工具、加斜杠命令、改写她发出去的话、接事件钩子。'),
            h('div', null, h('b', null, '契约在哪：'), h('code', { style: { fontSize: 'var(--qqs-fs-xs,11.5px)' } }, 'docs/extension-contract.md'), ' —— 每个扩展点的 ctx 上有什么、能调什么、哪些必须同步返回、坑在哪，全在里面。'),
            h('div', null, h('b', null, '写一个：'), '单个 .mjs 文件，默认导出对象即可：'),
            h('div', { style: { margin: '2px 0 2px 12px', fontFamily: 'monospace', fontSize: 'var(--qqs-fs-xs,11.5px)', opacity: .85 } },
              "export default { name: 'my-ext', async execute(args) { return { ok: true, msg: 'hi' } } }"),
            h('div', null, h('b', null, '放到哪：'), '内置目录下的 tools / commands / inbound / outbound / hooks / botplay 子目录，丢进去点「刷新」即生效，不用重启。完整例子见 ',
              h('code', { style: { fontSize: 'var(--qqs-fs-xs,11.5px)' } }, 'examples/'), '。'),
            h('div', null, h('b', null, '想分享给别人：'), '整理成一个包目录（加 ',
              h('code', { style: { fontSize: 'var(--qqs-fs-xs,11.5px)' } }, 'qqbot-pack.json'), ' 和封面），提到 ',
              h('code', { style: { fontSize: 'var(--qqs-fs-xs,11.5px)' } }, 'zaofan-make/dsh-qqbot-plugins'), ' 的 ',
              h('code', { style: { fontSize: 'var(--qqs-fs-xs,11.5px)' } }, 'packs/'), ' 下；合并后「市场」里就能搜到、点一下装。'),
          )),

        // 路径提示
        h('div', { style: S.pathBox },
          h('div', { style: S.pathRow }, h('span', { style: S.pathKey }, '当前工作区'), h('code', { style: S.code }, (data.workspaceCwd || curWorkspaceCwd() || '（未识别，回退到默认数据根）'),
            data.workspaceFrom && data.workspaceFrom !== 'default'
              ? h('span', { style: { fontSize: 'var(--qqs-fs-xs,10.5px)', opacity: .6, marginLeft: 6 } }, 'via ' + data.workspaceFrom)
              : null)),
          h('div', { style: S.pathRow }, h('span', { style: S.pathKey }, '内置目录'), h('code', { style: S.code }, data.builtinRoot || '—')),
          h('div', { style: S.pathRow }, h('span', { style: S.pathKey }, '扩展包目录'), h('code', { style: S.code }, data.packsRoot || '—'))),
          // 2026-10-25 主人要求：面板上要能直接看到当前装的 qqbot 插件版本
          h('div', { style: S.pathRow }, h('span', { style: S.pathKey }, '插件版本'), h('code', { style: S.code }, data.pluginVersion ? ('v' + data.pluginVersion) : '—')),

        // 页签

        h('div', { className: 'qqs-ext-tabs', style: S.tabs },
          tabBtn(S, '市场', 'market', tab, setTab, marketCount),
          tabBtn(S, '内置扩展', 'builtin', tab, setTab, builtinTotal),
          tabBtn(S, '扩展包', 'packs', tab, setTab, packList.length),
          tabBtn(S, '设置中心', 'settings', tab, setTab, settingsCount)),

        // 内容
        tab === 'market'
          ? renderMarket(S, market, loadingMarket, searchMarket, setSearchMarket, onInstall, onRemove, busyId, proxyInput, setProxyInput, onSaveProxy, savingProxy)
          : tab === 'settings'
          ? renderSettingsCenter(S, data, filter, setFilter, openSettings, toggleExt, toggling)
          : (groups.length
            ? groups.map(function (g, gi) {
                var hasAny = EXT_KIND_META.some(function (k) { return ((g.kinds || {})[k.key] || []).length > 0 })
                return h('div', { key: gi, style: S.group },
                  h('div', { style: S.groupHead },
                    h('span', { style: S.groupTitle }, g.title),
                    h('span', { style: S.groupSub }, g.subtitle)),
                  hasAny
                    ? EXT_KIND_META.map(function (k) { return kindRows(g.kinds, k, openSettings) })
                    : h('div', { style: S.empty }, '这个' + (g.isPack ? '包' : '目录') + '里还没放扩展'))
              })
            : h('div', { style: S.empty }, tab === 'packs' ? '还没有扩展包。在 ' + (data.packsRoot || '') + ' 下建一个子文件夹，里面按 tools/commands/… 放扩展即可。' : '没有扩展'))
        ,
        sel ? h(ExtSettings, { kind: sel.kind, file: sel.file, cwd: (data && data.workspaceCwd) || '', onClose: function () { setSel(null) } }) : null
      )
    }

    /**
     * 扩展自定义设置面板（2026-10-24）
     *
     * 扩展在文件里声明：
     *   export const qqbotSettingsPage = {
     *     title: '我的设置',
     *     schema: [
     *       { key:'enabled', type:'bool',   label:'启用' },
     *       { key:'dirs',    type:'list',   label:'目录列表' },
     *       { key:'apiKey',  type:'string', label:'API Key', secret:true },
     *       { key:'mode',    type:'select', label:'模式', options:['a','b'] },
     *     ],
     *   }
     * 面板自动渲染表单，值存 {dataRoot}/.qqbot-extensions/.state/ext-config/{扩展id}.json
     */
    function ExtSettings(props) {
      var kind = props.kind, file = props.file, cwd = props.cwd, onClose = props.onClose
      var _a = useState(null), data = _a[0], setData = _a[1]
      var _b = useState({}), vals = _b[0], setVals = _b[1]
      var _c = useState(true), loading = _c[0], setLoading = _c[1]
      var _d = useState(''), msg = _d[0], setMsg = _d[1]
      var _e = useState(''), err = _e[0], setErr = _e[1]

      useEffect(function () {
        var dead = false
        setLoading(true); setErr('')
        var qs = '?kind=' + encodeURIComponent(kind) + '&file=' + encodeURIComponent(file)
        if (cwd) qs += '&cwd=' + encodeURIComponent(cwd)
        fetch('api/qqbot-settings/ext-panel' + qs, { credentials: 'same-origin' })
          .then(function (r) { return r.json() })
          .then(function (d) {
            if (dead) return
            if (!d || d.ok === false) { setErr((d && d.error) || '读取失败'); return }
            setData(d)
            setVals(d.values && typeof d.values === 'object' ? d.values : {})
          })
          .catch(function (e) { if (!dead) setErr(String((e && e.message) || e)) })
          .then(function () { if (!dead) setLoading(false) })
        return function () { dead = true }
      }, [kind, file, cwd])

      function save() {
        // ★ Batch 2.7④：防连点（同上）
        var L = (window.__qqsSaving = window.__qqsSaving || {})
        if (L.ext) return
        L.ext = true
        setMsg(''); setErr('')
        fetch('api/qqbot-settings/ext-panel', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: kind, file: file, cwd: cwd, values: vals }),
        })
          .then(function (r) { return r.json() })
          .then(function (d) {
            L.ext = false
            if (d && d.ok) setMsg('已保存 → ' + (d.configPath || ''))
            else setErr((d && d.error) || '保存失败')
          })
          .catch(function (e) { L.ext = false; setErr(String((e && e.message) || e)) })
      }

      var S = extStyles()
      var page = (data && data.page) || {}
      var schema = page.schema || []
      var title = page.title || (data && data.extId) || file

      return h('div', { style: S.modalMask, onClick: onClose },
        h('div', { style: S.modalBox, onClick: function (e) { e.stopPropagation() } },
          h('div', { style: S.modalHead },
            h('div', null,
              h('div', { style: S.modalTitle }, title + ' · 设置'),
              h('div', { style: S.modalSub }, kind + '/' + file)),
            h('button', { style: S.btn, onClick: onClose }, '关闭')),

          loading ? h('div', { style: S.hint }, '读取中…') :
          err ? h('div', { style: S.errBox }, err) :
          (schema.length === 0
            ? h('div', null,
                h('div', { style: S.empty },
                  page._err ? ('读取失败：' + page._err)
                  : page._miss ? ('文件里没有 qqbotSettingsPage。实际导出：' + (page._keys || []).join(', '))
                  : '这个扩展没有声明配置项。'),
                h('div', { style: S.emptyHint },
                  page._err || page._miss
                    ? '检查扩展文件里的 export const qqbotSettingsPage = { title, schema: [...] } 写法。'
                    : '在它的文件里 export const qqbotSettingsPage = { title, schema: [...] } 即可在这里出现表单。'))
            : h('div', null,
                schema.map(function (f, i) { return renderExtField(S, f, i, vals, setVals) }),
                h('div', { style: S.modalFoot },
                  h('button', { style: S.btnPrimary, onClick: save }, '保存'),
                  msg ? h('span', { style: S.savedMsg }, msg) : null,
                  err ? h('span', { style: S.errMsg }, err) : null))),

          data && data.configPath
            ? h('div', { style: S.cfgPath }, '配置文件：', h('code', { style: S.code }, data.configPath))
            : null))
    }

    /** 按 schema 渲染一个字段 */
    function renderExtField(S, f, i, vals, setVals) {
      var key = f.key || ('f' + i)
      var val = vals[key]
      if (val === undefined && f.default !== undefined) val = f.default
      function upd(v) { var o = Object.assign({}, vals); o[key] = v; setVals(o) }
      var label = f.label || key
      var hint = f.hint || f.description || ''

      var control
      if (f.type === 'bool') {
        control = h('input', { type: 'checkbox', checked: !!val, onChange: function (e) { upd(e.target.checked) } })
      } else if (f.type === 'number') {
        control = h('input', { type: 'number', style: S.fieldInput, value: val === undefined ? '' : val,
          onChange: function (e) { var v = e.target.value; upd(v === '' ? undefined : Number(v)) } })
      } else if (f.type === 'select') {
        var opts = Array.isArray(f.options) ? f.options : []
        // 统一成 [{v: 实际值, t: 显示文本}]
        var normOpts = opts.map(function (o) {
          var v = (o && typeof o === 'object') ? (o.value !== undefined ? o.value : o.label) : o
          var t = (o && typeof o === 'object') ? (o.label || o.value) : o
          return { v: String(v), t: String(t) }
        })
        if (f.searchable) {
          // ★ 可搜索下拉（2026-10-26）：选项很多时（比如 294 个 TTS 音色）原生 select 没法找。
          //   用 <input list=datalist>：浏览器原生支持输入过滤，且允许手填列表外的值。
          //   datalist 的 option.value 用「显示文本」，这样搜中文名、选中后存进去的也是那一整串；
          //   读取侧（如 lib/settings.mjs 的 resolveVoice）需要自己从「中文名｜id」里剥出真值。
          var dlId = 'qqs-dl-' + String(f.key || 'f')
          control = h('div', null,
            h('input', {
              type: 'text',
              list: dlId,
              style: Object.assign({}, S.fieldInput, { width: '100%' }),
              value: val === undefined || val === null ? '' : String(val),
              placeholder: f.placeholder || ('输入关键字筛选（共 ' + normOpts.length + ' 项，也可直接手填值）'),
              onInput: function (e) { upd(e.target.value) },
              onChange: function (e) { upd(e.target.value) },
            }),
            h('datalist', { id: dlId },
              normOpts.map(function (o) {
                return h('option', { key: o.v, value: o.t })
              })))
        } else {
          control = h('select', { style: S.fieldInput, value: val === undefined ? '' : val,
            onChange: function (e) { upd(e.target.value) } },
            normOpts.map(function (o) {
              return h('option', { key: o.v, value: o.v, style: { background: 'var(--qqs-input,#2a2a2e)', color: 'var(--qqs-text,#e8e8ea)' } }, o.t)
            }))
        }
      } else if (f.type === 'list') {
        var arr = Array.isArray(val) ? val : []
        // ★ Batch 2.7③：原来这里是**受控** `value: arr.join('\\n')` + onChange 里 filter(Boolean) ——
        //   输入 a 再敲回车 → split 得 ['a',''] → filter 只剩 ['a'] → 受控 value 立刻被重建回 "a"，
        //   换行当场被吞，表现就是「按回车打不出第二行」。
        //   与 L552 那处 list 是同一个坑（那边 2026-09-14 已改非受控，这边漏了 —— 铁律 #11）。
        //   改非受控 defaultValue：DOM 自己保管草稿（能正常敲空行/换行），父 state 只收干净数组。
        var commitList = function (e) {
          upd(e.target.value.split('\n').map(function (x) { return x.trim() }).filter(Boolean))
        }
        control = h('div', null,
          h('textarea', {
            style: Object.assign({}, S.fieldInput, { minHeight: 62, resize: 'vertical' }),
            defaultValue: arr.join('\n'),
            placeholder: '一行一项',
            onInput: commitList,
            onBlur: commitList,
          }))
      } else {
        control = h('input', {
          type: f.secret ? 'password' : 'text',
          style: S.fieldInput,
          value: val === undefined ? '' : String(val),
          placeholder: f.placeholder || '',
          onChange: function (e) { upd(e.target.value) },
        })
      }

      return h('div', { key: key, style: S.field },
        h('div', { style: S.fieldLabel }, label, f.secret ? h('span', { style: S.secretTag }, ' 密钥') : null),
        control,
        hint ? h('div', { style: S.fieldHint }, hint) : null)
    }

    /**
     * 「设置中心」（2026-10-24 主人要求）
     *
     * 原「设置页」tab 只是把带 ⚙ 的扩展又列一遍、还点不动 —— 没有存在价值。
     * 改成：列出**全部扩展**（内置 + 各扩展包），每行能
     *   · 点「设置」打开它的设置弹层（有声明才可点）
     *   · 开关启停（启停状态存 .state/ext-disabled.json，扫描器会跳过停用的）
     * 顶部带搜索框。
     */
    function renderSettingsCenter(S, data, filter, setFilter, onOpen, onToggle, toggling) {
      // 汇总所有扩展
      var rows = []
      var push = function (list, from, isPack) {
        for (var i = 0; i < list.length; i++) {
          var it = list[i]
          rows.push({
            key: from + '/' + it.name,
            id: it.id,
            name: it.name,
            kind: '',
            from: from,
            isPack: isPack,
            hasSettings: !!it.hasSettings,
            settingsTitle: it.settingsTitle || '',
            disabled: !!it.disabled,
            size: it.size || 0,
          })
        }
      }
      var groupsForList = []
      // 内置（按六类）
      var bk = (data.builtin && data.builtin.kinds) ? data.builtin.kinds : {}
      for (var ki = 0; ki < EXT_KIND_META.length; ki++) {
        var km = EXT_KIND_META[ki]
        var list = bk[km.key] || []
        for (var j = 0; j < list.length; j++) {
          var it = list[j]
          rows.push({ key: 'builtin/' + km.key + '/' + it.name, id: it.id, name: it.name, kind: km.key, kindLabel: km.label,
            from: '内置', isPack: false, hasSettings: !!it.hasSettings, settingsTitle: it.settingsTitle || '',
            disabled: !!it.disabled, size: it.size || 0 })
        }
      }
      // 扩展包
      var packs = data.packs || []
      for (var pi = 0; pi < packs.length; pi++) {
        var p = packs[pi]
        var pn = (p.meta && p.meta.name) || p.dirName
        for (var k2 = 0; k2 < EXT_KIND_META.length; k2++) {
          var km2 = EXT_KIND_META[k2]
          var l2 = (p.kinds && p.kinds[km2.key]) || []
          for (var m = 0; m < l2.length; m++) {
            var it2 = l2[m]
            rows.push({ key: 'pack/' + p.dirName + '/' + km2.key + '/' + it2.name, id: it2.id, name: it2.name,
              kind: km2.key, kindLabel: km2.label, from: pn, isPack: true,
              hasSettings: !!it2.hasSettings, settingsTitle: it2.settingsTitle || '',
              disabled: !!it2.disabled, size: it2.size || 0 })
          }
        }
      }

      var q = String(filter || '').trim().toLowerCase()
      var shown = q ? rows.filter(function (r) { return (r.name + ' ' + r.from + ' ' + r.kindLabel).toLowerCase().indexOf(q) >= 0 }) : rows

      return h('div', null,
        // 搜索框
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 } },
          h('input', {
            style: Object.assign({}, S.fieldInput, { maxWidth: 280, marginBottom: 0 }),
            placeholder: '搜索扩展名 / 来源 / 类型…',
            value: filter,
            onChange: function (e) { setFilter(e.target.value) },
          }),
          h('span', { style: { fontSize: 'var(--qqs-fs-xs,11.5px)', color: 'var(--dsw-alias-text-secondary, var(--qqs-text3,#9a9aa0))' } },
            shown.length + ' / ' + rows.length + ' 个扩展')),

        shown.length === 0
          ? h('div', { style: S.empty }, q ? ('没有匹配「' + filter + '」的扩展') : '没有扩展')
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
              shown.map(function (r) {
                return h('div', { key: r.key, style: S.settingRow },
                  // 名字
                  h('span', { style: { fontWeight: 500, minWidth: 150, opacity: r.disabled ? 0.5 : 1 } }, r.id),
                  // 类型
                  h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: 'var(--dsw-alias-text-secondary, var(--qqs-text3,#9a9aa0))', minWidth: 68 } }, r.kindLabel || ''),
                  // 来源
                  h('span', { style: Object.assign({}, S.settingFrom, r.isPack ? { border: '1px solid ' + 'var(--dsw-alias-accent, var(--qqs-primary,#6b5ae6))' } : {}) }, r.from),
                  // 已配置标记
                  r.hasSettings ? h('span', { style: { fontSize: 'var(--qqs-fs-xs,10.5px)', color: 'var(--dsw-alias-accent, var(--qqs-primary,#6b5ae6))' } }, '⚙ ' + (r.settingsTitle || '可配置')) : null,
                  // 右侧操作
                  h('span', { style: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8 } },
                    r.hasSettings
                      ? h('button', {
                          style: { padding: '3px 12px', fontSize: 'var(--qqs-fs-sm,12px)', borderRadius: 5, border: '1px solid var(--dsw-alias-accent, var(--qqs-primary,#6b5ae6))', background: 'transparent', color: 'inherit', cursor: 'pointer' },
                          onClick: function () { onOpen({ kind: r.kind, file: r.name }) },
                        }, '设置')
                      : h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: 'var(--dsw-alias-text-secondary, var(--qqs-text3,#9a9aa0))' } }, '—'),
                    // 启停开关
                    h('label', { style: { display: 'flex', alignItems: 'center', gap: 5, fontSize: 'var(--qqs-fs-xs,11.5px)', cursor: toggling ? 'wait' : 'pointer', opacity: toggling ? 0.6 : 1 } },
                      h('input', {
                        type: 'checkbox',
                        checked: !r.disabled,
                        disabled: !!toggling,
                        onChange: function (e) { onToggle({ kind: r.kind, file: r.name, enabled: e.target.checked }) },
                      }),
                      r.disabled ? h('span', { style: { color: 'var(--dsw-alias-text-secondary, var(--qqs-text3,#9a9aa0))' } }, '已停用') : h('span', null, '启用'))))
              })))
    }

    /**
     * 插件市场（2026-10-24）
     * 索引来自 GitHub 仓库 zaofan-make/dsh-qqbot-plugins 的 index.json
     */
    /**
     * 市场样式（2026-10-24 整体重写，不再叠补丁）
     *
     * 配色原则：
     *   · 全部走面板自己的主题变量 —— 面板在 body{} 里定义了亮色 token，
     *     在 body[data-ds-dark-theme]{} 里定义了暗色 token（宿主 ThemePresenter 切类）。
     *     所以用 var(--qqs-text) / var(--qqs-border) / var(--qqs-input) 就自动跟随主题，
     *     不需要自己判断深浅（之前猜 --dsw-alias-* 变量名，猜错导致深色下黑字）。
     *   · 主人要求：**除标题外的字也不要灰色**，所以描述/版本/标签全都用主文字色 var(--qqs-text)。
     *   · 卡片不填色块，只有一圈边框；图片框 4:3 固定，图片 contain 完整显示、四周留白。
     */
    /**
     * 市场配色：直接量页面真实颜色，把 rgb 写死进样式。
     *
     * 为什么不再用 CSS 变量：
     *   ① 猜 --dsw-alias-text-primary → 不存在，深色下 fallback 变黑字；
     *   ② 用面板的 --qqs-text → 实测取到的值和当前主题不符（浅色下拿到浅灰）。
     * 量出来的值一定对，代价是切主题后要刷新一次。
     */
    /**
     * 市场样式（2026-10-24 第四次，最终版）
     *
     * 三次失败的教训：
     *   ① 猜 --dsw-alias-text-primary → 变量不存在，深色下 fallback 黑字；
     *   ② 用 --qqs-text → 拿到的值和自己预期的主题不符；
     *   ③ 量背景亮度写死 rgb → 又引入额外不确定性。
     *
     * 根本问题其实一直是**我自己写的硬编码颜色**（inline style 的 color + CSS 里的 !important 色值），
     * 面板本身（ensureCss 注入的 qqs-css）是靠继承 DSH 主题的。
     * 所以这一版：**一个颜色都不写**，全部 inherit，让文字跟着面板走。
     * 只有边框给个中性灰（深浅主题下都看得见）。
     */
    /**
     * 市场样式（2026-10-24 定稿）
     *
     * 主人拍板：**不再跟随主题，统一白底黑字**。
     * 之前跟着主题走折腾了 5 版（猜变量 / 量亮度 / 继承 / token），
     * 每次都在「浅色下深底、深色下黑字」之间反复，索性写死最稳。
     *
     * 配色（全部硬编码）：
     *   卡片底 #fff / 文字 #1f2329 / 边框 #e2e5ea
     *   次要文字 #5a6270 / 弱化 #8a919c
     *   主色按钮 #7c6cf0
     */
    function ensureMarketCss() {
      if (typeof document === 'undefined') return
      if (document.getElementById('__qqsMarketCss')) return
      var st = document.createElement('style')
      st.id = '__qqsMarketCss'
      st.textContent = [
        /* ── 网格：两列等宽铺满 ── */
        '.qqs-mk-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px;align-items:stretch;width:100%;}',
        '@media (max-width:760px){.qqs-mk-grid{grid-template-columns:1fr;}}',

        /* ── 卡片：白底黑字 + 浅灰边框 ── */
        '.qqs-mk-card{background:#ffffff!important;color:#1f2329!important;'
          + 'border:1px solid #e2e5ea!important;border-radius:10px!important;'
          + 'height:100%;display:flex;flex-direction:column;box-sizing:border-box;'
          + 'padding:0 14px 14px 14px;overflow:hidden;}',
        '.qqs-mk-card:hover{border-color:#7c6cf0!important;}',
        '.qqs-mk-card *{color:inherit;}',

        /* ── 封面：4:3 固定框，contain 完整显示，四周留白 ── */
        '.qqs-mk-cover{width:100%;aspect-ratio:4/3;object-fit:contain;display:block;'
          + 'box-sizing:border-box;padding:10px;background:#f4f5f8;border-radius:6px;}',
        '.qqs-mk-cover-ph{width:100%;aspect-ratio:4/3;display:flex;align-items:center;justify-content:center;'
          + 'box-sizing:border-box;padding:10px;font-size:var(--qqs-fs-sm,12px);color:#8a919c;background:#f4f5f8;border-radius:6px;}',

        /* ── 标题行 ── */
        '.qqs-mk-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;padding:10px 0 8px;}',
        '.qqs-mk-name{font-size:var(--qqs-fs-lg,14.5px);font-weight:600;color:#1f2329;}',
        '.qqs-mk-meta{font-size:var(--qqs-fs-xs,11.5px);color:#8a919c;}',

        /* ── 描述 ── */
        '.qqs-mk-desc{font-size:var(--qqs-fs-sm,12.5px);line-height:1.65;color:#5a6270;flex:1 1 auto;'
          + 'display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;margin:0 0 8px 0;}',

        /* ── 标签 ── */
        '.qqs-mk-tag{font-size:var(--qqs-fs-xs,10.5px);padding:1px 7px;border-radius:4px;border:1px solid #e2e5ea;color:#5a6270;}',

        /* ── 按钮 ── */
        '.qqs-mk-btn{padding:4px 14px;font-size:var(--qqs-fs-sm,12px);border-radius:5px;border:1px solid #7c6cf0;'
          + 'background:#7c6cf0;color:#fff!important;cursor:pointer;flex:0 0 auto;}',
        '.qqs-mk-btn:hover{background:#6b5ae6;}',
        '.qqs-mk-btn:disabled{opacity:.55;cursor:default;}',

        /* ── 卡片底部「作者说明」链接（2026-10-25）──
           一键跳到 GitHub 上这个包的目录，看作者自己写的 README。
           用 <a target=_blank>，DSH 的 Electron 壳会交给系统浏览器打开。 */
        '.qqs-mk-link{display:inline-block;margin-top:10px;font-size:var(--qqs-fs-xs,11.5px);line-height:1.4;'
          + 'color:#7c6cf0!important;text-decoration:none;border-bottom:1px dashed rgba(124,108,240,.4);'
          + 'padding-bottom:1px;width:fit-content;cursor:pointer;}',
        '.qqs-mk-link:hover{color:#5b4fd6!important;border-bottom-color:#5b4fd6;border-bottom-style:solid;}',
        '.qqs-mk-ghost{padding:4px 14px;font-size:var(--qqs-fs-sm,12px);border-radius:5px;border:1px solid #d0d5dd;'
          + 'background:#ffffff;color:#1f2329!important;cursor:pointer;flex:0 0 auto;}',
        '.qqs-mk-ghost:hover{border-color:#7c6cf0;color:#6b5ae6!important;}',

        /* ── 搜索框 / 代理框：白底黑字，看得见也能输入 ── */
        '.qqs-mk-search{background:#ffffff!important;color:#1f2329!important;'
          + 'border:1px solid #d0d5dd!important;box-sizing:border-box;}',
        '.qqs-mk-search::placeholder{color:#8a919c!important;opacity:1;}',
        '.qqs-mk-search:focus{outline:none!important;border-color:#7c6cf0!important;box-shadow:0 0 0 2px #7c6cf033!important;}',
      ].join('\n')
      document.head.appendChild(st)
    }

    function renderMarket(S, market, loading, search, setSearch, onInstall, onRemove, busyId, proxyInput, setProxyInput, onSaveProxy, savingProxy) {
      ensureMarketCss()
      var S2 = {
        card: { border: '1px solid var(--dsw-alias-border, var(--qqs-border,#3a3a40))', borderRadius: 10, overflow: 'hidden', padding: '0 0 14px 0', display: 'flex', flexDirection: 'column', gap: 8, height: '100%', boxSizing: 'border-box', background: 'var(--dsw-alias-bg-primary, var(--qqs-card,#252528))' },
        cardHead: { display: 'flex', alignItems: 'baseline', gap: 9, flexWrap: 'wrap', padding: '12px 16px 8px', borderBottom: '1px solid var(--dsw-alias-border, var(--qqs-border,#3a3a40))' },
        cardName: { fontSize: 'var(--qqs-fs-md,13.5px)', fontWeight: 600 },
        cardVer: { fontSize: 'var(--qqs-fs-xs,11px)' },
        cardDesc: { fontSize: 'var(--qqs-fs-sm,12px)', lineHeight: 1.6, margin: '0 16px', display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' },
        tag: { fontSize: 'var(--qqs-fs-xs,10.5px)', padding: '1px 7px', borderRadius: 4, border: '1px solid var(--dsw-alias-border, var(--qqs-border,#3a3a40))', color: 'var(--dsw-alias-text-secondary, var(--qqs-text3,#9a9aa0))' },
        btnInstall: { padding: '4px 14px', fontSize: 'var(--qqs-fs-sm,12px)', borderRadius: 5, border: '1px solid var(--dsw-alias-accent, var(--qqs-primary,#6b5ae6))', background: 'var(--dsw-alias-accent, var(--qqs-primary,#6b5ae6))', color: '#fff', cursor: 'pointer' },
        btnGhost: { padding: '4px 14px', fontSize: 'var(--qqs-fs-sm,12px)', borderRadius: 5, border: '1px solid var(--dsw-alias-border, var(--qqs-border,#3a3a40))', background: 'transparent', color: 'inherit', cursor: 'pointer' },
      }
      if (loading) return h('div', { style: S.hint }, '正在读取市场索引…')
      var err = market && market.indexErr
      var list = (market && market.index && market.index.plugins) || []
      var installed = (market && market.installed) || []
      // 兼容旧格式（字符串数组）和新格式（{id,version}）
      var installedIds = installed.map(function (x) { return typeof x === 'string' ? x : (x && x.id) })
      var installedVer = {}
      installed.forEach(function (x) { if (x && typeof x === 'object' && x.id) installedVer[x.id] = String(x.version || '') })
      /** 版本比较：a 比 b 新返回 1，相同 0，旧 -1。非语义版本按字符串比 */
      function cmpVer(a, b) {
        var pa = String(a || '').split(/[.\-+]/).map(function (s) { return parseInt(s, 10) || 0 })
        var pb = String(b || '').split(/[.\-+]/).map(function (s) { return parseInt(s, 10) || 0 })
        var n = Math.max(pa.length, pb.length)
        for (var i = 0; i < n; i++) {
          var x = pa[i] || 0, y = pb[i] || 0
          if (x > y) return 1
          if (x < y) return -1
        }
        return 0
      }
      var q = String(search || '').trim().toLowerCase()
      var shown = q ? list.filter(function (p) {
        return ((p.name || '') + ' ' + (p.id || '') + ' ' + (p.author || '') + ' ' + (p.description || '') + ' ' + ((p.tags || []).join(' '))).toLowerCase().indexOf(q) >= 0
      }) : list

      return h('div', null,
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12, flexWrap: 'wrap' } },
          h('input', {
            style: Object.assign(
              V2({ width: '100%', maxWidth: 320, flex: '1 1 200px' }, { width: 320, maxWidth: '50%' }),
              {
                boxSizing: 'border-box',
                padding: '7px 12px', fontSize: 'var(--qqs-fs-sm,12.5px)', borderRadius: 16,
                border: '1px solid var(--dsw-alias-border, var(--qqs-border,#45454c))',
                background: 'var(--dsw-alias-bg-primary, var(--qqs-card,#252528))',
                color: 'var(--dsw-alias-text-primary, var(--qqs-text,#e8e8ea))',
                colorScheme: 'dark', outline: 'none',
              }),
            className: 'qqs-mk-search',
            placeholder: '搜索插件名 / 作者 / 标签…',
            value: search,
            onChange: function (e) { setSearch(e.target.value) },
          }),
          h('span', { style: { fontSize: 'var(--qqs-fs-xs,11.5px)', color: 'var(--qqs-text3,#a8a8b2)' } },
            shown.length + ' / ' + list.length + ' 个插件'),
          h('span', { style: { marginLeft: 'auto', fontSize: 'var(--qqs-fs-xs,11px)', color: 'var(--qqs-text3,#a8a8b2)' } },
            '已知 ' + installed.length + ' 个已安装')),

        // 代理配置（墙内访问 GitHub 需要）
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12, flexWrap: 'wrap' } },
          h('span', { style: { fontSize: 'var(--qqs-fs-xs,11.5px)', color: 'var(--qqs-text3,#a8a8b2)' } }, '代理'),
          h('input', {
            className: 'qqs-mk-search qqs-mk-proxy',
            style: Object.assign(
              V2({ width: '100%', maxWidth: 280, flex: '1 1 180px' }, { width: 280, maxWidth: '50%' }),
              { boxSizing: 'border-box', padding: '6px 11px', fontSize: 'var(--qqs-fs-sm,12px)', borderRadius: 14 }),
            placeholder: 'http://127.0.0.1:29290（留空=直连）',
            value: proxyInput,
            onChange: function (e) { setProxyInput(e.target.value) },
            onKeyDown: function (e) { if (e.key === 'Enter') onSaveProxy() },
          }),
          h('button', {
            className: 'qqs-mk-ghost',
            disabled: savingProxy,
            onClick: onSaveProxy,
          }, savingProxy ? '保存中…' : '保存并重试'),
          market && market.proxy
            ? h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: '#7ec87e' } }, '当前：' + market.proxy)
            : h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: 'var(--qqs-text3,#a8a8b2)' } }, '当前：直连'),
          err ? h('span', { style: { fontSize: 'var(--qqs-fs-xs,11px)', color: '#e07a7a', marginLeft: 'auto' } }, '索引读取失败') : null),

        err ? h('div', { style: S.errBox }, '索引读取失败：' + err) : null,

        shown.length === 0
          ? h('div', { style: S.empty }, err ? '索引不可用' : (q ? ('没有匹配「' + search + '」的插件') : '市场里还没有插件'))
          : h('div', { className: 'qqs-mk-grid' },
              shown.map(function (p) {
                var id = String(p.id || '')
                var isIn = installedIds.indexOf(id) >= 0
                var localVer = installedVer[id] || ''
                var remoteVer = String(p.version || '')
                var canUpdate = isIn && localVer && remoteVer && cmpVer(remoteVer, localVer) > 0
                var busy = busyId === id
                return h('div', { key: id, className: 'qqs-mk-card', style: S2.card },
                  // 封面（可选）
                  p.cover ? h('img', {
                    src: String(p.cover).replace(
                      /^https?:\/\/raw\.githubusercontent\.com\//,
                      'https://cdn.jsdelivr.net/gh/'
                    ),
                    alt: String(p.coverAlt || p.name || id),
                    loading: 'lazy',
                    className: 'qqs-mk-cover',
                    onError: function (e) {
                      // ★ 2026-10-26：封面图原来只有 jsdelivr → gh-proxy 两级，中间挂一个就白板。
                      //   改成四级降级链，全失败才隐藏（别破版）：
                      //     jsdelivr → gh-proxy → ghproxy.net → raw.githubusercontent.com
                      //   用 data-tries 记进度；img 不重渲染就不会丢这个属性。
                      try {
                        var el = e.target;
                        var cur = String(el.src || '');
                        var n = parseInt(el.getAttribute('data-tries') || '0', 10);
                        var next = '';
                        if (cur.indexOf('cdn.jsdelivr.net/gh/') >= 0) {
                          // owner/repo@branch/path → 还原成 raw 地址
                          var tail = cur.split('cdn.jsdelivr.net/gh/')[1] || '';
                          var m = tail.match(/^([^@]+)@([^/]+)\/(.*)$/);
                          if (m) {
                            var raw = 'https://raw.githubusercontent.com/' + m[1] + '/' + m[2] + '/' + m[3];
                            next = n === 0 ? ('https://gh-proxy.com/' + raw)
                                 : n === 1 ? ('https://ghproxy.net/' + raw)
                                 : raw;
                          }
                        } else if (cur.indexOf('gh-proxy.com/') >= 0) {
                          var r2 = cur.replace('https://gh-proxy.com/', '');
                          next = n <= 1 ? ('https://ghproxy.net/' + r2) : r2;
                        } else if (cur.indexOf('ghproxy.net/') >= 0) {
                          next = cur.replace('https://ghproxy.net/', '');
                        }
                        if (next && n < 3) {
                          el.setAttribute('data-tries', String(n + 1));
                          el.src = next;
                        } else {
                          el.style.display = 'none';   // 四个源都不通 → 藏掉，别破版
                        }
                      } catch (x) {}
                    },
                  }) : h('div', { className: 'qqs-mk-cover-ph' }, '暂无封面'),
                  h('div', { className: 'qqs-mk-head', style: S2.cardHead },
                    h('span', { className: 'qqs-mk-name', style: S2.cardName }, String(p.name || id)),
                    p.version ? h('span', { className: 'qqs-mk-meta', style: S2.cardVer }, 'v' + p.version) : null,
                    // 2026-10-25：扩展包可声明 minPluginVersion，这里直接对照当前插件版本。
                    // 满足 → 灰字提示「最低插件 vX」；不满足 → 标红并写清当前版本，免得装上去才发现跑不动。
                    p.minPluginVersion ? (function () {
                      var need = String(p.minPluginVersion)
                      var cur = String((market && market.pluginVersion) || '')
                      var cmpV = function (a, b) {
                        var na = String(a || '').replace(/^v/i, '').split(/[.+-]/).map(function (x) { return parseInt(x, 10) || 0 })
                        var nb = String(b || '').replace(/^v/i, '').split(/[.+-]/).map(function (x) { return parseInt(x, 10) || 0 })
                        for (var i = 0; i < 3; i++) { var d = (na[i] || 0) - (nb[i] || 0); if (d) return d > 0 ? 1 : -1 }
                        return 0
                      }
                      var okVer = !cur ? true : (cmpV(cur, need) >= 0)
                      return h('span', {
                        className: 'qqs-mk-meta',
                        style: okVer ? S2.cardVer : Object.assign({}, S2.cardVer, { color: '#e5484d', fontWeight: 600 }),
                        title: okVer ? ('当前插件 v' + cur + ' 满足要求') : ('当前插件 v' + cur + ' 低于要求，装上也跑不起来'),
                      }, okVer ? ('最低插件 v' + need) : ('需要插件 ≥ v' + need + '（当前 v' + (cur || '?') + '）'))
                    })() : null,
                    p.author ? h('span', { className: 'qqs-mk-meta', style: S2.cardVer }, 'by ' + p.author) : null,
                    h('span', { style: { marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' } },
                      isIn
                        ? h('span', { className: 'qqs-mk-tag' }, canUpdate ? ('已装 v' + localVer) : '已安装')
                        : null,
                      canUpdate
                        ? h('button', { type: 'button', className: 'qqs-mk-btn', disabled: busy, onClick: function () { onInstall({ id: id }) } },
                            busy ? '更新中…' : ('更新到 v' + remoteVer))
                        : null,
                      isIn
                        ? h('button', { type: 'button', className: 'qqs-mk-ghost', disabled: busy, onClick: function () { onRemove({ id: id }) } }, busy ? '处理中…' : '卸载')
                        : (canUpdate ? null : h('button', { type: 'button', className: 'qqs-mk-btn', disabled: busy, onClick: function () { onInstall({ id: id }) } }, busy ? '安装中…' : '安装')))),
                  p.description ? h('div', { className: 'qqs-mk-desc', style: S2.cardDesc }, String(p.description)) : null,
                  (p.tags && p.tags.length)
                    ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                        p.tags.map(function (t, i) { return h('span', { key: i, className: 'qqs-mk-tag' }, String(t)) }))
                    : null,
                  // 2026-10-25：卡片底部加「作者说明 · README ↗」
                  //   点开直接到 GitHub 上这个包的目录，能看到作者自己写的 README（安装说明/配置项/截图）。
                  //   优先用 manifest 里的 homepage；没填或指向市场仓库自己 → 就用 packs/<id>/ 的固定地址。
                  h('a', {
                    className: 'qqs-mk-link',
                    href: (function () {
                      var home = String(p.homepage || p.repo || '');
                      if (home && home.indexOf('dsh-qqbot-plugins') < 0) return home;
                      return 'https://github.com/zaofan-make/dsh-qqbot-plugins/tree/main/packs/' + encodeURIComponent(String(id));
                    })(),
                    target: '_blank',
                    rel: 'noreferrer noopener',
                    title: '在 GitHub 上打开这个包的目录（含作者 README）',
                    onClick: function (e) {
                      // DSH 的 Electron 壳里 target=_blank 有时被拦，兜底手动开新窗口
                      try {
                        if (e && e.preventDefault) {
                          e.preventDefault();
                          window.open(e.currentTarget.href, '_blank', 'noopener');
                        }
                      } catch (x) { /* 让它走默认行为 */ }
                    },
                  }, '作者说明 · README ↗'))
              })))
    }

    function statCard(S, label, num, hint) {
      return h('div', { style: S.statCard },
        h('div', { style: S.statNum }, String(num)),
        h('div', { style: S.statLabel }, label),
        h('div', { style: S.statHint }, hint))
    }

    function tabBtn(S, label, key, cur, setTab, count) {
      var on = cur === key
      return h('button', {
        key: key,
        style: on ? S.tabOn : S.tabOff,
        onClick: function () { setTab(key) },
      }, label, count !== undefined ? h('span', { style: S.tabCount }, ' ' + count) : null)
    }

    function extStyles() {
      var C = {
        border: 'var(--dsw-alias-border, var(--qqs-border,#8884))',
        sub: 'var(--dsw-alias-text-secondary, var(--qqs-text3,#888))',
        bg2: 'var(--dsw-alias-bg-secondary, rgba(127,127,127,.06))',
        accent: 'var(--dsw-alias-accent, var(--qqs-primary,#6b5ae6))',
        text: 'inherit',
      }
      return {
        wrap: { padding: '18px 22px', height: '100%', overflow: 'auto', boxSizing: 'border-box', color: C.text },
        head: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 16 },
        title: { fontSize: 'var(--qqs-fs-xl,19px)', fontWeight: 600, marginBottom: 4 },
        sub: { fontSize: 'var(--qqs-fs-sm,12.5px)', color: C.sub },
        btn: { padding: '4px 12px', fontSize: 'var(--qqs-fs-sm,12.5px)', borderRadius: 6, border: '1px solid ' + C.border, background: 'transparent', color: 'inherit', cursor: 'pointer' },
        stats: { display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 12, marginBottom: 14 },
        statCard: { border: '1px solid ' + C.border, borderRadius: 10, padding: '12px 14px', background: C.bg2 },
        statNum: { fontSize: 24, fontWeight: 600, lineHeight: 1.2 },
        statLabel: { fontSize: 'var(--qqs-fs-sm,12.5px)', marginTop: 2 },
        statHint: { fontSize: 'var(--qqs-fs-xs,11.5px)', color: C.sub, marginTop: 2 },
        pathBox: { border: '1px solid ' + C.border, borderRadius: 10, padding: '10px 14px', marginBottom: 14, fontSize: 'var(--qqs-fs-sm,12px)' },
        pathRow: { display: 'flex', gap: 10, alignItems: 'baseline', padding: '3px 0' },
        pathKey: { color: C.sub, minWidth: 68, fontSize: 'var(--qqs-fs-sm,12px)' },
        code: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 'var(--qqs-fs-xs,11.5px)', wordBreak: 'break-all', opacity: .85 },
        tabs: { display: 'flex', gap: 6, marginBottom: 14, borderBottom: '1px solid ' + C.border, paddingBottom: 8 },
        tabOn: { padding: '5px 14px', fontSize: 'var(--qqs-fs-md,13px)', borderRadius: 6, border: '1px solid ' + C.accent, background: C.accent, color: '#fff', cursor: 'pointer' },
        tabOff: { padding: '5px 14px', fontSize: 'var(--qqs-fs-md,13px)', borderRadius: 6, border: '1px solid ' + C.border, background: 'transparent', color: 'inherit', cursor: 'pointer' },
        tabCount: { opacity: .75, fontSize: 'var(--qqs-fs-xs,11.5px)' },
        group: { border: '1px solid ' + C.border, borderRadius: 10, padding: '14px 16px', marginBottom: 12 },
        groupHead: { marginBottom: 10, display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' },
        groupTitle: { fontSize: 'var(--qqs-fs-lg,14.5px)', fontWeight: 600 },
        groupSub: { fontSize: 'var(--qqs-fs-xs,11.5px)', color: C.sub, wordBreak: 'break-all' },
        kindBlock: { marginBottom: 10 },
        kindHead: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 5 },
        kindIcon: { fontSize: 'var(--qqs-fs-sm,12.5px)' },
        kindLabel: { fontSize: 'var(--qqs-fs-sm,12.5px)', fontWeight: 500 },
        kindCount: { fontSize: 'var(--qqs-fs-xs,11px)', color: C.sub, background: C.bg2, borderRadius: 9, padding: '0 6px' },
        kindHint: { fontSize: 'var(--qqs-fs-xs,11px)', color: C.sub, marginLeft: 2 },
        chipWrap: { display: 'flex', flexWrap: 'wrap', gap: 5 },
        chip: { fontSize: 'var(--qqs-fs-xs,11.5px)', padding: '2px 8px', borderRadius: 5, border: '1px solid ' + C.border, background: C.bg2 },
        chipWithGear: { fontSize: 'var(--qqs-fs-xs,11.5px)', padding: '2px 8px', borderRadius: 5, border: '1px solid ' + C.accent, background: 'transparent' },
        gear: { opacity: .8, fontSize: 'var(--qqs-fs-xs,10.5px)' },
        settingsList: { display: 'flex', flexDirection: 'column', gap: 6 },
        settingRow: { display: 'flex', alignItems: 'baseline', gap: 10, border: '1px solid ' + C.border, borderRadius: 8, padding: '8px 12px', fontSize: 'var(--qqs-fs-sm,12.5px)' },
        settingTitle: { fontWeight: 500 },
        settingFrom: { fontSize: 'var(--qqs-fs-xs,11px)', color: C.sub, background: C.bg2, borderRadius: 4, padding: '1px 6px' },
        settingId: { fontSize: 'var(--qqs-fs-xs,11px)', color: C.sub, fontFamily: 'ui-monospace, Consolas, monospace', marginLeft: 'auto' },
        empty: { fontSize: 'var(--qqs-fs-sm,12.5px)', color: 'var(--dsw-alias-text-secondary, var(--qqs-text3,#9a9aa0))', padding: '18px 4px', lineHeight: 1.7 },
        emptyHint: { fontSize: 'var(--qqs-fs-xs,11.5px)', opacity: .8, marginTop: 4 },
        hint: { fontSize: 'var(--qqs-fs-sm,12.5px)', color: C.sub, padding: 20 },
        errBox: { fontSize: 'var(--qqs-fs-sm,12.5px)', color: '#c33', padding: '10px 12px', border: '1px solid #c335', borderRadius: 8, marginBottom: 10 },
        // ── 扩展设置弹层（2026-10-24）──
        chipClickable: { fontSize: 'var(--qqs-fs-xs,11.5px)', padding: '2px 8px', borderRadius: 5, border: '1px solid ' + C.accent, background: 'transparent', cursor: 'pointer' },
        // 2026-10-24 修「安卓上扩展自定义设置界面被截断、填不了」：
        //   原来是 minWidth:460 —— 手机视口只有 360~400px，盒子硬撑到 460 就横向溢出，
        //   右半边（输入框 / 保存按钮）直接被切掉。
        //   改成 minWidth:0 + width:100%（由 maxWidth 兜桌面宽度）+ 遮罩加 padding，
        //   maxHeight 用 calc(100vh - 24px) 对齐 padding，上下也不再各切一截。
        modalMask: { position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, width: '100vw', height: '100vh', background: 'rgba(0,0,0,.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 12, boxSizing: 'border-box', zIndex: 2147483000 },
        modalBox: { background: 'var(--dsw-alias-bg-primary, var(--qqs-card,#252528))', color: 'var(--dsw-alias-text-primary, var(--qqs-text,#e8e8ea))', colorScheme: 'dark', borderRadius: 12, padding: '18px 20px', minWidth: 0, width: '100%', maxWidth: 640, maxHeight: 'calc(100vh - 24px)', overflow: 'auto', boxSizing: 'border-box', boxShadow: '0 16px 56px rgba(0,0,0,.5)', border: '1px solid ' + C.border },
        modalHead: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 14, gap: 12 },
        modalTitle: { fontSize: 'var(--qqs-fs-lg,15.5px)', fontWeight: 600, color: 'var(--dsw-alias-text-primary, var(--qqs-text,#e8e8ea))' },
        modalSub: { fontSize: 'var(--qqs-fs-xs,11.5px)', color: C.sub, marginTop: 3, fontFamily: 'ui-monospace, Consolas, monospace', wordBreak: 'break-all' },
        modalFoot: { display: 'flex', alignItems: 'center', gap: 12, marginTop: 18, paddingTop: 14, borderTop: '1px solid ' + C.border },
        field: { marginBottom: 14 },
        fieldLabel: { fontSize: 'var(--qqs-fs-sm,12.5px)', marginBottom: 6, display: 'flex', alignItems: 'center', gap: 6 },
        fieldHint: { fontSize: 'var(--qqs-fs-xs,11px)', color: C.sub, marginTop: 4 },
        fieldInput: { width: '100%', boxSizing: 'border-box', padding: '7px 10px', fontSize: 'var(--qqs-fs-sm,12.5px)', borderRadius: 6, border: '1px solid ' + C.border, background: 'var(--dsw-alias-bg-primary, var(--qqs-card,#252528))', color: 'var(--dsw-alias-text-primary, var(--qqs-text,#e8e8ea))', fontFamily: 'inherit', colorScheme: 'dark' },
        secretTag: { fontSize: 'var(--qqs-fs-xs,10px)', color: C.sub, background: C.bg2, borderRadius: 4, padding: '1px 5px', fontWeight: 400 },
        btnPrimary: { padding: '7px 18px', fontSize: 'var(--qqs-fs-md,13px)', borderRadius: 6, border: '1px solid ' + C.accent, background: C.accent, color: '#fff', cursor: 'pointer' },
        savedMsg: { fontSize: 'var(--qqs-fs-sm,12px)', color: '#4a4' },
        errMsg: { fontSize: 'var(--qqs-fs-sm,12px)', color: '#e55' },
        cfgPath: { fontSize: 'var(--qqs-fs-xs,11px)', color: C.sub, marginTop: 16, paddingTop: 12, borderTop: '1px solid ' + C.border, wordBreak: 'break-all' },
      }
    }

    function apply(ctx) {
      // 防御(与 dsh-undo-savepoint 的 safe() 同款): client 半边任一环节抛异常, 这条 entry 就会
      // 被判 FAILED, 而 dsh 0.1.7 的客户端启动审计是**致命**的 —— 整个 Web UI 只剩余下
      // "Failed to load plugins"。故这里逐段降级(打 warn 便于定位), 不连坐整页。
      var safe = function (label, fn) {
        try { return fn() } catch (e) {
          try { console.warn('[qqbot-settings] ' + label + ' degraded: ' + String((e && e.message) || e)) } catch (x) {}
        }
      }
      ensureCss()
      // 入口 B 与官方 IM 跳转用：宿主 pluginNavigation / layout，拿不到就静默降级
      safe('plugin navigation', function () {
        _qqsClientCtx = ctx || null
        _qqsPluginNav = (ctx && ctx.get && ctx.get('pluginNavigation')) || null
        _qqsLayout = (ctx && ctx.get && ctx.get('layout')) || (ctx && ctx.layout) || null
      })
      var slots = ctx.slots
      if (!slots) { console.warn('[qqbot-settings] slots unavailable'); return }
      safe('settings section', function () {
        slots.inject('settings.section', function () {
          return slots.register(
            { name: 'settings.section', id: 'qqbot', order: 32, label: 'QQ 机器人' },
            function (props) { return h(QqbotHome, { close: props && props.close }) })
        })
      })
      // 「QQ 扩展功能」会话页签：**只在 QQ 会话里注入**（2026-10-28 主人定）
      //   为什么不用 DOM 隐藏：`slots.inject(key, cb)` 的返回值是 disposer（已核 ui-renderer 源码：
      //   `return () => { disposeController(); }`），注销后宿主 `slots.subscribe("conversation.view")`
      //   会自动刷新页签列表 —— 比按文案找按钮稳得多。
      var _extTabDisposed = null
      function setExtTabVisible(show) {
        if (show) {
          if (_extTabDisposed) return
          try {
            _extTabDisposed = slots.inject('conversation.view', function () {
              return slots.register(
                { name: 'conversation.view', id: 'qqbot-ext', order: 81, label: 'QQ 扩展功能' },
                ExtPanel)
            }) || null
            if (!_extTabDisposed) _extTabDisposed = function () {}
          } catch (eTab) { _extTabDisposed = null }
        } else {
          if (!_extTabDisposed) return
          try { _extTabDisposed() } catch (eTab2) {}
          _extTabDisposed = null
        }
      }
      // ★ P2-5：触控长按 [title] 弹出提示气泡（500ms，移动 >8px 取消，2.5s 自动消失；点击拦截锚定手势释放且仅针对被长按元素）
      function installTouchTitleTip() {
        if (!QQS_V2) return
        try { if (typeof window.__qqsTipCleanup === 'function') window.__qqsTipCleanup() } catch (e) {}
        var tipEl = null, holdTimer = null, hideTimer = null, startPos = null
        var lpTarget = null, pendingClickTarget = null, pendingClickTimer = null
        function hideTip() {
          if (hideTimer) { clearTimeout(hideTimer); hideTimer = null }
          if (tipEl && tipEl.parentNode) tipEl.parentNode.removeChild(tipEl)
          tipEl = null
        }
        function cancelHold() {
          if (holdTimer) { clearTimeout(holdTimer); holdTimer = null }
          startPos = null
        }
        function clearPendingClick() {
          if (pendingClickTimer) { clearTimeout(pendingClickTimer); pendingClickTimer = null }
          pendingClickTarget = null
        }
        function showTip(txt, x, y) {
          hideTip()
          tipEl = document.createElement('div')
          tipEl.className = 'qqs-tip'
          tipEl.setAttribute('role', 'tooltip')
          tipEl.textContent = txt
          document.body.appendChild(tipEl)
          var vw = window.innerWidth || 360
          var vh = window.innerHeight || 640
          var left = Math.max(12, Math.min(vw - 272, (x || 0) - 80))
          var top = Math.max(12, Math.min(vh - 80, (y || 0) - 56))
          tipEl.style.left = left + 'px'
          tipEl.style.top = top + 'px'
          hideTimer = setTimeout(hideTip, 2500)
        }
        function onDown(e) {
          hideTip()
          // 新的按下手势立刻清理上一次未消费的点击抑制，绝不误吞另一元素的点击
          clearPendingClick()
          lpTarget = null
          if (!e || e.pointerType !== 'touch') return
          var t = e.target
          var el = t && t.closest ? t.closest('[title]') : null
          if (!el) return
          if (el.closest && el.closest('[data-sel-card]')) return
          var txt = String(el.getAttribute('title') || '').trim()
          if (!txt) return
          cancelHold()
          startPos = { x: e.clientX || 0, y: e.clientY || 0 }
          holdTimer = setTimeout(function () {
            holdTimer = null
            var pos = startPos || { x: 0, y: 0 }
            startPos = null
            lpTarget = el
            showTip(txt, pos.x, pos.y)
          }, 500)
        }
        function onMove(e) {
          if (!startPos || !e) return
          if (Math.abs((e.clientX || 0) - startPos.x) > 8 || Math.abs((e.clientY || 0) - startPos.y) > 8) cancelHold()
        }
        function onUp() {
          cancelHold()
          if (lpTarget) {
            pendingClickTarget = lpTarget
            lpTarget = null
            if (pendingClickTimer) clearTimeout(pendingClickTimer)
            pendingClickTimer = setTimeout(clearPendingClick, 400)
          }
        }
        function onCancel() {
          cancelHold()
          lpTarget = null
          clearPendingClick()
        }
        function onClickCapture(e) {
          var target = pendingClickTarget || lpTarget
          if (!target) return
          var hit = !!(e && e.target && (e.target === target || (target.contains && target.contains(e.target))))
          if (hit) {
            clearPendingClick()
            lpTarget = null
            e.preventDefault()
            e.stopPropagation()
          }
        }
        document.addEventListener('pointerdown', onDown, true)
        document.addEventListener('pointermove', onMove, true)
        document.addEventListener('pointerup', onUp, true)
        document.addEventListener('pointercancel', onCancel, true)
        window.addEventListener('scroll', onCancel, true)
        document.addEventListener('click', onClickCapture, true)
        window.__qqsTipCleanup = function () {
          cancelHold(); hideTip(); lpTarget = null; clearPendingClick()
          document.removeEventListener('pointerdown', onDown, true)
          document.removeEventListener('pointermove', onMove, true)
          document.removeEventListener('pointerup', onUp, true)
          document.removeEventListener('pointercancel', onCancel, true)
          window.removeEventListener('scroll', onCancel, true)
          document.removeEventListener('click', onClickCapture, true)
        }
      }
      safe('touch title tip', installTouchTitleTip)
      safe('approval float', startApprovalFloat)
      // sessions 服务(宿主根服务): 权威读 web 当前会话(current)与 cwd(agent id === session id)
      var sessionsSvc = null
      try { sessionsSvc = (ctx && (ctx.sessions || (ctx.get && ctx.get('sessions')))) || null } catch (e) { sessionsSvc = null }
      if (!sessionsSvc) { try { sessionsSvc = ctx.get && ctx.get('sessions') } catch (e) {} }
      _extSessionsSvc = sessionsSvc   // 供 ExtPanel 读当前工作区 cwd
      safe('dock', function () { startQqDock(sessionsSvc) })
      // ── 统一刷新：页签 + 悬浮球，**事件驱动，不轮询**（2026-10-28）──
      //   信号源：`sessions.list`（ObservableSnapshot，宿主在左侧会话列表切换时就会推）
      //          ＋ window focus / 页面可见性（兜底，切回标签页时补一次）。
      var _qqUiRetry = 0
      var refreshQqUi = function () {
        // dock 球的显隐也走这同一个信号（否则切会话时页签跟走了、球还赖着不动）
        try { if (typeof window !== 'undefined' && typeof window.__qqsRefreshDock === 'function') window.__qqsRefreshDock() } catch (eDock) {}
        var sid = ''
        try { sid = curSessionId() } catch (eSid) { sid = '' }
        // 有限次重试（≈7 秒内 6 次）：宿主刚启动时"当前会话"或后端 lookup 可能还没就绪，
        // 一次性判空就再也不显示球了（2026-10-28 主人实测）。不是长期轮询。
        function retryLater() {
          if (_qqUiRetry >= 6) return
          _qqUiRetry++
          setTimeout(function () { refreshQqUi() }, 1200)
        }
        if (!sid) { setExtTabVisible(false); retryLater(); return }
        qqHitOf(sid, function (hit) {
          var now = ''
          try { now = curSessionId() } catch (eNow) {}
          if (now !== sid) return   // 查询期间切走了：别把旧结论套到新会话上
          setExtTabVisible(!!hit)
          if (hit) { _qqUiRetry = 0; return }
          retryLater()
        })
      }
      safe('qq ui refresh', function () {
        refreshQqUi()
        try {
          if (sessionsSvc && sessionsSvc.list && typeof sessionsSvc.list.subscribe === 'function') {
            sessionsSvc.list.subscribe(function () { refreshQqUi() })
          }
        } catch (eSub) {}
        try {
          window.addEventListener('focus', refreshQqUi)
          document.addEventListener('visibilitychange', function () { if (!document.hidden) refreshQqUi() })
        } catch (eWin) {}
      })
    }

    exports.inject = ['slots', 'sessions']
    exports.apply = apply
    return module.exports
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════
// web 会话列表自动重排（WEB_SESSION_REORDER，2026-10-05 主人定）
//
//   规则：QQ 消息入站 + AI 真的产出了
//         ⇒ 从列表头往下数 n 个仍"热的"（对话间隔 < 10min）会话，
//           把目标会话插到第 n+1 位；若第 1 个就冷掉（n=0）⇒ 直接插第 1 位。
//         · 置顶（📌「已置顶」）一律算"热"，位置也不动。
//
//   ★ 事件驱动，无轮询：服务端订阅宿主 session/event，命中 assistant/message
//      就推一条 SSE；这里用 EventSource 收，收到才干活。没开页面 ⇒ 服务端零开销。
//
//   ★ 两个数据源，各管一摊（2026-10-05 实测后定）：
//     · DOM   → 只用来读【谁是置顶的】
//         <div role="treeitem" data-row-key="session:<sid>"> …
//         <span aria-label="已置顶" title="已置顶">📌</span>
//     · localStorage["dsh.workspace.view.v5"].sessionOrderByAccount[accountKey]
//         → 完整的顺序数组（★ 不能只靠 DOM：侧边栏是分组+折叠的，
//           不在当前展开组里的会话 DOM 里根本没有 ⇒ 之前那版因此漏判、什么都没做）
//     · /workspace/sessions 端点 → 各会话最后活动时间（算"热不热"）
//
//   安全：宿主没起来 ⇒ SSE 连不上 ⇒ 天然不排序；读不到 DOM ⇒ 置顶当空集（仍能排）；
//         读不到 localStorage/结构异常 ⇒ 不改；写回前留备份 + readback 校验 + 失败回滚。
// ═══════════════════════════════════════════════════════════════════════════
(function () {
  // ★ 加载即打印：F12 里若看不到这行 ⇒ 浏览器拿到的还是旧版 client.js（缓存/未重启）
  try { console.log("[qqbot] 会话重排模块已加载 build=2026-12-24a"); } catch (e) {}
  var LS_KEY = "dsh.workspace.view.v5";
  var FLAT_KEY = "__flat_session_order__";
  var HOT_MS = 10 * 60 * 1000;
  var lastSid = "";
  var lastAt = 0;

  /**
   * ★ 2026-12-24 护栏：仅当用户明确处于「手动排序（orderBy === "manual"）」时才插手；
   *   在 DSH 0.3 原生的「最近更新（orderBy === "updated" / 未设置）」模式下绝对不插手、
   *   绝不触发拖拽或改写 localStorage，以免把宿主原生自动上浮锁死成手动排序。
   */
  function isManualOrderMode() {
    try {
      if (typeof localStorage === "undefined") return false;
      var raw = localStorage.getItem(LS_KEY);
      if (!raw) return false;
      var j = JSON.parse(raw);
      return !!(j && typeof j === "object" && j.orderBy === "manual");
    } catch (e) { return false; }
  }

  /** 读【置顶集合】：优先合并服务端 workspaceRegistry.pinnedSessionIds，并叠加 DOM 兜底 */
  function readPinned(serverPinned) {
    var pinned = {};
    if (Array.isArray(serverPinned)) {
      for (var s = 0; s < serverPinned.length; s++) {
        if (serverPinned[s]) pinned[String(serverPinned[s])] = true;
      }
    }
    try {
      var rows = document.querySelectorAll('[role="treeitem"][data-row-key]');
      for (var i = 0; i < rows.length; i++) {
        var key = rows[i].getAttribute("data-row-key") || "";
        var m = /^session:(.+)$/.exec(key);
        if (!m) continue;
        if (rows[i].querySelector('[aria-label="已置顶"], [aria-label="Pinned"], .YDXeBa_pinIndicator, [class*="pinIndicator"], [class*="pinnedAction"]')) {
          pinned[m[1]] = true;
        }
      }
    } catch (e) { /* 读不到就靠服务端集合 */ }
    return pinned;
  }

  /** ★ 组内"热"判定：置顶一律算热；其余要求 10 分钟内有活动 */
  function isHot(s, at, pinned) {
    if (pinned[s]) return true;
    var t = at[s];
    return typeof t === "number" && Date.now() - t < HOT_MS;
  }

  /** 按【显示顺序】收集可见会话行（treeitem 是平铺的：workspace 行 + 其下会话行）。
   *  只有真渲染出来的行才有 DOM ⇒ 折叠的分组这里看不到，天然不参与。 */
  function collectRows() {
    var out = [];
    var cur = "";
    try {
      var items = document.querySelectorAll('[role="treeitem"][data-row-key]');
      for (var i = 0; i < items.length; i++) {
        var k = items[i].getAttribute("data-row-key") || "";
        var mw = /^workspace:(.*)$/.exec(k);
        if (mw) { cur = mw[1]; continue; }
        var ms = /^session:(.*)$/.exec(k);
        if (ms) out.push({ ws: cur, sid: ms[1], el: items[i] });
      }
    } catch (e) { /* ignore */ }
    return out;
  }

  /** 造一个原生拖拽事件。宿主侧【只认原生 HTML5 拖拽】：
   *  dragstart(dataTransfer application/x-dsh-session + text/plain = sessionId) → dragover(上半="before") → drop → dragend */
  function fireDrag(type, el, y, sid) {
    if (!el) return;
    var dt = null;
    try { dt = new DataTransfer(); } catch (e) { dt = null; }
    var ev = null;
    try {
      ev = new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: dt, clientX: 0, clientY: y });
    } catch (e) {
      try { ev = document.createEvent("Event"); ev.initEvent(type, true, true); } catch (e2) { return; }
      try { Object.defineProperty(ev, "dataTransfer", { value: dt }); } catch (e2) {}
      try { Object.defineProperty(ev, "clientY", { value: y }); } catch (e2) {}
    }
    if (sid && dt) {
      try { dt.effectAllowed = "copyMove"; } catch (e) {}
      try { dt.setData("application/x-dsh-session", sid); } catch (e) {}
      try { dt.setData("text/plain", sid); } catch (e) {}
    }
    el.dispatchEvent(ev);
  }

  /** ★★ 真正的重排（仅在 orderBy === "manual" 手动排序模式下触发）：驱动侧边栏原生拖拽更新内存 store */
  function reorderByDom(sid, at, serverPinned) {
    if (!isManualOrderMode()) return true;
    if (typeof document === "undefined") return false;
    var pinned = readPinned(serverPinned);
    if (pinned[sid]) { console.log("[qqbot] 目标是置顶会话，位置不动: " + sid); return true; }
    var rows = collectRows();
    if (!rows.length) return false;
    var mine = null;
    for (var i = 0; i < rows.length; i++) if (rows[i].sid === sid) { mine = rows[i]; break; }
    if (!mine) { console.log("[qqbot] 目标不在可见列表里（分组被折叠?），跳过: " + sid); return true; }
    var group = [];
    for (var j = 0; j < rows.length; j++) if (rows[j].ws === mine.ws) group.push(rows[j]);

    // n = 从组头往下数的"热"会话；一碰到目标就停 ⇒ 目标已在热块内，绝不再把它往下挤
    var n = 0, k = 0;
    for (; k < group.length; k++) {
      if (group[k].sid === sid) { return true; }
      if (isHot(group[k].sid, at, pinned)) { n++; continue; }
      break;
    }
    if (k >= group.length) { console.log("[qqbot] 组内全是热会话，不动: " + sid); return true; }
    var dest = group[k];
    if (dest.sid === sid) { console.log("[qqbot] 已在正确位置（冷块第一个），不动: " + sid); return true; }
    if (pinned[dest.sid]) { console.log("[qqbot] 落点是置顶会话，宿主不允许互落，不动: " + sid); return true; }

    var before = null;
    try { before = localStorage.getItem(LS_KEY); } catch (e) {}
    var rect = dest.el.getBoundingClientRect();
    var y = Math.round(rect.top + Math.min(4, Math.max(1, rect.height / 4)));   // 上半 ⇒ "before"
    console.log("[qqbot] 重排: " + sid + " → 插到 " + dest.sid + " 之前（n=" + n + "）");
    fireDrag("dragstart", mine.el, 0, sid);
    setTimeout(function () {
      fireDrag("dragover", dest.el, y, null);   // 让宿主登记落点
      setTimeout(function () {
        fireDrag("drop", dest.el, y, null);
        setTimeout(function () { fireDrag("dragend", mine.el, y, null); }, 40);
        setTimeout(function () {
          var after = null;
          try { after = localStorage.getItem(LS_KEY); } catch (e) {}
          console.log(after !== before ? "[qqbot] ✅ store 顺序已更新（持久层已同步）" : "[qqbot] ❌ store 顺序未变（拖拽未被宿主接受）");
        }, 600);
      }, 40);
    }, 80);
    return true;
  }

  /** 读 DOM：sid 所属的 workspace id（treeitem 是平铺的，顺序遍历即可）。
   *  组折叠/未渲染 ⇒ null（此时不初始化该组，退回旧行为，绝不乱猜）。 */
  function workspaceOfSession(sid) {
    try {
      var rows = document.querySelectorAll('[role="treeitem"][data-row-key]');
      var cur = null;
      for (var i = 0; i < rows.length; i++) {
        var k = rows[i].getAttribute("data-row-key") || "";
        var mw = /^workspace:(.+)$/.exec(k);
        if (mw) { cur = mw[1]; continue; }
        var ms = /^session:(.+)$/.exec(k);
        if (ms && ms[1] === sid) return cur;
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function applyOrder(sid, at, serverPinned) {
    if (!isManualOrderMode()) return;         // ★ 最近更新模式下完全交给宿主原生排序
    if (reorderByDom(sid, at, serverPinned)) return;
    persistOnlyOrder(sid, at, serverPinned);  // 兜底：仅手动模式且 DOM 不可用时写持久层
  }

  /** 兜底实现：仅在 orderBy === "manual" 且 DOM 不可用时写 localStorage 持久层，绝不擅自切改 orderBy。 */
  function persistOnlyOrder(sid, at, serverPinned) {
    if (typeof localStorage === "undefined") return;
    var pinned = readPinned(serverPinned);
    var raw = localStorage.getItem(LS_KEY);
    if (!raw) return;
    var j = null;
    try { j = JSON.parse(raw); } catch (e) { return; }
    if (!j || typeof j !== "object" || j.orderBy !== "manual" || !j.sessionOrderByAccount || typeof j.sessionOrderByAccount !== "object") return;

    var now = Date.now();
    var changed = false;
    var wsOfSid = workspaceOfSession(sid);
    var allIds = Object.keys(at).sort(function (a, b) { return (at[b] || 0) - (at[a] || 0); });

    var acc = j.sessionOrderByAccount;
    var sidInAny = Object.keys(acc).some(function (k) {
      return Array.isArray(acc[k]) && acc[k].indexOf(sid) >= 0;
    });
    if (!sidInAny) {
      if (wsOfSid !== null && !Array.isArray(acc[wsOfSid])) acc[wsOfSid] = [];
      if (!Array.isArray(acc[FLAT_KEY])) acc[FLAT_KEY] = [];
    }

    Object.keys(j.sessionOrderByAccount).forEach(function (key) {
      var order = j.sessionOrderByAccount[key];
      if (!Array.isArray(order)) return;

      if (order.indexOf(sid) < 0) {
        var belongs = (key === FLAT_KEY) || (wsOfSid !== null && key === wsOfSid);
        if (!belongs || order.length > 0 || !allIds.length) return;
        order = allIds.slice();
        j.sessionOrderByAccount[key] = order;
        changed = true;
      }

      // n = 从头数：置顶算热；其余按 10 分钟内活跃算；遇冷即停
      var n = 0;
      for (var i = 0; i < order.length; i++) {
        if (order[i] === sid) continue;
        if (pinned[order[i]]) { n++; continue; }
        var t = at[order[i]];
        if (typeof t === "number" && now - t < HOT_MS) { n++; continue; }
        break;
      }
      var next = order.filter(function (x) { return x !== sid; });
      next.splice(n, 0, sid);
      var same = next.length === order.length;
      if (same) { for (var k = 0; k < next.length; k++) { if (next[k] !== order[k]) { same = false; break; } } }
      if (!same) { j.sessionOrderByAccount[key] = next; changed = true; }
    });

    if (!changed) { return; }
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(j));
      if (!localStorage.getItem(LS_KEY)) throw new Error("readback-empty");
      console.log("[qqbot] web 会话列表已重排: " + sid);
    } catch (e) {
      try { localStorage.setItem(LS_KEY, raw); } catch (e2) { /* 回滚失败则放弃 */ }
      console.warn("[qqbot] 会话重排写盘失败，已回滚:", e && e.message);
    }
  }

  function onActive(sid) {
    if (!isManualOrderMode()) return; // ★ 最近更新（默认）模式直接放手，零请求零干扰
    var now = Date.now();
    if (sid === lastSid && now - lastAt < 5000) return;
    lastSid = sid; lastAt = now;
    fetch("api/qqbot-settings/workspace/sessions", { credentials: "same-origin" })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || d.ok !== true) { console.warn("[qqbot] /workspace/sessions 不可用:", d && d.error); return; }
        var at = {};
        (d.sessions || []).forEach(function (x) { if (x && x.sessionId) at[x.sessionId] = x.at; });

        applyOrder(sid, at, d.pinned);
      })
      .catch(function (e) { console.warn("[qqbot] 拉时间表失败:", e && e.message); });
  }

  var _wsEs = null;
  var _wsRetryTimer = null;
  function connect() {
    if (typeof EventSource === "undefined") return;
    if (!isManualOrderMode()) {
      // 默认"最近更新"排序下不占常驻 SSE 与心跳，仅监听模式切换后再按需连接
      if (_wsRetryTimer) { clearTimeout(_wsRetryTimer); _wsRetryTimer = null; }
      if (_wsEs) { try { _wsEs.close(); } catch (e) {} _wsEs = null; }
      return;
    }
    if (_wsEs || _wsRetryTimer) return;
    var es;
    try { es = new EventSource("api/qqbot-settings/workspace/watch"); } catch (e) { console.warn("[qqbot] EventSource 构造失败:", e); return; }
    _wsEs = es;
    es.onopen = function () { console.log("[qqbot] workspace/watch 已连接（SSE）"); };
    es.onmessage = function (ev) {
      try {
        var d = JSON.parse(ev.data);
        if (d && d.sessionId) onActive(String(d.sessionId));
      } catch (e) { /* 忽略非 JSON 帧 */ }
    };
    es.onerror = function () {
      console.warn("[qqbot] workspace/watch 断开，5 秒后重连");
      try { es.close(); } catch (e) {}
      if (_wsEs === es) _wsEs = null;
      if (!_wsRetryTimer && isManualOrderMode()) {
        _wsRetryTimer = setTimeout(function () { _wsRetryTimer = null; connect(); }, 5000);
      }
    };
  }
  try { window.addEventListener("storage", function () { connect(); }); } catch (e) {}
  // 同标签页切「手动排序」时 storage 事件不会触发：轻量轮询检查状态变化（不打断 5s 重连退避）
  try { setInterval(function () { if (!document.hidden && (!isManualOrderMode() || !_wsRetryTimer)) connect(); }, 3000); } catch (e) {}
  // ★ 手动测试钩子（F12 里可直接调，不用等 QQ 消息）：
  //     window.__qqbotReorderTest()            → 自己挑一个"最近有活动的非置顶会话"来排
  //     window.__qqbotReorderTest("<sessionId>") → 指定会话
  //     window.__qqbotReorderDebug()            → 看当前读到的顺序/置顶集合/时间表
  try {
    window.__qqbotReorderTest = function (sid) {
      try {
        if (!isManualOrderMode()) return "当前为「最近更新」原生排序模式，插件已自动让位（不插手）";
        var target = sid ? String(sid) : "";
        if (!target) {
          var raw = localStorage.getItem(LS_KEY);
          var j = raw ? JSON.parse(raw) : null;
          var acc = j && j.sessionOrderByAccount ? j.sessionOrderByAccount : {};
          var keys = Object.keys(acc);
          var list = keys.length ? acc[keys[0]] : [];
          target = list.length ? String(list[Math.min(2, list.length - 1)]) : "";
        }
        if (!target) return "没有可用的 sessionId";
        console.log("[qqbot] 手动测试 目标=" + target);
        onActive(target);
        return "已触发 " + target + "（看后面的 [qqbot] 日志）";
      } catch (e) { return "异常: " + (e && e.message); }
    };
    window.__qqbotReorderDebug = function () {
      try {
        var pinned = readPinned();
        var raw = localStorage.getItem(LS_KEY);
        var j = raw ? JSON.parse(raw) : null;
        var acc = j && j.sessionOrderByAccount ? j.sessionOrderByAccount : {};
        return {
          orderBy: (j && j.orderBy) || "updated",
          pluginActive: isManualOrderMode(),
          accounts: Object.keys(acc),
          firstOrder: (Object.values(acc)[0] || []).slice(0, 10),
          pinned: Object.keys(pinned),
          domRows: document.querySelectorAll('[role="treeitem"][data-row-key]').length,
        };
      } catch (e) { return "异常: " + (e && e.message); }
    };
    console.log("[qqbot] 调试钩子已就绪: __qqbotReorderTest / __qqbotReorderDebug");
  } catch (e) { /* 挂不上就算了 */ }

  connect();
})();