/**
 * Files that must never be archived, copied into a snapshot or zipped.
 *
 * `speech.json` carries the TTS API key, so it is the one file in this package's
 * data directory that a backup script must skip. The list is kept in code
 * rather than prose because a list in a README is a list nobody executes.
 *
 * Paths are written **relative to `DSH_HOME`**, with forward slashes, exactly as
 * `speechConfigPath()` builds them (`<DSH_HOME>/dsh-zhou/speech.json`). A backup
 * script must join `DSH_HOME` with each entry and compare that absolute path —
 * matching on the tail alone would also exclude an unrelated `dsh-zhou/speech.json`
 * that happens to live somewhere else.
 *
 * @module dsh-zhou/lib/chief/backup-exclusions
 */

import { join } from 'node:path';
import { SPEECH_CONFIG_RELATIVE } from './speech.js';
import { MCP_CONFIG_RELATIVE } from '../mcp-bridge/config.js';

/** Absolute files (relative to `DSH_HOME`) a backup must skip, and why. */
// The path is imported, not retyped: two copies of one path is exactly the drift
// this list exists to prevent (they agreed the day it was written).
export const BACKUP_EXCLUSIONS = Object.freeze([
  Object.freeze({ path: SPEECH_CONFIG_RELATIVE, why: 'holds the TTS apiKey' }),
  Object.freeze({ path: MCP_CONFIG_RELATIVE, why: 'holds the MCP bridge localToken and remoteToken' }),
]);

/** Just the paths, for callers that only need membership tests. */
export const BACKUP_EXCLUSION_PATHS = Object.freeze(BACKUP_EXCLUSIONS.map((entry) => entry.path));

/**
 * Is this absolute path one a backup must skip?
 * @param {string} home
 * @param {string} candidate - absolute path about to be copied.
 * @returns {{excluded: boolean, why?: string}}
 */
export function isBackupExcluded(home, candidate) {
  const absolute = String(candidate);
  for (const entry of BACKUP_EXCLUSIONS) {
    const target = join(home, ...entry.path.split('/'));
    if (absolute === target) return { excluded: true, why: entry.why };
  }
  return { excluded: false };
}
