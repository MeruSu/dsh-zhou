/**
 * 3.20.4: `mps_remove` says what a rebuild costs before it happens.
 *
 * Field reason this exists: `mps_remove` rebuilds the whole parent ledger —
 * decode every frame, edit one event, recompress, verify by reading it back.
 * Measured 2026-12-04 (`C:\Meru\Shared\ledger\mps-remove-cost.md`): a 14.4 MB
 * ledger peaks at ~414 MB RSS, a 28.2 MB one at ~600 MB, i.e. roughly 20x the
 * ledger bytes alive at once. The host is a single process, so that peak is
 * everyone's problem, not just the caller's. The receipt therefore reports the
 * two numbers at every size, and adds one Chinese sentence at 8 MB and above.
 *
 * 三条线：
 *   1. 两个数字（`ledgerBytes` / `estimatedPeakBytes`）在任何尺寸下都要报，包括 0；
 *   2. 只警告、不阻断——`heavy` 只决定有没有那句话，从不决定做不做；
 *   3. 多 倍数是 20，不是 1；改小它必须让这里变红。
 *
 * Run: node test\chief\remove-cost.test.mjs
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { REMOVE_LEDGER_WARN_BYTES, REMOVE_PEAK_MULTIPLIER, removalCost } from '../../lib/chief/purge.js';

const MB = 1024 * 1024;

test('3.20.4: the multiplier and the warn line are the measured ones, not defaults', () => {
  assert.equal(REMOVE_PEAK_MULTIPLIER, 20);
  assert.equal(REMOVE_LEDGER_WARN_BYTES, 8 * MB);
});

test('3.20.4: a price is reported at every size, including an empty ledger', () => {
  const zero = removalCost(0);
  assert.equal(zero.ledgerBytes, 0);
  assert.equal(zero.estimatedPeakBytes, 0);
  assert.equal(zero.estimatedSeconds, 0);
  assert.equal(zero.heavy, false);

  const small = removalCost(1 * MB);
  assert.equal(small.ledgerBytes, 1 * MB);
  assert.equal(small.estimatedPeakBytes, 20 * MB);
  assert.equal(small.heavy, false, '1 MB is not worth a sentence');
});

test('3.20.4: the 8 MB line only decides whether there is a sentence', () => {
  assert.equal(removalCost(8 * MB - 1).heavy, false);
  assert.equal(removalCost(8 * MB).heavy, true, 'at the line, say it');
  assert.equal(removalCost(8 * MB).ledgerBytes, 8 * MB, 'the numbers are reported either way');
  assert.equal(removalCost(8 * MB).estimatedPeakBytes, 160 * MB);
});

test('3.20.4: the measured ledger sizes keep the measured price', () => {
  // 14.40 MB / 11,000 frames peaked at 414–418 MB and took ~4 s.
  const small = removalCost(Math.round(14.4 * MB));
  assert.equal(small.estimatedPeakBytes, Math.round(14.4 * MB) * 20);
  assert.equal(small.estimatedSeconds, 4);

  // 28.24 MB / 14,961 frames peaked at 601–608 MB and took ~8 s.
  const big = removalCost(Math.round(28.24 * MB));
  assert.equal(big.estimatedPeakBytes, Math.round(28.24 * MB) * 20);
  assert.equal(big.estimatedSeconds, 8);
  assert.equal(big.heavy, true);
});

test('3.20.4: nonsense sizes do not produce nonsense numbers', () => {
  for (const bad of [undefined, null, Number.NaN, -1, 'big']) {
    const cost = removalCost(bad);
    assert.equal(cost.ledgerBytes, 0, `ledgerBytes for ${String(bad)}`);
    assert.equal(cost.estimatedPeakBytes, 0);
    assert.equal(cost.heavy, false);
  }
});
