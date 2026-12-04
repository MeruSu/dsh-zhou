/**
 * 3.16.0 — `mps_find` as an origin search.
 *
 * The question this tool now answers is "who did this, and when", which means
 * reading other Sessions' ledgers — including subagents. The tests drive the
 * scanner directly against a temp DSH home with hand-built multi-frame ledgers,
 * because the parts most likely to rot are the window, the tail pre-check and
 * the coverage report, not the formatting.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
import { searchLedgers } from '../../lib/chief/message-index.js';

let HOME = isolateDshHome();
const CASE = (name, fn) => test(name, () => {
  reset();
  return fn();
});

function reset() {
  HOME = mkdtempSync(join(tmpdir(), 'meru-find-'));
  isolateDshHome(HOME);
  return HOME;
}
const SLUG = '--C-work-demo--';

function ledgerPath(home, sessionId) {
  const dir = join(home, 'sessions', SLUG, sessionId);
  mkdirSync(dir, { recursive: true });
  return join(dir, 'session.v4.jsonl.zstd');
}

/** One ledger whose frames are written separately, so the tail is real. */
function writeLedger(home, sessionId, frames) {
  const path = ledgerPath(home, sessionId);
  const chunks = frames.map((events) => zstdCompressSync(Buffer.from(events.map((e) => JSON.stringify(e)).join('\n') + '\n')));
  writeFileSync(path, Buffer.concat(chunks));
  return path;
}

function userMessage(seq, time, text, id = `m-${seq}`) {
  return { type: 'user/message', seq, time, data: { id, role: 'user', content: [{ type: 'text', text }] } };
}

function assistantCall(seq, time, name, args, messageId = `a-${seq}`) {
  return {
    type: 'assistant/message',
    seq,
    time,
    data: { id: messageId, message: { id: messageId, role: 'assistant', content: [{ type: 'tool-call', id: `call-${seq}`, name, arguments: args }] } },
  };
}

const NOW = Date.UTC(2026, 11, 4, 5, 0, 0);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function describe(sessionId) {
  return { sessionId, title: `title ${sessionId}`, preset: 'dev', cwd: 'C:/work', leader: 's-lead' };
}

function scan(options = {}) {
  return searchLedgers({
    home: HOME,
    describe,
    question: 'deploy',
    mode: 'text',
    since: NOW - 7 * DAY,
    until: NOW,
    now: () => NOW,
    ...options,
  });
}

CASE('text mode finds the message that said it, with the Session and the id', async () => {
  writeLedger(HOME, 's-alpha', [[userMessage(1, NOW - HOUR, 'we should deploy after lunch')]]);
  const result = await scan();
  assert.equal(result.found, 1);
  assert.equal(result.hits[0].sessionId, 's-alpha');
  assert.equal(result.hits[0].session.title, 'title s-alpha');
  assert.equal(result.hits[0].messageId, 'm-1');
  assert.equal(result.hits[0].at, NOW - HOUR);
  assert.match(result.hits[0].snippet, /deploy/u);
});

CASE('actions mode finds who ran which command, by name and by argument', async () => {
  writeLedger(HOME, 's-beta', [[
    assistantCall(1, NOW - 2 * HOUR, 'pwsh', { command: 'npm run deploy' }),
    assistantCall(2, NOW - HOUR, 'apply_patch', { file: 'C:/work/deploy.md' }),
  ]]);
  const result = await scan({ mode: 'actions' });
  assert.equal(result.found, 2);
  assert.ok(result.hits.every((hit) => hit.kind === 'action'));
  assert.equal(result.hits[0].name, 'pwsh');
  assert.equal(result.hits[0].callId, 'call-1');
  assert.equal(result.hits[1].name, 'apply_patch');
});

CASE('both mode reports both kinds in one pass and decompresses each frame once', async () => {
  writeLedger(HOME, 's-gamma', [
    [userMessage(1, NOW - 3 * HOUR, 'deploy notes are in the repo')],
    [assistantCall(2, NOW - 2 * HOUR, 'pwsh', { command: 'npm run deploy' })],
  ]);
  const result = await scan({ mode: 'both' });
  assert.equal(result.found, 2);
  assert.deepEqual(result.hits.map((hit) => hit.kind).sort(), ['action', 'text']);
  assert.equal(result.stats.decompressCalls, 2, 'tail probe is reused, each frame is decompressed once');
});

CASE('a ledger whose newest frame is older than the window is skipped after one tiny decompress', async () => {
  writeLedger(HOME, 's-old', [
    [userMessage(1, NOW - 30 * DAY, 'we should deploy')],
    [userMessage(2, NOW - 29 * DAY, 'deploy again')],
  ]);
  const result = await scan({ since: NOW - DAY });
  assert.equal(result.found, 0);
  assert.equal(result.scanned.skipped, 1);
  assert.equal(result.stats.decompressCalls, 1, 'only the tail frame is touched');
  assert.ok(result.stats.decompressedBytes < 4096, `read ${result.stats.decompressedBytes} bytes`);
});

CASE('hits beyond the limit are counted but not returned, and the receipt says so', async () => {
  writeLedger(HOME, 's-many', [[
    userMessage(1, NOW - 3 * HOUR, 'deploy one'),
    userMessage(2, NOW - 2 * HOUR, 'deploy two'),
    userMessage(3, NOW - HOUR, 'deploy three'),
  ]]);
  const result = await scan({ limit: 1 });
  assert.equal(result.found, 3);
  assert.equal(result.hits.length, 1);
  assert.equal(result.withheld, 2);
});

CASE('a byte budget stops the scan and names the reason', async () => {
  writeLedger(HOME, 's-big', [[userMessage(1, NOW - HOUR, `deploy ${'x'.repeat(20000)}`)]]);
  writeLedger(HOME, 's-big2', [[userMessage(2, NOW - HOUR, `deploy ${'y'.repeat(20000)}`)]]);
  const result = await scan({ budgetBytes: 1 });
  assert.equal(result.stopReason, 'bytes');
  assert.equal(result.truncated, true);
});

CASE('the window really is what keeps old rows out', async () => {
  writeLedger(HOME, 's-window', [
    [userMessage(1, NOW - 3 * DAY, 'deploy long ago')],
    [userMessage(2, NOW - HOUR, 'deploy just now')],
  ]);
  const narrow = await scan({ since: NOW - 2 * HOUR });
  assert.equal(narrow.found, 1);
  assert.match(narrow.hits[0].snippet, /just now/u);
  const wide = await scan({ since: NOW - 7 * DAY });
  assert.equal(wide.found, 2);
});

CASE('frame-level timestamps prune events, not files: older frames in a live ledger are still skipped by time', async () => {
  writeLedger(HOME, 's-mixed', [
    [userMessage(1, NOW - 5 * DAY, 'deploy five days ago')],
    [userMessage(2, NOW - HOUR, 'deploy an hour ago')],
  ]);
  const result = await scan({ since: NOW - DAY });
  assert.equal(result.found, 1);
  assert.equal(result.scanned.files, 1, 'the file is read because its tail is in window');
});

CASE('nothing found still reports what was scanned', async () => {
  writeLedger(HOME, 's-quiet', [[userMessage(1, NOW - HOUR, 'unrelated chatter about lunch')]]);
  const result = await scan({ question: 'definitely-not-there' });
  assert.equal(result.found, 0);
  assert.equal(result.scanned.total, 1, 'the caller must see that a ledger existed');
  assert.equal(result.scanned.files, 1, 'and that it was read');
  assert.ok(result.scanned.bytes > 0, 'and how much was decompressed');
});

CASE('an unreadable ledger is counted, not thrown', async () => {
  const path = ledgerPath(HOME, 's-broken');
  writeFileSync(path, Buffer.from('not a zstd frame at all'));
  const result = await scan();
  assert.equal(result.scanned.skipped >= 1, true);
  assert.equal(typeof result.found, 'number');
});

CASE('a batch of three ledgers hands the event loop back at least twice', async () => {
  for (const id of ['s-one', 's-two', 's-three']) {
    writeLedger(HOME, id, [[userMessage(1, NOW - HOUR, `deploy ${id}`)]]);
  }
  let yields = 0;
  const result = await scan({
    yieldToEventLoop: async () => {
      yields += 1;
      await new Promise((resolve) => { setImmediate(resolve); });
    },
  });
  assert.equal(result.found, 3);
  assert.equal(yields, 2, 'three ledgers have two seams between them');
  assert.equal(result.stats.yields, 2, 'and the receipt counts the yields');
});

CASE('a cancelled scan stops before reading the next ledger and says why', async () => {
  for (const id of ['s-a', 's-b', 's-c']) {
    writeLedger(HOME, id, [[userMessage(1, NOW - HOUR, `deploy ${id}`)]]);
  }
  const controller = new AbortController();
  controller.abort();
  const result = await scan({ signal: controller.signal });
  assert.equal(result.stopReason, 'aborted');
  assert.equal(result.truncated, true);
  assert.equal(result.found, 0, 'a scan stopped at the door reads nothing');
});

CASE('the receipt echoes the mode it used and the window it actually read', async () => {
  writeLedger(HOME, 's-kid', [[assistantCall(1, NOW - HOUR, 'pwsh', { command: 'npm run deploy' })]]);
  const { createChiefCore } = await import('../../lib/chief/core.js');
  const logger = { info() {}, warn() {}, error() {} };
  const ctx = {
    logger,
    sessionController: {
      async list() {
        return { items: [{ sessionId: 's-kid', title: 'kid', preset: 'dev', cwd: 'C:/work', origin: 'subagent' }] };
      },
    },
    get() {
      return undefined;
    },
    on() {},
  };
  const core = createChiefCore({
    ctx,
    config: { persistState: false, audit: false },
    logger,
    clock: () => NOW,
    persist: false,
  });
  core.attach(ctx);

  const result = await core.find({ question: 'deploy', mode: 'actions', sender: { id: 's-me' } });
  assert.equal(result.mode, 'actions', 'the receipt says which mode answered');
  assert.equal(typeof result.window.from, 'string', 'the window start is always present');
  assert.equal(result.window.from, result.window.since, 'from and since are the same instant');
  assert.equal(result.window.from, new Date(NOW - 7 * DAY).toISOString(), 'no since asked for means the 7-day default, reported');
  assert.equal(result.window.until, undefined);
});

