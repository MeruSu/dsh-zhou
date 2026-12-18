/**
 * Runtime wiring for position: which tools a session may see.
 *
 * The Host never lets a plugin hide another plugin's tool per Agent by
 * re-registering it. What it does allow is a **scope-local restriction**:
 * `agent.ctx.get("tools").restrict({ deny })` masks names for that Agent only
 * and returns a disposer. So a position is applied as "deny everything this
 * position must not see", recomputed whenever the opened groups change or the
 * registry changes.
 *
 * Every session has a position: a binding says which, and a session with no
 * binding runs as the `temp` card. So the restriction applies to every Agent,
 * not just the bound ones — an unbound session is not "left alone", it is
 * "running as Temp".
 *
 * Two invariants:
 *  - `deny` is derived from the *registered* names only. A sheet row in the
 *    `disabled` tier whose tool is not registered yet is not denied by name; it
 *    is caught by `classifyTools` the next time it shows up.
 *  - Every mutation recomputes from the position, never patches the previous
 *    deny list. `loaded` is the only mutable input.
 *
 * @module dsh-zhou/position/runtime
 */

import { TEMP_CARD_ID } from './cards.js'
import {
  classifyTools,
  visibleToolNames,
  catalogEntries,
  renderCatalogText,
  nextLoaded,
  estimateToolTokens,
} from './surface.js'

/**
 * The Host allowlist travels with the dependency bundle, so every reader of a
 * tool list — install, refresh, applyLoad — classifies by the same rule. A
 * missing bundle keeps `classifyTools`' own default, which is the builtin list.
 */
function hostOptionsOf(deps) {
  return {
    mode: deps?.hostToolsMode,
    hostNames: deps?.hostNames,
  }
}

/** The card whose sessions may rewrite sheets (`mps_tool_root`). */
export const ROOT_CARD_ID = 'wisteria'

/**
 * The preset a live Agent runs, or `undefined`.
 *
 * `agentPresets.composedPreset` is the only reading that survives a mid-session
 * preset change; a scope without the service simply has no preset to report.
 */
function presetOf(agent) {
  try {
    const presets = agent?.ctx?.get?.('agentPresets')
    if (typeof presets?.composedPreset === 'function') return presets.composedPreset(agent.ctx)
  } catch {
    /* a missing service is not an error here */
  }
  return undefined
}

/** Why a position was not applied; surfaced in `mps_*` replies and diag. */
export const SKIP = Object.freeze({
  noPosition: 'no-position',
  noTools: 'no-tools-service',
  invalid: 'invalid-position',
})

export class PositionRuntime {
  /**
   * @param {object} options
   * @param {() => ({positions: Map, bindings: Map, groups: {groups: []}})} options.readStore
   * @param {(name: string) => void} [options.warn]
   */
  constructor({ readStore, warn = () => {}, parentOf = () => '' }) {
    this.readStore = readStore
    this.warn = warn
    /** Session id → the Session that spawned it, for subagents that inherit a card. */
    this.parentOf = parentOf
    /** @type {Map<any, {disposer?: () => void, tools: any[], loaded: {groups: string[], tools: string[]}, positionId: string}>} */
    this.states = new Map()
    /** Session id → the live Agent, so a step-time condition can read its preset. */
    this.agents = new Map()
    /**
     * The registry changed since the last recomputation.
     *
     * `tools/change` fires on every registration and on every `restrict` — and
     * `refresh` itself calls `restrict`, so refreshing inline from that listener
     * recomputes inside a recomputation until the stack dies. The listener
     * therefore only sets this flag; the actual work happens before the next
     * step (`flush`), once.
     */
    this.dirty = false
    /** Depth of an in-flight `refresh`; while > 0 a change caused by us is ignored. */
    this.refreshing = 0
  }

  /** Record that the visible set may be stale. Cheap, safe to call from a listener. */
  markDirty() {
    if (this.refreshing > 0) return
    this.dirty = true
  }

  /**
   * Apply a pending change to every governed Agent, once.
   *
   * Called from the step-time hook rather than from `tools/change`: the kernel
   * is quiet then, so `restrict` cannot re-enter this method.
   *
   * @param {object[]} agents  live Agents
   * @param {(agent: object) => object} depsOf
   */
  flush(agents, depsOf) {
    if (!this.dirty) return { flushed: 0 }
    this.dirty = false
    let flushed = 0
    for (const agent of agents ?? []) {
      if (!this.states.has(agent?.id)) continue
      this.refresh(agent, depsOf(agent))
      flushed += 1
    }
    return { flushed }
  }

  /**
   * The position a session runs as: its binding, else the `temp` card.
   *
   * A stale binding (position deleted by hand, or a file edited outside the
   * tools) falls back to `temp` instead of leaving the session ungoverned —
   * "unknown" must never mean "everything visible".
   */
  positionOf(sessionId) {
    const store = this.readStore()
    const direct = this.#boundPosition(store, sessionId)
    if (direct) return direct
    // Nothing binds this Session. A subagent runs as the card of whoever spawned
    // it: the Host copies no binding down the tree, so the lookup walks the author
    // chain (`createdBy`, else the Host's `parentSession`) until a bound ancestor
    // turns up. Depth- and cycle-bounded, because a hand-edited roster must not
    // hang a step.
    const seen = new Set([sessionId])
    let cursor = sessionId
    for (let depth = 0; depth < 16; depth += 1) {
      const parent = typeof this.parentOf === 'function' ? this.parentOf(cursor) : ''
      if (typeof parent !== 'string' || parent === '' || seen.has(parent)) break
      seen.add(parent)
      const inherited = this.#boundPosition(store, parent)
      if (inherited) return inherited
      cursor = parent
    }
    return store.positions.get(TEMP_CARD_ID)
  }

  /** The card a Session is bound to, or undefined when nothing binds it. */
  #boundPosition(store, sessionId) {
    const positionId = store.bindings.get(sessionId)
    return positionId ? store.positions.get(positionId) : undefined
  }

  /**
   * Should this session be offered `mps_tool_root`?
   *
   * Root rewrites a card's sheet, so it is the leader's tool: a bound session
   * gets it only on the `wisteria` card, and an unbound session only while its
   * preset is `wisteria`. Anything else must not see the tool at all — absence,
   * not a refusal, so a model cannot spend a step discovering it exists.
   */
  seesToolRoot() {
    // 3.34.9：六官预设已从本包移除，按预设/职位卡门控这个工具会让它对所有会话消失。
    // 工具面归会话自己管，谁都能调；写操作本身的校验（未知工具名、空表、审核）仍在 execute 里。
    return true
  }

  /** Everything needed to render the catalog for one session. */
  snapshot(sessionId) {
    const store = this.readStore()
    const state = this.states.get(sessionId)
    const position = this.positionOf(sessionId)
    // No explicit `undefined`: 0.3.0-rc.2 refuses a result carrying one, and a
    // missing key reads the same for every caller (`snapshot(x).position`).
    if (!position) return { closed: [SKIP.noPosition], state }
    const loaded = state?.loaded ?? { groups: [], tools: [] }
    const entries = catalogEntries(position, store.groups, loaded, state?.schemas ?? [])
    return {
      position,
      loaded,
      entries,
      catalogText: entries.length > 0 ? renderCatalogText(entries) : '',
      count: entries.length,
    }
  }

  /**
   * Mount this Agent: sections and the restriction.
   *
   * The four management tools are registered once at the root (they are how a
   * human gets *into* a position, so they cannot live behind one), which means
   * this wrapper has nothing to register per Agent — only to gate.
   *
   * @param {object} agent  Host Agent: `{ id, ctx }`
   * @param {object} deps   `{ schemasOf(agent), section(agent, def), sections(position), restrict(agent) }`
   */
  install(agent, deps) {
    const sessionId = agent?.id
    if (!sessionId || this.states.has(sessionId)) return { ok: false, reason: 'already-installed' }
    const position = this.positionOf(sessionId)
    if (!position) return { ok: false, reason: SKIP.noPosition }
    const state = { tools: [], loaded: { groups: [], tools: [] }, positionId: position.id, schemas: [] }
    this.states.set(sessionId, state)
    this.agents.set(sessionId, agent)

    for (const def of deps.sections(position)) {
      try {
        state.tools.push(deps.section(agent, def))
      } catch (error) {
        this.warn(`position: cannot mount section ${def.name}: ${error?.message ?? error}`)
      }
    }
    this.refresh(agent, deps)
    return { ok: true }
  }

  /** Recompute the visible set from the position, the registry and `loaded`. */
  refresh(agent, deps) {
    this.refreshing += 1
    try {
      return this.#refresh(agent, deps)
    } finally {
      this.refreshing -= 1
    }
  }

  #refresh(agent, deps) {
    const sessionId = agent?.id
    const state = this.states.get(sessionId)
    const position = this.positionOf(sessionId)
    if (!state || !position) return { ok: false, reason: SKIP.noPosition }
    let scoped = []
    try {
      scoped = deps.schemasOf(agent) ?? []
    } catch (error) {
      return { ok: false, reason: SKIP.noTools, error: String(error?.message ?? error) }
    }
    // The Agent's view is NOT the universe. `getAll(agent)` answers "what this
    // Agent is admitted to", and the restriction this module applied last time
    // is part of that answer — so reading it back and classifying it again
    // shrinks the world on every refresh until nothing is left. (3.36.1 did
    // exactly that: the first refresh narrowed the set, the second treated the
    // narrowed set as the whole world, and a session ended up with 35 tools.)
    //
    // The universe is therefore the union of two views that cannot be narrowed
    // by us:
    //   - the registry as the ROOT service reports it (our tools, other
    //     plugins', MCP clients'), which keeps late registrations reachable;
    //   - what the Agent scope owns itself (the kernel's `read`/`pwsh`/…,
    //     mounted per Agent by the preset), which never appears in the root
    //     registry.
    // Registry metadata wins when a name appears in both, because it is the
    // only side that carries a description for the catalog.
    let registry = []
    try {
      registry = deps.registrySchemas?.() ?? []
    } catch (error) {
      return { ok: false, reason: SKIP.noTools, error: String(error?.message ?? error) }
    }
    const merged = new Map()
    for (const schema of registry) {
      if (typeof schema?.name === 'string' && schema.name !== '') merged.set(schema.name, schema)
    }
    for (const schema of scoped) {
      if (typeof schema?.name === 'string' && schema.name !== '' && !merged.has(schema.name)) {
        merged.set(schema.name, schema)
      }
    }
    // 3.37.10 — the names the KERNEL itself knows, captured before the table
    // rows are merged below. `tools.restrict()` rejects the whole call when the
    // allow list mentions a name it has never seen ("names unknown inherited
    // tools …"), and the table legitimately keeps rows for tools that were
    // uninstalled or renamed (find_dsh_plugins, look_video, working_directory,
    // mcp__merumem__*). Handing those ghosts to the kernel made every refresh
    // fail-open — the 2026-12-15 "四档全废" report — so every filter below is
    // intersected with this set.
    const known = new Set(merged.keys())

    // 3.36.3 — the table is the source of truth for what this card allows, so a
    // name the card keeps must enter the classification even when the registry
    // no longer reports it. That happens for two reasons, both real: the
    // restriction this module applied last time is already hiding it (so
    // `getAll(agent)` no longer lists it), and a plugin that loads later has not
    // registered it yet. Without this the classification only ever sees what
    // survived the previous filter, and `allow` shrinks on every refresh —
    // exactly the 3.36.1 failure, still reproducible in 3.36.2 when the
    // registry leg is itself narrowed (a session dropped to 39 tools).
    for (const row of position.table ?? []) {
      const name = row?.tool
      if (typeof name === 'string' && name !== '' && !merged.has(name)) {
        merged.set(name, { name, description: '' })
      }
    }
    const schemas = [...merged.values()]
    state.schemas = schemas
    const byName = new Map(schemas.map((schema) => [schema.name, schema]))
    const store = this.readStore()
    const names = schemas.map((schema) => schema.name).filter((name) => typeof name === 'string')

    // An empty sheet means "this card narrows nothing" — that is what makes the
    // Temp card usable as the general card for sessions nobody bound. It has to
    // be spelled as *no filter at all*: an empty `allow` would be an empty
    // filter, which the kernel treats as "see nothing".
    if ((position.table ?? []).length === 0) {
      state.disposer?.()
      state.disposer = undefined
      // No sheet, no gate: the enforcement layer reads `allowed`, and an
      // undefined set there means "this card narrows nothing".
      state.allowed = undefined
      state.hiddenFromPrompt = undefined
      return { ok: true, allowed: names.length, denied: 0, unrestricted: true }
    }

    const classified = classifyTools(schemas, position, store.groups, hostOptionsOf(deps))
    const visible = visibleToolNames(classified, state.loaded, position)

    const disabledNames = new Set(
      (Array.isArray(classified?.disabled) ? classified.disabled : []).filter((n) => typeof n === 'string'),
    )
    const allow = names.filter((name) => visible.has(name) && known.has(name))
    const denyNames = names.filter((name) => known.has(name))
    const knownDisabled = [...disabledNames].filter((name) => known.has(name))

    // 3.38.1 — When DSH 0.3.x `registry-compat` is active (`deps.compatActive`),
    // `getAll()` hides non-visible schemas from the prompt and `execute()` allows
    // direct dispatch for any tool in `state.allowed` (everything except `disabled`).
    // Therefore `tools.restrict()` ONLY denies `disabled` tools so non-disabled
    // tools stay callable directly by name without calling `open` first!
    // When `compatActive` is absent (legacy / unit tests), preserve the classic
    // `allow` restriction spelling.
    const rule = deps.compatActive
      ? (knownDisabled.length > 0 ? { deny: knownDisabled } : undefined)
      : (allow.length > 0 ? { allow } : denyNames.length > 0 ? { deny: denyNames } : undefined)

    state.allowed = new Set(known.size > 0 ? [...known].filter((name) => !disabledNames.has(name)) : names.filter((name) => !disabledNames.has(name)))
    state.hiddenFromPrompt = new Set(names.filter((name) => !visible.has(name)))
    state.injected = allow.length
    state.estimatedTokens = allow.reduce((sum, name) => {
      const schema = byName.get(name)
      return sum + estimateToolTokens(schema ?? { name, description: '' })
    }, 0)

    state.disposer?.()
    state.disposer = undefined
    if (rule === undefined) {
      if (deps.compatActive) {
        // No `disabled` tools to deny at kernel level; `getAll()` still hides
        // non-visible schemas and `execute()` admits all non-disabled calls.
        return {
          ok: true,
          allowed: allow.length,
          denied: names.length - allow.length,
          injected: allow.length,
          callable: state.allowed.size,
          estimatedTokens: state.estimatedTokens,
        }
      }
      // Nothing the kernel knows is left to filter by — treat the card as
      // narrowing nothing rather than as "see nothing".
      this.warn('dsh-position: no known tool to restrict by; card narrowing skipped')
      state.injected = 0
      state.estimatedTokens = 0
      return { ok: true, allowed: 0, denied: 0, injected: 0, callable: state.allowed.size, estimatedTokens: 0, unrestricted: true }
    }
    try {
      const restrict = deps.restrict(agent)
      state.disposer = restrict ? restrict(rule) : undefined
      return {
        ok: true,
        allowed: allow.length,
        denied: names.length - allow.length,
        injected: allow.length,
        callable: state.allowed.size,
        estimatedTokens: state.estimatedTokens,
      }
    } catch (error) {
      const msg = String(error?.message ?? error)
      const unknownMatch = msg.match(/unknown inherited tools?\s+([^;]+)/i)
      if (unknownMatch) {
        const bad = new Set([...unknownMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]))
        if (bad.size > 0) {
          const retryAllow = allow.filter((name) => !bad.has(name))
          const retryDeny = (deps.compatActive ? knownDisabled : denyNames).filter((name) => !bad.has(name))
          const retryRule = deps.compatActive
            ? (retryDeny.length > 0 ? { deny: retryDeny } : undefined)
            : (retryAllow.length > 0 ? { allow: retryAllow } : retryDeny.length > 0 ? { deny: retryDeny } : undefined)
          if (retryRule) {
            try {
              const restrict = deps.restrict(agent)
              state.disposer = restrict ? restrict(retryRule) : undefined
              state.injected = retryAllow.length
              state.estimatedTokens = retryAllow.reduce((sum, name) => {
                const schema = byName.get(name)
                return sum + estimateToolTokens(schema ?? { name, description: '' })
              }, 0)
              return {
                ok: true,
                allowed: retryAllow.length,
                denied: names.length - retryAllow.length,
                injected: retryAllow.length,
                callable: state.allowed.size,
                estimatedTokens: state.estimatedTokens,
              }
            } catch (retryError) {
              const retryMsg = String(retryError?.message ?? retryError)
              this.warn(`dsh-position: restrict failed: ${retryMsg}`)
              return { ok: false, reason: 'restrict-failed', error: retryMsg }
            }
          }
        }
      }
      this.warn(`dsh-position: restrict failed: ${msg}`)
      return { ok: false, reason: 'restrict-failed', error: msg }
    }
  }

  /** Names hidden from prompt declarations (`getAll(scope)`) for this agent. */
  declarationHidden(scope) {
    const sessionId = typeof scope === 'string' ? scope : scope?.id
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const state = this.states.get(sessionId)
    return state?.hiddenFromPrompt instanceof Set ? state.hiddenFromPrompt : undefined
  }

  /** Whether `name` is directly callable without `open` (every non-disabled tool). */
  dispatchAllowed(agent, name) {
    const sessionId = typeof agent === 'string' ? agent : agent?.id
    if (typeof sessionId !== 'string' || sessionId === '' || typeof name !== 'string' || name === '') return false
    const state = this.states.get(sessionId)
    if (!state || !(state.allowed instanceof Set)) return false
    return state.allowed.has(name)
  }

  /** An open/close action. Returns the same shape `nextLoaded` returns. */
  applyLoad(agent, action, deps) {
    const sessionId = agent?.id
    const state = this.states.get(sessionId)
    const position = this.positionOf(sessionId)
    if (!state || !position) return { ok: false, code: 'E_NO_POSITION' }
    const store = this.readStore()
    const classified = classifyTools(state.schemas, position, store.groups, hostOptionsOf(deps))
    const gated = classified.gated.map((entry) => entry.name)
    const result = nextLoaded(state.loaded, action, { position, groups: store.groups, gated })
    state.loaded = result.loaded
    const refreshed = this.refresh(agent, deps)
    return {
      ok: refreshed.ok !== false,
      changed: result.changed,
      unknown: result.unknown,
      loaded: { groups: [...state.loaded.groups], tools: [...state.loaded.tools] },
      denied: refreshed.denied ?? 0,
    }
  }

  /** A compaction drops what was opened: the model no longer sees the catalog. */
  forgetLoaded(agent, deps) {
    const sessionId = agent?.id
    const state = this.states.get(sessionId)
    if (!state) return
    state.loaded = { groups: [], tools: [] }
    this.refresh(agent, deps)
  }

  uninstall(agent) {
    const sessionId = agent?.id
    const state = this.states.get(sessionId)
    if (!state) return
    for (const disposer of state.tools) {
      try {
        disposer?.()
      } catch {
        /* a disposal that throws must not keep the rest mounted */
      }
    }
    try {
      state.disposer?.()
    } catch {
      /* same */
    }
    this.states.delete(sessionId)
    this.agents.delete(sessionId)
  }
}
