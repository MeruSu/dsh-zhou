/**
 * home — the one place that decides whether a DSH home may be turned into a path.
 *
 * A DSH home is a path, and a path that is not absolute writes wherever the
 * process happens to be standing. Two ways that has already bitten us:
 *
 *  - `process.env.DSH_HOME = undefined` does not unset a variable in Node: it
 *    stores the *string* `"undefined"`. `join("undefined", "storages")` is a
 *    relative path, so a core with a home that looked perfectly healthy wrote
 *    `./undefined/storages/agent-roster.json` beside the working copy.
 *  - an empty string is the same accident with a shorter name.
 *
 * So every function that turns a home into a path asks this first, and throws
 * instead of building a path that lands somewhere nobody asked for. Throwing
 * is the point: a refusal is visible, a stray directory named `undefined` is
 * not (3.20.11).
 */

import { isAbsolute } from 'node:path';

/**
 * Ensure `home` is an absolute path, or throw.
 *
 * @param {unknown} home - the DSH home a caller wants to build a path from.
 * @param {string} [what] - what the caller is building, named in the message.
 * @returns {string} the same home, so this can wrap an expression.
 * @throws {TypeError} when the home is missing, empty, or not absolute.
 */
export function requireHome(home, what = 'this path') {
  if (typeof home !== 'string' || home.trim() === '') {
    const seen = home === undefined ? 'undefined' : JSON.stringify(home);
    throw new TypeError(
      `${what} needs a DSH home, got ${seen}. Nothing was written.`,
    );
  }
  if (!isAbsolute(home)) {
    const hint = home === 'undefined'
      // The most common way to get here, named so the reader does not have to
      // rediscover it: assigning undefined to process.env stores the string.
      ? ' ("undefined" usually means a variable was assigned `undefined`: Node stores that as the string, it does not unset the variable)'
      : '';
    throw new TypeError(
      `${what} needs an absolute DSH home, got ${JSON.stringify(home)}${hint}.`
      + ' A relative home would write inside the process working directory. Nothing was written.',
    );
  }
  return home;
}
