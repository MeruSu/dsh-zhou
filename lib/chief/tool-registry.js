/**
 * tool-registry — one reader for the Host's tool registry, across kernel versions.
 *
 * The kernel moved underneath us. Up to 0.2.3-alpha.2 `ToolsService` answered
 * `definitions(scope, toolSet)` and `schemas()`; both are gone in 0.3.0-rc.2
 * (cordis 4.2.0), and the official answer is "no replacement — use
 * `ctx.tools.getAll(scope?)`". Code that kept calling the deleted methods did not
 * throw: it silently degraded to "no tools", which is how `mps_info` reported
 * `toolsCount: 0` and every `has` false while the service was perfectly
 * reachable.
 *
 * So there is exactly one place that knows the difference, and everybody else
 * asks it:
 *
 *   1. `typeof tools.getAll === 'function'`  → the new kernel. `getAll(scope?)`
 *      returns a list of definitions carrying `name` / `description` /
 *      `parameters`.
 *   2. otherwise `typeof tools.definitions === 'function'` → an older kernel.
 *   3. neither → `unavailable`, and the caller says so readably instead of
 *      pretending the registry is empty.
 *
 * A definition name is read from `name` or, if a kernel only ever set that,
 * `toolName`.
 *
 * @module dsh-zhou/chief/tool-registry
 */

/** The `getAll(scope?)` reader answered. */
export const REGISTRY_GET_ALL = 'getAll';

/** The legacy `definitions(scope, toolSet)` reader answered. */
export const REGISTRY_DEFINITIONS = 'definitions';

/** No reader is available: the registry cannot be read at all. */
export const REGISTRY_UNAVAILABLE = 'unavailable';

/** Property names a kernel may use for a definition's own name. */
const NAME_KEYS = ['name', 'toolName'];

/**
 * A definition's name, whichever field this kernel filled in.
 *
 * @param {unknown} entry - one registry entry.
 * @returns {string | undefined} the name, or undefined when it carries none.
 */
export function toolNameOf(entry) {
  for (const key of NAME_KEYS) {
    const value = entry?.[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return undefined;
}

/**
 * Coerce a reader's answer into a list.
 *
 * Arrays pass through; anything iterable is materialised; anything else is not a
 * list and reports null, so a reader that answered garbage is treated as "could
 * not read" instead of "nothing registered".
 *
 * @param {unknown} value - whatever the service returned.
 * @returns {unknown[] | null} the list, or null when it was not list-shaped.
 */
function listOf(value) {
  if (Array.isArray(value)) return value;
  if (value !== null && typeof value === 'object' && typeof value[Symbol.iterator] === 'function') {
    try {
      return Array.from(value);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Normalise one entry without taking anything away from it.
 *
 * An entry that already carries `name` is handed back untouched, so every field
 * downstream code reads (`plugin`, `description`, `parameters`, …) survives
 * exactly as the kernel wrote it. Only an entry naming itself `toolName` gets a
 * copy with `name` added.
 *
 * @param {unknown} entry - one registry entry.
 * @returns {object | undefined} the entry, or undefined when it has no name.
 */
export function normalizeToolEntry(entry) {
  if (entry === null || typeof entry !== 'object') return undefined;
  const name = toolNameOf(entry);
  if (name === undefined) return undefined;
  return entry.name === name ? entry : { ...entry, name };
}

/**
 * Turn a reader's raw answer into entries, or null when it was not a list.
 *
 * @param {unknown} raw - reader answer.
 * @returns {object[] | null} named entries, or null.
 */
function entriesOf(raw) {
  const list = listOf(raw);
  if (list === null) return null;
  const entries = [];
  for (const item of list) {
    const normalized = normalizeToolEntry(item);
    if (normalized !== undefined) entries.push(normalized);
  }
  return entries;
}

/**
 * Ask `getAll(scope)`, falling back to the unscoped answer if a scoped call
 * throws (a kernel that takes no scope, or a scope it does not recognise).
 *
 * @param {object} tools - the `tools` service.
 * @param {unknown} scope - scope to ask about; undefined asks for the root.
 * @returns {unknown} the raw answer.
 */
function callGetAll(tools, scope) {
  if (scope === undefined) return tools.getAll();
  try {
    return tools.getAll(scope);
  } catch {
    return tools.getAll();
  }
}

/**
 * Read the registry with the newest available reader.
 *
 * @param {unknown} tools - the `tools` service, if reachable.
 * @param {object} [options] - lookup inputs.
 * @param {unknown} [options.scope] - the scope to ask about; undefined is the root.
 * @param {unknown} [options.agent] - scope used when `scope` is not given (the
 *   per-Agent reading the old `definitions(agent)` call had).
 * @param {unknown} [options.toolSet] - step admission; only the legacy reader can
 *   see it.
 * @returns {{ entries: object[], source: 'getAll' | 'definitions' | 'unavailable' }}
 */
export function readToolRegistry(tools, options = {}) {
  const unavailable = { entries: [], source: REGISTRY_UNAVAILABLE };
  if (tools === undefined || tools === null) return unavailable;
  try {
    if (typeof tools.getAll === 'function') {
      const scope = options.scope !== undefined ? options.scope : options.agent;
      const entries = entriesOf(callGetAll(tools, scope));
      return entries === null ? unavailable : { entries, source: REGISTRY_GET_ALL };
    }
    if (typeof tools.definitions === 'function') {
      const raw = options.toolSet === undefined
        ? tools.definitions(options.agent)
        : tools.definitions(options.agent, options.toolSet);
      const entries = entriesOf(raw);
      return entries === null ? unavailable : { entries, source: REGISTRY_DEFINITIONS };
    }
    return unavailable;
  } catch {
    return unavailable;
  }
}

/**
 * Entries of the tools visible in one scope — the list, nothing else.
 *
 * @param {unknown} tools - the `tools` service, if reachable.
 * @param {object} [options] - as {@link readToolRegistry}.
 * @returns {object[]} named entries; empty when the registry cannot be read.
 */
export function toolDefinitions(tools, options = {}) {
  return readToolRegistry(tools, options).entries;
}

/**
 * Names of the tools visible in one scope.
 *
 * @param {unknown} tools - the `tools` service, if reachable.
 * @param {object} [options] - as {@link readToolRegistry}.
 * @returns {string[]} names; empty when the registry cannot be read.
 */
export function toolNames(tools, options = {}) {
  const entries = toolDefinitions(tools, options);
  const names = [];
  for (const entry of entries) {
    if (typeof entry?.name === 'string') names.push(entry.name);
  }
  return names;
}
