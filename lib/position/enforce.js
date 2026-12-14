/**
 * The execution-layer gate.
 *
 * `restrict()` only narrows what an Agent *sees*; it does not stop a call that
 * names a tool directly, and the model can always name one — a name it learned
 * a step ago, a name another plugin's prompt mentioned, or a name from its own
 * memory of the session before the card changed. 3.37.0 was released after a
 * Maintainer session proved it in a real Host: `mps_now` sat in the `disabled`
 * tier of its card and three direct calls in a row succeeded.
 *
 * So the sheet is enforced twice: once as visibility (cheap, saves tokens) and
 * once here, at dispatch, where a refusal actually costs something. The two
 * read the same answer — `state.allowed` is the set the last `refresh` computed
 * and handed to `restrict` — so a tool can never be hidden yet callable, or
 * visible yet refused.
 *
 * The refusal is the kernel's own `unknown tool "x"`, copied rather than
 * invented: a new error code would tell the model that something exists and is
 * merely forbidden, which is a hint worth not giving.
 *
 * @module dsh-zhou/position/enforce
 */

/** What the kernel says about a name that is not there (`ToolNotFoundError`). */
export function unknownTool(name) {
  return `unknown tool "${name}"`
}

/**
 * The tool names a card actually files. A name outside this set is none of this
 * module's business: another plugin's tool, a Host tool, a tool registered after
 * the sheet was written. Those pass, always.
 * @param {object|undefined} position - the card, as `positionOf` returns it.
 * @returns {Set<string>} the filed names.
 */
function filedNames(position) {
  const rows = Array.isArray(position?.table) ? position.table : []
  const names = new Set()
  for (const row of rows) {
    if (typeof row?.tool === 'string' && row.tool !== '') names.add(row.tool)
  }
  return names
}

/**
 * Whether this call must be refused, and with what.
 *
 * Answers `undefined` (allow) whenever the answer is not certain — an unknown
 * session, a card with no sheet, an Agent the runtime has not fitted out yet.
 * A gate that fails closed on incomplete information would take a working
 * session down over a file that had not been read yet.
 *
 * @param {{name?: string, sessionId?: string}} call - the call being dispatched.
 * @param {{positionOf: (id: string) => object|undefined, states: Map}} runtime
 * @returns {string|undefined} the refusal reason, or `undefined` to allow.
 */
export function denialFor(call, runtime) {
  const name = typeof call?.name === 'string' ? call.name : ''
  const sessionId = typeof call?.sessionId === 'string' ? call.sessionId : ''
  if (name === '' || sessionId === '') return undefined
  if (typeof runtime?.positionOf !== 'function') return undefined
  let position
  try {
    position = runtime.positionOf(sessionId)
  } catch {
    return undefined
  }
  if (position === undefined || position === null) return undefined
  if (filedNames(position).size === 0) return undefined
  if (!filedNames(position).has(name)) return undefined
  const state = runtime.states?.get?.(sessionId)
  // No fitted state yet: the sheet has nothing to say about this call, and the
  // visibility rule has not been applied either. Let it through, once.
  if (state === undefined) return undefined
  const allowed = state.allowed
  if (!(allowed instanceof Set)) return undefined
  if (allowed.has(name)) return undefined
  return unknownTool(name)
}

/**
 * Install the gate on the Host's `tools` service.
 *
 * `guard` is the kernel's own extension point: it runs after approval and
 * before dispatch, for every call, whatever its visibility. It composes with
 * other guards instead of replacing a method someone else may also have
 * wrapped, which is exactly why this does not monkey-patch `execute`.
 *
 * @param {object} options
 * @param {{guard?: (fn: (exec: object) => object|undefined) => (() => void)|undefined}} options.tools
 * @param {{positionOf: Function, states: Map}} options.runtime
 * @param {(message: string) => void} [options.warn]
 * @returns {(() => void)|undefined} the disposer, or `undefined` when unsupported.
 */
export function installEnforce({ tools, runtime, warn = () => {} }) {
  if (typeof tools?.guard !== 'function') {
    warn('dsh-position: 这个宿主没有 tools.guard，执行层拦截装不上（可见层仍然生效）')
    return undefined
  }
  try {
    return tools.guard((exec) => {
      let reason
      try {
        reason = denialFor({ name: exec?.name, sessionId: exec?.agent?.id }, runtime)
      } catch (error) {
        // A gate that throws would take the call with it; that is worse than a
        // call that slips through, so an internal failure allows.
        warn(`dsh-position: 拦截判断出错，已放行 ${exec?.name ?? '?'}：${error?.message ?? error}`)
        return undefined
      }
      return reason === undefined ? undefined : { reason }
    })
  } catch (error) {
    warn(`dsh-position: tools.guard 注册失败：${error?.message ?? error}`)
    return undefined
  }
}
