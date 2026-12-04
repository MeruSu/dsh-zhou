/**
 * Hand-off artifact cap (1.2.6, corrected).
 *
 * One hard-coded ceiling for the hand-off document — 500 KB — shared by the
 * artifact card and the subagent history card. Under the cap the text goes
 * through untouched; over it the middle turns collapse into `[evt a–b]`
 * pointers while the first (goal) and newest turns survive.
 */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ARTIFACT_MAX_BYTES,
  CAP_LABEL,
  byteLength,
  elideTurns,
  splitTurnBlocks,
} from '../../lib/chief/history-budget.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');

/** Build an artifact-shaped document with `n` turns, each `bodyChars` long. */
function artifactOf(n, bodyChars = 60) {
  const body = 'x'.repeat(bodyChars);
  const turns = [];
  for (let turn = 1; turn <= n; turn += 1) {
    const from = (turn - 1) * 10 + 1;
    turns.push(`### 轮 ${turn}  [evt ${from}–${from + 9}]\n- 用户: turn ${turn} ${body}\n- 助手: done ${turn}`);
  }
  return ['# 交接单', '## L1 · 最近 4 轮（逐字）', ...turns].join('\n\n');
}

/** A document whose UTF-8 size is `bytes` (last turn padded to hit the mark). */
function artifactOfBytes(bytes) {
  const turns = [];
  let total = 0;
  for (let turn = 1; total < bytes; turn += 1) {
    const from = (turn - 1) * 10 + 1;
    const block = `### 轮 ${turn}  [evt ${from}–${from + 9}]\n- 用户: turn ${turn} ${'y'.repeat(400)}\n- 助手: done ${turn}`;
    turns.push(block);
    total += block.length + 2;
  }
  const text = ['# 交接单', '## L1 · 最近 4 轮（逐字）', ...turns].join('\n\n');
  const over = byteLength(text) - bytes;
  return over > 0 ? text.slice(0, text.length - over) : text;
}

// 1. The cap is 500 KB, spelled exactly that way in logs.
assert.equal(ARTIFACT_MAX_BYTES, 500 * 1024);
assert.equal(CAP_LABEL, '500 KB');

// 2. The split reads the builder's own heading ("### 轮 3  [evt 21–30]").
{
  const parts = splitTurnBlocks(artifactOf(3));
  assert.equal(parts.blocks.length, 3, 'three turn blocks must be found');
  assert.equal(parts.blocks[1].from, 11);
  assert.equal(parts.blocks[1].to, 20);
  assert.match(parts.head, /^# 交接单/u, 'the head keeps the title');
}

// 3. Under the cap: byte-identical, nothing elided, `over` false.
{
  const source = artifactOf(4);
  const out = elideTurns(source, { maxBytes: ARTIFACT_MAX_BYTES });
  assert.equal(out.markdown, source);
  assert.equal(out.over, false);
  assert.equal(out.elided, 0);
}

// 4. 499 KB goes through whole — byte-for-byte, no pointer, no marker.
{
  const source = artifactOfBytes(499 * 1024);
  assert.ok(byteLength(source) <= ARTIFACT_MAX_BYTES, `fixture ${byteLength(source)} must be under the cap`);
  const out = elideTurns(source, { maxBytes: ARTIFACT_MAX_BYTES });
  assert.equal(out.over, false, '499 KB must not be treated as over the cap');
  assert.equal(out.markdown, source, '499 KB must pass through byte-for-byte');
  assert.ok(!out.markdown.includes('已省略'), 'no elision pointer under the cap');
}

// 5. 501 KB is trimmed to <= 500 KB, with the first and last turns intact.
{
  const source = artifactOfBytes(501 * 1024);
  assert.ok(byteLength(source) > ARTIFACT_MAX_BYTES, `fixture ${byteLength(source)} must be over the cap`);
  const out = elideTurns(source, { maxBytes: ARTIFACT_MAX_BYTES });
  assert.ok(out.over, '501 KB must be treated as over the cap');
  assert.ok(out.bytes <= ARTIFACT_MAX_BYTES, `trimmed to ${out.bytes} bytes, cap ${ARTIFACT_MAX_BYTES}`);
  assert.match(out.markdown, /### 轮 1  \[evt 1–10\]/u, 'the first turn (the goal) survives');
  assert.match(out.markdown, /### \[evt \d+–\d+\] · 已省略 \d+ 轮/u, 'the gap becomes a pointer');
  assert.ok(out.elided > 0, 'some turns must be elided');
  const lastChunk = out.markdown.split('### ').at(-1);
  assert.match(lastChunk, /^轮 \d+ {2}\[evt \d+–\d+\]/u, 'the newest turn heading must survive');
}

// 6. A cap smaller than one turn still yields a card, with an explicit marker.
{
  const out = elideTurns(artifactOf(8), { maxBytes: 200 });
  assert.ok(out.clipped, 'a tiny cap must clip rather than overflow');
  assert.ok(out.bytes <= 200, `clipped length ${out.bytes} <= 200`);
  assert.match(out.markdown, /已截断/u);
}

// 7. Wiring: annotate() uses the hard-coded cap and logs the contract line.
{
  const handoff = readFileSync(join(root, 'lib', 'chief', 'handoff.js'), 'utf8');
  assert.match(handoff, /elideTurns\(brief\.markdown, \{ maxBytes: ARTIFACT_MAX_BYTES \}\)/u,
    'the history card must be measured against the hard-coded cap');
  assert.match(handoff, /artifact: \$\{fitted\.originalBytes\} bytes > \$\{CAP_LABEL\}, elided \$\{fitted\.elided\} turns/u,
    'the log line must be verbatim what the contract asks for');
  assert.ok(!/budgetChars/u.test(handoff), 'the token-budget path must be gone');
}

process.stdout.write('history-budget.test: 全部断言通过\n');
