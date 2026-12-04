// `clampInteger` outlived the heartbeat tool it was written for: ten other call
// sites still use it (task timeouts, lease windows, retention counts). 1.2.7 moved
// it to `lib/chief/clamp.js` and deleted `heartbeat.js`, so the tests for the
// heartbeat minutes moved here — the helper is what is still load-bearing.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { clampInteger } from '../lib/chief/clamp.js';

const here = fileURLToPath(new URL('..', import.meta.url));
const libDir = join(here, 'lib');

test('clampInteger: keeps integers, floors fractions, and falls back on junk', () => {
  assert.equal(clampInteger(30, 15, 3, 180), 30);
  assert.equal(clampInteger(30.9, 15, 3, 180), 30, 'a fraction floors: durations are whole minutes');
  assert.equal(clampInteger('42', 15, 3, 180), 15, 'a string is junk: callers pass numbers, we do not coerce silently');
  assert.equal(clampInteger(undefined, 15, 3, 180), 15);
  assert.equal(clampInteger(null, 15, 3, 180), 15);
  assert.equal(clampInteger(Number.NaN, 15, 3, 180), 15);
  assert.equal(clampInteger('abc', 15, 3, 180), 15);
  assert.equal(clampInteger(1, 15, 3, 180), 3, 'below min clamps up');
  assert.equal(clampInteger(999, 15, 3, 180), 180, 'above max clamps down');
  assert.equal(clampInteger(-5, 15, 3, 180), 3);
});

test('the deleted heartbeat module is really gone, and nothing still imports it', () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) files.push(full);
    }
  };
  walk(libDir);
  const offenders = files.filter((file) => /from\s+['"][^'"]*heartbeat\.js['"]/.test(readFileSync(file, 'utf8')));
  assert.deepEqual(offenders, [], 'no module may import the removed heartbeat.js');
  const core = readFileSync(join(libDir, 'chief', 'core.js'), 'utf8');
  assert.equal(/async heartbeat\(/.test(core), false, 'core.heartbeat() was deleted with the tool');
  assert.equal(/scheduleService/.test(core), false, 'the heartbeat scheduler hook went with it');
});

test('every clampInteger( call site passes all four arguments', () => {
  // The 2026-11-28 incident: a three-argument call shifted fallback/min/max and
  // clamped every heartbeat to 180 minutes. A static scan is the only thing that
  // catches a call site that reads fine and behaves wrongly.
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  };
  walk(libDir);
  const bad = [];
  let seen = 0;
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    let at = source.indexOf('clampInteger(');
    while (at >= 0) {
      const before = source.slice(Math.max(0, at - 20), at);
      const isDefinition = /function\s+$/.test(before);
      const open = at + 'clampInteger('.length;
      if (!isDefinition) {
        let depth = 1;
        let commas = 0;
        let i = open;
        while (i < source.length && depth > 0) {
          const ch = source[i];
          if (ch === '(') depth += 1;
          else if (ch === ')') depth -= 1;
          else if (ch === ',' && depth === 1) commas += 1;
          i += 1;
        }
        seen += 1;
        if (commas + 1 !== 4) bad.push(`${file}:${at} has ${commas + 1} argument(s)`);
      }
      at = source.indexOf('clampInteger(', at + 1);
    }
  }
  assert.ok(seen >= 8, `expected the surviving call sites to be found, saw ${seen}`);
  assert.deepEqual(bad, []);
});
