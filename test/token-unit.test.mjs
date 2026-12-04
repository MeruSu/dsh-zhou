import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Token magnitudes are decimal (10^9 = billion, "B"), not byte magnitudes ("G").
 * `fmtToken` (the heatmap tooltip / aria-label) and `shortTokens` (the session header)
 * both print token counts only — every call site appends ' token' — so a 'G' branch
 * in either one is a typo, and 10^9 must never be paired with 'G'.
 *
 * The assertions slice each function body first: this file also carries byte-sized
 * numbers (font metrics, canvas sizes), and a whole-file grep for 'G' would hit them.
 */
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const client = readFileSync(join(root, 'client.js'), 'utf8');

/** Slice `const <name> = (value) => { ... }` out of the source by brace depth. */
const bodyOf = (source, name) => {
  const head = 'const ' + name + ' = (value) => {';
  const at = source.indexOf(head);
  assert.ok(at >= 0, `client.js must declare ${name} as \`${head}\``);
  let depth = 0;
  for (let i = at + head.length - 1; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(at, i + 1);
    }
  }
  return assert.fail(`${name}: unterminated function body`);
};

test('fmtToken prints 10^9 tokens as B, never as G', () => {
  // 1.0.x shipped `if (size >= 1e9) ... + 'G'`: a session at 1e9 tokens read "1G token".
  const body = bodyOf(client, 'fmtToken');
  assert.match(body, /if \(size >= 1e9\) return [^\n]*\+ 'B'/, 'the 1e9 branch must append B');
  assert.equal(body.includes("'G'"), false, 'fmtToken shows tokens: 10^9 is billion (B), not bytes (G)');
});

test('shortTokens prints 10^9 tokens as B, never as G', () => {
  const body = bodyOf(client, 'shortTokens');
  assert.match(body, /if \(n >= 1e9\) return [^\n]*\+ 'B'/, 'the 1e9 branch must append B');
  assert.equal(body.includes("'G'"), false, 'shortTokens shows tokens: 10^9 is billion (B), not bytes (G)');
});

test('both token formatters threshold at 1e9, and neither drifts to 1e10', () => {
  for (const name of ['fmtToken', 'shortTokens']) {
    const body = bodyOf(client, name);
    assert.match(body, />= 1e9\)/, `${name} must branch at 1e9`);
    assert.match(body, /\/ 1e9\)/, `${name} must divide by 1e9`);
    assert.equal(body.includes('1e10'), false, `${name} must not use 1e10`);
    // The lower rungs are the accepted ladder and must survive the fix.
    assert.match(body, />= 1e6\) return [^\n]*\+ 'M'/, `${name} keeps the M rung`);
  }
});
