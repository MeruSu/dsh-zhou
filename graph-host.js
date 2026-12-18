import { readFile, appendFile, open, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'

import { UsageLedger, resolveLedgerPath as resolveUsageLedgerPath } from './usage/ledger-store.js'
import { DEFAULT_CONFIG } from './lib/chief/config.js'
import { mainBrainPath, readMainBrain } from './lib/chief/main-brain.js'
import { describeTasks } from './lib/chief/task-board.js'
import { describeMessages, readMessage, listDays, readDay } from './lib/chief/message-board.js'
import { messagesDir } from './lib/chief/message-archive.js'
import { makeHierarchy } from './lib/chief/tree.js'
import { resolveLayout } from './lib/chief/layout.js'

/**
 * Token totals per Session, read from the usage ledger this package owns.
 *
 * The graph sizes a ball by how much work hangs under it, so it needs the same
 * number the header shows: recorded traffic, plus the historical backfill, plus
 * the last live scan — the largest of the three, never their sum (an overlap day
 * would otherwise be counted twice). A missing ledger is not an error: the graph
 * then has no token signal and falls back to the subtree count alone.
 */
function readUsageTotals() {
  try {
    const ledger = new UsageLedger(resolveUsageLedgerPath(), { logger: { warn() {}, info() {} } })
    ledger.load()
    return ledger
  } catch {
    return null
  }
}

/** Static assets the client view loads once on first open. */
const ASSETS = {
  '/meru-graph/d3-quadtree.min.js': ['text/javascript; charset=utf-8', './view/d3-quadtree.min.js'],
  '/meru-graph/d3-dispatch.min.js': ['text/javascript; charset=utf-8', './view/d3-dispatch.min.js'],
  '/meru-graph/d3-timer.min.js': ['text/javascript; charset=utf-8', './view/d3-timer.min.js'],
  '/meru-graph/d3-force.min.js': ['text/javascript; charset=utf-8', './view/d3-force.min.js'],
}

export const name = 'meru-graph-host'
export const inject = ['webServer', 'sessionController', 'workspaceRegistry']

function send(res, type, body) {
  res.writeHead(200, { 'content-type': type, 'cache-control': 'public, max-age=300' })
  res.end(body)
}

function json(res, value) {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

/**
 * One line into `<package>/diag.jsonl` — the same file `/meru-graph/diag` writes.
 * Events share the `at` + `url` keys; a reader can group by `url`. Nothing here
 * throws: a diag write that fails must not fail the request it describes.
 */
async function appendDiag(event) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n'
  try { await appendFile(fileURLToPath(new URL('./diag.jsonl', import.meta.url)), line) } catch {}
}

/** The roster the preset plugin writes: <DSH_HOME>/storages/agent-roster.json */
function rosterCandidates() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return [
    join(home, 'storages', 'agent-roster.json'),
    join(homedir(), '.dsh', 'storages', 'agent-roster.json'),
  ]
}

async function readRoster() {
  const tried = []
  for (const file of rosterCandidates()) {
    tried.push(file)
    try {
      const raw = await readFile(file, 'utf8')
      const parsed = JSON.parse(raw)
      const entries = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.entries) ? parsed.entries : [])
      return { ok: true, path: file, entries }
    } catch (error) {
      if (error && error.code !== 'ENOENT') return { ok: false, path: file, error: String(error && error.message || error), tried }
    }
  }
  return { ok: false, error: 'agent-roster.json not found', tried }
}

function firstString(...values) {
  for (const value of values) if (typeof value === 'string' && value !== '') return value
  return undefined
}

/**
 * Subagents are real Sessions, but the browser RPC `session/list` does not
 * publish their header — `parentSession` and `delegationDepth` exist only in the
 * first frame of the session log. Without reading it the graph cannot tell a
 * subagent from a conversation the user opened by hand: every row claims
 * `origin: 'session'`, draws a full-size peer ball and hangs off the wrong edge.
 *
 * Cost: one 8 KB read per Session (the header frame is ~220 B). A missing or
 * unreadable log is not an error — the row simply stays a plain Session.
 */
const HEADER_BYTES = 8192

function firstHeaderLine(buffer) {
  for (let end = Math.min(buffer.length, 512); end <= buffer.length; end += 256) {
    try {
      const text = zlib.zstdDecompressSync(buffer.subarray(0, end)).toString('utf8')
      const nl = text.indexOf('\n')
      if (nl > 0) return text.slice(0, nl)
      if (text.startsWith('{') && text.endsWith('}')) return text
    } catch {}
  }
  return ''
}

export async function readSessionHeaders() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const root = join(home, 'sessions')
  const out = new Map()
  let slugs = []
  try { slugs = await readdir(root, { withFileTypes: true }) } catch { return out }
  for (const slug of slugs) {
    if (!slug.isDirectory()) continue
    let dirs = []
    try { dirs = await readdir(join(root, slug.name), { withFileTypes: true }) } catch { continue }
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue
      const file = join(root, slug.name, dir.name, 'session.v4.jsonl.zstd')
      let handle = null
      try {
        handle = await open(file, 'r')
        const buffer = Buffer.alloc(HEADER_BYTES)
        const { bytesRead } = await handle.read(buffer, 0, HEADER_BYTES, 0)
        const line = firstHeaderLine(buffer.subarray(0, bytesRead))
        if (line === '') continue
        const header = JSON.parse(line)
        if (!header || header.type !== 'session' || typeof header.id !== 'string') continue
        out.set(header.id, {
          parentSession: firstString(header.parentSession, header.parentSessionId),
          delegationDepth: Number.isFinite(header.delegationDepth) ? header.delegationDepth : 0,
        })
      } catch {}
      finally { if (handle !== null) await handle.close().catch(() => {}) }
    }
  }
  return out
}

/**
 * Unordered Session pairs that messaged each other in the last `days` days,
 * read from the delivery archive (`<DSH_HOME>/session-core/messages`).
 *
 * The star view draws an edge between two sessions that actually talked to each
 * other, so the pair is unordered (`a` < `b`) and both directions fold into one
 * count. A missing or unreadable archive is not an error: the graph then has no
 * chat edges, `[]`.
 *
 * @param {number} [days] - trailing window in days; defaults to 7.
 * @param {number} [now] - epoch ms; defaults to the wall clock (tests pass one).
 * @returns {Array<{a:string, b:string, count:number, lastAt:number}>} pairs, newest first.
 */
export function readChatPairs(days = 7, now = Date.now()) {
  const windowDays = Number.isFinite(days) && days > 0 ? days : 7
  const since = now - windowDays * 86400_000
  // `listDays` yields `day` as epoch ms of LOCAL midnight (see day-files.js
  // dayOf), so the oldest day worth reading is the local midnight at or before
  // the window's start. The exact per-record cut is `at >= since` below.
  const start = new Date(since)
  const cutoffDay = new Date(start.getFullYear(), start.getMonth(), start.getDate()).getTime()
  let files
  try {
    files = listDays(messagesDir()).filter((entry) => entry.day >= cutoffDay)
  } catch {
    return []
  }
  const pairs = new Map()
  for (const entry of files) {
    let read
    try { read = readDay(entry.path) } catch { continue }
    for (const record of read.records) {
      const at = Number.isFinite(record?.at) ? record.at : 0
      if (at < since) continue
      const fromId = String(record?.from?.id ?? '')
      const toId = String(record?.to?.id ?? '')
      if (fromId === '' || toId === '' || fromId === toId) continue
      const a = fromId < toId ? fromId : toId
      const b = fromId < toId ? toId : fromId
      const key = a + '\u0000' + b
      const existing = pairs.get(key)
      if (existing === undefined) pairs.set(key, { a, b, count: 1, lastAt: at })
      else {
        existing.count += 1
        if (at > existing.lastAt) existing.lastAt = at
      }
    }
  }
  return [...pairs.values()].sort((left, right) => right.lastAt - left.lastAt)
}


/**
 * The same rows the sidebar shows: every top-level Session with a cwd that is not
 * archived. This mirrors dsh-zhou's core.js listSessions()/rows() contract
 * instead of inventing a second rule set, so the graph and the sidebar agree.
 */
export async function readSessions(ctx) {
  const api = ctx.get?.('sessionController') ?? ctx.sessionController
  if (!api || typeof api.list !== 'function') return { ok: false, error: 'sessionController service unavailable' }
  let result
  try {
    result = await api.list({})
  } catch (error) {
    return { ok: false, error: 'sessionController.list failed: ' + String(error && error.message || error) }
  }
  const items = Array.isArray(result) ? result : (Array.isArray(result?.items) ? result.items : [])
  const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
  let archived = new Set()
  try {
    const raw = typeof registry?.archivedSessionIds === 'function' ? registry.archivedSessionIds() : registry?.archivedSessionIds
    if (Array.isArray(raw)) archived = new Set(raw.filter((id) => typeof id === 'string'))
  } catch {}

  const roster = await readRoster()
  const headers = await readSessionHeaders()
  const byId = new Map()
  if (roster.ok) for (const entry of roster.entries) if (entry && typeof entry.sessionId === 'string') byId.set(entry.sessionId, entry)

  const rows = []
  for (const item of items) {
    if (item === null || typeof item !== 'object' || typeof item.sessionId !== 'string') continue
    const titleCell = item.projections?.values?.title
    const presetCell = item.projections?.values?.agentPreset
      ?? item.record?.rows?.agentPreset?.val
      ?? item.agentPreset
      ?? item.header?.agentPreset
    const rawPreset = typeof presetCell === 'string'
      ? presetCell
      : (presetCell !== null && typeof presetCell === 'object' && typeof presetCell.val === 'string' ? presetCell.val : undefined)
    const logHeader = headers.get(item.sessionId)
    const row = {
      sessionId: item.sessionId,
      title: typeof titleCell === 'string' && titleCell.length > 0 ? titleCell : undefined,
      preset: rawPreset,
      cwd: typeof item.cwd === 'string' ? item.cwd : undefined,
      running: item.running === true,
      blank: item.blank === true,
      parentSession: firstString(item.header?.parentSession, item.parentSessionId, logHeader?.parentSession),
      delegationDepth: Number.isFinite(item.header?.delegationDepth)
        ? item.header.delegationDepth
        : (Number.isFinite(item.delegationDepth)
          ? item.delegationDepth
          : (logHeader?.delegationDepth ?? 0)),
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
    }
    // A subagent inherits the parent's workspace: an empty cwd is fine for it.
    const subagent = row.delegationDepth > 0 || row.parentSession !== undefined
    if (typeof row.cwd !== 'string') continue
    if (row.cwd === '' && !subagent) continue
    if (row.blank === true) continue
    if (archived.has(row.sessionId)) continue
    rows.push({ ...row, origin: subagent ? 'subagent' : 'session' })
  }

  // Which node the graph centres on. The pointer decides when there is one; the
  // rest of the time the configured preset list does — the same two tiers
  // `core.js` uses, so the graph cannot disagree with mps_list about the centre.
  // Nothing here hard-codes a preset name (2.4.0).
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  let pointer = ''
  try { pointer = firstString(await readMainBrain(mainBrainPath(home))) ?? '' } catch { pointer = '' }
  const presetOfRow = (row) => (byId.get(row.sessionId)?.preset !== undefined && byId.get(row.sessionId)?.preset !== 'unknown'
    ? byId.get(row.sessionId).preset
    : row.preset)
  const chiefId = (pointer !== '' && rows.some((row) => row.sessionId === pointer)
    ? pointer
    : (rows.find((row) => (DEFAULT_CONFIG.mainBrainPresets ?? []).includes(presetOfRow(row)))?.sessionId ?? ''))

  const byRow = new Map(rows.map((row) => [row.sessionId, row]))
  const presetOf = (id, row) => {
    const entry = byId.get(id)
    return entry && entry.preset !== undefined && entry.preset !== 'unknown' ? entry.preset : row?.preset
  }
  // One hierarchy, shared with core.js: the leader chain, the ancestor depth and
  // the cycle cut live in tree.js, so there is no second algorithm to drift. The
  // graph draws each tree from 1 — that is a drawing scale used by
  // client.js:372 (`level === 1` finds the root), not the mps_* level.
  // 3.11.1: one read of session-layout.json feeds the ruler and the leader
  // pattern together — before this the graph read the same file twice per list.
  const layoutForGraph = resolveLayout({ config: DEFAULT_CONFIG.rootLevel })
  const matchesLeader = layoutForGraph.matchLeader
  const titleForRoot = (id) => firstString(byRow.get(id)?.title, byId.get(id)?.title, byId.get(id)?.name) ?? ''
  const tree = makeHierarchy({
    // 3.1.0: `tree.levelOf` is the mps_* level (main brain 0, a `lead`-rooted tree
    // 1, everything else `rootLevel` + depth). The drawing scale is `depth`,
    // which client.js still uses for layout; `rank` below is the colour key.
    rootLevel: layoutForGraph.rootLevel,
    mainBrainId: chiefId,
    isLeadRoot: (rootId) => matchesLeader(rootId, titleForRoot(rootId)),
    ids: [...new Set([...byRow.keys(), ...byId.keys()])],
    authorOf: (id) => {
      const entry = byId.get(id)
      const row = byRow.get(id)
      const author = firstString(row?.createdBy, entry?.createdBy)
      if (author !== undefined) return author
      return firstString(row?.parentSession, entry?.parentSession) ?? ''
    },
    isKnown: (id) => byRow.has(id) || byId.has(id),
  })
  const leaderOf = (id) => tree.leaderOf(id)
  const rootOfRow = (id) => tree.rootOf(id)

  // chiefId above already IS the main brain for this table: the pointer, else the
  // first mainBrainPresets row. The colours read the level straight off the tree.

  // How many rows sit directly under each Session: a fact about the whole table,
  // so the graph can show it even for a row the sidebar would filter out.
  const subsOf = new Map()
  for (const row of rows) {
    const leader = leaderOf(row.sessionId)
    if (leader === '') continue
    const bucket = subsOf.get(leader) ?? { total: 0, busy: 0 }
    bucket.total += 1
    if (row.running === true) bucket.busy += 1
    subsOf.set(leader, bucket)
  }

  // Token totals, one read for the whole table.
  const usage = readUsageTotals()
  const tokensOf = (id) => {
    if (usage === null) return 0
    try {
      const value = usage.readSessionUsage(id)
      return Number.isFinite(value?.total) ? Math.max(0, value.total) : 0
    } catch {
      return 0
    }
  }

  // The user asked that the graph not draw subagents at all — not folded, not
  // summarised, no node. `rows` stays the whole table above because the leader
  // edges, the levels and the `subs` counts are facts about every row.
  const drawable = rows.filter((row) => row.origin !== 'subagent')

  const entries = drawable.map((row) => {
    const entry = byId.get(row.sessionId)
    const preset = presetOf(row.sessionId, row) ?? 'unknown'
    const leader = leaderOf(row.sessionId)
    const dangling = leader !== '' && !byRow.has(leader)
    // An empty address means no edge. The fallback "no leader, so hang it off the
    // root" is what invented a reporting line from a Session the user opened by
    // hand — the bug the user reported.
    const leaderless = leader === '' || dangling
    // Drawing scale, not the mps_* level: client.js finds a tree's root with
    // `row.level === 1` and skips edges at level 0, so the drawing level counts
    // each tree from 1 whatever `rank` says.
    const level = tree.ancestorDepthOf(row.sessionId) + 1
    const subs = subsOf.get(row.sessionId) ?? { total: 0, busy: 0 }
    return {
      sessionId: row.sessionId,
      title: row.title ?? '',
      name: row.title ?? ('(未命名 ' + row.sessionId.slice(0, 8) + ')'),
      alias: entry?.name ?? '',
      preset,
      // The mps_* level, which is what the graph colours by (3.1.0): main brain
      // 0, a tree whose root matches `leaderPattern` 1, everything else
      // `rootLevel` + depth. `level` above stays the drawing scale.
      rank: tree.levelOf(row.sessionId),
      // ...and the distance from the tree root on its own. The palette keys off
      // this rather than off `rank`, because `rank` moves with `rootLevel`: at the
      // shipped default (3) every non-root node would be 4+ and the whole graph
      // would be the fallback grey — the exact regression this change removes.
      depth: tree.ancestorDepthOf(row.sessionId),
      level,
      leader: leaderless ? '' : leader,
      leaderless,
      // The conversation that spawned this row — the edge the graph draws.
      parent: typeof row.parentSession === 'string' ? row.parentSession : '',
      origin: row.origin ?? 'session',
      subs: { total: subs.total, busy: subs.busy },
      tokens: tokensOf(row.sessionId),
      domain: entry?.domain ?? '',
      description: entry?.description ?? '',
      busy: row.running,
      lastActivityAt: row.updatedAt,
    }
  })
  entries.sort((a, b) => b.lastActivityAt - a.lastActivityAt)
  // Star-view chat edges: keep only pairs whose both ends are drawn nodes.
  const drawnIds = new Set(entries.map((entry) => entry.sessionId))
  let chatPairs = []
  try {
    chatPairs = readChatPairs(7).filter((pair) => drawnIds.has(pair.a) && drawnIds.has(pair.b))
  } catch {
    chatPairs = []
  }
  return {
    ok: true,
    source: 'sessionController.list',
    rosterPath: roster.ok ? roster.path : '',
    chiefId,
    total: entries.length,
    entries,
    chatPairs,
    chatDays: 7,
  }
}

export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-graph/diag',
    handler: async (req, res) => {
      await appendDiag({ url: String(req.url ?? '') })
      res.writeHead(204, { 'cache-control': 'no-store' })
      res.end()
    },
  }), 'meru-graph-host: diag')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-graph/sessions',
    handler: async (_req, res) => {
      try { json(res, await readSessions(ctx)) }
      catch (error) { json(res, { ok: false, error: String(error && error.message || error) }) }
    },
  }), 'meru-graph-host: sessions')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-graph/roster',
    handler: async (_req, res) => {
      const data = await readRoster()
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(data))
    },
  }), 'meru-graph-host: roster')

  // The task board's data. Always 200: a missing, unreadable or broken state.json
  // is a state the board draws, not an HTTP error. Uncached on purpose — another
  // Session may be writing the file between two requests, so every request stats
  // and reads it again (lib/chief/task-board.js owns the shape and the path).
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-tasks/tasks',
    handler: async (req, res) => {
      let data
      try { data = await describeTasks() }
      catch (error) {
        data = { ok: false, reason: 'read', path: '', mtimeMs: 0, bytes: 0, error: String(error && error.message || error) }
      }
      await appendDiag({
        url: String(req.url ?? ''),
        ok: data.ok === true,
        mtimeMs: data.mtimeMs,
        tasks: data.ok ? data.counts.total : 0,
      })
      json(res, data)
    },
  }), 'meru-tasks-route')

  // The message board's data: the same archive route shape as the task board —
  // always 200, uncached, a missing directory is a state the board draws. A
  // page is newest-first and bounded; the cursor is exclusive so a scroll cannot
  // loop on one record.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-messages/messages',
    handler: async (req, res) => {
      const query = String(req.url ?? '').split('?')[1] ?? ''
      const params = new URLSearchParams(query)
      let data
      try {
        data = describeMessages({
          limit: params.has('limit') ? Number(params.get('limit')) : undefined,
          before: params.has('before') ? Number(params.get('before')) : undefined,
          sessionId: params.get('session') ?? undefined,
          taskId: params.get('task') ?? undefined,
          threadId: params.get('thread') ?? undefined,
          kind: params.get('kind') ?? undefined,
        })
      } catch (error) {
        data = { ok: false, reason: 'read', path: '', mtimeMs: 0, total: 0, records: [], error: String(error && error.message || error) }
      }
      await appendDiag({
        url: String(req.url ?? ''),
        ok: data.ok === true,
        mtimeMs: data.mtimeMs,
        messages: data.ok ? data.total : 0,
      })
      json(res, data)
    },
  }), 'meru-messages-route')

  // One whole message, body included — what the drawer opens.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/meru-messages/body',
    handler: async (req, res) => {
      const query = String(req.url ?? '').split('?')[1] ?? ''
      const id = new URLSearchParams(query).get('id') ?? ''
      let data
      try { data = readMessage(id) }
      catch (error) {
        data = { ok: false, reason: 'read', record: null, text: '', error: String(error && error.message || error) }
      }
      json(res, data)
    },
  }), 'meru-messages-body-route')

  for (const [path, [type, file]] of Object.entries(ASSETS)) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path,
      handler: async (_req, res) => {
        try {
          send(res, type, await readFile(new URL(file, import.meta.url), 'utf8'))
        } catch (error) {
          res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
          res.end(`meru-session-view: ${String(error)}`)
        }
      },
    }), `meru-session-view: ${path}`)
  }
}
