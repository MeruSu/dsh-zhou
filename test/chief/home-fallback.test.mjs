/**
 * 3.34.13: a host that does not export DSH_HOME still has a home.
 *
 * The bug this pins: DSH 0.3 stopped exporting `DSH_HOME` into plugin hosts, and
 * `lib/chief/core.js` read the variable raw. Every sibling module had always
 * fallen back to `<homedir>/.dsh` (`memo.js`, `pending.js`, `tools.js`,
 * `layout.js`), so on a 0.3 host the core alone believed there was no home:
 * `mps_find` returned nothing, `#currentPresetOf` fell back to the roster row,
 * `mps_speak` refused with `E_SPEAK_CONFIG`, and the audit log never wrote.
 *
 * The guard from 3.20.11 still has to hold: a value that is *present but bogus*
 * (the literal "undefined", a relative path) must not be rescued by the default —
 * it has to reach `requireHome` and be refused.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveDshHome } from '../../lib/chief/home.js';
import { createChiefCore } from '../../lib/chief/core.js';
import { isolateDshHome } from '../_helpers/temp-home.mjs';

// Same rule as every other core-building test: never let a run touch the real home.
isolateDshHome('meru-home-fallback-');

const defaultHome = join(homedir(), '.dsh');

function makeCtx() {
  return {
    sessionController: { async list() { return { items: [] }; }, async resolveAgent(id) { return { session: { id } }; } },
    get() { return undefined; },
    on() {},
    off() {},
    logger: { warn() {}, info() {} },
  };
}

test('an unset DSH_HOME resolves to <homedir>/.dsh, not to "no home"', () => {
  assert.equal(resolveDshHome({}), defaultHome);
  assert.equal(resolveDshHome({ DSH_HOME: undefined }), defaultHome);
  assert.equal(resolveDshHome({ DSH_HOME: '' }), defaultHome);
  // No argument means "read the process environment", whatever the test harness
  // put there (this suite runs inside an isolated temp home).
  assert.equal(resolveDshHome(undefined), resolveDshHome(process.env));
});

test('an explicit DSH_HOME wins and is passed through untouched', () => {
  assert.equal(resolveDshHome({ DSH_HOME: 'C:\\temp\\home' }), 'C:\\temp\\home');
  // Present but bogus is NOT rescued: requireHome has to see it and refuse.
  assert.equal(resolveDshHome({ DSH_HOME: 'undefined' }), 'undefined');
  assert.equal(resolveDshHome({ DSH_HOME: 'relative/home' }), 'relative/home');
});

test('a core built without DSH_HOME carries the default home', () => {
  const previous = process.env.DSH_HOME;
  delete process.env.DSH_HOME;
  try {
    const core = createChiefCore({ ctx: makeCtx(), config: {}, logger: makeCtx().logger });
    assert.equal(core.home, defaultHome, 'the core must fall back like every sibling module');
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
});

test('a core built with the literal "undefined" still refuses to persist', () => {
  const previous = process.env.DSH_HOME;
  const warnings = [];
  process.env.DSH_HOME = undefined; // stores the string, which is the whole trap
  try {
    const core = createChiefCore({
      ctx: makeCtx(),
      config: { persistState: true },
      logger: { warn: (line) => warnings.push(String(line)), info() {} },
    });
    assert.equal(core.persist, false);
    assert.equal(core.home, undefined, 'a bogus home is not replaced by the default');
    assert.ok(warnings.some((line) => /absolute/u.test(line)));
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
});

test('the core no longer reads process.env.DSH_HOME directly', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(join(here, '..', '..', 'lib', 'chief', 'core.js'), 'utf8');
  const raw = source.split(/\r?\n/).filter((line) => !/^\s*(\*|\/\/)/u.test(line) && /process\.env\.DSH_HOME/u.test(line));
  assert.deepEqual(raw, [], 'home resolution belongs to resolveDshHome(), not to a raw env read');
});
