import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The delivery archive, 3.3.0.
 *
 * The rule under test is the one the whole feature exists for: **a failure to
 * archive must never fail a delivery.** The caller has already handed the
 * message to its target when this runs; turning a missing line into an
 * exception would turn "we lost the record" into "the message was not sent",
 * which is strictly worse.
 *
 * The second rule is that the archive keeps the WHOLE body. A body too large to
 * sit comfortably on one JSONL line is spilled to its own file and referenced,
 * not truncated — the record may move, and it may not lose text.
 */
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const {
  INLINE_LIMIT, buildRecord, messagesDir, pruneMessages, recordDelivery, serializeRecord, throttleWarnings,
} = await import(`file://${join(root, 'lib', 'chief', 'message-archive.js')}`);
const { dayPath } = await import(`file://${join(root, 'lib', 'chief', 'day-files.js')}`);

const at = (year, month, day) => new Date(year, month - 1, day, 12, 0, 0).getTime();

function withHome() {
  const home = mkdtempSync(join(tmpdir(), 'meru-archive-'));
  return { home, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

const delivery = (over = {}) => ({
  messageId: 'm-001',
  at: at(2026, 12, 3),
  sender: { id: 'sess-a', title: '👑 溯' },
  target: { sessionId: 'sess-b', title: '🐟 插件 preset (1)' },
  threadId: 'th-001',
  taskId: 't-001',
  kind: 'conclusion',
  closing: false,
  hop: 2,
  message: '消息正文',
  delivery: { injected: 'followup', deliveredAtHead: true, headReason: null, repeats: 0 },
  ...over,
});

test('buildRecord keeps who, to whom, when, and the whole body', () => {
  const record = buildRecord(delivery({ message: '一二三四五' }));
  assert.equal(record.messageId, 'm-001');
  assert.equal(record.from.id, 'sess-a');
  assert.equal(record.from.title, '👑 溯');
  assert.equal(record.to.id, 'sess-b');
  assert.equal(record.threadId, 'th-001');
  assert.equal(record.taskId, 't-001');
  assert.equal(record.kind, 'conclusion');
  assert.equal(record.chars, 5);
  assert.equal(record.text, '一二三四五');
  assert.equal(record.truncated, false, 'nothing is truncated any more');
  assert.equal(record.bodyFile, null);
  assert.equal(record.atIso, new Date(at(2026, 12, 3)).toISOString());
  assert.equal(record.delivered.injected, 'followup');
});

test('a delivery with no kind or task records nulls, not the string "undefined"', () => {
  const record = buildRecord(delivery({ kind: undefined, taskId: undefined }));
  assert.equal(record.kind, null);
  assert.equal(record.taskId, null);
});

test('recordDelivery appends one line to the day file named for the local day', () => {
  const { home, cleanup } = withHome();
  try {
    const outcome = recordDelivery(delivery(), { home, now: at(2026, 12, 3) });
    assert.equal(outcome.ok, true);
    const path = dayPath(messagesDir(home), 'jsonl', at(2026, 12, 3));
    assert.equal(outcome.path, path);
    const lines = readFileSync(path, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).messageId, 'm-001');
    assert.ok(outcome.bytes > 0);
  } finally {
    cleanup();
  }
});

test('recordDelivery creates the directory on first use, then appends', () => {
  const { home, cleanup } = withHome();
  try {
    assert.equal(existsSync(messagesDir(home)), false);
    recordDelivery(delivery({ messageId: 'm-001' }), { home, now: at(2026, 12, 3) });
    recordDelivery(delivery({ messageId: 'm-002' }), { home, now: at(2026, 12, 3) });
    const path = dayPath(messagesDir(home), 'jsonl', at(2026, 12, 3));
    const ids = readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line).messageId);
    assert.deepEqual(ids, ['m-001', 'm-002']);
  } finally {
    cleanup();
  }
});

test('two days land in two files', () => {
  const { home, cleanup } = withHome();
  try {
    recordDelivery(delivery({ messageId: 'd1' }), { home, now: at(2026, 12, 2) });
    recordDelivery(delivery({ messageId: 'd2' }), { home, now: at(2026, 12, 3) });
    const dir = messagesDir(home);
    assert.ok(readFileSync(dayPath(dir, 'jsonl', at(2026, 12, 2)), 'utf8').includes('d1'));
    assert.ok(readFileSync(dayPath(dir, 'jsonl', at(2026, 12, 3)), 'utf8').includes('d2'));
  } finally {
    cleanup();
  }
});

test('a body over the inline limit is spilled to its own file and referenced', () => {
  const { home, cleanup } = withHome();
  try {
    const text = 'x'.repeat(INLINE_LIMIT + 1);
    const outcome = recordDelivery(delivery({ messageId: 'big', message: text }), { home, now: at(2026, 12, 3) });
    assert.equal(outcome.ok, true);
    const record = JSON.parse(readFileSync(outcome.path, 'utf8').trim());
    assert.equal(record.text, '', 'the line stays small');
    assert.equal(record.bodyFile, join(messagesDir(home), 'bodies', 'big.txt'));
    assert.equal(record.chars, text.length, 'the true length is still recorded');
    assert.equal(readFileSync(record.bodyFile, 'utf8').length, text.length, 'no text was lost');
  } finally {
    cleanup();
  }
});

test('a body exactly at the inline limit stays inline', () => {
  const { home, cleanup } = withHome();
  try {
    const text = 'y'.repeat(INLINE_LIMIT);
    const outcome = recordDelivery(delivery({ message: text }), { home, now: at(2026, 12, 3) });
    const record = JSON.parse(readFileSync(outcome.path, 'utf8').trim());
    assert.equal(record.bodyFile, null);
    assert.equal(record.text.length, INLINE_LIMIT);
  } finally {
    cleanup();
  }
});

test('serializeRecord without a messageId names the spilled body by content', () => {
  const { home, cleanup } = withHome();
  try {
    const dir = messagesDir(home);
    const record = buildRecord(delivery({ messageId: '', message: 'z'.repeat(INLINE_LIMIT + 1) }));
    const { bodyFile } = serializeRecord(record, dir);
    assert.match(bodyFile, /bodies[\\/][0-9a-f]{16}\.txt$/);
    assert.equal(existsSync(bodyFile), true);
  } finally {
    cleanup();
  }
});

test('recordDelivery never throws when the archive cannot be written', () => {
  const { home, cleanup } = withHome();
  try {
    // `session-core` exists as a FILE, so creating `session-core/messages`
    // fails with ENOTDIR exactly like a full or read-only disk would.
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'session-core'), 'not a directory');
    const outcome = recordDelivery(delivery(), { home, now: at(2026, 12, 3) });
    assert.equal(outcome.ok, false);
    assert.equal(typeof outcome.code, 'string');
    assert.ok(outcome.path === null);
  } finally {
    cleanup();
  }
});

test('recordDelivery tells the sink once, and the return value is what callers branch on', () => {
  const { home, cleanup } = withHome();
  try {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'session-core'), 'not a directory');
    const seen = [];
    const outcome = recordDelivery(delivery(), { home, now: at(2026, 12, 3), sink: { warn: (t) => seen.push(t) } });
    assert.equal(outcome.ok, false);
    assert.equal(seen.length, 1);
    assert.match(seen[0], /message-archive: could not record m-001/);
  } finally {
    cleanup();
  }
});

test('throttleWarnings prints once a minute, not once a delivery', () => {
  let now = 1000;
  const seen = [];
  const report = throttleWarnings({ warn: (t) => seen.push(t) }, () => now);
  assert.equal(report('first'), true);
  now += 10_000;
  assert.equal(report('second'), false, 'ten seconds later is still the same minute');
  now += 50_000;
  assert.equal(report('third'), true, 'a full minute has passed');
  assert.deepEqual(seen, ['first', 'third']);
});

test('throttleWarnings survives a sink that throws', () => {
  const report = throttleWarnings({ warn: () => { throw new Error('logger exploded'); } }, () => 1);
  assert.doesNotThrow(() => report('boom'));
  assert.equal(report('again'), false);
});

test('pruneMessages deletes only days past the window', async () => {
  const { home, cleanup } = withHome();
  try {
    const dir = messagesDir(home);
    mkdirSync(dir, { recursive: true });
    for (const name of ['2026-10-01.jsonl', '2026-11-20.jsonl', '2026-12-03.jsonl']) {
      writeFileSync(join(dir, name), '{}\n');
    }
    mkdirSync(join(dir, 'bodies'), { recursive: true });
    writeFileSync(join(dir, 'bodies', 'old.txt'), 'x');
    const outcome = await pruneMessages({ home, now: at(2026, 12, 3), retentionDays: 30 });
    assert.deepEqual(outcome.deleted, ['2026-10-01.jsonl']);
    assert.equal(existsSync(join(dir, 'bodies', 'old.txt')), true, 'bodies are not day files');
  } finally {
    cleanup();
  }
});
