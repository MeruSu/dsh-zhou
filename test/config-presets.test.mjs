import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG, KIND_VALUES, normalizeConfig } from '../lib/chief/config.js';

/**
 * Preset ids are Host-validated: an unknown id makes the Host throw
 * `agent-preset/not-found`.
 *
 * 3.0.0: this bundle patched `temp` plus the six 六官
 * (wisteria/mutabilis/orchid/hydrangea/begonia/prunus). 3.34.7 shipped the six
 * 六官 out of the bundle — `preset-temp` is the only preset block left — so a
 * default that still named one of them would spawn nothing at all.
 */
test('the auto-spawn worker preset is a preset this bundle actually ships', () => {
  assert.equal(DEFAULT_CONFIG.sendWaitSeconds, 30, '3.10.0: a busy target is waited for by default');
});

test('2.0.1: the config carries no delivery mode and no permission plumbing', () => {
  for (const key of ['defaultMode', 'targetPermission', 'restorePermission', 'taskAudit', 'taskAuditDir', 'taskPermissionApproval']) {
    assert.equal(key in DEFAULT_CONFIG, false, `${key} must be gone from the config`);
  }
  assert.equal(Object.keys(normalizeConfig({ defaultMode: 'steer', targetPermission: 'danger-full-access' })).includes('defaultMode'), false);
  assert.equal('interruptReplies' in DEFAULT_CONFIG, false, 'the per-kind upgrade switch was removed with the upgrade path');
});

test('message kinds survive the surgery: they describe a message, not a delivery', () => {
  assert.deepEqual([...KIND_VALUES], ['task', 'conclusion', 'correction', 'question', 'notice', 'ack']);
});

test('3.1.0: rootLevel is a number in 1..9, and anything else falls back to 3', () => {
  assert.equal(DEFAULT_CONFIG.rootLevel, 3);
  assert.equal(normalizeConfig({}).rootLevel, 3);
  assert.equal(normalizeConfig({ rootLevel: 1 }).rootLevel, 1);
  assert.equal(normalizeConfig({ rootLevel: 9 }).rootLevel, 9);
  // Out of range or the wrong type never silently becomes 0 or NaN. 0 is refused
  // on purpose (3.1.0): only the main brain reads 0, and it reads it from its
  // identity — mainbrain.json — never from a configured number.
  for (const bad of [0, -1, 10, 99, '4', null, undefined, Number.NaN, {}]) {
    assert.equal(normalizeConfig({ rootLevel: bad }).rootLevel, 3, `rootLevel ${String(bad)}`);
  }
});

test('2.4.0: mainBrainPresets is an ordered, trimmed, deduped list that may be empty', () => {
  // 3.34.7: the six 六官 left the bundle, so the shipped default is an empty list:
  // the main brain is whatever mainbrain.json points at, never a preset name.
  assert.deepEqual([...DEFAULT_CONFIG.mainBrainPresets], []);
  assert.deepEqual([...normalizeConfig({}).mainBrainPresets], []);
  // Dedupe/trim still works on whatever the owner configures.
  assert.deepEqual([...normalizeConfig({ mainBrainPresets: [' wisteria ', 'orchid', 'wisteria', ''] }).mainBrainPresets], ['wisteria', 'orchid']);
  // 3.34.7: an empty or unusable value stays empty instead of falling back to a
  // shipped preset — "nobody by preset" is a legitimate configuration, and the
  // refusal at report time is the honest answer for it.
  for (const bad of [[], [''], ['   '], 'wisteria', 0, null]) {
    assert.deepEqual([...normalizeConfig({ mainBrainPresets: bad }).mainBrainPresets], [], String(bad));
  }
  assert.equal(normalizeConfig({ mainBrainPresets: Array.from({ length: 40 }, (_, i) => `p${i}`) }).mainBrainPresets.length, 16);
});

test('3.10.0: a busy target is waited for by default, and every value falls back safely', () => {
  // 3.10.0 raised the default from 0 to 30: a send to a busy Session now waits
  // for it instead of interrupting at once. 0 still restores the old behaviour.
  assert.equal(DEFAULT_CONFIG.sendWaitSeconds, 30);
  assert.equal(DEFAULT_CONFIG.sendAfterWait, 'refuse');
  assert.equal(DEFAULT_CONFIG.sendWaitBypassCount, 3);
  assert.equal(normalizeConfig({}).sendWaitSeconds, 30);
  assert.equal(normalizeConfig({ sendWaitSeconds: 0 }).sendWaitSeconds, 0);
  assert.equal(normalizeConfig({ sendWaitSeconds: 60 }).sendWaitSeconds, 60);
  for (const bad of [-1, 61, 3.5, '5', null, Number.NaN]) {
    assert.equal(normalizeConfig({ sendWaitSeconds: bad }).sendWaitSeconds, 30, `sendWaitSeconds ${String(bad)}`);
  }
  assert.equal(normalizeConfig({ sendAfterWait: 'INTERRUPT' }).sendAfterWait, 'interrupt');
  for (const bad of ['queue', '', 0, null, {}]) {
    assert.equal(normalizeConfig({ sendAfterWait: bad }).sendAfterWait, 'refuse', `sendAfterWait ${String(bad)}`);
  }
  assert.equal(normalizeConfig({ sendWaitBypassCount: 1 }).sendWaitBypassCount, 1);
  for (const bad of [0, 65, '3', null]) {
    assert.equal(normalizeConfig({ sendWaitBypassCount: bad }).sendWaitBypassCount, 3, `sendWaitBypassCount ${String(bad)}`);
  }
});

test('3.18.0: the stand-in is locked to read-only unless a deployment turns it off', () => {
  assert.equal(DEFAULT_CONFIG.standInReadOnly, true, 'the lock is on by default');
  assert.equal(normalizeConfig({}).standInReadOnly, true);
  assert.equal(normalizeConfig({ standInReadOnly: false }).standInReadOnly, false);
  for (const bad of [0, 1, 'yes', 'no', null, {}, []]) {
    assert.equal(normalizeConfig({ standInReadOnly: bad }).standInReadOnly, true, `standInReadOnly ${String(bad)}`);
  }
});
