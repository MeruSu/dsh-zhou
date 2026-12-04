/**
 * No bubble path (1.2.6).
 *
 * The preset hands every injected message to the Agent as an agent-sourced
 * notice; `sessionsApi.prompt()` — the only way to produce a *user* bubble —
 * was removed on purpose, so a `grep '.prompt('` over `lib/` must hit nothing
 * but comments. This test is the static guard the contract asks for: putting the
 * call back (or a commented-out one without the word "removed") turns it red.
 */
import { strict as assert } from 'node:assert';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const lib = join(here, '..', '..', 'lib');

/** Every `.js` file under `lib/`, recursively. */
function jsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...jsFiles(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

/**
 * Blank out comments while keeping the code and every offset, so a hit inside a
 * comment is distinguishable from a real call (a naive regex would also eat
 * URLs like `https://…` and string contents).
 * @param {string} source - file text.
 * @returns {string} the same text with comment bytes replaced by spaces.
 */
function stripComments(source) {
  const chars = [...source];
  let state = 'code';
  for (let i = 0; i < chars.length; i += 1) {
    const c = chars[i];
    const next = chars[i + 1];
    if (state === 'code') {
      if (c === '/' && next === '/') { state = 'line'; chars[i] = ' '; chars[i + 1] = ' '; i += 1; continue; }
      if (c === '/' && next === '*') { state = 'block'; chars[i] = ' '; chars[i + 1] = ' '; i += 1; continue; }
      if (c === '"' || c === "'" || c === '`') state = c;
      continue;
    }
    if (state === 'line') {
      if (c === '\n') { state = 'code'; continue; }
      chars[i] = ' ';
      continue;
    }
    if (state === 'block') {
      if (c === '*' && next === '/') { chars[i] = ' '; chars[i + 1] = ' '; i += 1; state = 'code'; continue; }
      if (c !== '\n') chars[i] = ' ';
      continue;
    }
    // Inside a string: only the matching quote (or an escape) matters.
    if (c === '\\') { i += 1; continue; }
    if (c === state) state = 'code';
  }
  return chars.join('');
}

/** Find `.prompt(` in real code, with a line number for the failure message. */
function promptCalls(file) {
  const code = stripComments(readFileSync(file, 'utf8'));
  const hits = [];
  let index = code.indexOf('.prompt(');
  while (index !== -1) {
    hits.push({ file, line: code.slice(0, index).split('\n').length });
    index = code.indexOf('.prompt(', index + 1);
  }
  return hits;
}

const files = jsFiles(lib);
assert.ok(files.length > 10, `expected the lib tree, found ${files.length} files`);

const hits = files.flatMap(promptCalls);
assert.deepEqual(
  hits.map((h) => `${h.file.replace(lib, 'lib')}:${h.line}`),
  [],
  'lib/ must not call .prompt( — every injection goes through inbound()/inject()',
);

// The removals must be documented where they happened, so the next reader does
// not "restore" the path thinking it was lost by accident.
const core = readFileSync(join(lib, 'chief', 'core.js'), 'utf8');
assert.match(core, /E_ADMIT_UNAVAILABLE/u, 'core.js must keep the explicit failure code');
assert.match(core, /removed in 1\.2\.6|已移除|was removed/u, 'core.js must say the prompt path was removed');
assert.ok(!/INBOUND_PRESENTATION|inboundPresentation/u.test(core), 'the bubble switch must be gone from core.js');

const config = readFileSync(join(lib, 'chief', 'config.js'), 'utf8');
assert.ok(!/INBOUND_PRESENTATION|inboundPresentation/u.test(config), 'the bubble switch must be gone from config.js');

process.stdout.write(`no-prompt-call.test: 全部断言通过（${files.length} 个文件，0 处实调用）\n`);
