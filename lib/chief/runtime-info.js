/**
 * runtime-info — "which process am I talking to, and what does it hold?"
 *
 * A Host process loads plugin code once, at startup. Replacing a package on
 * disk therefore does not change the tools an already-running process
 * registered, and nothing in a tool reply said which process answered. That
 * turned every "I cannot see tool X" into guesswork, so this module reports the
 * facts that tell the two cases apart:
 *
 *   - `hostPid` / `hostStartedAt`: the process that actually answered.
 *   - `pluginVersion`: the version of this package **as loaded**, read from the
 *     package.json next to this file (never from the disk copy under the
 *     profile, which may already be newer than the running process).
 *   - `toolsCount` / `has`: the tool set this very step was admitted with.
 *
 * Everything here is read-only and cached once per process; a field that cannot
 * be read is `null` with a `note`, never invented.
 *
 * @module dsh-zhou/chief/runtime-info
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { REGISTRY_DEFINITIONS, REGISTRY_UNAVAILABLE, readToolRegistry } from './tool-registry.js';

/** Tools worth reporting one-by-one: the ones people ask "can you even see it?" about. */
export const WATCHED_TOOLS = Object.freeze([
  'mps_list',
  'mps_info',
  'mps_send',
  'mps_read',
  'mps_new',
  'mps_handover',
  'mps_find',
  'mps_task',
  'mps_expand',
  'mps_set_info',
  'mps_set_preset',
  'mps_remove',
  'mps_now',
  'mps_memo',
]);

/** Filesystem package.json offset from this module (lib/chief/runtime-info.js). */
const PACKAGE_JSON = new URL('../../package.json', import.meta.url);

let cachedPluginVersion;
let cachedDshVersion;

/**
 * Format a Date as ISO 8601 in the machine's own offset (+08:00 style).
 *
 * `toISOString()` always answers in Z, which hides the local wall clock the
 * user actually reasons about; this keeps both: the same instant, written the
 * way the user's clock reads it.
 *
 * @param {Date} date - instant to format.
 * @returns {string} ISO 8601 with the local numeric offset.
 */
export function isoLocal(date) {
  const pad = (value, width = 2) => String(Math.abs(value)).padStart(width, '0');
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const offset = `${sign}${pad(Math.trunc(offsetMinutes / 60))}:${pad(offsetMinutes % 60)}`;
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  return `${stamp}${offset}`;
}

/**
 * When the Host process started.
 *
 * `process.uptime()` is the duration this very process has been alive, so the
 * subtraction is exact to the second without asking the OS for a start time it
 * may not expose on Windows.
 *
 * @param {number} [nowMs] - clock injection for tests.
 * @param {number} [uptimeSeconds] - uptime injection for tests.
 * @returns {{ startedAt: string, uptimeSeconds: number }}
 */
export function hostStart(nowMs = Date.now(), uptimeSeconds = process.uptime()) {
  const uptime = Number.isFinite(uptimeSeconds) ? Math.max(0, uptimeSeconds) : 0;
  return { startedAt: isoLocal(new Date(nowMs - uptime * 1000)), uptimeSeconds: Math.round(uptime) };
}

/**
 * The version of this package as loaded.
 *
 * Read from the package.json beside the running module: that copy is the one
 * whose code is executing, which is exactly the question ("is the running
 * process on the version I just installed?").
 *
 * @returns {string | null} version, or null when the file is unreadable.
 */
export function pluginVersion() {
  if (cachedPluginVersion !== undefined) return cachedPluginVersion;
  try {
    const parsed = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8'));
    cachedPluginVersion = typeof parsed?.version === 'string' && parsed.version !== '' ? parsed.version : null;
  } catch {
    cachedPluginVersion = null;
  }
  return cachedPluginVersion;
}

/**
 * The DSH kernel version backing this Host.
 *
 * Three cheap sources, in order: the `DSH_VERSION` environment variable, the
 * `dsh`/`@deepseek-ai/dsh` package.json found by walking up from the entry
 * script, and finally `null`. The Host is started from the DSH install, so the
 * entry script's directory chain reaches that package; a profile plugin cannot
 * resolve `@deepseek-ai/dsh` itself, which is why this is a path walk.
 *
 * @param {string[]} [argv] - process argv injection for tests.
 * @returns {string | null} version, or null when nothing matched.
 */
export function dshVersion(argv = process.argv) {
  if (cachedDshVersion !== undefined) return cachedDshVersion;
  const fromEnv = process.env.DSH_VERSION;
  if (typeof fromEnv === 'string' && fromEnv !== '') {
    cachedDshVersion = fromEnv;
    return cachedDshVersion;
  }
  let dir = '';
  try {
    dir = dirname(String(argv?.[1] ?? ''));
  } catch {
    dir = '';
  }
  for (let depth = 0; dir !== '' && depth < 8; depth += 1) {
    const candidate = join(dir, 'package.json');
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8'));
      if (parsed?.name === '@deepseek-ai/dsh' || parsed?.name === 'dsh') {
        cachedDshVersion = typeof parsed.version === 'string' ? parsed.version : null;
        return cachedDshVersion;
      }
    } catch {
      /* keep walking */
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  cachedDshVersion = null;
  return cachedDshVersion;
}

/**
 * Reset the process-level caches. Tests only.
 *
 * @returns {void}
 */
export function resetRuntimeCache() {
  cachedPluginVersion = undefined;
  cachedDshVersion = undefined;
}

/**
 * Names of the tools visible to one Agent for one step.
 *
 * The read itself goes through `tool-registry.js`, the single place that knows
 * which registry reader this kernel has: `getAll(scope)` on 0.3.x, the deleted
 * `definitions(scope, toolSet)` on older ones, and `unavailable` only when
 * neither exists.
 *
 * `admission` says which of the two readings answered:
 *
 *  - `step` — the legacy `definitions(agent, toolSet)` answered, i.e. the exact
 *    set the kernel admitted for this step, `when` predicates already applied.
 *  - `registered` — the registered set for this scope. Two cases land here: a
 *    call with no step-scoped `toolSet` at all, and any call on a kernel whose
 *    only reader is `getAll(scope)`, which cannot see a step's own admission.
 *  - `unavailable` — no registry reader exists, or it answered with something
 *    that is not a list.
 *
 * @param {object} options - lookup inputs.
 * @param {unknown} options.tools - the `tools` service, if reachable.
 * @param {unknown} options.agent - the calling Agent.
 * @param {unknown} options.toolSet - step admission, when the kernel passed it.
 * @returns {{ names: string[], admission: 'step' | 'registered' | 'unavailable' }}
 */
export function visibleToolNames({ tools, agent, toolSet }) {
  const registry = readToolRegistry(tools, { agent, toolSet });
  if (registry.source === REGISTRY_UNAVAILABLE) {
    return { names: [], admission: 'unavailable' };
  }
  const names = [];
  for (const entry of registry.entries) {
    if (typeof entry?.name === 'string') names.push(entry.name);
  }
  // Only the legacy reader can honour a step: `getAll(scope)` has no toolSet.
  const step = toolSet !== undefined && registry.source === REGISTRY_DEFINITIONS;
  return { names, admission: step ? 'step' : 'registered' };
}

/**
 * Assemble the flat facts `mps_info` returns.
 *
 * @param {object} options - assembled inputs.
 * @param {object} [options.tools] - the `tools` service.
 * @param {unknown} [options.agent] - the calling Agent.
 * @param {unknown} [options.toolSet] - step admission.
 * @param {string} [options.cwd] - the Session working directory.
 * @param {string} [options.preset] - the composed preset id.
 * @param {number} [options.nowMs] - clock injection for tests.
 * @param {number} [options.uptimeSeconds] - uptime injection for tests.
 * @returns {object} the flat reply, ready for both the schema and the text.
 */
export function describeRuntime({ tools, agent, toolSet, cwd = '', preset = '', nowMs = Date.now(), uptimeSeconds = process.uptime() }) {
  const start = hostStart(nowMs, uptimeSeconds);
  const visible = visibleToolNames({ tools, agent, toolSet });
  const has = {};
  for (const name of WATCHED_TOOLS) has[name] = visible.names.includes(name);
  const notes = [];
  if (visible.admission === 'registered') {
    notes.push('step admission was not available for this call: `has` describes the registered set for this scope, not the exact step.');
  }
  if (visible.admission === 'unavailable') {
    // Two different facts, said differently: the service missing entirely, and
    // the service being right there with no registry reader this code knows
    // (0.3.0-rc.2 deleted `definitions()` / `schemas()`; only `getAll()` is left).
    notes.push(tools === undefined || tools === null
      ? 'the tools service was not reachable: `toolsCount` is 0 and every `has` is false.'
      : 'the tools service is reachable but exposes no registry reader (neither `getAll` nor `definitions`): `toolsCount` is 0 and every `has` is false.');
  }
  const version = dshVersion();
  if (version === null) notes.push('dshVersion could not be read from this process.');
  const plugin = pluginVersion();
  if (plugin === null) notes.push('pluginVersion could not be read from the loaded package.json.');
  return {
    ok: true,
    hostPid: process.pid,
    hostStartedAt: start.startedAt,
    uptimeSeconds: start.uptimeSeconds,
    dshVersion: version,
    pluginVersion: plugin,
    toolsCount: visible.names.length,
    has,
    cwd,
    preset,
    admission: visible.admission,
    note: notes.join(' '),
  };
}

/**
 * One readable line for the bottom of a `mps_list` reply.
 *
 * Shape: `runtime: pid 12345 started 2026-11-28T20:30:40+08:00 · preset chief ·
 * plugin 1.1.34 · tools 42`. Deliberately short — it rides on every listing.
 *
 * @param {object} facts - as returned by {@link describeRuntime}.
 * @returns {string} the line, without a trailing newline.
 */
export function runtimeLine(facts) {
  const preset = facts.preset === '' ? '?' : facts.preset;
  const plugin = facts.pluginVersion === null ? '?' : facts.pluginVersion;
  return `runtime: pid ${facts.hostPid} started ${facts.hostStartedAt} · preset ${preset} · plugin ${plugin} · tools ${facts.toolsCount}`;
}
