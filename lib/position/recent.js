/**
 * Idle eviction for what a session opened on purpose.
 *
 * Two things a model may widen by hand:
 *
 *   - a group (`mps_tool_list({open})`) — a burst usually follows immediately,
 *     so a short window is enough: **7** calls;
 *   - a single tool (`mps_tool_list({get})`) — pulled out for a piece of work
 *     that may span several steps: **200** calls. A single schema is cheap to
 *     keep in the window (a few hundred tokens) and expensive to lose (the model
 *     has to remember it exists and ask again), so the window is deliberately
 *     long: in practice a claimed tool now survives until compaction or the end
 *     of the Session, which are the two moments the tracker is reset anyway.
 *
 * Nothing here runs on a timer. `observe()` is called once per tool call, right
 * where the call is recorded, and decides on the spot whether something has
 * gone stale. A step that calls no tool costs nothing.
 *
 * The window is counted in tool calls *of that session*, and the state lives in
 * memory only. After a restart or a compaction the tracker is empty, which reads
 * as "just used" — the safe direction: nothing gets closed because the process
 * happened to restart.
 */

/** Calls without one of its tools before an opened group closes. */
export const GROUP_WINDOW = 7

/** Calls without being used before a `get`-ted tool is released. */
export const TOOL_WINDOW = 200

/** The tool name a `tool/call` session event carries. */
export function toolNameOf(event) {
  if (event === null || typeof event !== 'object') return ''
  if (event.type !== 'tool/call') return ''
  const data = event.data
  const name = data?.name ?? data?.message?.name
  return typeof name === 'string' ? name : ''
}

export function createRecentTracker({ groupWindow = GROUP_WINDOW, toolWindow = TOOL_WINDOW } = {}) {
  /** @type {Map<string, {seq: number, calls: string[], groups: Map<string, number>, tools: Map<string, number>}>} */
  const sessions = new Map()

  const stateOf = (sessionId) => {
    let state = sessions.get(sessionId)
    if (state === undefined) {
      state = { seq: 0, calls: [], groups: new Map(), tools: new Map() }
      sessions.set(sessionId, state)
    }
    return state
  }

  return {
    /**
     * Record one call, then report what went stale because of it.
     *
     * @param {string} sessionId
     * @param {string} tool
     * @param {{groups?: string[], tools?: string[], membersOf?: (groupId: string) => string[]}} view
     * @returns {{closeGroups: string[], releaseTools: string[]}}
     */
    observe(sessionId, tool, view = {}) {
      if (typeof sessionId !== 'string' || sessionId === '') return { closeGroups: [], releaseTools: [] }
      const state = stateOf(sessionId)
      state.seq += 1
      state.calls.push(typeof tool === 'string' ? tool : '')
      if (state.calls.length > toolWindow + 1) state.calls.shift()

      const membersOf = typeof view.membersOf === 'function' ? view.membersOf : () => []
      // A call touches the group that owns it and, if it was pulled out by
      // hand, its own `get` entry.
      for (const group of Array.isArray(view.groups) ? view.groups : []) {
        if (membersOf(group).includes(tool)) state.groups.set(group, state.seq)
      }
      if (Array.isArray(view.tools) && view.tools.includes(tool)) state.tools.set(tool, state.seq)

      const closeGroups = []
      for (const group of Array.isArray(view.groups) ? view.groups : []) {
        const last = state.groups.get(group)
        // Never touched since it was opened: the clock starts at the open, so
        // an untouched group survives exactly one window and then goes.
        const since = last === undefined ? 0 : last
        if (state.seq - since >= groupWindow) closeGroups.push(group)
      }
      const releaseTools = []
      for (const held of Array.isArray(view.tools) ? view.tools : []) {
        const last = state.tools.get(held)
        const since = last === undefined ? 0 : last
        if (state.seq - since >= toolWindow) releaseTools.push(held)
      }
      for (const group of closeGroups) state.groups.delete(group)
      for (const held of releaseTools) state.tools.delete(held)
      return { closeGroups, releaseTools }
    },

    /** Called when a group is opened, so its clock starts now, not at session start. */
    markOpened(sessionId, group) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      stateOf(sessionId).groups.set(group, stateOf(sessionId).seq)
    },

    /** Called when `get` pulls tools into the session. */
    markHeld(sessionId, tools) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      const state = stateOf(sessionId)
      for (const tool of Array.isArray(tools) ? tools : []) {
        if (typeof tool === 'string' && tool !== '') state.tools.set(tool, state.seq)
      }
    },

    forget(sessionId) {
      sessions.delete(sessionId)
    },

    peek(sessionId) {
      return sessions.get(sessionId) ?? null
    },
  }
}
