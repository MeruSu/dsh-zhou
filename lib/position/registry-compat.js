/**
 * DSH 0.3.x tool-registry compatibility layer for four-tier direct dispatch.
 *
 * Adapted from `dsh-tool-manager` 1.8.2 (`registry-compat.ts`):
 * In DSH 0.3.0-rc.2, `tools.restrict({ allow })` hides schemas AND blocks
 * execution (`root.get()` returns undefined and `execute()` throws
 * `ToolNotFoundError`). To achieve the user's four-tier semantics:
 *   - Only `disabled` (tier 4) is truly blocked via `tools.restrict({ deny })` + `enforce.js`.
 *   - Tiers 2 & 3 (`baseGroups` / `more`) and `ungrouped` are filtered out of
 *     `ToolsService.prototype.getAll(scope)` so their schemas do NOT enter the prompt.
 *   - `ToolsService.prototype.execute(input)` wraps `input.toolStep.declares()`
 *     so any tool admitted by `dispatchAllowed(agent, name)` (i.e. non-disabled)
 *     can be called directly by name without calling `open` first — while still
 *     going through the Host's native approval, argument validation, guard, and logging pipeline.
 *
 * @module dsh-zhou/position/registry-compat
 */

const STORE_KEY = Symbol.for('dsh-zhou.position.registry-compat.v1')

function sharedStore() {
  let store = globalThis[STORE_KEY]
  if (!store) {
    store = {
      patchedGetAll: false,
      patchedExecute: false,
      originalGetAll: undefined,
      originalExecute: undefined,
      current: undefined,
      bypassDepth: 0,
    }
    globalThis[STORE_KEY] = store
  }
  return store
}

function methodOwner(target, name) {
  let cur = target
  while (cur !== null && cur !== undefined) {
    if (Object.prototype.hasOwnProperty.call(cur, name) && typeof cur[name] === 'function') {
      return cur
    }
    cur = Object.getPrototypeOf(cur)
  }
  return undefined
}

/**
 * Run `fn` while bypassing the `getAll()` declaration filter so internal
 * classification / registry snapshots always observe the full tool universe.
 */
export function withRawTools(fn) {
  const store = sharedStore()
  store.bypassDepth += 1
  try {
    return fn()
  } finally {
    store.bypassDepth -= 1
  }
}

/**
 * Install the `getAll()` + `execute()` wrappers on DSH 0.3.x `ToolsService`.
 * Safe to call across hot reloads (wrappers are installed at most once per prototype).
 *
 * @param {object} service - Root `ctx.get('tools')` service instance.
 * @param {{
 *   declarationHidden: (scope: unknown) => Set<string> | undefined,
 *   dispatchAllowed: (agent: unknown, name: string) => boolean,
 * }} hooks
 * @returns {{ active: boolean, dispose: () => void }}
 */
export function installPositionRegistryCompat(service, hooks) {
  if (!service || typeof service !== 'object') {
    return { active: false, dispose() {} }
  }
  const getAllOwner = methodOwner(service, 'getAll')
  const executeOwner = methodOwner(service, 'execute')
  if (!getAllOwner || !executeOwner) {
    return { active: false, dispose() {} }
  }

  const store = sharedStore()
  if (store.originalGetAll === undefined) store.originalGetAll = getAllOwner.getAll
  if (store.originalExecute === undefined) store.originalExecute = executeOwner.execute

  if (!store.patchedGetAll && typeof store.originalGetAll === 'function') {
    const original = store.originalGetAll
    getAllOwner.getAll = function positionCompatGetAll(scope) {
      const s = sharedStore()
      const all = original.call(this, scope)
      if (s.bypassDepth > 0 || !s.current || !Array.isArray(all)) return all
      const hidden = s.current.declarationHidden?.(scope)
      if (!(hidden instanceof Set) || hidden.size === 0) return all
      return all.filter((def) => !hidden.has(def?.name))
    }
    store.patchedGetAll = true
  }

  if (!store.patchedExecute && typeof store.originalExecute === 'function') {
    const original = store.originalExecute
    executeOwner.execute = function positionCompatExecute(input) {
      const s = sharedStore()
      const step = input && typeof input === 'object' ? input.toolStep : undefined
      if (!s.current || !step || typeof step !== 'object') {
        return original.call(this, input)
      }
      const originalDeclares = typeof step.declares === 'function'
        ? step.declares.bind(step)
        : () => false
      const proxyStep = {
        ...step,
        agent: step.agent,
        declarations: step.declarations ?? [],
        declares(definition) {
          if (originalDeclares(definition)) return true
          const name = definition && typeof definition === 'object' ? definition.name : undefined
          return typeof name === 'string' && sharedStore().current?.dispatchAllowed?.(step.agent, name) === true
        },
      }
      return original.call(this, { ...input, toolStep: proxyStep })
    }
    store.patchedExecute = true
  }

  store.current = hooks

  return {
    active: true,
    dispose() {
      const s = sharedStore()
      if (s.current === hooks) s.current = undefined
    },
  }
}
