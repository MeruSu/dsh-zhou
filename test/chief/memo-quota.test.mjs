/**
 * 3.9.3 — the memo budget grew by 70 %, and these tests pin every new edge.
 *
 * The four columns were 200 / 300 / 400 / 124 (1024 B). They are now
 * 200 / 300 / 950 / 291 (1741 B): the working columns kept their room and the
 * whole increase went to `固定流程` and `常联系`. The soft warning moved from
 * 800 B to a fixed 1360 B, and `maxLines` / `maxLineBytes` did not move at all.
 *
 * The last two cases are the ones that keep a bigger budget honest: a blank
 * memo still injects nothing, and the empty template stays a small "go write
 * it" block instead of growing into a padded one. A budget is a ceiling, never
 * a target.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MEMO_LIMITS,
  MEMO_SECTIONS,
  byteLength,
  emptyTemplate,
  renderMemoBlock,
  validateMemo,
} from '../../lib/chief/memo.js';

function bodyOf(size) {
  if (size === 0) return '';
  // Lines of 100 characters keep every line far below the 160 B line limit, and
  // the newlines count inside `size` — these fixtures are byte-exact on purpose.
  for (let k = Math.floor(size / 100); k >= 0; k -= 1) {
    if (k === 0) {
      if (size <= 100) return 'a'.repeat(size);
      break;
    }
    const rest = size - k * 100 - k;
    if (rest >= 1 && rest <= 100) {
      const lines = Array.from({ length: k }, () => 'a'.repeat(100));
      lines.push('a'.repeat(rest));
      return lines.join('\n');
    }
    if (size - k * 100 - (k - 1) === 0) {
      return Array.from({ length: k }, () => 'a'.repeat(100)).join('\n');
    }
  }
  throw new Error(`cannot build a ${size} B body`);
}

/** A memo whose four bodies are exactly the given sizes. */
function memoOf(sizes) {
  const parts = [];
  for (let index = 0; index < MEMO_SECTIONS.length; index += 1) {
    parts.push(MEMO_SECTIONS[index].heading, bodyOf(sizes[index]), '');
  }
  return `${parts.join('\n').trimEnd()}\n`;
}

test('3.9.3: the four budgets are 200 / 300 / 950 / 291, 1741 B in total', () => {
  assert.deepEqual(MEMO_SECTIONS.map((section) => section.budget), [200, 300, 950, 291]);
  assert.equal(MEMO_LIMITS.totalBytes, 1741);
  assert.equal(MEMO_SECTIONS.reduce((sum, section) => sum + section.budget, 0), MEMO_LIMITS.totalBytes);
  assert.deepEqual(MEMO_SECTIONS.map((section) => section.heading), ['## 我是谁', '## 我在做什么', '## 固定流程', '## 常联系']);
});

test('3.9.3: the soft warning is a fixed 1360 B, and the line limits did not move', () => {
  assert.equal(MEMO_LIMITS.softBytes, 1360);
  assert.equal(MEMO_LIMITS.maxLines, 24);
  assert.equal(MEMO_LIMITS.maxLineBytes, 160);
});

test('3.9.3: every hint carries its own new number', () => {
  const hints = MEMO_SECTIONS.map((section) => section.hint).join('\n');
  assert.match(hints, /200 B/u);
  assert.match(hints, /300 B/u);
  assert.match(hints, /950 B/u);
  assert.match(hints, /291 B/u);
  assert.doesNotMatch(hints, /400 B|124 B/u);
});

test('3.9.3: 950 B of 固定流程 passes, 951 B is refused and names the section', () => {
  const fits = memoOf([100, 150, 950, 100]);
  const ok = validateMemo(fits);
  assert.equal(ok.ok, true, ok.ok ? '' : ok.message);
  assert.equal(byteLength(bodyOf(950)), 950);

  const over = memoOf([100, 150, 951, 100]);
  const refused = validateMemo(over);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'E_MEMO_TOO_LONG');
  assert.match(refused.message, /固定流程 \d+\/950 B/u);
});

test('3.9.3: 1741 B in total passes, 1742 B is refused', () => {
  const fits = memoOf([200, 300, 882, 291]);
  assert.equal(byteLength(fits), 1741, 'the fixture is measured, not assumed');
  const ok = validateMemo(fits);
  assert.equal(ok.ok, true, ok.ok ? '' : ok.message);
  assert.equal(ok.bytes, 1741);

  const over = memoOf([200, 300, 883, 291]);
  assert.equal(byteLength(over), 1742, 'one byte more than the ceiling');
  const refused = validateMemo(over);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'E_MEMO_TOO_LONG');
  assert.match(refused.message, /1741 B budget/u);
});

test('3.9.3: a 917 B memo written under the old limits is still legal and not on the soft line', () => {
  const old = memoOf([200, 300, 58, 291]);
  assert.equal(byteLength(old), 917);
  const checked = validateMemo(old);
  assert.equal(checked.ok, true, checked.ok ? '' : checked.message);
  assert.equal(checked.bytes, 917);
  assert.equal(checked.soft, false, '917 B is far below the 1360 B soft line');
  assert.doesNotMatch(renderMemoBlock(old), /该删了/u);
});

test('3.9.3: a blank memo injects nothing — never a padded template', () => {
  assert.equal(renderMemoBlock(''), '');
  assert.equal(renderMemoBlock('   \n\n'), '');
});

test('3.9.3: the empty template stays a small "go write it" block, not a quota-sized one', () => {
  const template = emptyTemplate();
  const block = renderMemoBlock(template);
  // The block was 415 B before this change and only the hint numbers moved, so
  // it must stay a four-line reminder, far from both the soft line and the ceiling.
  assert.ok(byteLength(block) <= 460, `${byteLength(block)} B`);
  assert.ok(byteLength(block) < MEMO_LIMITS.softBytes);
  const checked = validateMemo(template);
  assert.equal(checked.ok, true, checked.ok ? '' : checked.message);
  assert.ok(checked.bytes < MEMO_LIMITS.totalBytes / 4, `${checked.bytes} B is nowhere near the ceiling`);
});
