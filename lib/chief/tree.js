/**
 * The hierarchy: who created whom, how deep that sits, and who may see what.
 *
 * 2.4.0 replaced the preset ladder (`chief` 1 / `maid` 2 / everything else 3)
 * with one fact the roster already records: the tree is built from `createdBy`
 * (and the branch parent as a fallback), and a Session's level is the distance
 * from its own tree root:
 *
 *   level(s)        = s === mainBrainId          ? 0
 *                   : root(s) === mainBrainId    ? ancestorDepth(s)
 *                   : isLeadRoot(root(s))        ? 1 + ancestorDepth(s)
 *                   :                              rootLevel + ancestorDepth(s)
 *   visible(s)      = subtree(s) ∪ { x : level(x) < level(s) } ∪ { every tree root }
 *
 * Four bands, in that order (3.2.3): the main brain reads 0 by identity and its
 * own subtree continues from 0 — a direct report of the main brain reads 1, a
 * grandchild 2. Without that band those reports fell through to
 * `rootLevel + depth` and read 4 (the grey band): the boss scored 0 while the
 * people reporting to the boss ranked below an unrelated tree's root. A tree
 * whose root matches the leader pattern (`session-layout.json` -> `leaderPattern`,
 * default `lead`, tested against the root's id and title) reads 1 for its root,
 * and everything else keeps `rootLevel`. The main brain always wins: a main brain
 * whose name contains "lead" is still 0.
 *
 * `rootLevel` (config or `<DSH_HOME>/storages/session-layout.json`, default 3)
 * is the only tuning knob. A tree root is
 * impossible to tell apart from a management preset any more, and that is the
 * point: rank follows who opened a Session, not what preset it runs.
 *
 * Two consumers read this module — `core.js` (mps_list / mps_whoami /
 * default-recipient resolution) and `graph-host.js` (the session graph) — so the
 * leader chain and the depth walk exist exactly once. The graph passes
 * `rootLevel: 1` because it draws each tree from 1; that is a drawing scale, not
 * the mps_* level.
 *
 * Nothing here is stored: every call recomputes from the rows it is handed.
 */

/**
 * Lowest allowed `rootLevel`. 0 is reserved for the main brain and the 1 band is
 * reserved for a tree root that matches the leader pattern, both of which are
 * identities rather than settings, so the configured floor stays 1.
 */
export const MIN_ROOT_LEVEL = 1

/** Highest allowed `rootLevel`. */
export const MAX_ROOT_LEVEL = 9

/** What a configuration that names nothing gets: ootLevel for other trees. */
export const DEFAULT_ROOT_LEVEL = 3

/** Refuse to walk further than this, whatever the roster says. */
export const MAX_TREE_DEPTH = 64

const isText = (value) => typeof value === 'string' && value.trim() !== ''

/**
 * Coerce a configured `rootLevel` into the allowed band.
 *
 * A number outside the band is a typo, not a preference to round off: -1, 0 and
 * 12 all fall back. 0 is excluded on purpose (3.1.0): only the main brain reads
 * 0, and it reads it because of who it is, not because something was configured.
 * @param {unknown} value - the configured value.
 * @param {number} [fallback] - used when `value` is missing or out of range.
 * @returns {number} an integer in [MIN_ROOT_LEVEL, MAX_ROOT_LEVEL].
 */
export function clampRootLevel(value, fallback = DEFAULT_ROOT_LEVEL) {
  const safeFallback = Number.isInteger(fallback) && fallback >= MIN_ROOT_LEVEL && fallback <= MAX_ROOT_LEVEL
    ? fallback
    : DEFAULT_ROOT_LEVEL
  if (typeof value !== 'number' || !Number.isFinite(value)) return safeFallback
  const integer = Math.trunc(value)
  if (integer < MIN_ROOT_LEVEL || integer > MAX_ROOT_LEVEL) return safeFallback
  return integer
}

/**
 * Build the tree over a set of Session ids.
 *
 * @param {object} options - the rows to read.
 * @param {number} [options.rootLevel] - level of a tree root that is neither the main brain nor\n *   leaderPattern-matched (default 3, clamped 1–9).
 * @param {string} [options.mainBrainId] - the Session that reads 0 whatever the config says.
 * @param {(rootId: string) => boolean} [options.isLeadRoot] - whether a tree root
 *   starts at 1 instead of `rootLevel`.
 * @param {string[]|Iterable<string>|(() => Iterable<string>)} [options.ids] - every Session
 *   the tree knows about, including archived ones: a tree must not change shape
 *   because one row is filtered out of a listing.
 * @param {(id: string) => string|undefined} [options.authorOf] - the recorded author
 *   (`createdBy`), falling back to the branch parent; '' when nobody recorded one.
 * @param {(id: string) => boolean} [options.isKnown] - whether a Session id exists at
 *   all. An author that no row knows is treated as no author.
 * @param {(message: string) => void} [options.warn] - called once when the roster
 *   contains a cycle, which is corruption, not a normal state.
 * @returns {object} the read-only view this module promises.
 */
export function makeHierarchy(options = {}) {
  const rootLevel = clampRootLevel(options.rootLevel)
  const mainBrainId = isText(options.mainBrainId) ? options.mainBrainId.trim() : ''
  const isLeadRoot = typeof options.isLeadRoot === 'function' ? options.isLeadRoot : () => false
  const authorOf = typeof options.authorOf === 'function' ? options.authorOf : () => ''
  const isKnown = typeof options.isKnown === 'function' ? options.isKnown : () => true
  const warn = typeof options.warn === 'function' ? options.warn : () => {}
  const source = typeof options.ids === 'function' ? options.ids() : options.ids

  const ids = []
  const listed = new Set()
  for (const id of source ?? []) {
    if (!isText(id) || listed.has(id)) continue
    listed.add(id)
    ids.push(id)
  }

  // The author exactly as recorded: `mps_send` still refuses an explicitly
  // self-authored row (2.3.0), so that check needs the raw edge, not the
  // sanitised one.
  const recorded = new Map()
  for (const id of ids) {
    const value = authorOf(id)
    recorded.set(id, isText(value) ? value.trim() : '')
  }

  // The edge the tree actually uses: a self-reference or an author no row knows
  // is "no parent" — never an invented superior.
  const parent = new Map()
  for (const id of ids) {
    const up = recorded.get(id)
    parent.set(id, up !== '' && up !== id && isKnown(up) === true ? up : '')
  }

  // Ancestor depth and root, with the roster's cycles cut where the walk closes
  // on itself. A cycle is unresolved corruption: the node the walk came back to
  // becomes the root of its own tree, the closing edge is dropped, and the
  // logger hears about it exactly once. The normal path logs nothing.
  const depth = new Map()
  const root = new Map()
  const settled = new Set()
  let warned = false
  for (const start of ids) {
    if (settled.has(start)) continue
    const chain = []
    const onChain = new Map()
    let current = start
    while (current !== '' && settled.has(current) === false) {
      const at = onChain.get(current)
      if (at !== undefined) {
        const last = chain[chain.length - 1]
        parent.set(last, '')
        if (warned === false) {
          warned = true
          warn(`meru-preset: the roster has a createdBy cycle (${chain.slice(at).join(' -> ')} -> ${current}); `
            + 'the closing edge was dropped and the walk was cut there. Fix the roster, not the listing.')
        }
        break
      }
      onChain.set(current, chain.length)
      chain.push(current)
      if (chain.length > MAX_TREE_DEPTH) {
        parent.set(chain[chain.length - 1], '')
        break
      }
      current = parent.get(current) ?? ''
    }
    let base = 0
    let top = chain[chain.length - 1]
    if (current !== '' && settled.has(current)) {
      base = (depth.get(current) ?? 0) + 1
      top = root.get(current) ?? current
    }
    for (let index = chain.length - 1; index >= 0; index -= 1) {
      const id = chain[index]
      depth.set(id, base + (chain.length - 1 - index))
      root.set(id, top)
      settled.add(id)
    }
  }

  // Children (the same edges, seen from above) and the height of each subtree:
  // 0 for a leaf, one more than its tallest child otherwise.
  const children = new Map()
  for (const id of ids) {
    const up = parent.get(id) ?? ''
    if (up === '') continue
    const bucket = children.get(up)
    if (bucket === undefined) children.set(up, [id])
    else bucket.push(id)
  }
  const height = new Map()
  const measure = (id) => {
    const cached = height.get(id)
    if (cached !== undefined) return cached
    let best = 0
    for (const kid of children.get(id) ?? []) best = Math.max(best, measure(kid) + 1)
    height.set(id, best)
    return best
  }
  // The edges are acyclic by now, so a walk can never revisit a node.
  for (const id of ids) measure(id)

  const ancestorDepthOf = (id) => depth.get(id) ?? 0
  const rootOf = (id) => root.get(id) ?? id
  // Four bands (3.2.3): the main brain reads 0 by identity, and **its own subtree
  // continues from 0** — its direct reports read 1, grandchildren 2, and so on.
  // Before this, the main brain's children fell through to `rootLevel + depth`
  // (3 + 1 = 4, the grey band): the boss scored 0 while the people reporting to
  // the boss scored lower than an unrelated tree's root. A tree whose root
  // matches the leader pattern reads 1 for that root and `1 + depth` below it;
  // everything else reads `rootLevel + depth`. Both pattern tests are made on the
  // tree root only: a deep Session whose name happens to contain "lead" is not
  // promoted, or one tree could hold two 1s.
  const levelOf = (id) => {
    if (mainBrainId !== '') {
      if (id === mainBrainId) return 0
      if (rootOf(id) === mainBrainId) return ancestorDepthOf(id)
    }
    const root = rootOf(id)
    const base = isLeadRoot(root) ? 1 : rootLevel
    return base + ancestorDepthOf(id)
  }
  const leaderOf = (id) => parent.get(id) ?? ''

  const subtreeOf = (id) => {
    const out = []
    const seen = new Set()
    const queue = [id]
    while (queue.length > 0) {
      const current = queue.shift()
      if (seen.has(current)) continue
      seen.add(current)
      out.push(current)
      for (const kid of children.get(current) ?? []) queue.push(kid)
    }
    return out
  }

  // Every tree root, whatever its level band. A root sits at the bottom of the
  // level order, so `{ level < mine }` is empty for it and the union above is
  // never enough: without this set two roots could not see each other at all,
  // and the tree top would be the blindest place in the roster.
  const rootIds = ids.filter((id) => depth.get(id) === 0)

  /**
   * Who one Session may see under the `hierarchy` rule.
   *
   * **This is no longer the main path (2.9.0).** Since `listVisibility` defaults
   * to `all`, `core.listSessions()` does not call this at all — every caller sees
   * every row. It is reached only when someone configures
   * `listVisibility: 'hierarchy'`, and it is kept because that option needs it.
   * Nothing else in the plugin should call it: a second caller would silently
   * re-introduce the narrowing the default just removed.
   */
  const visibilityFor = (id) => {
    const mine = levelOf(id)
    // A caller with no row of its own has no place in the order, so it sees
    // nothing: fail-closed. This matters more since 3.1.0 — an unknown id sits at
    // `rootLevel` while the main brain reads 0, so the "everyone above me" walk
    // would otherwise hand an outsider the main brain's row.
    if (!listed.has(id)) {
      return { level: mine, ancestorDepth: 0, height: 0, rootId: id, treeId: id, visibleIds: [] }
    }
    const visibleIds = subtreeOf(id)
    const visible = new Set(visibleIds)
    // Everyone above this Session in the tree.
    for (const other of ids) {
      if (visible.has(other)) continue
      if (levelOf(other) < mine) visible.add(other)
    }
    // ...and every root, including the roots of other trees. Only for a Session
    // the roster knows: a caller with no row of its own has no place in the
    // order, and handing it the roots would be a leak dressed up as a default.
    if (listed.has(id)) for (const other of rootIds) visible.add(other)
    return {
      level: mine,
      ancestorDepth: ancestorDepthOf(id),
      height: height.get(id) ?? 0,
      rootId: rootOf(id),
      treeId: rootOf(id),
      visibleIds: [...visible],
    }
  }

  return {
    rootLevel,
    ids: [...ids],
    recordedAuthorOf: (id) => recorded.get(id) ?? '',
    leaderOf,
    ancestorDepthOf,
    levelOf,
    rootOf,
    heightOf: (id) => height.get(id) ?? 0,
    childrenOf: (id) => [...(children.get(id) ?? [])],
    subtreeOf,
    isKnown: (id) => listed.has(id),
    visibilityFor,
  }
}
