/**
 * The two routes the browser needs to show (and change) the position a Session
 * is bound to.
 *
 * Why they live here rather than in dsh-zhou: the binding is this plugin's data.
 * The browser half only draws a capsule; it should not own a second copy of
 * `bindings.json`, and a plugin that writes another plugin's file is a bug with
 * a delay fuse. So dsh-position exposes the smallest surface that answers
 * "which positions exist, who holds each one, and what am I" and "bind me".
 *
 * `GET /dsh-position/positions` is read-only and never fails for a Session that
 * simply has no binding: "unassigned" is an answer, not an error. The browser
 * uses a failed request (non-200 or non-JSON) as "do not draw the capsule".
 *
 * `POST /dsh-position/bind` is the only write. Rebinding a position that another
 * Session holds is allowed here and reported back as `rebound: <sessionId>` —
 * the confirmation happens in the browser, before the call, so a silent steal
 * never happens; but if the caller does steal, it has to say whose position it
 * took, and the receipt carries that id.
 *
 * @module dsh-position/host
 */

import { STATE_VERSION, bind, unbind, positionOfSession, sessionOfPosition, sessionsOfPosition } from './store.js'

/** Largest request body either write route accepts. */
const BODY_LIMIT = 16 * 1024

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

/** Read a small JSON body; `null` means "not JSON", never an exception. */
function readJson(req, limit = BODY_LIMIT) {
  return new Promise((done) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        done(null)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        done(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        done(null)
      }
    })
    req.on('error', () => done(null))
  })
}

function queryOf(req) {
  try {
    return new URL(req.url ?? '/', 'http://localhost').searchParams
  } catch {
    return new URLSearchParams()
  }
}

/** `Map` or plain object → a plain object, because the store allows both. */
function asObject(value) {
  if (value instanceof Map) return Object.fromEntries(value)
  return value && typeof value === 'object' ? value : {}
}

/** The display name of a position: `name`, else its id. */
export function labelOf(position, id) {
  // A stored row calls it `label` (see `upsertPosition` in ./store.js); `name`
  // is the older hand-written shape some callers still pass. Reading `name`
  // only made every real card render as its raw id ("temp", "prunus").
  const stored = typeof position?.label === 'string' ? position.label.trim() : ''
  if (stored !== '') return stored
  const name = typeof position?.name === 'string' ? position.name.trim() : ''
  return name !== '' ? name : id
}

/** The one-line description a menu shows under the name. */
export function descriptionOf(position) {
  if (typeof position?.description === 'string') return position.description.trim()
  if (typeof position?.persona?.complete === 'string') return position.persona.complete.trim().split('\n')[0]
  return ''
}

/**
 * The bodies of both routes, without HTTP around them — so the tests exercise
 * the same code the routes run instead of a re-implementation of it.
 */
export function boardOf(readStore, sessionId, { maxSessions = Number.POSITIVE_INFINITY } = {}) {
  const store = readStore()
  const positions = asObject(store?.positions)
  const bindings = asObject(store?.bindings)
  const boundId = typeof sessionId === 'string' && sessionId !== '' ? positionOfSession({ bindings }, sessionId) : null
  const limit = Number.isFinite(maxSessions) ? Math.max(1, Math.trunc(maxSessions)) : Number.POSITIVE_INFINITY
  const list = Object.keys(positions).sort().map((id) => {
    const sessions = sessionsOfPosition({ bindings }, id)
    return {
      id,
      label: labelOf(positions[id], id),
      description: descriptionOf(positions[id]),
      // The first holder, kept for older clients; `sessions` is the honest list.
      boundTo: sessions.length > 0 ? sessions[0] : null,
      sessions: sessions.length,
      // Whether this Session may join the ones already there instead of taking it.
      shared: limit > 1,
    }
  })
  const current = boundId !== null && positions[boundId] !== undefined
    ? { id: boundId, label: labelOf(positions[boundId], boundId) }
    : null
  return { ok: true, positions: list, current }
}

/**
 * Bind or unbind. `positionId: null` unbinds.
 *
 * Refusals are answers, not exceptions: an unknown position or a missing
 * `sessionId` comes back as `{ok:false, code, message}` so the route can pick a
 * status code without a try/catch around the whole thing.
 */
export function bindOf(readStore, save, { sessionId, positionId } = {}, { maxSessions = Number.POSITIVE_INFINITY } = {}) {
  const session = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (session === '') {
    return { ok: false, code: 'E_POSITION_SESSION', message: 'sessionId is required' }
  }
  const store = readStore()
  const positions = asObject(store?.positions)
  const bindings = asObject(store?.bindings)
  // `bind`/`unbind` take a whole state: keep the loaded bindings, bump nothing
  // else, and let `bind` stamp the version it wants.
  const state = { version: STATE_VERSION, bindings }
  const previous = positionOfSession(state, session)

  if (positionId === null || positionId === undefined) {
    save(unbind(state, session))
    return { ok: true, previous, current: null, rebound: null }
  }

  const id = typeof positionId === 'string' ? positionId.trim() : ''
  if (id === '') {
    return { ok: false, code: 'E_POSITION_ID', message: 'positionId must be a string or null' }
  }
  if (positions[id] === undefined) {
    const available = Object.keys(positions).sort()
    return {
      ok: false,
      code: 'E_POSITION_UNKNOWN',
      message: '没有这个职位：' + id + '。可用职位：' + (available.join(' / ') || '（一个也没有）'),
    }
  }

  // A position holds up to `maxSessions` Sessions — unlimited unless configured
  // otherwise. A second Session joins the seat instead of taking it; only a
  // limit of one keeps the old "rebind and say whose row we took" behaviour.
  const limit = Number.isFinite(maxSessions) ? Math.max(1, Math.trunc(maxSessions)) : Number.POSITIVE_INFINITY
  const holders = sessionsOfPosition(state, id).filter((entry) => entry !== session)
  if (holders.length >= limit) {
    return {
      ok: false,
      code: 'E_POSITION_FULL',
      message: '这个职位已经占满（上限 ' + limit + ' 个会话），先解绑一个，或者把上限调大。',
    }
  }
  const shared = limit > 1
  const rebound = shared ? null : (holders[0] ?? null)
  const freed = rebound === null ? state : unbind(state, rebound)
  save(bind(freed, { sessionId: session, positionId: id }, { maxSessions: limit }))
  return {
    ok: true,
    previous,
    current: { id, label: labelOf(positions[id], id) },
    rebound,
    shared,
    sessions: holders.length + 1,
  }
}

/**
 * The per-Session binding edges one {@link bindOf} receipt stands for.
 *
 * `bindOf` already knows what it changed (`previous`, `current`, `rebound`), so
 * a caller that has to react to a change can take it from the receipt instead
 * of reading `bindings.json` again: the store is cached, and a second read could
 * see somebody else's write land in between. The receipt itself keeps its shape
 * (it is compared field by field in the tests), which is why the Session id is
 * passed in rather than echoed back.
 *
 * A rebind is two edges — the stolen Session loses the seat, the caller takes
 * it — and both come back, oldest write first.
 *
 * @param {object} outcome - what `bindOf` returned.
 * @param {string} sessionId - the Session the caller asked to bind or unbind.
 * @returns {Array<{sessionId: string, previous: string|null, current: string|null}>} edges, possibly empty.
 */
export function bindingChanges(outcome, sessionId) {
  const changes = []
  if (!outcome || outcome.ok !== true) return changes
  const session = typeof sessionId === 'string' ? sessionId.trim() : ''
  const previous = typeof outcome.previous === 'string' && outcome.previous !== '' ? outcome.previous : null
  const current = outcome.current && typeof outcome.current.id === 'string' ? outcome.current.id : null
  if (session !== '' && previous !== current) changes.push({ sessionId: session, previous, current })
  // The Session that was pushed out of a limit-1 seat lost it without asking.
  const rebound = typeof outcome.rebound === 'string' && outcome.rebound !== '' ? outcome.rebound : null
  if (rebound !== null && rebound !== session && current !== null) {
    changes.push({ sessionId: rebound, previous: current, current: null })
  }
  return changes
}

/**
 * The route table. `readStore`/`saveBindings` are the plugin's cached store, so
 * a binding written from the browser is visible to the next turn without a
 * restart (the cache is invalidated on save).
 *
 * `onBindingChange` is awaited after a successful write, once per edge, and its
 * failures are only reported through `warn`: the binding is already on disk at
 * that point, and a side table that could not be updated must not turn a
 * successful bind into an error the browser would retry.
 */
export function createPositionRoutes({
  readStore,
  saveBindings,
  maxSessions = Number.POSITIVE_INFINITY,
  onBindingChange,
  warn = () => {},
}) {
  const read = () => (typeof readStore === 'function' ? readStore() : { positions: {}, bindings: {} })
  const save = (state) => {
    if (typeof saveBindings === 'function') saveBindings(state)
  }
  const limit = { maxSessions }
  const notify = async (outcome, sessionId) => {
    if (typeof onBindingChange !== 'function') return
    for (const change of bindingChanges(outcome, sessionId)) {
      try {
        await onBindingChange(change)
      } catch (error) {
        warn(`position: binding change not applied for ${change.sessionId}: ${error?.message ?? error}`)
      }
    }
  }
  return [
    {
      kind: 'exact',
      path: '/dsh-position/positions',
      async handler(req, res) {
        try {
          const sessionId = queryOf(req).get('sessionId') ?? ''
          json(res, 200, boardOf(read, sessionId, limit))
        } catch (error) {
          json(res, 200, { ok: false, code: 'E_POSITION_BOARD', message: String(error?.message ?? error) })
        }
      },
    },
    {
      kind: 'exact',
      path: '/dsh-position/bind',
      async handler(req, res) {
        const body = await readJson(req)
        if (body === null) {
          json(res, 400, { ok: false, code: 'E_POSITION_BODY', message: 'body must be JSON' })
          return
        }
        try {
          const outcome = bindOf(read, save, { sessionId: body.sessionId, positionId: body.positionId }, limit)
          json(res, outcome.ok === true ? 200 : 400, outcome)
          await notify(outcome, body.sessionId)
        } catch (error) {
          json(res, 200, { ok: false, code: 'E_POSITION_BIND', message: String(error?.message ?? error) })
        }
      },
    },
  ]
}
