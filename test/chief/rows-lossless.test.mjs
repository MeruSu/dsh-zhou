// 3.34.13 — the session rows behind `mps_list` / `mps_find` must not carry an
// explicit `undefined` property: DSH 0.3.0-rc.2 (cordis 4) refuses such a tool
// result with `value is not lossless JSON`, so one missing title used to cost the
// whole call. The row builder now omits a key it has no value for.
//
// This is a source guard on purpose. The harness here has no session projection,
// so `rows()` answers an empty list and no runtime assertion can see the shape —
// which is exactly how the bug survived every earlier suite.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const CORE = new URL('../../lib/chief/core.js', import.meta.url);

/** The `async rows(signal) { … }` body, up to the next method at the same indent. */
function rowsBody() {
  const source = readFileSync(CORE, 'utf8');
  const start = source.indexOf('async rows(signal)');
  assert.ok(start >= 0, 'rows() is still there');
  const rest = source.slice(start);
  const end = rest.indexOf('\n  async ', 1);
  return end > 0 ? rest.slice(0, end) : rest;
}

test('the session row builder never assigns an explicit undefined', () => {
  const body = rowsBody();
  const offenders = body
    .split(/\r?\n/)
    .map((line, index) => [index, line] )
    .filter(([, line]) => /:\s*undefined\s*,?\s*$/.test(line.trim()) || /\?\s*[^?]+:\s*undefined\s*,?\s*$/.test(line.trim()))
    .filter(([, line]) => !line.trim().startsWith('*') && !line.trim().startsWith('//'));
  assert.deepEqual(offenders, [], 'every optional key is spread in only when it has a value');
});

test('the pattern this guard is looking for still matches a written-out undefined', () => {
  // A guard that cannot fail is decoration: prove the matcher catches the shape
  // the bug had (`title: cond ? x : undefined,` and `cwd: undefined,`).
  const matcher = (line) => /:\s*undefined\s*,?\s*$/.test(line.trim()) || /\?\s*[^?]+:\s*undefined\s*,?\s*$/.test(line.trim());
  assert.equal(matcher('title: typeof t === "string" ? t : undefined,'), true);
  assert.equal(matcher('cwd: undefined,'), true);
  assert.equal(matcher('...(typeof cwd === "string" ? { cwd } : {}),'), false);
});
