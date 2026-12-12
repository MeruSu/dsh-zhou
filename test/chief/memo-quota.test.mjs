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

test('the four budgets are 260 / 360 / 1150 / 350, and the total is a tighter 2000 B', () => {
  assert.deepEqual(MEMO_SECTIONS.map((section) => section.budget), [260, 360, 1150, 350]);
  assert.equal(MEMO_LIMITS.totalBytes, 2000);
  // Deliberate: the columns add up to 2120 B, so the total is the check that binds.
  assert.equal(MEMO_SECTIONS.reduce((sum, section) => sum + section.budget, 0), 2120);
  assert.ok(MEMO_SECTIONS.reduce((sum, section) => sum + section.budget, 0) > MEMO_LIMITS.totalBytes);
  assert.deepEqual(MEMO_SECTIONS.map((section) => section.heading), ['## 我是谁', '## 我在做什么', '## 固定流程', '## 常联系']);
});

test('the soft warning is a fixed 1700 B, 32 lines, 160 B per line', () => {
  assert.equal(MEMO_LIMITS.softBytes, 1700);
  assert.equal(MEMO_LIMITS.maxLines, 32);
  assert.equal(MEMO_LIMITS.maxLineBytes, 160);
});

test('every hint carries its own new number', () => {
  const hints = MEMO_SECTIONS.map((section) => section.hint).join('\n');
  assert.match(hints, /260 B/u);
  assert.match(hints, /360 B/u);
  assert.match(hints, /1150 B/u);
  assert.match(hints, /350 B/u);
  assert.doesNotMatch(hints, /200 B|300 B|950 B|291 B|400 B|124 B/u);
});

test('1150 B of 固定流程 passes, 1151 B is refused and names the section', () => {
  const fits = memoOf([100, 150, 1150, 100]);
  const ok = validateMemo(fits);
  assert.equal(ok.ok, true, ok.ok ? '' : ok.message);
  assert.equal(byteLength(bodyOf(1150)), 1150);

  const over = memoOf([100, 150, 1151, 100]);
  const refused = validateMemo(over);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'E_MEMO_TOO_LONG');
  assert.match(refused.message, /固定流程 \d+\/1150 B/u);
  assert.match(refused.message, /1 B over/u, 'the message says how far over, not just how big');
});

test('2000 B in total passes, 2001 B is refused', () => {
  const fits = memoOf([200, 300, 1150, 282]);
  assert.equal(byteLength(fits), 2000, 'the fixture is measured, not assumed');
  const ok = validateMemo(fits);
  assert.equal(ok.ok, true, ok.ok ? '' : ok.message);
  assert.equal(ok.bytes, 2000);

  const over = memoOf([200, 300, 1150, 283]);
  assert.equal(byteLength(over), 2001, 'one byte more than the ceiling');
  const refused = validateMemo(over);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'E_MEMO_TOO_LONG');
  assert.match(refused.message, /2000 B budget/u);
});

test('a 917 B memo written under the old limits is still legal and not on the soft line', () => {
  const old = memoOf([200, 300, 58, 291]);
  assert.equal(byteLength(old), 917);
  const checked = validateMemo(old);
  assert.equal(checked.ok, true, checked.ok ? '' : checked.message);
  assert.equal(checked.bytes, 917);
  assert.equal(checked.soft, false, '917 B is far below the 1700 B soft line');
  assert.doesNotMatch(renderMemoBlock(old), /该删了/u);
});

test('a refused memo reports every violation at once, not the first one', () => {
  // Over the total, over two columns and over the line count in one file: the
  // caller must be able to fix it in one edit.
  // 34 lines of ~60 B each: over the line count, over 固定流程's 1150 B, and
  // (with the other columns) over the 2000 B total.
  const lines = ['## 我是谁', '短', '## 我在做什么', '短', '## 固定流程'];
  for (let index = 0; index < 32; index += 1) lines.push(`步骤 ${index}：${'重复'.repeat(9)}`);
  lines.push('## 常联系', '短', '');
  const refused = validateMemo(lines.join('\n'));
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'E_MEMO_TOO_MANY_LINES');
  assert.ok(Array.isArray(refused.problems) && refused.problems.length >= 3, JSON.stringify(refused.problems));
  assert.match(refused.message, /固定流程 \d+\/1150 B, \d+ B over/u);
  assert.match(refused.message, /lines, \d+ over the 32-line limit/u);
  assert.match(refused.message, /total \d+ B, \d+ B over the 2000 B budget/u);
  assert.match(refused.message, /over in total across \d+ items/u);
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
