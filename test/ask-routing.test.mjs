import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../lib/chief/core.js';

import { isolateDshHome } from './_helpers/temp-home.mjs';
// Never let a test write the real DSH_HOME (2026-11-29 residue in state.json).
isolateDshHome();

/**
 * The preset a Session is running is read from the newest projection, never from
 * the header alone: a Session that switched presets keeps its original header.
 *
 * `list_session` is the place that decision now shows to the model, so these
 * tests assert what the table reports rather than an internal helper.
 */
function makeHost(items) {
  const state = { archived: [] };
  // 0.5.0: a row with nothing attached is answered "not running" without
  // asking the Host, so this double attaches every listed row and reports the
  // same running state the row carries through the Agent.
  const statusOf = (sessionId) => {
    const item = items.find((entry) => entry.sessionId === sessionId);
    if (item === undefined) return undefined;
    return item.running === true ? 'running' : 'idle';
  };
  const ctx = {
    sessionController: {
      async list() {
        return { items };
      },
      async resolveAgent(sessionId) {
        return { agent: { id: sessionId, status: statusOf(sessionId) ?? 'idle', inbox: { nextTurn: [], nextStep: [] } } };
      },
    },
    get(name) {
      if (name === 'sessions') {
        return {
          get: (id) => (statusOf(id) === undefined ? undefined : { id }),
          list: () => items.map((item) => ({ id: item.sessionId })),
        };
      }
      if (name === 'workspaceRegistry') return { archivedSessionIds: state.archived };
      return undefined;
    },
    on() {},
    logger: { warn() {}, info() {} },
  };
  const core = createChiefCore({
    ctx,
    config: { persistState: false, mainBrainId: 's-root' },
    logger: ctx.logger,
    clock: () => 1_700_000_000_000,
    persist: false,
  });
  return { core, state };
}

const row = (over) => ({ cwd: 'C:/work', running: false, updatedAt: 7, ...over });

test('a row whose header is stale is listed by its projections', async () => {
  const { core } = makeHost([
    row({
      sessionId: 's-switched',
      title: '主脑',
      // Created as `dev`, switched to `chief` later: the header never changed.
      header: { agentPreset: 'dev' },
      projections: { values: { agentPreset: { ver: 2, seq: 12, val: 'chief' } } },
    }),
  ]);

  const listed = await core.listSessions({});

  assert.equal(listed.shown, 1);
  assert.equal(listed.entries[0].preset, 'chief');
  assert.equal(listed.entries[0].level, 3, 'no author: a tree root starts at rootLevel')
});

test('projections win when they disagree with the header', async () => {
  const { core } = makeHost([
    row({
      sessionId: 's-conflict',
      title: '码工',
      header: { agentPreset: 'chief' },
      projections: { values: { agentPreset: { ver: 1, seq: 3, val: 'dev' } } },
    }),
  ]);

  const listed = await core.listSessions({});

  assert.equal(listed.entries[0].preset, 'dev');
  // The header said `chief`, the projection said `dev`; reading the projection
  // is the point here. The row was opened by hand (no roster entry, no author),
  // so it is a tree root — 2.4.0 labels every root rootLevel, never 0,
  // and the graph draws no edge for it.
  assert.equal(listed.entries[0].level, 3, 'no author: a tree root starts at rootLevel')
});

test('a cached row shaped like projcache record.rows is understood', async () => {
  const { core } = makeHost([
    row({
      sessionId: 's-cached',
      title: '主脑',
      running: true,
      record: { rows: { agentPreset: { ver: 4, seq: 40, val: 'chief' } } },
    }),
  ]);

  const listed = await core.listSessions({});

  assert.equal(listed.entries[0].preset, 'chief');
  assert.equal(listed.entries[0].busy, true);
});
