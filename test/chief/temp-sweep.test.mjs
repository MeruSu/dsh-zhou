import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The cleanup side, 3.1.0. The rule this file protects: **only what the user put
 * in the table gets cleaned**. Everything else — a three-day-old session that
 * was never marked, a running turn, mail still waiting, a parent that is busy —
 * is left alone, and the log says which rule spared it.
 *
 * The sweep also must not run at boot: a Host that is still mounting plugins
 * should not be cleaning up after itself.
 */
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const archive = await import(`file://${join(root, 'temp-archive.js')}`);
const table = await import(`file://${join(root, 'lib', 'chief', 'temp-pending.js')}`);

const HOUR = 60 * 60_000;
const MINUTE = 60_000;

function withHome() {
  const home = mkdtempSync(join(tmpdir(), 'meru-sweep-'));
  mkdirSync(join(home, 'storages'), { recursive: true });
  const cleanup = () => rmSync(home, { recursive: true, force: true });
  return { home, cleanup };
}

function writeTable(file, entries) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
}

function readTable(file) {
  const data = JSON.parse(readFileSync(file, 'utf8'));
  return data.entries;
}

/** A Host stub: one list, one archive method, one live-agent map. */
function hostStub({ items = [], archived = [], archiveFails = false, agents = new Map() } = {}) {
  const archivedCalls = [];
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      if (name === 'workspaceRegistry') {
        return {
          archivedSessionIds: archived,
          async archiveSession(sessionId) {
            if (archiveFails) throw new Error('archive refused');
            archivedCalls.push(sessionId);
            archived.push(sessionId);
          },
        };
      }
      if (name === 'agents') return agents;
      if (name === 'sessions') return { get: () => undefined };
      if (name === 'sessionQuery') return undefined;
      return undefined;
    },
    sessionController: {
      async list() {
        return { items };
      },
    },
  };
  return { ctx, archivedCalls };
}

const row = (sessionId, over = {}) => ({
  sessionId,
  agentPreset: 'temp',
  title: `title-${sessionId}`,
  running: false,
  updatedAt: Date.now() - 200 * HOUR,
  ...over,
});

test('settings are seeded on first run, then read from the file the user edits', async () => {
  const { home, cleanup } = withHome();
  try {
    const file = archive.sweepConfigPath('', home);
    const defaults = archive.normalizeConfig({});

    const first = await archive.readSweepSettings({ file, defaults });
    assert.equal(first.reason, 'seeded');
    assert.equal(first.settings.sweepMinutes, 10);
    const seeded = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(seeded.sweepMinutes, 10);
    assert.equal(seeded.idleHours, 3);
    assert.equal(seeded.logRetentionDays, 7);

    writeFileSync(file, JSON.stringify({ sweepMinutes: 4, idleHours: 1 }));
    const second = await archive.readSweepSettings({ file, defaults });
    assert.equal(second.reason, 'ok');
    assert.equal(second.settings.sweepMinutes, 4);
    assert.equal(second.settings.idleHours, 1);
    // A field the user removed falls back to the default rather than to nothing.
    assert.equal(second.settings.logRetentionDays, 7);
  } finally {
    cleanup();
  }
});

test('a broken settings file falls back to the defaults and says so', async () => {
  const { home, cleanup } = withHome();
  try {
    const file = archive.sweepConfigPath('', home);
    writeFileSync(file, '{ broken');
    const read = await archive.readSweepSettings({ file, defaults: archive.normalizeConfig({ idleHours: 2 }) });
    assert.equal(read.reason, 'parse');
    assert.equal(read.settings.idleHours, 2);
  } finally {
    cleanup();
  }
});

test('only listed Sessions are cleaned; being old is not a reason', async () => {
  const { home, cleanup } = withHome();
  try {
    const pendingFile = table.pendingPath(home);
    const logPath = join(home, 'storages', 'sweep.log');
    writeTable(pendingFile, [{ sessionId: 's-list', addedAt: 1, reason: 'preset-temp' }]);
    const { ctx, archivedCalls } = hostStub({
      items: [
        row('s-list', { title: 'old but listed' }),
        row('s-unlisted', { title: 'older and not listed' }),
      ],
    });

    const outcome = await archive.sweepOnce({
      ctx,
      settings: archive.normalizeConfig({}),
      now: Date.now() + 100 * HOUR,
      logPath,
      pendingFile,
    });

    assert.equal(outcome.archived, 1);
    assert.deepEqual(archivedCalls, ['s-list']);
    assert.deepEqual(readTable(pendingFile), []);
    const log = readFileSync(logPath, 'utf8');
    assert.match(log, /ARCHIVED\tsession=s-list/);
    assert.doesNotMatch(log, /s-unlisted/);
  } finally {
    cleanup();
  }
});

test('a Session promoted out of temp leaves the table instead of being archived (3.28.0)', async () => {
  // Enrolment records what a Session was born as; the sweep has to honour what it
  // is now. A session created as `temp` and later given a real preset was taken
  // into service by someone, so this tick drops the row and archives nothing.
  const { home, cleanup } = withHome();
  try {
    const pendingFile = table.pendingPath(home);
    const logPath = join(home, 'storages', 'sweep.log');
    writeTable(pendingFile, [{ sessionId: 's-promoted', addedAt: 1, reason: 'preset-temp' }]);
    const { ctx, archivedCalls } = hostStub({
      items: [row('s-promoted', { agentPreset: 'hydrangea', title: 'promoted' })],
    });

    const outcome = await archive.sweepOnce({
      ctx,
      settings: archive.normalizeConfig({}),
      now: Date.now() + 100 * HOUR,
      logPath,
      pendingFile,
    });

    assert.equal(outcome.archived, 0);
    assert.deepEqual(archivedCalls, []);
    assert.deepEqual(readTable(pendingFile), [], 'the row is gone, so it is never looked at again');
    assert.match(readFileSync(logPath, 'utf8'), /SKIP\tsession=s-promoted\tpreset=hydrangea\t[^\n]*reason=promoted/);
  } finally {
    cleanup();
  }
});

test('a manual or is-temp row is still cleaned after a preset change', async () => {
  // Only `preset-temp` rows are promotions. `mps_temp` and `is_temp` are an
  // explicit "clean this one", and they do not carry the temp preset by design.
  const { home, cleanup } = withHome();
  try {
    const pendingFile = table.pendingPath(home);
    const logPath = join(home, 'storages', 'sweep.log');
    writeTable(pendingFile, [
      { sessionId: 's-manual', addedAt: 1, reason: 'manual' },
      { sessionId: 's-istem', addedAt: 1, reason: 'is-temp' },
    ]);
    const { ctx, archivedCalls } = hostStub({
      items: [
        row('s-manual', { agentPreset: 'prunus', title: 'manual' }),
        row('s-istem', { agentPreset: 'prunus', title: 'is-temp' }),
      ],
    });

    const outcome = await archive.sweepOnce({
      ctx,
      settings: archive.normalizeConfig({}),
      now: Date.now() + 100 * HOUR,
      logPath,
      pendingFile,
    });

    assert.equal(outcome.archived, 2);
    assert.deepEqual(archivedCalls.sort(), ['s-istem', 's-manual']);
  } finally {
    cleanup();
  }
});

test('a per-entry threshold from mps_temp beats the file-wide idleHours', async () => {
  const { home, cleanup } = withHome();
  try {
    const pendingFile = table.pendingPath(home);
    const logPath = join(home, 'storages', 'sweep.log');
    writeTable(pendingFile, [
      { sessionId: 's-short', addedAt: 1, reason: 'manual', minutes: 10 },
      { sessionId: 's-default', addedAt: 1, reason: 'manual' },
    ]);
    const { ctx, archivedCalls } = hostStub({
      items: [
        row('s-short', { title: 'ten minute rule', updatedAt: Date.now() - 20 * MINUTE }),
        row('s-default', { title: 'three hour rule', updatedAt: Date.now() - 20 * MINUTE }),
      ],
    });

    // Both are 20 minutes idle: only the one with its own 10-minute threshold
    // may go, and its log line has to name that rule instead of `idle>3h`.
    const outcome = await archive.sweepOnce({
      ctx,
      settings: archive.normalizeConfig({}),
      now: Date.now(),
      logPath,
      pendingFile,
    });

    assert.deepEqual(archivedCalls, ['s-short']);
    assert.equal(outcome.archived, 1);
    assert.deepEqual(readTable(pendingFile).map((entry) => entry.sessionId), ['s-default']);
    const log = readFileSync(logPath, 'utf8');
    assert.match(log, /ARCHIVED\tsession=s-short\t[^\n]*idle>10m/u);
    assert.match(log, /SKIP\tsession=s-default\t[^\n]*reason=not-idle/u);
  } finally {
    cleanup();
  }
});

test('a running turn, waiting mail, an archived Session and a busy parent are all spared', async () => {
  const { home, cleanup } = withHome();
  try {
    const pendingFile = table.pendingPath(home);
    const logPath = join(home, 'storages', 'sweep.log');
    writeTable(pendingFile, [
      { sessionId: 's-running', addedAt: 1, reason: 'preset-temp' },
      { sessionId: 's-mail', addedAt: 1, reason: 'preset-temp' },
      { sessionId: 's-archived', addedAt: 1, reason: 'preset-temp' },
      { sessionId: 's-sub', addedAt: 1, reason: 'subagent' },
      { sessionId: 's-idle', addedAt: 1, reason: 'preset-temp' },
    ]);
    const agents = new Map([
      ['s-mail', { status: 'idle', inbox: { nextTurn: [{ id: 1 }], nextStep: [] } }],
      ['s-sub', { status: 'idle', inbox: { nextTurn: [], nextStep: [] } }],
      ['s-parent', { status: 'running', inbox: { nextTurn: [], nextStep: [] } }],
    ]);
    const { ctx, archivedCalls } = hostStub({
      items: [
        row('s-running', { running: true }),
        row('s-mail'),
        row('s-archived'),
        row('s-sub', { parentSession: 's-parent' }),
        row('s-parent', { agentPreset: 'wisteria', running: true }),
        row('s-idle'),
      ],
      archived: ['s-archived'],
      agents,
    });

    const now = Date.now() + 100 * HOUR;
    const outcome = await archive.sweepOnce({
      ctx,
      settings: archive.normalizeConfig({}),
      now,
      logPath,
      pendingFile,
    });

    assert.deepEqual(archivedCalls, ['s-idle']);
    assert.equal(outcome.archived, 1);
    assert.equal(outcome.skipped, 4);
    const left = readTable(pendingFile).map((entry) => entry.sessionId);
    assert.deepEqual(left.sort(), ['s-archived', 's-mail', 's-running', 's-sub']);
    const log = readFileSync(logPath, 'utf8');
    assert.match(log, /SKIP\tsession=s-running\t[^\n]*reason=running/);
    assert.match(log, /SKIP\tsession=s-mail\t[^\n]*reason=inbox-pending/);
    assert.match(log, /SKIP\tsession=s-archived\t[^\n]*reason=archived/);
    assert.match(log, /SKIP\tsession=s-sub\t[^\n]*reason=parent-running/);
  } finally {
    cleanup();
  }
});

test('a failed archive is logged, kept for the next sweep, and does not stop the others', async () => {
  const { home, cleanup } = withHome();
  try {
    const pendingFile = table.pendingPath(home);
    const logPath = join(home, 'storages', 'sweep.log');
    writeTable(pendingFile, [
      { sessionId: 's-bad', addedAt: 1, reason: 'preset-temp' },
      { sessionId: 's-good', addedAt: 1, reason: 'preset-temp' },
    ]);
    const { ctx } = hostStub({ items: [row('s-bad'), row('s-good')], archiveFails: true });

    const outcome = await archive.sweepOnce({
      ctx,
      settings: archive.normalizeConfig({}),
      now: Date.now() + 100 * HOUR,
      logPath,
      pendingFile,
    });

    assert.equal(outcome.failed, 2);
    assert.equal(readTable(pendingFile).length, 2);
    const log = readFileSync(logPath, 'utf8');
    assert.equal(log.match(/ARCHIVE-FAIL/gu).length, 2);
  } finally {
    cleanup();
  }
});

test('a subagent whose parent ledger cannot be read is not half-removed', async () => {
  const { home, cleanup } = withHome();
  try {
    const pendingFile = table.pendingPath(home);
    const logPath = join(home, 'storages', 'sweep.log');
    writeTable(pendingFile, [{ sessionId: 's-orphan', addedAt: 1, reason: 'subagent' }]);
    const agents = new Map([['s-orphan', { status: 'idle', inbox: { nextTurn: [], nextStep: [] } }]]);
    const { ctx } = hostStub({
      items: [row('s-orphan', { parentSession: 's-parent' }), row('s-parent', { agentPreset: 'wisteria' })],
      agents,
    });

    const outcome = await archive.sweepOnce({
      ctx,
      settings: archive.normalizeConfig({}),
      now: Date.now() + 100 * HOUR,
      logPath,
      pendingFile,
    });

    assert.equal(outcome.removed, 0);
    assert.equal(outcome.failed, 1);
    assert.equal(readTable(pendingFile).length, 1);
    assert.match(readFileSync(logPath, 'utf8'), /REMOVE-FAIL\tsession=s-orphan/);
  } finally {
    cleanup();
  }
});

test('a subagent takes the removal path while a plain temporary Session is archived (3.1.0 split)', async () => {
  const { home, cleanup } = withHome();
  try {
    const pendingFile = table.pendingPath(home);
    const logPath = join(home, 'storages', 'sweep.log');
    writeTable(pendingFile, [
      { sessionId: 's-sub', addedAt: 1, reason: 'subagent' },
      { sessionId: 's-plain', addedAt: 1, reason: 'preset-temp' },
    ]);
    const agents = new Map([
      ['s-sub', { status: 'idle', inbox: { nextTurn: [], nextStep: [] } }],
      ['s-plain', { status: 'idle', inbox: { nextTurn: [], nextStep: [] } }],
    ]);
    const { ctx, archivedCalls } = hostStub({
      items: [row('s-sub', { parentSession: 's-parent' }), row('s-parent', { agentPreset: 'wisteria' }), row('s-plain')],
      agents,
    });

    const outcome = await archive.sweepOnce({
      ctx,
      settings: archive.normalizeConfig({}),
      now: Date.now() + 100 * HOUR,
      logPath,
      pendingFile,
    });

    assert.deepEqual(archivedCalls, ['s-plain'], 'only the plain temporary Session is archived');
    assert.equal(outcome.archived, 1);
    const log = readFileSync(logPath, 'utf8');
    // The subagent never reaches the archive call: with no readable parent ledger the
    // removal path fails loudly (REMOVE-FAIL), which is what proves it took that path.
    assert.match(log, /ARCHIVED\tsession=s-plain/);
    assert.match(log, /REMOVE-FAIL\tsession=s-sub/);
    assert.doesNotMatch(log, /ARCHIVED\tsession=s-sub/);
  } finally {
    cleanup();
  }
});

test('a removal that keeps failing is given up on, and says so', async () => {
  const { home, cleanup } = withHome();
  try {
    const pendingFile = table.pendingPath(home);
    const logPath = join(home, 'storages', 'sweep.log');
    writeTable(pendingFile, [{ sessionId: 's-stuck', addedAt: 1, reason: 'subagent' }]);
    const agents = new Map([['s-stuck', { status: 'idle', inbox: { nextTurn: [], nextStep: [] } }]]);
    const { ctx } = hostStub({
      items: [row('s-stuck', { parentSession: 's-parent' }), row('s-parent', { agentPreset: 'wisteria' })],
      agents,
    });
    const settings = archive.normalizeConfig({ sweepFailureLimit: 3 });
    const run = () => archive.sweepOnce({ ctx, settings, now: Date.now() + 100 * HOUR, logPath, pendingFile });

    await run();
    let log = readFileSync(logPath, 'utf8');
    assert.match(log, /REMOVE-FAIL\tsession=s-stuck\t[^\n]*reason=attempt 1\/3/u);
    assert.doesNotMatch(log, /final=yes/u);
    assert.equal(readTable(pendingFile).length, 1, 'the first failure keeps the entry');

    await run();
    log = readFileSync(logPath, 'utf8');
    assert.match(log, /REMOVE-FAIL\tsession=s-stuck\t[^\n]*reason=attempt 2\/3/u);
    assert.doesNotMatch(log, /final=yes/u);
    assert.equal(readTable(pendingFile).length, 1);

    const third = await run();
    log = readFileSync(logPath, 'utf8');
    assert.equal(third.failed, 1);
    // Two markers a reader can see at a glance: the line is final, and it says
    // it gave up. After that the entry is gone, so no fourth sweep retries it.
    assert.match(log, /REMOVE-FAIL\tsession=s-stuck\t[^\n]*reason=gave up after 3 attempt\(s\)[^\n]*\tfinal=yes/u);
    assert.deepEqual(readTable(pendingFile), []);

    await run();
    log = readFileSync(logPath, 'utf8');
    assert.equal(log.match(/REMOVE-FAIL/gu).length, 3, 'a given-up session is not retried again');
  } finally {
    cleanup();
  }
});

test('a smaller sweepFailureLimit gives up sooner', async () => {
  const { home, cleanup } = withHome();
  try {
    const pendingFile = table.pendingPath(home);
    const logPath = join(home, 'storages', 'sweep.log');
    writeTable(pendingFile, [{ sessionId: 's-stuck', addedAt: 1, reason: 'subagent' }]);
    const agents = new Map([['s-stuck', { status: 'idle', inbox: { nextTurn: [], nextStep: [] } }]]);
    const { ctx } = hostStub({
      items: [row('s-stuck', { parentSession: 's-parent' }), row('s-parent', { agentPreset: 'wisteria' })],
      agents,
    });
    const settings = archive.normalizeConfig({ sweepFailureLimit: 2 });
    const run = () => archive.sweepOnce({ ctx, settings, now: Date.now() + 100 * HOUR, logPath, pendingFile });

    await run();
    assert.equal(readTable(pendingFile).length, 1);
    await run();
    assert.match(readFileSync(logPath, 'utf8'), /reason=gave up after 2 attempt\(s\)[^\n]*\tfinal=yes/u);
    assert.deepEqual(readTable(pendingFile), []);
  } finally {
    cleanup();
  }
});

test('a corrupt table is treated as empty and reported, not as a reason to stop', async () => {
  const { home, cleanup } = withHome();
  try {
    const pendingFile = table.pendingPath(home);
    const logPath = join(home, 'storages', 'sweep.log');
    mkdirSync(dirname(pendingFile), { recursive: true });
    writeFileSync(pendingFile, '{ oops');
    const { ctx, archivedCalls } = hostStub({ items: [row('s-old')] });

    const outcome = await archive.sweepOnce({
      ctx,
      settings: archive.normalizeConfig({}),
      now: Date.now() + 100 * HOUR,
      logPath,
      pendingFile,
    });

    assert.equal(outcome.archived, 0);
    assert.deepEqual(archivedCalls, []);
    assert.match(readFileSync(logPath, 'utf8'), /ERROR\t.*reason=/u);
  } finally {
    cleanup();
  }
});

test('the log is trimmed to the retention window at the end of a sweep', async () => {
  const { home, cleanup } = withHome();
  try {
    const logPath = join(home, 'storages', 'sweep.log');
    const now = Date.now();
    const old = new Date(now - 10 * 24 * HOUR).toISOString();
    const fresh = new Date(now - 1 * HOUR).toISOString();
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, `${old}\tSKIP\tsession=s-old\n${fresh}\tSKIP\tsession=s-new\n`);

    const dropped = await archive.pruneLog(logPath, now, 7);

    assert.equal(dropped, 1);
    const text = readFileSync(logPath, 'utf8');
    assert.doesNotMatch(text, /s-old/);
    assert.match(text, /s-new/);
  } finally {
    cleanup();
  }
});

test('mounting schedules a timer and does not sweep at startup', async () => {
  const { home, cleanup } = withHome();
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const armed = [];
  let cleared = 0;
  let unrefCalls = 0;
  try {
    globalThis.setInterval = (fn, ms) => {
      const handle = { fn, ms, unref() { unrefCalls += 1; return handle; } };
      armed.push(handle);
      return handle;
    };
    globalThis.clearInterval = () => { cleared += 1; };
    process.env.DSH_HOME = home;

    const handlers = new Map();
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      on(name, handler) { handlers.set(name, handler); },
    };
    archive.apply(ctx, {});
    // Nothing ran yet: the sweep only happens when the timer fires.
    assert.equal(armed.length, 1);
    assert.equal(armed[0].ms, 10 * 60_000);
    assert.ok(unrefCalls >= 1);
    // Give a would-be immediate sweep time to finish, then check the traces it
    // would have left: seeding the settings file happens on the first sweep.
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(existsSync(join(home, 'storages', 'temp-sweep.json')), false);
    assert.equal(existsSync(join(home, 'storages', 'temp-auto-archive.log')), false);

    handlers.get('dispose')();
    assert.equal(cleared, 1);
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    delete process.env.DSH_HOME;
    cleanup();
  }
});
