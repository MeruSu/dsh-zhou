window.__ModuleLoader__.load({
  // 0.3.0-rc.2（dsh-client-modules 同版）：boot 图每一行的行键是裸包名
  // （src/index.ts:1151 `graphRow(packageName, …)`），装载是否成功按
  // `factories.has(row.id)` 判定（src/client/system.ts:382）。这里写子路径时
  // 内核认不出注册、退回单资源 URL 再跑一遍同一段代码，第二次撞重复注册
  // （system.ts:265），该 entry 永不激活。
  id: 'dsh-zhou',
  factory: (require) => {
    const module = { exports: {} }
    const React = require('react')
    const BASE = '/meru-graph/'
    const SCRIPTS = ['d3-quadtree.min.js', 'd3-dispatch.min.js', 'd3-timer.min.js', 'd3-force.min.js']

    const CSS = `
      .msv-view{position:absolute;inset:0;display:flex;flex-direction:column;background:transparent;overflow:hidden}
      .msv-view.is-light .msv-bar{color:#33415c;background:rgba(255,255,255,.86);border-bottom:1px solid rgba(15,23,42,.10)}
      .msv-view.is-light .msv-title{color:#0f172a}
      .msv-view.is-light .msv-note{color:#7b869c}
      .msv-view.is-light .msv-bar button{color:#33415c;background:#fff;border-color:rgba(15,23,42,.14)}
      .msv-view.is-light .msv-bar button:hover{background:#f4f7fc;border-color:rgba(15,23,42,.26);color:#0f172a}
      .msv-view.is-light .msv-bar button.on{background:rgba(37,99,235,.12);border-color:rgba(37,99,235,.35);color:#1d4ed8}
      .msv-bar{flex:0 0 auto;display:flex;align-items:center;gap:10px;height:34px;padding:0 12px;color:#cfd8ea;
        background:transparent;border-bottom:1px solid rgba(15,23,42,.08);
        font:12px/1 "Segoe UI","Microsoft YaHei",ui-sans-serif,sans-serif}
      .msv-title{font-weight:600;letter-spacing:.3px;color:#e7ecf7}
      .msv-note{color:#6c768c}
      .msv-spacer{flex:1 1 auto}
      .msv-bar button{font:inherit;color:#cfd8ea;background:rgba(22,27,39,.85);
        border:1px solid rgba(255,255,255,.09);padding:4px 9px;border-radius:7px;cursor:pointer}
      .msv-bar button:hover{background:rgba(34,42,60,.95);border-color:rgba(255,255,255,.18);color:#fff}
      .msv-bar button.on{background:rgba(84,140,255,.22);border-color:rgba(120,170,255,.45);color:#dbe7ff}
      .msv-canvas{flex:1 1 auto;min-height:0;display:block;width:100%;height:0;cursor:default;touch-action:none}
      .msv-err{position:absolute;inset:44px 0 0;display:flex;align-items:center;justify-content:center;padding:24px;
        text-align:center;font:13px/1.7 "Segoe UI","Microsoft YaHei",ui-sans-serif,sans-serif;color:#e08a7a;white-space:pre-wrap}
      .msv-err[hidden]{display:none}
      .msv-view.is-light .msv-err{color:#b4331f}
      .msv-canvas.is-dragging{cursor:grabbing}
      .msv-set{position:absolute;top:44px;right:12px;z-index:5;min-width:236px;display:flex;flex-direction:column;gap:8px;
        padding:12px 14px;border-radius:10px;color:#cfd8ea;background:rgba(12,16,24,.96);
        border:1px solid rgba(150,175,210,.22);box-shadow:0 12px 28px rgba(0,0,0,.35);
        font:12px/1.5 "Segoe UI","Microsoft YaHei",ui-sans-serif,sans-serif}
      .msv-set[hidden]{display:none}
      .msv-row{display:flex;align-items:center;gap:8px}
      .msv-row>span{width:58px;white-space:nowrap;color:#9aa6bd}
      .msv-row input[type=range]{flex:1 1 auto;accent-color:#6a9bcc}
      .msv-row b{width:42px;text-align:right;color:#e7ecf7;font-weight:600}
      .msv-set-foot{justify-content:flex-end}
      .msv-view.is-light .msv-set{color:#33415c;background:rgba(255,255,255,.97);border-color:rgba(15,23,42,.14)}
      .msv-view.is-light .msv-row>span{color:#5a6a84}
      .msv-view.is-light .msv-row b{color:#0f172a}
    `

    const MARKUP = `
      <section class="msv-view is-light">
        <div class="msv-bar">
          <span class="msv-title">会话关系图</span>
          <span class="msv-note">读取中…</span>
          <span class="msv-spacer"></span>
          <button type="button" data-view="force" class="on" title="力导视图（d3 物理）">力导</button>
          <button type="button" data-view="star" title="星图视图（径向树）">星图</button>
          <button type="button" data-relax>重排</button>
          <button type="button" data-up title="球放大 5%">放大</button>
          <button type="button" data-down title="球缩小 5%">缩小</button>
          <button type="button" data-labels class="on">标签</button>
          <button type="button" data-set>设置</button>
          <button type="button" data-reset>复位</button>
        </div>
        <div class="msv-set" hidden>
          <label class="msv-row"><span>球透明度</span>
            <input type="range" min="20" max="100" step="1" value="70" data-alpha>
            <b data-alpha-out>70%</b>
          </label>
          <label class="msv-row"><span>球大小</span>
            <input type="range" min="40" max="240" step="5" value="100" data-size>
            <b data-size-out>100%</b>
          </label>
          <div class="msv-row msv-set-foot">
            <span></span>
            <button type="button" data-set-reset>恢复默认</button>
          </div>
        </div>
        <div class="msv-err" hidden></div>
        <canvas class="msv-canvas"></canvas>
      </section>
    `

    /* Level -> colour (3.1.0). Before this the graph coloured by preset name, and
       the four names it knew (chief/maid/captain/clerk) stopped existing in 3.0.0,
       so every node was the same fallback grey. The ruler is now the mps_* level
       (`rootLevel + ancestorDepth`, from `rank`), i.e. tree depth — the thing the
       drawing actually means. Colours come from the big-tech swatch set:
       orange d97757 (Anthropic), violet 9B72CB (Gemini), blue 6a9bcc (Anthropic),
       green 10A37F (OpenAI); 4 and deeper fall back to mid grey b0aea5. */
    const LEVEL_STYLE = {
      0: { color: '#d97757', r: [42, 52], fs: 13 },
      1: { color: '#9B72CB', r: [34, 42], fs: 12 },
      2: { color: '#6a9bcc', r: [30, 38], fs: 12 },
      3: { color: '#10A37F', r: [26, 33], fs: 11 },
    }
    const LEVEL_FALLBACK = { color: '#b0aea5', r: [24, 30], fs: 10 }
    const RESERVED = {
      orange: '#d97757', blue: '#6a9bcc', violet: '#9B72CB', purple: '#7170FF',
      gray: '#e8e6dc', red: '#D96570', green: '#10A37F',
    }


    const diag = (stage, extra) => {
      try {
        const q = new URLSearchParams(Object.assign({ stage: String(stage) }, extra || {}))
        void fetch('/meru-graph/diag?' + q.toString(), { cache: 'no-store' })
      } catch (error) {}
    }

    function loadScripts() {
      return SCRIPTS.reduce((chain, file) => chain.then(() => new Promise((resolve, reject) => {
        const el = document.createElement('script')
        el.src = BASE + file
        el.async = true
        el.addEventListener('load', () => resolve(), { once: true })
        el.addEventListener('error', () => reject(new Error(`meru-session-view: could not load ${file}`)), { once: true })
        document.head.append(el)
      })), Promise.resolve())
    }

    let liveLoops = 0
  let drawnFrames = 0

  function mountInto(container) {
      if (!container) return () => {}
      container.innerHTML = MARKUP
      const canvas = container.querySelector('.msv-canvas')
      const kick = () => canvas.dispatchEvent(new CustomEvent('msv-resize'))
      const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(kick) : undefined
      if (observer) observer.observe(container)
      window.addEventListener('resize', kick)
      let started = false
      const start = () => {
        if (started) return Promise.resolve()
        started = true
        return loadScripts().then(() => setup(canvas)).catch((error) => { started = false; console.warn(error) })
      }
      void start()
      return () => { if (observer) observer.disconnect(); window.removeEventListener('resize', kick) }
    }

    /* setup() owns the live numbers; this is the only bridge to the settings page, which is
       rendered outside that closure. setup() repoints the setters on mount, so a slider move
       lands on a live graph and a never-mounted view just remembers the value. */
    const bridge = { alpha: 0.7, size: 1, link: 0.65, setAlpha() {}, setSize() {}, setLink() {}, open() {} }

    /* ---------- the graph itself: a straight port of ledger/graph/index.html ---------- */
    /* One record for the whole component: the view and the settings page both read and
       write it, so every save merges instead of replacing. */
    const SETTINGS_KEY = 'msv.settings.v1'

    function setup(cv) {
      if (cv.dataset.ready === '1') return
      cv.dataset.ready = '1'
      const ctx = cv.getContext('2d')
      const box = cv.parentElement
      let W = 0, H = 0, DPR = 1

      function resize() {
        DPR = Math.min(2, window.devicePixelRatio || 1)
        const rect = cv.getBoundingClientRect()
        W = Math.max(240, Math.round(rect.width))
        H = Math.max(180, Math.round(rect.height))
        cv.width = Math.floor(W * DPR); cv.height = Math.floor(H * DPR)
        ctx.setTransform(DPR, 0, 0, DPR, 0, 0)
        readLook()
        if (sim) { fitLayout() }
      }

      let seed = 20261127
      function rnd() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 }
      const rr = (a, b) => a + (b - a) * rnd()

      let nodes = [], links = [], sim = null, nodeById = new Map()
      let view = { x: 0, y: 0, k: 1 }
      let hover = null, hoverSet = new Set()
      let dragNode = null
      let star = null
      let chatPairs = []
      let chatDays = 7

      /* Settings live in localStorage so a reload keeps the user's own look. */
      const savedSettings = (() => {
        try { return JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {} } catch (error) { return {} }
      })()
      function saveSettings() {
        try {
          const current = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {}
          localStorage.setItem(SETTINGS_KEY, JSON.stringify(Object.assign(current, { alpha: ballAlpha, labels: showLabels, size: sizeScale, link: linkScale, viewMode })))
        } catch (error) {}
      }
      // 视图模式：'force'（原 d3 力导）或 'star'（星图径向树）；老设置里没有该字段时默认 force。
      let viewMode = savedSettings.viewMode === 'star' ? 'star' : 'force'
      let showLabels = savedSettings.labels !== false
      let sizeScale = Number.isFinite(savedSettings.size) ? savedSettings.size : 1
      // 2026-11-28 连线长度三轮（用户要 0.2 → 太短/太长 → 定 0.35）：这套连线长度是
      // `LINK_BASE + LINK_PER_DEPTH*(depth-1) + LINK_PER_CHILD*kids` 再乘这个倍率。
      // 但只改倍率看不见效果——因为 ①fitLayout 原来会把变小的图等比放大回去（已改成只许缩），
      // ②球体斥力 + 碰撞垫把每条边撑到 2r 以上，倍率再小也压不过物理下限。所以这几个参数一起定。
      // 标定（`cangku\tmp\edge-tune2.mjs`，真实 d3 force 栈、48 条边）：
      //   旧 0.2/0.4/16/240+40N → 平均超出请求值 212px（屏幕上 150–250px，就是用户嫌长的样子）
      //   0.35/1.6/0/12+2N  → 平均超出 20px；depth3 ≈83px、depth4 ≈94px（用户 m11834「35%有点短了」否掉）
      //   现 0.65/1.6/0/12+2N  → 平均超出 15px；depth3 ≈134px、depth4 ≈162px，屏幕值≈绘制值（fit=1）
      //   depth2（主脑↔管家）恒为 90px：两球半径之和就是 90px，那是几何下限，不是力不够。
      // 弹簧刚度 1.6 > 1 才有「distance 说了算」的劲；碰撞垫 0 是不让 pad 白送几十像素；
      // 斥力砍到 12+2N 后三团仍分得开（质心最小间距/对角 0.107，旧参数 0.125）。
      // 边距（连线倍率）已经是用户可调的设置项：默认 0.65，范围 20%–120%，存 localStorage 的 link。
      let linkScale = Number.isFinite(savedSettings.link) ? Math.min(1.2, Math.max(0.2, savedSettings.link)) : 0.65
      const LINK_STRENGTH = 1.6
      const COLLIDE_PAD = 0
      const CHARGE_BASE = 12
      const CHARGE_PER_NODE = 2
      let ballAlpha = Number.isFinite(savedSettings.alpha) ? Math.min(1, Math.max(0.2, savedSettings.alpha)) : 0.7
      bridge.alpha = ballAlpha
      bridge.size = sizeScale
      bridge.link = linkScale
      bridge.setAlpha = (value) => { ballAlpha = value; applyScale(); stat(); saveSettings() }
      bridge.setSize = (value) => { sizeScale = value; applyScale(); stat(); saveSettings() }
      // 改边距不需要重算位置：每条边自己带着 depth/kids，重算 distance 再让模拟重新跑一小段即可。
      bridge.setLink = (value) => { linkScale = value; rebuildLinks(); stat(); saveSettings() }

      /* ---------- look: follow whatever surface the host page already paints ---------- */
      const LOOK_DARK = {
        veil: 'rgba(150,175,210,.05)', veilEdge: 'rgba(150,175,210,.22)',
        link: 'rgba(120,150,190,.42)', linkOn: 'rgba(70,120,220,.85)', linkOff: 'rgba(120,150,190,.12)',
        linkSoft: 'rgba(120,150,190,.13)', linkOnSoft: 'rgba(70,120,220,.18)',
        ring: 'rgba(255,255,255,.22)', icon: 'rgba(14,16,24,.92)', ungoverned: 'rgba(160,172,190,.55)',
      }
      const LOOK_LIGHT = {
        veil: 'rgba(15,23,42,.035)', veilEdge: 'rgba(15,23,42,.16)',
        link: 'rgba(38,58,96,.40)', linkOn: 'rgba(37,99,235,.85)', linkOff: 'rgba(38,58,96,.12)',
        linkSoft: 'rgba(38,58,96,.12)', linkOnSoft: 'rgba(37,99,235,.16)',
        ring: 'rgba(255,255,255,.6)', icon: 'rgba(15,23,42,.78)', ungoverned: 'rgba(120,132,148,.75)',
      }
      let look = Object.assign({ dark: true }, LOOK_DARK)

      function readLook() {
        let seen = ''
        for (let el = box; el; el = el.parentElement) {
          const bg = getComputedStyle(el).backgroundColor
          if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') { seen = bg; break }
        }
        const probe = seen || getComputedStyle(document.body).backgroundColor || ''
        const nums = /(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)/.exec(probe)
        const lum = nums ? (0.2126 * +nums[1] + 0.7152 * +nums[2] + 0.0722 * +nums[3]) / 255 : 0
        const dark = !nums || lum < 0.5
        look = Object.assign({ dark }, dark ? LOOK_DARK : LOOK_LIGHT)
        if (box) box.classList.toggle('is-light', !dark)
      }

      /** Three communities. Colours stay tied to rank; the lumps come from who talks to whom. */
      const GROUP_AT = [[0.50, 0.30], [0.24, 0.72], [0.76, 0.70]]
      const groupCenter = (g) => {
        const spot = GROUP_AT[g % GROUP_AT.length]
        return { x: W * spot[0], y: H * spot[1], r: Math.min(W, H) * 0.15 }
      }

      /* No pan, no zoom: the layout itself has to land inside the canvas. */
      function fitLayout() {
        if (!nodes.length) return
        let minx = 1e9, miny = 1e9, maxx = -1e9, maxy = -1e9
        for (const n of nodes) {
          minx = Math.min(minx, n.x - n.r); maxx = Math.max(maxx, n.x + n.r)
          miny = Math.min(miny, n.y - n.r); maxy = Math.max(maxy, n.y + n.r)
        }
        const pad = 12
        // 2026-11-28「线长 0.2 没生效」的真凶就在这里：原来上限是 1.7，也就是说图一旦变小，
        // 这里会把它等比放大回去填满画布 —— 任何「整体收紧」的改动都会被这次放大抵消，
        // 屏幕上自然一模一样。现在只允许缩小（≤1），不允许放大，边长才是真的边长。
        const s = Math.max(0.2, Math.min(1, (W - 2 * pad) / (maxx - minx || 1), (H - 2 * pad) / (maxy - miny || 1)))
        const cx = (minx + maxx) / 2, cy = (miny + maxy) / 2
        for (const n of nodes) { n.x = W / 2 + (n.x - cx) * s; n.y = H / 2 + (n.y - cy) * s }
        confine()
      }

      /* 重排 / 复位 re-scatter around the community centres instead of nudging physics: a bare
         alpha restart would let the links drag every ball into one tight starburst around the chief. */
      function scatter() {
        if (!nodes.length) return
        for (const n of nodes) {
          const spot = groupCenter(n.group)
          const ang = rnd() * Math.PI * 2
          const rad = spot.r * Math.sqrt(rnd()) * 0.85
          n.x = spot.x + Math.cos(ang) * rad
          n.y = spot.y + Math.sin(ang) * rad
          n.vx = 0; n.vy = 0; n.fx = null; n.fy = null
        }
        runSim()
      }

      function applyScale() {
        for (const n of nodes) n.r = n.r0 * sizeScale
        confine()
        if (sim) sim.alpha(0.4).restart()
      }

      /* The water bob moves a ball up to this much off its resting place, so the fence and the
         wall band both keep that much extra room — otherwise the bob alone pushes a ball over the rim. */
      const bobAmp = (n) => Math.min(9, 3.2 + n.r * 0.12)

      /* Invisible fence: no node may leave the canvas. View is fixed 1:1, so world == screen.
         Near the wall a weak inward push starts working first, so balls ease away from the
         rim instead of being caught by it; the hard clamp only backs that up. */
      const EDGE = 6
      function confine() {
        const band = Math.max(24, Math.min(96, Math.min(W, H) * 0.1))
        const push = 0.02
        for (const n of nodes) {
          const lo = n.r + EDGE + bobAmp(n)
          const hx = W - n.r - EDGE
          const hy = H - n.r - EDGE
          if (n.x < lo + band) n.vx += (lo + band - n.x) * push
          else if (n.x > hx - band) n.vx -= (n.x - (hx - band)) * push
          if (n.y < lo + band) n.vy += (lo + band - n.y) * push
          else if (n.y > hy - band) n.vy -= (n.y - (hy - band)) * push
          if (n.x < lo) { n.x = lo; if (n.vx < 0) n.vx = -n.vx * 0.35 }
          else if (n.x > hx) { n.x = hx; if (n.vx > 0) n.vx = -n.vx * 0.35 }
          if (n.y < lo) { n.y = lo; if (n.vy < 0) n.vy = -n.vy * 0.35 }
          else if (n.y > hy) { n.y = hy; if (n.vy > 0) n.vy = -n.vy * 0.35 }
        }
      }

      /* ---------- the real thing: the same Session rows the sidebar shows ---------- */
      let source = 'pending'
      let failText = ''
      let sessionRows = []

      /* The first pictograph in the title is the Session's own badge, e.g. "🐟 插件1". */
      /* The ball shows the title twice over: its own pictograph up top, its own words underneath.
         The words never repeat the emoji, so the two halves never say the same thing twice. */
      function stripGlyph(text) {
        return String(text == null ? '' : text)
          .replace(/\p{Extended_Pictographic}/gu, '')
          .replace(/[\uFE0F\u200D\u20E3]/g, '')
          .replace(/\s+/g, ' ')
          .trim()
      }

      /* Width-aware wrap: latin words stay whole when a space allows it, CJK breaks anywhere.
         Width always comes from measureText, never from character count. */
      function wrapLines(text, maxW, maxLines) {
        const tokens = String(text == null ? '' : text).match(/\s+|[^\s]+/g) || []
        const out = []
        let line = ''
        const hardSplit = (word) => {
          let cur = ''
          for (const ch of Array.from(word)) {
            if (cur && ctx.measureText(cur + ch).width > maxW) { out.push(cur); cur = ch } else cur += ch
            if (out.length === maxLines) return cur
          }
          return cur
        }
        for (const tk of tokens) {
          if (out.length === maxLines) break
          if (!line) {
            if (ctx.measureText(tk).width <= maxW) { line = tk; continue }
            line = hardSplit(tk)
            continue
          }
          if (ctx.measureText(line + tk).width <= maxW) { line += tk; continue }
          out.push(line.replace(/\s+$/, ''))
          line = /^\s+$/.test(tk) ? '' : (/^\s*[^\s]+$/.test(tk) && ctx.measureText(tk.trim()).width > maxW ? hardSplit(tk.trim()) : tk.trim())
        }
        if (out.length < maxLines) { if (line) out.push(line.replace(/\s+$/, '')); return out }
        let last = out[maxLines - 1] + (line ? ' ' + line.trim() : '')
        while (last && ctx.measureText(last + '…').width > maxW) last = last.slice(0, -1)
        out[maxLines - 1] = (last ? last.replace(/\s+$/, '') : '') + '…'
        return out
      }
      function glyphOf(text) {
        const chars = Array.from(String(text ?? ''))
        for (const ch of chars) {
          if (/\p{Extended_Pictographic}/u.test(ch)) return ch
        }
        return ''
      }

      function buildFromSessions(entries, chiefId) {
        if (sim) sim.stop()
        nodes = []; links = []; hover = null; hoverSet = new Set(); dragNode = null
        const list = entries.filter((row) => row && row.sessionId)
        const byId = new Map(list.map((row) => [row.sessionId, row]))
        const rootId = chiefId || (list.find((row) => row.level === 1) || {}).sessionId || ''

        // Community = the branch off the chief a Session sits under, so every lump is a real work stream.
        const branchOf = (row) => {
          let cur = row, guard = 0
          while (cur && cur.leader && cur.leader !== rootId && byId.has(cur.leader) && guard < 32) {
            cur = byId.get(cur.leader); guard += 1
          }
          return cur ? cur.sessionId : (row.sessionId || '')
        }
        const branchIds = [...new Set(list.map(branchOf))]
        const groupOf = (row) => {
          if (row.sessionId === rootId) return 0
          const at = branchIds.indexOf(branchOf(row))
          return at < 0 ? 0 : at % 3
        }

        // Depth is "how many layers hang under this ball", not "how far it sits
        // from the chief": a bare Session is 1, one with children 2, one with
        // grandchildren 3 and so on (2026-11-30, user definition). 70% of the
        // radius comes from that height and 30% from tokens spent; both are
        // clamped, and the radius is interpolated through a square root so the
        // painted disc stays proportional to the score.
        const DEPTH_MAX = 5
        const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v)
        const childrenOf = new Map()
        for (const row of list) {
          const up = typeof row.leader === "string" ? row.leader : ""
          if (up === "" || up === row.sessionId) continue
          const kids = childrenOf.get(up)
          if (kids === undefined) childrenOf.set(up, [row.sessionId])
          else kids.push(row.sessionId)
        }
        const heightCache = new Map()
        const heightOf = (id, seen) => {
          const cached = heightCache.get(id)
          if (cached !== undefined) return cached
          if (seen.has(id)) return 1
          seen.add(id)
          let best = 1
          for (const kid of childrenOf.get(id) || []) {
            const below = heightOf(kid, seen)
            if (below + 1 > best) best = below + 1
          }
          heightCache.set(id, best)
          return best
        }
        const scoreOf = (row) => {
          const depth = heightOf(row.sessionId, new Set())
          const tokens = Number.isFinite(row.tokens) ? row.tokens : 0
          const uD = clamp01((depth - 1) / (DEPTH_MAX - 1))
          const uT = clamp01((Math.log10(1 + tokens) - 5) / 4)
          return 0.7 * uD + 0.3 * uT
        }
        const R_MIN = 16
        const R_MAX = 56
        // 2026-11-28 用户先要「球的基础大小放大 50%」，随后两次改口：最终定「缩小到现在的 0.6」
        // （1.6 × 0.6 = 0.96）。倍率放在最后一步，这样下限、子代理 0.72 的折减、碰撞半径、
        // 标签留白全都一起缩，不会出现只有大球变小、小球顶住下限的畸形。
        const SIZE_SCALE = 0.96
        const floorOf = (preset) => (preset === 'chief' ? 26 : preset === 'maid' ? 22 : 16)
        const radiusOf = (row, style) => {
          const score = scoreOf(row)
          const r = Math.sqrt(R_MIN * R_MIN + (R_MAX * R_MAX - R_MIN * R_MIN) * score)
          const floor = Math.max(floorOf(String(row.preset || '')), R_MIN)
          // A subagent is a detail of its parent, not a peer: it is drawn smaller
          // and sits under the same conversation.
          // Unreachable since 2.1.5 — the host drops subagent rows before they get
          // here, so this factor is always 1. Kept until the next real client.js
          // change; delete the branch with it.
          const factor = row.origin === 'subagent' ? 0.72 : 1
          return Math.max(floor, r) * factor * SIZE_SCALE
        }

        list.forEach((row) => {
          // The palette keys off `rank`, the mps_* level: the main brain reads 0,
          // a tree root matching `leaderPattern` reads 1 (its children 2, and so
          // on), everything else `rootLevel` + depth. `level` on the same row is
          // the drawing scale and never reaches 0, so it cannot be the colour key.
          const rank = Number.isFinite(row.rank) ? row.rank : 99
          const style = LEVEL_STYLE[rank] || LEVEL_FALLBACK
          const group = groupOf(row)
          const spot = groupCenter(group)
          const ang = rnd() * Math.PI * 2
          const rad = spot.r * Math.sqrt(rnd()) * 0.8
          nodes.push({
            id: row.sessionId, layer: rank, group,
            name: stripGlyph(row.name || row.title || row.sessionId.slice(0, 8)),
            glyph: glyphOf(row.name || row.title),
            preset: String(row.preset || ''),
            ghost: false,
            // `leaderless` (or level 0) marks a Session the user opened by hand:
            // it sits outside the reporting tree, so it gets no edge and a
            // dashed ring instead of the rank edge.
            leaderless: row.leaderless === true || row.level === 0,
            // Unreachable since 2.1.5 (host filters subagent rows) — keep the field
            // so the renderer's contract stays whole; delete with the branch above.
            subagent: row.origin === 'subagent',
            tokens: Number.isFinite(row.tokens) ? row.tokens : 0,
            subs: Number.isFinite(row.subs?.total) ? row.subs.total : 0,
            color: style.color, fs: style.fs,
            r0: radiusOf(row, style),
            x: spot.x + Math.cos(ang) * rad, y: spot.y + Math.sin(ang) * rad,
            vx: 0, vy: 0, fx: null, fy: null,
          })
        })
        nodes.forEach((n) => { n.r = n.r0 * sizeScale })
        nodeById = new Map(nodes.map((n) => [n.id, n]))

        // One line per node, pointing at its leader — and only when that leader
        // is a Session this graph actually holds. No fallback to the root: the
        // fallback drew a reporting line for a Session the user opened by hand,
        // and a second chief must not be parented either.
        //
        // 2026-11-28 用户要求「线的长短是变量：子的深度和子的数量影响向上连出去的线的长度，
        // 以子的深度为主」。深度取子节点离 chief 的代数（level），数量取父节点挂在它下面的
        // 孩子数（subs.total，子智能体也算）。深度每深一层拉长 34px，孩子每多一个只加 5px
        // 且封顶 10 个——这样同层兄弟之间差别很小，而每一代明显比上一代长，层级一眼能读出来。
        // 2026-11-30 口径：基础长度 70，随深度线性加长，孩子数只做 10% 的修正。
        // 深度取「这个球下面有几层」（同样的定义，与球大小一致），孩子数取父节点挂的
        // 孩子数（子智能体也算），封顶 6 个——同层兄弟只差 35px 以内，每一代差 70px。
        const LINK_BASE = 70
        // 每个孩子再加基础长度的 10%（70 × 10% = 7px），封顶 6 个 = +42px。
        const LINK_CHILD_CAP = 6
        const LINK_CHILD_SHARE = 0.1
        // 2026-11-30（用户口径）：连线长度也按「这个球下面有几层」算——没有孩子 = 1 层、
        // 有孩子 = 2 层、有孙子 = 3 层，跟球大小同一个深度定义。再加「每个孩子 +10% 基础
        // 长度」，封顶 6 个。这样带人多的枢纽挂得远、叶子挂得近，同层不再是一排等辐条。
        const linkLength = (depth, kids) =>
          (LINK_BASE * Math.max(1, depth) + LINK_BASE * LINK_CHILD_SHARE * Math.min(LINK_CHILD_CAP, kids)) * linkScale
        for (const row of list) {
          if (row.sessionId === rootId) continue
          if (row.leaderless === true || row.level === 0) continue
          const up = row.leader || ''
          if (up === '' || up === row.sessionId || !nodeById.has(up)) continue
          const parent = byId.get(up)
          const kids = (childrenOf.get(row.sessionId) || []).length
          const depth = heightOf(row.sessionId, new Set())
          links.push({ source: row.sessionId, target: up, depth, kids, distance: linkLength(depth, kids) })
        }

        runSim()
      }

      function fail(text) {
        source = 'error'
        failText = text
        nodes = []; links = []; nodeById = new Map()
        if (sim) { sim.stop(); sim = undefined }
        const err = box.querySelector('.msv-err')
        if (err) { err.textContent = text; err.hidden = false }
        const cv = box.querySelector('.msv-canvas')
        if (cv) cv.hidden = true
        stat()
      }

      async function boot() {
        let res
        try {
          res = await fetch('/meru-graph/sessions', { cache: 'no-store' })
        } catch (error) {
          fail('关系图读取失败：取不到 /meru-graph/sessions（宿主侧路由没起来？）\n' + String((error && error.message) || error))
          return
        }
        let data
        try {
          data = await res.json()
        } catch (error) {
          fail('关系图读取失败：/meru-graph/sessions 返回的不是 JSON（HTTP ' + res.status + '）')
          return
        }
        if (!data || data.ok !== true) {
          const why = (data && (data.error || JSON.stringify(data))) || 'HTTP ' + res.status
          fail('关系图读取失败：' + why)
          return
        }
        if (!Array.isArray(data.entries) || !data.entries.length) {
          fail('关系图读取失败：会话列表是空的（0 条）')
          return
        }
        source = 'sessions'
        failText = ''
        const err = box.querySelector('.msv-err')
        if (err) err.hidden = true
        const cv = box.querySelector('.msv-canvas')
        if (cv) cv.hidden = false
        sessionRows = data.entries
        // 星图数据：chatPairs 缺失时优雅退化为无虚线；chatDays 缺失默认 7。
        const chat = starReadData(data)
        chatPairs = chat.pairs
        chatDays = chat.days
        star = buildStar(data.entries, data.chiefId, chatPairs)
        buildFromSessions(data.entries, data.chiefId)
        stat()
      }

      /* 边距变了：每条边按自己的 depth/kids 重算目标长度，再让模拟跑一小段收敛（alphaDecay .025，约 270 tick 后自己停）。 */
      function rebuildLinks() {
        for (const link of links) link.distance = linkLength(link.depth, link.kids)
        if (!sim) return
        const force = sim.force('link')
        if (force && typeof force.distance === 'function') force.distance((l) => (Number.isFinite(l.distance) ? l.distance : 96))
        sim.alpha(0.9).restart()
      }

      function runSim() {
        sim = d3.forceSimulation(nodes)
          // Per-link distance: deeper generations hang further out, siblings spread slightly.
          .force('link', d3.forceLink(links).id((d) => d.id).distance((l) => (Number.isFinite(l.distance) ? l.distance : 96)).strength(LINK_STRENGTH))
          .force('charge', chargeForce)
          .force('collide', d3.forceCollide().radius((d) => d.r + COLLIDE_PAD).strength(1).iterations(2))
          .force('wall', wallForce)
          .alphaDecay(0.025)
          .velocityDecay(0.45)
          .on('tick', ticked)

        sim.tick(600)
        fitLayout()
        confine()
        /* The layout is final the moment it fits: freezing here is what stops the slow inward
           sag after a release. Motion comes from the water bob, not from the simulation. */
        sim.stop()
        stat()
      }

      function ticked() {
        confine()
      }

      function lighten(hex, t) {
        const n = parseInt(hex.slice(1), 16)
        const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255
        const m = (v) => Math.round(v + (255 - v) * t)
        return `rgb(${m(r)},${m(g)},${m(b)})`
      }
      function shade(hex, t) {
        const n = parseInt(hex.slice(1), 16)
        const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255
        const m = (v) => Math.round(v * (1 - t))
        return `rgb(${m(r)},${m(g)},${m(b)})`
      }

      /* Floating on water: the layout stays put, the picture never freezes. Every ball rides a
         two-frequency bob of its own (phase from its id, amplitude from its size), and edges are
         drawn as slowly swaying curves between those bobbed positions. Nothing here touches the
         force simulation, so dragging and hovering stay exact. */
      let waveT = 0
      const phaseOf = (n) => {
        if (n.ph === undefined) {
          let h = 0
          const s = String(n.id)
          for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) >>> 0
          n.ph = (h % 6283) / 1000
        }
        return n.ph
      }
      const pos = (n) => {
        const ph = phaseOf(n)
        const a = bobAmp(n)
        return {
          x: n.x + Math.sin(waveT * 0.62 + ph) * a + Math.sin(waveT * 0.21 + ph * 2.7) * 0.7,
          y: n.y + Math.cos(waveT * 0.47 + ph * 1.7) * a * 0.7,
        }
      }

      function drawNode(n) {
        const dim = hover && hover !== n && !hoverSet.has(n)
        const alpha = (dim ? 0.18 : 1) * (n.ghost ? 0.5 : 1) * ballAlpha
        ctx.globalAlpha = alpha

        // Flat fill: no shading, the rank colour is the colour; the user's opacity rides on top.
        const p = pos(n)
        ctx.beginPath(); ctx.arc(p.x, p.y, n.r, 0, 7); ctx.fillStyle = n.color; ctx.fill()
        ctx.globalAlpha = Math.min(1, alpha + 0.25)
        if (n.leaderless) {
          // Outside the reporting tree: a pale dashed ring instead of the rank
          // edge, so the user can tell a hand-made Session from a delegated one.
          ctx.lineWidth = 1.3 / view.k; ctx.strokeStyle = look.ungoverned
          ctx.setLineDash([4 / view.k, 3 / view.k]); ctx.stroke(); ctx.setLineDash([])
        } else {
          ctx.lineWidth = 1.5 / view.k; ctx.strokeStyle = shade(n.color, 0.34); ctx.stroke()
        }

        // Everything below is inside the circle: the pictograph sits high, the words sit low.
        ctx.save()
        ctx.beginPath(); ctx.arc(p.x, p.y, n.r - 0.5, 0, 7); ctx.clip()

        const words = n.name && showLabels
        if (n.glyph) {
          ctx.globalAlpha = (dim ? 0.2 : 1) * (n.ghost ? 0.55 : 1)
          const gs = n.r * (words ? 0.56 : 0.9)
          ctx.font = `${Math.round(gs)}px "Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji",sans-serif`
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
          ctx.fillText(n.glyph, p.x, p.y - (words ? n.r * 0.3 : 0))
        }

        if (words) {
          const maxW = n.r * 1.4
          const family = '"Segoe UI","Microsoft YaHei",sans-serif'
          let size = Math.max(8, Math.min(n.fs, n.r * 0.32))
          let lines = []
          for (;;) {
            ctx.font = `${size}px ${family}`
            lines = wrapLines(n.name, maxW, 2)
            if (size <= 8 || !lines.some((l) => ctx.measureText(l).width > maxW)) break
            size -= 1
          }
          ctx.globalAlpha = dim ? 0.2 : 1
          ctx.fillStyle = '#000000'
          ctx.textAlign = 'center'; ctx.textBaseline = 'top'
          const top = p.y + n.r * 0.02
          lines.forEach((line, i) => ctx.fillText(line, p.x, top + i * size * 1.1))
        }

        ctx.restore()
        ctx.globalAlpha = 1
      }

      function draw() {
        ctx.setTransform(DPR, 0, 0, DPR, 0, 0)
        ctx.clearRect(0, 0, W, H)
        if (viewMode === 'star') { if (star) drawStar(); return }

        ctx.save()
        ctx.translate(view.x, view.y); ctx.scale(view.k, view.k)

        ctx.lineCap = "round"
        for (const l of links) {
          const a = typeof l.source === "object" ? l.source : nodeById.get(l.source)
          const b = typeof l.target === "object" ? l.target : nodeById.get(l.target)
          if (!a || !b) continue
          const on = hover && (a === hover || b === hover)
          const dimmed = hover && !on
          // Two passes give the edge a body: a wide soft tube, then a bright core.
          // The edge is a curve so it can ride the water with the balls it connects.
          const pa = pos(a), pb = pos(b)
          const dx = pb.x - pa.x, dy = pb.y - pa.y
          const len = Math.hypot(dx, dy) || 1
          const nx = -dy / len, ny = dx / len
          const sway = Math.sin(waveT * 0.5 + phaseOf(a) + phaseOf(b)) * Math.min(9, len * 0.085)
          const cx = (pa.x + pb.x) / 2 + nx * sway
          const cy = (pa.y + pb.y) / 2 + ny * sway
          const stroke = (width, color) => {
            ctx.beginPath(); ctx.moveTo(pa.x, pa.y); ctx.quadraticCurveTo(cx, cy, pb.x, pb.y)
            ctx.strokeStyle = color
            ctx.lineWidth = width / view.k
            ctx.stroke()
          }
          if (!dimmed) stroke(on ? 6.5 : 5, on ? look.linkOnSoft : look.linkSoft)
          stroke(on ? 2.4 : 1.7, on ? look.linkOn : (dimmed ? look.linkOff : look.link))
        }
        for (const n of [...nodes].sort((a, b) => a.r - b.r)) drawNode(n)
        ctx.restore()
      }

      /* ---------- 星图（radial tree）绘制：照 flow-notes-mcp 的 DagCanvas 视觉 ----------
         世界坐标就是 CSS px（根 108、其他 78，环半径/角度由 buildStar 算好），画的时候
         按画布整体 fit 缩放；看板内布局静态，不跑力导，也不做水中漂浮。 */
      function starScale() {
        if (!star || !star.nodes.length) return 1
        let minx = 1e9, miny = 1e9, maxx = -1e9, maxy = -1e9
        for (const n of star.nodes) {
          minx = Math.min(minx, n.x - n.r); maxx = Math.max(maxx, n.x + n.r)
          miny = Math.min(miny, n.y - n.r); maxy = Math.max(maxy, n.y + n.r)
        }
        const pad = 28
        const bw = Math.max(1, maxx - minx), bh = Math.max(1, maxy - miny)
        return Math.max(0.05, Math.min(1, (W - 2 * pad) / bw, (H - 2 * pad) / bh))
      }

      function drawStar() {
        const k = starScale()
        ctx.save()
        ctx.translate(W / 2, H / 2)
        ctx.scale(k, k)
        ctx.lineCap = 'round'
        const at = (ref) => (typeof ref === 'object' && ref ? ref : star.nodeById.get(ref))
        // 先画边：树实线 + 聊天虚线；hover 时高亮相邻边、其余 dim。
        for (const l of star.links) {
          const a = at(l.source), b = at(l.target)
          if (!a || !b) continue
          const on = !!hover && (a === hover || b === hover)
          const dimmed = !!hover && !on
          const dx = b.x - a.x, dy = b.y - a.y
          const len = Math.hypot(dx, dy) || 1
          const nx = -dy / len, ny = dx / len
          const bow = Math.min(18, len * 0.06)
          const cx = (a.x + b.x) / 2 + nx * bow
          const cy = (a.y + b.y) / 2 + ny * bow
          const line = (width, color, alpha) => {
            ctx.globalAlpha = alpha
            ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.quadraticCurveTo(cx, cy, b.x, b.y)
            ctx.strokeStyle = color
            ctx.lineWidth = width / k
            ctx.stroke()
          }
          if (l.kind === 'chat') {
            ctx.setLineDash([5 / k, 5 / k])
            if (on) line(6, 'rgba(99,102,241,.16)', 1)
            line(on ? l.onWidth : l.width, on ? l.onStroke : l.stroke, dimmed ? 0.12 : (on ? 1 : l.opacity))
            ctx.setLineDash([])
          } else {
            if (!dimmed) line(on ? 6.5 : 5, on ? 'rgba(37,99,235,.16)' : 'rgba(148,163,184,.14)', 1)
            line(on ? l.onWidth : l.width, on ? l.onStroke : l.stroke, dimmed ? 0.15 : (on ? 1 : l.opacity))
          }
        }
        ctx.globalAlpha = 1
        for (const n of [...star.nodes].sort((a, b) => a.r - b.r)) drawStarNode(n, k)
        ctx.restore()
        ctx.globalAlpha = 1
        ctx.setLineDash([])
      }

      function drawStarNode(n, k) {
        const dim = !!hover && hover !== n && !hoverSet.has(n)
        const on = hover === n
        const r = n.isRoot ? n.r : n.r * (on ? 1.05 : 1)
        ctx.save()
        ctx.globalAlpha = dim ? 0.3 : 1
        if (n.isRoot) {
          // 根 orb：108px，蓝→靛渐变、4px 白边、蓝色投影，白字 12px bold。
          const g = ctx.createLinearGradient(n.x - r, n.y - r, n.x + r, n.y + r)
          g.addColorStop(0, '#2563eb'); g.addColorStop(1, '#4f46e5')
          ctx.shadowColor = 'rgba(59,130,246,.25)'
          ctx.shadowBlur = 16 / k; ctx.shadowOffsetY = 5 / k
          ctx.beginPath(); ctx.arc(n.x, n.y, r - 4, 0, Math.PI * 2); ctx.fillStyle = g; ctx.fill()
          ctx.shadowColor = 'transparent'; ctx.shadowBlur = 0; ctx.shadowOffsetY = 0
          ctx.lineWidth = 4 / k; ctx.strokeStyle = '#ffffff'; ctx.stroke()
        } else {
          if (on) {
            // hover：border-blue-500 ring-4 ring-blue-500/20 shadow-md scale-105
            ctx.beginPath(); ctx.arc(n.x, n.y, r + 4, 0, Math.PI * 2)
            ctx.fillStyle = 'rgba(59,130,246,.20)'; ctx.fill()
            ctx.shadowColor = 'rgba(15,23,42,.18)'; ctx.shadowBlur = 6 / k; ctx.shadowOffsetY = 2 / k
          } else {
            ctx.shadowColor = 'rgba(15,23,42,.10)'; ctx.shadowBlur = 3 / k; ctx.shadowOffsetY = 1 / k
          }
          ctx.beginPath(); ctx.arc(n.x, n.y, r, 0, Math.PI * 2)
          ctx.fillStyle = n.bg; ctx.fill()
          ctx.shadowColor = 'transparent'; ctx.shadowBlur = 0; ctx.shadowOffsetY = 0
          ctx.lineWidth = 2 / k
          ctx.strokeStyle = on ? '#3b82f6' : n.border
          ctx.stroke()
          if (n.leaderless) {
            ctx.beginPath(); ctx.arc(n.x, n.y, r + 5, 0, Math.PI * 2)
            ctx.lineWidth = 1.2 / k; ctx.strokeStyle = look.ungoverned
            ctx.setLineDash([4 / k, 3 / k]); ctx.stroke(); ctx.setLineDash([])
          }
        }
        if (showLabels) {
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
          if (n.isRoot) {
            const maxW = r * 1.45
            let size = 12, lines = []
            for (;;) {
              ctx.font = `700 ${size}px "Segoe UI","Microsoft YaHei",sans-serif`
              lines = wrapLines(n.name, maxW, 3)
              if (size <= 8 || !lines.some((l) => ctx.measureText(l).width > maxW)) break
              size -= 1
            }
            const lineH = size * 1.2
            const top = n.y - (lines.length * lineH) / 2 - 5
            ctx.fillStyle = '#ffffff'
            lines.forEach((line, i) => ctx.fillText(line, n.x, top + i * lineH + lineH / 2))
            ctx.font = '500 9px "Segoe UI","Microsoft YaHei",sans-serif'
            ctx.fillStyle = 'rgba(219,234,254,.9)'
            ctx.fillText(`${Math.max(0, star.nodes.length - 1)} 个会话`, n.x, top + lines.length * lineH + 7)
          } else {
            const maxW = r * 1.5
            let size = 11, lines = []
            for (;;) {
              ctx.font = `600 ${size}px "Segoe UI","Microsoft YaHei",sans-serif`
              lines = wrapLines(n.name, maxW, 3)
              if (size <= 8 || !lines.some((l) => ctx.measureText(l).width > maxW)) break
              size -= 1
            }
            const lineH = size * 1.12
            const top = n.y - (lines.length * lineH) / 2
            ctx.fillStyle = n.textColor
            lines.forEach((line, i) => ctx.fillText(line, n.x, top + i * lineH + lineH / 2))
          }
        }
        // 左下 24px 头像水印：用会话 emoji glyph 代替。
        if (!n.isRoot && n.glyph) {
          const ar = 12
          const ax = n.x - r + 8, ay = n.y + r - 8
          ctx.beginPath(); ctx.arc(ax, ay, ar, 0, Math.PI * 2)
          ctx.fillStyle = '#ffffff'; ctx.fill()
          ctx.lineWidth = 1 / k; ctx.strokeStyle = 'rgba(148,163,184,.45)'; ctx.stroke()
          ctx.font = `${Math.round(ar * 1.1)}px "Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji",sans-serif`
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
          ctx.fillStyle = '#0f172a'
          ctx.fillText(n.glyph, ax, ay + 1)
        }
        ctx.restore()
      }

      function pickStar(px, py) {
        if (!star) return null
        const k = starScale()
        const wx = (px - W / 2) / k, wy = (py - H / 2) / k
        for (let i = star.nodes.length - 1; i >= 0; i -= 1) {
          const n = star.nodes[i]
          const hit = n.r + 4 / k
          if ((wx - n.x) ** 2 + (wy - n.y) ** 2 <= hit * hit) return n
        }
        return null
      }

      window.__msv = {
        stats: () => {
          let minx = 1e9, miny = 1e9, maxx = -1e9, maxy = -1e9
          for (const n of nodes) {
            minx = Math.min(minx, n.x - n.r); maxx = Math.max(maxx, n.x + n.r)
            miny = Math.min(miny, n.y - n.r); maxy = Math.max(maxy, n.y + n.r)
          }
          return { W, H, k: view.k, x: view.x, y: view.y, alpha: sim ? sim.alpha() : -1, minx, maxx, miny, maxy, n: nodes.length }
        },
        fit: () => fitLayout(),
        balls: () => nodes.map((n) => { const q = pos(n); return { id: n.id, group: n.group, x: q.x * view.k + view.x, y: q.y * view.k + view.y, r: n.r * view.k } }),
        pickAt: (x, y) => { const n = pick(x, y); return n ? n.id : null },
        loop: () => ({ liveLoops, drawnFrames, disposed, rafId }),
        open: (id) => bridge.open(id),
        wall: () => ({ near: nearWall(), alpha: sim ? sim.alpha() : -1, band: W ? wallBand() : -1 }),
        canOpen: () => bridge.canOpen === true,
      }

      /* One loop per mounted view: it exits on teardown and idles while the tab is hidden or
         the canvas is detached. Without the rAF handle and the disposed flag, every open/close
         left a permanent loop behind and kept the GPU busy at ~95% of a core. */
      let disposed = false
      let rafId = 0
      liveLoops += 1
      function stop() {
        if (disposed) return
        disposed = true
        liveLoops -= 1
        if (rafId) { cancelAnimationFrame(rafId); rafId = 0 }
        if (sim) sim.stop()
        if (themeWatch) themeWatch.disconnect()
      }
      const visible = () => !document.hidden && cv.isConnected && cv.clientWidth > 0 && cv.clientHeight > 0
      /* Wall pressure is a force among the others, not an afterthought: it is declared in the same
         chain as link/charge/collide, so it shapes the very first layout and every later restart.
         It only bites inside a band along the rim, where it pushes inward in proportion to how far
         the ball has come into the band. */
      /* Repulsion is pairwise, and it is not uniform: balls of the same net push each other with the
         full magnitude, balls of different nets with CROSS_GROUP of it. Same-net pairs are also held
         together by link springs, so a gentler cross-net push lets the three nets sit closer to each
         other without falling into one blob. */
      const CROSS_GROUP = 0.65
      function chargeForce(alpha) {
        const base = (CHARGE_BASE + CHARGE_PER_NODE * nodes.length) * alpha
        for (let i = 0; i < nodes.length; i += 1) {
          const a = nodes[i]
          for (let j = i + 1; j < nodes.length; j += 1) {
            const b = nodes[j]
            let dx = b.x - a.x
            let dy = b.y - a.y
            let d2 = dx * dx + dy * dy
            if (d2 > 1100 * 1100) continue
            if (d2 < 1e-4) { dx = 1e-2; dy = 0; d2 = 1e-4 }
            const ratio = a.group === b.group ? 1 : CROSS_GROUP
            const f = (base * ratio) / d2
            a.vx -= dx * f
            a.vy -= dy * f
            b.vx += dx * f
            b.vy += dy * f
          }
        }
      }
      function wallBand() { return Math.max(24, Math.min(96, Math.min(W, H) * 0.1)) }
      function wallForce(alpha) {
        const band = wallBand()
        const k = 0.55 * alpha
        for (const n of nodes) {
          const lo = n.r + EDGE + bobAmp(n)
          const hiX = W - n.r - EDGE
          const hiY = H - n.r - EDGE
          if (n.x < lo + band) n.vx += (Math.min(lo + band, hiX) - n.x) * k
          else if (n.x > hiX - band) n.vx -= (n.x - Math.max(hiX - band, lo)) * k
          if (n.y < lo + band) n.vy += (Math.min(lo + band, hiY) - n.y) * k
          else if (n.y > hiY - band) n.vy -= (n.y - Math.max(hiY - band, lo)) * k
        }
      }
      function nearWall() {
        if (!W || !H) return false
        const band = wallBand()
        for (const n of nodes) {
          const lo = n.r + EDGE + bobAmp(n) + band
          if (n.x < lo || n.x > W - lo || n.y < lo || n.y > H - lo) return true
        }
        return false
      }

      function frame() {
        if (disposed) { rafId = 0; return }
        if (!cv.isConnected) { stop(); return }
        rafId = requestAnimationFrame(frame)
        if (!visible()) return
        waveT = performance.now() / 1000
        drawnFrames += 1
        /* The layout stays frozen, so the wall force would never get a step of its own. One step is
           handed to it only while some ball sits inside the band — a handful of additions, and the
           pressure keeps working with no interaction from the user. */
        if (sim && !dragNode && nearWall()) { sim.alpha(Math.max(sim.alpha(), 0.12)); sim.tick() }
        draw()
      }

      function toWorld(px, py) { return { x: (px - view.x) / view.k, y: (py - view.y) / view.k } }
      function pick(px, py) {
        const p = toWorld(px, py)
        for (let i = nodes.length - 1; i >= 0; i -= 1) {
          const n = nodes[i]
          const q = pos(n)
        if ((p.x - q.x) ** 2 + (p.y - q.y) ** 2 <= (n.r + 4 / view.k) ** 2) return n
        }
        return null
      }
      const local = (event) => {
        const rect = cv.getBoundingClientRect()
        return { x: event.clientX - rect.left, y: event.clientY - rect.top }
      }

      /* A click opens the Session the ball stands for; a drag only moves the ball.
         `pressed` remembers where the pointer went down so the two can be told apart. */
      let pressed = null
      cv.addEventListener('pointerdown', (event) => {
        const p = local(event)
        const n = viewMode === 'star' ? pickStar(p.x, p.y) : pick(p.x, p.y)
        if (n) {
          pressed = { node: n, x: p.x, y: p.y, star: viewMode === 'star' }
          if (viewMode === 'star') return
          dragNode = n
          sim.alphaTarget(0.3).restart()
          n.fx = n.x; n.fy = n.y
          cv.setPointerCapture(event.pointerId)
          cv.classList.add('is-dragging')
        }
      })

      cv.addEventListener('pointermove', (event) => {
        const p = local(event)
        if (dragNode) {
          const w = toWorld(p.x, p.y)
          dragNode.fx = w.x; dragNode.fy = w.y
          return
        }
        const n = viewMode === 'star' ? pickStar(p.x, p.y) : pick(p.x, p.y)
        if (n !== hover) {
          hover = n; hoverSet = new Set()
          if (n) {
            hoverSet.add(n)
            const useStar = viewMode === 'star' && star
            const edgeList = useStar ? star.links : links
            const map = useStar ? star.nodeById : nodeById
            edgeList.forEach((l) => {
              const a = typeof l.source === 'object' ? l.source : map.get(l.source)
              const b = typeof l.target === 'object' ? l.target : map.get(l.target)
              if (a === n) hoverSet.add(b)
              if (b === n) hoverSet.add(a)
            })
          }
        }
      })

      const release = (event) => {
        if (dragNode) {
          const p = event && event.clientX !== undefined ? local(event) : null
          const tapped = pressed && p && Math.hypot(p.x - pressed.x, p.y - pressed.y) < 5
          const target = dragNode
          dragNode.fx = null; dragNode.fy = null
          dragNode = null
          sim.alphaTarget(0)
          if (tapped && target && target.id) bridge.open(target.id)
        } else if (pressed && pressed.star && pressed.node) {
          const p = event && event.clientX !== undefined ? local(event) : null
          const tapped = p && Math.hypot(p.x - pressed.x, p.y - pressed.y) < 5
          if (tapped && pressed.node.id) bridge.open(pressed.node.id)
        }
        pressed = null
        cv.classList.remove('is-dragging')
      }
      cv.addEventListener('pointerup', release)
      cv.addEventListener('pointercancel', release)
      cv.addEventListener('pointerleave', () => { hover = null; hoverSet = new Set() })

      cv.addEventListener('dblclick', (event) => {
        if (viewMode === 'star') return
        const p = local(event)
        const n = pick(p.x, p.y)
        if (n) {
          n.fx = null; n.fy = null
          sim.alphaTarget(0.25).restart()
          setTimeout(() => sim.alphaTarget(0), 400)
        }
      })

      cv.addEventListener('msv-resize', resize)
      cv.addEventListener('msv-relax', () => {
        if (viewMode === 'star') return
        nodes.forEach((n) => { n.fx = null; n.fy = null })
        sim.alpha(1).restart()
      })

      const relax = box.querySelector('[data-relax]')
      const labels = box.querySelector('[data-labels]')
      const reset = box.querySelector('[data-reset]')
      const viewButtons = [...box.querySelectorAll('[data-view]')]
      const paintView = () => {
        for (const el of viewButtons) el.classList.toggle('on', el.getAttribute('data-view') === viewMode)
      }
      paintView()
      for (const el of viewButtons) el.addEventListener('click', () => {
        const next = el.getAttribute('data-view') === 'star' ? 'star' : 'force'
        if (next === viewMode) return
        viewMode = next
        hover = null; hoverSet = new Set(); dragNode = null; pressed = null
        cv.classList.remove('is-dragging')
        paintView(); stat(); saveSettings()
      })
      if (relax) relax.addEventListener('click', () => { if (viewMode !== 'star') scatter() })
      if (labels) labels.addEventListener('click', () => { showLabels = !showLabels; labels.classList.toggle('on', showLabels); saveSettings() })
      const up = box.querySelector('[data-up]')
      const down = box.querySelector('[data-down]')
      const bump = (factor) => {
        if (viewMode === 'star') return
        sizeScale = Math.min(2.4, Math.max(0.4, sizeScale * factor))
        applyScale(); stat(); saveSettings()
        if (sizeInput) { sizeInput.value = String(Math.round(bridge.size * 100)); if (sizeOut) sizeOut.textContent = `${Math.round(sizeScale * 100)}%` }
      }
      if (up) up.addEventListener('click', () => bump(1.05))
      if (down) down.addEventListener('click', () => bump(1 / 1.05))
      if (reset) reset.addEventListener('click', () => { if (viewMode !== 'star') scatter() })

      /* ---------- settings: ball opacity and ball size, remembered across reloads ---------- */
      const settings = box.querySelector('.msv-set')
      const setBtn = box.querySelector('[data-set]')
      const alphaInput = box.querySelector('[data-alpha]')
      const alphaOut = box.querySelector('[data-alpha-out]')
      const sizeInput = box.querySelector('[data-size]')
      const sizeOut = box.querySelector('[data-size-out]')
      const setReset = box.querySelector('[data-set-reset]')
      const paintSettings = () => {
        if (alphaInput) alphaInput.value = String(Math.round(bridge.alpha * 100))
        if (alphaOut) alphaOut.textContent = `${Math.round(ballAlpha * 100)}%`
        if (sizeInput) sizeInput.value = String(Math.round(sizeScale * 100))
        if (sizeOut) sizeOut.textContent = `${Math.round(sizeScale * 100)}%`
      }
      if (setBtn && settings) setBtn.addEventListener('click', () => {
        settings.hidden = !settings.hidden
        setBtn.classList.toggle('on', !settings.hidden)
      })
      if (alphaInput) alphaInput.addEventListener('input', () => {
        ballAlpha = Math.min(1, Math.max(0.2, Number(alphaInput.value) / 100))
        if (alphaOut) alphaOut.textContent = `${Math.round(ballAlpha * 100)}%`
        saveSettings()
      })
      if (sizeInput) sizeInput.addEventListener('input', () => {
        sizeScale = Math.min(2.4, Math.max(0.4, Number(sizeInput.value) / 100))
        applyScale(); stat(); saveSettings()
        if (sizeOut) sizeOut.textContent = `${Math.round(sizeScale * 100)}%`
      })
      if (setReset) setReset.addEventListener('click', () => {
        ballAlpha = 0.7; sizeScale = 1; applyScale(); stat(); paintSettings(); saveSettings()
      })
      paintSettings()

      function stat() {
        const note = box.querySelector('.msv-note')
        if (!note) return
        if (source === 'error') { note.textContent = '读取失败'; return }
        if (viewMode === 'star' && star) {
          note.textContent = `星图 · 会话 ${star.nodes.length} 个 · 实线 ${star.treeLinks.length} 条 · 虚线 ${star.chatLinks.length} 条（近 ${chatDays} 天）`
          return
        }
        const who = `会话 · ${nodes.length} 个`
        note.textContent = `${who} · ${links.length} 边 · 球 ${Math.round(sizeScale * 100)}% · 边距 ${Math.round(linkScale * 100)}% · 透明度 ${Math.round(ballAlpha * 100)}%`
      }

      let themeWatch = null
      if (typeof MutationObserver === 'function') {
        themeWatch = new MutationObserver(() => readLook())
        themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] })
      }

      resize()
      void boot()
      rafId = requestAnimationFrame(frame)
      return () => stop()
    }

    /* ===== 星图（radial tree）纯函数：照 flow-notes-mcp 的 layoutRadialTree / DagCanvas =====
       只服务「关系图」页面内的视图切换（力导 / 星图）。这里不碰 DOM，挂到 module.exports.star
       上供 test/graph-star.test.mjs 直接加载 client.js 测试发布出去的那份代码。 */
    const STAR_ROOT_SIZE = 108
    const STAR_ORB_SIZE = 78
    const STAR_FIRST_RING = 210
    const STAR_RING_STEP = 172
    const STAR_MIN_ARC = 124
    const STAR_STATUS_META = Object.freeze({
      todo: { border: '#cbd5e1', bg: '#ffffff', text: '#1e293b' },
      doing: { border: '#60a5fa', bg: '#eff6ff', text: '#172554' },
      done: { border: '#34d399', bg: '#ecfdf5', text: '#022c22' },
      blocked: { border: '#fbbf24', bg: '#fffbeb', text: '#451a03' },
      abandoned: { border: '#fda4af', bg: 'rgba(255,241,242,.8)', text: '#881337' },
    })
    const STAR_EDGE_STYLE = Object.freeze({
      tree: Object.freeze({ stroke: '#94a3b8', width: 1.6, rootWidth: 1.75, opacity: 0.8, rootOpacity: 0.75, onStroke: '#2563eb', onWidth: 2.4, dim: 0.15 }),
      chat: Object.freeze({ stroke: '#a5b4fc', width: 1.3, opacity: 0.7, onStroke: '#6366f1', onWidth: 2, dim: 0.12, dash: Object.freeze([5, 5]) }),
    })

    function starPlainName(text) {
      return String(text == null ? '' : text)
        .replace(/\p{Extended_Pictographic}/gu, '')
        .replace(/[\uFE0F\u200D\u20E3]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
    }
    function starGlyphOf(text) {
      for (const ch of Array.from(String(text ?? ''))) {
        if (/\p{Extended_Pictographic}/u.test(ch)) return ch
      }
      return ''
    }
    function starLighten(hex, t) {
      const n = parseInt(String(hex).slice(1), 16)
      if (!Number.isFinite(n)) return '#f1f5f9'
      const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255
      const m = (v) => Math.round(v + (255 - v) * t)
      return `rgb(${m(r)},${m(g)},${m(b)})`
    }

    /* 读取 /meru-graph/sessions 里的聊天边字段；缺字段/坏值一律退化，不抛错。 */
    function starReadData(payload) {
      const d = payload && typeof payload === 'object' ? payload : {}
      const list = Array.isArray(d.chatPairs) ? d.chatPairs : []
      const pairs = []
      const seen = new Set()
      for (const p of list) {
        if (!p || typeof p.a !== 'string' || typeof p.b !== 'string' || !p.a || !p.b || p.a === p.b) continue
        const key = p.a < p.b ? p.a + '\u0000' + p.b : p.b + '\u0000' + p.a
        if (seen.has(key)) continue
        seen.add(key)
        pairs.push({
          a: p.a, b: p.b,
          count: Number.isFinite(p.count) ? p.count : 0,
          lastAt: Number.isFinite(p.lastAt) ? p.lastAt : 0,
        })
      }
      const days = Number.isFinite(d.chatDays) && d.chatDays > 0 ? d.chatDays : 7
      return { pairs, days }
    }

    /* 径向树布局：根在 (0,0)；环半径 ring[d] = max(baseR, count*124/(2π))；角度从 -π/2 到
       3π/2 按叶子权重递归均分。实线只来自 leader 主树（leaderless/孤儿/成环的挂到根），
       虚线只来自 chatPairs 且两端都在图里。 */
    function buildStar(entries, chiefId, chatPairs) {
      const list = (Array.isArray(entries) ? entries : []).filter((row) => row && typeof row.sessionId === 'string' && row.sessionId)
      if (!list.length) return { rootId: '', nodes: [], links: [], treeLinks: [], chatLinks: [], nodeById: new Map() }
      const byId = new Map(list.map((row) => [row.sessionId, row]))
      const rootId = (typeof chiefId === 'string' && chiefId && byId.has(chiefId)) ? chiefId
        : (list.find((row) => row.rank === 0) || list.find((row) => row.level === 0) || list[0]).sessionId
      const isLeaderless = (row) => row.leaderless === true || row.level === 0

      // leader → parent；与 layoutRadialTree 的 first-valid-parent 一样先做环检测。
      const parentOf = new Map()
      const wouldCycle = (childId, candidateId) => {
        let cur = candidateId
        const seen = new Set([childId])
        let guard = 0
        while (cur && guard < 64) {
          if (seen.has(cur)) return true
          seen.add(cur)
          if (cur === rootId) return false
          cur = parentOf.get(cur)
          guard += 1
        }
        return false
      }
      for (const row of list) {
        if (row.sessionId === rootId) continue
        const up = typeof row.leader === 'string' ? row.leader : ''
        if (isLeaderless(row) || up === '' || up === row.sessionId || !byId.has(up)) continue
        if (wouldCycle(row.sessionId, up)) continue
        parentOf.set(row.sessionId, up)
      }
      const childrenOf = new Map(list.map((row) => [row.sessionId, []]))
      for (const row of list) {
        if (row.sessionId === rootId) continue
        const p = parentOf.get(row.sessionId) || rootId
        childrenOf.get(p).push(row.sessionId)
      }

      // 层深、每层数量、叶子权重
      const depthMap = new Map([[rootId, 0]])
      const depthCounts = new Map()
      const leafWeight = new Map()
      const traverse = (id, depth) => {
        depthMap.set(id, depth)
        if (depth > 0) depthCounts.set(depth, (depthCounts.get(depth) || 0) + 1)
        const kids = childrenOf.get(id) || []
        if (!kids.length) { leafWeight.set(id, 1); return 1 }
        let w = 0
        for (const k of kids) w += traverse(k, depth + 1)
        const finalWeight = Math.max(1, w)
        leafWeight.set(id, finalWeight)
        return finalWeight
      }
      traverse(rootId, 0)

      // 环半径
      const maxDepth = Math.max(0, ...depthCounts.keys())
      const ring = [0]
      for (let d = 1; d <= maxDepth; d += 1) {
        const prev = ring[d - 1] || 0
        const baseR = d === 1 ? STAR_FIRST_RING : prev + STAR_RING_STEP
        const count = depthCounts.get(d) || 1
        const minCircR = (count * STAR_MIN_ARC) / (2 * Math.PI)
        ring[d] = Math.max(baseR, minCircR)
      }

      // 角度与坐标
      const posById = new Map([[rootId, { x: 0, y: 0 }]])
      const assign = (id, start, end) => {
        const kids = childrenOf.get(id) || []
        if (!kids.length) return
        const totalW = kids.reduce((sum, k) => sum + (leafWeight.get(k) || 1), 0)
        let cursor = start
        for (const k of kids) {
          const w = leafWeight.get(k) || 1
          const span = ((end - start) * w) / totalW
          const mid = cursor + span / 2
          const r = ring[depthMap.get(k) || 1] || STAR_FIRST_RING
          posById.set(k, { x: Math.cos(mid) * r, y: Math.sin(mid) * r })
          assign(k, cursor, cursor + span)
          cursor += span
        }
      }
      assign(rootId, -Math.PI / 2, (3 * Math.PI) / 2)

      const nodes = list.map((row) => {
        const id = row.sessionId
        const rank = Number.isFinite(row.rank) ? row.rank : 99
        const style = LEVEL_STYLE[rank] || LEVEL_FALLBACK
        const meta = STAR_STATUS_META[row.status] || null
        const isRoot = id === rootId
        const p = posById.get(id) || { x: 0, y: 0 }
        const border = isRoot ? '#2563eb' : (meta ? meta.border : style.color)
        const bg = isRoot ? '#2563eb' : (meta ? meta.bg : starLighten(style.color, 0.88))
        return {
          id, rank, depth: depthMap.get(id) || 0,
          name: starPlainName(row.name || row.title || id.slice(0, 8)),
          glyph: starGlyphOf(row.name || row.title),
          leaderless: !isRoot && isLeaderless(row),
          isRoot, status: meta ? row.status : '',
          border, bg,
          textColor: isRoot ? '#ffffff' : (meta ? meta.text : '#0f172a'),
          r: (isRoot ? STAR_ROOT_SIZE : STAR_ORB_SIZE) / 2,
          x: p.x, y: p.y,
          color: style.color, layer: rank,
          tokens: Number.isFinite(row.tokens) ? row.tokens : 0,
          subs: Number.isFinite(row.subs?.total) ? row.subs.total : 0,
          preset: String(row.preset || ''),
        }
      })
      const nodeById = new Map(nodes.map((n) => [n.id, n]))

      // 实线：leader 主树边（根 → 第一层为虚拟根边，1.75 / 0.75）
      const treeLinks = []
      for (const n of nodes) {
        if (n.id === rootId) continue
        const from = parentOf.get(n.id) || rootId
        treeLinks.push({
          kind: 'tree',
          source: from, target: n.id,
          stroke: STAR_EDGE_STYLE.tree.stroke,
          width: from === rootId ? STAR_EDGE_STYLE.tree.rootWidth : STAR_EDGE_STYLE.tree.width,
          opacity: from === rootId ? STAR_EDGE_STYLE.tree.rootOpacity : STAR_EDGE_STYLE.tree.opacity,
          onStroke: STAR_EDGE_STYLE.tree.onStroke,
          onWidth: STAR_EDGE_STYLE.tree.onWidth,
        })
      }
      // 虚线：chatPairs（近 7 天聊过的对子），只保留两端都在图中的
      const chatLinks = []
      const rawPairs = Array.isArray(chatPairs) ? chatPairs : []
      const pairSeen = new Set()
      for (const pair of rawPairs) {
        if (!pair) continue
        const a = typeof pair.a === 'string' ? pair.a : ''
        const b = typeof pair.b === 'string' ? pair.b : ''
        if (!a || !b || a === b || !nodeById.has(a) || !nodeById.has(b)) continue
        const key = a < b ? a + '\u0000' + b : b + '\u0000' + a
        if (pairSeen.has(key)) continue
        pairSeen.add(key)
        chatLinks.push({
          kind: 'chat',
          source: a, target: b,
          count: Number.isFinite(pair.count) ? pair.count : 0,
          lastAt: Number.isFinite(pair.lastAt) ? pair.lastAt : 0,
          stroke: STAR_EDGE_STYLE.chat.stroke,
          width: STAR_EDGE_STYLE.chat.width,
          opacity: STAR_EDGE_STYLE.chat.opacity,
          dash: [5, 5],
          onStroke: STAR_EDGE_STYLE.chat.onStroke,
          onWidth: STAR_EDGE_STYLE.chat.onWidth,
        })
      }
      return { rootId, nodes, links: treeLinks.concat(chatLinks), treeLinks, chatLinks, nodeById }
    }

    module.exports.star = Object.freeze({
      buildStar, starReadData,
      STAR_ROOT_SIZE, STAR_ORB_SIZE, STAR_FIRST_RING, STAR_RING_STEP, STAR_MIN_ARC,
      STAR_STATUS_META, STAR_EDGE_STYLE,
    })


    /* ===== dsh-meru-usage client half — inlined verbatim from the standalone plugin =====
       One package can only have one dsh.client entry, so the three upstream chunks
       (shell + heatmap + session-usage) are compiled into this factory. The shell calls
       require.async('./client.<name>.js'); __usageRequire serves those from the map below. */

    /* 成就弹窗（0.9.0）：由 __achievementShell 在 apply 时挂上；没开、没到门槛或宿主的
       配置还没回来时都是 null，`refreshToday` 里那一次比较因此是空转,不产生任何请求。 */
    let achievementNotify = null
    /* 门槛（token）：成就组件从宿主 config 拿到后写这里，采样节奏读它。没拿到时按一亿算。 */
    let achievementThreshold = 100000000

    function __usageShell(require) {
    const module = { exports: {} }
    const React = require('react')
    const h = React.createElement
    /* 这个壳里的老代码用的是 `e(...)`，而 `e` 只在外层的 apply() 里声明过 —— 那是另
       一个作用域，这里拿不到。3.32.0 把换预设胶囊搬进来时带着 `e`，渲染便直接抛
       ReferenceError，宿主把这一格记成 active:false：座位上有条目，页面上没有东西。
       同一个函数，给本作用域一个名字。 */
    const e = React.createElement

    /* ---------- 数字口径：只统计 token ---------- */

    const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
    const BUCKETS = ['input', 'output', 'cacheRead', 'cacheWrite']

    const formatTokens = (value) => num(value).toLocaleString('zh-CN')

    const normalizeUsage = (raw, sessionId) => {
      const source = raw && typeof raw === 'object' ? raw : {}
      const usage = {
        sessionId: typeof source.sessionId === 'string' && source.sessionId ? source.sessionId : (sessionId || ''),
        calls: num(source.calls),
        input: num(source.input),
        output: num(source.output),
        cacheRead: num(source.cacheRead),
        cacheWrite: num(source.cacheWrite),
        total: num(source.total),
        recorded: num(source.recorded),
        historical: num(source.historical),
        scanned: num(source.scanned),
        approx: source.approx === true,
      }
      if (!usage.total) usage.total = BUCKETS.reduce((sum, key) => sum + usage[key], 0)
      return usage
    }

    const normalizeCalendar = (raw, month) => {
      const source = raw && typeof raw === 'object' ? raw : {}
      const days = Array.isArray(source.days) ? source.days : []
      const calendar = {
        month: typeof source.month === 'string' && source.month ? source.month : month,
        total: num(source.total),
        days: days.map((day) => ({
          date: typeof day?.date === 'string' ? day.date : '',
          total: num(day?.total),
          calls: num(day?.calls),
          sessions: typeof day?.sessions === 'number' ? num(day.sessions) : 0,
        })).filter((day) => day.date),
        sessions: [],
        sessionsCount: 0,
      }
      if (!calendar.days.length && typeof source.date === 'string' && source.date) {
        calendar.days.push({ date: source.date, total: num(source.total), calls: num(source.calls), sessions: 0 })
      }
      const sessions = Array.isArray(source.sessions) ? source.sessions : []
      calendar.sessions = sessions.map((session) => ({
        sessionId: typeof session?.sessionId === 'string' ? session.sessionId : '',
        title: typeof session?.title === 'string' && session.title ? session.title : '未命名会话',
        total: num(session?.total),
        calls: num(session?.calls),
      })).filter((session) => session.sessionId).sort((left, right) => right.total - left.total)
      calendar.sessionsCount = calendar.sessions.length
      if (!calendar.sessionsCount && calendar.days.length) {
        calendar.sessionsCount = calendar.days.reduce((sum, day) => sum + day.sessions, 0)
      }
      if (!calendar.total) calendar.total = calendar.days.reduce((sum, day) => sum + day.total, 0)
      return calendar
    }

    /* ---------- 宿主 RPC 描述（dev-4：service/namespace = meruUsage） ---------- */

    const isMonth = (value) => typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value)
    const isDay = (value) => typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(value)

    const parseUsageQuery = (value) => {
      if (!value || typeof value !== 'object') throw new Error('Invalid usage query')
      if (value.sessionId !== undefined && typeof value.sessionId !== 'string') throw new Error('Invalid session id')
      if (value.includeSubagents !== undefined && typeof value.includeSubagents !== 'boolean') throw new Error('Invalid includeSubagents')
      return value
    }
    const parseUsage = (value) => {
      if (!value || typeof value !== 'object') throw new Error('Invalid usage result')
      return value
    }
    const parseCalendarQuery = (value) => {
      if (!value || typeof value !== 'object' || !isMonth(value.month)) throw new Error('Invalid calendar month')
      if (value.day !== undefined && !isDay(value.day)) throw new Error('Invalid calendar day')
      if (value.tz !== undefined && typeof value.tz !== 'string') throw new Error('Invalid calendar tz')
      return value
    }
    const parseCalendar = (value) => {
      if (!value || typeof value !== 'object' || !Array.isArray(value.days)) throw new Error('Invalid calendar result')
      return value
    }
    const parseHeatmapQuery = (value) => {
      if (!value || typeof value !== 'object') throw new Error('Invalid heatmap query')
      if (value.tz !== undefined && typeof value.tz !== 'string') throw new Error('Invalid heatmap tz')
      if (value.weeks !== undefined && !Number.isInteger(value.weeks)) throw new Error('Invalid heatmap weeks')
      if (value.endDate !== undefined && !isDay(value.endDate)) throw new Error('Invalid heatmap endDate')
      return value
    }
    const parseHeatmap = (value) => {
      if (!value || typeof value !== 'object' || !Array.isArray(value.days)) throw new Error('Invalid heatmap result')
      return value
    }
    const parseHistoryQuery = (value) => {
      if (!value || typeof value !== 'object') throw new Error('Invalid history query')
      return value
    }
    const parseHistory = (value) => {
      if (!value || typeof value !== 'object') throw new Error('Invalid history result')
      return value
    }

    const codec = (name, parse) => {
      const schema = { parse }
      return { mode: 'strict', typeSymbol: 'dsh-meru-usage#' + name, schema, create: () => schema }
    }

    const CONTRIBUTION = {
      package: 'dsh-meru-usage-client',
      face: 'host',
      descriptors: [
        {
          id: 'dsh-meru-usage#meruUsage/getSessionUsage',
          service: 'meruUsage',
          namespace: 'meruUsage',
          method: 'getSessionUsage',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'query', wire: 'query', source: 'json', codec: codec('SessionUsageQuery', parseUsageQuery) }],
          result: codec('SessionUsage', parseUsage),
        },
        {
          id: 'dsh-meru-usage#meruUsage/getCalendar',
          service: 'meruUsage',
          namespace: 'meruUsage',
          method: 'getCalendar',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'query', wire: 'query', source: 'json', codec: codec('CalendarQuery', parseCalendarQuery) }],
          result: codec('Calendar', parseCalendar),
        },
        {
          id: 'dsh-meru-usage#meruUsage/getHeatmap',
          service: 'meruUsage',
          namespace: 'meruUsage',
          method: 'getHeatmap',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'query', wire: 'query', source: 'json', codec: codec('HeatmapQuery', parseHeatmapQuery) }],
          result: codec('Heatmap', parseHeatmap),
        },
        {
          id: 'dsh-meru-usage#meruUsage/getHistory',
          service: 'meruUsage',
          namespace: 'meruUsage',
          method: 'getHistory',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'query', wire: 'query', source: 'json', codec: codec('HistoryQuery', parseHistoryQuery) }],
          result: codec('History', parseHistory),
        },
      ],
    }

    const createApi = (ctx) => {
      let pending = null
      const connect = () => {
        if (!pending) {
          pending = (async () => {
            const remote = ctx.get('remote')
            if (!remote || typeof remote.$mount !== 'function') throw new Error('宿主未提供 remote 通道')
            await remote.$mount(CONTRIBUTION)
            const namespace = ctx.get('remote.meruUsage')
            if (!namespace) throw new Error('宿主未注册 meruUsage 服务')
            return namespace
          })()
          pending.catch(() => { pending = null })
        }
        return pending
      }
      return {
        normalizeUsage,
        normalizeCalendar,
        async call(method, args) {
          const namespace = await connect()
          const envelope = await namespace[method](...(args || []))
          if (!envelope || typeof envelope !== 'object' || envelope.ok !== true) {
            const reason = envelope && envelope.error && envelope.error.message ? envelope.error.message : method + ' 调用失败'
            throw new Error(reason)
          }
          return envelope.value
        },
      }
    }

    /* ---------- 页面懒加载 ---------- */

    const pages = new Map()
    const loadPage = (name) => {
      if (!pages.has(name)) {
        pages.set(name, require.async('./client.' + name + '.js').then((page) => {
          if (!page || typeof page.mount !== 'function') throw new Error('页面缺少 mount: ' + name)
          return page
        }))
      }
      return pages.get(name)
    }

    /* ---------- 样式：沿用宿主变量，自带 5 档深浅 ---------- */

    const CSS = [
      '.mu-entry{display:inline-flex;align-items:center}',
      '.mu-trigger{font:inherit;color:var(--dsh-text-secondary,#666);background:transparent;border:1px solid transparent;border-radius:6px;padding:2px 8px;cursor:pointer;line-height:1.6}',
      '.mu-trigger:hover{background:var(--dsh-surface-hover,rgba(127,127,127,.12));color:var(--dsh-text-primary,#222)}',
      '.mu-trigger[aria-expanded="true"]{background:var(--dsh-surface-active,rgba(127,127,127,.18));color:var(--dsh-text-primary,#222)}',
      '.mu-popover{position:absolute;z-index:60;right:0;top:calc(100% + 6px);min-width:300px;max-width:340px;padding:12px;border-radius:10px;border:1px solid var(--dsh-border,rgba(127,127,127,.3));background:var(--dsh-surface,#fff);box-shadow:0 8px 24px rgba(0,0,0,.18);color:var(--dsh-text-primary,#222);font-size:12px;line-height:1.7;text-align:left}',
      '.mu-entry:has(.mu-popover){position:relative}',
      '.mu-popover.mu-up{top:auto;bottom:calc(100% + 6px)}',
      '.mu-popover.mu-left{right:auto;left:0}',
      '.mu-link{white-space:nowrap;font:inherit;color:var(--dsh-accent,#3b82f6);background:none;border:0;padding:0 4px;cursor:pointer}',
      '.mu-popover{max-height:min(72vh,560px);overflow:auto}',
      '.mu-title{margin:0 0 8px;font-size:13px;font-weight:600;display:flex;justify-content:space-between;align-items:center;gap:8px}',
      '.mu-actions{display:flex;gap:4px}',
      '.mu-table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}',
      '.mu-table th{font-weight:400;text-align:left;color:var(--dsh-text-secondary,#666);padding:1px 0}',
      '.mu-table td{text-align:right;padding:1px 0}',
      '.mu-table tr.mu-sum td,.mu-table tr.mu-sum th{border-top:1px solid var(--dsh-border,rgba(127,127,127,.3));font-weight:600;padding-top:4px}',
      '.mu-note{margin:8px 0 0;color:var(--dsh-text-secondary,#666)}',
      '.mu-error{margin:6px 0 0;color:var(--dsh-danger,#dc2626)}',
      '.mu-session{display:flex;justify-content:space-between;gap:8px}',
      '.mu-session-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:220px}',
      '.mu-session-total{font-variant-numeric:tabular-nums}',
      /* 热力图：挂在新建会话页、输入框上方；无底色无边框，只有格子（验收版样式）。 */
      '.mu-heat-slot{display:flex;justify-content:center;min-width:0;overflow:visible;width:95%;margin:16px auto 10px}',
      '.mu-heat-inner{pointer-events:auto;color:var(--dsh-text-primary,#222);font-size:12px;line-height:1.5;width:100%;min-width:0;padding:14px;box-sizing:border-box}',
      '.mu-heat-cells{display:grid;grid-auto-flow:column;grid-template-columns:repeat(var(--mu-weeks,53),var(--mu-cell,11px));grid-template-rows:repeat(7,var(--mu-cell,11px));gap:var(--mu-gap,3px);grid-auto-columns:var(--mu-cell,11px);width:max-content;margin:0 auto;'
      + '-webkit-mask-image:linear-gradient(to right,transparent 0%,rgba(0,0,0,.12) 8%,rgba(0,0,0,.3) 16%,rgba(0,0,0,.6) 24%,rgba(0,0,0,.85) 30%,#000 33%);'
      + 'mask-image:linear-gradient(to right,transparent 0%,rgba(0,0,0,.12) 8%,rgba(0,0,0,.3) 16%,rgba(0,0,0,.6) 24%,rgba(0,0,0,.85) 30%,#000 33%)}',
      /* 热力图配色：关系图里「参数指定的紫」#9B72CB = rgb(155,114,203)，同一色相不同透明度分四档 */
      '.mu-hc{width:100%;height:100%;border-radius:2px;background:rgba(155,114,203,.10);outline:0;transition:transform .08s ease,box-shadow .08s ease}',
      '.mu-hc-on:hover{transform:scale(1.28);box-shadow:0 0 0 1.5px var(--dsh-surface,#fff),0 0 0 3px rgba(155,114,203,.55);z-index:2}',
      '.mu-hc-future,.mu-hc-empty{background:transparent}',
      '.mu-hc-1{background:rgba(155,114,203,.26)}.mu-hc-2{background:rgba(155,114,203,.45)}.mu-hc-3{background:rgba(155,114,203,.66)}.mu-hc-4{background:rgba(155,114,203,.88)}',
      '[data-ds-dark-theme] .mu-hc{background:rgba(155,114,203,.12)}',
      '[data-ds-dark-theme] .mu-hc-1{background:rgba(155,114,203,.30)}',
      '[data-ds-dark-theme] .mu-hc-2{background:rgba(155,114,203,.50)}',
      '[data-ds-dark-theme] .mu-hc-3{background:rgba(155,114,203,.70)}',
      '[data-ds-dark-theme] .mu-hc-4{background:rgba(155,114,203,.92)}',
      '.mu-rows{display:flex;flex-direction:column;gap:1px;max-height:184px;overflow:auto}',
      '.mu-row{display:flex;align-items:center;gap:8px;padding:3px 6px;border-radius:7px;font-size:11.5px}',
      '.mu-row:hover{background:var(--dsh-surface-hover,rgba(127,127,127,.10))}',
      '.mu-dot{width:5px;height:5px;border-radius:50%;background:#9B72CB;flex:0 0 5px}',
      '.mu-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mu-calls{color:var(--dsh-text-secondary,#666);font-size:10.5px}',
      '.mu-bar{height:3px;border-radius:2px;background:rgba(155,114,203,.28);flex:0 0 70px;overflow:hidden}',
      '.mu-bar>i{display:block;height:100%;background:#9B72CB}',
      '.mu-num{font-variant-numeric:tabular-nums}',
      '.mu-tip{position:fixed;z-index:80;min-width:136px;max-width:240px;padding:7px 9px;border-radius:9px;border:1px solid var(--dsh-border,rgba(127,127,127,.3));background:var(--dsh-surface,#fff);color:var(--dsh-text-primary,#222);box-shadow:0 8px 24px rgba(0,0,0,.16);font-size:11px;line-height:1.45;pointer-events:none;opacity:0;transition:opacity .1s ease}',
      '.mu-tip.mu-tip-on{opacity:1}',
      '.mu-tip-d{font-weight:600;font-size:11.5px;font-variant-numeric:tabular-nums;margin-bottom:2px}',
      '.mu-tip-v{font-variant-numeric:tabular-nums}',
      '.mu-tip-h{color:var(--dsh-text-secondary,#666);font-variant-numeric:tabular-nums}',
      '.mu-tip-sep{margin-top:6px;padding-top:5px;border-top:1px solid var(--dsh-border,rgba(127,127,127,.25));color:var(--dsh-text-secondary,#666);font-size:10.5px}',
    ].join('')

    const ensureStyle = () => {
      if (typeof document === 'undefined' || !document.createElement) return
      if (document.getElementById('dsh-meru-usage-style')) return
      const style = document.createElement('style')
      style.id = 'dsh-meru-usage-style'
      style.textContent = CSS
      if (document.head && typeof document.head.appendChild === 'function') document.head.appendChild(style)
    }

    /* ---------- 通用组件 ---------- */

    const useDismiss = (ref, onClose) => {
      React.useEffect(() => {
        if (typeof onClose !== 'function' || typeof document === 'undefined') return undefined
        const onPointer = (event) => {
          const node = ref.current
          if (node && typeof node.contains === 'function' && event && node.contains(event.target)) return
          onClose()
        }
        const onKey = (event) => {
          if (event && event.key === 'Escape') onClose()
        }
        document.addEventListener('pointerdown', onPointer)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('pointerdown', onPointer)
          document.removeEventListener('keydown', onKey)
        }
      }, [onClose])
    }

    /* 宿主与单测壳的 React 不一定挂了 useLayoutEffect：退到 useEffect 也不出数，只是晚一帧。 */
    const useLayoutEffectLike = React.useLayoutEffect || React.useEffect

    const Popover = (props) => {
      const ref = React.useRef(null)
      useDismiss(ref, props.open ? props.onClose : null)
      const [pos, setPos] = React.useState(null)
      /* 入口挂在侧栏里(祖先 overflow:hidden 会裁掉绝对定位的子元素)：
         改成相对视口定位的 fixed，两遍测量：先量自身尺寸，再夹进视口。 */
      useLayoutEffectLike(() => {
        if (!props.open) { setPos(null); return }
        const node = ref.current
        const anchor = props.anchorRef && props.anchorRef.current
        if (!node || !anchor || typeof window === 'undefined') return
        const a = anchor.getBoundingClientRect()
        const w = Math.max(300, Math.min(360, node.offsetWidth || 320))
        const vw = window.innerWidth
        const vh = window.innerHeight
        const left = Math.max(8, Math.min(a.right - w, vw - w - 8))
        /* 不靠身高猜：入口在下半屏就贴底往上长，上限压到入口上沿，内容再多也在框内滚动。 */
        if (a.top > vh / 2) {
          setPos({
            position: 'fixed', left: left + 'px', width: w + 'px',
            bottom: Math.round(vh - a.top + 6) + 'px', top: 'auto',
            maxHeight: Math.max(200, Math.min(560, a.top - 14)) + 'px',
          })
        } else {
          setPos({
            position: 'fixed', left: left + 'px', width: w + 'px',
            top: Math.round(a.bottom + 6) + 'px', bottom: 'auto',
            maxHeight: Math.max(200, Math.min(560, vh - a.bottom - 14)) + 'px',
          })
        }
      }, [props.open, props.anchorRef])

      if (!props.open) return null
      return h('div', { className: 'mu-popover mu-fixed', ref, style: pos || undefined, role: 'dialog', 'aria-label': props.label }, props.children)
    }

    const PageState = (props) => h('p', { className: 'mu-note' }, props.error ? '页面加载失败：' + props.error : '加载中…')

    const usePageComponent = (name, ui) => {
      const [state, setState] = React.useState({ status: 'loading', Component: null, error: null })
      React.useEffect(() => {
        let alive = true
        loadPage(name).then((page) => {
          if (alive) setState({ status: 'ready', Component: page.mount(ui), error: null })
        }).catch((error) => {
          if (alive) setState({ status: 'error', Component: null, error: error && error.message ? error.message : String(error) })
        })
        return () => { alive = false }
      }, [name, ui])
      return state
    }


    /* ───────────────────────── 预设切换（3.23.0） ─────────────────────────
       会话标题那一排的图标胶囊：点开是预设列表，选一项就是替用户发一次
       `mps_set_preset`。四条判定留在模块作用域，测试用 vm 加载真 client.js
       就能跑到发布出去的那份代码，不必在 test 里抄一份副本。 */
    const presetText = (value) => (value === undefined || value === null ? '' : String(value))

    /* label 为空（null、''、纯空白）时退回 id，两者都空才给空串。 */
    function presetOptionLabel(item) {
      if (!item || typeof item !== 'object') return ''
      const label = presetText(item.label).trim()
      if (label !== '') return label
      return presetText(item.id).trim()
    }

    /* 注册表读不到时 Host 交回内置候选，界面上要说清楚这一行不是真名单。 */
    function presetListNote(payload) {
      return payload && payload.source === 'fallback' ? '列表来自内置候选，未能读取注册表' : ''
    }

    /* 一次 POST 的结果 -> 一句轻提示。四类：无变化 / 已写入 / 仍在跑 / 其它失败。
       失败文案只给 code；message 与 note 由调用方放进 title。 */
    function presetResultText(result) {
      const out = result && typeof result === 'object' ? result : {}
      const code = presetText(out.code)
      if (out.ok === false || (out.ok !== true && code !== '')) {
        if (code === 'E_PRESET_STILL_RUNNING') return { kind: 'warn', text: '这一轮还在跑，稍后再点。' }
        return { kind: 'error', text: '切换失败：' + (code === '' ? '未知错误' : code) }
      }
      if (out.noChange === true) return { kind: 'info', text: '已经是这个预设' }
      if (out.wrote === true) {
        const from = presetText(out.from) || presetText(out.fromPreset) || '当前'
        const to = presetText(out.to) || presetText(out.preset) || '新预设'
        return { kind: 'ok', text: '已记录：' + from + ' → ' + to + '。下次打开这个会话后生效。' }
      }
      return { kind: 'info', text: '已提交，下次打开这个会话后生效。' }
    }

    /* 会话标题座位给的 props 各版本不一样：先认 sessionId，再认 session.id，
       最后认裸 id。拿不到就是 ''，组件据此不渲染。 */
    function presetSessionIdFromProps(props) {
      if (!props || typeof props !== 'object') return ''
      const pick = (value) => (
        typeof value === 'string' ? value
          : typeof value === 'number' ? String(value)
            : ''
      )
      const direct = pick(props.sessionId)
      if (direct !== '') return direct
      const session = props.session
      if (session && typeof session === 'object') {
        const nested = pick(session.id)
        if (nested !== '') return nested
        const nestedAlt = pick(session.sessionId)
        if (nestedAlt !== '') return nestedAlt
      }
      /* Replacing the kernel's own preset cell passes whatever that cell was given;
         in the shipped build that is not always a Session prop, so keep looking. */
      const conversation = props.conversation
      if (conversation && typeof conversation === 'object') {
        const nested = pick(conversation.sessionId) || pick(conversation.id)
        if (nested !== '') return nested
      }
      return pick(props.id) || pick(props.sessionKey) || pick(props.key)
    }

    /* presetSwitch 的出口在 installPresetStyles / dropPresetStyles 定义之后（见下方），
       否则那两个 const 还在 TDZ，整个 usage 半边会抛错，出口变成空对象。 */

  /* 3.31.1 — follow the Session that just spoke.
     `mps_speak` writes <DSH_HOME>/dsh-meru/focus.json on the Host; this is the
     only reader. It does one thing: switch the left column to that Session. No
     flash, no dialog, no window layering, and it never asks whether the user is
     typing — a spoken line is the user asking to be taken there.
     A hidden tab skips its beats so a background page cannot steal the view back,
     and anything unreadable is silence, not an error the user has to see. */
  const FOCUS_POLL_MS = 1500
  const FOCUS_FRESH_MS = 60000

    /* ───────────────── 职位胶囊（conversation.session.header.actions） ─────────────────
       会话页头原来那枚 `1.07B token` 换成了这一颗：显示当前会话绑定的**职位名**
       （没绑定就整颗不渲染），点开换一个。数据只来自 dsh-position 的两条路由
       （`/dsh-position/positions`、`/dsh-position/bind`），这里不推断、不缓存绑定，
       也不另写一份 bindings。接口读不到就整颗不渲染——沉默比报错好。 */

    /* 会话标题座位给的 props 各版本不一样：先认 sessionId，再认 session.id，最后裸 id。 */
    const positionSessionIdFromProps = (props) => {
      if (!props || typeof props !== 'object') return ''
      const pick = (value) => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '')
      const direct = pick(props.sessionId)
      if (direct !== '') return direct
      const session = props.session
      if (session && typeof session === 'object') {
        const nested = pick(session.id) || pick(session.sessionId)
        if (nested !== '') return nested
      }
      return pick(props.id)
    }

    const positionText = (value) => (value === undefined || value === null ? '' : String(value))

    /* 胶囊上写什么：只写职位名。没绑定返回空串——组件据此整颗不渲染。 */
    const positionChipLabel = (current) => positionText(current && current.label).trim()

    /* 表单每项两行：上面职位名，下面描述；没描述就只留名字。 */
    const positionOptionLabel = (item) => {
      if (!item || typeof item !== 'object') return ''
      const label = positionText(item.label).trim()
      return label !== '' ? label : positionText(item.id).trim()
    }
    const positionOptionHint = (item) => {
      const base = item && typeof item === 'object' ? positionText(item.description).trim() : ''
      const count = item && typeof item === 'object' ? Number(item.sessions) : 0
      if (item && item.shared === true && Number.isFinite(count) && count > 1) {
        return (base === '' ? '' : base + ' · ') + '已有 ' + count + ' 个会话在用'
      }
      return base
    }

    /* 选中已绑在别的会话上的职位：先说清是谁的，再问要不要抢。 */
    const positionConfirmText = (item) => {
      const owner = positionText(item && item.boundTo).trim()
      const short = owner.length > 12 ? owner.slice(0, 12) + '…' : owner
      const label = positionOptionLabel(item)
      return '这个职位现在归 ' + (short !== '' ? short : '另一个') + ' 会话用，改到这个会话吗？'
        + (label !== '' ? '（' + label + '）' : '')
    }

    /* 一次 bind 的结果 -> 一句轻提示。不承诺立即生效：绑定写的是文件，下次打开才重新装配。 */
    const positionResultText = (result, item) => {
      const out = result && typeof result === 'object' ? result : {}
      const code = positionText(out.code)
      if (out.ok !== true) {
        if (code === 'E_POSITION_UNKNOWN') return { kind: 'error', text: '这个职位已经不存在了，刷新一下再看。' }
        return { kind: 'error', text: '改绑失败：' + (code === '' ? '未知错误' : code) }
      }
      const name = positionOptionLabel(item)
      const stolen = positionText(out.rebound).trim()
      const unassigned = !item || item.id === null || item.id === undefined
      if (out.shared === true && !unassigned) {
        const count = Number.isFinite(Number(out.sessions)) ? Number(out.sessions) : 0
        return {
          kind: 'ok',
          text: '已加入「' + name + '」' + (count > 1 ? '，现在 ' + count + ' 个会话共用这个职位' : '') + '，下次打开这个会话后生效。',
        }
      }
      const base = unassigned ? '已改为不分配，下次打开这个会话后生效。' : '已改绑到「' + name + '」，下次打开这个会话后生效。'
      return { kind: 'ok', text: stolen === '' ? base : base + '另一个会话已自动解绑。' }
    }

    /* 第一行固定是「不分配」，值为 null 的 positionId 就是解绑。
       2026-12-13 起菜单不再列出这一行（用户要求），写路径仍接受 null，解绑能力没丢。 */
    const POSITION_UNASSIGNED = Object.freeze({ id: null, label: '不分配（用预设默认）' })
      /* 运行时给未绑定会话用的那张卡，见 lib/position/cards.js 的 TEMP_CARD_ID。 */
      const POSITION_TEMP_ID = 'temp'
      /* 内置 Temp 卡在读取时由 lib/position/store.js 补齐，正常列表里一定有；
         真读不到时也用常量兜底，别让胶囊因为一次异常的空表而消失。 */
      const POSITION_TEMP_FALLBACK = Object.freeze({ id: POSITION_TEMP_ID, label: 'Temp 临时' })
      /* 页头显示的是哪一张卡：有绑定就是绑定那张；没绑定就按常量显示 Temp 临时，
         不去列表里找——列表里有没有那一项不是显示的前提，找它反而会漏。 */
      const positionShown = (board) => (
        board && board.current && typeof board.current === 'object' ? board.current : POSITION_TEMP_FALLBACK
      )

    /* 表单一共几行、每行两行字、哪一行打勾。菜单里只有真实的职位卡；
       「不分配」那一行按用户要求去掉了（2026-12-13），写路径仍接受 null。 */
    const positionFormRows = (board) => {
      const current = board && board.current && typeof board.current === 'object' ? board.current : null
      const positions = board && Array.isArray(board.positions) ? board.positions : []
      return positions.map((item) => {
        const unassigned = item.id === null || item.id === undefined
        return {
          id: unassigned ? null : positionText(item.id),
          label: positionOptionLabel(item),
          hint: positionOptionHint(item),
          boundTo: positionText(item.boundTo).trim(),
          // 多会话共用一个职位：shared 为真时不再确认，直接加入。
          shared: item.shared === true,
          sessions: Number.isFinite(Number(item.sessions)) ? Number(item.sessions) : 0,
          checked: unassigned ? current === null : (current !== null && current.id === item.id),
          item,
        }
      })
    }

    /* 选中的就是当前那一个：不发请求，也不写盘——一次点击不该产生一次空写。 */
    const positionWriteNeeded = (current, positionId) => {
      const id = positionId === undefined ? null : positionId
      const bound = current && typeof current === 'object' && typeof current.id === 'string' ? current.id : null
      return id === null ? bound !== null : bound !== id
    }

    const POSITION_STYLE_ID = 'meru-position-switch-style'
    const POSITION_CSS = [
      '.mpsw{display:inline-flex;align-items:center;flex:0 0 auto}',
      '.mpsw-btn{display:inline-flex;align-items:center;gap:4px;height:22px;padding:0 7px;margin:0;border:0;border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary,var(--dsh-text-primary,#222));font:inherit;line-height:1;cursor:pointer;transition:background-color .12s ease,color .12s ease}',
      '.mpsw-btn:hover,.mpsw-btn[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}',
      '.mpsw-btn:focus-visible{outline:1px solid var(--dsw-alias-label-tertiary,rgba(127,127,127,.5));outline-offset:1px}',
      '.mpsw-btn:disabled{cursor:not-allowed;opacity:.55;background:transparent}',
      '.mpsw-icon{display:inline-flex;align-items:center;justify-content:center}',
      '.mpsw-icon svg{display:block;width:16px;height:16px;flex:0 0 auto}',
      '.mpsw-label{max-width:128px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}',
      '.mpsw-panel{position:fixed;z-index:90;min-width:236px;max-width:320px;display:flex;flex-direction:column;gap:1px;padding:5px;border-radius:10px;border:1px solid var(--dsw-alias-border-secondary,var(--dsh-border,rgba(127,127,127,.3)));background:var(--dsw-alias-bg-elevated,var(--dsh-surface,Canvas));color:CanvasText;box-shadow:0 12px 30px rgba(15,23,42,.20);font:12px/1.5 "Segoe UI","Microsoft YaHei",ui-sans-serif,sans-serif}',
      '.mpsw-opt{display:flex;align-items:flex-start;gap:8px;width:100%;padding:6px 8px;border:0;border-radius:7px;background:transparent;font:inherit;color:inherit;text-align:left;cursor:pointer}',
      '.mpsw-opt:hover,.mpsw-opt:focus-visible{background:rgba(127,127,127,.12);outline:0}',
      '.mpsw-opt-body{display:flex;flex-direction:column;flex:1 1 auto;min-width:0;gap:1px}',
      '.mpsw-opt-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mpsw-opt-hint{color:var(--dsw-alias-label-tertiary,var(--dsh-text-secondary,#8a8f98));font-size:11px;line-height:1.4;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}',
      '.mpsw-check{flex:0 0 auto;width:14px;text-align:center;color:var(--dsw-alias-label-accent,var(--dsh-accent,#3b82f6));opacity:0}',
      '.mpsw-opt[aria-checked="true"] .mpsw-check{opacity:1}',
      '.mpsw-confirm{display:flex;flex-direction:column;gap:8px;padding:7px 8px 8px;font-size:12px;line-height:1.55}',
      '.mpsw-confirm-actions{display:flex;gap:6px;justify-content:flex-end}',
      '.mpsw-mini{padding:3px 10px;border-radius:7px;border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.3));background:transparent;font:inherit;color:inherit;cursor:pointer}',
      '.mpsw-mini.is-primary{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));border-color:transparent}',
      '.mpsw-note{padding:7px 8px;color:var(--dsw-alias-label-tertiary,var(--dsh-text-secondary,#8a8f98));font-size:11.5px;line-height:1.5}',
      '.mpsw-foot{margin-top:3px;padding:4px 8px 2px;border-top:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.22));color:var(--dsw-alias-label-tertiary,var(--dsh-text-secondary,#8a8f98));font-size:11px;line-height:1.45}',
      '.mpsw-toast{position:fixed;z-index:95;max-width:320px;padding:6px 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-secondary,var(--dsh-border,rgba(127,127,127,.3)));background:var(--dsw-alias-bg-elevated,var(--dsh-surface,Canvas));color:CanvasText;box-shadow:0 10px 24px rgba(15,23,42,.18);font:12px/1.5 "Segoe UI","Microsoft YaHei",ui-sans-serif,sans-serif}',
      '.mpsw-toast.is-ok{color:#2f8f63}',
      '.mpsw-toast.is-warn{color:#A98B57}',
      '.mpsw-toast.is-error{color:#C4574F}',
    ].join('\n')

    let positionStyleDisposer
    const installPositionStyles = () => {
      if (positionStyleDisposer) return
      let el = document.getElementById(POSITION_STYLE_ID)
      if (!el) {
        el = document.createElement('style')
        el.id = POSITION_STYLE_ID
        el.textContent = POSITION_CSS
        document.head.append(el)
      }
      positionStyleDisposer = () => { const node = document.getElementById(POSITION_STYLE_ID); if (node) node.remove() }
    }
    const dropPositionStyles = () => {
      if (!positionStyleDisposer) return
      try { positionStyleDisposer() } catch (error) {}
      positionStyleDisposer = undefined
    }

    /* 面板和提示如果留在胶囊内部，会被页头的 `overflow: hidden` 切掉；挂到 body 上，
       定位交给 `position: fixed`，这样下拉框可以盖过对话区。 */
    const positionPortal = (() => {
      try {
        const reactDom = require('react-dom')
        return reactDom && typeof reactDom.createPortal === 'function' ? reactDom.createPortal : null
      } catch (error) {
        return null
      }
    })()

    /* 16 格网格上的人物半身像：上面一个头，下面一段双肩弧线；颜色随 currentColor。 */
    const PositionPersonIcon = () => h('svg', {
      viewBox: '0 0 16 16', width: 16, height: 16,
      fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
      h('circle', { key: 'head', cx: 8, cy: 5.4, r: 2.6 }),
      h('path', { key: 'shoulders', d: 'M2.9 13.4 C2.9 10.6 5.1 9.2 8 9.2 C10.9 9.2 13.1 10.6 13.1 13.4' }))

    const PositionSwitch = (props) => {
      const sessionId = positionSessionIdFromProps(props)
      const [open, setOpen] = React.useState(false)
      const [pending, setPending] = React.useState(false)
      const [board, setBoard] = React.useState(null)
      const [dead, setDead] = React.useState(false)
      const [anchor, setAnchor] = React.useState(null)
      const [toast, setToast] = React.useState(null)
      const [confirming, setConfirming] = React.useState(null)
      const rootRef = React.useRef(null)
      const panelRef = React.useRef(null)

      /* 每个会话读一次：有哪些职位、谁占着、我是哪个。读失败不是用户该看的错误，
         只是这一颗胶囊不存在。 */
      const load = () => {
        if (sessionId === '') return
        fetch('/dsh-position/positions?sessionId=' + encodeURIComponent(sessionId), { cache: 'no-store' })
          .then((response) => response.json())
          .then((payload) => {
            if (!payload || payload.ok !== true) { setDead(true); return }
            setBoard({
              positions: Array.isArray(payload.positions) ? payload.positions : [],
              current: payload.current && typeof payload.current === 'object' ? payload.current : null,
            })
          })
          .catch(() => setDead(true))
      }

      /* 面板属于一个会话：切走就关掉、丢掉上一次的答案、给新会话重读。 */
      React.useEffect(() => {
        setOpen(false)
        setToast(null)
        setBoard(null)
        setDead(false)
        setConfirming(null)
        load()
      }, [sessionId])

      /* 两道门关面板：点外面（胶囊或面板之外）与 Escape。少一道就会关不掉。 */
      React.useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          const root = rootRef.current
          const pop = panelRef.current
          const target = event && event.target
          if (root && target && root.contains(target)) return
          if (pop && target && pop.contains(target)) return
          setOpen(false)
          setConfirming(null)
        }
        const onKeyDown = (event) => { if (event && event.key === 'Escape') { setOpen(false); setConfirming(null) } }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])

      React.useEffect(() => {
        if (!toast) return undefined
        const timer = setTimeout(() => setToast(null), 4200)
        return () => clearTimeout(timer)
      }, [toast])

      if (sessionId === '' || dead || board === null) return null
      /* 未绑定不是「没有职位」：运行时早就把这种会话当作 Temp 卡在跑
         （lib/position/runtime.js 的 positionOf），所以页头照实写 Temp 临时、
         菜单照开；点它本身不写库，选中别的卡才写。 */
      const shown = positionShown(board)

      const showToast = (kind, text, title) => setToast({ kind, text, title: title || '' })

      const place = () => {
        const rect = rootRef.current ? rootRef.current.getBoundingClientRect() : null
        const width = 260
        const height = 280
        const vw = (typeof window !== 'undefined' && window.innerWidth) || 1024
        const vh = (typeof window !== 'undefined' && window.innerHeight) || 768
        if (!rect) return { left: 12, top: 12 }
        return {
          left: Math.max(8, Math.min(rect.left, vw - width - 12)),
          top: rect.bottom + 6 + height > vh ? Math.max(8, rect.top - height - 6) : rect.bottom + 6,
        }
      }

      /* 写。`positionId: null` 是解绑，也就是第一行「不分配」。 */
      const apply = (item) => {
        const positionId = item && item.id !== undefined ? item.id : null
        setOpen(false)
        setConfirming(null)
        if (!positionWriteNeeded(shown, positionId)) {
          showToast('info', positionId === null ? '这个会话本来就没有绑定职位。' : '这个会话已经绑在「' + positionOptionLabel(item) + '」上了。')
          return
        }
        setPending(true)
        fetch('/dsh-position/bind', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, positionId }),
        })
          .then((response) => response.json())
          .then((payload) => {
            const verdict = positionResultText(payload, item)
            showToast(verdict.kind, verdict.text, payload && payload.message)
            if (payload && payload.ok === true) load()
          })
          .catch(() => showToast('error', '改绑失败：网络'))
          .finally(() => setPending(false))
      }

      /* 共用职位（六官）不静默抢：直接加入；只有独占职位才先问。 */
      const choose = (item) => {
        if (pending) return
        if (item && item.shared === true) { apply(item); return }
        const owner = positionText(item && item.boundTo).trim()
        if (owner !== '' && owner !== sessionId) { setConfirming(item); return }
        apply(item)
      }

      const optionOf = (row, index) => {
        const option = h('button', {
          key: row.id === null ? 'position-unassigned' : (row.id !== '' ? row.id : 'position-' + index),
          type: 'button', role: 'menuitemradio', className: 'mpsw-opt',
          'aria-checked': row.checked ? 'true' : 'false',
          title: row.id === null ? '' : row.id,
          onClick: () => choose(row.item),
        },
          h('span', { className: 'mpsw-opt-body' },
            h('span', { className: 'mpsw-opt-name' }, row.label),
            row.hint !== '' ? h('span', { className: 'mpsw-opt-hint' }, row.hint) : null),
          h('span', { className: 'mpsw-check', 'aria-hidden': 'true' }, row.checked ? '✓' : ''))
        return option
      }

      const rows = positionFormRows({ positions: board.positions, current: shown }).map(optionOf)

      const confirmBody = confirming ? h('div', { className: 'mpsw-confirm' },
        h('div', null, positionConfirmText(confirming)),
        h('div', { className: 'mpsw-confirm-actions' },
          h('button', { type: 'button', className: 'mpsw-mini', onClick: () => setConfirming(null) }, '取消'),
          h('button', { type: 'button', className: 'mpsw-mini is-primary', onClick: () => apply(confirming) }, '改到这个会话'))) : null

      const panelBody = open ? h('div', {
        className: 'mpsw-panel', role: 'menu', 'aria-label': '切换职位', ref: panelRef,
        style: anchor ? { left: anchor.left + 'px', top: anchor.top + 'px' } : undefined,
      },
        confirmBody || (rows.length > 0 ? rows : h('div', { className: 'mpsw-note' }, '没有可选的职位')),
        h('div', { className: 'mpsw-foot' }, '点击切换本会话的职业标签')) : null

      const panel = panelBody && positionPortal && typeof document !== 'undefined' && document.body
        ? positionPortal(panelBody, document.body)
        : panelBody

      const toastBody = toast ? h('div', {
        className: 'mpsw-toast is-' + (toast.kind || 'info'),
        role: 'status', 'aria-live': 'polite', title: toast.title || undefined,
        style: anchor
          ? { left: anchor.left + 'px', top: Math.max(8, Math.min(anchor.top, ((typeof window !== 'undefined' && window.innerHeight) || 768) - 8)) + 'px' }
          : undefined,
      }, toast.text) : null

      const toastNode = toastBody && positionPortal && typeof document !== 'undefined' && document.body
        ? positionPortal(toastBody, document.body)
        : toastBody

      return h('span', { className: 'mpsw', ref: rootRef },
        h('button', {
          type: 'button', className: 'mpsw-btn',
          title: '切换职位：' + positionChipLabel(shown),
          'aria-label': '切换职位', 'aria-haspopup': 'menu',
          'aria-expanded': open ? 'true' : 'false',
          disabled: pending, 'aria-busy': pending ? 'true' : 'false',
          onClick: () => {
            if (pending) return
            if (open) { setOpen(false); setConfirming(null); return }
            setAnchor(place())
            setOpen(true)
          },
        },
          h('span', { className: 'mpsw-icon' }, h(PositionPersonIcon, null)),
          h('span', { className: 'mpsw-label' }, positionChipLabel(shown))),
        panel,
        toastNode)
    }

    /* 纯函数留一份在模块出口上，测试用 vm 载入真 client.js 就能打到发布出去的那份代码。 */
    module.exports.positionSwitch = Object.freeze({
      positionChipLabel,
      positionShown,
      positionOptionLabel,
      positionOptionHint,
      positionConfirmText,
      positionResultText,
      positionSessionIdFromProps,
      positionFormRows,
      positionWriteNeeded,
      POSITION_UNASSIGNED,
    })

      /* ---------- 预设切换胶囊（conversation.session.header.actions, 3.23.0） ----------
         只替用户按一次 mps_set_preset：写的是账本里的记录，下一次打开这个会话才生效。
         所以这里既不重开会话，也不假装当前这一轮换了身份。 */
      const CHIP_STYLE_ID = 'meru-preset-switch-style'
      const CHIP_CSS = [
        '.mpsw{display:inline-flex;align-items:center;flex:0 0 auto}',
        '.mpsw-btn{display:inline-flex;align-items:center;justify-content:center;height:22px;padding:0 6px;margin:0;border:0;border-radius:999px;background:transparent;color:var(--dsw-alias-label-tertiary,var(--dsh-text-secondary,#8a8f98));font:inherit;line-height:1;cursor:pointer;transition:background-color .12s ease,color .12s ease}',
        '.mpsw-btn:hover,.mpsw-btn[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-label-secondary,var(--dsh-text-primary,#222))}',
        '.mpsw-btn:focus-visible{outline:1px solid var(--dsw-alias-label-tertiary,rgba(127,127,127,.5));outline-offset:1px}',
        '.mpsw-btn:disabled{cursor:not-allowed;opacity:.55;background:transparent}',
        '.mpsw-icon{display:inline-flex;align-items:center;justify-content:center}',
        '.mpsw-icon svg{display:block;width:16px;height:16px;flex:0 0 auto}',
        '.mpsw-panel{position:fixed;z-index:90;min-width:212px;max-width:300px;display:flex;flex-direction:column;gap:1px;padding:5px;border-radius:10px;border:1px solid var(--dsw-alias-border-secondary,var(--dsh-border,rgba(127,127,127,.3)));background:var(--dsw-alias-bg-elevated,var(--dsh-surface,Canvas));color:CanvasText;box-shadow:0 12px 30px rgba(15,23,42,.20);font:12px/1.5 "Segoe UI","Microsoft YaHei",ui-sans-serif,sans-serif}',
        '.mpsw-opt{display:flex;align-items:center;gap:8px;width:100%;padding:6px 8px;border:0;border-radius:7px;background:transparent;font:inherit;color:inherit;text-align:left;cursor:pointer}',
        '.mpsw-opt:hover,.mpsw-opt:focus-visible{background:rgba(127,127,127,.12);outline:0}',
        '.mpsw-opt-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.mpsw-check{flex:0 0 auto;width:14px;text-align:center;color:var(--dsw-alias-label-accent,var(--dsh-accent,#3b82f6));opacity:0}',
        '.mpsw-opt[aria-checked="true"] .mpsw-check{opacity:1}',
        '.mpsw-note{padding:7px 8px;color:var(--dsw-alias-label-tertiary,var(--dsh-text-secondary,#8a8f98));font-size:11.5px;line-height:1.5}',
        '.mpsw-foot{margin-top:3px;padding:4px 8px 2px;border-top:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.22));color:var(--dsw-alias-label-tertiary,var(--dsh-text-secondary,#8a8f98));font-size:11px;line-height:1.45}',
        '.mpsw-toast{position:fixed;z-index:95;max-width:300px;padding:6px 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-secondary,var(--dsh-border,rgba(127,127,127,.3)));background:var(--dsw-alias-bg-elevated,var(--dsh-surface,Canvas));color:CanvasText;box-shadow:0 10px 24px rgba(15,23,42,.18);font:12px/1.5 "Segoe UI","Microsoft YaHei",ui-sans-serif,sans-serif}',
        '.mpsw-toast.is-ok{color:#2f8f63}',
        '.mpsw-toast.is-warn{color:#A98B57}',
        '.mpsw-toast.is-error{color:#C4574F}',
      ].join('\n')

      let presetStyleDisposer
      const installPresetStyles = () => {
        if (presetStyleDisposer) return
        let el = document.getElementById(CHIP_STYLE_ID)
        if (!el) {
          el = document.createElement('style')
          el.id = CHIP_STYLE_ID
          el.textContent = CHIP_CSS
          document.head.append(el)
        }
        presetStyleDisposer = () => { const node = document.getElementById(CHIP_STYLE_ID); if (node) node.remove() }
      }
      const dropPresetStyles = () => {
        if (!presetStyleDisposer) return
        try { presetStyleDisposer() } catch (error) {}
        presetStyleDisposer = undefined
      }

      module.exports.presetSwitch = Object.freeze({
        presetOptionLabel,
        presetListNote,
        presetResultText,
        presetSessionIdFromProps,
        installStyles: installPresetStyles,
        dropStyles: dropPresetStyles,
      })

      /* Hand-drawn swap mark: two arcs, each with its own chevron, on the 16-unit grid
         the neighbouring capsules use. Colour rides currentColor so the theme decides. */
      const PresetSwapIcon = () => e('svg', {
        viewBox: '0 0 16 16', width: 16, height: 16,
        fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
        e('path', { key: 'a', d: 'M2.9 6.4 A5.2 5.2 0 0 1 12.3 5.2' }),
        e('path', { key: 'b', d: 'M10.2 3.3 L12.5 5.3 L10.3 7.5' }),
        e('path', { key: 'c', d: 'M13.1 9.6 A5.2 5.2 0 0 1 3.7 10.8' }),
        e('path', { key: 'd', d: 'M5.8 8.5 L3.5 10.7 L5.7 12.9' }))

      const PresetSwitch = (props) => {
        const sessionId = presetSessionIdFromProps(props)
        const [open, setOpen] = React.useState(false)
        const [pending, setPending] = React.useState(false)
        const [loading, setLoading] = React.useState(false)
        const [presets, setPresets] = React.useState([])
        const [current, setCurrent] = React.useState('')
        const [source, setSource] = React.useState('')
        const [anchor, setAnchor] = React.useState(null)
        const [toast, setToast] = React.useState(null)
        const rootRef = React.useRef(null)
        const panelRef = React.useRef(null)

        /* The panel belongs to one Session: navigating away closes it and drops the
           previous answer instead of carrying it over. */
        React.useEffect(() => {
          setOpen(false); setToast(null); setPresets([]); setCurrent(''); setSource('')
        }, [sessionId])

        /* Both doors close it: a press outside the capsule (or its portaled panel),
           and Escape. Without those an open panel would trap the pointer. */
        React.useEffect(() => {
          if (!open) return undefined
          const onPointerDown = (event) => {
            const root = rootRef.current
            const pop = panelRef.current
            const target = event && event.target
            if (root && target && root.contains(target)) return
            if (pop && target && pop.contains(target)) return
            setOpen(false)
          }
          const onKeyDown = (event) => { if (event && event.key === 'Escape') setOpen(false) }
          document.addEventListener('pointerdown', onPointerDown, true)
          document.addEventListener('keydown', onKeyDown)
          return () => {
            document.removeEventListener('pointerdown', onPointerDown, true)
            document.removeEventListener('keydown', onKeyDown)
          }
        }, [open])

        React.useEffect(() => {
          if (!toast) return undefined
          const timer = setTimeout(() => setToast(null), 4200)
          return () => clearTimeout(timer)
        }, [toast])

        /* The chip stays visible even without a Session id: a cell that renders
           nothing is reported as inactive, which reads exactly like a missing
           registration. Disabled is honest; invisible is not. */
        const noSession = sessionId === ''

        const showToast = (kind, text, title) => setToast({ kind, text, title: title || '' })

        const place = () => {
          const rect = rootRef.current ? rootRef.current.getBoundingClientRect() : null
          const width = 232
          const height = 260
          const vw = (typeof window !== 'undefined' && window.innerWidth) || 1024
          const vh = (typeof window !== 'undefined' && window.innerHeight) || 768
          if (!rect) return { left: 12, top: 12 }
          return {
            left: Math.max(8, Math.min(rect.left, vw - width - 12)),
            top: rect.bottom + 6 + height > vh ? Math.max(8, rect.top - height - 6) : rect.bottom + 6,
          }
        }

        const loadList = () => {
          setLoading(true)
          setPending(true)
          fetch('/meru-preset/list?sessionId=' + encodeURIComponent(sessionId), { cache: 'no-store' })
            .then((response) => response.json())
            .then((payload) => {
              if (!payload || payload.ok === false) {
                const code = presetText(payload && payload.code) || '读取失败'
                setOpen(false)
                showToast('error', '切换失败：' + code, payload && (payload.message || payload.note))
                return
              }
              setCurrent(presetText(payload.current))
              setPresets(Array.isArray(payload.presets) ? payload.presets : [])
              setSource(presetText(payload.source))
            })
            .catch(() => { setOpen(false); showToast('error', '切换失败：网络') })
            .finally(() => { setLoading(false); setPending(false) })
        }

        const toggle = () => {
          if (pending) return
          if (open) { setOpen(false); return }
          setAnchor(place())
          setOpen(true)
          loadList()
        }

        const choose = (id) => {
          const preset = presetText(id)
          setOpen(false)
          if (preset === '' || pending) return
          setPending(true)
          fetch('/meru-preset/set', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, preset }),
          })
            .then((response) => response.json())
            .then((payload) => {
              const verdict = presetResultText(payload)
              showToast(
                verdict.kind,
                verdict.text,
                [payload && payload.message, payload && payload.note]
                  .filter((value) => presetText(value) !== '').join('\n'))
              if (payload && payload.ok === true) setCurrent(presetText(payload.to) || preset)
            })
            .catch(() => showToast('error', '切换失败：网络'))
            .finally(() => setPending(false))
        }

        /* Built through a name rather than returned inline: the speech tests slice
           the file between two markers, and an earlier match here would move the
           first of them. */
        const presetRow = (item, index) => {
          const id = presetText(item && item.id)
          const checked = id !== '' && id === current
          const row = e('button', {
            key: id !== '' ? id : 'preset-' + index,
            type: 'button', role: 'menuitemradio', className: 'mpsw-opt',
            'aria-checked': checked ? 'true' : 'false',
            title: id,
            onClick: () => choose(id),
          },
            e('span', { className: 'mpsw-opt-name' }, presetOptionLabel(item)),
            e('span', { className: 'mpsw-check', 'aria-hidden': 'true' }, checked ? '✓' : ''))
          return row
        }
        const rows = presets.map(presetRow)

        const note = presetListNote({ source })
        const panelBody = open ? e('div', {
          className: 'mpsw-panel', role: 'menu', 'aria-label': '切换预设', ref: panelRef,
          style: anchor ? { left: anchor.left + 'px', top: anchor.top + 'px' } : undefined,
        },
          loading
            ? e('div', { className: 'mpsw-note' }, '读取中…')
            : rows.length > 0 ? rows : e('div', { className: 'mpsw-note' }, '没有可选的预设'),
          note ? e('div', { className: 'mpsw-foot' }, note) : null) : null

        const panel = panelBody && positionPortal && typeof document !== 'undefined' && document.body
          ? positionPortal(panelBody, document.body)
          : panelBody

        const toastBody = toast ? e('div', {
          className: 'mpsw-toast is-' + (toast.kind || 'info'),
          role: 'status', 'aria-live': 'polite', title: toast.title || undefined,
          style: anchor
            ? {
              left: anchor.left + 'px',
              top: Math.max(8, Math.min(anchor.top, ((typeof window !== 'undefined' && window.innerHeight) || 768) - 8)) + 'px',
            }
            : undefined,
        }, toast.text) : null

        const toastNode = toastBody && positionPortal && typeof document !== 'undefined' && document.body
          ? positionPortal(toastBody, document.body)
          : toastBody

        return e('span', { className: 'mpsw', ref: rootRef },
          e('button', {
            type: 'button', className: 'mpsw-btn', title: noSession ? '先打开一个会话' : '切换预设',
            'aria-label': '切换预设', 'aria-haspopup': 'menu',
            'aria-expanded': open ? 'true' : 'false',
            disabled: pending || noSession, 'aria-busy': pending ? 'true' : 'false',
            onClick: toggle,
          }, e('span', { className: 'mpsw-icon' }, e(PresetSwapIcon, null))),
          panel,
          toastNode)
      }
      /* The capsule component lives in this closure, but mountSeats() — where the seat is
         registered — runs in the outer factory and cannot see it. Exporting it is what
         makes the registration carry a component at all: 3.32.2–3.32.8 registered a bare
         name that resolved to nothing in that scope, the reference threw inside
         install()'s try/catch, and the seat stayed empty while a plain inline node (the
         probe dot) rendered fine on the very same seat. The assignment sits below the
         definition on purpose — above it the name is still in its temporal dead zone and
         that throw would take the whole module's exports down with it. */
      module.exports.PresetSwitch = PresetSwitch
      let seatDisposers = []
      let styleDisposer
      /* ───────────────────────── speech (3.21.0) ─────────────────────────
         Why the player lives in this file instead of its own module: the browser
         half of this package ships as one `__ModuleLoader__` artefact with no
         bundler behind it. Splitting a 600-line player into its own file would
         buy nothing at runtime and would cost a build step — a large decision

    /* 只在新建会话页(hero)出现：挂在 conversation.hero.frame 这个 HOC 上，
       hero 为 false(任何已有会话)时原样返回 children。
       位置：插进 composer 栈、标题下面——标题 / 热力图 / 输入框 连成一体，随滚动区整体上下居中。 */
    const findStack = () => {
      if (typeof document === 'undefined' || !document.querySelector) return null
      const region = document.querySelector('[data-conversation-region]') || document.body
      if (!region) return null
      return region.querySelector('[class*="composerStack"]') || region.querySelector('[class*="composerSeat"]')
    }
    let createPortal = null
    try {
      const reactDom = require('react-dom')
      if (reactDom && typeof reactDom.createPortal === 'function') createPortal = reactDom.createPortal
    } catch (error) {
      createPortal = null
    }
    const HeroHeatmap = (props) => {
      const page = usePageComponent('heatmap', props.ui)
      const [slot, setSlot] = React.useState({ node: null, width: 0 })
      useLayoutEffectLike(() => {
        if (typeof window === 'undefined' || typeof document === 'undefined') return undefined
        if (page.status !== 'ready') return undefined
        const stack = findStack()
        if (!stack) return undefined
        const node = document.createElement('div')
        node.className = 'mu-heat-slot'
        const attach = () => {
          const title = stack.firstElementChild
          if (title && title !== node && title.nextSibling) stack.insertBefore(node, title.nextSibling)
          else if (!node.isConnected) stack.appendChild(node)
        }
        attach()
        const measure = () => setSlot({ node, width: Math.round(stack.getBoundingClientRect().width) })
        measure()
        const restyle = () => measure()
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(restyle) : null
        if (observer) observer.observe(stack)
        window.addEventListener('resize', restyle)
        /* 宿主偶尔重挂 composer 栈：节点掉了就塞回去 */
        const keep = window.setInterval(() => { if (!node.isConnected) attach() }, 1200)
        return () => {
          window.clearInterval(keep)
          window.removeEventListener('resize', restyle)
          if (observer) observer.disconnect()
          setSlot({ node: null, width: 0 })
          if (node.parentNode) node.parentNode.removeChild(node)
        }
      }, [page.status])
      if (page.status !== 'ready' || slot.node === null || slot.width < 260) return null
      const width = slot.width - 16
      return createPortal === null ? null : createPortal(h(page.Component, { width }), slot.node)
    }
    const HeroFrame = (props) => h(React.Fragment, null,
      props.children,
      props.hero === true ? h(HeroHeatmap, { ui: props.ui }) : null)

    /* ---------- 槽位注册：只留两个界面 ---------- */

    const registerSlots = (ctx) => {
      let slots = null
      try {
        slots = ctx.get('slots')
      } catch (error) {
        console.warn('[dsh-meru-usage] 读取 slots 失败', error)
      }
      if (!slots || typeof slots.register !== 'function') {
        console.warn('[dsh-meru-usage] 宿主没有提供 slots，跳过界面注册')
        return
      }
      ensureStyle()
      installPositionStyles()
      installPresetStyles()
      const ui = createApi(ctx)
      const disposers = []
      const withUi = (Component) => function BoundEntry(props) {
        return h(Component, Object.assign({}, props, { ui }))
      }
      const place = (key, id, order, Component) => {
        const build = () => slots.register({ name: key, id, order }, Component)
        try {
          if (typeof slots.inject === 'function') {
            const dispose = slots.inject(key, build)
            if (typeof dispose === 'function') disposers.push(dispose)
            return
          }
          disposers.push(build())
        } catch (error) {
          console.warn('[dsh-meru-usage] 槽位注册失败: ' + key, error)
        }
      }
      place('conversation.session.header.actions', 'dsh-zhou-position-switch', 10, PositionSwitch)
      /* The preset capsule is registered from mountSeats() through install(), the way
         3.31.1 had it before it was deleted. Do not move it here: registering it from
         this shell was tried and the capsule never appeared. */
      place('conversation.hero.frame', 'dsh-meru-usage-hero-heatmap', 10, withUi(HeroFrame))
      /* ---------- 今日 token：把侧栏用户名那一行显示成「名字（xx token）」 ---------- */
      const diagToday = (stage, extra) => {
        try {
          const q = new URLSearchParams(Object.assign({ stage: 'meru-today-' + stage }, extra || {}))
          void fetch('/meru-graph/diag?' + q.toString(), { cache: 'no-store' })
        } catch (error) {}
      }
      /* 「名字（12.46M token）」：单位后一律两位小数，不裁尾零。
         裁零看着短，但同一行在不同时刻位数不同（1B / 1.5M / 12.46M），
         数字会横向抖动；固定两位后宽度可预期。 */
      const fmtToday = (value) => {
        const n = Number(value)
        if (!Number.isFinite(n) || n <= 0) return ''
        if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B'
        if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M'
        if (n >= 1e3) return (n / 1e3).toFixed(2) + 'K'
        return String(Math.round(n))
      }
      const todayKey = () => { const d = new Date(); const p = (v) => String(v).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) }
      let todayText = ''
      /* 今日总量（数字），只用于算「离门槛还差多少」决定下一次采样间隔。 */
      let todayTotal = 0
      const queryFinite = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0)
      // 我们自己加的尾巴（1.3.2 起没有「今日：」，1.3.1 画过旧后缀，两种都剥）。
      const TODAY_SUFFIX = /（(?:今日[:：])?[\d.]+[KMB]? token）\s*$/u
      // 账号资料没 ready 时宿主会把这些词写进同一个 span.label（见
      // dsh-client-ui-settings-account 的 AccountMenu）：profile ready 才是真名字，
      // 未 ready 是「已登录 DeepSeek」，未登录/宽屏 not signedIn 是「更多」。
      const PLACEHOLDER_NAMES = ['更多', '已登录 DeepSeek', '登录', 'More', 'Signed in']
      const launcherButton = () => document.querySelector('[data-slot="settings.launcher"] button')
      const nameNodeOf = (btn) => {
        // 锚点固定：trigger 里跟在 avatar 后面的那个 span.label。
        // 不再用「最长文本叶子」猜 —— 那会把「更多」这种占位词也认成名字。
        const anchored = btn.querySelector(':scope > span + span')
        if (anchored) return anchored
        const leaves = Array.prototype.slice.call(btn.querySelectorAll('span,div,p')).filter((el) => el.children.length === 0 && String(el.textContent || '').trim())
        leaves.sort((a, b) => String(b.textContent).length - String(a.textContent).length)
        return leaves.length ? leaves[0] : null
      }
      const paintToday = () => {
        try {
          const btn = launcherButton()
          if (!btn) return
          const node = nameNodeOf(btn)
          if (!node) return
          const raw = String(node.textContent || '')
          const ds = node.dataset
          // 判据分两层：先看我们上次写下的记号（决定性），再看形状（兜底）。
          // 记号在同一个 DOM 节点上活得比文本久，React 重渲染会换节点 → 记号丢了，
          // 这时形状正则 + 黑名单正好把状态自愈回来。
          const markedBase = ds ? ds.meruBase : undefined
          const markedSuffix = ds ? ds.meruSuffix : undefined
          let base
          if (markedBase !== undefined && markedSuffix !== undefined && raw === markedBase + markedSuffix) {
            base = markedBase
          } else {
            base = raw.replace(TODAY_SUFFIX, '')
          }
          if (base.trim() === '' || PLACEHOLDER_NAMES.indexOf(base.trim()) >= 0) return
          if (!todayText) {
            if (raw !== base) node.textContent = base
            if (ds) {
              ds.meruBase = base
              delete ds.meruSuffix
              delete ds.meruToday
            }
            return
          }
          const suffix = '（' + todayText + ' token）'
          const desired = base + suffix
          if (raw !== desired) node.textContent = desired
          // 记号：base 是真名字、suffix 是我们加的那一段、meruToday 只表明「这行我们画过」。
          if (ds) {
            ds.meruBase = base
            ds.meruSuffix = suffix
            ds.meruToday = '1'
          }
        } catch (error) {}
      }
      const refreshToday = async () => {
        try {
          const day = todayKey()
          let tz
          try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone } catch (error) { tz = undefined }
          const calendar = await ui.call('getCalendar', [{ month: day.slice(0, 7), tz }])
          const days = calendar && Array.isArray(calendar.days) ? calendar.days : []
          const hit = days.find((row) => row && row.date === day)
          const total = hit ? hit.total : 0
          todayTotal = queryFinite(total)
          todayText = fmtToday(total)
          /* 成就弹窗的唯一触发点：这一次已经拿到今日总量，顺手比一下门槛，
             不另起定时器、不发额请求。 */
          try { if (achievementNotify) void achievementNotify(total) } catch (error) {}
          diagToday('ok', { day: day, total: String(total), shown: todayText })
        } catch (error) {
          todayText = ''
          diagToday('error', { msg: String((error && error.message) || error) })
        }
        paintToday()
      }
      paintToday()
      /* 对外接口（3.37.4）：别的插件可以 `window.MeruUsage.show()` 直接弹成就卡，
         或者在要显示用量时 `await window.MeruUsage.today()` 拿实时数字。
         两者都走宿主 `meruUsage.getCalendar({month,tz,day})`——那是账本的当日
         明细，四个桶（input/output/cacheRead/cacheWrite）都在，不是采样缓存。 */
      const liveToday = async () => {
        const day = todayKey()
        let tz
        try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone } catch (error) { tz = undefined }
        const detail = await ui.call('getCalendar', [{ month: day.slice(0, 7), tz, day }])
        const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0)
        return {
          day,
          at: new Date().toISOString(),
          total: num(detail && detail.total),
          input: num(detail && detail.input),
          output: num(detail && detail.output),
          cacheRead: num(detail && detail.cacheRead),
          cacheWrite: num(detail && detail.cacheWrite),
          calls: num(detail && detail.calls),
          sessions: Array.isArray(detail && detail.sessions) ? detail.sessions : [],
        }
      }
      try {
        window.MeruUsage = {
          version: '3.37.4',
          today: liveToday,
          async show(options) {
            const detail = await liveToday()
            if (typeof achievementNotify === 'function') {
              await achievementNotify(detail.total, { force: true, live: detail, options })
            } else if (window.MeruAchievement && typeof window.MeruAchievement.show === 'function') {
              window.MeruAchievement.show({
                value: Math.round(detail.total).toLocaleString('en-US'),
                unit: 'Tokens',
                frame: 'modern',
                mode: 'center',
                duration: 9500,
              })
            }
            return detail
          },
          refresh: liveToday,
        }
      } catch (error) {}
      // 采样节奏自适应（用户 2026-12-10 定档）：平时 17 分钟一次，
      // 离门槛（默认一亿）还剩 ≤ 100 万 token 时 3 分钟一次，
      // 还剩 ≤ 7 万 token 时 1 分钟一次。只在「上一次刷新落定之后」
      // 排下一次，不并发、不叠加；门槛变了下一次自然换档。
      const SLOW_MS = 17 * 60 * 1000
      const MID_MS = 3 * 60 * 1000
      const FAST_MS = 60 * 1000
      const NEAR_REMAIN = 1000000
      const EDGE_REMAIN = 70000
      let todayTimer = 0
      const delayForToday = () => {
        /* 每一亿弹一次之后，等的是「下一亿」而不是「第一亿」：
           1.5 亿时剩下的不是 -0.5 亿，而是 0.5 亿。 */
        const step = achievementThreshold > 0 ? achievementThreshold : 100000000
        const nextMark = (Math.floor(todayTotal / step) + 1) * step
        const remain = nextMark - todayTotal
        if (remain <= EDGE_REMAIN) return FAST_MS
        if (remain <= NEAR_REMAIN) return MID_MS
        return SLOW_MS
      }
      const scheduleToday = () => {
        window.clearTimeout(todayTimer)
        todayTimer = window.setTimeout(() => {
          refreshToday().then(scheduleToday, scheduleToday)
        }, delayForToday())
      }
      refreshToday().then(scheduleToday, scheduleToday)
      // 这一条不取数：React 重渲染会把节点换掉，定时重画一次是兜底。
      const todayKeep = window.setInterval(paintToday, 60000)
      let todayObserver = null
      let todayPaintTimer = 0
      try {
        const schedulePaintToday = () => {
          if (todayPaintTimer) return
          todayPaintTimer = window.setTimeout(() => {
            todayPaintTimer = 0
            paintToday()
          }, 200)
        }
        const watch = document.querySelector('[data-slot="settings.launcher"]')
          || document.querySelector('[data-slot="sidebar.settings"]')
          || document.body
        todayObserver = new MutationObserver(schedulePaintToday)
        todayObserver.observe(watch, { childList: true, subtree: true, characterData: watch !== document.body })
      } catch (error) {}
      try {
        ctx.effect(() => () => {
          window.clearTimeout(todayTimer)
          window.clearInterval(todayKeep)
          if (todayPaintTimer) { window.clearTimeout(todayPaintTimer); todayPaintTimer = 0 }
          if (todayObserver) { todayObserver.disconnect(); todayObserver = null }
        }, 'dsh-meru-usage: today')
      } catch (error) {}
      try {
        ctx.effect(() => () => { for (const dispose of disposers) dispose(); dropPositionStyles(); dropPresetStyles() }, 'dsh-meru-usage: slots')
      } catch (error) {
        console.warn('[dsh-meru-usage] 注册清理钩子失败', error)
      }
    }

    module.exports.inject = ['remote']
    module.exports.apply = (ctx) => { registerSlots(ctx) }
    return module.exports
    }

    const __usagePages = {
      heatmap: (require) => {
    const React = require('react')
    const h = React.createElement

    /* 验收过的规格：列=周、行=星期(周日起)，方块 11px、间距 3px、圆角 2px、5 档(0 + 活跃日四分位)。
       宽度不够时方块缩到 9px，保证 53 列不横向滚动。
       只画格子本身：没有横轴/纵轴文字、没有标题与图例脚注、点不开，信息全在悬浮卡片里。 */
    const CELL_MAX = 11
    const GAP = 3

    const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
    const trim = (text) => text.replace(/\.?0+$/, '')

    /** 1280 → 1.28K，196271 → 196.3K，54605821 → 54.61M。
        token 的 10^9 用 B（billion），不是字节的 G。 */
    const fmtToken = (value) => {
      const size = num(value)
      if (size >= 1e9) return trim((size / 1e9).toFixed(2)) + 'B'
      if (size >= 1e6) return trim((size / 1e6).toFixed(2)) + 'M'
      if (size >= 1e3) return trim((size / 1e3).toFixed(1)) + 'K'
      return String(Math.round(size))
    }

    /** 命中率 = cacheRead / (input + cacheRead + cacheWrite)。 */
    const hitRate = (row) => {
      const hit = num(row?.cacheRead)
      const miss = num(row?.input) + num(row?.cacheWrite)
      const total = hit + miss
      return total > 0 ? ((hit / total) * 100).toFixed(2) + '%' : '0.00%'
    }

    /** 2026-11-17 → 26-11-17。 */
    const shortDate = (date) => String(date).length === 10 ? String(date).slice(2) : String(date)

    const todayKey = () => {
      const date = new Date()
      const pad = (value) => String(value).padStart(2, '0')
      return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
    }

    /** 四分位分档：只有活跃日参与，档位 1..4；0 用量单独一档。 */
    const makeLevels = (values) => {
      const active = values.filter((value) => value > 0).sort((left, right) => left - right)
      if (active.length === 0) return () => 0
      const at = (ratio) => active[Math.min(active.length - 1, Math.floor(active.length * ratio))]
      const q1 = at(0.25)
      const q2 = at(0.5)
      const q3 = at(0.75)
      return (value) => {
        if (!(value > 0)) return 0
        if (value >= q3) return 4
        if (value >= q2) return 3
        if (value >= q1) return 2
        return 1
      }
    }

    const normalizeHeatmap = (raw) => {
      const source = raw && typeof raw === 'object' ? raw : {}
      const days = Array.isArray(source.days) ? source.days : []
      const totals = source.totals && typeof source.totals === 'object' ? source.totals : null
      const history = source.history && typeof source.history === 'object' ? source.history : null
      return {
        startDate: typeof source.startDate === 'string' ? source.startDate : '',
        endDate: typeof source.endDate === 'string' ? source.endDate : '',
        max: num(source.max),
        total: num(source.total),
        history: history === null ? null : {
          available: history.available === true,
          coverageTo: history.coverage && typeof history.coverage.to === 'string' ? history.coverage.to : '',
        },
        totals: totals === null ? null : {
          total: num(totals.total),
          input: num(totals.input),
          output: num(totals.output),
          cacheRead: num(totals.cacheRead),
          cacheWrite: num(totals.cacheWrite),
        },
        days: days
          .map((day) => ({
            date: typeof day?.date === 'string' ? day.date : '',
            total: num(day?.total),
            calls: num(day?.calls),
            input: num(day?.input),
            output: num(day?.output),
            cacheRead: num(day?.cacheRead),
            cacheWrite: num(day?.cacheWrite),
            approx: day?.approx === true,
          }))
          .filter((day) => day.date),
      }
    }

    const mount = (ui) => {
      function HeatmapPanel(props) {
        /* 宽度必须实测：props.width 与实际渲染宽度不等，按它算格子会多出一列，被祖先 overflow 裁掉。 */
        const hostRef = React.useRef(null)
        const [boxWidth, setBoxWidth] = React.useState(0)
        React.useEffect(() => {
          const el = hostRef.current
          if (!el) return undefined
          const read = () => {
            const parent = el.parentElement
            const width = (parent && parent.clientWidth) || el.clientWidth || 0
            setBoxWidth((prev) => (Math.abs(prev - width) > 1 ? width : prev))
          }
          read()
          if (typeof ResizeObserver !== 'function') return undefined
          const ro = new ResizeObserver(read)
          ro.observe(el)
          if (el.parentElement) ro.observe(el.parentElement)
          return () => ro.disconnect()
        }, [])
        const contentWidth = Math.max(0, (boxWidth || Math.round((num(props.width) || 0) * 0.95)) - 28)
        const tz = (() => {
          try {
            return Intl.DateTimeFormat().resolvedOptions().timeZone || ''
          } catch {
            return ''
          }
        })()
        const [state, setState] = React.useState({ status: 'loading', data: null, error: null })
        const [tip, setTip] = React.useState(null)
        const tipRef = React.useRef(null)
        const [tipBox, setTipBox] = React.useState(null)
        const useLayoutEffect = React.useLayoutEffect || React.useEffect

        React.useEffect(() => {
          let alive = true
          ui.call('getHeatmap', [tz ? { tz } : {}]).then((value) => {
            if (alive) setState({ status: 'ok', data: normalizeHeatmap(value), error: null })
          }).catch((error) => {
            if (alive) setState({ status: 'error', data: null, error: error && error.message ? error.message : String(error) })
          })
          return () => { alive = false }
        }, [tz])

        /* 小卡片跟着光标右下角，不压在格子上；贴边时自动翻转，量的是真实尺寸。 */
        useLayoutEffect(() => {
          if (!tip) { setTipBox(null); return }
          const node = tipRef.current
          const vw = (typeof window === 'undefined' ? 1024 : window.innerWidth)
          const vh = (typeof window === 'undefined' ? 768 : window.innerHeight)
          const w = node ? node.offsetWidth : 152
          const hgt = node ? node.offsetHeight : 96
          const pad = 8
          const dx = 14
          const dy = 18
          let left = tip.x + dx
          let top = tip.y + dy
          if (left + w > vw - pad) left = Math.max(pad, tip.x - w - dx)
          if (top + hgt > vh - pad) top = Math.max(pad, tip.y - hgt - dy)
          setTipBox({ left, top })
        }, [tip])

        if (state.status === 'error') return h('div', { className: 'mu-heat-inner' }, h('p', { className: 'mu-error' }, '热力图加载失败：' + state.error))
        if (state.status !== 'ok') return null

        const data = state.data
        const days = data.days
        const historyOn = Boolean(data.history && data.history.available)
        const live = days.some((day) => day.total > 0)
        /* 没有实时数据、也没有历史账本，才显示空态；文案是“暂无”，不是报错。 */
        if (!live && !historyOn) return h('div', { className: 'mu-heat-inner' }, h('p', { className: 'mu-heat-empty' }, '暂无用量记录'))
        if (days.length === 0) return null

        /* 首列补齐到周日；尾列补齐到整周，列边界才对得上星期。
           短边锁死：7 行 × 11px + 6 × 3px gap = 95px，高度不随容器变。
           长边只决定「显示多少周」——从最新的一周往回取，多出来的老数据不画（不是裁掉，是不参与布局）。 */
        const firstDow = new Date(days[0].date + 'T00:00:00').getDay()
        const lead = Number.isFinite(firstDow) ? firstDow : 0
        const slots = new Array(lead).fill(null).concat(days)
        while (slots.length % 7 !== 0) slots.push(null)
        const totalWeeks = slots.length / 7
        const fitWeeks = Math.max(1, Math.floor((contentWidth + GAP) / (CELL_MAX + GAP)))
        const weeks = Math.max(1, Math.min(totalWeeks, fitWeeks))
        const from = (totalWeeks - weeks) * 7
        const levelOf = makeLevels(days.map((day) => day.total))
        const today = todayKey()

        const show = (day, event) => {
          setTip({ day, x: event.clientX, y: event.clientY })
        }

        const cells = slots.slice(from).map((day, index) => {
          if (!day) return h('div', { key: 'e' + index, className: 'mu-hc mu-hc-empty', 'aria-hidden': 'true' })
          const future = day.date > today
          const level = future ? -1 : levelOf(day.total)
          const on = day.total > 0
          const approx = day.approx === true
          const enter = on ? (event) => show(day, event) : undefined
          return h('div', {
            key: day.date + index,
          className: 'mu-hc' + (future ? ' mu-hc-future' : ' mu-hc-' + level) + (on ? ' mu-hc-on' : ''),
            role: 'img',
          'aria-label': shortDate(day.date) + (on ? ' ' + fmtToken(day.total) + ' token' : ' 无用量'),
            onMouseEnter: enter,
            onMouseLeave: on ? () => setTip(null) : undefined,
          })
        })

        const tipNode = tip ? h('div', {
          ref: tipRef,
          className: 'mu-tip mu-tip-on',
          role: 'tooltip',
          style: tipBox
            ? { left: tipBox.left + 'px', top: tipBox.top + 'px' }
            : { left: '-9999px', top: '0px', opacity: 0 },
        },
        h('div', { className: 'mu-tip-d' }, shortDate(tip.day.date)),
        h('div', { className: 'mu-tip-v' }, fmtToken(tip.day.total) + ' token'),
        h('div', { className: 'mu-tip-h' }, hitRate(tip.day) + ' 命中率'),
        h('div', { className: 'mu-tip-sep' }, '总计'),
        h('div', { className: 'mu-tip-v' }, fmtToken(data.totals ? data.totals.total : data.total) + ' token'),
        h('div', { className: 'mu-tip-h' }, hitRate(data.totals) + ' 命中率')) : null
        return h('div', {
          ref: hostRef,
          className: 'mu-heat-inner',
          style: { '--mu-cell': CELL_MAX + 'px', '--mu-gap': GAP + 'px', '--mu-weeks': String(weeks) },
        },
        h('div', { className: 'mu-heat-cells' }, cells),
        tipNode)
      }

      return HeatmapPanel
    }

    return { mount }
      },
      'session-usage': (require) => {
    const React = require('react')
    const h = React.createElement

    const tokens = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0).toLocaleString('zh-CN')
    const ROWS = [['input', '输入'], ['output', '输出'], ['cacheRead', '缓存读取'], ['cacheWrite', '缓存写入']]

    const mount = (ui) => {
      function SessionUsagePanel(props) {
        const [state, setState] = React.useState({ status: 'loading', usage: null, error: null })
        const [tick, setTick] = React.useState(0)

        React.useEffect(() => {
          let alive = true
          setState({ status: 'loading', usage: null, error: null })
          ui.call('getSessionUsage', [{ sessionId: props.sessionId || '' }]).then((value) => {
            if (alive) setState({ status: 'ok', usage: ui.normalizeUsage(value, props.sessionId), error: null })
          }).catch((error) => {
            if (alive) setState({ status: 'error', usage: null, error: error && error.message ? error.message : String(error) })
          })
          return () => { alive = false }
        }, [props.sessionId, tick])

        const header = h('p', { className: 'mu-title' },
          h('span', null, '本会话 Token 总量'),
          h('span', { className: 'mu-actions' },
            h('button', { type: 'button', className: 'mu-link', onClick: () => setTick(tick + 1) }, '刷新'),
            h('button', { type: 'button', className: 'mu-link', onClick: props.onClose }, '关闭')))

        if (state.status === 'loading') {
          return h('div', null, header, h('p', { className: 'mu-note' }, '统计中…'))
        }
        if (state.status === 'error') {
          return h('div', null, header,
            h('p', { className: 'mu-error' }, '读取失败：' + state.error),
            h('p', { className: 'mu-note' }, '宿主 RPC 未实现或参数不匹配（dev-4: meruUsage/getSessionUsage）。'))
        }

        const usage = state.usage || ui.normalizeUsage(null, props.sessionId)
        const rows = ROWS.map((row) => h('tr', { key: row[0] },
          h('th', { scope: 'row' }, row[1]),
          h('td', null, tokens(usage[row[0]]))))
        return h('div', null, header,
          h('table', { className: 'mu-table' },
            h('tbody', null,
              rows,
              h('tr', { className: 'mu-sum' },
                h('th', { scope: 'row' }, '合计'),
                h('td', { 'data-mu-total': String(usage.total) }, tokens(usage.total))))),
          h('p', { className: 'mu-note' }, '调用次数 ' + tokens(usage.calls) + ' · 含缓存读写 · 单位：token'),
          h('p', { className: 'mu-note' }, '以上一轮对话结束时为准，可点「刷新」重新统计。'))
      }
      return SessionUsagePanel
    }

    return { mount }
      },
    }

    /* 页头那颗职位胶囊的纯函数写在 usage 那半边（座位在它那里），这里把它们
       转存到本模块的出口，测试用 vm 载入真 client.js 就能打到发出去的那份代码。 */
    const __usageExports = (() => { try { return __usageShell(__usageRequire) } catch (error) { return {} } })()
    module.exports.positionSwitch = __usageExports.positionSwitch
  module.exports.presetSwitch = __usageExports.presetSwitch

  /* The capsule component is defined inside __usageShell, but the seat registration in
     mountSeats() runs out here. Reaching it through that module's exports is the point:
     a bare `PresetSwitch` in this scope is an unresolved identifier, the registration
     throws inside install()'s try/catch, and the seat silently stays empty. */
  const PresetCapsule = __usageExports.PresetSwitch
    /* Exported so a test can assert the seat registration carries a component: the 3.32.x
       regression was a component reference that resolved to nothing, which no test
       noticed because only the pure helpers were ever checked. */
    module.exports.PresetCapsule = PresetCapsule

  /* 胶囊的样式表跟胶囊本身一起写在 usage 那半边，但 apply() 在外层。这两个转发函数
     让 <style> 仍然只有一个主人，不在外层再抄一份 CSS。 */
  const presetShell = (__usageExports && __usageExports.presetSwitch) || {}
  const installPresetStyles = () => {
    if (typeof presetShell.installStyles === 'function') presetShell.installStyles()
  }
  const dropPresetStyles = () => {
    if (typeof presetShell.dropStyles === 'function') presetShell.dropStyles()
  }

    function __usageRequire(id) { return require(id) }
    __usageRequire.async = (spec) => {
      const name = String(spec).replace(/^\.\/client\./u, '').replace(/\.js$/u, '')
      const factory = __usagePages[name]
      if (!factory) return Promise.reject(new Error('usage page missing: ' + name))
      try { return Promise.resolve(factory(__usageRequire)) } catch (error) { return Promise.reject(error) }
    }

    /* Which state the temporary-session capsule shows, and why it may be read-only.
       Pure by design: exported (see below) so the rules can be pinned without a DOM. */
    function capsuleStateOf(session, isTemp) {
      const id = session && typeof session.sessionId === 'string' ? session.sessionId : ''
      const temp = isTemp === true
      const label = temp ? '临时会话' : '永久会话'
      if (id === '') return { id: '', temp, label, disabled: true, reason: '没有正在显示的会话' }
      /* Archived is not part of the conversation snapshot; the Host hides archived
         Sessions from every list, so a visible one normally cannot be archived. The
         flags below are the defensive read for a stale or a removed snapshot. */
      if (session.archived === true || session.archivedAt != null) {
        return { id, temp, label, disabled: true, reason: '会话已归档，不能再改清理策略' }
      }
      if (session.removed === true) {
        return { id, temp, label, disabled: true, reason: '会话已不在当前窗口，不能再改清理策略' }
      }
      if (session.subagent != null) {
        return { id, temp, label, disabled: true, reason: '子会话只读，不能改清理策略' }
      }
      return { id, temp, label, disabled: false, reason: '' }
    }
    module.exports.capsuleState = capsuleStateOf

    /* ───────────────────────── speech rules (3.21.0) ─────────────────────────
       The four decisions the player makes, kept free of the DOM so the shipped
       code can be pinned by tests: which priority a source gets, whether a
       newcomer may cut what is playing, what to do with the clip that is playing
       right now, and how a long answer becomes one sayable sentence. */
    const SPEECH_PRIORITY = Object.freeze({ urgent: 1, tool: 2, button: 2.5, auto: 3 })

    /** Lower number wins. `urgent` from `mps_speak` is 1, the play button 2.5. */
    function speechPriorityOf(source, urgent) {
      if (urgent === true || source === 'urgent') return SPEECH_PRIORITY.urgent
      if (source === 'button') return SPEECH_PRIORITY.button
      if (source === 'auto') return SPEECH_PRIORITY.auto
      return SPEECH_PRIORITY.tool
    }

    /* A newcomer may only cut the clip when it is strictly more important:
       equal priority waits its turn, so two auto-plays never fight.

       3.21.8: a click is the one exception. Pressing play on another message is
       the user's own hand — it must end what is playing now, including another
       click, without waiting for a silence valley or a 2 s window. */
    function speechCanInterrupt(playingPriority, incomingPriority, incomingSource) {
      if (incomingSource === 'button') return typeof playingPriority === 'number'
      return typeof playingPriority === 'number'
        && typeof incomingPriority === 'number'
        && incomingPriority < playingPriority
    }

    /** RMS amplitude → dBFS; silence is the floor, not a number near zero. */
    function speechDbfs(rms) {
      return rms <= 0 ? -120 : 20 * Math.log10(rms)
    }

    /**
     * `cut` only ever fires on a real silence valley — cutting over speech is
     * worse than waiting; when the window runs out, `fade` still ends it.
     */
    function speechPlanInterrupt({ playingPriority, incomingPriority, samples, elapsedMs, windowMs, silenceDb, consecutive = 3 }) {
      if (speechCanInterrupt(playingPriority, incomingPriority) !== true) return 'reject'
      const recent = Array.isArray(samples) ? samples.slice(-consecutive) : []
      const quiet = recent.length === consecutive && recent.every((value) => speechDbfs(value) < silenceDb)
      if (quiet) return 'cut'
      if (typeof elapsedMs === 'number' && typeof windowMs === 'number' && elapsedMs >= windowMs) return 'fade'
      return 'wait'
    }

    /** One sayable sentence out of a long answer: drop code, links and markup. */
    function speechPickShortReport(text, maxChars = 300) {
      const flat = String(text ?? '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/`[^`]*`/g, ' ')
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/https?:\/\/\S+/g, ' ')
        .replace(/[#>*_~|-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (flat === '') return ''
      const sentence = flat.split(/(?<=[。！？.!?])\s*/)[0] ?? flat
      const chars = Array.from(sentence)
      return chars.length <= maxChars ? sentence : `${chars.slice(0, maxChars).join('')}…`
    }

    /**
     * The one clip worth playing out of a batch of "new answers" (3.21.3).
     *
     * A page that was closed while five Sessions answered must say the newest
     * thing once; replaying the other four is the backlog the design forbids.
     * Returns the newest item, or `undefined` for an empty batch.
     */
    function speechNewestOf(items) {
      if (!Array.isArray(items) || items.length === 0) return undefined
      let newest
      for (const item of items) {
        if (item === null || typeof item !== 'object') continue
        const at = typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : 0
        if (newest === undefined || at > newest.at) newest = { ...item, at }
      }
      return newest
    }

    /**
     * Cache key for one synthesized clip (3.21.3).
     *
     * The same answer is spoken with one voice and one model, so those three
     * facts identify the audio exactly. The key never lands on disk and never
     * contains the text — only its identity.
     */
    /* Move `key` to the front of the cache and return whatever fell off the back.
   Kept here, at factory scope, so the test can exercise the same eviction the
   player uses without mounting a browser (3.21.3). */
function speechClipStore(cache, key, url, limit) {
  cache.delete(key)
  cache.set(key, url)
  const evicted = []
  while (cache.size > limit) {
    const oldest = cache.keys().next().value
    evicted.push(cache.get(oldest))
    cache.delete(oldest)
  }
  return evicted
}

/* One assistant message's spoken text, read straight out of the running Session:
   the page subscribes to its own events, so the sentence the user is pointing at
   is in memory already. Only the text blocks count — reasoning is not read aloud,
   and a step that only called tools has nothing to say. */
function speechTextFromEntries(entries, messageId) {
  if (!Array.isArray(entries) || messageId === undefined || messageId === null) return ''
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    const event = entry && entry.type === 'event' ? entry.event : undefined
    if (!event || event.type !== 'assistant/message') continue
    const message = event.data ? event.data.message : undefined
    if (!message || String(message.id) !== String(messageId)) continue
    const blocks = Array.isArray(message.content) ? message.content : []
    return blocks
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim()
  }
  return ''
}

/* What one click should do next. The slot hands over a `messageId`, and since
   3.21.4 a Session id as well — but neither is proof that the ledger can read
   that sentence back: the message id belongs to the Chat projection, the text
   belongs to the ledger, and when the two disagree the first read comes back
   empty. An empty read is not the end of the story, it is the cue to ask the
   owner route which Session actually holds that message, and only a second empty
   read is a real "nothing to say" (which the button then says out loud instead
   of spinning and going quiet). */
function speechFetchPlan({ session, hasText, ownerTried }) {
  if (hasText === true) return 'play'
  if (ownerTried === true) return 'fail'
  return 'owner'
}

function speechCacheKey(messageId, voice, model) {
      const id = messageId === undefined || messageId === null ? '' : String(messageId)
      const say = typeof voice === 'string' ? voice : ''
      const engine = typeof model === 'string' ? model : ''
      return `${id}\u0000${say}\u0000${engine}`
    }

    module.exports.speech = Object.freeze({
      priorityOf: speechPriorityOf,
      canInterrupt: speechCanInterrupt,
      planInterrupt: speechPlanInterrupt,
      pickShortReport: speechPickShortReport,
      newestOf: speechNewestOf,
      textFromEntries: speechTextFromEntries,
    clipStore: speechClipStore,
      cacheKey: speechCacheKey,
      fetchPlan: speechFetchPlan,
      PRIORITY: SPEECH_PRIORITY,
    })

    /* `hotness` used to live here, computed from Chat snapshot fields. The
       snapshot's node shape is the Host's business and the fields it read
       (`author`, `at`) were never on it, so the verdict was always "no-time".
       It now comes from the ledger (lib/chief/transcript.js) over
       `GET /meru-speak/hot`, and the browser only reads the boolean. */
    /* 消息正文的取数：从 MessagesPage 里拎出来，好在没有 DOM 的情况下也能跑通
       「点开 → 正文落地」。两件事都是踩过的坑，别再改回去：
         · 依赖只能是 messageId。整份 picked 每次 setPicked 都会换新对象，
           依赖它会在取数回来之前把 effect 拆掉，抽屉永远停在「读取正文…」；
         · 迟到的答案属于另一个 id 时必须丢掉，不许覆盖当前抽屉。 */
    function messageBodyDeps(picked) {
      return [picked && picked.messageId]
    }

    function messageBodyLoad(pickedId, read, setPicked) {
      let alive = true
      read(pickedId).then((next) => {
        if (!alive) return
        setPicked((current) => {
          if (!current || current.messageId !== pickedId) return current
          if (next.status === 'ok') return { ...current, loading: false, body: next.data.text, bodyOk: true }
          return { ...current, loading: false, body: '', bodyOk: false, bodyError: next.reason || next.error }
        })
      })
      return () => { alive = false }
    }

    module.exports.messageBodyDeps = messageBodyDeps
    module.exports.messageBodyLoad = messageBodyLoad

    /* 3.14.0: 任务看板的两件事各归各位——页签决定看哪一半，筛选条决定看多久。
       一条筛选条同时装状态与时间，不另起一排：两排并列控件在窄侧栏里会挤成三行。 */
    const TASK_BOARD_WINDOWS = [
      { key: 'today', label: '今天' },
      { key: 'day', label: '近一天' },
      { key: 'three', label: '近三天' },
      { key: 'week', label: '近一周' },
      { key: 'all', label: '全部' },
    ]
    const TASK_BOARD_CLOSED = ['done', 'dropped']
    const taskBoardText = (value) => (value == null ? '' : typeof value === 'string' ? value : String(value))
    const taskBoardIsClosed = (task) => TASK_BOARD_CLOSED.indexOf(taskBoardText(task && task.status)) >= 0
    /* 「今天」是本地零点，「近一天」是滚动 24 小时——两者不是同一件事，别合并。 */
    const taskBoardWindowStart = (windowKey, now) => {
      const day = 24 * 60 * 60 * 1000
      if (windowKey === 'day') return now - day
      if (windowKey === 'three') return now - 3 * day
      if (windowKey === 'week') return now - 7 * day
      if (windowKey === 'today') {
        const midnight = new Date(now)
        midnight.setHours(0, 0, 0, 0)
        return midnight.getTime()
      }
      return 0
    }
    /* 已完成/已放弃按关闭时间算（没有就退回更新时间），未完成按最后更新时间算。
       时间戳缺失一律保留——宁可多显示一张卡，也不因为缺字段把任务藏起来。 */
    const taskBoardFilter = (tasks, options) => {
      const list = Array.isArray(tasks) ? tasks : []
      const tab = options && options.tab === 'closed' ? 'closed' : 'active'
      const status = taskBoardText(options && options.status) || 'all'
      const now = Number(options && options.now) > 0 ? Number(options.now) : Date.now()
      const since = taskBoardWindowStart(taskBoardText(options && options.window) || 'all', now)
      return list.filter((task) => {
        const closed = taskBoardIsClosed(task)
        if (tab === 'closed' ? !closed : closed) return false
        if (status !== 'all' && taskBoardText(task && task.status) !== status) return false
        if (since <= 0) return true
        const closedAt = Number(task && task.closedAt)
        const updatedAt = Number(task && task.updatedAt)
        const stamp = closed && Number.isFinite(closedAt) && closedAt > 0 ? closedAt : updatedAt
        return !Number.isFinite(stamp) || stamp <= 0 ? true : stamp >= since
      })
    }

    module.exports.taskBoardFilter = taskBoardFilter
    module.exports.TASK_BOARD_WINDOWS = TASK_BOARD_WINDOWS

  /* 3.31.1 — follow the Session that just spoke.
     `mps_speak` writes <DSH_HOME>/dsh-meru/focus.json on the Host; this is the
     only reader. It does one thing: switch the left column to that Session. No
     flash, no dialog, no window layering, and it never asks whether the user is
     typing — a spoken line is the user asking to be taken there.
     A hidden tab skips its beats so a background page cannot steal the view back,
     and anything unreadable is silence, not an error the user has to see. */
  const FOCUS_POLL_MS = 1500
  const FOCUS_FRESH_MS = 60000

  const focusFromBody = (body) => {
    const focus = body && typeof body === 'object' ? body.focus : null
    if (!focus || typeof focus !== 'object') return null
    if (typeof focus.sessionId !== 'string' || focus.sessionId === '') return null
    if (typeof focus.at !== 'number' || !Number.isFinite(focus.at)) return null
    return { sessionId: focus.sessionId, at: focus.at }
  }

  /* One beat of the poll, with every outside thing injected so a test can drive
     it: no timer, no real fetch, no real window. Returns the new watermark. */
  const focusStep = async ({ fetchImpl, openSession, now, visibility, lastAt }) => {
    if (visibility !== 'visible') return { opened: false, lastAt }
    let body
    try {
      const response = await fetchImpl('/dsh-zhou/focus', { cache: 'no-store' })
      body = response && response.ok === true ? await response.json() : null
    } catch (error) {
      console.warn('dsh-zhou: focus poll failed', error)
      return { opened: false, lastAt }
    }
    const focus = focusFromBody(body)
    if (!focus) return { opened: false, lastAt }
    if (focus.at <= lastAt) return { opened: false, lastAt }
    if (now - focus.at > FOCUS_FRESH_MS) return { opened: false, lastAt }
    if (typeof openSession !== 'function') return { opened: false, lastAt }
    openSession(focus.sessionId)
    return { opened: true, lastAt: focus.at }
  }

  module.exports.focus = Object.freeze({ FOCUS_POLL_MS, FOCUS_FRESH_MS, focusFromBody, focusStep })

  /* 3.34.8 — 弹一个 emoji。
     `mps_emoji` 把 pop 丢进 Host 的邮箱（`lib/chief/emoji.js`），这半边轮询
     `GET /dsh-zhou/emoji` 取走，画在一层全屏覆盖层上。层本身
     `pointer-events: none`，只有 emoji 自己把指针收回来 —— 用户要点的按钮
     一个都不能被挡。
     同屏最多 37 个，其余排队（上限 111）；再多的丢掉，丢了多少由 Host 的
     回执负责报。没有 canvas、没有粒子、没有声音：弹入 + 轻微上浮，900ms 内
     淡出，同屏多个各算各的计时。 */
  const EMOJI_POLL_MS = 1500
  const EMOJI_FRESH_MS = 30000
  const EMOJI_ON_SCREEN = 37
  const EMOJI_CARRY = 111
  const EMOJI_LIFE_MS = 900
  const EMOJI_SIZE = 56
  const EMOJI_EDGE = 0.05
  /* 关键帧末段把整只往上带 26px，这 26px 要从可落点里先扣掉。 */
  const EMOJI_RISE = 26

  /* MeruEmojiPop —— 外部组件原样内联（零依赖、Shadow DOM 隔离）。
     每弹一次新建一个实例：库的 host/画布/粒子状态都在闭包里，实例之间互不干扰；
     唯一删掉的一行是它自带的 window resize 监听（实例用完即弃，监听没人摘）。 */
  const meruEmojiPopFactory = (global) => {
  'use strict';

  let hostEl = null;
  let shadow = null;
  let audioCtx = null;
  let hoverTimer = null;
  let exitTimer = null;
  let cleanupTimer = null;

  const sampleCanvas = document.createElement('canvas');
  sampleCanvas.width = 32;
  sampleCanvas.height = 32;
  const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });

  function extractEmojiTheme(emoji) {
    sampleCtx.clearRect(0, 0, 32, 32);
    sampleCtx.font = '26px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
    sampleCtx.textAlign = 'center';
    sampleCtx.textBaseline = 'middle';
    sampleCtx.fillText(emoji, 16, 17);

    const data = sampleCtx.getImageData(0, 0, 32, 32).data;
    const buckets = new Map();

    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 140) continue;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const max = Math.max(r, g, b), min = Math.min(r, g, b);
      const sat = max === 0 ? 0 : (max - min) / max;
      if (max < 45 || (sat < 0.18 && max > 220)) continue;
      const key = `${Math.round(r / 32) * 32},${Math.round(g / 32) * 32},${Math.round(b / 32) * 32}`;
      const w = 1 + sat * 2.5;
      const prev = buckets.get(key) || { r: 0, g: 0, b: 0, w: 0 };
      prev.r += r * w; prev.g += g * w; prev.b += b * w; prev.w += w;
      buckets.set(key, prev);
    }

    const sorted = [...buckets.values()]
      .sort((a, b) => b.w - a.w)
      .slice(0, 4)
      .map(c => [Math.round(c.r / c.w), Math.round(c.g / c.w), Math.round(c.b / c.w)]);

    if (!sorted.length) {
      return {
        glow: 'rgba(253, 224, 71, 0.58)',
        ring1: '#fde047',
        ring2: '#38bdf8',
        palette: ['#fde047', '#38bdf8', '#ffffff']
      };
    }

    const [r1, g1, b1] = sorted[0];
    const [r2, g2, b2] = sorted[1] || [Math.min(255, r1 + 55), Math.min(255, g1 + 55), Math.min(255, b1 + 55)];
    const palette = sorted.map(([r, g, b]) => `rgb(${r},${g},${b})`);
    palette.push('#ffffff', '#fef08a');

    return {
      glow: `rgba(${r1}, ${g1}, ${b1}, 0.62)`,
      ring1: `rgb(${r1}, ${g1}, ${b1})`,
      ring2: `rgb(${r2}, ${g2}, ${b2})`,
      palette
    };
  }

  function playSound() {
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      const now = audioCtx.currentTime;

      const whoosh = audioCtx.createOscillator();
      const wg = audioCtx.createGain();
      whoosh.type = 'sine';
      whoosh.frequency.setValueAtTime(320, now);
      whoosh.frequency.exponentialRampToValueAtTime(980, now + 0.12);
      wg.gain.setValueAtTime(0.001, now);
      wg.gain.linearRampToValueAtTime(0.14, now + 0.02);
      wg.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
      whoosh.connect(wg); wg.connect(audioCtx.destination);
      whoosh.start(now); whoosh.stop(now + 0.18);

      [1318.5, 1975.5].forEach((freq, i) => {
        const osc = audioCtx.createOscillator();
        const g = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + 0.14 + i * 0.045);
        g.gain.setValueAtTime(0.001, now + 0.14 + i * 0.045);
        g.gain.exponentialRampToValueAtTime(i === 0 ? 0.16 : 0.12, now + 0.155 + i * 0.045);
        g.gain.exponentialRampToValueAtTime(0.001, now + 0.68 + i * 0.045);
        osc.connect(g); g.connect(audioCtx.destination);
        osc.start(now + 0.14 + i * 0.045);
        osc.stop(now + 0.72 + i * 0.045);
      });
    } catch (_) {}
  }

  let canvas, ctx, heroWrap, coinSlices;
  let particles = [];
  let rings = [];
  let rafId = null;

  function ensureHost() {
    if (hostEl) return;
    hostEl = document.createElement('div');
    hostEl.id = 'meru-emoji-pop-root';
    hostEl.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    document.body.appendChild(hostEl);
    shadow = hostEl.attachShadow({ mode: 'open' });

    shadow.innerHTML = `
      <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        .mep-canvas { position: fixed; inset: 0; width: 100%; height: 100%; pointer-events: none; z-index: 2; }
        .mep-stage {
          position: fixed; inset: 0; display: grid; place-items: center;
          perspective: 900px; pointer-events: none; z-index: 1;
        }
        .mep-hero {
          position: relative; display: grid; place-items: center;
          transform-style: preserve-3d; opacity: 0; pointer-events: none;
        }
        .mep-glow {
          position: absolute; width: 175px; height: 175px; border-radius: 50%;
          background: radial-gradient(circle, var(--glow-color, rgba(251,191,36,0.55)) 0%, transparent 68%);
          filter: blur(20px); opacity: 0.75; transform: translateZ(-24px); pointer-events: none;
        }
        .mep-coin {
          position: relative; width: 160px; height: 160px;
          display: grid; place-items: center; transform-style: preserve-3d;
        }
        .mep-slice {
          position: absolute; font-size: 142px; line-height: 1; user-select: none; pointer-events: none;
          font-family: "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif;
        }
        .mep-slice.mid { filter: brightness(0.48) contrast(1.25) saturate(1.1); }
        .mep-slice.front { transform: translateZ(6px); filter: drop-shadow(0 0 18px var(--glow-color, rgba(251,191,36,0.55))); }
        .mep-slice.back { transform: translateZ(-6px); filter: brightness(0.82); }
        .mep-hero.enter { opacity: 1; animation: mepEnter 0.58s cubic-bezier(0.22, 1, 0.36, 1) forwards; }
        .mep-hero.hover { opacity: 1; animation: mepBreathe 1.15s ease-in-out infinite; }
        .mep-hero.exit { animation: mepExit 0.42s cubic-bezier(0.55, 0.06, 0.68, 0.19) forwards; }
        @keyframes mepEnter {
          0%   { opacity: 0; transform: scale(0.08) rotate(-24deg) translateY(36px); }
          38%  { opacity: 1; transform: scale(1.32, 0.82) rotate(10deg) translateY(-12px); }
          58%  { transform: scale(0.88, 1.16) rotate(-6deg) translateY(5px); }
          78%  { transform: scale(1.06, 0.95) rotate(3deg) translateY(-2px); }
          100% { opacity: 1; transform: scale(1, 1) rotate(0deg) translateY(0); }
        }
        @keyframes mepBreathe {
          0%, 100% { transform: translateY(0px) scale(1); }
          50%      { transform: translateY(-7px) scale(1.06); }
        }
        @keyframes mepExit {
          0%   { opacity: 1; transform: translateY(0px) scale(1) rotateY(0deg) rotateX(0deg); }
          100% { opacity: 0; transform: translateY(-26px) scale(0.18) rotateY(360deg) rotateX(-18deg); }
        }
      </style>
      <canvas class="mep-canvas"></canvas>
      <div class="mep-stage">
        <div class="mep-hero">
          <div class="mep-glow"></div>
          <div class="mep-coin">
            <span class="mep-slice back"></span>
            <span class="mep-slice mid" style="transform:translateZ(-4px)"></span>
            <span class="mep-slice mid" style="transform:translateZ(-2px)"></span>
            <span class="mep-slice mid" style="transform:translateZ(0px)"></span>
            <span class="mep-slice mid" style="transform:translateZ(2px)"></span>
            <span class="mep-slice mid" style="transform:translateZ(4px)"></span>
            <span class="mep-slice front"></span>
          </div>
        </div>
      </div>
    `;

    canvas = shadow.querySelector('.mep-canvas');
    ctx = canvas.getContext('2d');
    heroWrap = shadow.querySelector('.mep-hero');
    coinSlices = shadow.querySelectorAll('.mep-slice');

    const resize = () => {
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;
    };
    resize();
  }

  function spawnExplosion(theme, cx, cy, scale) {
    rings.push({ x: cx, y: cy, r: 18, maxR: 230 * scale, alpha: 0.92, width: 5.5, color: theme.ring1 });
    setTimeout(() => {
      rings.push({ x: cx, y: cy, r: 12, maxR: 300 * scale, alpha: 0.65, width: 2.8, color: theme.ring2 });
    }, 80);

    const total = Math.round(145 * scale);
    for (let i = 0; i < total; i++) {
      const angle = Math.random() * Math.PI * 2;
      const speed = (5 + Math.random() * 14.5) * scale;
      const roll = Math.random();
      let kind = 'spark';
      if (roll > 0.80) kind = 'shard';
      else if (roll > 0.45) kind = 'star';

      particles.push({
        x: cx + (Math.random() - 0.5) * 20,
        y: cy + (Math.random() - 0.5) * 20,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - (1.4 + Math.random() * 1.8),
        size: kind === 'star' ? (3.5 + Math.random() * 5.2) : (3 + Math.random() * 4.5),
        life: 1,
        decay: 0.015 + Math.random() * 0.014,
        color: theme.palette[Math.floor(Math.random() * theme.palette.length)],
        kind,
        rot: Math.random() * Math.PI * 2,
        vRot: (Math.random() - 0.5) * 0.28,
        tilt: Math.random() * Math.PI * 2,
        vTilt: 0.16 + Math.random() * 0.18
      });
    }
  }

  function drawStar(x, y, r, rot) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot);
    ctx.beginPath();
    ctx.moveTo(0, -r * 1.55);
    ctx.quadraticCurveTo(0, 0, r * 1.55, 0);
    ctx.quadraticCurveTo(0, 0, 0, r * 1.55);
    ctx.quadraticCurveTo(0, 0, -r * 1.55, 0);
    ctx.quadraticCurveTo(0, 0, 0, -r * 1.55);
    ctx.fill();
    ctx.restore();
  }

  function loop() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    rings = rings.filter(r => r.alpha > 0.02);
    for (const r of rings) {
      r.r += (r.maxR - r.r) * 0.16;
      r.alpha *= 0.86;
      ctx.save();
      ctx.globalAlpha = r.alpha;
      ctx.strokeStyle = r.color;
      ctx.lineWidth = r.width * r.alpha;
      ctx.beginPath();
      ctx.arc(r.x, r.y, r.r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    particles = particles.filter(p => p.life > 0);
    for (const p of particles) {
      p.x += p.vx;
      p.y += p.vy;
      p.vy += p.kind === 'spark' ? 0.12 : 0.20;
      p.vx *= 0.968;
      p.rot += p.vRot;
      p.tilt += p.vTilt;
      p.life -= p.decay;

      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, p.life * 1.35));
      if (p.kind === 'star') {
        ctx.fillStyle = p.color;
        drawStar(p.x, p.y, p.size, p.rot);
      } else if (p.kind === 'spark') {
        ctx.strokeStyle = p.color;
        ctx.lineWidth = 2.4;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x - p.vx * 2.1, p.y - p.vy * 2.1);
        ctx.stroke();
      } else {
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.scale(1, Math.cos(p.tilt));
        ctx.fillStyle = p.color;
        ctx.fillRect(-p.size * 0.65, -p.size * 0.35, p.size * 1.3, p.size * 0.7);
      }
      ctx.restore();
    }

    if (rings.length > 0 || particles.length > 0) {
      rafId = requestAnimationFrame(loop);
    } else {
      rafId = null;
    }
  }

  function show(input) {
    ensureHost();
    const cfg = typeof input === 'string'
      ? { emoji: input, duration: 1650, sound: true }
      : Object.assign({ emoji: '🔥', duration: 1650, sound: true }, input);

    clearTimeout(hoverTimer);
    clearTimeout(exitTimer);
    clearTimeout(cleanupTimer);

    const theme = extractEmojiTheme(cfg.emoji);
    coinSlices.forEach(el => { el.textContent = cfg.emoji; });
    heroWrap.style.setProperty('--glow-color', theme.glow);

    heroWrap.classList.remove('enter', 'hover', 'exit');
    void heroWrap.offsetWidth;

    const cx = window.innerWidth / 2;
    const cy = window.innerHeight / 2;

    heroWrap.classList.add('enter');
    if (cfg.sound) playSound();
    spawnExplosion(theme, cx, cy, 1.0);
    setTimeout(() => spawnExplosion(theme, cx, cy, 0.65), 140);
    if (!rafId) rafId = requestAnimationFrame(loop);

    hoverTimer = setTimeout(() => {
      heroWrap.classList.remove('enter');
      heroWrap.classList.add('hover');
    }, 580);

    exitTimer = setTimeout(() => {
      heroWrap.classList.remove('enter', 'hover');
      heroWrap.classList.add('exit');
    }, cfg.duration);
  }

  const MeruEmojiPop = { show };

    global.MeruEmojiPop = MeruEmojiPop
    return MeruEmojiPop
  }

  /* 回应里的每一项都过一遍类型：Host 只承诺 `emoji` 是字符串，其余字段缺了
     就当没有，绝不让一个坏字段把整批 pop 扔掉。 */
  const emojiFromBody = (body) => {
    const items = body && typeof body === 'object' && Array.isArray(body.items) ? body.items : []
    const out = []
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      if (typeof item.emoji !== 'string' || item.emoji === '') continue
      out.push({
        seq: typeof item.seq === 'number' && Number.isFinite(item.seq) ? item.seq : 0,
        sessionId: typeof item.sessionId === 'string' ? item.sessionId : '',
        emoji: item.emoji,
        at: typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : 0,
      })
    }
    return out
  }

  /* 落点：四周各留 5% 不占，再减掉 emoji 自己的尺寸，所以整只落在
     [5vw, 95vw - w] × [5vh, 95vh - h] 里，不贴边也不溢出。竖直方向还要多扣
     掉动画末段上浮的 EMOJI_RISE —— 动画会把整只往上带，不留出这段的话，最小
     的那些窗口里浮动中的 emoji 会越过 5% 线。窗口窄到两个 5% 加一个 emoji 都
     放不下时退回余量 0，宁可压边也不画到窗外。 */
  const emojiSpot = ({ width, height, size = EMOJI_SIZE, edge = EMOJI_EDGE, rise = EMOJI_RISE, random = Math.random }) => {
    const w = Number.isFinite(width) && width > 0 ? width : 0
    const h = Number.isFinite(height) && height > 0 ? height : 0
    const lift = Number.isFinite(rise) && rise > 0 ? rise : 0
    const spanX = w * (1 - 2 * edge) - size
    const roomY = h * (1 - 2 * edge) - size
    /* 余量本来就不够时不扣上浮：小窗口里再扣 26px 只会把落点推得更靠下。 */
    const useLift = roomY > lift ? lift : 0
    const spanY = roomY - useLift
    return {
      left: Math.round(w * edge + (spanX > 0 ? random() * spanX : 0)),
      top: Math.round(h * edge + useLift + (spanY > 0 ? random() * spanY : 0)),
    }
  }

  /* 一批 pop 进来，几个能立刻上屏、几个排队、几个只能丢。数字与 Host 邮箱
     同一套（37 / 111），只是从页面这一侧重新算一遍。 */
  const emojiPlan = ({ incoming, live = 0, waiting = 0, liveMax = EMOJI_ON_SCREEN, waitingMax = EMOJI_CARRY }) => {
    const total = Number.isFinite(incoming) && incoming > 0 ? Math.floor(incoming) : 0
    const start = Math.min(total, Math.max(0, liveMax - live))
    const rest = total - start
    const wait = Math.min(rest, Math.max(0, waitingMax - waiting))
    return { start, wait, drop: rest - wait }
  }

  /* 一拍轮询，外面的东西全部注入，好让测试驱动：没有定时器、没有真 fetch、
     没有真窗口。返回新的水位线。 */
  const emojiStep = async ({ fetchImpl, now, visibility, lastSeq = 0 }) => {
    if (visibility !== 'visible') return { entries: [], lastSeq }
    let body
    try {
      const response = await fetchImpl('/dsh-zhou/emoji', { cache: 'no-store' })
      body = response && response.ok === true ? await response.json() : null
    } catch (error) {
      console.warn('dsh-zhou: emoji poll failed', error)
      return { entries: [], lastSeq }
    }
    const all = emojiFromBody(body)
    const fresh = all.filter((entry) => entry.at === 0 || now - entry.at <= EMOJI_FRESH_MS)
    const seen = all.length > 0 ? all[all.length - 1].seq : lastSeq
    return { entries: fresh, lastSeq: seen }
  }

  module.exports.emoji = Object.freeze({
    EMOJI_POLL_MS,
    EMOJI_FRESH_MS,
    EMOJI_ON_SCREEN,
    EMOJI_CARRY,
    EMOJI_LIFE_MS,
    EMOJI_SIZE,
    EMOJI_EDGE,
    EMOJI_RISE,
    emojiFromBody,
    emojiSpot,
    emojiPlan,
    emojiStep,
  })

    module.exports.inject = ['slots', 'uiWorkspace', 'remote']
    module.exports.apply = (ctx) => {
      /* 3.31.1 — registered before every service check below: following the Session
         that just spoke depends on neither slots nor React nor the graph, so a page
         without them still gets switched. Polling belongs to the page, not to a
         component: the player is mounted per message, the page is not. */
      let focusLastAt = 0
      const focusTick = () => {
        let workspace
        try { workspace = ctx.get('uiWorkspace') } catch (error) { workspace = undefined }
        const open = workspace && typeof workspace.openSession === 'function'
          ? (sessionId) => { try { workspace.openSession(sessionId) } catch (error) { console.warn('dsh-zhou: openSession failed', error) } }
          : undefined
        focusStep({
          fetchImpl: (input, init) => fetch(input, init),
          openSession: open,
          now: Date.now(),
          visibility: document.visibilityState,
          lastAt: focusLastAt,
        }).then((next) => { focusLastAt = next.lastAt })
      }
      window.setInterval(focusTick, FOCUS_POLL_MS)

      /* ---------- 3.34.11 弹 emoji：渲染交给 MeruEmojiPop ---------- */
      const EMOJI_POP_SIZE = 160
      const EMOJI_SOUND = true

      const emojiLive = new Set()
      const emojiWaiting = []
      const emojiHits = new Map()

      /* 点一下就是"去这个会话"：走侧栏同一个门（`uiWorkspace.openSession`）。
       * 点到的正是当前会话时它是空操作，所以"点自己只重弹"不需要额外判断。 */
      const emojiOpenSession = (sessionId) => {
        if (typeof sessionId !== 'string' || sessionId === '') return
        let workspace
        try { workspace = ctx.get('uiWorkspace') } catch (error) { workspace = undefined }
        if (!workspace || typeof workspace.openSession !== 'function') return
        try { workspace.openSession(sessionId) } catch (error) { console.warn('dsh-zhou: openSession failed', error) }
      }

      const emojiDrain = () => {
        while (emojiLive.size < EMOJI_ON_SCREEN && emojiWaiting.length > 0) emojiSpawn(emojiWaiting.shift())
      }

      /* 摘掉一只：库的根节点和它上面那块透明点击层一起走。返回它是不是真在屏上 ——
         定时器和点击可能同时到，只有第一个算数，第二个不能再去补位一次。 */
      const emojiDrop = (root) => {
        if (!emojiLive.delete(root)) return false
        const hit = emojiHits.get(root)
        emojiHits.delete(root)
        if (hit && hit.parentNode) hit.parentNode.removeChild(hit)
        if (root && root.parentNode) root.parentNode.removeChild(root)
        return true
      }

      const emojiFinish = (root) => { if (emojiDrop(root)) emojiDrain() }

      const emojiSpawn = (entry) => {
        if (!entry || typeof entry.emoji !== 'string' || entry.emoji === '') return
        /* 37 是硬上限：任何一条路径（轮询、排队补位、点击重弹）都过这一关。 */
        if (emojiLive.size >= EMOJI_ON_SCREEN) { emojiWaiting.push(entry); return }
        if (!document.body) return
        const before = new Set(document.body.children)
        let api
        try {
          api = meruEmojiPopFactory(window)
          api.show({ emoji: entry.emoji, duration: EMOJI_LIFE_MS, sound: EMOJI_SOUND })
        } catch (error) {
          console.warn('dsh-zhou: emoji pop failed', error)
          return
        }
        const root = Array.from(document.body.children).find((node) => !before.has(node))
        if (!root) return

        /* 库把整台戏画在正中央：把舞台和粒子画布一起平移到随机落点，看起来就
           是"从那儿炸开"，而不是所有 emoji 都堆在屏幕正中。 */
        const spot = emojiSpot({ width: window.innerWidth, height: window.innerHeight, size: EMOJI_POP_SIZE, rise: 0 })
        const dx = Math.round(spot.left + EMOJI_POP_SIZE / 2 - window.innerWidth / 2)
        const dy = Math.round(spot.top + EMOJI_POP_SIZE / 2 - window.innerHeight / 2)
        const shadow = root.shadowRoot
        const stage = shadow && shadow.querySelector('.mep-stage')
        const canvas = shadow && shadow.querySelector('.mep-canvas')
        if (stage) stage.style.transform = 'translate(' + dx + 'px,' + dy + 'px)'
        if (canvas) canvas.style.transform = 'translate(' + dx + 'px,' + dy + 'px)'

        /* 库的根是 pointer-events:none（不能挡住页面），所以点击区单独给它一块。 */
        const hit = document.createElement('div')
        hit.style.cssText = 'position:fixed;pointer-events:auto;cursor:pointer;background:transparent;z-index:2147483647;'
          + 'left:' + spot.left + 'px;top:' + spot.top + 'px;width:' + EMOJI_POP_SIZE + 'px;height:' + EMOJI_POP_SIZE + 'px;'
        hit.title = entry.sessionId === '' ? entry.emoji : '跳到这个会话'
        hit.addEventListener('click', (event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          /* 先摘掉自己（不补位），再跳到目标会话，最后把这一只重弹一次 ——
             所以重弹总是立刻发生在它原来的位置上，不会排到队尾。 */
          emojiDrop(root)
          emojiOpenSession(entry.sessionId)
          emojiSpawn({ sessionId: entry.sessionId, emoji: entry.emoji })
          emojiDrain()
        })
        emojiLive.add(root)
        emojiHits.set(root, hit)
        document.body.append(hit)
        window.setTimeout(() => emojiFinish(root), EMOJI_LIFE_MS + 720)
      }

      /* 一批 pop 进页面：能上屏的先上屏，剩下的排队，两处都满了就丢。丢掉的
       * 数量只用一条 warn 记一下 —— 用户看不见的东西不值得弹个窗去解释。 */
      const emojiAccept = (entries) => {
        if (!Array.isArray(entries) || entries.length === 0) return
        let dropped = 0
        for (const entry of entries) {
          const plan = emojiPlan({ incoming: 1, live: emojiLive.size, waiting: emojiWaiting.length })
          if (plan.start > 0) emojiSpawn(entry)
          else if (plan.wait > 0) emojiWaiting.push(entry)
          else dropped += 1
        }
        if (dropped > 0) console.warn(`dsh-zhou: dropped ${dropped} emoji pop(s) — ${EMOJI_ON_SCREEN} on screen and ${EMOJI_CARRY} already waiting`)
      }

      const emojiTick = () => {
        emojiStep({
          fetchImpl: (input, init) => fetch(input, init),
          now: Date.now(),
          visibility: document.visibilityState,
        }).then((next) => { if (next.entries.length > 0) emojiAccept(next.entries) })
      }
      /* 和 focus 一样挂在页面上而不是组件上：弹一个 emoji 与 slots、React、
       * 图都没有关系，所以定时器必须排在下面那几个 return 之前。 */
      window.setInterval(emojiTick, EMOJI_POLL_MS)
      const slots = ctx && ctx.get ? ctx.get('slots') : undefined
      diag('apply', { hasSlots: String(Boolean(slots)), inject: String(typeof (slots && slots.inject)) })
      if (!slots || typeof slots.register !== 'function') { console.warn('dsh-zhou: slots service unavailable'); return }
      if (!React) { console.warn('dsh-zhou: React unavailable'); return }
      const e = React.createElement

      /* Clicking a ball opens the Session it stands for — the same door the sidebar uses. */
      let uiWorkspace
      try { uiWorkspace = ctx.get('uiWorkspace') } catch (error) { uiWorkspace = undefined }
      bridge.canOpen = Boolean(uiWorkspace && typeof uiWorkspace.openSession === 'function')
      if (bridge.canOpen) {
        bridge.open = (sessionId) => {
          try { uiWorkspace.openSession(sessionId) } catch (error) { console.warn('dsh-zhou: openSession failed', error) }
        }
      }

      const readStore = () => {
        try { return JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {} } catch (error) { return {} }
      }
      const writeStore = (patch) => {
        try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(Object.assign(readStore(), patch))) } catch (error) {}
      }

      const PAGE_CSS = [
        '.mg-set{display:flex;flex-direction:column;gap:14px;font-size:13px}',
        '.mg-set label{font-weight:600;display:block;margin-bottom:6px}',
        '.mg-set .mg-hint{opacity:.62;font-size:12px;line-height:1.5}',
        '.mg-set .mg-row{display:flex;align-items:center;gap:10px}',
        '.mg-set .mg-row input[type=range]{flex:1;min-width:120px}',
        '.mg-set .mg-row output{min-width:44px;text-align:right;font-variant-numeric:tabular-nums}',
        '.mg-set .mg-switch{display:flex;align-items:center;gap:8px;font-weight:600}',
      ].join('\n')
      const PAGE_STYLE_ID = 'meru-graph-page-style'

      /* Installed once and never toggled: the settings page is the only door back on. */
      let pageStyleDisposer
      const installPageStyles = () => {
        if (pageStyleDisposer) return
        let el = document.getElementById(PAGE_STYLE_ID)
        if (!el) {
          el = document.createElement('style')
          el.id = PAGE_STYLE_ID
          el.textContent = PAGE_CSS
          document.head.append(el)
        }
        pageStyleDisposer = () => { const node = document.getElementById(PAGE_STYLE_ID); if (node) node.remove() }
      }
      installPageStyles()
      if (ctx && typeof ctx.effect === 'function') ctx.effect(() => () => { if (pageStyleDisposer) pageStyleDisposer() })

      /* ---------- 任务看板（2.7.0）：卡片瀑布流 + 右侧抽屉 ---------- */

      const TASKS_STYLE_ID = 'meru-tasks-page-style'
      const TASKS_ENDPOINT = '/meru-tasks/tasks'

      /* 主题色一律走宿主的 --dsh-* 变量并带 fallback，与 usage 半边同一写法；
         状态色用现在关系图/usage 已经在用的那套色板（蓝/橙/绿/灰）。 */
      const TASKS_CSS = [
        '.mt-page{position:relative;display:flex;flex-direction:column;width:100%;height:100%;min-height:320px;overflow:hidden;color:var(--dsh-text-primary,#222);background:transparent;font:13px/1.6 "Segoe UI","Microsoft YaHei",ui-sans-serif,sans-serif}',
        '.mt-bar{flex:0 0 auto;display:flex;align-items:center;gap:10px;height:34px;padding:0 12px;border-bottom:1px solid var(--dsh-border,rgba(127,127,127,.25))}',
        '.mt-title{font-weight:600;letter-spacing:.3px}',
        '.mt-counts{display:flex;gap:9px;color:var(--dsh-text-secondary,#666);font-size:11.5px;font-variant-numeric:tabular-nums;white-space:nowrap}',
        '.mt-spacer{flex:1 1 auto}',
        '.mt-bar button{font:inherit;font-size:12px;color:var(--dsh-text-secondary,#666);background:transparent;border:1px solid var(--dsh-border,rgba(127,127,127,.35));padding:2px 9px;border-radius:7px;cursor:pointer;line-height:1.6}',
        '.mt-bar button:hover{color:var(--dsh-text-primary,#222);border-color:var(--dsh-accent,#3b82f6)}',
        '.mt-body{flex:1 1 auto;min-height:0;overflow:auto;padding:14px}',
        /* 瀑布流：宽屏固定三列、中屏两列、手机一列；auto-fill 兜底，绝不出四列看板。 */
        '.mt-grid{display:grid;gap:12px;align-items:start;grid-template-columns:repeat(auto-fill,minmax(240px,1fr))}',
        '@media (max-width:639px){.mt-grid{grid-template-columns:1fr}}',
        '@media (min-width:640px) and (max-width:1023px){.mt-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}',
        '@media (min-width:1024px){.mt-grid{grid-template-columns:repeat(3,minmax(0,1fr))}}',
        '.mt-card{display:flex;flex-direction:column;gap:9px;min-height:104px;padding:12px 13px;border-radius:11px;border:1px solid var(--dsh-border,rgba(127,127,127,.25));background:var(--dsh-surface,#fff);cursor:pointer;transition:border-color .12s ease,box-shadow .12s ease,transform .12s ease}',
        '.mt-card:hover,.mt-card:focus-visible{border-color:var(--dsh-accent,#3b82f6);box-shadow:0 6px 18px rgba(0,0,0,.10);transform:translateY(-1px);outline:0}',
        '.mt-card-title{font-weight:600;font-size:13px;line-height:1.45;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}',
        '.mt-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;margin-top:auto;color:var(--dsh-text-secondary,#666);font-size:11.5px;font-variant-numeric:tabular-nums}',
        '.mt-badge{flex:0 0 auto;display:inline-flex;align-items:center;gap:5px;height:19px;padding:0 7px;border-radius:999px;font-size:11px;line-height:19px;border:1px solid transparent}',
        '.mt-badge::before{content:"";width:5px;height:5px;border-radius:50%;background:currentColor}',
        '.mt-b-open{color:#2563eb;background:rgba(37,99,235,.10);border-color:rgba(37,99,235,.28)}',
        '.mt-b-progress{color:#b45309;background:rgba(217,119,87,.13);border-color:rgba(217,119,87,.32)}',
        '.mt-b-done{color:#0f766e;background:rgba(16,163,127,.12);border-color:rgba(16,163,127,.30)}',
        '.mt-b-dropped{color:#6b7280;background:rgba(127,127,127,.12);border-color:rgba(127,127,127,.30)}',
        '.mt-owner{font-family:ui-monospace,Consolas,"Courier New",monospace;font-size:11px;letter-spacing:.2px}',
        '.mt-empty,.mt-err{padding:22px 4px;color:var(--dsh-text-secondary,#666);font-size:12.5px;line-height:1.85}',
        '.mt-err{color:#b4331f}',
        '.mt-mask{position:absolute;inset:0;z-index:8;background:rgba(15,23,42,.30)}',
        '.mt-drawer{position:absolute;top:0;right:0;bottom:0;z-index:9;display:flex;flex-direction:column;width:min(460px,92%);overflow:auto;padding:16px 18px;background:var(--dsh-surface,#fff);border-left:1px solid var(--dsh-border,rgba(127,127,127,.3));box-shadow:-8px 0 26px rgba(0,0,0,.18)}',
        '.mt-drawer-head{display:flex;align-items:flex-start;gap:10px;margin:0 0 12px}',
        '.mt-drawer-title{flex:1 1 auto;min-width:0;font-size:14px;font-weight:600;line-height:1.5;word-break:break-word}',
        '.mt-drawer-sub{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 0 14px;font-size:12px;opacity:.8}',
        '.mt-sec{margin:0 0 14px}',
        '.mt-sec-title{margin:0 0 6px;font-size:11.5px;font-weight:600;letter-spacing:.04em;opacity:.72;text-transform:uppercase}',
        '.mt-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}',
        '.mt-item{border-left:2px solid var(--dsh-border,rgba(127,127,127,.35));padding:1px 0 1px 10px}',
        '.mt-item-head{font-size:11px;opacity:.65;margin-bottom:2px}',
        '.mt-item-text{font-size:12.5px;line-height:1.55;white-space:pre-wrap;word-break:break-word}',
        '.mt-close{flex:0 0 auto;font:inherit;font-size:12px;color:var(--dsh-text-secondary,#666);background:transparent;border:1px solid var(--dsh-border,rgba(127,127,127,.35));width:24px;height:24px;line-height:1;border-radius:7px;cursor:pointer}',
        '.mt-close:hover{color:var(--dsh-text-primary,#222);border-color:var(--dsh-accent,#3b82f6)}',
        '.mt-rows{display:flex;flex-direction:column;margin:0;font-size:12px}',
        '.mt-row{display:flex;gap:12px;padding:6px 0;border-bottom:1px solid var(--dsh-border,rgba(127,127,127,.18))}',
        '.mt-row>dt{flex:0 0 78px;color:var(--dsh-text-secondary,#666)}',
        '.mt-row>dd{flex:1 1 auto;min-width:0;margin:0;word-break:break-all;font-variant-numeric:tabular-nums}',
        '.mt-mono{font-family:ui-monospace,Consolas,"Courier New",monospace;font-size:11.5px}',
        '@media (max-width:700px){.mt-grid{grid-template-columns:1fr}.mt-drawer{width:100%}}',
        '/* 3.3.0 messages: same page, a thin tab strip on top. Tab state lives in localStorage (meru-tasks-tab); switching does not refetch, each panel mounts its own reader. */',
        '.mt-tabs{height:31px;gap:2px;padding:0 10px 0 6px}',
        '.mt-tab{font:inherit;font-size:12px;color:var(--dsh-text-secondary,#666);background:transparent;border:0;border-bottom:2px solid transparent;padding:0 10px;height:31px;cursor:pointer;line-height:29px}',
        '.mt-tab:hover{color:var(--dsh-text-primary,#222)}',
        '.mt-tab.on{color:var(--dsh-text-primary,#222);border-bottom-color:var(--dsh-accent,#3b82f6);font-weight:600}',
        '.mt-nest{flex:1 1 auto;min-height:0;display:flex}',
        '.mt-nest>*{flex:1 1 auto;min-width:0;min-height:0}',
        '.mm-route{display:flex;align-items:center;gap:6px;font-size:12px;line-height:1.5;word-break:break-all}',
        '.mm-arrow{flex:0 0 auto;color:var(--dsh-text-secondary,#666)}',
        '.mm-who{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,Consolas,"Courier New",monospace;font-size:11px}',
        '.mm-body{flex:1 1 auto;min-height:0;overflow:auto;margin:10px 0 0;padding:10px 11px;border-radius:9px;border:1px solid var(--dsh-border,rgba(127,127,127,.22));background:var(--dsh-surface-alt,rgba(127,127,127,.05));font:12px/1.65 "Segoe UI","Microsoft YaHei",ui-sans-serif,sans-serif;white-space:pre-wrap;word-break:break-word}',
        '.mm-more{display:flex;justify-content:center;padding:14px 0 4px}',
        '/* 3.14.0: 状态与时间同一条筛选条。chip 比按钮矮一档，五档时间放得下；窄屏只换行不横滚。 */',
        '.mt-filters{height:auto;min-height:31px;flex-wrap:wrap;row-gap:4px;padding:3px 12px;border-bottom:1px solid var(--dsh-border,rgba(127,127,127,.18))}',
        '.mt-chip{font:inherit;font-size:11.5px;line-height:1.5;color:var(--dsh-text-secondary,#666);background:transparent;border:1px solid transparent;border-radius:999px;padding:1px 9px;cursor:pointer}',
        '.mt-chip:hover{color:var(--dsh-text-primary,#222);background:var(--dsh-surface-alt,rgba(127,127,127,.08))}',
        '.mt-chip.on{color:var(--dsh-text-primary,#222);background:var(--dsh-surface-alt,rgba(127,127,127,.14));border-color:var(--dsh-border,rgba(127,127,127,.35));font-weight:600}',
        '.mt-sep{flex:0 0 auto;width:1px;height:13px;background:var(--dsh-border,rgba(127,127,127,.35))}',
        '.mt-filter-label{flex:0 0 auto;font-size:11.5px;color:var(--dsh-text-secondary,#666);opacity:.75}',
        '.mt-showing{flex:0 0 auto;font-size:11.5px;color:var(--dsh-text-secondary,#666);font-variant-numeric:tabular-nums}',
      ].join('\n')

      let tasksStyleDisposer
      const installTasksStyles = () => {
        if (tasksStyleDisposer) return
        let el = document.getElementById(TASKS_STYLE_ID)
        if (!el) {
          el = document.createElement('style')
          el.id = TASKS_STYLE_ID
          el.textContent = TASKS_CSS
          document.head.append(el)
        }
        tasksStyleDisposer = () => { const node = document.getElementById(TASKS_STYLE_ID); if (node) node.remove() }
      }
      const dropTasksStyles = () => {
        if (!tasksStyleDisposer) return
        try { tasksStyleDisposer() } catch (error) {}
        tasksStyleDisposer = undefined
      }

      const TASK_STATUS = {
        open: { label: '待办', cls: 'mt-b-open' },
        in_progress: { label: '进行中', cls: 'mt-b-progress' },
        done: { label: '已完成', cls: 'mt-b-done' },
        dropped: { label: '已放弃', cls: 'mt-b-dropped' },
      }
      const taskStatus = (value) => TASK_STATUS[value] || {
        label: value == null || value === '' ? '未知' : String(value), cls: 'mt-b-dropped',
      }
      const taskNum = (value) => (typeof value === 'number' && Number.isFinite(value)
        ? value : Array.isArray(value) ? value.length : 0)
      const taskText = (value) => (value == null ? '' : typeof value === 'string' ? value : String(value))
      const taskTime = (value) => {
        const n = Number(value)
        if (!Number.isFinite(n) || n <= 0) return '—'
        try { return new Date(n).toLocaleString() } catch (error) { return '—' }
      }
      /* 相对时间只到「天」，更早就退回本地时间，免得出现「87 天前」这种读数。 */
      const taskAgo = (value, now) => {
        const n = Number(value)
        if (!Number.isFinite(n) || n <= 0) return '—'
        const diff = Math.max(0, now - n)
        if (diff < 60 * 1000) return '刚刚'
        if (diff < 60 * 60 * 1000) return Math.floor(diff / 60000) + ' 分钟前'
        if (diff < 24 * 60 * 60 * 1000) return Math.floor(diff / 3600000) + ' 小时前'
        if (diff < 30 * 24 * 60 * 60 * 1000) return Math.floor(diff / 86400000) + ' 天前'
        return taskTime(n)
      }
      /* 读一个 JSON 端点：成功 { status:'ok', data }，失败 { status:'fail', reason }，绝不 reject。
         任务与消息两个面板共用这一份，端点不同而已。 */
      const readPath = (url) => {
        if (typeof fetch !== 'function') return Promise.resolve({ status: 'fail', reason: 'read', error: 'no fetch' })
        return fetch(url, { cache: 'no-store' }).then((res) => res.text().then((text) => {
          let body = null
          try { body = text ? JSON.parse(text) : null } catch (error) {
            return { status: 'fail', reason: 'parse', error: '响应不是 JSON' }
          }
          if (body && body.ok === true) return { status: 'ok', data: body }
          return {
            status: 'fail',
            reason: (body && body.reason) || (res && res.ok === false ? 'read' : 'parse'),
            error: body && body.error,
          }
        })).catch((error) => ({ status: 'fail', reason: 'read', error: String((error && error.message) || error) }))
      }

      /* 任务账本走同一个读取器。 */
      const readTasks = () => readPath(TASKS_ENDPOINT)

      /* ---------- 3.3.0: message archive (second tab of the task page) ---------- */

      const MESSAGES_ENDPOINT = '/meru-messages/messages'
      const MESSAGES_BODY_ENDPOINT = '/meru-messages/body'
      const TAB_KEY = 'meru-tasks-tab'
      const readTab = () => {
        try { return window.localStorage.getItem(TAB_KEY) === 'messages' ? 'messages' : 'tasks' } catch (error) { return 'tasks' }
      }
      const writeTab = (value) => {
        try { window.localStorage.setItem(TAB_KEY, value) } catch (error) {}
      }
      /* A message kind says what a message IS; it never says how it was delivered. */
      const MESSAGE_KIND = {
        task: '任务', conclusion: '结论', correction: '更正',
        question: '问题', notice: '通知', ack: '回执',
      }
      const kindLabel = (value) => MESSAGE_KIND[value] || (value == null || value === '' ? '—' : String(value))

      const MessagesPage = () => {
        const [state, setState] = React.useState({ status: 'loading', data: null, reason: null, error: null })
        const [more, setMore] = React.useState({ status: 'idle' })
        const [picked, setPicked] = React.useState(null)
        const [tick, setTick] = React.useState(0)
        React.useEffect(() => {
          let alive = true
          readPath(MESSAGES_ENDPOINT).then((next) => { if (alive) setState(next) })
          return () => { alive = false }
        }, [tick])
        React.useEffect(() => {
          if (!picked) return undefined
          const onKey = (event) => { if (event && event.key === 'Escape') setPicked(null) }
          document.addEventListener('keydown', onKey)
          return () => document.removeEventListener('keydown', onKey)
        }, [picked])
        /* The page carries no message text: the body is fetched when the drawer opens.
           The dependency is the id ALONE, never `picked`. `picked` is replaced on
           every setPicked (loading, then body), so depending on it tears the fetch
           down before it can land and the drawer sits on 「读取正文…」 forever. */
        const pickedId = picked && picked.messageId
        React.useEffect(() => {
          if (!pickedId) return undefined
          return messageBodyLoad(pickedId, (id) => readPath(MESSAGES_BODY_ENDPOINT + '?id=' + encodeURIComponent(id)), setPicked)
        }, messageBodyDeps(picked))

        const data = state.status === 'ok' ? state.data : null
        const records = data && Array.isArray(data.records) ? data.records : []
        const now = Date.now()

        let body = null
        if (state.status === 'loading') {
          body = e('p', { className: 'mt-empty' }, '读取消息留档…')
        } else if (state.status === 'fail') {
          body = e('p', { className: 'mt-err' }, '读不到消息留档（' + (state.reason || 'read') + '）'
            + (state.error ? '：' + state.error : ''))
        } else if (!records.length) {
          body = e('p', { className: 'mt-empty' }, '留档里还没有消息。往来的每一条 mps_send 都会记在这里，保留 30 天。')
        } else {
          body = e('div', { className: 'mt-grid' }, records.map((record) => {
            const key = record.messageId || record.at + '|' + record.fromId
            return e('div', {
              key,
              className: 'mt-card',
              role: 'button',
              tabIndex: 0,
              onClick: () => setPicked({ ...record, loading: true }),
              onKeyDown: (event) => {
                if (event && (event.key === 'Enter' || event.key === ' ')) {
                  event.preventDefault()
                  setPicked({ ...record, loading: true })
                }
              },
            },
              e('div', { className: 'mm-route' },
                e('span', { className: 'mm-who', title: record.fromId || undefined }, record.fromTitle || record.fromId || '—'),
                e('span', { className: 'mm-arrow' }, '→'),
                e('span', { className: 'mm-who', title: record.toId || undefined }, record.toTitle || record.toId || '—')),
              e('div', { className: 'mt-card-title', title: record.threadId ? 'thread ' + record.threadId : undefined },
                kindLabel(record.kind) + (record.taskId ? ' · ' + record.taskId : '')),
              e('div', { className: 'mt-meta' },
                e('span', null, record.chars + ' 字符'),
                e('span', null, taskAgo(record.at, now)),
                record.deliveredAtHead === false && record.headReason
                  ? e('span', { title: '到达位置：' + record.headReason }, '未到轮首')
                  : null))
          }))
          if (data.nextBefore) {
            body = e('div', null, body, e('div', { className: 'mm-more' },
              e('button', {
                type: 'button',
                onClick: () => {
                  if (more.status === 'loading') return
                  setMore({ status: 'loading' })
                  readPath(MESSAGES_ENDPOINT + '?before=' + encodeURIComponent(data.nextBefore)).then((next) => {
                    if (next.status !== 'ok') { setMore({ status: 'idle' }); return }
                    setMore({ status: 'idle' })
                    setState((current) => (current.status !== 'ok'
                      ? current
                      : { status: 'ok', data: { ...current.data, records: current.data.records.concat(next.data.records || []), nextBefore: next.data.nextBefore } }))
                  })
                },
              }, more.status === 'loading' ? '读取…' : '更早的消息')))
          }
        }

        const row = (key, label, value, mono) => e('div', { className: 'mt-row', key },
          e('dt', null, label),
          e('dd', { className: mono ? 'mt-mono' : undefined }, value))

        let drawerBody = null
        if (picked) {
          if (picked.loading) drawerBody = e('p', { className: 'mt-empty' }, '读取正文…')
          else if (picked.bodyOk === false) drawerBody = e('p', { className: 'mt-err' }, '读不到正文（' + (picked.bodyError || 'read') + '）')
          else drawerBody = e('pre', { className: 'mm-body' }, picked.body || '（空正文）')
        }
        const drawer = picked ? e('aside', {
          className: 'mt-drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': '消息详情',
        },
          e('div', { className: 'mt-drawer-head' },
            e('div', { className: 'mt-drawer-title' }, kindLabel(picked.kind) + ' · ' + taskTime(picked.at)),
            e('button', { type: 'button', className: 'mt-close', onClick: () => setPicked(null), title: '关闭（Esc）', 'aria-label': '关闭' }, '×')),
          e('dl', { className: 'mt-rows' },
            row('id', 'messageId', picked.messageId || '—', true),
            row('from', 'from', (picked.fromTitle || '—') + '（' + (picked.fromId || '—') + '）', true),
            row('to', 'to', (picked.toTitle || '—') + '（' + (picked.toId || '—') + '）', true),
            row('thread', 'threadId', picked.threadId || '—', true),
            row('task', 'taskId', picked.taskId || '—', true),
            row('kind', 'kind', kindLabel(picked.kind)),
            row('hop', 'hop', String(picked.hop)),
            row('chars', 'chars', String(picked.chars)),
            row('head', 'deliveredAtHead', picked.deliveredAtHead ? '是' : '否（' + (picked.headReason || '—') + '）')),
          drawerBody) : null

        return e('section', { className: 'mt-page' },
          e('div', { className: 'mt-bar' },
            e('span', { className: 'mt-title' }, '消息'),
            data ? e('span', { className: 'mt-counts' },
              e('span', null, '本页 ' + records.length),
              e('span', null, '天数 ' + taskNum(data.days)),
              data.bad ? e('span', null, '无法解析 ' + taskNum(data.bad)) : null) : null,
            e('span', { className: 'mt-spacer' }),
            e('button', { type: 'button', onClick: () => setTick(tick + 1) }, '刷新')),
          e('div', { className: 'mt-body' }, body),
          picked ? e('div', { className: 'mt-mask', onClick: () => setPicked(null), 'aria-hidden': 'true' }) : null,
          drawer)
      }

      /* One seat, two tabs: each tab mounts its own page component, so switching
         refetches nothing it did not need. The choice is remembered locally. */
      const BoardPage = () => {
        const [tab, setTab] = React.useState(readTab)
        const choose = (value) => { setTab(value); writeTab(value) }
        return e('section', { className: 'mt-page' },
          e('div', { className: 'mt-bar mt-tabs' },
            e('button', { type: 'button', className: tab === 'tasks' ? 'mt-tab on' : 'mt-tab', onClick: () => choose('tasks') }, '任务'),
            e('button', { type: 'button', className: tab === 'messages' ? 'mt-tab on' : 'mt-tab', onClick: () => choose('messages') }, '消息'),
            e('span', { className: 'mt-spacer' })),
          e('div', { className: 'mt-nest' }, tab === 'messages' ? e(MessagesPage) : e(TasksPage)))
      }
      const TasksPage = () => {
        const [state, setState] = React.useState({ status: 'loading', data: null, reason: null, error: null })
        const [picked, setPicked] = React.useState(null)
        const [tick, setTick] = React.useState(0)
        const [tab, setTab] = React.useState('active')
        const [status, setStatus] = React.useState('all')
        const [windowKey, setWindowKey] = React.useState('all')
        const chooseTab = (value) => { setTab(value); setStatus('all') }
        React.useEffect(() => {
          let alive = true
          readTasks().then((next) => { if (alive) setState(next) })
          return () => { alive = false }
        }, [tick])
        React.useEffect(() => {
          if (!picked) return undefined
          const onKey = (event) => { if (event && event.key === 'Escape') setPicked(null) }
          document.addEventListener('keydown', onKey)
          return () => document.removeEventListener('keydown', onKey)
        }, [picked])

        const data = state.status === 'ok' ? state.data : null
        const all = data && Array.isArray(data.tasks) ? data.tasks.slice() : []
        if (all.length > 1) {
          all.sort((a, b) => (Number(b && b.updatedAt) || 0) - (Number(a && a.updatedAt) || 0))
        }
        const now = Date.now()
        const counts = (data && data.counts) || null
        /* 状态选项跟着页签走：已完成页签里不该出现「待办」，否则选它必然空列表。 */
        const statusChoices = tab === 'closed'
          ? [{ key: 'all', label: '全部' }, { key: 'done', label: '已完成' }, { key: 'dropped', label: '已放弃' }]
          : [{ key: 'all', label: '全部' }, { key: 'open', label: '待办' }, { key: 'in_progress', label: '进行中' }]
        const tasks = taskBoardFilter(all, { tab, status, window: windowKey, now })

        let body = null
        if (state.status === 'loading') {
          body = e('p', { className: 'mt-empty' }, '读取任务账本…')
        } else if (state.status === 'fail') {
          body = e('p', { className: 'mt-err' }, '读不到任务账本（' + (state.reason || 'read') + '）'
            + (state.error ? '：' + state.error : ''))
        } else if (!all.length) {
          body = e('p', { className: 'mt-empty' }, '账本里还没有任务。')
        } else if (!tasks.length) {
          body = e('p', { className: 'mt-empty' }, tab === 'closed'
            ? '这个时间范围里没有已完成的卡。'
            : '这个时间范围里没有未完成的卡。')
        } else {
          body = e('div', { className: 'mt-grid' }, tasks.map((task) => {
            const status = taskStatus(task && task.status)
            const owner = taskText(task && task.owner)
            return e('div', {
              key: taskText(task && task.taskId) || owner + '|' + taskText(task && task.title),
              className: 'mt-card',
              role: 'button',
              tabIndex: 0,
              onClick: () => setPicked(task),
              onKeyDown: (event) => {
                if (event && (event.key === 'Enter' || event.key === ' ')) {
                  event.preventDefault()
                  setPicked(task)
                }
              },
            },
              e('div', { className: 'mt-card-title', title: taskText(task && task.title) }, taskText(task && task.title) || '（无标题）'),
              e('div', { className: 'mt-meta' },
                e('span', { className: 'mt-badge ' + status.cls }, status.label),
                e('span', { className: 'mt-owner', title: owner || undefined }, owner ? owner.slice(0, 12) : '无 owner'),
                e('span', null, taskNum(task && task.notes) + ' 条 notes'),
                e('span', null, taskAgo(task && task.updatedAt, now))))
          }))
        }

        const row = (key, label, value, mono) => e('div', { className: 'mt-row', key },
          e('dt', null, label),
          e('dd', { className: mono ? 'mt-mono' : undefined }, value))

        const short = (value) => {
          const body = taskText(value)
          if (body === '') return '—'
          return body.length > 12 ? body.slice(0, 10) + '…' : body
        }

        const section = (key, label, items, render) => (items && items.length
          ? e('section', { className: 'mt-sec', key },
            e('h4', { className: 'mt-sec-title' }, label + ' · ' + items.length),
            render(items))
          : null)

        const plainList = (items) => e('ol', { className: 'mt-list' },
          items.map((line, index) => e('li', { key: index, className: 'mt-item' },
            e('div', { className: 'mt-item-text' }, line))))

        const noteList = (items) => e('ol', { className: 'mt-list' },
          items.map((note, index) => e('li', { key: index, className: 'mt-item' },
            e('div', { className: 'mt-item-head' }, taskTime(note.at) + ' · ' + short(note.by)),
            e('div', { className: 'mt-item-text' }, note.text))))

        const last = picked && picked.last
        const drawer = picked ? e('aside', {
          className: 'mt-drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': '任务详情',
        },
          e('div', { className: 'mt-drawer-head' },
            e('div', { className: 'mt-drawer-title' }, taskText(picked.title) || '（无标题）'),
            e('button', { type: 'button', className: 'mt-close', onClick: () => setPicked(null), title: '关闭（Esc）', 'aria-label': '关闭' }, '×')),
          e('div', { className: 'mt-drawer-sub' },
            e('span', { className: 'mt-badge ' + taskStatus(picked.status).cls }, taskStatus(picked.status).label),
            e('span', { title: taskText(picked.owner) || undefined }, '开单 ' + short(picked.owner)),
            e('span', { title: taskText(picked.assignee) || undefined }, '执行 ' + short(picked.assignee)),
            e('span', null, taskTime(picked.updatedAt))),
          section('acceptance', '验收标准', picked.acceptance, plainList),
          section('constraints', '红线', picked.constraints, plainList),
          section('notes', '过程记录', picked.noteEntries, noteList),
          section('evidence', '证据', picked.evidence, plainList),
          last ? e('section', { className: 'mt-sec' },
            e('h4', { className: 'mt-sec-title' }, '最后一条消息'),
            e('div', { className: 'mt-item-head' }, taskTime(last.at) + ' · ' + short(last.from)
              + (last.kind ? ' · ' + last.kind : '')),
            e('div', { className: 'mt-item-text' }, last.preview || '（无预览）')) : null,
          e('dl', { className: 'mt-rows' },
            row('id', 'taskId', taskText(picked.taskId) || '—', true),
            row('kind', 'kind', taskText(picked.kind) || '—'),
            row('module', 'module', taskText(picked.module) || '—'),
            row('cwd', 'cwd', taskText(picked.cwd) || '—', true),
            row('workspace', 'workspace', taskText(picked.workspace) || '—', true),
            row('timeout', 'timeout', picked.timeoutMinutes === null || picked.timeoutMinutes === undefined
              ? '—'
              : picked.timeoutMinutes + ' 分钟' + (picked.timeoutDeadline ? '，截止 ' + taskTime(picked.timeoutDeadline) : '')),
            row('created', 'createdAt', taskTime(picked.createdAt)),
            row('updated', 'updatedAt', taskTime(picked.updatedAt)),
            row('closed', 'closedAt', taskTime(picked.closedAt)))) : null

        return e('section', { className: 'mt-page' },
          e('div', { className: 'mt-bar mt-tabs' },
            e('button', { type: 'button', className: tab === 'active' ? 'mt-tab on' : 'mt-tab', onClick: () => chooseTab('active') }, '进行中'),
            e('button', { type: 'button', className: tab === 'closed' ? 'mt-tab on' : 'mt-tab', onClick: () => chooseTab('closed') }, '已完成'),
            counts ? e('span', { className: 'mt-counts' },
              e('span', null, '待办 ' + taskNum(counts.open)),
              e('span', null, '进行中 ' + taskNum(counts.in_progress)),
              e('span', null, '已完成 ' + taskNum(counts.done)),
              e('span', null, '已放弃 ' + taskNum(counts.dropped)),
              e('span', null, '共 ' + taskNum(counts.total))) : null,
            e('span', { className: 'mt-spacer' }),
            e('button', { type: 'button', onClick: () => setTick(tick + 1) }, '刷新')),
          e('div', { className: 'mt-bar mt-filters' },
            statusChoices.map((choice) => e('button', {
              key: 'status-' + choice.key,
              type: 'button',
              className: status === choice.key ? 'mt-chip on' : 'mt-chip',
              onClick: () => setStatus(choice.key),
            }, choice.label)),
            e('span', { className: 'mt-sep', 'aria-hidden': 'true' }),
            e('span', { className: 'mt-filter-label' }, '时间'),
            TASK_BOARD_WINDOWS.map((choice) => e('button', {
              key: 'window-' + choice.key,
              type: 'button',
              className: windowKey === choice.key ? 'mt-chip on' : 'mt-chip',
              onClick: () => setWindowKey(choice.key),
            }, choice.label)),
            e('span', { className: 'mt-spacer' }),
            e('span', { className: 'mt-showing' }, '本页 ' + tasks.length)),
          e('div', { className: 'mt-body' }, body),
          picked ? e('div', { className: 'mt-mask', onClick: () => setPicked(null), 'aria-hidden': 'true' }) : null,
          drawer)
      }

      let enabled = readStore().enabled !== false

      const Page = () => {
        const ref = React.useRef(null)
        React.useEffect(() => { if (!ref.current) return undefined; return mountInto(ref.current) }, [])
        return e('div', { ref, style: { position: 'relative', width: '100%', height: '100%', minHeight: '320px' } })
      }

      const Icon = () => e('svg', {
        width: 18, height: 18, viewBox: '0 0 20 20', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', 'aria-hidden': 'true',
      },
        e('line', { key: 'a', x1: 10, y1: 6.4, x2: 5.2, y2: 13.6 }),
        e('line', { key: 'b', x1: 10, y1: 6.4, x2: 14.8, y2: 13.6 }),
        e('circle', { key: 'c', cx: 10, cy: 4.8, r: 2.6 }),
        e('circle', { key: 'd', cx: 4.4, cy: 14.8, r: 2.2 }),
        e('circle', { key: 'f', cx: 15.6, cy: 14.8, r: 2.2 }))

      const TasksIcon = () => e('svg', {
        width: 18, height: 18, viewBox: '0 0 20 20', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
        e('rect', { key: 'a', x: 3.4, y: 2.8, width: 13.2, height: 14.4, rx: 2.2 }),
        e('path', { key: 'b', d: 'M6.6 6.6h6.8' }),
        e('path', { key: 'c', d: 'M6.4 10.1l1.4 1.4 2.5-2.5' }),
        e('path', { key: 'd', d: 'M11.1 10.6h2.3' }),
        e('path', { key: 'f', d: 'M6.4 14.1h6.8' }))

      /* ---------- 3.1.0: temporary / permanent Session capsule ---------- */

      const TEMP_STYLE_ID = 'meru-temp-capsule-style'
      /* The Host owns the real cleanup table (`storages/temp-pending.json`, written by
         `session/created` and the mps_keep / mps_temp tools, read by the sweeper). This
         half asks the Host through `/meru-temp/state`; the localStorage map is only the
         last answer it heard, so a reload, a second browser or a subagent enrolled by the
         Host all read the same truth. When the Host does not answer the panel says so
         instead of pretending the Session is permanent. */
      const TEMP_STORE_KEY = 'meru-preset.temp-sessions.v1'
      const TEMP_STATE_URL = '/meru-temp/state'
      const TEMP_MARK_URL = '/meru-temp/mark'

      /* The capsule lives in the composer's ambient row, next to the workspace chip: it
         borrows that row's quiet typography (no border, no fill, no fixed height) and
         claims no extra width, because every sibling there is flex:1 1 0 and one greedy
         child would squeeze the tok/s readout into an ellipsis. Colours ride the Host's
         --dsw-* aliases with fallbacks; the hourglass keeps the fixed amber on purpose. */
      const TEMP_CSS = [
        '.mtc{--meru-capsule-icon-size:14px;position:relative;display:inline-flex;align-items:center;flex:0 0 auto;min-width:auto;max-width:max-content;font:12px/1.5 "Segoe UI","Microsoft YaHei",ui-sans-serif,sans-serif}',
        '.mtc-btn{display:inline-flex;align-items:center;gap:4px;flex:0 0 auto;min-width:auto;max-width:max-content;margin:0;padding:1px 5px;border:0;border-radius:var(--dsw-radius-sm,6px);background:none;color:var(--dsw-alias-label-tertiary,var(--dsh-text-secondary,#8a8f98));font:inherit;line-height:inherit;cursor:pointer;white-space:nowrap;transition:background-color .12s ease}',
        '.mtc-btn:hover,.mtc-btn[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}',
        /* Amber is a deliberate fixed hue, not a theme token: it has to read as "warning"
           in both the light and the dark theme. */
        '.mtc-btn.is-temp,.mtc-btn.is-temp:hover,.mtc-btn.is-temp[aria-expanded="true"]{color:#A98B57}',
        '.mtc-btn:focus-visible{outline:1px solid var(--dsw-alias-label-tertiary,rgba(127,127,127,.5));outline-offset:1px}',
        '.mtc-btn:disabled{cursor:not-allowed;opacity:.55;background:none}',
        '.mtc-icon{display:inline-flex;align-items:center;justify-content:center}',
        '.mtc-icon svg{display:block;width:var(--meru-capsule-icon-size,14px);height:var(--meru-capsule-icon-size,14px);flex:0 0 auto}',
        /* Panel rows carry the artwork one step larger than the capsule itself. */
        '.mtc-panel .mtc-icon svg{width:16px;height:16px}',
        /* Portaled to document.body: the docked composer clips fixed layers, so the panel
           is positioned from getBoundingClientRect() instead of the capsule's box. */
        '.mtc-panel{position:fixed;z-index:80;min-width:238px;display:flex;flex-direction:column;gap:2px;padding:6px;border-radius:10px;border:1px solid var(--dsw-alias-border-secondary,var(--dsh-border,rgba(127,127,127,.3)));background:var(--dsw-alias-bg-elevated,var(--dsh-surface,#fff));box-shadow:0 12px 30px rgba(15,23,42,.20);font:12px/1.5 "Segoe UI","Microsoft YaHei",ui-sans-serif,sans-serif}',
        '.mtc-opt{display:flex;align-items:flex-start;gap:9px;width:100%;padding:7px 8px;border:0;border-radius:8px;background:transparent;font:inherit;color:var(--dsh-text-primary,#222);text-align:left;cursor:pointer}',
        '.mtc-opt:hover,.mtc-opt:focus-visible{background:rgba(127,127,127,.12);outline:0}',
        '.mtc-opt-body{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:2px}',
        '.mtc-opt-name{font-weight:600;font-size:12.5px;line-height:1.4}',
        '.mtc-opt-note{color:var(--dsh-text-secondary,#666);font-size:11.5px;line-height:1.5}',
        '.mtc-check{flex:0 0 auto;margin-top:2px;color:var(--dsh-accent,#3b82f6);opacity:0}',
        '.mtc-opt[aria-checked="true"] .mtc-check{opacity:1}',
        /* Only ever shown when the Host refused the write or did not answer: the panel
           must not look like a successful toggle it never made. */
        '.mtc-note{padding:6px 8px 4px;color:#B4543E;font-size:11.5px;line-height:1.5}',
      ].join('\n')

      let tempStyleDisposer
      const installTempStyles = () => {
        if (tempStyleDisposer) return
        let el = document.getElementById(TEMP_STYLE_ID)
        if (!el) {
          el = document.createElement('style')
          el.id = TEMP_STYLE_ID
          el.textContent = TEMP_CSS
          document.head.append(el)
        }
        tempStyleDisposer = () => { const node = document.getElementById(TEMP_STYLE_ID); if (node) node.remove() }
      }
      const dropTempStyles = () => {
        if (!tempStyleDisposer) return
        try { tempStyleDisposer() } catch (error) {}
        tempStyleDisposer = undefined
      }

      const readTempMarks = () => {
        try {
          const raw = JSON.parse(localStorage.getItem(TEMP_STORE_KEY) || '{}')
          return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
        } catch (error) { return {} }
      }
      const isTempSession = (sessionId) => sessionId !== '' && readTempMarks()[sessionId] === 'temp'
      const writeTempSession = (sessionId, temp) => {
        if (sessionId === '') return
        const marks = readTempMarks()
        if (temp) marks[sessionId] = 'temp'
        else delete marks[sessionId]
        try { localStorage.setItem(TEMP_STORE_KEY, JSON.stringify(marks)) } catch (error) {}
      }

      /* Ask the Host whether this Session is in the cleanup queue. `offline: true` means
         the Host did not answer and the answer below is the cached mirror — the caller
         must say that out loud rather than show a confident "permanent". */
      const tempStateOf = async (sessionId) => {
        try {
          const res = await fetch(TEMP_STATE_URL + '?id=' + encodeURIComponent(sessionId), { cache: 'no-store' })
          const body = await res.json()
          if (body && body.ok === true) {
            writeTempSession(sessionId, body.temp === true)
            return {
              temp: body.temp === true,
              reason: typeof body.reason === 'string' ? body.reason : '',
              idleHours: typeof body.idleHours === 'number' ? body.idleHours : 3,
              source: 'host',
              offline: false,
            }
          }
          return {
            temp: isTempSession(sessionId),
            reason: '',
            idleHours: 3,
            source: 'cache',
            offline: true,
            error: body && typeof body.message === 'string' ? body.message : '宿主没有回答',
          }
        } catch (error) {
          return {
            temp: isTempSession(sessionId),
            reason: '',
            idleHours: 3,
            source: 'cache',
            offline: true,
            error: error && error.message ? error.message : String(error),
          }
        }
      }

      /* Write the choice to the Host. A local-only mark used to leave the queue row in
         place, so the sweeper deleted a Session the panel called permanent; the Host
         write is the one that counts, and a refusal is reported, not swallowed. */
      const tempMarkOf = async (sessionId, temp) => {
        try {
          const res = await fetch(TEMP_MARK_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, temp }),
          })
          const body = await res.json()
          if (body && body.ok === true) {
            writeTempSession(sessionId, body.temp === true)
            return { ok: true, temp: body.temp === true, idleHours: typeof body.idleHours === 'number' ? body.idleHours : 3 }
          }
          return { ok: false, error: body && typeof body.message === 'string' ? body.message : '宿主拒绝了这次修改' }
        } catch (error) {
          return { ok: false, error: error && error.message ? error.message : String(error) }
        }
      }


      /* Hand-drawn artwork (no icon pack): flat-topped shield with a centre seam, and an
         hourglass whose waist is pinched to a point. Both share one 16-unit viewBox and
         take their size from the caller (14 in the capsule, 16 in the panel rows). */
      const TempShieldIcon = (props) => e('svg', {
        viewBox: '0 0 16 16', width: (props && props.size) || 14, height: (props && props.size) || 14,
        fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      },
        e('path', { key: 'a', d: 'M8 2.2 L13 4.1 L13 8.2 C12.8 10 12 11.4 10.8 12.4 C9.9 13.2 8.9 13.6 8 13.8 C7.1 13.6 6.1 13.2 5.2 12.4 C4 11.4 3.2 10 3 8.2 L3 4.1 Z' }),
        e('path', { key: 'b', d: 'M8 5.4 V10.9', strokeWidth: 1.15 }))

      const TempHourglassIcon = (props) => e('svg', {
        viewBox: '0 0 16 16', width: (props && props.size) || 14, height: (props && props.size) || 14,
        fill: 'none', stroke: '#A98B57',
        strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      },
        e('path', { key: 'a', d: 'M4.3 2.3 H11.7 M4.3 13.7 H11.7' }),
        e('path', { key: 'b', d: 'M5 2.7 C5.35 5.6 8 7.2 8 8 C8 8.8 5.35 10.4 5 13.3' }),
        e('path', { key: 'c', d: 'M11 2.7 C10.65 5.6 8 7.2 8 8 C8 8.8 10.65 10.4 11 13.3' }))

      const TempCheckIcon = () => e('svg', {
        className: 'mtc-check', viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true',
      }, e('path', { key: 'a', d: 'M3.4 8.4 L6.6 11.4 L12.6 4.9' }))

      /* The dock clips fixed layers, so the panel goes to document.body through a portal.
         The loader hands out react-dom to first-party client code; if that ever stops
         being true the panel still renders in place, one z-index fight poorer. */
      let tempPortal = null
      try {
        const reactDom = require('react-dom')
        if (reactDom && typeof reactDom.createPortal === 'function') tempPortal = reactDom.createPortal
      } catch (error) { tempPortal = null }

      const TempCapsule = (props) => {
        const source = props && props.session
        const snapshot = source && typeof source.sessionId === 'string'
          ? source
          : { sessionId: props && typeof props.sessionId === 'string' ? props.sessionId : '' }
        const sessionId = snapshot.sessionId
        const [open, setOpen] = React.useState(false)
        const [temp, setTemp] = React.useState(false)
        const [idleHours, setIdleHours] = React.useState(3)
        const [note, setNote] = React.useState('')
        const [anchor, setAnchor] = React.useState(null)
        const rootRef = React.useRef(null)
        const panelRef = React.useRef(null)

        /* The panel belongs to one Session: navigating away closes it and re-reads that
           Session's mirror instead of carrying the previous answer over. */
        React.useEffect(() => {
          setOpen(false)
          setTemp(isTempSession(sessionId))
          setNote('')
          let alive = true
          void tempStateOf(sessionId).then((answer) => {
            if (!alive) return
            setTemp(answer.temp === true)
            if (typeof answer.idleHours === 'number' && answer.idleHours > 0) setIdleHours(answer.idleHours)
            setNote(answer.offline ? '宿主没有应答，显示的是上次的缓存' : '')
          })
          return () => { alive = false }
        }, [sessionId])

        /* Opening it without a way out would trap the pointer, so both doors close it:
           a press outside the capsule (or its portaled panel), and Escape. */
        React.useEffect(() => {
          if (!open) return undefined
          const onPointerDown = (event) => {
            const root = rootRef.current
            const pop = panelRef.current
            const target = event && event.target
            if (root && target && root.contains(target)) return
            if (pop && target && pop.contains(target)) return
            setOpen(false)
          }
          const onKeyDown = (event) => { if (event && event.key === 'Escape') setOpen(false) }
          document.addEventListener('pointerdown', onPointerDown, true)
          document.addEventListener('keydown', onKeyDown)
          return () => {
            document.removeEventListener('pointerdown', onPointerDown, true)
            document.removeEventListener('keydown', onKeyDown)
          }
        }, [open])

        const state = capsuleStateOf(snapshot, temp)

        const toggle = () => {
          if (state.disabled) return
          if (open) { setOpen(false); return }
          const rect = rootRef.current ? rootRef.current.getBoundingClientRect() : null
          const width = 246
          setAnchor(rect
            ? {
              left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 12)),
              bottom: Math.max(8, window.innerHeight - rect.top + 6),
            }
            : { left: 12, bottom: 12 })
          setOpen(true)
        }

        const pick = (next) => {
          if (state.disabled) return
          setNote('')
          void tempMarkOf(sessionId, next).then((answer) => {
            if (answer.ok !== true) {
              // Keep the panel open: the choice did NOT land, and saying so is the
              // only honest outcome (the old code flipped the icon and wrote nothing).
              setNote('没写进宿主：' + answer.error)
              return
            }
            setTemp(answer.temp === true)
            if (typeof answer.idleHours === 'number' && answer.idleHours > 0) setIdleHours(answer.idleHours)
            setOpen(false)
          })
        }

        const capsule = e('button', {
          type: 'button',
          className: 'mtc-btn' + (state.temp ? ' is-temp' : ''),
          disabled: state.disabled,
          title: state.disabled
            ? state.reason
            : state.temp ? '临时会话：闲置 ' + idleHours + ' 小时后自动清理' : '永久会话：永不自动清理',
          'aria-label': state.label,
          'aria-haspopup': 'menu',
          'aria-expanded': state.disabled ? undefined : open,
          onClick: toggle,
        },
          e('span', { className: 'mtc-icon' }, e(state.temp ? TempHourglassIcon : TempShieldIcon, { size: 14 })),
          e('span', null, state.label))

        const option = (key, isTemp, name, note, Glyph) => e('button', {
          key,
          type: 'button',
          role: 'menuitemradio',
          className: 'mtc-opt',
          'aria-checked': state.temp === isTemp ? 'true' : 'false',
          onClick: () => pick(isTemp),
        },
          e('span', { className: 'mtc-icon' }, e(Glyph, { size: 16 })),
          e('span', { className: 'mtc-opt-body' },
            e('span', { className: 'mtc-opt-name' }, name),
            e('span', { className: 'mtc-opt-note' }, note)),
          e(TempCheckIcon, null))

        const panelBody = open && !state.disabled ? e('div', {
          className: 'mtc-panel', role: 'menu', 'aria-label': '会话清理策略', ref: panelRef,
          style: anchor ? { left: anchor.left + 'px', bottom: anchor.bottom + 'px' } : undefined,
        },
          option('keep', false, '永久会话', '永不自动清理', TempShieldIcon),
          option('temp', true, '临时会话', '闲置 ' + idleHours + ' 小时后自动清理', TempHourglassIcon),
          note ? e('div', { className: 'mtc-note' }, note) : null) : null

        const panel = panelBody && tempPortal && typeof document !== 'undefined' && document.body
          ? tempPortal(panelBody, document.body)
          : panelBody

        return e('span', { className: 'mtc', ref: rootRef }, capsule, panel)
      }


      let seatDisposers = []
      let styleDisposer
      /* ───────────────────────── speech (3.21.0) ─────────────────────────
         Why the player lives in this file instead of its own module: the browser
         half of this package ships as one `__ModuleLoader__` artefact with no
         bundler behind it. Splitting a 600-line player into its own file would
         buy nothing at runtime and would cost a build step — a large decision
         for a small file. The Host half (`lib/chief/speech.js`) owns the key and
         the network; everything audible lives here, once.

         The four exported functions below are the whole protocol surface, so the
         tests can exercise the shipped code rather than a Node copy of it:
           priorityOf  — which number a source gets (lower wins)
           canInterrupt— whether a newcomer may cut what is playing
           planInterrupt— "cut now / fade out / keep waiting" from RMS samples
           pickShortReport — how a long answer becomes one sayable sentence
         ─────────────────────────────────────────────────────────────────── */
      let speechStyleDisposer = undefined
      const speechMenuDispose = []
      const SPEECH_CSS = `
        .mzs-speech{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;
          border:0;border-radius:6px;background:transparent;color:inherit;opacity:.85;cursor:pointer}
        .mzs-speech:hover{opacity:1;background:rgba(127,127,127,.16)}
        .mzs-speech:disabled{opacity:.35;cursor:default}
        .mzs-speech.is-playing{opacity:1;color:#d97757}
        .mzs-speech .mzs-speech-spin{width:12px;height:12px;border:1.5px solid currentColor;border-right-color:transparent;
          border-radius:50%;animation:mzs-speech-spin .7s linear infinite}
        @keyframes mzs-speech-spin{to{transform:rotate(360deg)}}
        .mzs-speech .mzs-wave rect{transform-box:fill-box;transform-origin:center}
        .mzs-speech.is-playing .mzs-wave rect{animation:mzs-speech-wave .9s ease-in-out infinite}
        .mzs-speech.is-playing .mzs-wave rect:nth-of-type(2){animation-delay:-300ms}
        .mzs-speech.is-playing .mzs-wave rect:nth-of-type(3){animation-delay:-620ms}
        .mzs-speech.is-playing .mzs-wave rect:nth-of-type(4){animation-delay:-160ms}
        .mzs-speech.is-playing .mzs-wave rect:nth-of-type(5){animation-delay:-460ms}
        @keyframes mzs-speech-wave{0%,100%{transform:scaleY(.42)}38%{transform:scaleY(1)}68%{transform:scaleY(.66)}}
        @media (prefers-reduced-motion:reduce){.mzs-speech.is-playing .mzs-wave rect{animation:none}}
      `
      const SPEECH_BASE = '/meru-speak/'
      /* The rules themselves are declared at factory scope (see `module.exports.speech`)
         so the tests pin the code that actually ships; these are the names the
         player below uses. */
      const priorityOf = speechPriorityOf
      const canInterrupt = speechCanInterrupt
      const planInterrupt = speechPlanInterrupt
      const pickShortReport = speechPickShortReport

      /* One player per window. It is created on the first click so a page that
         never speaks never opens an AudioContext. */
      const speech = {
        queue: [],
        current: null,
        audio: null,
        context: null,
        analyser: null,
        source: null,
        samples: [],
        preempt: null,
        raf: 0,
        startedAt: 0,
        config: null,
        muted: new Set(),
        pollTimer: 0,
        /* 3.21.3 — the auto-read driver and the in-memory clip cache. */
        nowTimer: 0,
        sinceTs: 0,
        clipCache: new Map(),
        warming: new Set(),
        /* 3.21.9 — one player, one owner. `token` makes a stale play (one that was
           preempted while it was still awaiting the network) a no-op instead of a
           second voice; `pending` says which button is waiting for its sentence so
           the row shows "loading" for exactly that button and nothing else. */
        token: 0,
        pending: '',
        lastClickId: '',
        lastClickAt: 0,
        pcm: null,
        pcmStop: null,
        pcmAbort: null,
        pcmSources: [],
        listeners: new Set(),
        seq: 0,
      }

      const speechNotify = () => {
        for (const listener of [...speech.listeners]) {
          try { listener() } catch (error) { /* a dead listener must not stop the player */ }
        }
      }

      const speechSubscribe = (listener) => {
        speech.listeners.add(listener)
        return () => { speech.listeners.delete(listener) }
      }

      /* Every Host call is bounded. A request that never comes back used to keep
         the button spinning forever with nothing to show for it; ten seconds is
         longer than a ledger read and shorter than a user's patience. */
      const speechFetch = async (path, options, timeoutMs = 10000) => {
        const control = typeof AbortController === 'function' ? new AbortController() : null
        const timer = control === null ? 0 : setTimeout(() => control.abort(), timeoutMs)
        try {
          const res = await fetch(SPEECH_BASE + path, {
            cache: 'no-store',
            ...(control === null ? {} : { signal: control.signal }),
            ...options,
          })
          if (res.status === 204) return null
          const body = await res.json().catch(() => null)
          return body
        } finally {
          if (timer !== 0) clearTimeout(timer)
        }
      }

      const speechLoadConfig = async () => {
        try {
          const body = await speechFetch('config')
          if (body && body.ok === true) {
            speech.config = body
            speech.muted = new Set(Array.isArray(body.mutedSessions) ? body.mutedSessions : [])
          }
        } catch (error) { /* no Host route yet: stay silent */ }
        return speech.config
      }

      const speechReport = (item, status, playedMs) => {
        if (!item || typeof item.id !== 'string') return
        void fetch(SPEECH_BASE + 'report', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: item.id, status, playedMs }),
          cache: 'no-store',
        }).catch(() => {})
      }

      /* Priority order, then arrival order — a stable sort so two clips at the
         same priority are spoken in the order they were asked for. */
      const speechQueueLimit = () => {
        const limit = speech.config?.queueLimit
        return typeof limit === 'number' && limit >= 1 ? limit : 3
      }

      /* The local queue holds what this page decided to say (the play button and
         the auto reading). It is bounded: when it is full the oldest auto reading
         gives way, so a busy session cannot pile up hours of speech. A clip that
         somebody asked for by hand is never the one dropped. */
      const speechTrimQueue = () => {
        while (speech.queue.length > speechQueueLimit()) {
          const dropped = speech.queue.findIndex((queued) => queued.source === 'auto')
          if (dropped === -1) break
          speech.queue.splice(dropped, 1)
        }
      }

      /* A sentence nobody picked up must not be spoken an hour later, so every
         entry carries the moment it was queued and the pump throws away what is
         older than `autoExpireSeconds` before it looks at anything else. */
      const speechExpireQueue = () => {
        const seconds = speech.config?.autoExpireSeconds
        const keep = typeof seconds === 'number' && seconds >= 1 ? seconds : 90
        const cutoff = Date.now() - keep * 1000
        speech.queue = speech.queue.filter((queued) => !(typeof queued.queuedAt === 'number' && queued.queuedAt < cutoff))
      }

      const speechEnqueue = (entry) => {
        speech.seq += 1
        const item = { seq: speech.seq, queuedAt: Date.now(), priority: typeof entry.priority === 'number' ? entry.priority : 2, ...entry }
        const at = speech.queue.findIndex((other) => other.priority > item.priority)
        if (at < 0) speech.queue.push(item)
        else speech.queue.splice(at, 0, item)
        speechTrimQueue()
        /* A more important clip does not silence the current one by force: it
           earns the right to stop it (see speechWatchPreemption), and only in a
           silence valley or after the window runs out.

           A click is different: the user pressed play on a specific message, so
           that sentence wins at once — even over another click. It is a hard
           stop, not a negotiation: a streamed clip and an <audio> clip both go
           silent here, so two sentences can never be heard together. */
        if (item.source === 'button') {
          speechStopCurrent()
          speech.pending = ''
        } else if (speech.current && canInterrupt(speech.current.priority, item.priority, item.source)) {
          if (!speech.preempt || item.priority < speech.preempt.priority) {
            speech.preempt = { askedAt: performance.now(), priority: item.priority, seq: item.seq }
          }
          const windowMs = speech.config?.interruptWindowMs ?? 2000
          setTimeout(() => speechWatchPreemption(true), Math.max(0, windowMs))
        }
        speechNotify()
        void speechPump()
        return item
      }

      /* Silence whatever is playing, right now, and report it as interrupted.
         Every playback path starts by calling this, so "only one voice" is a
         property of the player and not something each caller has to remember. */
      const speechStopCurrent = (options) => {
        const report = !options || options.report !== false
        const current = speech.current
        speech.token += 1
        if (current && report) {
          const playedMs = Math.max(0, Math.round(performance.now() - speech.startedAt))
          speechReport(current, 'interrupted', playedMs)
        }
        if (typeof speech.pcmStop === 'function') {
          try { speech.pcmStop() } catch (error) { /* already stopped */ }
        }
        speech.pcmStop = null
        speech.pcmSources = []
        if (speech.audio) {
          const audio = speech.audio
          speech.audio = null
          try { audio.onended = null; audio.onerror = null; audio.pause() } catch (error) { /* already gone */ }
          try { audio.src = '' } catch (error) { /* already detached */ }
        }
        speechStopSampling()
        speech.current = null
        speech.preempt = null
        speech.samples = []
      }

      /* "This button, and only this button, is waiting for its sentence." */
      const speechPendingSet = (messageId) => {
        speech.pending = messageId === undefined || messageId === null ? '' : messageId
        speechNotify()
      }

      const speechPendingClear = (messageId) => {
        if (speech.pending !== messageId) return
        speech.pending = ''
        speechNotify()
      }

      /**
       * The interrupt protocol, in one place: cut only in a silence valley, fade
       * when the window runs out. `force` means the window is over — no more
       * waiting for a valley, fade now.
       */
      const speechWatchPreemption = (force) => {
        const current = speech.current
        const asked = speech.preempt
        if (!current || !asked) return
        const now = performance.now()
        const action = planInterrupt({
          playingPriority: current.priority,
          incomingPriority: asked.priority,
          samples: speech.samples,
          elapsedMs: force === true ? Number.MAX_SAFE_INTEGER : now - asked.askedAt,
          windowMs: speech.config?.interruptWindowMs ?? 2000,
          silenceDb: speech.config?.interruptSilenceDb ?? -45,
          consecutive: 3,
        })
        if (action !== 'cut' && action !== 'fade') return
        speech.preempt = null
        speechPreempt(action)
      }

      const speechStopSampling = () => {
        if (speech.raf !== 0) { cancelAnimationFrame(speech.raf); speech.raf = 0 }
      }

      const speechStartSampling = () => {
        speechStopSampling()
        const tick = () => {
          if (!speech.analyser) { speech.raf = 0; return }
          const buffer = new Uint8Array(speech.analyser.fftSize)
          speech.analyser.getByteTimeDomainData(buffer)
          let sum = 0
          for (const value of buffer) {
            const centred = (value - 128) / 128
            sum += centred * centred
          }
          speech.samples.push(Math.sqrt(sum / buffer.length))
          if (speech.samples.length > 12) speech.samples.shift()
          speechWatchPreemption(false)
          speech.raf = requestAnimationFrame(tick)
        }
        speech.raf = requestAnimationFrame(tick)
      }

      const speechFadeOut = (ms) => {
        const audio = speech.audio
        if (!audio) return
        const from = audio.volume
        const startedAt = performance.now()
        const step = () => {
          const progress = Math.min(1, (performance.now() - startedAt) / Math.max(1, ms))
          audio.volume = Math.max(0, from * (1 - progress))
          if (progress < 1 && speech.audio === audio) requestAnimationFrame(step)
        }
        requestAnimationFrame(step)
      }

      /** End the current clip early; `after` is 'cut' or 'fade'. */
      const speechPreempt = (after) => {
        const current = speech.current
        if (!current) return
        /* A streamed sentence has no <audio> element to pause and no volume to
           ramp, so a cut is a stop: the chunks already scheduled are silenced
           and the rest of the stream is abandoned. The same hard stop applies
           when a click asked for a different message. */
        if (!speech.audio || after === 'cut') {
          speechStopCurrent()
          speechNotify()
          void speechPump()
          return
        }
        const playedMs = Math.max(0, Math.round(performance.now() - speech.startedAt))
        speechFadeOut(speech.config?.fallbackFadeMs ?? 200)
        const token = speech.token
        setTimeout(() => {
          /* Another sentence took over while this one was fading: it already
             stopped the audio and reported it. */
          if (speech.token !== token) return
          speechStopCurrent({ report: false })
          speechReport(current, 'interrupted', playedMs)
          speechNotify()
          void speechPump()
        }, speech.config?.fallbackFadeMs ?? 200)
      }

      const speechFinish = () => {
        /* Normal end: the clip already reported itself. */
        speechStopCurrent({ report: false })
        speechNotify()
        void speechPump()
      }

      /* ── streaming playback (3.21.7) ──────────────────────────────────────
         "点一下不能直接播放" was never a lookup problem. One whole mp3 took
         3.3 s for 45 characters, and a long answer took far longer; the spinner
         was simply that wait. The provider streams the same sentence as PCM
         (24 kHz, s16le, mono), so the Host forwards it as SSE and this side
         schedules every chunk on one AudioContext: the first sound lands in
         about a second, and the sentence keeps arriving while it plays. */
      const SPEECH_PCM_RATE = 24000
      const speechPcmContext = () => {
        const Ctor = window.AudioContext || window.webkitAudioContext
        if (typeof Ctor !== 'function') return null
        if (!speech.pcm) {
          try { speech.pcm = new Ctor({ sampleRate: SPEECH_PCM_RATE }) } catch (error) { speech.pcm = new Ctor() }
        }
        if (speech.pcm.state === 'suspended') void speech.pcm.resume()
        return speech.pcm
      }
      const speechPcmBytes = (base64) => {
        const raw = atob(base64)
        const out = new Uint8Array(raw.length)
        for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i) & 0xff
        return out
      }
      /**
       * Play one sentence from the Host's PCM stream.
       * @returns {Promise<string>} `'played'` when the sentence was heard,
       *          `'aborted'` when something else took over mid-stream (the caller
       *          must NOT fall back then — that is how a cut message came back as
       *          mp3 and talked over the one the user had just picked),
       *          `'empty'`/`'error'` when no audio arrived at all.
       */
      const speechPlayStream = async (item, token, options = {}) => {
        /* 3.22.0: one sentence of a summary plays with `report: false` — the
           whole summary reports once, at the end. */
        const reporting = options.report !== false
        const context = speechPcmContext()
        if (context === null) return 'empty'
        const abort = new AbortController()
        const sources = []
        let failed = ''
        let nextAt = 0
        let chunks = 0
        speech.pcmAbort = abort
        speech.pcmSources = sources
        speech.pcmStop = () => {
          try { abort.abort() } catch (error) { /* already closed */ }
          for (const source of sources) { try { source.stop() } catch (error) { /* already ended */ } }
        }
        const queue = (bytes) => {
          const frames = Math.floor(bytes.byteLength / 2)
          if (frames === 0) return
          const buffer = context.createBuffer(1, frames, SPEECH_PCM_RATE)
          const view = new DataView(bytes.buffer, bytes.byteOffset, frames * 2)
          const channel = buffer.getChannelData(0)
          for (let i = 0; i < frames; i += 1) channel[i] = view.getInt16(i * 2, true) / 32768
          const source = context.createBufferSource()
          source.buffer = buffer
          source.connect(context.destination)
          /* Back to back, with a small lead so a late chunk never gaps: the
             next buffer starts where the previous one stops, not "now". */
          const at = Math.max(context.currentTime + 0.03, nextAt)
          source.start(at)
          nextAt = at + buffer.duration
          sources.push(source)
          chunks += 1
        }
        const drain = (block) => {
          for (const line of block.split('\n')) {
            if (!line.startsWith('data:')) continue
            const payload = line.slice(5).trim()
            if (payload === '') continue
            let parsed
            try { parsed = JSON.parse(payload) } catch { continue }
            if (typeof parsed.error === 'string') { failed = parsed.error; continue }
            if (typeof parsed.audio !== 'string' || parsed.audio === '') continue
            queue(speechPcmBytes(parsed.audio))
          }
        }
        try {
          const res = await fetch(SPEECH_BASE + 'stream', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: item.text, voice: item.voice }),
            cache: 'no-store',
            signal: abort.signal,
          })
          if (!res.ok || !res.body) failed = `HTTP ${res.status}`
          else {
            const reader = res.body.getReader()
            const decoder = new TextDecoder()
            let buffer = ''
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              buffer += decoder.decode(value, { stream: true })
              let cut = buffer.indexOf('\n\n')
              while (cut >= 0) {
                drain(buffer.slice(0, cut))
                buffer = buffer.slice(cut + 2)
                cut = buffer.indexOf('\n\n')
              }
            }
            if (buffer.trim() !== '') drain(buffer)
          }
        } catch (error) {
          if (abort.signal.aborted) { failed = '' } else failed = String((error && error.message) || error)
        }
        if (chunks === 0) {
          speech.pcmStop = null
          speech.pcmSources = []
          speech.pcmAbort = null
          if (abort.signal.aborted || speech.token !== token) return 'aborted'
          if (failed !== '') diag('speech-stream-failed', { msg: failed })
          return 'error'
        }
        /* Hold `speech.current` until the last scheduled buffer has played, so
           the button keeps its animation and a new sentence queues behind it. */
        const remaining = Math.max(0, (nextAt - context.currentTime) * 1000)
        await new Promise((resolve) => { setTimeout(resolve, remaining + 90) })
        if (speech.token !== token || abort.signal.aborted) return 'aborted'
        const playedMs = Math.max(0, Math.round(performance.now() - speech.startedAt))
        speech.pcmStop = null
        speech.pcmSources = []
        speech.pcmAbort = null
        /* An interruption has already reported and finished this item; report
           twice would double-count a sentence that was cut on purpose.
           `options.identity` lets a summary sentence play as its own text while
           the item the button holds stays the one in `speech.current`. */
        if (speech.current !== (options.identity === undefined ? item : options.identity)) return 'aborted'
        if (reporting) {
          speechReport(item, 'played', playedMs)
          speechFinish()
        }
        return 'played'
      }

      const speechSummaryEnabled = () => !!speech.config && !!speech.config.summary && speech.config.summary.enabled === true

      /* 3.22.0: ask the model what to say, then say the sentences as they come.
         The model call is one request; the answer arrives sentence by sentence,
         so the first clip starts while the rest is still being written. */
      const speechSummarise = async (item, token) => {
        if (!speechSummaryEnabled()) return 'skip'
        if (item.messageId === undefined || item.messageId === null) return 'skip'
        if (item.source === 'mps_speak') return 'skip'
        const at = performance.now()
        let res
        try {
          res = await fetch(SPEECH_BASE + 'summary', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: item.text, voice: item.voice }),
          })
        } catch (error) {
          diag('speech-summary-failed', { code: 'fetch', ms: Math.round(performance.now() - at) })
          return 'skip'
        }
        if (!res.ok || res.body === null) {
          diag('speech-summary-failed', { code: 'http-' + res.status, ms: Math.round(performance.now() - at) })
          return 'skip'
        }
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffered = ''
        let mode = ''
        let sentences = 0
        let summaryText = ''
        let failure = ''
        let problem = null
        let provider = ''
        let model = ''
        const take = async (event) => {
          if (event === null || typeof event !== 'object') return
          if (typeof event.mode === 'string') mode = event.mode
          if (event.done === true) {
            sentences = Number.isFinite(event.sentences) ? event.sentences : sentences
            if (typeof event.provider === 'string') provider = event.provider
            if (typeof event.model === 'string') model = event.model
            return
          }
          if (typeof event.error === 'string') { failure = event.error; return }
          if (typeof event.sentence !== 'string' || event.sentence.trim() === '') return
          sentences += 1
          summaryText = summaryText === '' ? event.sentence : summaryText + event.sentence
          if (mode === 'buffered') return
          /* Stream: play this sentence before reading the next, so the first
             words are heard within one synthesis round trip. */
          const outcome = await speechPlayStream({ ...item, text: event.sentence }, token, { report: false, identity: item })
          if (outcome === 'aborted') throw new Error('aborted')
          if (outcome === 'error' || outcome === 'empty') {
            if (sentences === 1) throw new Error('first-sentence')
            failure = 'speech-' + outcome
          }
        }
        try {
          for (;;) {
            const step = await reader.read()
            if (step.done === true) break
            buffered += decoder.decode(step.value, { stream: true })
            let cut = buffered.indexOf('\n\n')
            while (cut !== -1) {
              const block = buffered.slice(0, cut)
              buffered = buffered.slice(cut + 2)
              const line = block.split('\n').find((one) => one.startsWith('data: '))
              if (line !== undefined) {
                try { await take(JSON.parse(line.slice(6))) } catch (error) {
                  if (String(error && error.message) === 'aborted') throw error
                  if (String(error && error.message) === 'first-sentence') { failure = 'speech-error' }
                }
              }
              cut = buffered.indexOf('\n\n')
            }
            if (speech.token !== token) return 'aborted'
          }
        } catch (error) {
          if (String(error && error.message) === 'aborted') return 'aborted'
          failure = failure === '' ? 'client' : failure
        }
        const ms = Math.round(performance.now() - at)
        if (failure !== '' || sentences === 0) {
          diag('speech-summary-failed', { code: failure === '' ? 'empty' : failure, ms, mode })
          return 'skip'
        }
        diag('speech-summary', { chars: summaryText.length, sentences, ms, provider, model, mode: mode === '' ? 'stream' : mode })
        if (mode === 'buffered') {
          if (summaryText.trim() === '') {
            diag('speech-summary-failed', { code: 'empty', ms, mode })
            return 'skip'
          }
          /* fish has no streaming channel: the whole summary is synthesised and
             played once. The diag above says which.
           */
          item.text = summaryText.trim()
          item.summaryOf = item.messageId
          return 'skip'
        }
        if (speech.token !== token) return 'aborted'
        speechReport(item, 'played', Math.round(performance.now() - speech.startedAt))
        speechFinish()
        return 'played'
      }

      const speechPlay = async (item) => {
        if (typeof item.text !== 'string' || item.text.trim() === '') { void speechPump(); return }
        /* Streaming first: the whole-clip route below is the fallback for a
           provider that will not stream, not the normal path.

           `token` is this play's identity. Anything that stops it (a click on
           another message, a stop, another clip starting) bumps the token, and
           every await below re-checks it — a play that lost ownership returns
           without falling back, so a sentence the user cut can never come back
           from the network and talk over the one they picked. */
        speech.token += 1
        const token = speech.token
        speech.current = item
        speech.pending = ''
        speech.startedAt = performance.now()
        speech.samples = []
        speechNotify()
        const summarised = await speechSummarise(item, token)
        if (summarised === 'played' || summarised === 'aborted') return
        if (speech.token !== token) return
        const streamed = await speechPlayStream(item, token)
        if (streamed === 'played' || streamed === 'aborted') return
        if (speech.token !== token) return
        speech.current = null
        /* A clip this machine already made starts immediately: the round trip to
           the provider is the several seconds the user complained about. */
        const cacheKey = speechClipKeyOf(item.messageId, item.voice, item.summaryOf === undefined ? '' : '~summary')
        const cachedUrl = item.messageId === undefined || item.messageId === null ? undefined : speechClipGet(cacheKey)
        let bytes
        let url = cachedUrl
        if (url === undefined) {
          try {
            const res = await fetch(SPEECH_BASE + 'synthesize', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ text: item.text, voice: item.voice }),
              cache: 'no-store',
            })
            if (!res.ok || !(res.headers.get('content-type') ?? '').startsWith('audio/')) {
              if (speech.token !== token) return
              speechReport(item, 'failed', 0)
              speechFinish()
              return
            }
            bytes = await res.blob()
          } catch (error) {
            if (speech.token !== token) return
            speechReport(item, 'failed', 0)
            speechFinish()
            return
          }
          if (speech.token !== token) return
          url = URL.createObjectURL(bytes)
          /* Only clips that belong to a message are worth keeping: a `mps_speak`
             sentence has no id to ask for twice. */
          if (item.messageId !== undefined && item.messageId !== null) speechClipPut(cacheKey, url)
        }
        const keepUrl = url === cachedUrl
        if (speech.token !== token) {
          if (!keepUrl) URL.revokeObjectURL(url)
          return
        }
        const audio = new Audio(url)
        speech.current = item
        speech.audio = audio
        speech.startedAt = performance.now()
        speech.samples = []
        try {
          const AudioContextCtor = window.AudioContext || window.webkitAudioContext
          if (typeof AudioContextCtor === 'function') {
            if (!speech.context) speech.context = new AudioContextCtor()
            /* Every clip is a fresh <audio>, so the analyser has to follow it:
               a source node left on the previous element reads silence, and the
               valley detector would then cut the next clip immediately. */
            if (speech.source) { try { speech.source.disconnect() } catch (error) { /* already detached */ } }
            speech.source = speech.context.createMediaElementSource(audio)
            speech.analyser = speech.context.createAnalyser()
            speech.analyser.fftSize = 256
            speech.source.connect(speech.analyser)
            speech.analyser.connect(speech.context.destination)
            if (speech.context.state === 'suspended') void speech.context.resume()
          }
        } catch (error) { speech.analyser = null }
        audio.onended = () => {
          const playedMs = Math.max(0, Math.round(performance.now() - speech.startedAt))
          speechReport(item, 'played', playedMs)
          if (!keepUrl) URL.revokeObjectURL(url)
          speechFinish()
        }
        audio.onerror = () => {
          speechReport(item, 'failed', 0)
          if (!keepUrl) URL.revokeObjectURL(url)
          speechFinish()
        }
        if (speech.analyser) speechStartSampling()
        try { await audio.play() } catch (error) {
          /* Autoplay policy: a page that has not been clicked cannot start audio.
             Report it instead of silently dropping the sentence. */
          speechReport(item, 'failed', 0)
          if (!keepUrl) URL.revokeObjectURL(url)
          speechFinish()
        }
      }

      /** Play whatever should be next, or go quiet. */
      const speechPump = async () => {
        if (speech.current) return
        speechExpireQueue()
        const next = speech.queue.shift()
        if (next === undefined) { speechNotify(); return }
        speechNotify()
        await speechPlay(next)
      }

      /* The Host mailbox: `mps_speak` puts a sentence here and the browser takes
         it on the next tick. 700 ms is short enough to feel immediate and long
         enough that an idle page costs nothing measurable.

         It only runs while speech is on. A timer that re-arms forever keeps the
         page (and any test harness that activates this half) alive for as long as
         the process runs, so an installation with speech switched off — the
         default — must pay nothing at all. */
      const speechPollStart = () => {
        if (speech.pollTimer !== 0) return
        if (speech.config?.enabled !== true) return
        const tick = async () => {
          if (speech.config?.enabled !== true) { speech.pollTimer = 0; return }
          speech.pollTimer = setTimeout(tick, 700)
          try {
            const body = await speechFetch('pending')
            if (body && body.ok === true && body.item) {
              speechEnqueue({ ...body.item, source: 'tool', fromHost: true })
            }
          } catch (error) { /* Host down: keep polling quietly */ }
        }
        speech.pollTimer = setTimeout(tick, 700)
      }
      const speechPollStop = () => {
        if (speech.pollTimer !== 0) { clearTimeout(speech.pollTimer); speech.pollTimer = 0 }
      }

      /* ── the clip cache (3.21.3) ──────────────────────────────────────────
         "我点播放的时候太慢了" is the synthesis round trip, not the decode: the
         click used to travel to the Host, wait for the provider, and only then
         start audio. A clip that has been synthesized once is now kept in memory
         — keyed by message + voice + model — so the second play starts at once.

         It never touches disk: one mp3 per answer grows without bound, and
         `speech.json` is configuration, not a cache. */
      const SPEECH_CLIP_LIMIT = 8
      const speechClipGet = (key) => {
        if (!speech.clipCache.has(key)) return undefined
        const url = speech.clipCache.get(key)
        /* Re-insert so the oldest key is always first: Map keeps insertion order,
           which is all an LRU of eight needs. */
        speech.clipCache.delete(key)
        speech.clipCache.set(key, url)
        return url
      }
      const speechClipPut = (key, url) => {
        if (speech.clipCache.has(key)) { const old = speech.clipCache.get(key); if (old !== url) URL.revokeObjectURL(old) }
        for (const gone of speechClipStore(speech.clipCache, key, url, SPEECH_CLIP_LIMIT)) {
          if (typeof gone === 'string') URL.revokeObjectURL(gone)
        }
      }
      /* `tag` keeps a summary clip away from the clip of the message it summarised. */
      const speechClipKeyOf = (messageId, voice, tag = '') => speechCacheKey(String(messageId) + tag, voice, speech.config?.model)

      /* 3.21.7 dropped the click-time warm-up: it synthesised a whole clip the
         click then played as one file, which is exactly the wait streaming
         removes — and it charged the provider twice per click. */

      /* ── auto-read, from outside the Session (3.21.3) ─────────────────────
         The component that used to carry this only mounts while its Session is
         open, so a page sitting on the Session list never spoke — which is the
         opposite of the design intent. The driver lives here instead: every
         1.5 s it asks the Host what was answered since `sinceTs`, the Host
         filters (speech on, not muted, Session is hot), and the newest answer
         is the only one played. Everything older is backlog and is dropped —
         `sinceTs` jumps to the newest one immediately, so a page that was
         closed for an hour says one sentence, not sixty. */
      const speechNewStart = () => {
        if (speech.nowTimer !== 0) return
        if (speech.config?.enabled !== true) return
        if (speech.sinceTs === 0) speech.sinceTs = Date.now()
        const tick = async () => {
          if (speech.config?.enabled !== true) { speech.nowTimer = 0; return }
          speech.nowTimer = setTimeout(tick, 1500)
          try {
            const config = speech.config
            if (config === null || config.autoPlay !== true) return
            const count = typeof config.hotCount === 'number' ? config.hotCount : 7
            const minutes = typeof config.hotMinutes === 'number' ? config.hotMinutes : 30
            const body = await speechFetch(`new?since=${Math.floor(speech.sinceTs)}&hotCount=${count}&hotMinutes=${minutes}`)
            if (!body || body.ok !== true || !Array.isArray(body.items) || body.items.length === 0) return
            const newest = speechNewestOf(body.items)
            if (newest === undefined) return
            if (typeof newest.at === 'number' && newest.at > speech.sinceTs) speech.sinceTs = newest.at
            if (speechIsMuted(newest.sessionId)) return
            if (speech.current !== null && speech.current.messageId === newest.messageId) return
            if (autoSpoken.has(newest.messageId)) return
            autoSpoken.add(newest.messageId)
            const text = typeof newest.text === 'string' && newest.text !== ''
              ? speechPickShortReport(newest.text, config.maxChars ?? 300)
              : await speechTextFor(newest.sessionId, newest.messageId)
            if (text === '') return
            const item = { text, voice: undefined, sessionId: newest.sessionId, messageId: newest.messageId }
            speechEnqueue({ ...item, priority: priorityOf('auto'), source: 'auto' })
          } catch (error) { /* Host down: keep polling quietly */ }
        }
        speech.nowTimer = setTimeout(tick, 1500)
      }
      const speechNewStop = () => {
        if (speech.nowTimer !== 0) { clearTimeout(speech.nowTimer); speech.nowTimer = 0 }
      }

      /* The play button's slot hands over a message id and nothing else, so the
         Session is looked up from the ledger index on the Host. One line of diag
         per click is what makes this diagnosable from the browser side. */
      const speechResolveSession = async (messageId) => {
        if (messageId === undefined || messageId === null) return ''
        try {
          const body = await speechFetch(`owner?message=${encodeURIComponent(String(messageId))}`)
          const ok = Boolean(body && body.ok === true && typeof body.sessionId === 'string' && body.sessionId !== '')
          diag('speech-session-resolved', { ok: ok ? '1' : '0', message: String(messageId) })
          return ok ? body.sessionId : ''
        } catch (error) {
          diag('speech-session-resolved', { ok: '0', message: String(messageId), msg: String((error && error.message) || error) })
          return ''
        }
      }

      /** Which session is this, for the mute menu and the hotness check. */
      const speechSessionOf = (props) => {
        const id = props && (props.sessionId ?? props.session?.id ?? props.sessionIdValue)
        return typeof id === 'string' ? id : ''
      }

      const speechIsMuted = (sessionId) => sessionId !== '' && speech.muted.has(sessionId)

      const speechSetMuted = async (sessionId, muted) => {
        if (sessionId === '') return
        if (muted) speech.muted.add(sessionId)
        else speech.muted.delete(sessionId)
        speechNotify()
        try {
          await fetch(SPEECH_BASE + 'mute', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, muted }),
            cache: 'no-store',
          })
        } catch (error) { /* the local set still applies for this page */ }
      }

      /* Five volume bars, drawn here rather than pasted from anywhere: same 16×16
         box as everything else in the action row, and the playing state below
         reuses the very same coordinates so the button does not jump when it
         starts speaking (the first cut animated a taller set of bars and the
         icon grew 70% on click). */
      const SPEECH_BARS = [
        { x: 1.7, y: 5.5, h: 5 },
        { x: 4.4, y: 3.9, h: 8.2 },
        { x: 7.1, y: 2.4, h: 11.2 },
        { x: 9.8, y: 4.5, h: 7 },
        { x: 12.5, y: 5.9, h: 4.2 },
      ]
      const waveBars = () => SPEECH_BARS.map((bar) => e('rect', {
        key: bar.x, x: bar.x, y: bar.y, width: 1.4, height: bar.h, rx: 0.7,
      }))
      /* Idle: the same bars as round-capped strokes. Playing: filled bars that
         breathe in place (`mzs-speech-wave`), never taller than the idle ones. */
      const SpeechIcon = (playing) => (playing
        ? e('svg', {
          className: 'mzs-wave', viewBox: '0 0 16 16', width: 15, height: 15,
          fill: 'currentColor', 'aria-hidden': 'true',
        }, waveBars())
        : e('svg', {
          viewBox: '0 0 16 16', width: 15, height: 15, fill: 'none',
          stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linecap': 'round',
          'aria-hidden': 'true',
        }, e('path', { d: 'M2.4 6.2v3.6M5.1 4.6v6.8M7.8 3.1v9.8M10.5 5.2v5.6M13.2 6.6v2.8' })))

      /* The play button. It sits in the assistant action row, which hands over a
         `messageId` and nothing else — the sentence itself is read back from the
         Session's ledger through the Host, so what is spoken is the message that
         was actually recorded, not a field of some node shape we guessed at.
         3.21.3 moved auto-play out of this component: it only mounts while its
         Session is open, so a page on the Session list never spoke. The driver
         is `speechNewStart()` below; the button is just a button. */
      const autoSpoken = new Set()
      const SpeechAction = (props) => {
        const messageId = props && props.messageId
        const sessionId = speechSessionOf(props)
        /* The visual state is the player's, not this component's: `playing` means
           this message is the one being spoken, `pending` means this button is
           waiting for its sentence. Holding a local `busy` flag made every button
           look busy on its own schedule (and kept looking busy for the whole
           8-second safety window), so several buttons could appear to play at
           once. */
        const [state, setState] = React.useState('idle')
        const [hint, setHint] = React.useState('')
        React.useEffect(() => {
          const sync = () => {
            const current = speech.current
            if (current !== null && current.messageId === messageId) setState('playing')
            else if (speech.pending === messageId) setState('pending')
            else setState('idle')
          }
          sync()
          return speechSubscribe(sync)
        }, [messageId])
        /* A click has to look alive at once, and it has to end the sentence that
           is playing before it starts its own: one voice, never two. */
        const click = () => {
          setHint('')
          /* One physical press must be one decision. A press that arrives within
             a moment of the previous one on the same button is the same press
             seen twice (pointer + click), and reading it twice turned "stop"
             into "stop, then start again". */
          const now = performance.now()
          if (messageId === speech.lastClickId && now - speech.lastClickAt < 250) return
          speech.lastClickId = messageId
          speech.lastClickAt = now
          /* The button is a switch for its own message: pressing it while that
             message is playing stops it, and it stays stopped — the next press
             is what starts it again from the beginning. */
          if (speech.current !== null && speech.current.messageId === messageId) {
            diag('speech-click-stop', { message: String(messageId) })
            speechStopCurrent()
            speechNotify()
            void speechPump()
            return
          }
          speechPendingSet(messageId)
          void (async () => {
            const startedAt = performance.now()
            try {
              let target = speechSessionOf(props)
              /* In memory first: the page already holds the message it is showing,
                 so the common click never asks the Host anything. */
              let text = speechTextInMemory(target, messageId)
              const memHit = text !== ''
              if (!memHit) text = await speechTextFor(target, messageId)
              let ownerTried = false
              if (speechFetchPlan({ session: target, hasText: text !== '', ownerTried: false }) === 'owner') {
                ownerTried = true
                const owner = await speechResolveSession(messageId)
                if (owner !== '') {
                  target = owner
                  text = speechTextInMemory(owner, messageId)
                  if (text === '') text = await speechTextFor(owner, messageId)
                }
              }
              diag('speech-click', {
                session: target,
                message: String(messageId),
                textLen: String(text.length),
                memory: memHit ? '1' : '0',
                owner: ownerTried ? '1' : '0',
                ms: String(Math.round(performance.now() - startedAt)),
              })
              if (speechFetchPlan({ session: target, hasText: text !== '', ownerTried }) === 'play') {
                const item = { text, voice: undefined, sessionId: target, messageId }
                speechEnqueue({ ...item, priority: priorityOf('button'), source: 'button' })
              } else {
                speechPendingClear(messageId)
                setHint('这条消息读不到原文')
                setTimeout(() => setHint(''), 4000)
              }
            } catch (error) {
              diag('speech-click-error', { message: String(messageId), msg: String((error && error.message) || error) })
              speechPendingClear(messageId)
              setHint('朗读失败：' + String((error && error.message) || error))
              setTimeout(() => setHint(''), 4000)
            }
          })()
        }
        return e('button', {
          type: 'button',
          className: `mzs-speech${state === 'idle' ? '' : ' is-playing'}`,
          title: hint === '' ? (state === 'playing' ? '停止朗读' : '朗读这条消息') : hint,
          'aria-label': hint === '' ? (state === 'playing' ? '停止朗读' : '朗读这条消息') : hint,
          onClick: click,
        }, SpeechIcon(state !== 'idle'))
      }

      /* The sentence is already in this page: the open conversation holds its own
         events, so the text is one map lookup away, not a disk read. Read it from
         `ctx.sessions.binding(id).eventSource` first — that is literally the
         message the user is pointing at — and fall back to the Host only for a
         message older than the window this page has loaded (the Host can walk the
         whole ledger; the page cannot). */
      const speechTextInMemory = (sessionId, messageId) => {
        if (typeof sessionId !== 'string' || sessionId === '') return ''
        try {
          const sessions = ctx.get ? ctx.get('sessions') : undefined
          if (!sessions || typeof sessions.binding !== 'function') return ''
          const binding = sessions.binding(sessionId)
          const source = binding ? binding.eventSource : undefined
          const snapshot = source && typeof source.getSnapshot === 'function' ? source.getSnapshot() : undefined
          const entries = snapshot && Array.isArray(snapshot.entries) ? snapshot.entries : []
          return speechTextFromEntries(entries, messageId)
        } catch (error) {
          diag('speech-memory-failed', { msg: String((error && error.message) || error) })
          return ''
        }
      }

      /* The Host's copy of the same sentence, for anything older than the loaded
         window. One id in, one string out, and nothing to keep in sync. */
      const speechTextFor = async (sessionId, messageId) => {
        if (typeof sessionId !== 'string' || sessionId === '' || messageId === undefined || messageId === null) return ''
        try {
          const query = `message?session=${encodeURIComponent(sessionId)}&message=${encodeURIComponent(String(messageId))}`
          const body = await speechFetch(query)
          return body && typeof body.text === 'string' ? body.text : ''
        } catch (error) { return '' }
      }

      /* The `…` menu line: mute / unmute auto-play for one Session. It only ever
         touches auto-play — a clip the user asked for by hand still speaks. */
      const installSpeechMenu = () => {
        /* Reading ctx.contextMenus throws outright when the package is not injected
           ("cannot get property 'contextMenus' without inject"), so the read itself
           is guarded: a missing menu provider loses the mute line, nothing else. */
        let menus
        try { menus = ctx && ctx.contextMenus } catch (error) { menus = null }
        if (!menus || typeof menus.register !== 'function' || speechMenuDispose.length > 0) return
        /* Two targets, because the line is worth reaching from wherever the user
           right-clicks. `sessionHeader` is the `…` button at the top of an open
           Session — the menu dsh-meru puts 复制/下载/更新 into; `session` is the
           row in the Session list. 3.21.2 registered `session` only, so the line
           never showed up in the header menu the user was actually opening. */
        const item = {
          resolve: (target) => {
            const sessionId = target && target.sessionId ? String(target.sessionId) : ''
            if (sessionId === '') return []
            const muted = speechIsMuted(sessionId)
            return [{
              id: 'dsh-zhou-speech-mute-toggle',
              label: muted ? '取消静音（恢复自动朗读）' : '静音自动朗读',
              run: () => { void speechSetMuted(sessionId, !muted) },
            }]
          },
        }
        try {
          for (const target of ['sessionHeader', 'session']) {
            const dispose = menus.register(Object.assign({ id: `dsh-zhou-speech-mute-${target}`, target, order: 900 }, item))
            if (typeof dispose === 'function') speechMenuDispose.push(dispose)
          }
        } catch (error) { diag('speech-menu-failed', { msg: String((error && error.message) || error) }) }
      }
      const dropSpeechMenu = () => {
        for (const dispose of speechMenuDispose.splice(0)) { try { dispose() } catch (error) {} }
      }

      const installSpeechStyles = () => {
        if (speechStyleDisposer) return
        if (document.getElementById('mzs-speech-style')) { speechStyleDisposer = () => {}; return }
        const el = document.createElement('style')
        el.id = 'mzs-speech-style'
        el.textContent = SPEECH_CSS
        document.head.append(el)
        speechStyleDisposer = () => { document.getElementById('mzs-speech-style')?.remove() }
      }
      const dropSpeechStyles = () => {
        if (!speechStyleDisposer) return
        try { speechStyleDisposer() } catch (error) {}
        speechStyleDisposer = undefined
      }

      const installStyles = () => {
        if (styleDisposer) return
        let el = document.getElementById('msv-style')
        if (!el) {
          el = document.createElement('style')
          el.id = 'msv-style'
          el.textContent = CSS
          document.head.append(el)
        }
        styleDisposer = () => { const node = document.getElementById('msv-style'); if (node) node.remove() }
      }
      const dropStyles = () => {
        if (!styleDisposer) return
        try { styleDisposer() } catch (error) {}
        styleDisposer = undefined
      }

      const install = (name, build) => {
        try {
          const dispose = slots.inject(name, build)
          if (typeof dispose === 'function') seatDisposers.push(dispose)
          diag('injected', { slot: name })
        } catch (error) { diag('inject-failed', { slot: name, msg: String((error && error.message) || error) }) }
      }

      /* dsh-meru 的窄条（rail）扩展口：关系图挂 head，任务和消息表挂 tail。
         window.__dshMeruRail 由 dsh-meru 客户端在它自己的模块加载时挂上，加载顺序不保证，
         所以这里没有就每 500ms 看一眼，最多看 60 秒；关掉关系图/卸载时把入口一并撤掉。 */
      let railDisposers = []
      let railWaitTimer = null
      const openMainPanel = (panelId) => {
        let layout
        try { layout = ctx && typeof ctx.get === 'function' ? ctx.get('layout') : undefined } catch (error) { layout = undefined }
        if (!layout || typeof layout.selectPanel !== 'function') return false
        try { layout.selectPanel(panelId); return true } catch (error) {
          console.warn('dsh-zhou: selectPanel failed', error)
          return false
        }
      }
      const dropRailEntries = () => {
        if (railWaitTimer !== null) {
          try { window.clearInterval(railWaitTimer) } catch (error) {}
          railWaitTimer = null
        }
        for (const dispose of railDisposers.splice(0)) { try { dispose() } catch (error) {} }
      }
      const mountRailEntries = () => {
        if (railDisposers.length > 0 || railWaitTimer !== null) return
        const tryRegister = () => {
          const api = typeof window !== 'undefined' ? window.__dshMeruRail : undefined
          if (!api || typeof api.register !== 'function') return false
          const graphDispose = api.register({
            zone: 'head', id: 'dsh-zhou-graph', label: '关系图', order: 10,
            icon: e(Icon, null), onClick: () => { openMainPanel('graph') },
          })
          const tasksDispose = api.register({
            zone: 'tail', id: 'dsh-zhou-tasks', label: '任务和消息表', order: 10,
            icon: e(TasksIcon, null), onClick: () => { openMainPanel('tasks') },
          })
          if (typeof graphDispose === 'function') railDisposers.push(graphDispose)
          if (typeof tasksDispose === 'function') railDisposers.push(tasksDispose)
          return true
        }
        if (tryRegister()) return
        let tries = 0
        railWaitTimer = window.setInterval(() => {
          if (tryRegister() || ++tries >= 120) {
            if (railWaitTimer !== null) {
              try { window.clearInterval(railWaitTimer) } catch (error) {}
              railWaitTimer = null
            }
          }
        }, 500)
      }

      const mountSeats = () => {
        if (seatDisposers.length > 0) return
        install('main', () => slots.register({ name: 'main', key: 'graph' }, Page))
        install('sidebar.panellist', () => slots.register({
          name: 'sidebar.panellist', id: 'graph', order: 40,
          label: () => '关系图', locale: 'dsh-zhou',
        }, Icon))
        /* 任务与消息共用这一个座位：独立 key 'tasks'，绝不能复用 'graph'（复用会把关系图页面顶掉）。
           页面内部有两个 tab，tab 选择存在 localStorage。 */
        install('main', () => slots.register({ name: 'main', key: 'tasks' }, BoardPage))
        install('sidebar.panellist', () => slots.register({
          name: 'sidebar.panellist', id: 'tasks', order: 50,
          label: () => '任务', locale: 'dsh-zhou',
        }, TasksIcon))
        /* Temporary-session capsule: the ambient row below the composer card. Its own id
           and order -11 leave the neighbouring workspace chip (dsh-meru, -12) and the
           tok/s + cache readouts (activity 0, usage 1) exactly where they are. */
        install('conversation.composer.dock', () => slots.register({
          name: 'conversation.composer.dock', id: 'dsh-zhou-temp-pill', order: -11,
        }, TempCapsule))
        /* One play button per assistant message. The slot hands over a messageId
           only, which is why the sentence is read back out of the Chat snapshot.
           order 30 puts it after the thumbs (feedback, 10) and after a third-party
           TTS button (xiaomi-mimo-tts, 20) without crowding either. */
        install('conversation.chat.assistant-actions', () => slots.register({
          name: 'conversation.chat.assistant-actions', id: 'dsh-zhou.speak', order: 30,
        }, SpeechAction))
        /* The swap icon shares the header row with the kernel's own preset name: it
           takes the empty utilities seat rather than replacing conversation.session.header,
           which the kernel owns (and re-renders on every preset change). order 20 puts it
           after anything lighter that may land in the same seat. */
        /* The swap icon keeps the utilities seat it was built for (comment above, 3.31.1)
           and now carries a real component: the empty seat was never the fault — the
           component reference resolved to nothing — so it goes back where it belongs. */
        install('conversation.session.header.utilities', () => slots.register({
          name: 'conversation.session.header.utilities', id: 'dsh-zhou-preset-switch', order: 20,
        }, PresetCapsule))
        /* Diagnostic cell on the utilities seat: a plain 8px dot with no hooks, no props,
           no stylesheet of its own. If the dot shows and the capsule elsewhere does not,
           the capsule component is at fault; if neither shows, the seat rejects plugin
           registrations outright. Remove once the capsule is visible. */
        /* Diagnostic dot removed with 3.32.9: the seat was never the problem, and it has
           served its purpose (it rendered where the capsule did not, which is how the
           unresolved component reference was found). */
        mountRailEntries()
      }
      const dropSeats = () => {
        dropRailEntries()
        for (const dispose of seatDisposers.splice(0)) { try { dispose() } catch (error) {} }
      }

      /* The switch has to look like the component was never installed: both seats and the
         view stylesheet go, the settings page stays behind as the way back on. */
      const apply = (next) => {
        enabled = next === true
        if (enabled) {
          installStyles(); installTasksStyles(); installTempStyles(); installPresetStyles(); mountSeats()
          installSpeechStyles(); installSpeechMenu(); void speechLoadConfig()
        .then(() => { speechPollStart(); speechNewStart() })
        .catch(() => {})
        } else {
          dropSeats(); dropStyles(); dropTasksStyles(); dropTempStyles(); dropPresetStyles()
          dropSpeechStyles(); dropSpeechMenu(); speechPollStop(); speechNewStop()
        }
      }

      const Section = () => {
        const [on, setOn] = React.useState(enabled)
        const [alpha, setAlpha] = React.useState(Math.round(bridge.alpha * 100))
        const [size, setSize] = React.useState(Math.round(bridge.size * 100))
        const [link, setLink] = React.useState(Math.round(bridge.link * 100))
        React.useEffect(() => {
          const onChange = (event) => setOn(Boolean(event && event.detail && event.detail.enabled))
          window.addEventListener('meru-graph:enabled', onChange)
          return () => window.removeEventListener('meru-graph:enabled', onChange)
        }, [])
        const toggle = (event) => {
          const next = event.target.checked
          setOn(next)
          writeStore({ enabled: next })
          apply(next)
          window.dispatchEvent(new CustomEvent('meru-graph:enabled', { detail: { enabled: next } }))
        }
        const setBallAlpha = (event) => {
          const value = Number(event.target.value)
          setAlpha(value)
          bridge.setAlpha(Math.min(1, Math.max(0.2, value / 100)))
        }
        const setBallSize = (event) => {
          const value = Number(event.target.value)
          setSize(value)
          bridge.setSize(Math.min(2.4, Math.max(0.4, value / 100)))
        }
        const setLinkGap = (event) => {
          const value = Number(event.target.value)
          setLink(value)
          bridge.setLink(Math.min(1.2, Math.max(0.2, value / 100)))
        }
        return e('div', { className: 'mg-set' },
          e('div', { className: 'mg-switch' },
            e('input', { type: 'checkbox', checked: on, onChange: toggle, 'aria-label': '启用关系图' }),
            e('span', null, on ? '已启用' : '已关闭')),
          e('div', { className: 'mg-hint' },
            '左栏出现「关系图」入口，并占用一个全局面板。关闭后入口与样式一起移除，刷新也不会再出现。'),
          e('div', null,
            e('label', null, '球透明度'),
            e('div', { className: 'mg-row' },
              e('input', { type: 'range', min: 20, max: 100, step: 5, value: alpha, onChange: setBallAlpha, 'aria-label': '球透明度' }),
              e('output', null, alpha + '%'))),
          e('div', null,
            e('label', null, '球大小'),
            e('div', { className: 'mg-row' },
              e('input', { type: 'range', min: 40, max: 240, step: 10, value: size, onChange: setBallSize, 'aria-label': '球大小' }),
              e('output', null, size + '%'))),
          e('div', null,
            e('label', null, '连线边距'),
            e('div', { className: 'mg-row' },
              e('input', { type: 'range', min: 20, max: 120, step: 5, value: link, onChange: setLinkGap, 'aria-label': '连线边距' }),
              e('output', null, link + '%')),
            e('div', { className: 'mg-hint' },
              '每条边的目标长度 = 边距 ×（90 + 40×(离主脑的代数−1) + 5×min(6, 父节点的孩子数)）。改完当场重排，不用刷新。')))
      }

      /* Registered unconditionally: switched off, this page is the only way back on. */
      try {
        slots.inject('settings.section', () => slots.register({
          name: 'settings.section', id: 'meru-graph', order: 40, label: () => '关系图',
        }, Section))
      } catch (error) { diag('settings-failed', { msg: String((error && error.message) || error) }) }

      if (ctx && typeof ctx.effect === 'function') {
        ctx.effect(() => {
          const onToggle = (event) => apply(Boolean(event && event.detail && event.detail.enabled))
          window.addEventListener('meru-graph:enabled', onToggle)
          return () => window.removeEventListener('meru-graph:enabled', onToggle)
        })
        ctx.effect(() => () => { dropSeats(); dropStyles(); dropTasksStyles(); dropTempStyles() })
      }

      /* ===== 每日 token 里程碑弹窗（0.9.0）=====
         本体是 achievement/meru-achievement.js（零依赖、Shadow DOM），由宿主
         `/dsh-zhou-achievement/component.js` 伺服，两个卡面图同源。
         触发只有一处：上面 refreshToday 拿到今日总量之后的那一次比较。
         开关走宿主 `state.json`，设置页「成就弹窗」一节是它的界面。 */
      function __achievementShell(require) {
        const BASE = '/dsh-zhou-achievement'
        const h = React.createElement
        const state = {
          enabled: false,
          threshold: 100000000,
          day: '',
          shownToday: false,
          /* 今天已经弹到第几档（1 = 一亿弹过，2 = 两亿也弹过）。 */
          shownLevel: 0,
          componentUrl: BASE + '/component.js',
          assetBase: BASE + '/assets/',
          loading: null,
          showing: false,
        }

        const pad = (value) => String(value).padStart(2, '0')
        const todayKey = () => {
          const d = new Date()
          return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
        }

        const loadConfig = async () => {
          try {
            const res = await fetch(BASE + '/config', { cache: 'no-store' })
            if (!res.ok) return
            const data = await res.json()
            state.enabled = data.enabled === true
            state.threshold = Number(data.threshold) > 0 ? Number(data.threshold) : state.threshold
            /* 采样节奏在 usage 半边，读这个同一个门槛。 */
            achievementThreshold = state.threshold
            state.day = typeof data.day === 'string' ? data.day : todayKey()
            state.shownToday = data.shownToday === true
            const level = Number(data.shownLevel)
            /* 老宿主只回 shownToday：那就当作一档已弹，行为与从前一致。 */
            state.shownLevel = Number.isFinite(level) && level >= 0 ? level : (state.shownToday ? 1 : 0)
            if (typeof data.componentUrl === 'string') state.componentUrl = data.componentUrl
            if (typeof data.assetBase === 'string') state.assetBase = data.assetBase
          } catch (error) {}
        }

        /* 组件脚本按需取一次：关掉开关的人永远不下载这 24 KB。 */
        const loadComponent = () => {
          if (window.MeruAchievement) return Promise.resolve(window.MeruAchievement)
          if (state.loading) return state.loading
          state.loading = new Promise((resolve, reject) => {
            const script = document.createElement('script')
            script.src = state.componentUrl
            script.async = true
            script.onload = () => resolve(window.MeruAchievement)
            script.onerror = () => reject(new Error('achievement: component failed to load'))
            ;(document.head || document.documentElement).appendChild(script)
          })
          return state.loading
        }

        /* 记下这一天弹到了第几档；同一档刷新多少次都不会再弹，下一亿会。 */
        const claim = (total, level) => {
          state.shownToday = true
          state.shownLevel = Math.max(state.shownLevel, level)
          try {
            fetch(BASE + '/claim', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ day: todayKey(), total: Math.floor(total) }),
            }).catch(() => {})
          } catch (error) {}
        }

        /* 卡片上的数字必须是「此刻的真实用量」，不是采样到的那一份，也不是
           `level * threshold` 这种凑整的里程碑值：17 分钟一次的采样到弹卡时
           早就落后了，而按档位取整会显示成「100,000,000」——那个数根本没人用过。
           `options.force` 由 `window.MeruUsage.show()` 传进来，手动弹卡时不看档位。 */
        const notify = async (total, options = {}) => {
          const value = Number(total)
          const force = options?.force === true
          /* 手动调用（别的插件）不受「每日成就」开关约束，只有自动弹的那一路受。 */
          if ((!state.enabled && !force) || state.showing) return
          let live = options?.live && typeof options.live === 'object' ? options.live : null
          if (live === null && typeof window?.MeruUsage?.today === 'function') {
            try { live = await window.MeruUsage.today() } catch (error) { live = null }
          }
          const real = live && Number.isFinite(Number(live.total)) ? Number(live.total) : value
          if (!Number.isFinite(real)) return
          if (!force && real < state.threshold) return
          /* 每跨过一个 threshold 弹一次：一亿、两亿、三亿…… 已经弹过的档不再弹。 */
          const level = Math.max(1, Math.floor(real / state.threshold))
          if (!force && level <= state.shownLevel) return
          state.showing = true
          loadComponent()
            .then((api) => {
              if (!api || typeof api.show !== 'function') return
              api.show({
                value: Math.round(real).toLocaleString('en-US'),
                unit: 'Tokens',
                bg: state.assetBase + 'bg.webp',
                character: state.assetBase + 'character.webp',
                frame: 'modern',
                mode: 'center',
                duration: 9500,
                sound: true,
              })
              claim(real, level)
            })
            .catch(() => {})
            .then(() => { state.showing = false })
        }

        const setEnabled = async (next) => {
          state.enabled = next === true
          try {
            await fetch(BASE + '/enabled', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ enabled: state.enabled }),
            })
          } catch (error) {}
          window.dispatchEvent(new CustomEvent('meru-achievement:enabled', { detail: { enabled: state.enabled } }))
        }

        const Section = () => {
          const [on, setOn] = React.useState(state.enabled)
          React.useEffect(() => {
            const onChange = (event) => setOn(Boolean(event && event.detail && event.detail.enabled))
            window.addEventListener('meru-achievement:enabled', onChange)
            return () => window.removeEventListener('meru-achievement:enabled', onChange)
          }, [])
          return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: on,
                onChange: (event) => { void setEnabled(event.target.checked) },
                'aria-label': '启用每日成就弹窗',
              }),
              h('span', null, on ? '已启用' : '已关闭')),
            h('div', { style: { opacity: 0.7, fontSize: '12px', lineHeight: 1.6 } },
              '今日 token 累计到 ' + (state.threshold / 1e8).toFixed(1).replace(/\.0$/u, '') +
              ' 亿弹一次 3D 全息成就卡：一亿、两亿、三亿依次弹，每一档只弹一次。开关存在宿主，换个浏览器打开也一样。'))
        }

        const apply = (ctx) => {
          achievementNotify = notify
          try {
            ctx.effect(() => () => { if (achievementNotify === notify) achievementNotify = null }, 'meru-achievement: notify')
          } catch (error) {}
          const slots = ctx && typeof ctx.get === 'function' ? ctx.get('slots') : undefined
          try {
            if (slots && typeof slots.inject === 'function') {
              slots.inject('settings.section', () => slots.register({
                name: 'settings.section', id: 'meru-achievement', order: 41, label: () => '成就弹窗',
              }, Section))
            }
          } catch (error) {}
          void loadConfig()
        }

        return { apply, notify, setEnabled }
      }

      /* usage 组件：没有开关，装上就一直生效 */
      try {
        const usage = __usageExports
        if (usage && typeof usage.apply === 'function') usage.apply(ctx)
      } catch (error) { diag('usage-failed', { msg: String((error && error.message) || error) }) }

      /* 成就弹窗：自己的开关、自己的宿主路由，跟 usage 只共享一次数字刷新 */
      try {
        const achievement = __achievementShell(require)
        if (achievement && typeof achievement.apply === 'function') achievement.apply(ctx)
      } catch (error) { diag('achievement-failed', { msg: String((error && error.message) || error) }) }

      apply(enabled)

      /* 1.7.0：三个内核预设只从界面隐藏。
         最早的原因是配置层禁用会连带打断 registry.default=standard 与子代理默认预设；
         3.24.x 之后默认值已经内收（本机 profile 把 default 改成 cordis 并真禁用了这三个），
         但这份包不该假定别人的宿主机也改了 profile，所以保留 DOM 兜底：
         设置页按 data-agent-preset-id 隐藏，其它菜单按 12 种语言的文案隐藏。
         宿主真禁用时这里匹配不到任何节点，等价于空转；卸载时断开观察器。 */
      ;(() => {
        if (typeof document === 'undefined') return
        const STYLE_ID = 'dsh-zhou-hidden-presets-style'
        const CLASS = 'dsh-meru-hidden-preset'
        const IDS = new Set(['standard', 'ptc', 'minimal'])
        const LABELS = new Set([
          '标准模式', 'PTC 模式', '极简模式',
          'Standard mode', 'PTC mode', 'Minimal mode',
          '標準モード', 'PTC モード', '最小モード',
          'Modo estándar', 'Modo PTC', 'modo mínimo',
          'Mode standard', 'Mode PTC', 'Mode minimal',
          'Standardmodus', 'PTC-Modus', 'Minimalmodus',
          'Стандартный режим', 'Режим PTC', 'Минимальный режим',
          'Modo padrão', 'modo PTC', 'Modo mínimo',
        ])
        try {
          if (!document.getElementById(STYLE_ID)) {
            const style = document.createElement('style')
            style.id = STYLE_ID
            style.textContent = `[data-agent-preset-id="standard"],[data-agent-preset-id="ptc"],[data-agent-preset-id="minimal"],.${CLASS}{display:none!important}`
            ;(document.head || document.documentElement).appendChild(style)
          }
          const scan = () => {
            const nodes = document.querySelectorAll('[data-agent-preset-id],[role="menuitem"]')
            for (const node of nodes) {
              const id = node.getAttribute && node.getAttribute('data-agent-preset-id')
              /* 菜单项是「名称 + 描述」两个 span（AgentPresetSeat.tsx），
                 整个 menuitem 的 textContent 不会等于名称，只比名称那个 span。 */
              const nameNode = node.firstElementChild && node.firstElementChild.firstElementChild
              const name = (nameNode || node.firstElementChild || node).textContent || ''
              const isStock = (id && IDS.has(id)) ||
                (!id && (LABELS.has(name.trim()) || LABELS.has((node.textContent || '').trim())))
              if (isStock) node.classList.add(CLASS)
              else node.classList.remove(CLASS)
            }
          }
          scan()
          if (typeof MutationObserver !== 'undefined') {
            let scheduled = false
            const schedule = () => {
              if (scheduled) return
              scheduled = true
              const run = typeof requestAnimationFrame === 'function'
                ? requestAnimationFrame
                : (fn) => setTimeout(fn, 16)
              run(() => { scheduled = false; try { scan() } catch (error) {} })
            }
            const observer = new MutationObserver(schedule)
            observer.observe(document.documentElement || document, { childList: true, subtree: true })
            if (ctx && typeof ctx.effect === 'function') {
              ctx.effect(() => () => { try { observer.disconnect() } catch (error) {} })
            }
          }
        } catch (error) {
          /* 隐藏失败不能影响插件正常加载 */
        }
      })()


      /* === dsh-zhou/cot-injector: 顶栏「提醒」两段式看板（3.38.0） === */
      ;(() => {
        try {
    const BTN_ID = 'meru-tb-cot-remind'
    const MEMO_BTN_ID = 'meru-tb-memo'
    const SUMMARY_ID = 'dsh-cot-summary-card'
    const MODAL_ID = 'dsh-cot-panel-backdrop'
    const STYLE_ID = 'dsh-cot-remind-style'
    const API_BASE = '/api/dsh-cot-injector'

    const SCOPE_LABELS = {
      cot_only: '仅思维链',
      output_only: '仅正文',
      both: '思维链+正文',
    }

    const CSS = [
      /* ---- Stage 1: Compact Summary Popover ---- */
      '#' + SUMMARY_ID + '{',
      '  position:fixed;top:var(--cot-card-top,40px);left:var(--cot-card-left,120px);',
      '  width:308px;max-width:calc(100vw - 24px);z-index:2147483120;',
      '  display:flex;flex-direction:column;border-radius:14px;overflow:hidden;',
      '  background:var(--dsw-alias-bg-elevated,var(--dsw-alias-bg-l1,#fff));',
      '  color:var(--dsw-alias-label-primary,#1f2328);',
      '  border:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,.14));',
      '  box-shadow:0 14px 34px rgba(16,24,40,.18),0 2px 6px rgba(16,24,40,.08);',
      '  font:inherit;font-size:13px;line-height:1.45;pointer-events:auto;-webkit-app-region:no-drag;',
      '  animation:cot-pop-in 150ms cubic-bezier(.22,1,.36,1) both;',
      '}',
      '@keyframes cot-pop-in{from{opacity:0;transform:translateY(-6px) scale(.97)}to{opacity:1;transform:none}}',
      '#' + SUMMARY_ID + ' *,#dsh-cot-panel-backdrop *{box-sizing:border-box}',
      '.cot-pop-hd{display:flex;align-items:center;gap:6px;padding:11px 13px 9px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,.09))}',
      '.cot-pop-title{font-weight:600;font-size:13.5px}',
      '.cot-badge{display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:999px;font-size:11px;background:var(--dsw-alias-card-fill,rgba(128,128,128,.12));color:var(--dsw-alias-label-secondary,#57606a)}',
      '.cot-spacer{flex:1 1 auto}',
      '.cot-icon-btn{display:inline-flex;align-items:center;justify-content:center;height:24px;padding:0 8px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#57606a);cursor:pointer;font:inherit;font-size:12px}',
      '.cot-icon-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,#1f2328)}',
      '.cot-kpi-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;padding:12px 13px}',
      '.cot-kpi{border-radius:10px;padding:9px 8px;text-align:center;background:var(--dsw-alias-card-fill,rgba(128,128,128,.07));border:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,.08))}',
      '.cot-kpi-val{font-size:20px;font-weight:700;line-height:1.2;font-variant-numeric:tabular-nums}',
      '.cot-kpi-val[data-accent="1"]{color:var(--dsw-alias-brand-primary,#7c3aed)}',
      '.cot-kpi-lbl{font-size:11px;color:var(--dsw-alias-label-secondary,#57606a);margin-top:3px}',
      '.cot-kpi-sub{font-size:10px;color:var(--dsw-alias-label-tertiary,#6e7781);margin-top:2px}',
      '.cot-pop-ft{padding:0 13px 12px;display:flex;flex-direction:column;gap:6px}',
      '.cot-primary-btn{width:100%;height:34px;border:0;border-radius:9px;cursor:pointer;font:inherit;font-size:13px;font-weight:600;background:var(--dsw-alias-brand-primary,#7c3aed);color:#fff;transition:filter 120ms ease,transform 100ms ease}',
      '.cot-primary-btn:hover{filter:brightness(1.06)}',
      '.cot-primary-btn:active{transform:scale(.985)}',

      /* ---- Stage 2: Full Dashboard Modal ---- */
      '#' + MODAL_ID + '{',
      '  position:fixed;inset:0;z-index:2147483220;',
      '  display:flex;align-items:center;justify-content:center;padding:20px;',
      '  background:rgba(15,20,30,.38);backdrop-filter:blur(4px);',
      '  pointer-events:auto;-webkit-app-region:no-drag;',
      '  animation:cot-fade-in 140ms ease both;',
      '}',
      '@keyframes cot-fade-in{from{opacity:0}to{opacity:1}}',
      '.cot-modal{',
      '  width:min(860px,calc(100vw - 32px));height:min(760px,calc(100vh - 48px));',
      '  display:flex;flex-direction:column;border-radius:16px;overflow:hidden;',
      '  background:var(--dsw-alias-bg-elevated,var(--dsw-alias-bg-l1,#fff));',
      '  color:var(--dsw-alias-label-primary,#1f2328);',
      '  border:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,.15));',
      '  box-shadow:0 24px 64px rgba(10,16,28,.28);',
      '  font:inherit;font-size:13px;line-height:1.5;',
      '  animation:cot-pop-in 170ms cubic-bezier(.22,1,.36,1) both;',
      '}',
      '.cot-modal-hd{display:flex;align-items:center;gap:10px;padding:14px 18px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,.10))}',
      '.cot-modal-title{font-size:16px;font-weight:700}',
      '.cot-path-pill{max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,.10));background:var(--dsw-alias-card-fill,rgba(128,128,128,.08));color:var(--dsw-alias-label-tertiary,#6e7781);cursor:pointer;font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace)}',
      '.cot-path-pill:hover{color:var(--dsw-alias-label-primary,#1f2328)}',
      '.cot-modal-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;padding:12px 18px 8px}',
      '.cot-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 18px 10px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,.08))}',
      '.cot-tabs{display:inline-flex;gap:4px;padding:3px;border-radius:9px;background:var(--dsw-alias-card-fill,rgba(128,128,128,.08))}',
      '.cot-tab{border:0;background:transparent;color:var(--dsw-alias-label-secondary,#57606a);padding:4px 10px;border-radius:7px;cursor:pointer;font:inherit;font-size:12px;font-weight:500}',
      '.cot-tab[data-active="1"]{background:var(--dsw-alias-bg-elevated,#fff);color:var(--dsw-alias-label-primary,#1f2328);box-shadow:0 1px 3px rgba(0,0,0,.10)}',
      '.cot-search{flex:1 1 200px;height:30px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,.15));background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary,#1f2328);font:inherit;font-size:12.5px;outline:none}',
      '.cot-search:focus{border-color:var(--dsw-alias-brand-primary,#7c3aed)}',
      '.cot-list{flex:1 1 auto;overflow:auto;padding:12px 18px 18px;display:flex;flex-direction:column;gap:12px}',
      '.cot-empty{padding:32px 12px;text-align:center;color:var(--dsw-alias-label-tertiary,#6e7781);font-size:13px}',

      /* ---- Rule Card inside Dashboard ---- */
      '.cot-rule{border-radius:12px;padding:13px 15px;background:var(--dsw-alias-card-fill,rgba(128,128,128,.06));border:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,.09));display:flex;flex-direction:column;gap:9px;transition:opacity 140ms ease,border-color 140ms ease}',
      '.cot-rule[data-muted="1"]{opacity:.62;border-style:dashed}',
      '.cot-rule-top{display:flex;align-items:center;flex-wrap:wrap;gap:6px}',
      '.cot-rule-id{font-weight:700;font-size:13.5px;font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace)}',
      '.cot-tag{display:inline-flex;align-items:center;height:19px;padding:0 7px;border-radius:5px;font-size:11px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.12));color:var(--dsw-alias-label-secondary,#57606a)}',
      '.cot-tag[data-tone="muted"]{background:rgba(217,119,6,.16);color:#b45309}',
      '.cot-rule-desc{font-size:13px;color:var(--dsw-alias-label-primary,#1f2328);font-weight:500}',
      '.cot-meta-row{display:flex;flex-wrap:wrap;gap:12px;font-size:11.5px;color:var(--dsw-alias-label-secondary,#57606a);padding:6px 10px;border-radius:8px;background:var(--dsw-alias-bg-layer-1,rgba(0,0,0,.025))}',
      '.cot-meta-item{display:inline-flex;align-items:center;gap:4px;font-variant-numeric:tabular-nums}',
      '.cot-meta-k{color:var(--dsw-alias-label-tertiary,#6e7781)}',
      '.cot-meta-v{font-weight:600;color:var(--dsw-alias-label-primary,#1f2328)}',
      '.cot-sec-label{font-size:11px;font-weight:600;color:var(--dsw-alias-label-tertiary,#6e7781);margin-bottom:4px}',
      '.cot-triggers{display:flex;flex-wrap:wrap;gap:5px}',
      '.cot-pill{display:inline-flex;align-items:center;padding:2px 7px;border-radius:6px;font-size:11px;font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);max-width:100%;word-break:break-all}',
      '.cot-pill[data-kind="keyword"]{background:rgba(124,92,255,.12);color:var(--dsw-alias-label-primary,#1f2328);border:1px solid rgba(124,92,255,.24)}',
      '.cot-pill[data-kind="regex"]{background:rgba(180,115,40,.14);color:var(--dsw-alias-label-primary,#1f2328);border:1px solid rgba(180,115,40,.28)}',
      '.cot-pill[data-kind="not"]{background:rgba(220,68,68,.12);color:var(--dsw-alias-label-primary,#1f2328);border:1px solid rgba(220,68,68,.24);text-decoration:line-through}',
      '.cot-payload{margin:0;padding:8px 10px;border-radius:8px;white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.55;background:var(--dsw-alias-bg-layer-1,rgba(0,0,0,.03));border:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,.08));color:var(--dsw-alias-label-primary,#1f2328);max-height:160px;overflow:auto}',
      '.cot-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding-top:4px;border-top:1px dashed var(--dsw-alias-border-l1,rgba(15,23,42,.10))}',
      '.cot-act-btn{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 10px;border-radius:7px;cursor:pointer;font:inherit;font-size:12px;font-weight:500;border:1px solid var(--dsw-alias-border-l2,rgba(15,23,42,.15));background:var(--dsw-alias-bg-elevated,transparent);color:var(--dsw-alias-label-primary,#1f2328);transition:background 120ms ease,border-color 120ms ease}',
      '.cot-act-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}',
      '.cot-act-btn[data-tone="muted"]{border-color:rgba(217,119,6,.42);color:#b45309;background:rgba(217,119,6,.10)}',
      '.cot-act-btn[data-tone="ok"]{border-color:rgba(22,163,74,.45);color:#15803d;background:rgba(22,163,74,.10)}',
      '.cot-err{font-size:12px;color:#cf222e;padding:6px 10px;border-radius:8px;background:rgba(207,34,46,.08)}',
    ].join('\n')

    function ensureStyle() {
      if (document.getElementById(STYLE_ID)) return
      const s = document.createElement('style')
      s.id = STYLE_ID
      s.textContent = CSS
      document.head.appendChild(s)
    }

    function findMenubar() {
      const candidates = []
      const direct = document.querySelector('[data-windows-menu]')
      if (direct) candidates.push(direct)
      if (candidates.length === 0) {
        try {
          for (const el of document.body.querySelectorAll('body > *')) {
            if (el.shadowRoot) candidates.push(el)
          }
        } catch {}
      }
      for (const host of candidates) {
        const root = host.shadowRoot
        if (!root) continue
        const bar = root.querySelector('[role="menubar"]')
        if (bar && bar.querySelector('button')) return bar
      }
      return null
    }

    function el(tag, className, text) {
      const node = document.createElement(tag)
      if (className) node.className = className
      if (text !== undefined) node.textContent = text
      return node
    }

    function formatTime(iso) {
      if (!iso) return '—'
      try {
        const d = new Date(iso)
        if (Number.isNaN(d.getTime())) return '—'
        const p = (n) => String(n).padStart(2, '0')
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
      } catch {
        return '—'
      }
    }

    async function copyText(text) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text)
          return true
        }
      } catch {}
      try {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px'
        document.body.appendChild(ta)
        ta.select()
        document.execCommand('copy')
        ta.remove()
        return true
      } catch {
        return false
      }
    }

    function buildEditPrompt(rule, rulesPath) {
      const triggersStr = (rule.triggers || [])
        .map((t) => (t.kind === 'not' ? '[排除]' : t.kind === 'regex' ? '[正则]' : '') + t.text)
        .join('、')
      return [
        '请使用 `mps_rule_manage` 工具修改思维链提醒规则 `' + rule.id + '`（禁止直接编辑 rules.yaml）：',
        '- 规则 ID：' + rule.id,
        '- 当前说明：' + (rule.description || '（无）'),
        '- 当前触发词：' + (triggersStr || '（无）'),
        '- 当前优先级 / 冷却：P' + rule.priority + ' / 冷却 ' + rule.cooldownTurns + (rule.oncePerSession ? ' / 单会话仅1次' : ''),
        '- 修改要求：（请在这里补充你想怎么调整触发词、触发句、冷却或优先级）',
        '先用 `mps_rule_manage({ action: "get", rule_id: "' + rule.id + '" })` 查看当前定义，再调用 `action: "update"` 局部更新（可带 `test_cot` 现场验货），改完即刻热生效。',
      ].join('\n')
    }

    async function apiRequest(path, method, body) {
      const opts = {
        method: method || 'GET',
        headers: { 'x-cot-injector': '1' },
      }
      if (body !== undefined) {
        opts.headers['content-type'] = 'application/json'
        opts.body = JSON.stringify(body)
      }
      const res = await fetch(API_BASE + path, opts)
      const data = await res.json().catch(() => null)
      if (!data) throw new Error('HTTP ' + res.status)
      return data
    }

    let lastData = null
    let summaryEl = null
    let summaryCleanup = null
    let modalEl = null
    let modalCleanup = null

    function closeSummary() {
      if (summaryCleanup) { summaryCleanup(); summaryCleanup = null }
      if (summaryEl) { summaryEl.remove(); summaryEl = null }
    }

    function closeModal() {
      if (modalCleanup) { modalCleanup(); modalCleanup = null }
      if (modalEl) { modalEl.remove(); modalEl = null }
    }

    function makeKpiTile(label, value, sub, accent) {
      const tile = el('div', 'cot-kpi')
      const val = el('div', 'cot-kpi-val', String(value))
      if (accent) val.setAttribute('data-accent', '1')
      tile.appendChild(val)
      tile.appendChild(el('div', 'cot-kpi-lbl', label))
      if (sub) tile.appendChild(el('div', 'cot-kpi-sub', sub))
      return tile
    }

    /* ---------------- Stage 1: Compact Summary Card ---------------- */
    async function openSummary(anchorBtn) {
      ensureStyle()
      closeSummary()

      const r = anchorBtn.getBoundingClientRect()
      if (r.width > 0) {
        const left = Math.max(8, Math.min(Math.round(r.left), Math.max(8, window.innerWidth - 320)))
        const top = Math.max(36, Math.round(r.bottom + 6))
        document.documentElement.style.setProperty('--cot-card-left', left + 'px')
        document.documentElement.style.setProperty('--cot-card-top', top + 'px')
      }

      const card = el('div')
      card.id = SUMMARY_ID

      const hd = el('div', 'cot-pop-hd')
      hd.appendChild(el('span', 'cot-pop-title', '思维链提醒'))
      const modeBadge = el('span', 'cot-badge', '每步提醒')
      hd.appendChild(modeBadge)
      hd.appendChild(el('div', 'cot-spacer'))
      const refreshBtn = el('button', 'cot-icon-btn', '↻')
      refreshBtn.type = 'button'
      refreshBtn.title = '重新读取统计与规则'
      hd.appendChild(refreshBtn)
      card.appendChild(hd)

      const kpiGrid = el('div', 'cot-kpi-grid')
      kpiGrid.appendChild(makeKpiTile('规则数', '…'))
      kpiGrid.appendChild(makeKpiTile('总触发', '…'))
      kpiGrid.appendChild(makeKpiTile('今日触发', '…'))
      card.appendChild(kpiGrid)

      const errBox = el('div')
      errBox.style.padding = '0 13px'
      card.appendChild(errBox)

      const ft = el('div', 'cot-pop-ft')
      const openPanelBtn = el('button', 'cot-primary-btn', '打开提醒总面板 →')
      openPanelBtn.type = 'button'
      openPanelBtn.addEventListener('click', () => {
        closeSummary()
        openModal(lastData)
      })
      ft.appendChild(openPanelBtn)
      card.appendChild(ft)

      document.body.appendChild(card)
      summaryEl = card

      const paint = (data) => {
        lastData = data
        const s = data.summary || {
          ruleCount: (data.rules || []).length,
          activeRuleCount: (data.rules || []).length,
          mutedRuleCount: 0,
          totalTriggers: 0,
          todayTriggers: 0,
        }
        modeBadge.textContent = data.triggerBoundary === 'step' ? '每步提醒' : '每轮提醒'
        kpiGrid.textContent = ''
        const sub = s.mutedRuleCount > 0 ? '启用 ' + s.activeRuleCount + ' · 静默 ' + s.mutedRuleCount : '全部启用'
        kpiGrid.appendChild(makeKpiTile('规则总数', s.ruleCount, sub, false))
        kpiGrid.appendChild(makeKpiTile('触发总次数', s.totalTriggers, '历史累计', false))
        kpiGrid.appendChild(makeKpiTile('今日触发', s.todayTriggers, '今天命中', s.todayTriggers > 0))
        errBox.textContent = ''
        if (data.error) errBox.appendChild(el('div', 'cot-err', data.error))
      }

      const load = async (reload) => {
        try {
          const data = await apiRequest(reload ? '/reload' : '/rules', reload ? 'POST' : 'GET')
          if (summaryEl !== card) return
          paint(data)
        } catch (err) {
          if (summaryEl !== card) return
          errBox.textContent = ''
          errBox.appendChild(el('div', 'cot-err', '读取失败：' + (err && err.message ? err.message : String(err))))
        }
      }

      refreshBtn.addEventListener('click', () => load(true))

      const onDown = (e) => {
        const path = typeof e.composedPath === 'function' ? e.composedPath() : []
        if (path.includes(card) || path.includes(anchorBtn)) return
        closeSummary()
      }
      const onKey = (e) => { if (e.key === 'Escape') closeSummary() }
      document.addEventListener('mousedown', onDown, true)
      document.addEventListener('keydown', onKey, true)
      summaryCleanup = () => {
        document.removeEventListener('mousedown', onDown, true)
        document.removeEventListener('keydown', onKey, true)
      }

      if (lastData) paint(lastData)
      await load(false)
    }

    /* ---------------- Stage 2: Full Dashboard Modal ---------------- */
    async function openModal(initialData) {
      ensureStyle()
      closeModal()

      const backdrop = el('div')
      backdrop.id = MODAL_ID
      const modal = el('div', 'cot-modal')
      backdrop.appendChild(modal)

      const hd = el('div', 'cot-modal-hd')
      hd.appendChild(el('span', 'cot-modal-title', '思维链提醒总面板'))
      const modeBadge = el('span', 'cot-badge', '每步提醒')
      hd.appendChild(modeBadge)
      const pathPill = el('button', 'cot-path-pill', '')
      pathPill.type = 'button'
      pathPill.title = '点击复制 rules.yaml 路径'
      hd.appendChild(pathPill)
      hd.appendChild(el('div', 'cot-spacer'))

      const reloadBtn = el('button', 'cot-icon-btn', '↻ 刷新重载')
      reloadBtn.type = 'button'
      hd.appendChild(reloadBtn)

      const closeBtn = el('button', 'cot-icon-btn', '✕')
      closeBtn.type = 'button'
      closeBtn.addEventListener('click', closeModal)
      hd.appendChild(closeBtn)
      modal.appendChild(hd)

      const kpiStrip = el('div', 'cot-modal-kpis')
      modal.appendChild(kpiStrip)

      const toolbar = el('div', 'cot-toolbar')
      const tabs = el('div', 'cot-tabs')
      const tabAll = el('button', 'cot-tab', '全部')
      const tabActive = el('button', 'cot-tab', '启用中')
      const tabMuted = el('button', 'cot-tab', '已静默')
      tabAll.type = tabActive.type = tabMuted.type = 'button'
      tabs.appendChild(tabAll)
      tabs.appendChild(tabActive)
      tabs.appendChild(tabMuted)
      toolbar.appendChild(tabs)

      const searchInput = document.createElement('input')
      searchInput.className = 'cot-search'
      searchInput.type = 'search'
      searchInput.placeholder = '搜索规则 ID / 人话说明 / 触发词 / 触发句…'
      toolbar.appendChild(searchInput)
      modal.appendChild(toolbar)

      const listEl = el('div', 'cot-list')
      listEl.appendChild(el('div', 'cot-empty', '正在加载规则…'))
      modal.appendChild(listEl)

      document.body.appendChild(backdrop)
      modalEl = backdrop

      let filterMode = 'all'
      let query = ''
      let currentData = initialData || null

      pathPill.addEventListener('click', async () => {
        if (!currentData || !currentData.rulesPath) return
        const ok = await copyText(currentData.rulesPath)
        if (ok) {
          const orig = pathPill.textContent
          pathPill.textContent = '已复制路径 ✓'
          setTimeout(() => { pathPill.textContent = orig }, 1400)
        }
      })

      const syncTabState = () => {
        tabAll.setAttribute('data-active', filterMode === 'all' ? '1' : '0')
        tabActive.setAttribute('data-active', filterMode === 'active' ? '1' : '0')
        tabMuted.setAttribute('data-active', filterMode === 'muted' ? '1' : '0')
      }

      const renderAll = () => {
        if (!currentData) return
        const rules = Array.isArray(currentData.rules) ? currentData.rules : []
        const s = currentData.summary || {
          ruleCount: rules.length,
          activeRuleCount: rules.filter((r) => r.enabled && !r.muted).length,
          mutedRuleCount: rules.filter((r) => r.muted).length,
          totalTriggers: 0,
          todayTriggers: 0,
        }

        modeBadge.textContent = currentData.triggerBoundary === 'step' ? '每步提醒' : '每轮提醒'
        pathPill.textContent = currentData.rulesPath || 'rules.yaml'
        pathPill.title = '点击复制路径：' + (currentData.rulesPath || '')

        kpiStrip.textContent = ''
        kpiStrip.appendChild(makeKpiTile('规则总数', s.ruleCount, '全部配置', false))
        kpiStrip.appendChild(makeKpiTile('启用中', s.activeRuleCount, '静默 ' + s.mutedRuleCount + ' 条', false))
        kpiStrip.appendChild(makeKpiTile('触发总次数', s.totalTriggers, '全历史累计', false))
        kpiStrip.appendChild(makeKpiTile('今日触发', s.todayTriggers, '今日累计', s.todayTriggers > 0))

        tabAll.textContent = '全部 (' + rules.length + ')'
        tabActive.textContent = '启用中 (' + s.activeRuleCount + ')'
        tabMuted.textContent = '已静默 (' + s.mutedRuleCount + ')'
        syncTabState()

        const q = query.trim().toLowerCase()
        const visible = rules.filter((r) => {
          if (filterMode === 'active' && (r.muted || !r.enabled)) return false
          if (filterMode === 'muted' && !r.muted) return false
          if (!q) return true
          const hay = [
            r.id,
            r.description || '',
            r.content || '',
            ...(r.triggers || []).map((t) => t.text),
          ].join(' ').toLowerCase()
          return hay.includes(q)
        })

        listEl.textContent = ''
        if (currentData.error) {
          listEl.appendChild(el('div', 'cot-err', '配置重载警告：' + currentData.error))
        }
        if (visible.length === 0) {
          listEl.appendChild(el('div', 'cot-empty', q ? '没有匹配该搜索条件的规则' : '该分类下暂无规则'))
          return
        }

        for (const rule of visible) {
          const box = el('div', 'cot-rule')
          if (rule.muted || !rule.enabled) box.setAttribute('data-muted', '1')

          // 1. Header tags
          const top = el('div', 'cot-rule-top')
          top.appendChild(el('span', 'cot-rule-id', rule.id))
          top.appendChild(el('span', 'cot-tag', 'P' + rule.priority))
          top.appendChild(el('span', 'cot-tag', SCOPE_LABELS[rule.scope] || rule.scope))
          if (rule.oncePerSession) top.appendChild(el('span', 'cot-tag', '单会话仅1次'))
          if (rule.cooldownTurns > 0) top.appendChild(el('span', 'cot-tag', '冷却 ' + rule.cooldownTurns))
          if (rule.muted) {
            const mt = el('span', 'cot-tag', '🔇 已静默')
            mt.setAttribute('data-tone', 'muted')
            top.appendChild(mt)
          } else if (!rule.enabled) {
            top.appendChild(el('span', 'cot-tag', 'YAML 已禁用'))
          }
          box.appendChild(top)

          // 2. Human-readable note / description
          box.appendChild(el('div', 'cot-rule-desc', rule.description || '（未填写人话说明备注）'))

          // 3. Timestamps + trigger stats
          const metaRow = el('div', 'cot-meta-row')
          const addMeta = (k, v) => {
            const item = el('span', 'cot-meta-item')
            item.appendChild(el('span', 'cot-meta-k', k))
            item.appendChild(el('span', 'cot-meta-v', v))
            metaRow.appendChild(item)
          }
          addMeta('加入时间', formatTime(rule.createdAt))
          addMeta('最近修改', formatTime(rule.updatedAt))
          addMeta('触发总次数', String(rule.totalTriggers || 0) + ' 次')
          addMeta('近七天触发', String(rule.last7DaysTriggers || 0) + ' 次')
          box.appendChild(metaRow)

          // 4. Triggers
          const trigWrap = el('div')
          trigWrap.appendChild(el('div', 'cot-sec-label', '触发词'))
          const pills = el('div', 'cot-triggers')
          const triggers = Array.isArray(rule.triggers) ? rule.triggers : []
          if (triggers.length === 0) {
            pills.appendChild(el('span', 'cot-tag', '无'))
          } else {
            for (const t of triggers) {
              const prefix = t.kind === 'not' ? '排除: ' : t.kind === 'regex' ? '正则 ' : ''
              const pill = el('span', 'cot-pill', prefix + t.text)
              pill.setAttribute('data-kind', t.kind || 'keyword')
              pills.appendChild(pill)
            }
          }
          trigWrap.appendChild(pills)
          box.appendChild(trigWrap)

          // 5. Payload
          const payWrap = el('div')
          const srcHint = rule.sourceType === 'file' && rule.sourcePath ? '（' + rule.sourcePath + '）' : ''
          payWrap.appendChild(el('div', 'cot-sec-label', '触发句' + srcHint))
          if (rule.sourceError) {
            payWrap.appendChild(el('div', 'cot-err', '读取失败：' + rule.sourceError))
          } else {
            payWrap.appendChild(el('div', 'cot-payload', rule.content || '（空）'))
          }
          box.appendChild(payWrap)

          // 6. Action buttons (Copy Edit Prompt + Mute/Unmute)
          const actions = el('div', 'cot-actions')

          const copyBtn = el('button', 'cot-act-btn', '📋 复制规则ID与修改提示词')
          copyBtn.type = 'button'
          copyBtn.addEventListener('click', async () => {
            const ok = await copyText(buildEditPrompt(rule, currentData.rulesPath))
            if (ok) {
              copyBtn.textContent = '已复制修改提示词 ✓'
              copyBtn.setAttribute('data-tone', 'ok')
              setTimeout(() => {
                copyBtn.textContent = '📋 复制规则ID与修改提示词'
                copyBtn.removeAttribute('data-tone')
              }, 1800)
            }
          })
          actions.appendChild(copyBtn)

          const muteBtn = el('button', 'cot-act-btn', rule.muted ? '🔊 取消静默' : '🔇 静默规则')
          muteBtn.type = 'button'
          if (rule.muted) muteBtn.setAttribute('data-tone', 'muted')
          muteBtn.addEventListener('click', async () => {
            muteBtn.disabled = true
            try {
              const nextMuted = !rule.muted
              const updated = await apiRequest('/mute', 'POST', { ruleId: rule.id, muted: nextMuted })
              currentData = updated
              lastData = updated
              renderAll()
            } catch (err) {
              muteBtn.disabled = false
              muteBtn.textContent = '操作失败'
            }
          })
          actions.appendChild(muteBtn)

          box.appendChild(actions)
          listEl.appendChild(box)
        }
      }

      tabAll.addEventListener('click', () => { filterMode = 'all'; renderAll() })
      tabActive.addEventListener('click', () => { filterMode = 'active'; renderAll() })
      tabMuted.addEventListener('click', () => { filterMode = 'muted'; renderAll() })
      searchInput.addEventListener('input', () => { query = searchInput.value; renderAll() })

      const load = async (reload) => {
        try {
          const data = await apiRequest(reload ? '/reload' : '/rules', reload ? 'POST' : 'GET')
          if (modalEl !== backdrop) return
          currentData = data
          lastData = data
          renderAll()
        } catch (err) {
          if (modalEl !== backdrop) return
          listEl.textContent = ''
          listEl.appendChild(el('div', 'cot-err', '读取失败：' + (err && err.message ? err.message : String(err))))
        }
      }

      reloadBtn.addEventListener('click', () => {
        reloadBtn.textContent = '刷新中…'
        load(true).finally(() => { reloadBtn.textContent = '↻ 刷新重载' })
      })

      backdrop.addEventListener('mousedown', (e) => {
        if (e.target === backdrop) closeModal()
      })
      const onKey = (e) => { if (e.key === 'Escape') closeModal() }
      document.addEventListener('keydown', onKey, true)
      modalCleanup = () => {
        document.removeEventListener('keydown', onKey, true)
      }

      if (currentData) renderAll()
      await load(false)
    }

    function mountButton() {
      try {
        const bar = findMenubar()
        if (!bar) return
        const memoBtn = bar.querySelector('#' + MEMO_BTN_ID)
        let btn = bar.querySelector('#' + BTN_ID)
        if (!btn) {
          btn = document.createElement('button')
          btn.id = BTN_ID
          btn.setAttribute('role', 'menuitem')
          btn.tabIndex = -1
          btn.textContent = '提醒'
          btn.title = '思维链提醒看板与规则管理'
          btn.addEventListener('click', (e) => {
            e.preventDefault()
            e.stopPropagation()
            if (summaryEl) closeSummary()
            else openSummary(btn)
          })
          if (memoBtn) bar.insertBefore(btn, memoBtn)
          else bar.appendChild(btn)
        } else if (memoBtn && btn.nextElementSibling !== memoBtn) {
          bar.insertBefore(btn, memoBtn)
        }
      } catch {}
    }


        if (globalThis.__dshCotRemindDispose) {
          try { globalThis.__dshCotRemindDispose() } catch {}
        }
        ensureStyle()
        mountButton()
        let observer = null
        try {
          observer = new MutationObserver(mountButton)
          observer.observe(document.body, { childList: true, subtree: false })
        } catch {}
        const timer = setInterval(mountButton, 4000)

        const dispose = () => {
          clearInterval(timer)
          try { observer && observer.disconnect() } catch {}
          closeSummary()
          closeModal()
          try {
            const bar = findMenubar()
            const btn = bar && bar.querySelector('#' + BTN_ID)
            if (btn) btn.remove()
          } catch {}
        }
        globalThis.__dshCotRemindDispose = dispose
        if (ctx && typeof ctx.effect === 'function') {
          ctx.effect(() => dispose)
        }
        } catch (error) {
          /* 提醒看板失败不能影响 dsh-zhou 其余功能 */
        }
      })()
    }
    return module.exports
  },
})
