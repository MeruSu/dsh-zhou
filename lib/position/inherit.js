/**
 * Position inheritance: a Session born from another Session starts in the same
 * 职位, without anyone binding it by hand (3.35.1).
 *
 * The rule is one sentence long — **copy the parent's `positionId` when the
 * child has none** — and every interesting case is a refusal:
 *
 * - the parent holds no binding: nothing to copy, and the child stays unbound.
 *   That is not a loss: `PositionRuntime.positionOf` already walks the author
 *   chain at runtime, so a grandchild of a bound Session still runs as that
 *   card; persisting a binding here would only freeze what the chain resolves
 *   anyway.
 * - the child already holds a binding: never overwritten. A human's choice, or
 *   this plugin's own earlier write, outranks an inheritance.
 * - the parent's card was deleted by hand, or the seat is full: the child stays
 *   unbound and the only output is a warning. Inheritance is a convenience,
 *   never a reason to fail a Session creation.
 *
 * The write goes through {@link bindOf}, so a child inherits exactly the
 * validation (and the refusal codes) a human binding gets from the capsule
 * route — and the receipt keeps its shape, which is why this module reacts to
 * `bindingChanges()` instead of inventing its own edges.
 *
 * @module dsh-zhou/position/inherit
 */

import { bindingChanges, bindOf } from './host.js'

/** Bindings of a store snapshot, as a Map — `store.read()` hands back either shape. */
function bindingsOf(store) {
  const raw = store?.bindings
  if (raw instanceof Map) return raw
  return new Map(Object.entries(raw ?? {}))
}

const textOf = (value) => (typeof value === 'string' ? value.trim() : '')

/**
 * Give a child Session its parent's position, if it has none.
 *
 * Every refusal is an answer, not an exception: the caller is a Host event
 * listener, and a throw there would veto Session creation.
 *
 * @param {object} input
 * @param {() => object} input.readStore - the plugin's cached store reader.
 * @param {(state: object) => void} input.saveBindings - the one bindings writer.
 * @param {number} [input.maxSessions] - seats one position may hold, as configured.
 * @param {(message: string) => void} [input.warn] - where a refused inheritance is reported.
 * @param {string} input.sessionId - the child Session.
 * @param {string} [input.parentSession] - the parent, when the caller knows it.
 * @returns {{inherited: boolean, reason: string, positionId?: string, code?: string, changes?: Array<object>}}
 *   `inherited: true` carries the card id and the binding edges to apply;
 *   `reason` is one of `no-session` / `no-parent` / `already-bound` /
 *   `parent-unbound` / `refused` / `inherited`.
 */
export function inheritPosition({
  readStore,
  saveBindings,
  maxSessions = Number.POSITIVE_INFINITY,
  warn = () => {},
  sessionId,
  parentSession,
} = {}) {
  const session = textOf(sessionId)
  if (session === '') return { inherited: false, reason: 'no-session' }
  const parent = textOf(parentSession)
  // A Session that names itself as its parent (hand-edited header) would copy
  // its own — absent — binding and loop; treat it as having no parent at all.
  if (parent === '' || parent === session) return { inherited: false, reason: 'no-parent' }
  if (typeof readStore !== 'function' || typeof saveBindings !== 'function') {
    return { inherited: false, reason: 'no-store' }
  }

  const bindings = bindingsOf(readStore())
  const own = textOf(bindings.get(session))
  if (own !== '') return { inherited: false, reason: 'already-bound', positionId: own }
  const inherited = textOf(bindings.get(parent))
  if (inherited === '') return { inherited: false, reason: 'parent-unbound' }

  const outcome = bindOf(readStore, saveBindings, { sessionId: session, positionId: inherited }, { maxSessions })
  if (outcome?.ok !== true) {
    if (typeof warn === 'function') {
      warn(
        `position: 子会话没继承父会话的职位（${session} ← ${parent}）：${outcome?.message ?? outcome?.code ?? 'unknown'}`,
      )
    }
    return { inherited: false, reason: 'refused', code: outcome?.code, positionId: inherited }
  }
  return {
    inherited: true,
    reason: 'inherited',
    positionId: inherited,
    changes: bindingChanges(outcome, session),
  }
}
