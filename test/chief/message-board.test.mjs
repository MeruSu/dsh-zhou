import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Reading the archive back, 3.3.0.
 *
 * Three properties matter, and each of them protects a different failure:
 *
 *  - **A page never carries bodies.** 200 full messages is tens of megabytes
 *    over a local HTTP route; the drawer fetches one body when it needs it.
 *  - **A broken line is counted, not fatal.** One truncated append (power lost
 *    mid-write) must not blank the day it is in.
 *  - **The cursor is exclusive.** An inclusive boundary makes an infinite
 *    scroll loop, which looks like a hang rather than a bug.
 */
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const { DEFAULT_PAGE, MAX_PAGE, describeMessages, listDays, matcher, project, readDay, readMessage } =
  await import(`file://${join(root, 'lib', 'chief', 'message-board.js')}`);
const { messagesDir } = await import(`file://${join(root, 'lib', 'chief', 'message-archive.js')}`);

const at = (year, month, day, hour = 12) => new Date(year, month - 1, day, hour, 0, 0).getTime();

const record = (over = {}) => ({
  messageId: 'm-1',
  at: at(2026, 12, 3),
  atIso: new Date(at(2026, 12, 3)).toISOString(),
  from: { id: 'sess-a', title: 'A' },
  to: { id: 'sess-b', title: 'B' },
  threadId: 'th-1',
  taskId: null,
  kind: 'notice',
  closing: false,
  hop: 1,
  chars: 4,
  text: '正文',
  truncated: false,
  bodyFile: null,
  delivered: { injected: 'followup', deliveredAtHead: false, headReason: 'cooldown', repeats: 0 },
  ...over,
});

function withHome() {
  const home = mkdtempSync(join(tmpdir(), 'meru-board-'));
  const dir = messagesDir(home);
  mkdirSync(dir, { recursive: true });
  return {
    home,
    dir,
    write(name, records) {
      const body = records.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join('\n');
      writeFileSync(join(dir, name), `${body}\n`);
    },
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}

test('project drops the body and keeps what the card draws', () => {
  const projected = project(record({ messageId: 'x', chars: 999 }));
  assert.equal(projected.messageId, 'x');
  assert.equal(projected.chars, 999);
  assert.equal(projected.text, undefined, 'the body never reaches a page');
  assert.equal(projected.fromTitle, 'A');
  assert.equal(projected.headReason, 'cooldown');
});

test('listDays returns only day files, newest first, and skips bodies/', () => {
  const { dir, write, cleanup } = withHome();
  try {
    write('2026-12-01.jsonl', []);
    write('2026-12-03.jsonl', []);
    write('2026-12-02.jsonl', []);
    mkdirSync(join(dir, 'bodies'), { recursive: true });
    writeFileSync(join(dir, 'notes.md'), 'x');
    assert.deepEqual(listDays(dir).map((entry) => entry.name), ['2026-12-03.jsonl', '2026-12-02.jsonl', '2026-12-01.jsonl']);
  } finally {
    cleanup();
  }
});

test('listDays treats a missing directory as empty', () => {
  assert.deepEqual(listDays(join(tmpdir(), `meru-absent-${Date.now()}`)), []);
});

test('readDay returns newest line first and counts unparsable lines', () => {
  const { dir, write, cleanup } = withHome();
  try {
    write('2026-12-03.jsonl', [record({ messageId: 'a' }), 'not json', record({ messageId: 'b' })]);
    const outcome = readDay(join(dir, '2026-12-03.jsonl'));
    assert.deepEqual(outcome.records.map((item) => item.messageId), ['b', 'a']);
    assert.equal(outcome.bad, 1);
  } finally {
    cleanup();
  }
});

test('a truncated final line does not blank the rest of the day', () => {
  const { dir, write, cleanup } = withHome();
  try {
    // A machine that lost power mid-append leaves exactly this.
    write('2026-12-03.jsonl', [record({ messageId: 'kept' }), '{"messageId":"trunc']);
    const page = describeMessages({ home: dirname(dirname(dir)) });
    assert.equal(page.ok, true);
    assert.equal(page.records.length, 1);
    assert.equal(page.records[0].messageId, 'kept');
    assert.equal(page.bad, 1);
  } finally {
    cleanup();
  }
});

test('describeMessages with no archive says "missing", not "empty"', () => {
  const home = mkdtempSync(join(tmpdir(), 'meru-none-'));
  try {
    const page = describeMessages({ home });
    assert.equal(page.ok, true);
    assert.equal(page.reason, 'missing');
    assert.deepEqual(page.records, []);
    assert.equal(page.days, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('one page keeps the newest records and reports a cursor for the rest', () => {
  const { home, write, cleanup } = withHome();
  try {
    const records = [];
    for (let hour = 0; hour < 24; hour += 1) records.push(record({ messageId: `m-${hour}`, at: at(2026, 12, 3, hour) }));
    write('2026-12-03.jsonl', records);
    const page = describeMessages({ home, limit: 5 });
    assert.equal(page.records.length, 5);
    assert.deepEqual(page.records.map((item) => item.messageId), ['m-23', 'm-22', 'm-21', 'm-20', 'm-19']);
    assert.equal(page.nextBefore, at(2026, 12, 3, 19), 'the cursor is the oldest record on the page');
    assert.equal(page.nextBeforeExclusive, true);
  } finally {
    cleanup();
  }
});

test('the cursor is exclusive: the next page never repeats the boundary record', () => {
  const { home, write, cleanup } = withHome();
  try {
    const records = [];
    for (let hour = 0; hour < 10; hour += 1) records.push(record({ messageId: `m-${hour}`, at: at(2026, 12, 3, hour) }));
    write('2026-12-03.jsonl', records);
    const first = describeMessages({ home, limit: 4 });
    const second = describeMessages({ home, limit: 4, before: first.nextBefore });
    assert.deepEqual(second.records.map((item) => item.messageId), ['m-5', 'm-4', 'm-3', 'm-2']);
    const overlap = first.records.filter((item) => second.records.some((other) => other.messageId === item.messageId));
    assert.deepEqual(overlap, [], 'no record appears twice');
  } finally {
    cleanup();
  }
});

test('the last page has no cursor', () => {
  const { home, write, cleanup } = withHome();
  try {
    write('2026-12-03.jsonl', [record({ messageId: 'only' })]);
    const page = describeMessages({ home, limit: 10 });
    assert.equal(page.records.length, 1);
    assert.equal(page.nextBefore, null);
  } finally {
    cleanup();
  }
});

test('reading walks across days, not just the newest file', () => {
  const { home, write, cleanup } = withHome();
  try {
    write('2026-12-01.jsonl', [record({ messageId: 'old', at: at(2026, 12, 1) })]);
    write('2026-12-03.jsonl', [record({ messageId: 'new', at: at(2026, 12, 3) })]);
    const page = describeMessages({ home, limit: 10 });
    assert.deepEqual(page.records.map((item) => item.messageId), ['new', 'old']);
    assert.equal(page.days, 2);
    assert.equal(page.fromDay, new Date(at(2026, 12, 1)).toISOString().slice(0, 10));
  } finally {
    cleanup();
  }
});

test('a day newer than the cursor is skipped without being read', () => {
  const { home, write, cleanup } = withHome();
  try {
    write('2026-12-02.jsonl', [record({ messageId: 'older', at: at(2026, 12, 2) })]);
    write('2026-12-03.jsonl', [record({ messageId: 'newer', at: at(2026, 12, 3) })]);
    const page = describeMessages({ home, limit: 10, before: at(2026, 12, 3) });
    assert.deepEqual(page.records.map((item) => item.messageId), ['older']);
  } finally {
    cleanup();
  }
});

test('matcher filters by either side of the message, and by task, thread and kind', () => {
  const one = record({ from: { id: 'a' }, to: { id: 'b' }, taskId: 't-1', threadId: 'th-1', kind: 'task' });
  assert.equal(matcher({ sessionId: 'a' })(one), true);
  assert.equal(matcher({ sessionId: 'b' })(one), true);
  assert.equal(matcher({ sessionId: 'c' })(one), false);
  assert.equal(matcher({ taskId: 't-1' })(one), true);
  assert.equal(matcher({ taskId: 't-2' })(one), false);
  assert.equal(matcher({ threadId: 'th-1' })(one), true);
  assert.equal(matcher({ kind: 'task' })(one), true);
  assert.equal(matcher({ kind: 'notice' })(one), false);
  assert.equal(matcher({ since: at(2026, 12, 3) })(one), true);
  assert.equal(matcher({ since: at(2026, 12, 4) })(one), false);
  assert.equal(matcher({ until: at(2026, 12, 2) })(one), false);
});

test('describeMessages applies filters before the page limit', () => {
  const { home, write, cleanup } = withHome();
  try {
    write('2026-12-03.jsonl', [
      record({ messageId: 'keep-1', kind: 'task', at: at(2026, 12, 3, 1) }),
      record({ messageId: 'drop-1', kind: 'notice', at: at(2026, 12, 3, 2) }),
      record({ messageId: 'keep-2', kind: 'task', at: at(2026, 12, 3, 3) }),
    ]);
    const page = describeMessages({ home, limit: 1, kind: 'task' });
    assert.deepEqual(page.records.map((item) => item.messageId), ['keep-2']);
    assert.equal(page.nextBefore, at(2026, 12, 3, 3));
  } finally {
    cleanup();
  }
});

test('the page size is clamped, not trusted', () => {
  const { home, cleanup } = withHome();
  try {
    assert.equal(describeMessages({ home }).limit, DEFAULT_PAGE);
    assert.equal(describeMessages({ home, limit: 0 }).limit, 1);
    assert.equal(describeMessages({ home, limit: -5 }).limit, 1);
    assert.equal(describeMessages({ home, limit: 1e9 }).limit, MAX_PAGE);
    assert.equal(describeMessages({ home, limit: 12.7 }).limit, 12);
  } finally {
    cleanup();
  }
});

test('readMessage returns the whole body, reading a spilled file when needed', () => {
  const { home, dir, write, cleanup } = withHome();
  try {
    mkdirSync(join(dir, 'bodies'), { recursive: true });
    writeFileSync(join(dir, 'bodies', 'big.txt'), 'the whole long body');
    write('2026-12-03.jsonl', [
      record({ messageId: 'small', text: 'inline body' }),
      record({ messageId: 'big', text: '', chars: 20, bodyFile: join(dir, 'bodies', 'big.txt') }),
    ]);
    assert.equal(readMessage('small', { home }).text, 'inline body');
    assert.equal(readMessage('big', { home }).text, 'the whole long body');
  } finally {
    cleanup();
  }
});

test('readMessage reports a missing id instead of throwing', () => {
  const { home, cleanup } = withHome();
  try {
    const missing = readMessage('nope', { home });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'missing');
    assert.equal(readMessage('', { home }).reason, 'bad-id');
  } finally {
    cleanup();
  }
});
