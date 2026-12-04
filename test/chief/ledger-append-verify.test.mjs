/**
 * 3.20.3: the write-after check for `mps_set_preset`'s cold path.
 *
 * The old check was a second full `scanLedger`. `verifyAppend` decodes only the
 * appended frame and pins everything before it with the pre-scan digest. These
 * tests prove the coverage claim empirically: each damage case is injected into
 * a real file and both checks are asked, so the report rests on measurements.
 *
 * Run directly (`node test\chief\ledger-append-verify.test.mjs`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import { appendPresetFrame, scanLedger, verifyAppend } from '../../lib/chief/preset-write.js';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const LEVEL = { params: { [constants.ZSTD_c_compressionLevel]: 3 } };
const frameOf = (event) => zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n', 'utf8'), LEVEL);
const tempDir = () => mkdtempSync(join(tmpdir(), 'append-verify-'));

let seq = 0;
const event = (text = 'x'.repeat(40)) => ({ type: 'turn/event', seq: seq++, time: 1_700_000_000_000, data: { text } });

/** A ledger of `frames` frames, `perFrame` events each, header first. */
function buildLedger(dir, { frames = 3, perFrame = 2 } = {}) {
  seq = 0;
  const out = [];
  for (let f = 0; f < frames; f += 1) {
    const lines = [];
    if (f === 0) lines.push({ type: 'session', seq: seq++, sessionId: 's-cold', origin: 'user' });
    for (let i = 0; i < perFrame; i += 1) lines.push(event());
    out.push(zstdCompressSync(Buffer.from(lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8'), LEVEL));
  }
  const filePath = join(dir, 'session.v4.jsonl.zstd');
  writeFileSync(filePath, Buffer.concat(out));
  return filePath;
}

/** Pre-scan, append, and return both the pre-scan and the append receipt. */
function scanAndAppend(filePath, preset = 'captain') {
  const before = scanLedger(filePath);
  assert.equal(before.ok, true, 'the fixture must start clean');
  const appended = appendPresetFrame({ filePath, preset });
  return { before, appended };
}

const verify = (filePath, before, appended) => verifyAppend(filePath, {
  prefixBytes: before.bytes,
  prefixSha256: before.sha256,
  appendedBytes: appended.appendedBytes,
  expectSeq: appended.maxSeq,
  framesBefore: before.frames,
  eventsBefore: before.events,
});

test('an honest append verifies, and the counts agree with a full walk', () => {
  const dir = tempDir();
  const filePath = buildLedger(dir);
  const { before, appended } = scanAndAppend(filePath);
  const after = verify(filePath, before, appended);
  assert.equal(after.ok, true, after.reason);
  assert.equal(after.frames, before.frames + 1);
  assert.equal(after.events, before.events + 1);
  assert.equal(after.maxSeq, appended.maxSeq);

  const full = scanLedger(filePath);
  assert.equal(full.ok, true);
  assert.equal(after.frames, full.frames);
  assert.equal(after.events, full.events);
  assert.equal(after.maxSeq, full.maxSeq);
});

test('a flipped byte in a middle frame: the full walk can pass it, the append check never does', () => {
  const dir = tempDir();
  const filePath = buildLedger(dir, { frames: 4, perFrame: 40 });
  const { before, appended } = scanAndAppend(filePath);
  const original = readFileSync(filePath);

  /* Find a flip the frame walk cannot see: a byte inside the second frame's
   * payload whose replacement still decompresses to JSON with a contiguous seq.
   * If no such offset exists in this fixture the walk would refuse and the case
   * proves nothing, so the search is part of the proof. */
  const firstMagic = original.indexOf(MAGIC);
  const secondMagic = original.indexOf(MAGIC, firstMagic + 1);
  const thirdMagic = original.indexOf(MAGIC, secondMagic + 1);
  let flippedAt = -1;
  for (let at = secondMagic + 8; at < thirdMagic - 1 && flippedAt === -1; at += 1) {
    const probe = Buffer.from(original);
    probe[at] ^= 0xff;
    const copy = join(dir, 'probe.zstd');
    writeFileSync(copy, probe);
    if (scanLedger(copy).ok) flippedAt = at;
  }
  assert.notEqual(flippedAt, -1, 'this fixture must contain a walk-invisible flip, or the case is vacuous');

  const buf = Buffer.from(original);
  buf[flippedAt] ^= 0xff;
  writeFileSync(filePath, buf);

  const full = scanLedger(filePath);
  const tail = verify(filePath, before, appended);
  assert.equal(full.ok, true, 'the frame walk sees decoded text only, so it accepts this');
  assert.equal(tail.ok, false, 'a digest cannot be talked into accepting a changed byte');
  assert.match(tail.reason, /bytes before the append changed/u);
});

test('the untouched region rewritten to different bytes is refused even when it decodes identically', () => {
  const dir = tempDir();
  const filePath = buildLedger(dir, { frames: 3, perFrame: 5 });
  const { before, appended } = scanAndAppend(filePath);
  /* Same text, different compression level: a rewrite a reader would call
   * harmless, but not the bytes that were hashed. */

  const buf = readFileSync(filePath);
  const at = buf.indexOf(MAGIC, buf.indexOf(MAGIC) + 1);
  const end = buf.indexOf(MAGIC, at + 1);
  const text = zstdDecompressSync(buf.subarray(at, end)).toString('utf8');
  const again = zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [constants.ZSTD_c_compressionLevel]: 9 } });
  writeFileSync(filePath, Buffer.concat([buf.subarray(0, at), again, buf.subarray(end)]));

  const tail = verify(filePath, before, appended);
  assert.equal(tail.ok, false);
  assert.match(tail.reason, /bytes before the append changed/u);
});

test('a torn append (the process died mid-write) is refused', () => {
  const dir = tempDir();
  const filePath = buildLedger(dir);
  const { before, appended } = scanAndAppend(filePath);

  const buf = readFileSync(filePath);
  writeFileSync(filePath, buf.subarray(0, buf.length - Math.max(4, Math.floor(appended.appendedBytes * 0.4))));

  const tail = verify(filePath, before, appended);
  assert.equal(tail.ok, false);
  assert.match(tail.reason, /size is \d+, expected \d+ \+ \d+/u);

  /* And the next cold path refuses to build on it at all. */
  const full = scanLedger(filePath);
  assert.equal(full.ok, false);
});

test('an append that failed halfway through leaves a file the next scan refuses', () => {
  const dir = tempDir();
  const filePath = buildLedger(dir);
  const before = scanLedger(filePath);

  let framesSeen = 0;
  const halfWriter = (target, bytes) => {
    framesSeen += 1;
    writeFileSync(target, bytes.subarray(0, Math.floor(bytes.length / 2)), { flag: 'a' });
    throw Object.assign(new Error('simulated ENOSPC after a partial write'), { code: 'ENOSPC' });
  };
  assert.throws(() => appendPresetFrame({ filePath, preset: 'captain', append: halfWriter }), /ENOSPC/u);
  assert.equal(framesSeen, 1);

  assert.equal(scanLedger(filePath).ok, false, 'a half frame must not pass the frame walk');
  /* The caller never reaches the write-after check in this case — the append
   * threw — but the check would also refuse it, which is the belt to that brace. */
  const appended = { maxSeq: before.maxSeq + 1, appendedBytes: 1 };
  const tail = verify(filePath, before, appended);
  assert.equal(tail.ok, false);
});

test('a second frame landing after ours is refused (the size is pinned, not just the prefix)', () => {
  const dir = tempDir();
  const filePath = buildLedger(dir);
  const { before, appended } = scanAndAppend(filePath);
  writeFileSync(filePath, frameOf({ type: 'intruder', seq: appended.maxSeq + 1 }), { flag: 'a' });

  const tail = verify(filePath, before, appended);
  assert.equal(tail.ok, false);
  assert.match(tail.reason, /size is \d+, expected \d+ \+ \d+/u);
});

test('an appended frame whose seq does not continue is refused', () => {
  const dir = tempDir();
  const filePath = buildLedger(dir);
  const before = scanLedger(filePath);
  const wrong = frameOf({ type: 'agent-preset/selected', seq: before.maxSeq + 3, data: { agentPreset: 'captain' } });
  writeFileSync(filePath, wrong, { flag: 'a' });

  const tail = verifyAppend(filePath, {
    prefixBytes: before.bytes,
    prefixSha256: before.sha256,
    appendedBytes: wrong.length,
    expectSeq: before.maxSeq + 1,
    framesBefore: before.frames,
    eventsBefore: before.events,
  });
  assert.equal(tail.ok, false);
  assert.match(tail.reason, /expected \d+/u);
});

test('the pre-scan digest is what makes the check cheap: one frame decoded, not every frame', () => {
  /* A guard on the shape of the fix: verifyAppend must not call scanLedger. */
  const source = readFileSync(new URL('../../lib/chief/preset-write.js', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('export function verifyAppend'));
  const end = body.indexOf('\n}\n');
  const fn = body.slice(0, end);
  assert.doesNotMatch(fn, /scanLedger/u, 'a second full walk would defeat the point');
  assert.match(fn, /zstdDecompressSync/u);
});
