import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The pending table and `mps_keep`, 3.1.0.
 *
 * The table is the only reason anything gets cleaned up, so it has to survive
 * the two ways a small JSON file goes wrong — being written twice at once, and
 * being edited into something that will not parse — without silently losing the
 * Sessions the user meant to keep. `mps_keep` is the way out of it, and it must
 * not invent an error when there is nothing to remove.
 */
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const table = await import(`file://${join(root, 'lib', 'chief', 'temp-pending.js')}`);
const { registerTools } = await import(`file://${join(root, 'lib', 'chief', 'tools.js')}`);

function withHome() {
  const home = mkdtempSync(join(tmpdir(), 'meru-pending-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const cleanup = () => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  };
  return { home, cleanup };
}

test('a missing table reads as empty, and the first write creates the directory', async () => {
  const { home, cleanup } = withHome();
  try {
    const file = join(home, 'storages', 'temp-pending.json');
    const missing = await table.readPending(file);
    assert.equal(missing.ok, true);
    assert.deepEqual(missing.entries, []);
    assert.equal(missing.reason, 'missing');

    const added = await table.addPending(file, { sessionId: 's-1', reason: 'preset-temp', addedAt: 100 });
    assert.equal(added.ok, true);
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(stored.entries, [{ sessionId: 's-1', addedAt: 100, reason: 'preset-temp' }]);
  } finally {
    cleanup();
  }
});

test('adding twice is idempotent, keeps the original timestamp, and may upgrade the reason', async () => {
  const { home, cleanup } = withHome();
  try {
    const file = join(home, 'storages', 'temp-pending.json');
    await table.addPending(file, { sessionId: 's-1', reason: 'preset-temp', addedAt: 100 });
    await table.addPending(file, { sessionId: 's-1', reason: 'preset-temp', addedAt: 999 });
    let entries = (await table.readPending(file)).entries;
    assert.equal(entries.length, 1);
    assert.equal(entries[0].addedAt, 100);

    // A Session created as `temp` that turns out to be a subagent must end up
    // marked as a subagent: removal and archiving are different outcomes.
    await table.addPending(file, { sessionId: 's-1', reason: 'subagent', addedAt: 1000 });
    entries = (await table.readPending(file)).entries;
    assert.equal(entries.length, 1);
    assert.equal(entries[0].reason, 'subagent');

    const added = await table.addPending(file, { sessionId: 's-2', reason: 'is-temp' });
    assert.equal(added.ok, true);
    const after = (await table.readPending(file)).entries;
    assert.deepEqual(after.map((entry) => entry.sessionId).sort(), ['s-1', 's-2']);
  } finally {
    cleanup();
  }
});

test('removing a Session that is not listed is not an error', async () => {
  const { home, cleanup } = withHome();
  try {
    const file = join(home, 'storages', 'temp-pending.json');
    const first = await table.removePending(file, 's-absent');
    assert.equal(first.ok, true);
    assert.equal(first.removed, false);

    await table.addPending(file, { sessionId: 's-1', reason: 'preset-temp' });
    await table.addPending(file, { sessionId: 's-2', reason: 'is-temp' });
    const second = await table.removePending(file, 's-1');
    assert.equal(second.removed, true);
    assert.deepEqual((await table.readPending(file)).entries.map((entry) => entry.sessionId), ['s-2']);
  } finally {
    cleanup();
  }
});

test('a corrupt table is reported, copied aside, then treated as empty', async () => {
  const { home, cleanup } = withHome();
  try {
    const file = join(home, 'storages', 'temp-pending.json');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{ "entries": [');
    const read = await table.readPending(file);
    assert.equal(read.ok, false);
    assert.equal(read.reason, 'parse');
    assert.deepEqual(read.entries, []);

    // A broken table must not stop a Session from being recorded, but the bytes
    // it held are the only record of what the user meant to keep — copy first.
    const added = await table.addPending(file, { sessionId: 's-1', reason: 'preset-temp' });
    assert.equal(added.ok, true);
    assert.equal(readFileSync(`${file}.corrupt`, 'utf8'), '{ "entries": [');
    assert.deepEqual((await table.readPending(file)).entries.map((entry) => entry.sessionId), ['s-1']);
  } finally {
    cleanup();
  }
});

function tempCtx(rows) {
  const regs = [];
  const ctx = {
    tools: {
      register(definition, options) {
        regs.push({ name: definition.name, definition, when: options?.when });
        return () => {};
      },
    },
    get() { return undefined; },
    logger: { info() {}, warn() {}, error() {} },
  };
  const core = {
    config: {},
    clock: () => 0,
    chef: {},
    async listSessions() { return { entries: rows }; },
    async resolveTarget() { throw new Error('not a resolvable alias'); },
  };
  return { ctx, regs, core };
}

test('mps_temp lists a Session, is idempotent, refuses unknown ids, and keeps subagents as subagents', async () => {
  const { home, cleanup } = withHome();
  try {
    const file = table.pendingPath(home);
    const rows = [
      { sessionId: 's-plain', name: 'plain', preset: 'prunus', origin: 'user', state: 'idle' },
      { sessionId: 's-child', name: 'child', preset: 'prunus', origin: 'subagent', state: 'idle' },
    ];
    const { ctx, regs, core } = tempCtx(rows);
    registerTools(ctx, core);
    const temp = regs.find((entry) => entry.name === 'mps_temp');
    assert.ok(temp, 'mps_temp should be registered');
    assert.equal(temp.when, undefined, 'mps_temp must be ungated: every preset may declare itself temporary');

    const first = await temp.definition.execute({ sessionId: 's-plain', minutes: 30 }, { agent: { id: 's-me' } });
    assert.equal(first.ok, true);
    assert.equal(first.action, 'listed');
    assert.equal(first.pending.reason, 'manual');
    assert.equal(first.pending.minutes, 30);
    let entries = (await table.readPending(file)).entries;
    assert.equal(entries.length, 1);
    assert.equal(entries[0].minutes, 30);

    // Listing again must not move the deadline, and must not add a second row.
    const again = await temp.definition.execute({ sessionId: 's-plain', minutes: 30 }, { agent: { id: 's-me' } });
    assert.equal(again.ok, true);
    assert.equal(again.action, 'already_listed');
    assert.equal(again.pending.addedAt, first.pending.addedAt);
    entries = (await table.readPending(file)).entries;
    assert.equal(entries.length, 1);

    const unknown = await temp.definition.execute({ sessionId: 's-nobody' }, { agent: { id: 's-me' } });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, 'E_TEMP_UNKNOWN_SESSION');
    assert.equal(unknown.action, 'none');

    const badMinutes = await temp.definition.execute({ sessionId: 's-plain', minutes: -5 }, { agent: { id: 's-me' } });
    assert.equal(badMinutes.ok, false);
    assert.equal(badMinutes.code, 'E_TEMP_ARGS');

    // A subagent is allowed in the table, but its reason stays `subagent`:
    // the sweep removes subagents and only archives plain Sessions.
    const child = await temp.definition.execute({ sessionId: 's-child' }, { agent: { id: 's-me' } });
    assert.equal(child.ok, true);
    assert.equal(child.pending.reason, 'subagent');
    assert.equal(child.pending.minutes, undefined);
  } finally {
    cleanup();
  }
});

test('mps_temp on an already listed subagent keeps the stronger reason', async () => {
  const { home, cleanup } = withHome();
  try {
    const file = table.pendingPath(home);
    await table.addPending(file, { sessionId: 's-child', reason: 'subagent', addedAt: 42 });
    const { ctx, regs, core } = tempCtx([
      { sessionId: 's-child', name: 'child', preset: 'prunus', origin: 'subagent', state: 'idle' },
    ]);
    registerTools(ctx, core);
    const temp = regs.find((entry) => entry.name === 'mps_temp');
    const outcome = await temp.definition.execute({ sessionId: 's-child' }, { agent: { id: 's-me' } });
    assert.equal(outcome.action, 'already_listed');
    assert.equal(outcome.pending.reason, 'subagent');
    assert.equal(outcome.pending.addedAt, 42);
  } finally {
    cleanup();
  }
});

function toolCtx() {
  const regs = [];
  const ctx = {
    tools: {
      register(definition, options) {
        regs.push({ name: definition.name, definition, when: options?.when });
        return () => {};
      },
    },
    get() { return undefined; },
    logger: { info() {}, warn() {}, error() {} },
  };
  return { ctx, regs };
}

test('mps_keep takes a Session out of the table and says nothing was listed when it was not', async () => {
  const { home, cleanup } = withHome();
  try {
    const file = table.pendingPath(home);
    await table.addPending(file, { sessionId: 's-keep', reason: 'preset-temp' });

    const { ctx, regs } = toolCtx();
    registerTools(ctx, { config: {}, clock: () => 0, chef: {} });
    const keep = regs.find((entry) => entry.name === 'mps_keep');
    assert.ok(keep, 'mps_keep should be registered');
    assert.equal(keep.when, undefined, 'mps_keep must be ungated: every preset may keep itself');

    const kept = await keep.definition.execute({ sessionId: 's-keep' }, { agent: { id: 's-me' } });
    assert.equal(kept.ok, true);
    assert.equal(kept.removed, true);
    assert.equal(kept.listed, true);
    assert.deepEqual((await table.readPending(file)).entries, []);

    const again = await keep.definition.execute({ sessionId: 's-keep' }, { agent: { id: 's-me' } });
    assert.equal(again.ok, true);
    assert.equal(again.removed, false);
    assert.equal(again.listed, false);
    assert.match(again.note, /本来就不会/u);
  } finally {
    cleanup();
  }
});

test('fifty concurrent adds keep all fifty rows (3.11.1: the table is written one call at a time)', async () => {
  const { home, cleanup } = withHome();
  try {
    const file = join(home, 'storages', 'temp-pending.json');
    const ids = Array.from({ length: 50 }, (_, index) => `s-burst-${index}`);
    // Every call reads, adds its own row and renames the whole file. Without a
    // queue the last rename wins and the other forty-nine rows are gone.
    await Promise.all(ids.map((sessionId) => table.addPending(file, { sessionId, reason: 'is-temp' })));
    const after = await table.readPending(file);
    assert.equal(after.entries.length, 50);
    assert.deepEqual(new Set(after.entries.map((row) => row.sessionId)), new Set(ids));
  } finally {
    cleanup();
  }
});

test('a hand-edited table is cleaned on read and on the next write: one row per id, no junk fields, sorted', async () => {
  const { home, cleanup } = withHome();
  try {
    const file = join(home, 'storages', 'temp-pending.json');
    mkdirSync(dirname(file), { recursive: true });
    const row = (extra) => ({ sessionId: 's-b', addedAt: 1, reason: 'is-temp', ...extra });
    writeFileSync(file, JSON.stringify({
      entries: [
        row({ minutes: 5 }),
        row({ reason: 'subagent', failures: 2 }),
        { sessionId: '', addedAt: 3, reason: 'manual' },
        { sessionId: 's-a', addedAt: 2, reason: 'manual', garbage: true, minutes: 'soon', failures: -3 },
      ],
    }), 'utf8');

    const read = await table.readPending(file);
    assert.deepEqual(read.entries.map((entry) => entry.sessionId), ['s-b', 's-a'], 'one row per id, file order kept');
    assert.equal(read.entries[0].reason, 'subagent', 'the stronger reason wins');
    assert.equal(read.entries[0].minutes, 5, 'a threshold survives the merge');
    assert.equal(read.entries[0].failures, 2, 'the failure count survives the merge');
    assert.equal(read.entries[1].garbage, undefined, 'unknown fields are dropped');
    assert.equal(read.entries[1].minutes, undefined, 'a non-numeric threshold is dropped');
    assert.equal(read.entries[1].failures, undefined, 'a negative count is dropped');

    await table.addPending(file, { sessionId: 's-c', reason: 'manual' });
    const onDisk = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(onDisk.entries.map((entry) => entry.sessionId), ['s-a', 's-b', 's-c'], 'written in a stable order');
    assert.equal(JSON.stringify(onDisk).includes('garbage'), false, 'the junk never reaches the file');
  } finally {
    cleanup();
  }
});

test('twenty adds and ten removes fired together end at ten rows', async () => {
  const { home, cleanup } = withHome();
  try {
    const file = join(home, 'storages', 'temp-pending.json');
    // Twenty adds fire at once, then ten removes of ids those adds create. All
    // of them are in flight together; the queue is FIFO, so the removes land
    // after the adds they name. The point is that none of the twenty adds and
    // none of the ten removes is lost on the way.
    const calls = [];
    for (let index = 0; index < 20; index += 1) calls.push(table.addPending(file, { sessionId: `s-mix-${index}`, reason: 'is-temp' }));
    for (let index = 0; index < 10; index += 1) calls.push(table.removePending(file, `s-mix-${index * 2}`));
    await Promise.all(calls);
    const after = await table.readPending(file);
    assert.equal(after.entries.length, 10, 'twenty adds minus ten removes');
    const present = new Set(after.entries.map((row) => row.sessionId));
    for (let index = 0; index < 10; index += 1) {
      assert.equal(present.has(`s-mix-${index * 2}`), false, `s-mix-${index * 2} was removed`);
      assert.equal(present.has(`s-mix-${index * 2 + 1}`), true, `s-mix-${index * 2 + 1} survived`);
    }
  } finally {
    cleanup();
  }
});

test('one failed write fails only that call, and the queue keeps going', async () => {
  const { home, cleanup } = withHome();
  try {
    const file = join(home, 'storages', 'temp-pending.json');
    // A directory where the table should be: the temp-file rename cannot land
    // on it, which is the same shape as ENOSPC/EPERM from the queue's view.
    mkdirSync(file, { recursive: true });
    const failed = await table.addPending(file, { sessionId: 's-lost', reason: 'is-temp' });
    assert.equal(failed.ok, false, 'the write is reported, not thrown');
    assert.match(String(failed.error ?? ''), /EPERM|EISDIR|EEXIST|ENOTEMPTY|EACCES/iu);

    // The queue is not wedged: once the obstruction is gone, the next call wins.
    rmSync(file, { recursive: true, force: true });
    const recovered = await table.addPending(file, { sessionId: 's-after', reason: 'is-temp' });
    assert.equal(recovered.ok, true);
    const after = await table.readPending(file);
    assert.deepEqual(after.entries.map((row) => row.sessionId), ['s-after']);
  } finally {
    cleanup();
  }
});

test('two tables in two homes write independently and both stay complete', async () => {
  const first = mkdtempSync(join(tmpdir(), 'meru-pending-a-'));
  const second = mkdtempSync(join(tmpdir(), 'meru-pending-b-'));
  try {
    const one = join(first, 'storages', 'temp-pending.json');
    const two = join(second, 'storages', 'temp-pending.json');
    await Promise.all([
      ...Array.from({ length: 20 }, (_, index) => table.addPending(one, { sessionId: `s-a-${index}`, reason: 'is-temp' })),
      ...Array.from({ length: 20 }, (_, index) => table.addPending(two, { sessionId: `s-b-${index}`, reason: 'manual' })),
    ]);
    assert.equal((await table.readPending(one)).entries.length, 20);
    assert.equal((await table.readPending(two)).entries.length, 20);
    assert.equal((await table.readPending(one)).entries.every((row) => row.sessionId.startsWith('s-a-')), true);
    assert.equal((await table.readPending(two)).entries.every((row) => row.sessionId.startsWith('s-b-')), true);
  } finally {
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});

test('removePending 带 onlyReason 时，别的理由写的行原样留着（3.35.0）', async () => {
  const { home, cleanup } = withHome();
  try {
    const file = join(home, 'storages', 'temp-pending.json');
    await table.addPending(file, { sessionId: 's-manual', reason: 'manual' });
    const kept = await table.removePending(file, 's-manual', { onlyReason: 'position-temp' });
    assert.equal(kept.ok, true);
    assert.equal(kept.removed, false);
    assert.equal(kept.listed, true);
    assert.deepEqual((await table.readPending(file)).entries.map((row) => row.sessionId), ['s-manual']);

    await table.addPending(file, { sessionId: 's-seat', reason: 'position-temp' });
    const removed = await table.removePending(file, 's-seat', { onlyReason: 'position-temp' });
    assert.equal(removed.removed, true);
    assert.deepEqual((await table.readPending(file)).entries.map((row) => row.sessionId), ['s-manual']);

    // 不给 onlyReason 仍是「整行删」—— mps_keep 走的就是这条路。
    const all = await table.removePending(file, 's-manual');
    assert.equal(all.removed, true);
    assert.deepEqual((await table.readPending(file)).entries, []);
  } finally {
    cleanup();
  }
});

test('position-temp 比 preset-temp 强、比 manual 弱：只升级不降级，也不动 addedAt', async () => {
  const { home, cleanup } = withHome();
  try {
    const file = join(home, 'storages', 'temp-pending.json');
    assert.equal(table.PENDING_REASONS.indexOf('position-temp') > table.PENDING_REASONS.indexOf('preset-temp'), true);
    assert.equal(table.PENDING_REASONS.indexOf('position-temp') < table.PENDING_REASONS.indexOf('manual'), true);

    await table.addPending(file, { sessionId: 's-1', reason: 'preset-temp', addedAt: 100 });
    await table.addPending(file, { sessionId: 's-1', reason: 'position-temp', addedAt: 200 });
    let [row] = (await table.readPending(file)).entries;
    assert.equal(row.reason, 'position-temp');
    assert.equal(row.addedAt, 100);

    await table.addPending(file, { sessionId: 's-1', reason: 'manual', addedAt: 300 });
    [row] = (await table.readPending(file)).entries;
    assert.equal(row.reason, 'manual');

    // 反向：一条 manual 不会被后到的 position-temp 降级。
    await table.addPending(file, { sessionId: 's-1', reason: 'position-temp', addedAt: 400 });
    [row] = (await table.readPending(file)).entries;
    assert.equal(row.reason, 'manual');
    assert.equal(row.addedAt, 100);
  } finally {
    cleanup();
  }
});
