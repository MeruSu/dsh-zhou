import test from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, installDriftLine } from '../../lib/chief/pending.js';

test('compareVersions orders dotted versions numerically, not as strings', () => {
  assert.equal(compareVersions('1.7.1', '1.11.0'), -1); // string compare would say 1
  assert.equal(compareVersions('1.11.0', '1.7.1'), 1);
  assert.equal(compareVersions('1.11.0', '1.11.0'), 0);
  assert.equal(compareVersions('1.11.0', '1.11'), 0); // missing segment counts as 0
  assert.equal(compareVersions('2.0.0', '1.99.99'), 1);
});

test('compareVersions sorts a prerelease before its release', () => {
  assert.equal(compareVersions('0.2.2-rc.5', '0.2.2'), -1);
  assert.equal(compareVersions('0.2.2', '0.2.2-rc.5'), 1);
});

test('installDriftLine speaks up only when the install is behind', () => {
  const behind = installDriftLine({ ok: true, installedVersion: '1.7.1', repoVersion: '1.11.0' });
  assert.equal(behind, '⚠ 装机落后：1.7.1 → 1.11.0（跑 mps_info 看差异）');
  assert.match(behind, /mps_info/);

  // Equal, ahead, unknown, or unavailable: silence, never a wrong warning.
  assert.equal(installDriftLine({ ok: true, installedVersion: '1.11.0', repoVersion: '1.11.0' }), '');
  assert.equal(installDriftLine({ ok: true, installedVersion: '1.12.0', repoVersion: '1.11.0' }), '');
  assert.equal(installDriftLine({ ok: true, installedVersion: null, repoVersion: '1.11.0' }), '');
  assert.equal(installDriftLine({ ok: false, reason: 'no repo' }), '');
  assert.equal(installDriftLine(null), '');
  assert.equal(installDriftLine(undefined), '');
});
