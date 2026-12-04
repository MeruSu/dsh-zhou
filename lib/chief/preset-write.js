/**
 * Durable writes to the session ledger for `mps_set_preset`.
 *
 * The live ledger is an append-only chain of concatenated zstd frames
 * (`session.v4.jsonl.zstd`): one frame holds a run of newline-delimited JSON
 * events, and a new frame is appended for each flush. Writing an event from the
 * outside means four things, in this order: find the file, prove the chain is
 * intact, append exactly one frame, and keep a copy of what was there before.
 *
 * Two properties of `node:zlib` shape the whole module and are the reason the
 * frame walk cannot be a `split` on the magic number:
 *
 *   - `zstdDecompressSync` on concatenated frames returns only the FIRST frame
 *     and silently ignores every byte after it;
 *   - a truncated frame does not throw, it returns the prefix it managed to
 *     decode.
 *
 * So a frame boundary is only provable by "decompress the tail, then find the
 * smallest prefix that reproduces that same output byte for byte". That is what
 * {@link scanLedger} does, and it is why it validates the decoded text too: a
 * frame that ends inside a JSON line would otherwise look like a clean cut.
 *
 * Everything here is pure Node — `node:fs`, `node:path`, `node:zlib`,
 * `node:crypto` — and synchronous on purpose: a preset switch happens inside one
 * tool call and must land before the tool reports back.
 *
 * @module dsh-zhou/chief/preset-write
 */

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

/** zstd frame magic, little-endian `0xFD2FB528`. */
const FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** Ledger file name inside a session directory. */
const LEDGER_FILE = 'session.v4.jsonl.zstd';

/** Compression level used for appended frames; matches the Host's light frames. */
const FRAME_LEVEL = 3;

/** The event type this module appends. */
const PRESET_EVENT = 'agent-preset/selected';

/**
 * Encode a working directory the way the ledger directory is named.
 *
 * The Host wraps the path in double dashes, drops the drive colon and turns each
 * separator into a single dash: `C:\Meru\Shared` → `--C-Meru-Shared--`. Verified
 * against every session directory on this machine (55/55). The older guess
 * (`colon → dash`, trailing dashes trimmed) produced `C--Meru-Shared`, which
 * matched no directory at all, so the file channel silently resolved to null.
 *
 * @param {string} cwd - absolute working directory.
 * @returns {string} the directory slug.
 */
function slugForCwd(cwd) {
  const body = String(cwd).replace(/^([A-Za-z]):/, '$1').replace(/[\\/]+/g, '-').replace(/^-+|-+$/g, '');
  return `--${body}--`;
}

/**
 * Locate `session.v4.jsonl.zstd` for one session.
 *
 * @param {{home: string, cwd: string, sessionId: string}} where - the ledger key.
 * @returns {string|null} absolute ledger path, or `null` when no such session exists.
 */
export function resolveLedgerPath({ home, cwd, sessionId }) {
  const filePath = join(home, 'sessions', slugForCwd(cwd), sessionId, LEDGER_FILE);
  return existsSync(filePath) ? filePath : null;
}

/** A failed scan, in the shape callers branch on. */
function corrupt(reason) {
  return { ok: false, reason };
}

/**
 * Every offset in `buf` that starts with the frame magic.
 *
 * The magic can also occur inside compressed bytes, so these are candidates, not
 * boundaries; {@link scanLedger} decides which ones are real.
 *
 * @param {Buffer} buf - whole ledger.
 * @returns {number[]} ascending offsets, `0` first when the file starts with a frame.
 */
function magicOffsets(buf) {
  const offsets = [];
  let at = buf.indexOf(FRAME_MAGIC);
  while (at !== -1) {
    offsets.push(at);
    at = buf.indexOf(FRAME_MAGIC, at + 1);
  }
  return offsets;
}

/**
 * Walk every frame and validate the chain.
 *
 * Checks, in order: at least one frame; the file opens on a frame; each frame
 * decodes and its text ends with a newline; each line is JSON; the first event is
 * the `session` header; every `seq` is exactly one more than the previous one.
 *
 * @param {string} filePath - absolute ledger path.
 * @returns {{ok: true, frames: number, events: number, maxSeq: number, bytes: number, sha256: string}|{ok: false, reason: string}}
 *   `frames` = number of zstd frames, `events` = number of parsed events,
 *   `maxSeq` = highest `seq` seen (`-1` when no event carries one), `bytes` = file size,
 *   `sha256` = digest of the whole file (3.20.3: the pre-append digest is what the
 *   write-after check pins the untouched region against).
 */
export function scanLedger(filePath) {
  let buf;
  try {
    buf = readFileSync(filePath);
  } catch (err) {
    return corrupt(`unreadable: ${err.code ?? err.message}`);
  }
  if (buf.length === 0) return corrupt('empty file');
  if (!buf.subarray(0, FRAME_MAGIC.length).equals(FRAME_MAGIC)) return corrupt('file does not start with a zstd frame');

  const magics = magicOffsets(buf);
  let frames = 0;
  let events = 0;
  let maxSeq = -1;
  let prevSeq;
  let firstType;
  let start = 0;

  while (start < buf.length) {
    let tail;
    try {
      tail = zstdDecompressSync(buf.subarray(start));
    } catch (err) {
      return corrupt(`frame ${frames} at byte ${start} does not decode: ${err.code ?? err.message}`);
    }
    /* The first candidate whose slice reproduces the whole tail is the real
     * boundary: anything shorter would have produced less text. */
    let end = buf.length;
    for (const candidate of magics) {
      if (candidate <= start) continue;
      try {
        if (zstdDecompressSync(buf.subarray(start, candidate)).equals(tail)) {
          end = candidate;
          break;
        }
      } catch {
        /* a truncated candidate: not a boundary, keep moving */
      }
    }
    const text = tail.toString('utf8');
    if (!text.endsWith('\n')) return corrupt(`frame ${frames} at byte ${start} does not end with a newline`);
    for (const line of text.split('\n')) {
      if (line === '') continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch (err) {
        return corrupt(`frame ${frames} at byte ${start} holds a non-JSON line: ${err.message}`);
      }
      if (firstType === undefined) {
        firstType = event.type;
        if (event.type !== 'session') return corrupt(`first event is ${String(event.type)}, not session`);
      }
      events += 1;
      if (Number.isInteger(event.seq)) {
        if (prevSeq !== undefined && event.seq !== prevSeq + 1) {
          return corrupt(`seq jumps ${prevSeq} → ${event.seq} in frame ${frames}`);
        }
        prevSeq = event.seq;
        if (event.seq > maxSeq) maxSeq = event.seq;
      }
    }
    frames += 1;
    start = end;
  }

  if (frames === 0) return corrupt('no frames');
  return { ok: true, frames, events, maxSeq, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex') };
}

/**
 * Prove that an append landed and that nothing else moved (3.20.3).
 *
 * This is the write-after check that used to be a second {@link scanLedger}. It
 * decodes exactly ONE frame — the appended one — and pins everything before it
 * with the digest the pre-scan already computed, so its coverage is not narrower
 * than a full frame walk; it is wider, because a full walk accepts a byte change
 * that still decompresses to JSON with a contiguous `seq`, while a digest does
 * not (measured on a 22 MB ledger: the walk passed a flipped byte in a middle
 * frame, this check refused it).
 *
 * The file is still read whole — that is the price of proving "the bytes I did
 * not write are the bytes I hashed", and it is the cheap half: 22 MB costs ~30 ms
 * here against ~550 ms to decompress and parse every frame.
 *
 * What it does NOT cover: damage that was already there before the pre-scan (the
 * pre-scan refuses it) and a rewrite of the untouched region that happens between
 * the pre-scan and the append (the cross-process lock owns that window).
 *
 * @param {string} filePath - absolute ledger path.
 * @param {{prefixBytes: number, prefixSha256: string, appendedBytes: number, expectSeq: number, framesBefore: number, eventsBefore: number}} input
 *   what the pre-scan measured, what the append claims to have written, and the
 *   `seq` the appended frame must start at.
 * @returns {{ok: true, frames: number, events: number, maxSeq: number}|{ok: false, reason: string}}
 */
export function verifyAppend(filePath, { prefixBytes, prefixSha256, appendedBytes, expectSeq, framesBefore, eventsBefore }) {
  let buf;
  try {
    buf = readFileSync(filePath);
  } catch (err) {
    return corrupt(`unreadable: ${err.code ?? err.message}`);
  }
  if (buf.length !== prefixBytes + appendedBytes) {
    return corrupt(`size is ${buf.length}, expected ${prefixBytes} + ${appendedBytes}`);
  }
  const digest = createHash('sha256').update(buf.subarray(0, prefixBytes)).digest('hex');
  if (digest !== prefixSha256) return corrupt('the bytes before the append changed');

  let text;
  try {
    text = zstdDecompressSync(buf.subarray(prefixBytes)).toString('utf8');
  } catch (err) {
    return corrupt(`appended frame does not decode: ${err.code ?? err.message}`);
  }
  if (!text.endsWith('\n')) return corrupt('appended frame does not end with a newline');

  let events = 0;
  let maxSeq = -1;
  let prevSeq;
  for (const line of text.split('\n')) {
    if (line === '') continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch (err) {
      return corrupt(`appended frame holds a non-JSON line: ${err.message}`);
    }
    if (Number.isInteger(event.seq)) {
      if (prevSeq !== undefined && event.seq !== prevSeq + 1) {
        return corrupt(`seq jumps ${prevSeq} → ${event.seq} inside the appended frame`);
      }
      prevSeq = event.seq;
      if (event.seq > maxSeq) maxSeq = event.seq;
    }
    events += 1;
  }
  if (events === 0) return corrupt('appended frame holds no events');
  if (maxSeq !== expectSeq + events - 1) {
    return corrupt(`appended frame starts at seq ${Number.isInteger(prevSeq) ? prevSeq - events + 1 : '?'}, expected ${expectSeq}`);
  }
  return { ok: true, frames: framesBefore + 1, events: eventsBefore + events, maxSeq };
}

/**
 * Read a Session's *current* preset out of a ledger, without decoding the whole
 * file.
 *
 * A ledger is append-only, so the last `agent-preset/selected` wins; the header
 * only records what the Session was created with. This walks frames **from the
 * end**: each candidate boundary is proven by decoding it to the next known
 * boundary and requiring the result to be newline-terminated JSON. The walk
 * stops as soon as the header frame (first event `type: 'session'`) is reached,
 * so a cold manager Session costs one or two frames instead of ~40 MB of JSON.
 *
 * @param {string} filePath - absolute ledger path.
 * @returns {{ok: true, preset: string, source: 'event'|'header'|'none', frames: number}
 *   |{ok: false, reason: string}} the preset, or why it could not be read.
 */
export function lastSelectedPresetInLedger(filePath) {
  let buf;
  try {
    buf = readFileSync(filePath);
  } catch (err) {
    return { ok: false, reason: `unreadable: ${err.code ?? err.message}` };
  }
  if (buf.length === 0) return { ok: false, reason: 'empty file' };
  if (!buf.subarray(0, FRAME_MAGIC.length).equals(FRAME_MAGIC)) {
    return { ok: false, reason: 'file does not start with a zstd frame' };
  }

  const parse = (line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  };
  /* A candidate is only a boundary if it decodes to complete JSON lines. */
  const decode = (from, to) => {
    let text;
    try {
      text = zstdDecompressSync(buf.subarray(from, to)).toString('utf8');
    } catch {
      return null;
    }
    if (!text.endsWith('\n')) return null;
    const lines = text.split('\n');
    if (lines.pop() !== '') return null;
    for (const line of lines) if (parse(line) === null) return null;
    return lines;
  };

  const magics = magicOffsets(buf);
  let end = buf.length;
  let selected = '';
  let frames = 0;
  for (let index = magics.length - 1; index >= 0 && end > 0; index -= 1) {
    const start = magics[index];
    if (start >= end) continue;
    const lines = decode(start, end);
    if (lines === null) continue;
    frames += 1;
    if (selected === '') {
      for (let at = lines.length - 1; at >= 0; at -= 1) {
        const event = parse(lines[at]);
        if (event?.type !== PRESET_EVENT) continue;
        const id = event.data?.agentPreset;
        if (typeof id === 'string' && id !== '') {
          selected = id;
          break;
        }
      }
    }
    const head = lines.length > 0 ? parse(lines[0]) : null;
    if (head?.type === 'session') {
      if (selected !== '') return { ok: true, preset: selected, source: 'event', frames };
      const header = head.agentPreset;
      if (typeof header === 'string' && header !== '') return { ok: true, preset: header, source: 'header', frames };
      return { ok: true, preset: '', source: 'none', frames };
    }
    end = start;
  }
  return { ok: false, reason: 'no header frame found while walking backwards' };
}

/**
 * Append one `agent-preset/selected` event as a new zstd frame.
 *
 * Rescans the file first and refuses to write anything unless the chain is
 * intact — this holds on its own, independent of whatever the caller scanned.
 *
 * @param {{filePath: string, preset: string, append?: typeof appendFileSync}} input - ledger path, preset name,
 *   and an optional append seam (3.20.3: tests inject a writer that fails or lands
 *   only part of the frame, which is the "killed mid-write" case).
 * @returns {{maxSeq: number, bytesBefore: number, bytesAfter: number, appendedBytes: number}}
 *   `maxSeq` is the `seq` just written, i.e. the ledger's new maximum.
 * @throws {Error} `err.code === 'E_LEDGER_CORRUPT'` when the ledger fails its scan;
 *   the file is untouched in that case.
 */
export function appendPresetFrame({ filePath, preset, append = appendFileSync }) {
  const before = scanLedger(filePath);
  if (!before.ok) {
    const err = new Error(`refusing to append to a corrupt ledger: ${before.reason}`);
    err.code = 'E_LEDGER_CORRUPT';
    throw err;
  }
  const seq = before.maxSeq + 1;
  const event = { type: PRESET_EVENT, seq, time: Date.now(), data: { agentPreset: preset } };
  const frame = zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n', 'utf8'), {
    params: { [constants.ZSTD_c_compressionLevel]: FRAME_LEVEL },
  });
  const bytesBefore = statSync(filePath).size;
  append(filePath, frame);
  const bytesAfter = statSync(filePath).size;
  return { maxSeq: seq, bytesBefore, bytesAfter, appendedBytes: bytesAfter - bytesBefore };
}

/** Local-time stamp for a backup directory: `yymmdd-HHmmss`. */
function backupStamp(now = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  const date = `${pad(now.getFullYear() % 100)}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${date}-${time}`;
}

/**
 * Copy the ledger into a timestamped backup directory and write its receipt.
 *
 * Layout: `<backupRoot>/<yymmdd-HHmmss>_set_preset/<sessionId>/session.v4.jsonl.zstd`,
 * with `SHA256SUMS.txt` and `REPORT.txt` one level up, next to the session folder.
 *
 * @param {{filePath: string, backupRoot: string, sessionId: string, from: string, to: string, caller: string, maxSeq: number}} input
 *   ledger path, where backups live, and the facts the report must state.
 * @returns {{backupPath: string, sha256: string}} path of the copied ledger and its digest.
 */
export function backupLedger({ filePath, backupRoot, sessionId, from, to, caller, maxSeq }) {
  const stampDir = join(backupRoot, `${backupStamp()}_set_preset`);
  const sessionDir = join(stampDir, sessionId);
  mkdirSync(sessionDir, { recursive: true });
  const backupPath = join(sessionDir, LEDGER_FILE);
  copyFileSync(filePath, backupPath);

  const body = readFileSync(filePath);
  const sha256 = createHash('sha256').update(body).digest('hex');
  const bytes = body.length;
  const relative = `${sessionId}/${LEDGER_FILE}`;

  writeFileSync(join(stampDir, 'SHA256SUMS.txt'), `${sha256}  ${relative}\n`, 'utf8');
  writeFileSync(
    join(stampDir, 'REPORT.txt'),
    [
      `time=${new Date().toISOString()}`,
      `ledger=${filePath}`,
      `backup=${backupPath}`,
      `sessionId=${sessionId}`,
      `from=${from}`,
      `to=${to}`,
      `maxSeq=${maxSeq}`,
      `bytes=${bytes}`,
      `sha256=${sha256}`,
      `caller=${caller}`,
      'channel=file',
      '',
    ].join('\n'),
    'utf8',
  );

  return { backupPath, sha256 };
}
