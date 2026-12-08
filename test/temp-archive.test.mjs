import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The cleanup table's session hook, 3.1.0, plus the day-file log target, 3.3.0.
 *
 * The sweep itself is tested next to it (`test/chief/temp-sweep.test.mjs`); what
 * this file pins is the other half of the rule: a Session is enrolled when it is
 * created as `temp`, created with `is_temp`, or created as a subagent — and a
 * plain Session is never enrolled just for existing.
 *
 * 3.3.0 adds the log's new shape: the log is now one file per day inside a
 * directory. `appendLine` and `pruneLog` keep their signatures exactly, so the
 * thirty-odd call sites did not change; what changed is what they mean.
 */
import { appendLine, normalizeConfig, pruneLog, recordCreated, resolveLogPath } from '../temp-archive.js';
import { readPending } from '../lib/chief/temp-pending.js';

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'temp-archive-'));
  return {
    dir,
    file: join(dir, 'storages', 'temp-pending.json'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const logger = { info() {}, warn() {}, error() {} };

const at = (year, month, day, hour = 12) => new Date(year, month - 1, day, hour, 0, 0).getTime();

test('the temp preset is enrolled as preset-temp', async () => {
  const { file, cleanup } = scratch();
  try {
    const reason = await recordCreated({ file, payload: { sessionId: 's-temp', agentPreset: 'temp' }, logger });
    assert.equal(reason, 'preset-temp');
    const table = await readPending(file);
    assert.deepEqual(table.entries.map((entry) => [entry.sessionId, entry.reason]), [['s-temp', 'preset-temp']]);
  } finally {
    cleanup();
  }
});

test('a subagent is enrolled as subagent, even when its preset is not temp', async () => {
  const { file, cleanup } = scratch();
  try {
    const reason = await recordCreated({
      file,
      payload: { sessionId: 's-sub', agentPreset: 'prunus', parentSession: 's-parent' },
      logger,
    });
    assert.equal(reason, 'subagent');
    const table = await readPending(file);
    assert.equal(table.entries[0].reason, 'subagent');
  } finally {
    cleanup();
  }
});

test('a Session instance (the shape the Host really sends) enrolls a subagent', async () => {
  // `session/created` hands the listener a Session, not a flat payload: the id
  // is `session.id` and everything else lives on `session.header`. Before
  // 3.24.x this test did not exist and the hook read a shape the Host never
  // sends, so no subagent was ever enrolled even though the rule was right.
  const { file, cleanup } = scratch();
  try {
    const reason = await recordCreated({
      file,
      now: at(2026, 12, 7) + 60_000,
      payload: {
        id: 's-real',
        header: {
          version: 4,
          id: 's-real',
          createdAt: at(2026, 12, 7),
          cwd: 'C:/work',
          isSeeded: false,
          origin: 'subagent',
          parentSession: 's-parent',
          agentPreset: 'prunus',
        },
      },
      logger,
    });
    assert.equal(reason, 'subagent');
    const table = await readPending(file);
    assert.deepEqual(table.entries.map((entry) => [entry.sessionId, entry.reason]), [['s-real', 'subagent']]);
  } finally {
    cleanup();
  }
});

test('a re-instantiated Session is not enrolled again (3.28.0)', async () => {
  // `session/created` fires on every instantiation — a cold read, a Host
  // restart, a schedule wake. Only a header dated now is a birth. Without this
  // the table would be rebuilt on every boot, and a Session promoted out of
  // `temp` would be deleted a few sweeps later even though it is in use.
  const { file, cleanup } = scratch();
  try {
    const reason = await recordCreated({
      file,
      now: at(2026, 12, 8, 9),
      payload: {
        id: 's-again',
        header: {
          version: 4,
          id: 's-again',
          createdAt: at(2026, 12, 5, 9),
          cwd: 'C:/work',
          isSeeded: false,
          origin: 'root',
          parentSession: '',
          agentPreset: 'temp',
        },
      },
      logger,
    });
    assert.equal(reason, '');
    assert.deepEqual((await readPending(file)).entries, []);
  } finally {
    cleanup();
  }
});

test('a freshly created temp Session is still enrolled', async () => {
  const { file, cleanup } = scratch();
  try {
    const reason = await recordCreated({
      file,
      now: at(2026, 12, 8, 9),
      payload: {
        id: 's-new',
        header: {
          version: 4,
          id: 's-new',
          createdAt: at(2026, 12, 8, 9) - 60_000,
          cwd: 'C:/work',
          isSeeded: false,
          origin: 'root',
          parentSession: '',
          agentPreset: 'temp',
        },
      },
      logger,
    });
    assert.equal(reason, 'preset-temp');
    assert.deepEqual((await readPending(file)).entries.map((entry) => entry.sessionId), ['s-new']);
  } finally {
    cleanup();
  }
});

test('a Session instance with the temp preset is enrolled as preset-temp', async () => {
  const { file, cleanup } = scratch();
  try {
    const reason = await recordCreated({
      file,
      payload: { id: 's-real-temp', header: { id: 's-real-temp', isSeeded: false, agentPreset: 'temp' } },
      logger,
    });
    assert.equal(reason, 'preset-temp');
  } finally {
    cleanup();
  }
});

test('a plain Session instance (no origin, no parent, no temp) stays out of the queue', async () => {
  const { file, cleanup } = scratch();
  try {
    const reason = await recordCreated({
      file,
      payload: { id: 's-real-plain', header: { id: 's-real-plain', isSeeded: false, agentPreset: 'prunus' } },
      logger,
    });
    assert.equal(reason, '');
    const table = await readPending(file);
    assert.deepEqual(table.entries, []);
  } finally {
    cleanup();
  }
});

test('an ordinary Session is never enrolled just for being created', async () => {
  const { file, cleanup } = scratch();
  try {
    const reason = await recordCreated({ file, payload: { sessionId: 's-plain', agentPreset: 'prunus' }, logger });
    assert.equal(reason, '');
    const table = await readPending(file);
    assert.deepEqual(table.entries, []);
  } finally {
    cleanup();
  }
});

test('an explicit is_temp is honoured by the caller that owns it, not by this hook', async () => {
  // `mps_new` writes the entry itself (it knows about `is_temp` before the
  // Session header exists); `session/created` only sees preset and parent.
  const { file, cleanup } = scratch();
  try {
    const reason = await recordCreated({ file, payload: { sessionId: 's-x', agentPreset: 'prunus', isTemp: true }, logger });
    assert.equal(reason, '');
    const table = await readPending(file);
    assert.deepEqual(table.entries, []);
  } finally {
    cleanup();
  }
});

test('the log path defaults to a DIRECTORY, one file per day', () => {
  const path = resolveLogPath(undefined, 'C:/tmp/home');
  assert.equal(path, join('C:/tmp/home', 'storages', 'temp-auto-archive'));
});

test('an explicit log path is still a single file, exactly as before', () => {
  const path = resolveLogPath('C:/tmp/some.log', 'C:/tmp/home');
  assert.equal(path, 'C:/tmp/some.log');
});

test("appendLine writes into today's file under the directory target", async () => {
  const { dir, cleanup } = scratch();
  try {
    const logPath = resolveLogPath(undefined, dir);
    await appendLine(logPath, '2026-12-03T12:00:00.000Z INFO first', { now: at(2026, 12, 3) });
    const file = join(logPath, '2026-12-03.log');
    assert.match(readFileSync(file, 'utf8'), /INFO first/);
  } finally {
    cleanup();
  }
});

test('appendLine keeps a single-file target working (operator override)', async () => {
  const { dir, cleanup } = scratch();
  try {
    const explicit = join(dir, 'keep.log');
    await appendLine(explicit, '2026-12-03T12:00:00.000Z INFO hello');
    assert.match(readFileSync(explicit, 'utf8'), /INFO hello/);
  } finally {
    cleanup();
  }
});

test('pruneLog on a directory deletes expired days and reports how many', async () => {
  const { dir, cleanup } = scratch();
  try {
    const logPath = resolveLogPath(undefined, dir);
    mkdirSync(logPath, { recursive: true });
    writeFileSync(join(logPath, '2026-09-01.log'), 'old\n');
    writeFileSync(join(logPath, '2026-12-02.log'), 'new\n');
    const removed = await pruneLog(logPath, at(2026, 12, 3), 7);
    assert.equal(removed, 1);
    assert.match(readFileSync(join(logPath, '2026-12-02.log'), 'utf8'), /new/);
  } finally {
    cleanup();
  }
});

test('pruneLog leaves a non-day file alone even when it is ancient', async () => {
  const { dir, cleanup } = scratch();
  try {
    const logPath = resolveLogPath(undefined, dir);
    mkdirSync(logPath, { recursive: true });
    writeFileSync(join(logPath, 'README.md'), 'keep\n');
    writeFileSync(join(logPath, '2026-09-01.log'), 'old\n');
    const removed = await pruneLog(logPath, at(2026, 12, 3), 7);
    assert.equal(removed, 1, 'only the expired DAY went');
    assert.match(readFileSync(join(logPath, 'README.md'), 'utf8'), /keep/);
  } finally {
    cleanup();
  }
});

test('sweep defaults are unchanged by 3.3.0', () => {
  const config = normalizeConfig({});
  assert.equal(config.sweepMinutes, 10);
  assert.equal(config.idleHours, 3);
  assert.equal(config.logRetentionDays, 7);
});
