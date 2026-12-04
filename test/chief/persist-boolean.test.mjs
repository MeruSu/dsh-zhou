/**
 * 3.6.3 — the roster save stops being a plain "write and hope".
 *
 * Three rules, in the same order `#saveState` already uses for `state.json`:
 *   1. a roster file that cannot be read is never overwritten;
 *   2. a save that would shrink the roster is refused — since 3.9.2 the file is
 *      merged back in before the write, so rows another process added are
 *      adopted and the row count can only grow. The guard below survives only
 *      as a backstop: the real protection against lost rows is that merge
 *      (`test/chief/roster-merge.test.mjs`), not this rule.
 *   3. the previous file is kept before the new one lands.
 *
 * And one honest answer: `persistNow()` reports whether the bytes reached the
 * disk AND read back as written, because a rename that returns is not proof.
 * `mps_set_info` copies that boolean into its receipt.
 *
 * Every case runs against a throwaway DSH_HOME — the real roster under
 * `C:\Users\DELL\.dsh\storages` is never touched.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { createChiefCore } from '../../lib/chief/core.js';
import { rosterPath } from '../../lib/chief/roster.js';
import { readStateSync, verifyStateText } from '../../lib/chief/state-store.js';
import { registerTools } from '../../lib/chief/tools.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
// Never let a test write the real DSH_HOME.
isolateDshHome();

/** A fresh home per test; the caller cleans it up. */
function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'meru-roster-'));
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true });
  return home;
}

/** A Host stub: enough for the constructor and for the roster touch. */
function makeCtx(warnings = []) {
  const rows = [{ sessionId: 'session-a', title: 'a', cwd: 'C:\\work', blank: false, updatedAt: 1 }];
  return {
    sessionController: {
      async list() { return { items: rows }; },
      async resolveAgent(id) { return { session: { id } }; },
    },
    get(name) {
      if (name === 'sessions') return { get: () => undefined, list: () => [] };
      return undefined;
    },
    on() {},
    logger: { warn(message) { warnings.push(String(message)); }, info() {} },
  };
}

/** Create a core bound to `home` through DSH_HOME, the way the Host does. */
function makeCore(home, warnings = []) {
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const ctx = makeCtx(warnings);
    return createChiefCore({ ctx, config: {}, logger: ctx.logger, persist: true });
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
}

/** A roster body with `count` rows, as the file would hold it. */
function rosterWith(count) {
  const entries = Array.from({ length: count }, (_value, index) => ({
    sessionId: `session-${index}`,
    title: `row ${index}`,
    createdBy: '',
    parentSession: '',
  }));
  return JSON.stringify({ version: 1, entries }, null, 0);
}

const short = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12);

test('verifyStateText tells a match from a mismatch and from an unreadable file', () => {
  const home = makeHome();
  const file = path.join(home, 'snapshot.json');
  const body = JSON.stringify({ entries: [{ sessionId: 'a' }] });
  fs.writeFileSync(file, body, 'utf8');

  const same = verifyStateText(file, body);
  assert.equal(same.ok, true);
  assert.equal(same.reason, 'ok');
  assert.equal(same.expected, short(body));
  assert.equal(same.actual, short(body));

  // One character off is a different file: that is the whole point of the check.
  const other = JSON.stringify({ entries: [{ sessionId: 'b' }] });
  const differs = verifyStateText(file, other);
  assert.equal(differs.ok, false);
  assert.equal(differs.reason, 'mismatch');
  assert.equal(differs.expected, short(other));
  assert.equal(differs.actual, short(body));
  assert.notEqual(differs.expected, differs.actual, 'the two digests have to differ');

  const missing = verifyStateText(path.join(home, 'nope.json'), body);
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'missing');
  assert.equal(missing.actual, '');

  fs.rmSync(home, { recursive: true, force: true });
});

test('an unreadable roster is refused and the file keeps its bytes', async () => {
  const home = makeHome();
  const warnings = [];
  const file = rosterPath(home);
  const broken = '{ nope, not json';
  fs.writeFileSync(file, broken, 'utf8');

  const core = makeCore(home, warnings);
  await core.rosterTouch({ sessionId: 'session-new' });

  assert.equal(await core.persistNow(), false, 'a refused save must not claim to have persisted');
  assert.equal(fs.readFileSync(file, 'utf8'), broken, 'the file on disk is byte-for-byte unchanged');
  assert.ok(
    warnings.some((line) => line.includes('could not be read')),
    `the refusal is logged (saw: ${warnings.join(' | ')})`,
  );

  fs.rmSync(home, { recursive: true, force: true });
});

test('a roster that grew while this process ran is adopted, not overwritten', async () => {
  const home = makeHome();
  const warnings = [];
  const core = makeCore(home, warnings);
  const file = rosterPath(home);
  // The file learns about three rows after this process loaded: it is ahead.
  // Since 3.9.2 the save reads the file back and merges, so those rows are
  // adopted instead of being overwritten by the smaller in-memory table.
  const three = rosterWith(3);
  fs.writeFileSync(file, three, 'utf8');
  await core.rosterTouch({ sessionId: 'session-only' });

  assert.equal(await core.persistNow(), true, 'the save lands');
  const rows = readStateSync(file).data.entries.map((entry) => entry.sessionId);
  for (const id of ['session-0', 'session-1', 'session-2', 'session-only']) {
    assert.ok(rows.includes(id), `${id} is in the file (saw ${rows.join(', ')})`);
  }

  fs.rmSync(home, { recursive: true, force: true });
});

test('a healthy save lands, keeps the previous file, and reports true', async () => {
  const home = makeHome();
  const core = makeCore(home);
  const file = rosterPath(home);
  await core.rosterTouch({ sessionId: 'session-keep' });

  assert.equal(await core.persistNow(), true);
  const first = readStateSync(file);
  assert.equal(first.ok, true);
  assert.ok(
    first.data.entries.some((entry) => entry.sessionId === 'session-keep'),
    'the row is in the file',
  );

  // A second save has something to keep: the previous file must be copied aside.
  await core.rosterTouch({ sessionId: 'session-second' });
  assert.equal(await core.persistNow(), true);
  const backups = fs.readdirSync(path.join(home, 'storages')).filter((name) => name.endsWith('.bak'));
  assert.ok(backups.length >= 1, `the previous roster was kept aside (saw: ${backups.join(', ') || 'none'})`);

  fs.rmSync(home, { recursive: true, force: true });
});

test('mps_set_info reports persisted: true when the write really lands', async () => {
  const home = makeHome();
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const regs = [];
    const rows = [
      { sessionId: 's-chief', title: 'chief', cwd: 'C:\\chief', projections: { values: { agentPreset: 'wisteria', title: 'chief' } } },
      { sessionId: 's-dev', title: 'dev', cwd: 'C:\\dev', projections: { values: { agentPreset: 'prunus', title: 'dev' } } },
    ];
    const ctx = {
      tools: {
        register(definition, options) {
          regs.push({ name: definition.name, definition, when: options?.when });
          return () => {};
        },
      },
      sessionController: {
        async list() { return { items: rows }; },
        async resolveAgent(id) { return { agent: { id, inbox: { nextTurn: [], nextStep: [] } } }; },
      },
      get(name) {
        if (name === 'sessions') return { get: () => undefined, list: () => [] };
        if (name === 'workspaceRegistry') return { archivedSessionIds: [] };
        return undefined;
      },
      on() {},
      logger: { warn() {}, info() {} },
    };
    const core = createChiefCore({ ctx, config: { mainBrainId: 's-chief' }, logger: ctx.logger, persist: true });
    core.attach(ctx);
    core.roster.upsert({ sessionId: 's-chief', title: 'chief', preset: 'wisteria' });
    core.roster.upsert({ sessionId: 's-dev', title: 'dev', preset: 'prunus', createdBy: 's-chief' });
    registerTools(ctx, core);
    const definition = regs.find((entry) => entry.name === 'mps_set_info').definition;
    const exec = {
      agent: {
        id: 's-chief',
        session: { header: { agentPreset: 'wisteria', cwd: 'C:\\' }, snapshotEvents: () => [] },
      },
    };
    const value = await definition.execute(
      { sessionId: 's-dev', description: 'keeps the preset honest', dry_run: false },
      exec,
    );
    assert.equal(value.ok, true, value.note);
    assert.equal(value.persisted, true, `the receipt says the disk took it (${value.note})`);
    const onDisk = JSON.parse(fs.readFileSync(rosterPath(home), 'utf8'));
    assert.equal(
      onDisk.entries.find((entry) => entry.sessionId === 's-dev')?.description,
      'keeps the preset honest',
      'persisted: true after the description is really in the file',
    );
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
