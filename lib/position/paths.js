/**
 * Where this subsystem keeps its data.
 *
 * The subsystem used to ship as its own package, `dsh-position`, and wrote to
 * `<DSH_HOME>/dsh-position/`. Since 3.32.0 it lives inside `dsh-zhou` and writes
 * to `<DSH_HOME>/dsh-zhou/position/`. {@link migrateLegacyPositionDir} carries
 * an old directory over once — nobody is expected to have one (the old package
 * was never installed here), so the migration is deliberately small and quiet.
 *
 * @module dsh-zhou/position/paths
 */

import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** DSH home: `$DSH_HOME` when set to a non-empty string, otherwise `~/.dsh`. */
export function dshHome(env = process.env) {
  const value = env.DSH_HOME
  return typeof value === 'string' && value.length > 0 ? value : join(homedir(), '.dsh')
}

/** Directory holding this subsystem's global data (positions, bindings, usage tables). */
export function positionDir(env = process.env) {
  return join(dshHome(env), 'dsh-zhou', 'position')
}

/** The directory the standalone `dsh-position` package used to write to. */
export function legacyPositionDir(env = process.env) {
  return join(dshHome(env), 'dsh-position')
}

export function positionsFile(env = process.env) {
  return join(positionDir(env), 'positions.json')
}

export function bindingsFile(env = process.env) {
  return join(positionDir(env), 'bindings.json')
}

export function usageDir(env = process.env) {
  return join(positionDir(env), 'usage')
}

/**
 * Move a pre-merge `dsh-position` directory into place, once.
 *
 * Rules, in order:
 * - no legacy directory → nothing at all happens;
 * - a file that already exists in the new directory is copied into
 *   `position.bak-<timestamp>/` before being overwritten, so a merge never
 *   silently loses the newer side;
 * - every other file is copied, then the legacy directory is renamed to
 *   `dsh-position.migrated` so a second start does nothing.
 *
 * Errors are swallowed by the caller's `warn`; a read-only home must not stop
 * the subsystem from mounting.
 *
 * @param {{ env?: object, warn?: (message: string) => void, now?: () => number }} [options]
 * @returns {{ moved: string[], backedUp: string[], renamed: boolean }}
 */
export function migrateLegacyPositionDir({ env = process.env, warn = () => {}, now = () => Date.now() } = {}) {
  const result = { moved: [], backedUp: [], renamed: false }
  const legacy = legacyPositionDir(env)
  let entries
  try {
    if (!existsSync(legacy) || !statSync(legacy).isDirectory()) return result
    entries = readdirSync(legacy, { withFileTypes: true })
  } catch (error) {
    warn(`position: cannot read ${legacy}: ${error?.message ?? error}`)
    return result
  }
  const target = positionDir(env)
  const backup = join(target, `position.bak-${now()}`)
  try {
    mkdirSync(target, { recursive: true })
    for (const entry of entries) {
      const from = join(legacy, entry.name)
      const to = join(target, entry.name)
      if (existsSync(to)) {
        mkdirSync(backup, { recursive: true })
        cpSync(to, join(backup, entry.name), { recursive: true })
        result.backedUp.push(entry.name)
        // cpSync does not overwrite a directory onto a directory it already
        // found; remove the target first so the legacy side wins.
        rmSync(to, { recursive: true, force: true })
      }
      cpSync(from, to, { recursive: true })
      result.moved.push(entry.name)
    }
    renameSync(legacy, `${legacy}.migrated`)
    result.renamed = true
  } catch (error) {
    warn(`position: could not migrate ${legacy}: ${error?.message ?? error}`)
  }
  return result
}
