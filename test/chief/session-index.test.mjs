import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createSessionIndex, listLedgers, summarize } from '../../lib/chief/session-index.js';

/**
 * A fake home: one ledger file per Session, with a controllable mtime. The
 * index only ever stats these files; the conversation behind them is injected
 * as a `read` stub, so the test never has to write real zstd frames.
 */
function makeHome(sessions) {
  const home = mkdtempSync(join(tmpdir(), 'zhou-index-'));
  for (const session of sessions) {
    const dir = join(home, 'sessions', session.slug ?? '--C-work--', session.id);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'session.v4.jsonl.zstd');
    writeFileSync(file, `frame:${session.id}`);
    const seconds = (session.mtime ?? 1_700_000_000_000) / 1000;
    utimesSync(file, seconds, seconds);
  }
  return home;
}

const assistant = (id, at, text = `answer ${id}`) => ({ type: 'assistant', id, at, text });
const user = (at, sourceKind = 'user') => ({ type: 'user', id: `u-${at}`, at, sourceKind });

test('3.21.3: listLedgers finds every Session and orders by newest write', () => {
  const home = makeHome([
    { id: 's-old', mtime: 1_700_000_000_000 },
    { id: 's-new', mtime: 1_700_000_500_000 },
    { id: 's-no-ledger', mtime: 0 },
  ]);
  rmSync(join(home, 'sessions', '--C-work--', 's-no-ledger'), { recursive: true, force: true });
  try {
    const ledgers = listLedgers(home);
    assert.deepEqual(ledgers.map((one) => one.sessionId), ['s-new', 's-old']);
    assert.ok(ledgers[0].path.endsWith('session.v4.jsonl.zstd'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('3.21.3: summarize keeps the last answer, its siblings and the human window', () => {
  const messages = [user(100), assistant('a-1', 110), user(120, 'agent-message'), user(130), assistant('a-2', 140)];
  const summary = summarize(messages, { maxChars: 5 });
  assert.equal(summary.last.id, 'a-2');
  assert.equal(summary.last.at, 140);
  assert.equal(summary.last.text, 'answ…');
  assert.deepEqual(summary.ids.map(([id]) => id), ['a-1', 'a-2']);
  assert.deepEqual(summary.users.map((one) => one.at), [100, 120, 130]);
  assert.deepEqual(summary.users.map((one) => one.sourceKind), ['user', 'agent-message', 'user']);
});

test('3.21.3: summarize keeps at most sixty ids and forty user messages', () => {
  const messages = [];
  for (let index = 0; index < 70; index += 1) messages.push(assistant(`a-${index}`, 1000 + index));
  for (let index = 0; index < 50; index += 1) messages.push(user(2000 + index));
  const summary = summarize(messages);
  assert.equal(summary.ids.length, 60);
  assert.equal(summary.ids[59][0], 'a-69');
  assert.equal(summary.users.length, 40);
  assert.equal(summary.users[39].at, 2049);
});

test('3.21.3: newestSince answers one item per Session and only what is newer', () => {
  const home = makeHome([
    { id: 's-a', mtime: 1_700_000_300_000 },
    { id: 's-b', mtime: 1_700_000_200_000 },
    { id: 's-quiet', mtime: 1_700_000_100_000 },
  ]);
  const read = (_home, sessionId) => ({
    ok: true,
    messages: sessionId === 's-quiet'
      ? [user(1_699_000_000_000), assistant('quiet-1', 1_699_000_100_000)]
      : [user(1_700_000_000_000), assistant(`${sessionId}-1`, 1_700_000_000_000), assistant(`${sessionId}-2`, 1_700_000_250_000)],
  });
  try {
    const index = createSessionIndex({ home, read, maxChars: 20 });
    const items = index.newestSince(1_700_000_150_000, { now: 1_700_000_300_000, hotMinutes: 600 });
    assert.deepEqual(items.map((one) => one.messageId), ['s-a-2', 's-b-2']);
    assert.ok(items.every((one) => one.at === 1_700_000_250_000));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('3.21.3: newestSince drops a Session nobody human answered in, and a muted one', () => {
  const home = makeHome([
    { id: 's-hot', mtime: 1_700_000_300_000 },
    { id: 's-agent-only', mtime: 1_700_000_300_000 },
    { id: 's-muted', mtime: 1_700_000_300_000 },
  ]);
  const read = (_home, sessionId) => ({
    ok: true,
    messages: [
      user(1_700_000_000_000, sessionId === 's-agent-only' ? 'agent-message' : 'user'),
      assistant(`${sessionId}-1`, 1_700_000_250_000),
    ],
  });
  try {
    const index = createSessionIndex({ home, read });
    const hot = index.newestSince(1_700_000_100_000, { now: 1_700_000_300_000, hotMinutes: 600 });
    assert.deepEqual(hot.map((one) => one.sessionId).sort(), ['s-hot', 's-muted']);
    const quiet = index.newestSince(1_700_000_100_000, { now: 1_700_000_300_000, hotMinutes: 600, muted: ['s-muted'] });
    assert.deepEqual(quiet.map((one) => one.sessionId), ['s-hot']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('3.21.3: a Session whose ledger did not change is not read twice', () => {
  const home = makeHome([{ id: 's-a', mtime: 1_700_000_300_000 }]);
  let reads = 0;
  const read = () => { reads += 1; return { ok: true, messages: [user(1_700_000_000_000), assistant('a-1', 1_700_000_250_000)] } };
  try {
    const index = createSessionIndex({ home, read });
    index.newestSince(1_700_000_100_000, { now: 1_700_000_300_000, hotMinutes: 600 });
    index.newestSince(1_700_000_100_000, { now: 1_700_000_300_000, hotMinutes: 600 });
    index.ownerOf('a-1');
    assert.equal(reads, 1, 'one read serves every question about an unchanged ledger');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('3.21.3: ownerOf finds the Session that holds a message, newest ledger first', () => {
  const home = makeHome([
    { id: 's-old', mtime: 1_700_000_000_000 },
    { id: 's-new', mtime: 1_700_000_500_000 },
  ]);
  const seen = [];
  const read = (_home, sessionId) => {
    seen.push(sessionId);
    return {
      ok: true,
      messages: sessionId === 's-new'
        ? [user(1), assistant('new-1', 2)]
        : [user(1), assistant('old-1', 2)],
    };
  };
  try {
    const index = createSessionIndex({ home, read });
    const verdict = index.ownerOf('old-1');
    assert.equal(verdict.sessionId, 's-old');
    assert.deepEqual(seen, ['s-new', 's-old'], 'the newest ledger is asked first and the scan stops at the hit');
    assert.equal(index.ownerOf('nobody').sessionId, '');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('3.21.3: ownerOf reports how much of the scan was served from the index', () => {
  const home = makeHome([
    { id: 's-a', mtime: 1_700_000_300_000 },
    { id: 's-b', mtime: 1_700_000_200_000 },
  ]);
  const read = (_home, sessionId) => ({ ok: true, messages: [assistant(`${sessionId}-1`, 5)] });
  try {
    const index = createSessionIndex({ home, read });
    index.newestSince(0, { hotOnly: false, now: 1_700_000_300_000 });
    const verdict = index.ownerOf('s-b-1');
    assert.equal(verdict.sessionId, 's-b');
    assert.equal(verdict.cached, 2, 'both ledgers were already known when the second question arrived');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
