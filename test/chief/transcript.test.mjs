import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zstdCompressSync } from 'node:zlib';

import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_FRAMES,
  assistantTextById,
  findAssistantText,
  hotnessOf,
  humanSpoke,
  readSessionMessages,
} from '../../lib/chief/transcript.js';

const SLUG = '--C-Meru-WorkSpace-Example--';
const SID = 'session-example-0001';

/** A temporary DSH home, per test, removed afterwards. */
function makeHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-transcript-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

/**
 * Write a real multi-frame ledger: `frames` holds one array of events per
 * zstd frame, or a Buffer for a deliberately corrupt frame.
 */
function writeLedger(home, frames, { slug = SLUG, sessionId = SID } = {}) {
  const dir = join(home, 'sessions', slug, sessionId);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'session.v4.jsonl.zstd');
  const chunks = frames.map((frame) => (Buffer.isBuffer(frame)
    ? frame
    : zstdCompressSync(Buffer.from(frame.map((event) => JSON.stringify(event)).join('\n') + '\n'))));
  writeFileSync(path, Buffer.concat(chunks));
  return path;
}

/** A real user/message event, as the ledger stores it. */
function userEvent({ seq, time, text, id = `u-${seq}`, kind = 'user' }) {
  return {
    type: 'user/message',
    seq,
    time,
    data: {
      id,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind },
    },
  };
}

/** A real assistant/message event, with reasoning before the visible text. */
function assistantEvent({ seq, time, id, text, reasoning = 'thinking…' }) {
  return {
    type: 'assistant/message',
    seq,
    time,
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        id,
        content: [
          { type: 'reasoning', text: reasoning },
          { type: 'text', text },
        ],
        source: { kind: 'model' },
      },
    },
  };
}

test('a missing ledger reports E_TRANSCRIPT_NO_LEDGER', (t) => {
  const home = makeHome(t);
  mkdirSync(join(home, 'sessions', SLUG, SID), { recursive: true });
  const result = readSessionMessages(home, SID);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'E_TRANSCRIPT_NO_LEDGER');
  assert.equal(result.path, '');
});

test('messages are read across every frame in order', (t) => {
  const home = makeHome(t);
  const path = writeLedger(home, [
    [userEvent({ seq: 1, time: 1000, text: 'first question' })],
    [
      assistantEvent({ seq: 2, time: 2000, id: 'a-2', text: 'first answer' }),
      userEvent({ seq: 3, time: 3000, text: 'second question', kind: 'session-core-clock' }),
    ],
    [assistantEvent({ seq: 4, time: 4000, id: 'a-4', text: 'second answer' })],
  ]);
  const result = readSessionMessages(home, SID);
  assert.equal(result.ok, true);
  assert.equal(result.path, path);
  assert.deepEqual(result.messages.map((message) => message.text), [
    'first question',
    'first answer',
    'second question',
    'second answer',
  ]);
  assert.deepEqual(result.messages.map((message) => message.type), [
    'user',
    'assistant',
    'user',
    'assistant',
  ]);
  assert.equal(result.messages[0].sourceKind, 'user');
  assert.equal(result.messages[1].sourceKind, undefined);
  assert.equal(result.messages[0].at, 1000);
  assert.equal(result.messages[2].at, 3000);
});

test('assistantTextById returns the text blocks and never the reasoning', (t) => {
  const home = makeHome(t);
  writeLedger(home, [[
    assistantEvent({ seq: 1, time: 1000, id: 'a-1', text: 'the visible answer', reasoning: 'secret chain' }),
    assistantEvent({ seq: 2, time: 2000, id: 'a-2', text: 'second answer' }),
  ]]);
  const { messages } = readSessionMessages(home, SID);
  assert.equal(assistantTextById(messages, 'a-2'), 'second answer');
  assert.equal(assistantTextById(messages, 'a-1'), 'the visible answer');
  assert.equal(assistantTextById(messages, 'a-1').includes('secret chain'), false);
  assert.equal(assistantTextById(messages, 'missing-id'), '');
});

test('hotnessOf is hot when a human spoke inside the window', () => {
  const now = 10_000_000;
  const messages = [
    { type: 'user', at: now - 5 * 60_000, sourceKind: 'user' },
    { type: 'assistant', at: now - 4 * 60_000 },
    { type: 'user', at: now - 60_000, sourceKind: 'agent-message' },
  ];
  const verdict = hotnessOf(messages, { now });
  assert.equal(verdict.hot, true);
  assert.equal(verdict.reason, 'hot');
  assert.equal(verdict.newestHumanAt, now - 5 * 60_000);
  assert.ok(verdict.ageMinutes > 4.9 && verdict.ageMinutes < 5.1);
});

test('hotnessOf is no-human when only agents and clocks wrote', () => {
  const now = 10_000_000;
  const messages = [
    { type: 'user', at: now - 60_000, sourceKind: 'agent-message' },
    { type: 'user', at: now - 30_000, sourceKind: 'session-core-clock' },
    { type: 'assistant', at: now - 20_000 },
  ];
  const verdict = hotnessOf(messages, { now });
  assert.equal(verdict.hot, false);
  assert.equal(verdict.reason, 'no-human');
  assert.equal(verdict.newestHumanAt, null);
});

test('hotnessOf is no-time when the human message carries no timestamp', () => {
  const messages = [
    { type: 'user', at: 0, sourceKind: 'user' },
    { type: 'user', at: 0, sourceKind: 'session-core-clock' },
  ];
  const verdict = hotnessOf(messages, { now: Date.now() });
  assert.equal(verdict.hot, false);
  assert.equal(verdict.reason, 'no-time');
  assert.equal(verdict.newestHumanAt, null);
});

test('hotnessOf is stale when the newest human message is older than hotMinutes', () => {
  const now = 10_000_000;
  const messages = [
    { type: 'user', at: now - 31 * 60_000, sourceKind: 'user' },
    { type: 'user', at: now - 60_000, sourceKind: 'session-core-clock' },
  ];
  const verdict = hotnessOf(messages, { now });
  assert.equal(verdict.hot, false);
  assert.equal(verdict.reason, 'stale');
  assert.equal(verdict.newestHumanAt, now - 31 * 60_000);
  assert.ok(verdict.ageMinutes > 30.9);
});

test('maxFrames keeps only the newest frames', (t) => {
  const home = makeHome(t);
  writeLedger(home, [
    [userEvent({ seq: 1, time: 1000, text: 'old question' })],
    [assistantEvent({ seq: 2, time: 2000, id: 'a-2', text: 'old answer' })],
    [userEvent({ seq: 3, time: 3000, text: 'newest question' })],
  ]);
  const all = readSessionMessages(home, SID);
  assert.equal(all.messages.length, 3);
  const tail = readSessionMessages(home, SID, { maxFrames: 1 });
  assert.deepEqual(tail.messages.map((message) => message.text), ['newest question']);
});

test('a corrupt frame and a corrupt line are skipped instead of thrown', (t) => {
  const home = makeHome(t);
  const broken = Buffer.concat([
    Buffer.from([0x28, 0xb5, 0x2f, 0xfd]),
    Buffer.from('this is not a zstd frame'),
  ]);
  const mixed = Buffer.concat([
    Buffer.from(`${JSON.stringify(userEvent({ seq: 5, time: 5000, text: 'survivor' }))}\n`),
    Buffer.from('{not json at all}\n'),
    Buffer.from(`${JSON.stringify(assistantEvent({ seq: 6, time: 6000, id: 'a-6', text: 'still here' }))}\n`),
  ]);
  writeLedger(home, [
    [userEvent({ seq: 1, time: 1000, text: 'before the break' })],
    broken,
    zstdCompressSync(mixed),
  ]);
  const result = readSessionMessages(home, SID);
  assert.equal(result.ok, true);
  assert.deepEqual(result.messages.map((message) => message.text), ['before the break', 'survivor', 'still here']);
});

test('the default limits are the documented ones', () => {
  assert.equal(DEFAULT_MAX_FRAMES, 400);
  assert.equal(DEFAULT_MAX_BYTES, 64 * 1024 * 1024);
  assert.equal(humanSpoke('user'), true);
  assert.equal(humanSpoke('agent-message'), false);
  assert.equal(humanSpoke(''), false);
});

/* The play button names one message, and in a long Session that message is
   older than the tail window `readSessionMessages` reads. Measured on this
   machine 2026-12-06: a real Session ledger held 14,410 frames, so the 400-frame
   tail reached back only about three turns. The button found nothing to say and
   spun, which read as "broken". */
test('findAssistantText reaches a message older than the tail window', (t) => {
  const home = makeHome(t);
  const frames = [[assistantEvent({ seq: 1, time: 1000, id: 'ancient', text: 'the buried answer' })]];
  for (let index = 0; index < 60; index += 1) {
    frames.push([userEvent({ seq: 100 + index, time: 2000 + index, text: `chatter ${index}` })]);
  }
  writeLedger(home, frames);

  const tail = readSessionMessages(home, SID, { maxFrames: 10 });
  assert.equal(assistantTextById(tail.messages, 'ancient'), '');

  const deep = findAssistantText(home, SID, 'ancient');
  assert.equal(deep.ok, true);
  assert.equal(deep.text, 'the buried answer');
  assert.equal(deep.frames > 10, true);
});

test('findAssistantText never returns the reasoning block', (t) => {
  const home = makeHome(t);
  writeLedger(home, [[
    assistantEvent({ seq: 1, time: 1000, id: 'a-1', text: 'the visible answer', reasoning: 'secret chain' }),
  ]]);
  const found = findAssistantText(home, SID, 'a-1');
  assert.equal(found.text, 'the visible answer');
  assert.equal(found.text.includes('secret chain'), false);
});

test('findAssistantText reports a miss and a missing ledger differently', (t) => {
  const home = makeHome(t);
  writeLedger(home, [[assistantEvent({ seq: 1, time: 1000, id: 'a-1', text: 'answer' })]]);
  const miss = findAssistantText(home, SID, 'not-there');
  assert.equal(miss.ok, true);
  assert.equal(miss.text, '');

  const gone = findAssistantText(home, 'session-with-no-ledger', 'a-1');
  assert.equal(gone.ok, false);
  assert.equal(gone.code, 'E_TRANSCRIPT_NO_LEDGER');
  assert.equal(gone.text, '');
});

test('a step message with no text block is empty, not an error', (t) => {
  const home = makeHome(t);
  writeLedger(home, [[
    {
      type: 'assistant/message',
      seq: 1,
      time: 1000,
      data: {
        turn: 1,
        step: 3,
        message: { role: 'assistant', id: 'step-only', content: [{ type: 'tool-call', name: 'read', arguments: '{}' }] },
      },
    },
  ]]);
  const found = findAssistantText(home, SID, 'step-only');
  assert.equal(found.ok, true);
  assert.equal(found.text, '');
});
