/**
 * Point `DSH_HOME` at a throwaway directory for the whole test process.
 *
 * Every test in this package is supposed to run against a temp home, but "supposed
 * to" was not enough: on 2026-11-29 the production `~/.dsh/session-core/state.json`
 * was found holding `elevated: ["session-core-side", {...}]` — a stub Session id
 * from `test/permission.test.mjs` — because that process inherited the real
 * `DSH_HOME` and one code path still had `persist` on. A test that forgets
 * `persist: false` must not be able to reach the user's real state.
 *
 * Usage — module scope, before the first core is created:
 *
 *   import { isolateDshHome } from './_helpers/temp-home.mjs';
 *   isolateDshHome();
 *
 * `core.js` reads `process.env.DSH_HOME` inside `createChiefCore()`, not at import
 * time, so calling this after the imports is early enough.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let isolated;

export function isolateDshHome(prefix = 'meru-test-home-') {
  if (isolated !== undefined) return isolated;

  const previous = process.env.DSH_HOME;
  isolated = mkdtempSync(join(tmpdir(), prefix));
  process.env.DSH_HOME = isolated;

  const restore = () => {
    // Leaving the temp dir behind is harmless; restoring the variable matters when
    // the same process later runs something that expects the inherited home.
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  };

  process.once('exit', () => {
    restore();
    try {
      rmSync(isolated, { recursive: true, force: true });
    } catch {
      // A locked file on Windows is not a test failure.
    }
  });

  return isolated;
}
