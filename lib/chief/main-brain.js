/**
 * main-brain — where "who is the main brain" lives.
 *
 * The id used to be a literal inside `config.js`. It is data, not code: the
 * default target of a leaderless `mps_send`, and the Session every reporting
 * tree is measured from, changes when the user moves their main brain. So the
 * resolved value is persisted in `<DSH_HOME>/session-core/mainbrain.json` next
 * to `state.json` and `agent-roster.json`, and read back on every start.
 *
 * Resolution order (highest first):
 *   1. `mainbrain.json` → `mainBrainId`            (the user's own choice)
 *   2. `mainBrainId` given in the plugin config    (a bootstrap value)
 *   3. the built-in default from `config.js`        (a bootstrap value)
 *
 * **A file that exists is never overwritten** (3.3.3). The config value and the
 * default only ever *seed* a missing file; they cannot overrule a file the user
 * has written. The previous rule ("heal the file whenever it disagrees with the
 * resolved value") silently put the built-in default back over a hand-edited
 * pointer — and it did so hardest when the file was merely *unreadable*, which
 * turned "cannot read it" into "it now says the default".
 *
 * An unreadable file is left byte-for-byte alone: one copy is kept as
 * `mainbrain.json.broken-<timestamp>` (copied, never moved — the original stays
 * where the user expects it), one warning is logged, and this run uses the
 * bootstrap value from memory without touching the disk.
 *
 * Upgrades are destructive by design: there is no compatibility branch here.
 * Only `mainBrainId` is read from the file; any other key is ignored silently.
 */
import { copyFileSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/** Absolute path of the main-brain pointer file. */
export function mainBrainPath(home) {
  return join(home, 'session-core', 'mainbrain.json')
}

/** Suffix used for the evidence copy of a file that could not be read. */
const BROKEN_SUFFIX = '.broken-'

/**
 * Read the pointer file and say *why* it had no usable id.
 *
 * `unreadable` deliberately covers four cases — bad JSON, `mainBrainId` missing,
 * `mainBrainId` empty, and IO/permission errors — because the rule downstream is
 * a single one: **the file is there but unusable, so nothing may be written**.
 * Splitting them would invite a per-case write rule, which is the bug this file
 * exists to avoid.
 *
 * @param {string} file - absolute path.
 * @returns {{status:'ok',id:string}|{status:'absent'}|{status:'unreadable',error:string}}
 */
export function readMainBrainState(file) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return { status: 'absent' }
    return { status: 'unreadable', error: String((error && error.message) || error) }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { status: 'unreadable', error: `invalid JSON: ${String((error && error.message) || error)}` }
  }
  const value = parsed?.mainBrainId
  if (typeof value !== 'string' || value.trim() === '') {
    return { status: 'unreadable', error: 'no usable mainBrainId' }
  }
  return { status: 'ok', id: value.trim() }
}

/**
 * Read the pointer file. Kept for callers that only want the value.
 * @param {string} file - absolute path.
 * @returns {string|undefined} the recorded sessionId, or undefined when absent, empty or unreadable.
 */
export function readMainBrain(file) {
  const state = readMainBrainState(file)
  return state.status === 'ok' ? state.id : undefined
}

/**
 * Write the pointer file atomically (`tmp` + rename, same style as `state.json`).
 * The temporary name carries the pid so two Hosts sharing one DSH_HOME never
 * collide on `${file}.tmp` (the 2026-11-29 `ENOENT: rename ... .1.tmp` incident).
 * @param {string} file - absolute path.
 * @param {string} mainBrainId - the Session that is the main brain.
 * @param {{now?: Date}} [options] - clock injection for tests.
 * @returns {boolean} true when the file was written.
 */
export function writeMainBrain(file, mainBrainId, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date()
  try {
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.${now.getTime()}.tmp`
    const payload = { mainBrainId, updatedAt: now.toISOString() }
    writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    renameSync(temp, file)
    return true
  } catch {
    return false
  }
}

/**
 * Keep one copy of an unreadable pointer file as evidence, and never more.
 *
 * The original is **copied**, not renamed: renaming would make the next start
 * see "absent" and seed a bootstrap value, which is the same silent clobber by a
 * slower route. One copy per file is enough to look at; repeat copies on every
 * start would just fill the directory.
 *
 * @param {string} file - absolute path of the unreadable file.
 * @param {{now?: Date}} [options] - clock injection for tests.
 * @returns {string|undefined} the copy's path, or undefined when nothing was copied.
 */
export function quarantineMainBrain(file, options = {}) {
  try {
    const dir = dirname(file)
    const prefix = `${basename(file)}${BROKEN_SUFFIX}`
    const already = readdirSync(dir).some((name) => name.startsWith(prefix))
    if (already) return undefined
    const now = options.now instanceof Date ? options.now : new Date()
    const stamp = now.toISOString().replace(/[:.]/gu, '-')
    const copy = `${file}${BROKEN_SUFFIX}${stamp}`
    copyFileSync(file, copy)
    return copy
  } catch {
    return undefined
  }
}

/**
 * Resolve the main-brain id without ever overwriting a file the user wrote.
 *
 * @param {object} input - resolution input.
 * @param {string} [input.home] - DSH home; without it nothing is read or written.
 * @param {string} [input.explicitConfig] - `mainBrainId` from the plugin config: a bootstrap value.
 * @param {string} input.fallback - the built-in default: also only a bootstrap value.
 * @param {(message: string) => void} [input.warn] - sink for warnings.
 * @param {Date} [input.now] - clock injection for tests.
 * @returns {{mainBrainId: string, source: 'config'|'file'|'default', written: boolean, health: 'ok'|'absent'|'unreadable', brokenCopy?: string}}
 */
export function resolveMainBrain(input) {
  const home = typeof input?.home === 'string' && input.home !== '' ? input.home : undefined
  const fallback = typeof input?.fallback === 'string' ? input.fallback : ''
  const explicit = typeof input?.explicitConfig === 'string' && input.explicitConfig.trim() !== ''
    ? input.explicitConfig.trim()
    : undefined
  const file = home === undefined ? undefined : mainBrainPath(home)
  const warn = typeof input?.warn === 'function' ? input.warn : () => {}
  const bootstrap = explicit !== undefined ? explicit : fallback

  const state = file === undefined ? { status: 'absent' } : readMainBrainState(file)
  const health = state.status

  // 1. The file exists and is readable: it wins, and it is not touched.
  if (state.status === 'ok') {
    if (explicit !== undefined && explicit !== state.id) {
      warn(`session-core: mainbrain.json says ${state.id}, overriding the configured ${explicit} — the file is left as it is`)
    }
    return { mainBrainId: state.id, source: 'file', written: false, health }
  }

  // 2. The file exists but cannot be read: keep the evidence, touch nothing.
  if (state.status === 'unreadable') {
    const brokenCopy = file === undefined ? undefined : quarantineMainBrain(file, { now: input?.now })
    warn(`session-core: cannot read ${file} (${state.error}); this run uses ${bootstrap} from memory, the file is untouched${brokenCopy ? `, a copy is kept at ${brokenCopy}` : ''}`)
    return {
      mainBrainId: bootstrap,
      source: explicit !== undefined ? 'config' : 'default',
      written: false,
      health,
      ...(brokenCopy === undefined ? {} : { brokenCopy }),
    }
  }

  // 3. No file: seed it once, so nobody has to create it by hand.
  let written = false
  if (file !== undefined && bootstrap !== '') {
    written = writeMainBrain(file, bootstrap, { now: input?.now })
    if (!written) warn(`session-core: could not persist the main brain id to ${file}`)
  }
  return {
    mainBrainId: bootstrap,
    source: explicit !== undefined ? 'config' : 'default',
    written,
    health,
  }
}
