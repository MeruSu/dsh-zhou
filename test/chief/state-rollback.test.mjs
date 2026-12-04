// Regression: a stale in-memory task snapshot must not roll a newer on-disk
// close back to `open` (and must not drop the note that came with it).
//
// Field evidence (2026-11-30): four cards were closed with notes, then
// `state.json` showed them `open` again; `t-74894a8042ad` even lost every note.
// The write path only merged when the file held MORE records than memory, so
// two Host processes with the same record count let the older snapshot win
// wholesale. `mergeStateSnapshots` also kept memory on every same-key conflict.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createChiefCore } from '../../lib/chief/core.js';
import { mergeStateSnapshots, readStateSync, statePaths } from '../../lib/chief/state-store.js';
import { isolateDshHome } from '../_helpers/temp-home.mjs';

// Never let a test write the real DSH_HOME.
isolateDshHome();

function snapshot(tasks) {
  return {
    version: 3,
    ledger: { threads: [], inbound: [], messages: [] },
    leases: { leases: [] },
    roles: { roles: [] },
    tasks: { tasks },
    attentions: { attentions: [] },
    elevated: [],
    permissionGrants: [],
  };
}

function task({ taskId = 't-1', status, updatedAt, closedAt, notes = [] } = {}) {
  return {
    taskId,
    title: 'rollback fixture',
    status,
    owner: 'session-a',
    createdAt: 100,
    updatedAt,
    ...closedAt === undefined ? {} : { closedAt },
    notes,
  };
}

test('a newer on-disk close replaces a stale in-memory open record', () => {
  const stale = snapshot([task({ status: 'open', updatedAt: 100 })]);
  const fresh = snapshot([
    task({
      status: 'done',
      updatedAt: 200,
      closedAt: 200,
      notes: [{ at: 200, by: 'session-a', text: 'shipped' }],
    }),
  ]);

  const merged = mergeStateSnapshots(stale, fresh);
  assert.equal(merged.tasks.tasks.length, 1);
  assert.equal(merged.tasks.tasks[0].status, 'done', 'the newer disk record must win');
  assert.equal(merged.tasks.tasks[0].notes.length, 1, 'the note carried by the close must survive');
  assert.equal(merged.tasks.tasks[0].notes[0].text, 'shipped');
});

test('a newer in-memory close still beats an older disk record', () => {
  const fresh = snapshot([task({ status: 'done', updatedAt: 200, closedAt: 200 })]);
  const stale = snapshot([task({ status: 'open', updatedAt: 100 })]);

  const merged = mergeStateSnapshots(fresh, stale);
  assert.equal(merged.tasks.tasks[0].status, 'done', 'this process newer intent is kept');
});

/** A fresh home per test; the caller cleans it up. */
function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'meru-rollback-'));
  fs.mkdirSync(path.join(home, 'session-core'), { recursive: true });
  return home;
}

/** A Host stub: enough for construction. */
function makeCtx() {
  return {
    sessionController: {
      async list() { return { items: [] }; },
      async resolveAgent(id) { return { session: { id } }; },
    },
    get() { return undefined; },
    on() {},
    logger: { warn() {}, info() {} },
  };
}

/** Create a core bound to `home` through DSH_HOME, the way the Host does. */
function makeCore(home) {
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    return createChiefCore({ ctx: makeCtx(), config: {}, logger: makeCtx().logger, persist: true });
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
}

test('persistNow does not roll a newer disk close back to open', async () => {
  const home = makeHome();
  const { file } = statePaths(home);
  try {
    // This process boots while the card is open and holds that stale snapshot.
    fs.writeFileSync(file, JSON.stringify(snapshot([task({ status: 'open', updatedAt: 100 })])), 'utf8');
    const core = makeCore(home);
    assert.equal(core.taskLedger.tasks.get('t-1').status, 'open');

    // Another Host closes it, with a note, behind this process's back.
    const closed = snapshot([
      task({
        status: 'done',
        updatedAt: 200,
        closedAt: 200,
        notes: [{ at: 200, by: 'session-a', text: 'shipped' }],
      }),
    ]);
    fs.writeFileSync(file, JSON.stringify(closed), 'utf8');

    await core.persistNow();

    const saved = readStateSync(file);
    assert.equal(saved.ok, true);
    const row = saved.data.tasks.tasks.find((entry) => entry.taskId === 't-1');
    assert.equal(row.status, 'done', 'the save must not overwrite the newer close');
    assert.equal(row.notes.length, 1, 'the save must not drop the note');
    assert.equal(row.notes[0].text, 'shipped');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
