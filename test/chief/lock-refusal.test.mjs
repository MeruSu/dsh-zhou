/**
 * 3.12.0 — a refused lock must fail loudly.
 *
 * Two writers share the roster and the pending table. When the lock cannot be
 * had (another live process holds it), the rule is: never write anyway, and
 * never report the write as done. The 3.6.3 rule ("a failed read is evidence,
 * not licence") already existed for unreadable files; this pins the same
 * promise for the lock, where the tempting shortcut is to log and continue.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createChiefCore } from '../../lib/chief/core.js';
import { addPending, pendingPath } from '../../lib/chief/temp-pending.js';
import { configureFileLock } from '../../lib/chief/file-lock.js';
import { rosterPath } from '../../lib/chief/roster.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
isolateDshHome();

/** A DSH_HOME with `storages/`. */
function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'meru-lock-refusal-'));
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true });
  return home;
}

/**
 * A lock file naming a live process (us) that never expires: the waiter must
 * give up with `E_LOCK_BUSY` instead of stealing it.
 */
function hold(file) {
  fs.writeFileSync(`${file}.lock`, JSON.stringify({
    pid: process.pid, host: os.hostname(), createdAt: Date.now(), nonce: 'held-by-test',
  }));
}

test('the pending table refuses to write under a foreign lock and says so', async () => {
  const home = makeHome();
  const file = pendingPath(home);
  hold(file);
  configureFileLock({ enabled: true, waitMs: 150 });
  try {
    await assert.rejects(
      addPending(file, { sessionId: 'session-x', reason: 'manual' }),
      (err) => {
        assert.equal(err.code, 'E_LOCK_BUSY');
        assert.match(err.message, /held by pid \d+/u);
        return true;
      },
    );
  } finally {
    configureFileLock({ enabled: true });
  }
  assert.equal(fs.existsSync(file), false, 'nothing was written');
});

test('a blocked roster save is reported as not-persisted, with the lock error', async () => {
  const home = makeHome();
  const file = rosterPath(home);
  // Seed a readable roster so the save would otherwise succeed.
  fs.writeFileSync(file, JSON.stringify({ version: 1, entries: [{ sessionId: 's-a', title: 'a' }] }));
  hold(file);
  const ctx = {
    sessionController: {
      async list() { return { items: [{ sessionId: 's-a', title: 'a', cwd: 'C:\\work' }] }; },
      async resolveAgent(id) { return { session: { id } }; },
    },
    get() { return undefined; },
    on() {},
  };
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  let core;
  try {
    core = createChiefCore({
      ctx,
      config: { fileLock: { waitMs: 150 } },
      logger: { warn() {}, info() {} },
      persist: true,
    });
    // `persistNow` is the path `mps_set_info` uses; it must come back false.
    const saved = await core.persistNow();
    assert.equal(saved, false, 'the save is not reported as done');
    assert.equal(core.rosterWriteBlocked?.code, 'E_LOCK_BUSY', 'the receipt can say why');
    assert.match(core.rosterWriteBlocked.message, /held by pid \d+/u);
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify({ version: 1, entries: [{ sessionId: 's-a', title: 'a' }] }), 'the roster was not touched');
});
