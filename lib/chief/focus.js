/**
 * `/dsh-zhou/focus` — the one route behind "bring the Session that just spoke
 * to the front".
 *
 * `mps_speak` writes `<DSH_HOME>/dsh-meru/focus.json`; this route only reads it
 * back. The file is a message, not a store: whatever it says now is what the
 * browser acts on, and the browser decides freshness (60 s) and ordering by `at`
 * itself — the Host has no memory of what it already handed over.
 *
 * Every unreadable state is the same answer: `focus: null`. A missing directory,
 * a file mid-write, a JSON parse error, a `sessionId` that is not a string, an
 * `at` that is not a finite number — all of them mean "nothing to follow", and
 * none of them is worth a 500 in a page that polls every 1.5 seconds.
 *
 * @module dsh-zhou/focus
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const FOCUS_PATH = '/dsh-zhou/focus';

/** Where the request file lives, for the reader and for the tests. */
export function focusPath(home) {
  return join(home, 'dsh-meru', 'focus.json');
}

/**
 * The current focus request, or `null` when there is nothing usable.
 *
 * @param {string} home - the Harness home (`DSH_HOME`).
 * @returns {{sessionId: string, at: number}|null}
 */
export function readFocus(home) {
  try {
    if (typeof home !== 'string' || home === '') return null;
    const parsed = JSON.parse(readFileSync(focusPath(home), 'utf8'));
    if (parsed === null || typeof parsed !== 'object') return null;
    const { sessionId, at } = parsed;
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    if (typeof at !== 'number' || !Number.isFinite(at)) return null;
    return { sessionId, at };
  } catch {
    // Missing file, unreadable directory, half-written JSON: all "nothing yet".
    return null;
  }
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

/**
 * The route handler itself, kept separate from `install` so a test can call it
 * with a fake request/response instead of booting the whole Host.
 *
 * @param {() => string} homeOf - reads `DSH_HOME` at call time.
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function focusHandler(homeOf) {
  return async (req, res) => {
    // The Host's web server answers GET/HEAD only; anything else is a client bug,
    // not a reason to read the file.
    const method = req?.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { ok: false, code: 'E_FOCUS_METHOD', message: 'only GET is answered' });
      return;
    }
    sendJson(res, 200, { ok: true, focus: readFocus(homeOf()) });
  };
}

/**
 * Register the route on the Host web server. The caller owns `ctx.effect`, so a
 * reload drops the route with the plugin.
 *
 * @param {object} ctx - plugin context that provides `webServer`.
 * @param {() => string} homeOf - reads `DSH_HOME` at call time.
 * @returns {void}
 */
export function installFocusRoute(ctx, homeOf) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: FOCUS_PATH,
    handler: focusHandler(homeOf),
  }));
}
