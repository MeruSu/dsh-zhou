import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { createChiefCore } from '../lib/chief/core.js';
import { isolateDshHome } from './_helpers/temp-home.mjs';

// Never let a test write the real DSH_HOME (2026-11-29 residue in state.json).
isolateDshHome('meru-guard-');

/**
 * Why this file exists.
 *
 * The production `~/.dsh/session-core/state.json` was found holding
 * `elevated: ["session-core-side", {"to":"workspace-write","at":1700000000000}]` —
 * a stub Session id and a stub clock, both from `test/permission.test.mjs`. The
 * test process had inherited the real `DSH_HOME`, so any code path that forgot
 * `persist: false` wrote into the user's live state.
 *
 * The helper is the fix; these assertions keep it honest, and prove end-to-end that
 * a `persist: true` core now lands its writes inside the throwaway home.
 */

const realHome = join(homedir(), '.dsh');
const realRoster = join(realHome, 'storages', 'agent-roster.json');

function makeCtx() {
  return {
    sessionController: {
      async list() { return { items: [] }; },
      async resolveAgent(id) { return { session: { id } }; },
    },
    get(name) {
      if (name === 'sessions') return { get: () => undefined, list: () => [] };
      return undefined;
    },
    on() {},
    logger: { warn() {}, info() {} },
  };
}

function fingerprint(file) {
  if (!existsSync(file)) return 'absent';
  const stat = statSync(file);
  return `${stat.size}:${stat.mtimeMs}`;
}

test('DSH_HOME points at a throwaway directory, never the real home', () => {
  const isolated = process.env.DSH_HOME;
  assert.ok(typeof isolated === 'string' && isolated !== '', 'DSH_HOME is set');
  assert.ok(isolated.startsWith(tmpdir()), `DSH_HOME is under the temp dir (got ${isolated})`);
  assert.notEqual(join(isolated).toLowerCase(), realHome.toLowerCase());
});

test('a persist:true core writes inside the throwaway home, not the real one', async () => {
  const before = fingerprint(realRoster);

  const core = createChiefCore({
    ctx: makeCtx(),
    config: {},
    logger: makeCtx().logger,
    persist: true,
  });
  await core.rosterTouch({ sessionId: 'session-guard-1', name: 'guard' });
  await core.persistNow();

  const isolatedRoster = join(process.env.DSH_HOME, 'storages', 'agent-roster.json');
  assert.ok(existsSync(isolatedRoster), `the roster landed in the temp home (${isolatedRoster})`);
  assert.equal(fingerprint(realRoster), before,
    'the production agent-roster.json was not touched by this write');
});

test('the guard is wired into every test file that builds a core', async () => {
  const { readFileSync, readdirSync, statSync: stat } = await import('node:fs');
  const { dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');

  const here = dirname(fileURLToPath(import.meta.url));

  function walk(dir, out = []) {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (stat(full).isDirectory()) {
        if (name === '_helpers') continue;
        walk(full, out);
      } else if (name.endsWith('.test.mjs') || name.startsWith('integration-')) {
        out.push(full);
      }
    }
    return out;
  }

  const missing = [];
  for (const file of walk(here)) {
    const text = readFileSync(file, 'utf8');
    if (!text.includes('createChiefCore(')) continue;
    if (!text.includes('_helpers/temp-home.mjs')) missing.push(file.slice(here.length + 1));
  }

  assert.deepEqual(missing, [], 'every core-building test isolates DSH_HOME');
});
