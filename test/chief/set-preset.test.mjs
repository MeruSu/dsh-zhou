/**
 * Tests for the file channel behind `set_preset`: ledger location, frame
 * scanning, the appended frame, and the backup receipt.
 *
 * Run directly (`node test\chief\set-preset.test.mjs`); every test builds its own
 * ledger in a fresh temp directory, so nothing touches a live session.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import { appendPresetFrame, backupLedger, resolveLedgerPath, scanLedger } from '../../lib/chief/preset-write.js';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const LEVEL = { params: { [constants.ZSTD_c_compressionLevel]: 3 } };

/** One event as a zstd frame whose text ends with a newline. */
const frameOf = (event) => zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n', 'utf8'), LEVEL);

/** A ledger from a list of events, one frame each. */
const ledgerOf = (...events) => Buffer.concat(events.map(frameOf));

/** Fresh temp directory per test. */
const tempDir = () => mkdtempSync(join(tmpdir(), 'preset-'));

/** Write a ledger buffer and return its absolute path. */
function writeAt(dir, name, buf) {
  const filePath = join(dir, name);
  writeFileSync(filePath, buf);
  return filePath;
}

/** SHA-256 of a file's bytes, hex. */
const sha256Of = (filePath) => createHash('sha256').update(readFileSync(filePath)).digest('hex');

/** Read the last event back by decoding the trailing frame independently of scanLedger. */
function lastEvent(filePath) {
  const buf = readFileSync(filePath);
  const offsets = [];
  let at = buf.indexOf(MAGIC);
  while (at !== -1) {
    offsets.push(at);
    at = buf.indexOf(MAGIC, at + 1);
  }
  for (let index = offsets.length - 1; index >= 0; index -= 1) {
    try {
      const lines = zstdDecompressSync(buf.subarray(offsets[index])).toString('utf8').trimEnd().split('\n');
      return JSON.parse(lines[lines.length - 1]);
    } catch {
      /* not a frame start after all */
    }
  }
  throw new Error(`no readable trailing frame in ${filePath}`);
}

test('resolveLedgerPath maps cwd to the host slug and returns null when the file is absent', () => {
  const home = tempDir();
  const cwd = 'C:\\Meru\\WorkSpace\\Seek\\Plugins';
  const sessionId = 'sid-1';

  assert.equal(resolveLedgerPath({ home, cwd, sessionId }), null);

  const filePath = join(home, 'sessions', '--C-Meru-WorkSpace-Seek-Plugins--', sessionId, 'session.v4.jsonl.zstd');
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, ledgerOf({ type: 'session', seq: 0 }));

  const resolved = resolveLedgerPath({ home, cwd, sessionId });
  assert.equal(resolved, filePath);
  assert.equal(relative(home, resolved), join('sessions', '--C-Meru-WorkSpace-Seek-Plugins--', sessionId, 'session.v4.jsonl.zstd'));
});

test('scanLedger accepts a two-frame ledger and reports maxSeq', () => {
  const dir = tempDir();
  const filePath = writeAt(dir, 'two.zstd', ledgerOf(
    { type: 'session', seq: 0, version: 4, id: 'sid' },
    { type: 'agent-preset/selected', seq: 1, time: 1, data: { agentPreset: '旧预设' } },
  ));

  const result = scanLedger(filePath);
  assert.equal(result.ok, true);
  assert.equal(result.frames, 2);
  assert.equal(result.events, 2);
  assert.equal(result.maxSeq, 1);
  assert.equal(result.bytes, statSync(filePath).size);
});

test('appendPresetFrame appends exactly one continuous frame and keeps the session header first', () => {
  const dir = tempDir();
  const filePath = writeAt(dir, 'append.zstd', ledgerOf(
    { type: 'session', seq: 0, version: 4, id: 'sid' },
    { type: 'agent-preset/selected', seq: 1, time: 1, data: { agentPreset: 'before' } },
  ));
  const before = scanLedger(filePath);
  const sizeBefore = statSync(filePath).size;

  const result = appendPresetFrame({ filePath, preset: 'after' });

  assert.equal(result.maxSeq, before.maxSeq + 1);
  assert.equal(result.bytesBefore, sizeBefore);
  assert.equal(result.bytesAfter, statSync(filePath).size);
  assert.equal(result.appendedBytes, result.bytesAfter - result.bytesBefore);
  assert.ok(result.appendedBytes > 0 && result.appendedBytes < 512, `one small frame, got ${result.appendedBytes} bytes`);

  const after = scanLedger(filePath);
  assert.equal(after.ok, true);
  assert.equal(after.frames, before.frames + 1);
  assert.equal(after.events, before.events + 1);
  assert.equal(after.maxSeq, before.maxSeq + 1);

  const tail = lastEvent(filePath);
  assert.equal(tail.type, 'agent-preset/selected');
  assert.equal(tail.seq, before.maxSeq + 1);
  assert.deepEqual(tail.data, { agentPreset: 'after' });
  assert.equal(typeof tail.time, 'number');

  const headerLine = zstdDecompressSync(readFileSync(filePath)).toString('utf8').split('\n')[0];
  assert.equal(JSON.parse(headerLine).type, 'session');
});

test('scanLedger rejects a seq hole', () => {
  const dir = tempDir();
  const filePath = writeAt(dir, 'hole.zstd', ledgerOf(
    { type: 'session', seq: 0 },
    { type: 'agent-preset/selected', seq: 5, time: 1, data: { agentPreset: 'x' } },
  ));

  const result = scanLedger(filePath);
  assert.equal(result.ok, false);
  assert.match(result.reason, /seq/);
});

test('scanLedger rejects a ledger whose first event is not the session header', () => {
  const dir = tempDir();
  const filePath = writeAt(dir, 'no-header.zstd', ledgerOf(
    { type: 'agent-preset/selected', seq: 0, time: 1, data: { agentPreset: 'x' } },
    { type: 'agent-preset/selected', seq: 1, time: 2, data: { agentPreset: 'y' } },
  ));

  const result = scanLedger(filePath);
  assert.equal(result.ok, false);
  assert.match(result.reason, /first event/);
});

test('appendPresetFrame refuses a corrupt ledger with E_LEDGER_CORRUPT and leaves the bytes untouched', () => {
  const dir = tempDir();
  const filePath = writeAt(dir, 'corrupt.zstd', ledgerOf(
    { type: 'session', seq: 0 },
    { type: 'agent-preset/selected', seq: 5, time: 1, data: { agentPreset: 'x' } },
  ));
  const digestBefore = sha256Of(filePath);
  const sizeBefore = statSync(filePath).size;

  assert.throws(
    () => appendPresetFrame({ filePath, preset: 'never' }),
    (err) => err.code === 'E_LEDGER_CORRUPT',
  );

  assert.equal(sha256Of(filePath), digestBefore);
  assert.equal(statSync(filePath).size, sizeBefore);
});

test('backupLedger copies the ledger, stamps the folder, and records the digest', () => {
  const dir = tempDir();
  const backupRoot = join(dir, 'backups');
  const filePath = writeAt(dir, 'backup.zstd', ledgerOf(
    { type: 'session', seq: 0 },
    { type: 'agent-preset/selected', seq: 1, time: 1, data: { agentPreset: 'from-preset' } },
  ));
  const digest = sha256Of(filePath);

  const result = backupLedger({
    filePath,
    backupRoot,
    sessionId: 'sid-9',
    from: 'from-preset',
    to: 'to-preset',
    caller: 'test-caller',
    maxSeq: 1,
  });

  assert.equal(existsSync(result.backupPath), true);
  assert.equal(basename(result.backupPath), 'session.v4.jsonl.zstd');
  assert.equal(basename(dirname(result.backupPath)), 'sid-9');
  assert.match(basename(dirname(dirname(result.backupPath))), /^\d{6}-\d{6}_set_preset$/);
  assert.equal(sha256Of(result.backupPath), digest);
  assert.equal(result.sha256, digest);
  assert.equal(statSync(result.backupPath).size, statSync(filePath).size);

  const stampDir = dirname(dirname(result.backupPath));
  const sums = readFileSync(join(stampDir, 'SHA256SUMS.txt'), 'utf8').trim().split('\n');
  assert.equal(sums.length, 1);
  const [hash, listed] = sums[0].split(/\s+/);
  assert.equal(hash, digest);
  assert.equal(listed, 'sid-9/session.v4.jsonl.zstd');

  const report = readFileSync(join(stampDir, 'REPORT.txt'), 'utf8');
  assert.match(report, /channel=file/);
  assert.match(report, /from=from-preset/);
  assert.match(report, /to=to-preset/);
  assert.match(report, /caller=test-caller/);
  assert.match(report, /maxSeq=1/);
  assert.match(report, new RegExp(`bytes=${statSync(filePath).size}`));
});

test('a preset name with CJK and regex metacharacters survives the round trip', () => {
  const dir = tempDir();
  const filePath = writeAt(dir, 'unicode.zstd', ledgerOf({ type: 'session', seq: 0 }));
  const preset = '中文预设(测试)/含\\反斜杠+.*[]{}^$|?"\'`';

  appendPresetFrame({ filePath, preset });

  const result = scanLedger(filePath);
  assert.equal(result.ok, true);
  assert.equal(result.frames, 2);
  const tail = lastEvent(filePath);
  assert.deepEqual(tail, {
    type: 'agent-preset/selected',
    seq: 1,
    time: tail.time,
    data: { agentPreset: preset },
  });
});

test('one frame carrying many events counts as one frame', () => {
  const dir = tempDir();
  const events = [{ type: 'session', seq: 0 }];
  for (let seq = 1; seq <= 5; seq += 1) events.push({ type: 'step/start', seq, time: seq, data: {} });
  const bundled = zstdCompressSync(
    Buffer.from(events.map((event) => JSON.stringify(event)).join('\n') + '\n', 'utf8'),
    LEVEL,
  );
  const filePath = writeAt(dir, 'bundled.zstd', bundled);

  const result = scanLedger(filePath);
  assert.equal(result.ok, true);
  assert.equal(result.frames, 1);
  assert.equal(result.events, 6);
  assert.equal(result.maxSeq, 5);
});

test('scanLedger rejects a frame whose text does not end with a newline', () => {
  const dir = tempDir();
  const noNewline = zstdCompressSync(Buffer.from(JSON.stringify({ type: 'session', seq: 0 }), 'utf8'), LEVEL);
  const filePath = writeAt(dir, 'no-newline.zstd', noNewline);

  const result = scanLedger(filePath);
  assert.equal(result.ok, false);
  assert.match(result.reason, /newline/);
});

test('scanLedger rejects an empty or missing file', () => {
  const dir = tempDir();
  const empty = writeAt(dir, 'empty.zstd', Buffer.alloc(0));
  assert.equal(scanLedger(empty).ok, false);
  assert.equal(scanLedger(join(dir, 'absent.zstd')).ok, false);
});

test('two appends in a row keep the chain continuous', () => {
  const dir = tempDir();
  const filePath = writeAt(dir, 'twice.zstd', ledgerOf({ type: 'session', seq: 0 }));

  const first = appendPresetFrame({ filePath, preset: 'p1' });
  const second = appendPresetFrame({ filePath, preset: 'p2' });

  assert.equal(first.maxSeq, 1);
  assert.equal(second.maxSeq, 2);
  assert.equal(second.bytesBefore, first.bytesAfter);

  const result = scanLedger(filePath);
  assert.equal(result.ok, true);
  assert.equal(result.frames, 3);
  assert.equal(result.maxSeq, 2);
  assert.deepEqual(lastEvent(filePath).data, { agentPreset: 'p2' });
});
