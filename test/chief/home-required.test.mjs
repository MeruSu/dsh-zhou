/**
 * 3.20.11: a DSH home that is missing, empty, or not absolute must be refused
 * before it becomes a path.
 *
 * The bug this pins: `process.env.DSH_HOME = undefined` does not unset the
 * variable in Node — it stores the string "undefined" — and `join("undefined",
 * "session-core")` is a *relative* path, so a core wrote
 * `./undefined/session-core/state.json`, `./undefined/storages/agent-roster.json`
 * beside the working copy and looked healthy the whole time.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { requireHome } from '../../lib/chief/home.js';
import { statePaths } from '../../lib/chief/state-store.js';
import { rosterPath } from '../../lib/chief/roster.js';
import { pendingPath } from '../../lib/chief/temp-pending.js';
import { createChiefCore } from '../../lib/chief/core.js';
import { isolateDshHome } from '../_helpers/temp-home.mjs';

// Same rule as every other core-building test: never let a run touch the real
// home (test/dsh-home-guard.test.mjs enforces the import).
isolateDshHome('meru-guard-');

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'zhou-home-32011-'));
}

test('3.20.11: a missing, empty, or non-string home is refused, not turned into a path', () => {
  for (const home of [undefined, null, '', '   ', 42, {}]) {
    assert.throws(() => statePaths(home), /needs a DSH home/u, `statePaths(${String(home)}) must refuse`);
    assert.throws(() => rosterPath(home), /needs a DSH home/u, `rosterPath(${String(home)}) must refuse`);
    assert.throws(() => pendingPath(home), /needs a DSH home/u, `pendingPath(${String(home)}) must refuse`);
  }
});

test('3.20.11: a relative home is refused — including the literal "undefined" — and nothing is created', () => {
  const before = existsSync(join(process.cwd(), 'undefined'));
  assert.equal(before, false, 'the test must start from a clean working directory');

  assert.throws(() => statePaths('undefined'), (error) => {
    assert.match(error.message, /needs an absolute DSH home/u);
    // The message has to name the trap, or the next reader re-invents it.
    assert.match(error.message, /assigned `undefined`/u);
    assert.match(error.message, /Nothing was written/u);
    return true;
  });
  assert.throws(() => rosterPath('relative/home'), /needs an absolute DSH home/u);
  assert.throws(() => pendingPath('C:relative'), /needs an absolute DSH home/u);

  assert.equal(existsSync(join(process.cwd(), 'undefined')), false, 'no directory may appear');
});

test('3.20.11: an absolute home is passed through untouched', () => {
  const home = tempRoot();
  try {
    assert.equal(requireHome(home, 'x'), home);
    assert.equal(statePaths(home).file, join(home, 'session-core', 'state.json'));
    assert.equal(rosterPath(home), join(home, 'storages', 'agent-roster.json'));
    assert.equal(pendingPath(home), join(home, 'storages', 'temp-pending.json'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('3.20.11: a core whose DSH_HOME is the string "undefined" turns persisting off instead of writing a stray directory', async () => {
  const previous = process.env.DSH_HOME;
  const warnings = [];
  const stray = join(process.cwd(), 'undefined');
  rmSync(stray, { recursive: true, force: true });
  // Exactly the accident: assigning undefined stores the string.
  process.env.DSH_HOME = undefined;
  try {
    const ctx = {
      sessionController: { async list() { return { items: [] }; } },
      get() { return undefined; },
      on() {},
      off() {},
    };
    const core = createChiefCore({
      ctx,
      config: { persistState: true },
      logger: { warn: (line) => warnings.push(String(line)), info() {} },
    });
    core.attach(ctx);

    assert.equal(core.persist, false, 'persisting must be off for this run');
    assert.equal(warnings.filter((line) => /persisting is off/u.test(line)).length, 1, 'said once');
    assert.ok(warnings.some((line) => /absolute/u.test(line)), 'the warning must name the real problem');

    // A roster touch is what used to schedule the write; do it and wait past
    // the 500 ms debounce so a write would certainly have landed by now.
    core.roster.upsert({ sessionId: 's-home-1', title: 'home', preset: 'temp', createdBy: '' });
    core.rosterTouch({ sessionId: 's-home-1', title: 'home', invoked: true, addedBy: '' });
    await new Promise((resolve) => setTimeout(resolve, 800));

    assert.equal(existsSync(stray), false, 'no ./undefined directory may be created');
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    rmSync(stray, { recursive: true, force: true });
  }
});
