import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Token magnitudes are decimal (10^9 = billion, "B"), not byte magnitudes ("G").
 * `fmtToken` (the heatmap tooltip / aria-label) prints token counts only, so a 'G'
 * branch is a typo and 10^9 must never be paired with 'G'.
 *
 * The session-header formatter (`shortTokens`) is gone: the header now shows the
 * position name instead of a token number, so there is no second copy to keep in
 * step. The assertions slice the function body first: this file also carries
 * byte-sized numbers (font metrics, canvas sizes), and a whole-file grep for 'G'
 * would hit them.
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

test('the token formatter thresholds at 1e9 and does not drift to 1e10', () => {
  const body = bodyOf(client, 'fmtToken');
  assert.match(body, />= 1e9\)/, 'fmtToken must branch at 1e9');
  assert.match(body, /\/ 1e9\)/, 'fmtToken must divide by 1e9');
  assert.equal(body.includes('1e10'), false, 'fmtToken must not use 1e10');
  // The lower rungs are the accepted ladder and must survive the fix.
  assert.match(body, />= 1e6\) return [^\n]*\+ 'M'/, 'fmtToken keeps the M rung');
});

test('the session header no longer formats a token number', () => {
  assert.equal(client.includes('shortTokens'), false, 'shortTokens was the header formatter and is gone');
  assert.equal(client.includes('SessionUsageEntry'), false, 'the header entry is gone');
});
