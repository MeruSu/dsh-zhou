import test from 'node:test';
import assert from 'node:assert/strict';

import { rmSync } from 'node:fs';

import { createChiefCore } from '../../lib/chief/core.js';
import { mainBrainPath } from '../../lib/chief/main-brain.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';

// Never let a test write the real DSH_HOME (learned 2026-11-29).
isolateDshHome();

/**
 * The fallback chain behind `#mainBrainTarget`:
 *   1. `this.config.mainBrainId` (the `mainbrain.json` pointer);
 *   2. `mainBrainPresets` — an ordered list of preset names the OWNER configures.
 *      It is empty out of the box since 3.34.7 (the six 六官 left the bundle), so
 *      a fresh install contributes no candidate here at all;
 *   3. '' → `leaderless_no_leader` (or `leaderless_self` when the caller itself
 *      would have been the answer).
 *
 * Every case here asserts that delivery actually happened — `delivered` only
 * receives a message when the target Agent's `followup()` ran.
 */

/** One live Session row in the shape `core.rows()` reads. */
function row(sessionId, preset) {
  return {
    sessionId,
    cwd: 'C:/w',
    title: sessionId,
    running: false,
    projections: { values: { agentPreset: { ver: 1, seq: 1, val: preset } } },
  };
}

/** Build a core over a fixed Session listing, recording every delivery. */
function harness(items, { mainBrainId } = {}) {
  const delivered = [];
  const ctx = {
    sessionController: {
      async list() {
        return { items };
      },
      async resolveAgent(sessionId) {
        return {
          agent: {
            id: sessionId,
            followup(message) {
              delivered.push({ sessionId, message });
            },
            get isRunning() {
              return false;
            },
          },
        };
      },
    },
    get: () => undefined,
    on() {},
    logger: { warn() {}, info() {} },
  };
  const config = { persistState: false };
  if (mainBrainId !== undefined) config.mainBrainId = mainBrainId;
  // 3.3.3: an existing mainbrain.json outranks the config value, and the isolated
  // home is shared by every case in this file — drop the pointer so the case decides.
  rmSync(mainBrainPath(process.env.DSH_HOME), { force: true });
  const core = createChiefCore({ ctx, config, logger: ctx.logger, persist: false });
  return { core, delivered };
}

test('1. a leaderless prunus falls back to the pointer main brain and really delivers', async () => {
  const { core, delivered } = harness(
    [row('s-chief', 'wisteria'), row('s-dev', 'prunus')],
    { mainBrainId: 's-chief' },
  );
  // No `createdBy`/`parentSession`: the dev has no leader, so the report falls back.
  await core.rosterTouch({ sessionId: 's-dev', invoked: true });
  const result = await core.sendLeader({ message: '汇报 1', sender: { id: 's-dev' } });
  assert.equal(result.target.sessionId, 's-chief');
  assert.deepEqual(delivered.map((entry) => entry.sessionId), ['s-chief']);
});

test('2. an explicit report to one of the six 六官 is delivered', async () => {
  const { core, delivered } = harness(
    [row('s-chief', 'wisteria'), row('s-maid', 'orchid'), row('s-dev', 'prunus')],
    { mainBrainId: 's-chief' },
  );
  await core.rosterTouch({ sessionId: 's-chief', invoked: true });
  await core.rosterTouch({ sessionId: 's-dev', createdBy: 's-chief', invoked: true });
  const result = await core.sendLeader({ message: '汇报 2', to: 's-maid', sender: { id: 's-dev' } });
  assert.equal(result.target.sessionId, 's-maid');
  assert.deepEqual(delivered.map((entry) => entry.sessionId), ['s-maid']);
});

test('3. an explicit report to a same-level peer is delivered', async () => {
  const { core, delivered } = harness(
    [row('s-chief', 'wisteria'), row('s-dev', 'prunus'), row('s-peer', 'prunus')],
    { mainBrainId: 's-chief' },
  );
  await core.rosterTouch({ sessionId: 's-chief', invoked: true });
  await core.rosterTouch({ sessionId: 's-dev', createdBy: 's-chief', invoked: true });
  await core.rosterTouch({ sessionId: 's-peer', createdBy: 's-chief', invoked: true });
  const result = await core.sendLeader({ message: '汇报 3', to: 's-peer', sender: { id: 's-dev' } });
  assert.equal(result.target.sessionId, 's-peer');
  assert.deepEqual(delivered.map((entry) => entry.sessionId), ['s-peer']);
});

test('4. an explicit report to a subordinate is delivered', async () => {
  const { core, delivered } = harness(
    [row('s-chief', 'wisteria'), row('s-dev', 'prunus'), row('s-child', 'prunus')],
    { mainBrainId: 's-chief' },
  );
  await core.rosterTouch({ sessionId: 's-chief', invoked: true });
  await core.rosterTouch({ sessionId: 's-dev', createdBy: 's-chief', invoked: true });
  await core.rosterTouch({ sessionId: 's-child', createdBy: 's-dev', invoked: true });
  const result = await core.sendLeader({ message: '汇报 4', to: 's-child', sender: { id: 's-dev' } });
  assert.equal(result.target.sessionId, 's-child');
  assert.deepEqual(delivered.map((entry) => entry.sessionId), ['s-child']);
});

test('5. a leaderless report reaches the pointer even when the roster has no wisteria row', async () => {
  const { core, delivered } = harness(
    [row('s-main', 'wisteria'), row('s-dev', 'prunus')],
    { mainBrainId: 's-main' },
  );
  // Only the caller is enrolled: the roster holds no wisteria row, the pointer does.
  await core.rosterTouch({ sessionId: 's-dev', invoked: true });
  const result = await core.sendLeader({ message: '汇报 5', sender: { id: 's-dev' } });
  assert.equal(result.target.sessionId, 's-main');
  assert.deepEqual(delivered.map((entry) => entry.sessionId), ['s-main']);
});

test('6. an empty pointer leaves the roster’s wisteria row unused', async () => {
  const { core, delivered } = harness(
    [row('s-chief', 'wisteria'), row('s-dev', 'prunus')],
    { mainBrainId: 's-ignored' },
  );
  await core.rosterTouch({ sessionId: 's-chief', invoked: true });
  await core.rosterTouch({ sessionId: 's-dev', invoked: true });
  // `normalizeConfig` turns an empty `mainBrainId` into the built-in default, and
  // the constructor heals mainbrain.json from that same default, so no constructor
  // input can produce an empty pointer. The fallback reads `this.config.mainBrainId`
  // at call time, so clearing the field after construction models "pointer empty".
  core.config.mainBrainId = '';
  // 3.34.7: this used to fall back to the first `wisteria` row. The six 六官 are no
  // longer shipped and `mainBrainPresets` is empty, so the row is not a candidate.
  const result = await core.sendLeader({ message: '汇报 6', sender: { id: 's-dev' } });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'leaderless_no_leader');
  assert.equal(result.target, null, 'no target was resolved, so there is nothing to name');
  assert.deepEqual(delivered, [], 'the wisteria row received nothing');
});

test('7. an empty pointer and an empty preset list answer leaderless_no_leader with candidates', async () => {
  const { core, delivered } = harness(
    [row('s-dev', 'prunus'), row('s-maid', 'orchid')],
    { mainBrainId: 's-ignored' },
  );
  await core.rosterTouch({ sessionId: 's-dev', invoked: true });
  await core.rosterTouch({ sessionId: 's-maid', invoked: true });
  // Same reason as test 6: the only stable way to model "no pointer" is to clear it
  // after the constructor has resolved the built-in default.
  core.config.mainBrainId = '';
  const result = await core.sendLeader({ message: '汇报 7', sender: { id: 's-dev' } });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'leaderless_no_leader');
  assert.match(result.note, /找不到主脑/u);
  // The note no longer promises a preset fallback; it hands the caller the two
  // ways out instead — an explicit `to`, or writing the pointer.
  assert.match(result.note, /mps_send/u, 'the note says how to pick a target');
  assert.match(result.note, /mainbrain\.json/u, 'the note names the pointer it looked for');
  assert.match(result.note, /s-maid/u, 'the note names the on-duty Sessions it saw');
  assert.deepEqual(delivered, []);
});
