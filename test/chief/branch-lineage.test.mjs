// 1.2.7: branch lineage — `forkedFrom` on the roster, and the one-time backfill.
//
// `mps_expand` is visible only to a branch, so the facts it reads must be right:
// the roster row written by every fork path, the hand-off sidecar that predates
// 1.2.7, and the migration that copies the sidecar onto rows written before it.
// Everything runs in a throwaway DSH_HOME (the core binds to `process.env.DSH_HOME`,
// so the env var is swapped, never the live home).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createChiefCore } from '../../lib/chief/core.js';
import { RosterLedger } from '../../lib/chief/roster.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
// Never let a test write the real DSH_HOME (2026-11-29 residue in state.json).
isolateDshHome();

const clock = () => Date.UTC(2026, 10, 29, 3, 0, 0);
const previousHome = process.env.DSH_HOME;

function tempHome() {
  const home = join(tmpdir(), `meru-branch-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(join(home, 'storages'), { recursive: true });
  mkdirSync(join(home, 'handoff-fork'), { recursive: true });
  return home;
}

function writeRoster(home, entries, extra = {}) {
  writeFileSync(
    join(home, 'storages', 'agent-roster.json'),
    `${JSON.stringify({ version: 1, createdByBackfillVersion: 1, entries, ...extra })}\n`,
    'utf8',
  );
}

function writeSidecar(home, pairs) {
  const entries = pairs.map(([child, parent]) => ({ child, parent, mode: 'cards', createdAt: '2026-11-29T10:00:00.000Z' }));
  writeFileSync(join(home, 'handoff-fork', 'history.json'), `${JSON.stringify({ version: 1, entries })}\n`, 'utf8');
}

/** Build a core bound to `home`, and always restore the previous DSH_HOME. */
function core(home) {
  process.env.DSH_HOME = home;
  const ctx = {
    get() { return undefined; },
    logger: { info() {}, warn() {} },
    tools: { register() { return () => {}; } },
    sessionController: { async list() { return { items: [] }; } },
  };
  return createChiefCore({
    ctx,
    config: { audit: false, taskCards: false, taskTimeouts: false, taskReceipts: false },
    logger: ctx.logger,
    clock,
    persist: true,
  });
}

function cleanup(home) {
  if (previousHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
}

const row = (sessionId, forkedFrom = '') => ({
  title: sessionId,
  sessionId,
  preset: 'captain',
  domain: '',
  description: '',
  state: 'active',
  lastInvokedAt: 0,
  lastActivityAt: 0,
  addedAt: 0,
  addedBy: '',
  createdBy: '',
  parentSession: '',
  forkedFrom,
});

test('ledger: the backfill fills only empty forkedFrom, and never runs twice', () => {
  const ledger = new RosterLedger({ clock });
  ledger.upsert({ sessionId: 'child-a', title: 'child-a' });
  ledger.upsert({ sessionId: 'child-b', title: 'child-b', forkedFrom: 'keep-me' });

  const summary = ledger.backfillForkedFrom(new Map([['child-a', 'parent-1'], ['child-b', 'parent-1'], ['ghost', 'parent-1']]));
  assert.equal(summary.filled, 1, 'only the empty row is filled');
  assert.equal(summary.skipped, 1, 'an existing value is never overwritten');
  assert.equal(summary.failed, 1, 'an unknown child is counted, not invented');
  assert.deepEqual(summary.list, [{ sessionId: 'child-a', parentId: 'parent-1' }]);
  assert.equal(ledger.get('child-b').forkedFrom, 'keep-me');

  const again = ledger.backfillForkedFrom(new Map([['child-a', 'parent-2']]));
  assert.equal(again.filled, 0, 'the version marker makes the migration idempotent');
  assert.equal(ledger.get('child-a').forkedFrom, 'parent-1');
  assert.equal(ledger.toJSON().branchBackfillVersion, 1);
});

test('the version marker survives a save/restore roundtrip', () => {
  const ledger = new RosterLedger({ clock });
  ledger.upsert({ sessionId: 'c', title: 'c' });
  ledger.backfillForkedFrom(new Map([['c', 'p']]));
  const restored = new RosterLedger({ clock });
  restored.restore(JSON.parse(JSON.stringify(ledger.toJSON())));
  assert.equal(restored.branchBackfillVersion, 1);
  assert.equal(restored.get('c').forkedFrom, 'p');
});

test('a roster row with forkedFrom makes the Session a branch', () => {
  const home = tempHome();
  try {
    writeRoster(home, [row('plain'), row('branch-1', 'parent-1')]);
    const c = core(home);
    assert.equal(c.isBranchSession('branch-1'), true);
    assert.equal(c.isBranchSession('plain'), false);
    assert.equal(c.isBranchSession(''), false);
    assert.equal(c.isBranchSession(undefined), false);
  } finally {
    cleanup(home);
  }
});

test('the hand-off sidecar marks a branch and backfills the row, once', async () => {
  const home = tempHome();
  try {
    writeRoster(home, [row('legacy-child')]);
    writeSidecar(home, [['legacy-child', 'parent-9']]);
    const c = core(home);
    assert.equal(c.isBranchSession('legacy-child'), true, 'the sidecar alone is enough to see the branch');
    const reportPath = join(home, 'storages', 'agent-roster.backfill-forkedFrom.json');
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.deepEqual(report.pairs, [{ sessionId: 'legacy-child', parentId: 'parent-9' }], 'the migration reports the pairs it wrote');
    await c.persistNow();

    const persisted = JSON.parse(readFileSync(join(home, 'storages', 'agent-roster.json'), 'utf8'));
    assert.equal(persisted.entries.find((entry) => entry.sessionId === 'legacy-child').forkedFrom, 'parent-9');
    assert.equal(persisted.branchBackfillVersion, 1);

    const second = core(home);
    assert.equal(second.isBranchSession('legacy-child'), true);
    const after = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.deepEqual(after.pairs, report.pairs, 'a second load does not rewrite the report');
  } finally {
    cleanup(home);
  }
});

test('a branch without a roster row is still a branch, and stays out of the roster', () => {
  const home = tempHome();
  try {
    writeRoster(home, [row('plain')]);
    writeSidecar(home, [['orphan-child', 'parent-4']]);
    const c = core(home);
    assert.equal(c.isBranchSession('orphan-child'), true);
    const persisted = JSON.parse(readFileSync(join(home, 'storages', 'agent-roster.json'), 'utf8'));
    assert.equal(persisted.entries.some((entry) => entry.sessionId === 'orphan-child'), false, 'a lineage fact never enrolls a Session');
  } finally {
    cleanup(home);
  }
});

test('rosterTouch with forkedFrom makes the branch visible immediately', async () => {
  const home = tempHome();
  try {
    writeRoster(home, []);
    const c = core(home);
    assert.equal(c.isBranchSession('fresh-child'), false);
    await c.rosterTouch({ sessionId: 'fresh-child', title: 'fresh', forkedFrom: 'parent-3', callerId: undefined });
    assert.equal(c.isBranchSession('fresh-child'), true, 'no restart is needed between creation and the next step');
  } finally {
    cleanup(home);
  }
});
