/**
 * Position — per-session "职位": who a session is, and how much of the tool
 * registry it may see.
 *
 * A position outlives a preset. The preset decides the composition (model,
 * accent); the position decides the tool surface and the persona, and it is
 * applied as a deny list recomputed at install / load / unload / registry-change
 * time rather than per token.
 *
 * Every session runs as some card: a binding names one, and a session nobody
 * bound runs as Temp, whose empty sheet narrows nothing. The four management
 * tools are registered globally; `mps_tool_root` is offered only to the leader
 * card, and absent — not refusing — everywhere else.
 *
 * Since 3.32.0 this is a subsystem of `dsh-zhou` rather than a package of its
 * own; the browser half (the Session-title capsule in `client.js`) still talks
 * to it through the same two `/dsh-position/*` routes.
 *
 * @module dsh-zhou/position
 */

import { seedPositions } from './cards.js'
import { PositionRuntime } from './runtime.js'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { dshHome, migrateLegacyPositionDir, positionDir } from './paths.js'
import { loadBindingsChecked, loadPositions, loadPositionsChecked, migratePosition, saveBindings, savePositions } from './store.js'
import { GROUPS_FILE, loadGroups, saveGroups } from './groupstore.js'
import { autoAssignGroups, refineWidePrefixGroups, remapUngroupedBaseRows } from './autogroup.js'
import { groupToolNames, MORE_GROUP_ID } from './surface.js'
import { createRecentTracker, toolNameOf } from './recent.js'
import { queryStats } from './stats.js'
import { createTools } from './tools.js'
import { toolDefinitions } from '../chief/tool-registry.js'
import { createPositionRoutes } from './host.js'
import { inheritPosition } from './inherit.js'
import { rowsOf } from './table.js'
import { syncPositionTemp } from './temp-sync.js'
import { installEnforce } from './enforce.js'
import { installPositionRegistryCompat, withRawTools } from './registry-compat.js'
import { pendingPath } from '../chief/temp-pending.js'
import { hostToolsMode, hostToolSet } from './host-tools.js'

export const name = 'dsh-zhou/position'

/** Services this plugin cannot work without. */
export const inject = ['agents', 'tools', 'systemPrompt']

export const DEFAULT_CONFIG = Object.freeze({
  /**
   * Which names count as Host tools — the ones a position can never hide.
   *
   * `'auto'` (default) uses the explicit allowlist in `host-tools.js`: a name
   * is a Host tool iff it is listed there or added through `hostTools`.
   * `'mcp-only'` restores the pre-3.36 rule ("everything but `mcp__*` is Host"),
   * which makes `disabled` rows inert — it exists as a one-line rollback path.
   */
  hostToolsMode: 'auto',
  /** Extra names to treat as Host tools. Additions only; nothing can be removed. */
  hostTools: [],
  /** Catalog lines never exceed this many characters. */
  catalogLineMax: 120,
  /**
   * How many Sessions one position may hold.
   *
   * `true` (default) — unlimited: a position is an office, several conversations
   * may work in it; `false` — the old one-session-per-position rule; a number —
   * a hard cap. The second Session joins the seat instead of taking it.
   */
  sharedSeats: true,
})

/**
 * Read-through cache. Positions and bindings are edited by humans and by this
 * plugin, so a stat per read would be noise — but a permanent cache would miss
 * the hand edit that is the documented escape hatch.
 */
function makeStore({ dir, ttlMs = 2000, now = () => Date.now(), warn = () => {} } = {}) {
  let cached = null
  let loadedAt = 0
  const toMap = (value) => (value instanceof Map ? value : new Map(Object.entries(value ?? {})))
  const read = () => {
    const at = now()
    if (cached && at - loadedAt < ttlMs) return cached
    const positions = loadPositionsChecked(dir)
    const bindings = loadBindingsChecked(dir)
    const groups = loadGroups(dir)
    // Fold a pre-table position here, once, with its group library in hand:
    // every consumer downstream then sees rows and never the old shape.
    const folded = new Map()
    for (const [id, row] of toMap(positions.state?.positions)) {
      folded.set(id, row && typeof row === 'object' ? migratePosition({ ...row, id: row.id ?? id }, groups) : row)
    }
    // A table without the seven built-in cards gets them added once, on read.
    // Writing back is deliberate: a seeded table must survive a restart, and
    // every consumer downstream (catalog, capsule, tools) reads one shape.
    const seeded = seedPositions({ ...(positions.state ?? {}), positions: Object.fromEntries(folded) })
    if (seeded !== positions.state) {
      try {
        savePositions(dir, seeded)
      } catch (error) {
        warn(`position: cannot write the seeded cards: ${error?.message ?? error}`)
      }
      for (const [id, row] of toMap(seeded.positions)) {
        folded.set(id, row && typeof row === 'object' ? migratePosition({ ...row, id: row.id ?? id }, groups) : row)
      }
    }
    cached = {
      positions: folded,
      bindings: toMap(bindings.state?.bindings),
      groups,
      problems: [...(positions.problems ?? []), ...(bindings.problems ?? [])],
    }
    loadedAt = at
    return cached
  }
  const invalidate = () => {
    cached = null
  }
  return {
    read,
    invalidate,
    savePositions: (state) => {
      savePositions(dir, state)
      invalidate()
    },
    saveBindings: (state) => {
      saveBindings(dir, state)
      invalidate()
    },
  }
}

/** `persona.complete` is the whole text; otherwise `persona.prefix`. */
function personaText(position) {
  const persona = position?.persona
  if (!persona || typeof persona !== 'object') return ''
  if (typeof persona.complete === 'string' && persona.complete.trim() !== '') return persona.complete.trim()
  if (typeof persona.prefix === 'string' && persona.prefix.trim() !== '') return persona.prefix.trim()
  return ''
}

export function apply(ctx, config = {}) {
  const settings = { ...DEFAULT_CONFIG, ...(config ?? {}) }
  const warn = (message) => {
    try {
      ctx.logger?.warn?.(message)
    } catch {
      /* a logger that throws must not take the plugin down */
    }
  }
  const dir = positionDir()
  // A pre-3.32.0 install kept its data in `<DSH_HOME>/dsh-position/`; carrying
  // it over once is the whole migration, and on a machine that never had the
  // standalone package this is a single `existsSync`.
  migrateLegacyPositionDir({ warn })
  const store = makeStore({ dir, warn })
  /**
   * Who spawned a Session, from the roster the Host keeps.
   *
   * Read per call rather than cached: a subagent appears the moment it is created,
   * and a stale map would hand it Temp for its whole life. Missing or unreadable
   * roster simply means "no parent" — inheritance is a convenience, never a
   * requirement, and `positionOf` still falls back to Temp.
   */
  let authorCache = { at: 0, bySession: new Map() }
  const parentOfSession = (sessionId, { fresh = false } = {}) => {
    if (typeof sessionId !== 'string' || sessionId === '') return ''
    const now = Date.now()
    // One roster parse per burst: refresh walks every governed Agent in a row, and
    // the roster is the same file for all of them. 1.5 s is short enough that a
    // freshly created subagent is seen on its first or second step. `fresh`
    // exists for the one caller that must not trust the cache: inheritance looks
    // again a moment later, at exactly the moment the row it wants may have been
    // written *after* this cache was filled.
    if (fresh || now - authorCache.at > 1500) {
      const bySession = new Map()
      try {
        const data = JSON.parse(readFileSync(join(dshHome(), 'storages', 'agent-roster.json'), 'utf8'))
        for (const row of Object.values(data?.entries ?? {})) {
          if (typeof row?.sessionId === 'string' && row.sessionId !== '') {
            bySession.set(row.sessionId, row.createdBy || row.parentSession || '')
          }
        }
      } catch {
        /* no roster yet, or unreadable: an empty map means "no parent" */
      }
      authorCache = { at: now, bySession }
    }
    return authorCache.bySession.get(sessionId) ?? ''
  }

  const runtime = new PositionRuntime({ readStore: store.read, warn, parentOf: parentOfSession })
  // What a session opened by hand goes stale by itself: a group after 7 calls
  // without one of its tools, a `get`-ted tool after 28. See recent.js.
  const recent = createRecentTracker()

  /**
   * The `tools` service, when this Host exposes one.
   *
   * A missing service (and a `ctx.get` that throws) reads as undefined, which the
   * registry adapter turns into "no tools", never into an exception.
   */
  const rootToolsService = () => {
    try {
      return ctx.get('tools')
    } catch {
      return undefined
    }
  }

  /** The Host's tool registry, or an empty list if it cannot be read. */
  const toolSchemas = () => withRawTools(() => toolDefinitions(rootToolsService()))

  /**
   * File newly registered tools into the shared group library, and repair the
   * base rows written before this existed. Runs after the registry settles —
   * never from inside `tools/change`, which `restrict` itself fires.
   */
  const syncGroups = () => {
    const schemas = toolSchemas()
    if (schemas.length === 0) return
    try {
      const loaded = loadGroups(dir)
      // Rebuild buckets that are too wide to read before filing anything new.
      const refined = refineWidePrefixGroups(loaded, schemas)
      const filed = autoAssignGroups(schemas, refined.groups, undefined, { wideHeads: refined.heads })
      if (refined.removed.length > 0 || filed.created.length > 0) {
        saveGroups(dir, filed.groups)
        store.invalidate()
      }
      const state = loadPositions(dir)
      const registered = new Set(schemas.map((schema) => schema?.name).filter((name) => typeof name === 'string'))
      const repaired = remapUngroupedBaseRows(state, filed.groups, { registered })
      if (repaired.moved.length > 0 || repaired.dropped.length > 0) {
        store.savePositions(repaired.state)
        store.invalidate()
      }
    } catch (error) {
      warn(`position: cannot auto-group tools: ${error?.message ?? error}`)
    }
  }
  let groupTimer = null
  const scheduleGroups = () => {
    if (groupTimer !== null) return
    groupTimer = setTimeout(() => {
      groupTimer = null
      syncGroups()
    }, 500)
    if (typeof groupTimer?.unref === 'function') groupTimer.unref()
  }
  syncGroups()

  const contextFor = (sessionId) => ({
    sessionId,
    dir,
    loadStore: store.read,
    savePositions: store.savePositions,
    saveBindings: store.saveBindings,
    runtime,
    // Lets `mps_tool_list({open})` start the group's clock at the open, not at
    // session start, and `get` hold a tool for its longer window.
    recent,
    queryStats: (positionId) => queryStats(dir, { position: positionId }),
    catalogLineMax: settings.catalogLineMax,
    // The registry, not the caller's narrowed view: a disabled tool is not in
    // the caller's tool list, and `mps_tool_root` must still be able to name it.
    availableTools: () => toolSchemas().map((schema) => schema?.name).filter((name) => typeof name === 'string'),
    // Same registry, whole entries: a group entry in `mode: "row"` is resolved
    // against it (prefix groups and plugin groups hold no member list).
    availableSchemas: toolSchemas,
    // `mps_tool_list` must hand `applyLoad` the live Agent, not an id-shaped
    // stand-in: `refresh` asks the Agent scope for its own tool set, and only a
    // real Agent can answer. `depsFor` is the bundle that asks it correctly.
    agents: () => {
      try {
        return ctx.get('agents')
      } catch {
        return undefined
      }
    },
    depsFor: (agent) => depsFor(agent),
  })

  const definitions = createTools({ getContext: contextFor })

  // The four management tools are registered once, globally: a session with no
  // binding still runs as Temp and still needs to see what exists and what its
  // own surface looks like. `mps_tool_root` is the one exception — it rewrites
  // a card's sheet, so it is offered only to the leader card, at step time
  // (`when`), which makes it absent rather than refusing for everyone else.
  const rootTools = ctx.get('tools')
  if (rootTools?.register) {
    for (const definition of definitions) {
      // 3.34.9：四件工具都对所有会话可见。`mps_tool_root` 以前靠 `when` 只发给主脑卡，
      // 六官预设删掉后那道门不再有对象，于是改成跟另外三件一样常开。
      ctx.effect(() => rootTools.register(definition, {}), 'position: ' + definition.name)
    }
  }

  /**
   * The execution-layer gate (3.37.0).
   *
   * `restrict` above only narrows what an Agent sees; a call that names a tool
   * still reaches it. This guard refuses at dispatch, after approval and before
   * the tool body, using the same `allowed` set the restriction was built from.
   * It sits on the Host's own `guard` hook rather than wrapping `execute`, so it
   * composes with whatever else has been wrapped around that method.
   */
  let compatActive = false
  if (rootTools !== undefined && rootTools !== null) {
    ctx.effect(() => installEnforce({ tools: rootTools, runtime, warn }), 'dsh-position: enforcement')
    const compat = installPositionRegistryCompat(rootTools, {
      declarationHidden: (scope) => runtime.declarationHidden(scope),
      dispatchAllowed: (agent, toolName) => runtime.dispatchAllowed(agent, toolName),
    })
    compatActive = compat.active
    if (compat.active) {
      ctx.effect(() => compat.dispose, 'dsh-position: registry-compat')
    }
  }

  // The browser half (the capsule in the Session title row) reads and changes
  // bindings through these two routes — the only door, because the binding is
  // this plugin's data. A Host without a webServer (headless) simply has none.
  const webServer = typeof ctx.get === 'function' ? ctx.get('webServer', false) : undefined
  // One seat count for every writer of a binding: the capsule route below and the
  // inheritance a child Session gets at creation. `sharedSeats` is the only knob.
  const seats = settings.sharedSeats
  const maxSessions = seats === false ? 1 : seats === true ? Number.POSITIVE_INFINITY : Math.trunc(Number(seats)) || 1
  // 3.35.0：绑定到 Temp 卡 = 该会话进入待清理表；解绑 = 只摘掉 reason 为
  // `position-temp` 的那一行。改绑从「不是 temp」变成「temp」才入表、反向才出表，
  // 所以 `mps_keep` 摘掉的行不会被任何轮询重新抓回来（见 `./temp-sync.js`）。
  // 挂在绑定成功之后：绑定已经落盘，这里失败只 warn，不回滚绑定 —— 清理表是旁路，
  // 不该让一次正常改绑变成浏览器看到的错误。继承（`./inherit.js`）走的是同一条路：
  // 子会话拿到 Temp 卡也必须进表，而这件事不该有第二份实现。
  const onBindingChange = async (change) => {
    const outcome = await syncPositionTemp(pendingPath(dshHome()), change)
    if (outcome.ok !== true) {
      warn(`position: 待清理表没跟上（${change.sessionId}）：${outcome.error ?? outcome.reason ?? 'unknown'}`)
    }
  }

  /**
   * A child Session starts in its parent's 职位 (3.35.1).
   *
   * Two moments count as "the plugin first sees this Session": the Host's
   * `session/created` announcement — which carries the Session header, so
   * `origin: subagent` / `parentSession` are known before any Agent exists — and
   * `agent/created`, the earliest moment an Agent can be fitted out. The second
   * path is not redundant: a Session made by `mps_new` has no `parentSession` in
   * its header, its lineage lives in the roster's `createdBy`, and only the agent
   * path looks there.
   */
  const inheritInto = (sessionId, parentSession, { fresh = false } = {}) => {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    let result
    try {
      result = inheritPosition({
        readStore: store.read,
        saveBindings: store.saveBindings,
        maxSessions,
        warn,
        sessionId,
        // A caller that already knows the parent (the header) skips the roster;
        // everything else asks it, and `fresh` says "do not trust that cache".
        parentSession: typeof parentSession === 'string' && parentSession !== '' ? parentSession : parentOfSession(sessionId, { fresh }),
      })
    } catch (error) {
      warn(`position: 子会话继承职位失败（${sessionId}）：${error?.message ?? error}`)
      return undefined
    }
    // Same side effect as a human binding: a child that landed on the Temp card
    // joins the cleanup table, one that did not leaves it alone.
    for (const change of result?.changes ?? []) {
      onBindingChange(change).catch((error) => {
        warn(`position: 待清理表没跟上（${change.sessionId}）：${error?.message ?? error}`)
      })
    }
    return result
  }

  /**
   * How many looks a Session gets before "no parent" is taken for an answer.
   *
   * A spawner announces its child and writes the roster row without ordering
   * them against the child's own first step, so the first look can honestly say
   * "no parent" and become true a moment later. One more look before that step —
   * with a freshly read roster — settles it, and a Session that really has no
   * parent is never looked at again.
   */
  const INHERIT_LOOKS = 2
  const inheritLooks = new Map()
  const lookForParent = (sessionId, { fresh = false } = {}) => {
    const result = inheritInto(sessionId, undefined, { fresh })
    const taken = inheritLooks.get(sessionId) ?? 0
    if (result?.reason === 'no-parent' && taken + 1 < INHERIT_LOOKS) inheritLooks.set(sessionId, taken + 1)
    else inheritLooks.delete(sessionId)
    return result
  }

  if (webServer?.register) {
    for (const route of createPositionRoutes({
      readStore: store.read,
      saveBindings: store.saveBindings,
      maxSessions,
      onBindingChange,
      warn,
    })) {
      ctx.effect(() => webServer.register(route), 'dsh-position: ' + route.path)
    }
  }

  /** The session bound to a position — a position is bound to at most one. */
  const sessionOf = (positionId) => {
    for (const [sessionId, id] of store.read().bindings) {
      if (id === positionId) return sessionId
    }
    return undefined
  }

  const sectionsFor = (position) => {
    const list = []
    const persona = personaText(position)
    if (persona !== '') list.push({ name: 'dsh-position-persona', order: 20, text: () => persona })
    // Only a position with rows above `base` needs a catalog: a flat sheet of
    // resident tools has nothing to expand.
    const rows = rowsOf(position)
    if (rows.some((row) => row.tier === 'baseGroups' || row.tier === 'more')) {
      list.push({
        name: 'dsh-position-catalog',
        order: 90,
        text: () => {
          const sessionId = sessionOf(position.id)
          return sessionId ? runtime.snapshot(sessionId).catalogText : ''
        },
      })
    }
    return list
  }

  /** The dependency bundle `PositionRuntime` expects. Built fresh per call. */
  const depsFor = (agent) => {
    const scopedTools = () => agent?.ctx?.get?.('tools') ?? ctx.get('tools')
    return {
      compatActive,
      hostToolsMode: hostToolsMode(settings),
      hostNames: hostToolSet(settings),
      // Same adapter as `toolSchemas()` above: `schemas(agent)` is gone from the
      // kernel, and only `getAll(agent)` can answer for an Agent scope now.
      //
      // The scope has to be asked of the ROOT service: `agent.ctx.get('tools')
      // .getAll()` with no argument answers the whole registry (44 names in the
      // probe run, against 38 for the agent), which would describe rooms this
      // Session cannot enter. `getAll(agent)` from the root face is the only
      // reader that returns what this Agent is actually admitted to.
      schemasOf: () => withRawTools(() => toolDefinitions(rootToolsService(), { agent })),
      // The universe the tiers classify against: the registry as the ROOT
      // service reports it, which our own restriction cannot narrow. The Agent
      // view above is only consulted for what the Agent scope owns itself (the
      // preset-mounted kernel tools, which never appear in the root registry).
      registrySchemas: () => withRawTools(() => toolDefinitions(rootToolsService())),
      restrict: () => {
        const tools = scopedTools()
        if (!tools?.restrict) throw new Error('no restrict on this scope')
        return (rule) => tools.restrict(rule)
      },
      section: (target, definition) => {
        const prompts = target.ctx?.get?.('systemPrompt')
        if (!prompts?.section) throw new Error('no systemPrompt service in this Agent scope')
        return prompts.section(definition)
      },
      sections: (position) => sectionsFor(position),
    }
  }

  const installAgent = (agent) => {
    if (!agent?.id) return
    const result = runtime.install(agent, depsFor(agent))
    if (result?.ok === false && result.reason !== 'already-installed') {
      warn(`position: cannot install ${agent.id}: ${result.reason}`)
    }
  }

  const agentOf = (sessionId) => (ctx.get('agents')?.list?.() ?? []).find((entry) => entry?.id === sessionId)

  /** A group by id or by the name a card's row used. */
  const groupById = (id) => {
    const list = store.read().groups
    return (Array.isArray(list) ? list : []).find((group) => group?.id === id || group?.name === id)
  }

  /**
   * One call was made: close whatever the session opened by hand and has not
   * touched for a whole window (7 calls for a group, 28 for a `get`-ted tool).
   *
   * A session only pays for this when it calls a tool — no timer, no sweep over
   * idle sessions.
   */
  const evictStale = (sessionId, tool) => {
    const agent = agentOf(sessionId)
    const state = agent ? runtime.states.get(agent.id) : undefined
    if (!state) return
    const { closeGroups, releaseTools } = recent.observe(sessionId, tool, {
      // The drawer itself is not a group: opening it has no tool of its own.
      groups: state.loaded.groups.filter((id) => id !== MORE_GROUP_ID),
      tools: state.loaded.tools,
      membersOf: (id) => {
        const group = groupById(id)
        return group ? groupToolNames(group, state.schemas) : []
      },
    })
    for (const group of closeGroups) {
      try {
        runtime.applyLoad(agent, { action: 'unload', group }, depsFor(agent))
      } catch (error) {
        warn(`position: cannot close stale group ${group}: ${error?.message ?? error}`)
      }
    }
    for (const held of releaseTools) {
      try {
        runtime.applyLoad(agent, { action: 'unload', tools: [held] }, depsFor(agent))
      } catch (error) {
        warn(`position: cannot release stale tool ${held}: ${error?.message ?? error}`)
      }
    }
  }

  /** Inherit first, then fit out: `install` reads the binding it must obey. */
  const adoptAgent = (agent) => {
    if (agent?.id) lookForParent(agent.id)
    installAgent(agent)
  }

  for (const agent of ctx.get('agents')?.list?.() ?? []) adoptAgent(agent)
  ctx.on('agent/created', (payload) => adoptAgent(payload?.agent ?? payload))
  ctx.on('agent/disposed', (payload) => runtime.uninstall(payload?.agent ?? payload))

  // The Session announcement is the first sight of a child Session, and the only
  // one that carries the ledger header. Synchronous by contract — a listener that
  // throws vetoes the creation — so this only writes, never waits, and the Agent
  // (if one exists yet) is left to its own path above.
  ctx.on('session/created', (session) => {
    const sessionId = session?.id
    if (typeof sessionId !== 'string' || sessionId === '') return
    const parent = session?.header?.parentSession
    if (typeof parent !== 'string' || parent === '') return
    inheritInto(sessionId, parent)
  })

  // A newly registered tool must be denied (or admitted) for every governed
  // session before the next step — but not from inside this listener:
  // `refresh` calls `restrict`, and `restrict` fires `tools/change` again, so
  // recomputing here recomputes inside a recomputation (that is the stack
  // overflow the first boot showed). The listener only marks the set stale.
  ctx.on('tools/change', () => {
    runtime.markDirty()
    scheduleGroups()
  })

  /**
   * The three files a card's gate is computed from.
   *
   * `positions.json` is a documented hand-edit escape hatch and `bindings.json`
   * follows a Session around, so either can move without a single tool call —
   * and then no `tools/change` fires and the runtime is never marked dirty. One
   * `statSync` per file per step is nothing next to the step itself, and it is
   * the only signal a hand edit gives. A missing file is a state, not an error:
   * it gets a fixed stamp so "still missing" reads as "unchanged".
   */
  const watchedFiles = [join(dir, 'positions.json'), join(dir, 'bindings.json'), join(dir, GROUPS_FILE)]
  const stampsNow = () => watchedFiles.map((file) => {
    try {
      const stat = statSync(file)
      return `${stat.mtimeMs}:${stat.size}`
    } catch {
      return '-'
    }
  }).join('|')
  let watchedStamps = null

  // The one place the stale set is applied: before a step, when the kernel is
  // quiet. One recomputation per change, at the moment it can matter, and none
  // at all when the registry never moved.
  ctx.on('agent/pre-step', (payload, next) => {
    let agents = []
    try {
      agents = ctx.get('agents')?.list?.() ?? []
      // A sheet or binding edited outside the tools: the store caches for 2 s on
      // purpose (a stat per read would be noise), so a fresh stamp means both
      // "drop the cache" and "recompute before this step" — otherwise the edit
      // is read into a runtime nobody re-ran.
      const stamps = stampsNow()
      if (watchedStamps === null) {
        watchedStamps = stamps
      } else if (stamps !== watchedStamps) {
        watchedStamps = stamps
        store.invalidate()
        runtime.markDirty()
      }
      runtime.flush(agents, depsFor)
    } catch (error) {
      warn(`position: cannot refresh before this step: ${error?.message ?? error}`)
    }
    // The one retry an inheritance gets: a child whose spawner had not written
    // the roster row yet by `agent/created` is still unbound here, and this is
    // the last moment before its first step could be denied tools by Temp.
    if (inheritLooks.size > 0) {
      for (const sessionId of [...inheritLooks.keys()]) {
        if (lookForParent(sessionId, { fresh: true })?.inherited !== true) continue
        const agent = agents.find((entry) => entry?.id === sessionId)
        if (!agent) continue
        try {
          runtime.refresh(agent, depsFor(agent))
        } catch (error) {
          warn(`position: cannot apply the inherited position to ${sessionId}: ${error?.message ?? error}`)
        }
      }
    }
    return next()
  })

  // Compaction drops the catalog the model could see, so carrying "opened"
  // across it would be a silent widening. A call that touches nothing the
  // session opened by hand is the other half: after a window of such calls the
  // opening is stale and closes itself, so a step never has to remember to.
  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id
    if (event?.type === 'compaction/end') {
      const agent = agentOf(sessionId)
      if (agent && runtime.states.has(agent.id)) runtime.forgetLoaded(agent, depsFor(agent))
      recent.forget(sessionId)
      return
    }
    const tool = toolNameOf(event)
    if (tool !== '') evictStale(sessionId, tool)
  })
}
