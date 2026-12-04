import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createMessageSearch, stepsByMessage } from '../../lib/chief/message-search.js';

/**
 * 3.14.0 `full` mode, checked against a slice of a real Host ledger
 * (`test/fixtures/ledger-slice.json`, taken from a live `session.v4.jsonl.zstd`
 * and trimmed to 240-character strings).
 *
 * The first version of this test used hand-written events: `{type:'reasoning'}`
 * and `data.error`, shapes the Host never writes. It passed while `full:true`
 * rendered no reasoning at all and failures with empty bodies. The fixture is
 * here so that cannot happen twice.
 */

const FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'ledger-slice.json'), 'utf8'));
const byType = (type) => FIXTURE.filter((event) => event.type === type);
const reasoningEvent = byType('assistant/message').find((event) => event.data.message.content.some((block) => block.type === 'reasoning')
  && event.data.message.content.every((block) => block.type !== 'text'));
const replyEvent = byType('assistant/message').find((event) => event.data.message.content.some((block) => block.type === 'text'));
const failedResult = byType('tool/result').find((event) => event.data.message.isError === true || event.data.isError === true);
const okResult = byType('tool/result').find((event) => event !== failedResult);

test('the fixture is the shape the Host writes, not a paraphrase', () => {
  assert.ok(reasoningEvent, 'a real assistant/message carries a reasoning block');
  const reasoning = reasoningEvent.data.message.content.find((block) => block.type === 'reasoning');
  assert.equal(typeof reasoning.text, 'string');
  assert.ok(reasoning.text.length > 20);
  assert.ok(failedResult, 'a real failed tool/result is present');
  assert.equal(failedResult.data.message.role, 'tool');
  assert.equal(typeof failedResult.data.message.content[0].text, 'string');
});

test('reasoning inside assistant/message becomes a 思考 line', () => {
  const steps = stepsByMessage(FIXTURE);
  const rendered = [...steps.values()].join('\n');
  const reasoning = reasoningEvent.data.message.content.find((block) => block.type === 'reasoning');
  assert.match(rendered, /〔思考〕/u, 'the thinking block is rendered');
  assert.ok(rendered.includes(reasoning.text.slice(0, 40)), 'and it is this message’s text');
});

test('a tool call inside assistant/message becomes a 调用 line', () => {
  const rendered = [...stepsByMessage(FIXTURE).values()].join('\n');
  assert.match(rendered, /〔调用〕→ \S+\(/u);
});

test('a failed result keeps its code and the first line of its body', () => {
  const rendered = [...stepsByMessage(FIXTURE).values()].join('\n');
  const body = failedResult.data.message.content[0].text;
  const line = rendered.split('\n').find((row) => row.startsWith('✗'));
  assert.ok(line, 'a ✗ line exists');
  assert.equal(line, `✗ ${failedResult.data.error?.code ?? 'ERROR'}: ${body.split('\n')[0].slice(0, 120)}`);
});

test('a successful result stays out of the rendering', () => {
  const rendered = [...stepsByMessage(FIXTURE).values()].join('\n');
  const body = okResult.data.message.content[0].text.slice(0, 40);
  assert.equal(rendered.includes(body), false, 'successful tool output is not repeated');
});

test('steps belong to the message that produced them, and the limit still counts entries', () => {
  const events = [
    { type: 'assistant/message', time: 10, data: { message: { role: 'assistant', content: [{ type: 'text', text: '第一答' }] } } },
    { type: 'assistant/message', time: 11, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '想一想' }, { type: 'tool-call', id: 'c-1', name: 'mps_list', arguments: '{}' }] } } },
  ];
  const messages = [
    { role: 'assistant', time: 10, text: '第一答' },
    { role: 'assistant', time: 11, text: '' },
  ];
  const out = createMessageSearch(events, messages, { full: true });
  assert.ok(out.length <= messages.length, 'the limit counts entries, so it cannot be exceeded');
  const thinking = out.find((entry) => entry.time === 11);
  assert.ok(thinking, 'a step-only turn is an entry of its own while the limit allows it');
  assert.match(thinking.text, /^〔思考〕想一想\n〔调用〕→ mps_list\(\{\}\)$/u);
  assert.equal(out.find((entry) => entry.time === 10).text, '第一答', 'a reply keeps its own words first');
  assert.deepEqual(out.map((entry) => entry.time), [...out.map((entry) => entry.time)].sort((a, b) => a - b));
  const tight = createMessageSearch(events, [messages[1]], { full: true });
  assert.equal(tight.length, 1, 'a narrower limit cuts the oldest entry, not the newest');
  assert.equal(tight[0].time, 11);
});

test('a message does not inherit another turn’s steps', () => {
  const out = createMessageSearch(FIXTURE, FIXTURE
    .filter((event) => event.type === 'user/message' || event.type === 'assistant/message')
    .map((event) => ({
      role: event.type === 'user/message' ? 'user' : 'assistant',
      time: event.time,
      text: event.data.message.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n'),
    }))
    .filter((message) => message.text !== ''), { full: true });
  const ownReasoning = reasoningEvent.data.message.content.find((block) => block.type === 'reasoning').text.slice(0, 40);
  const reply = out.find((entry) => entry.time === replyEvent.time);
  assert.ok(reply, 'the reply is still returned');
  assert.equal(reply.text.includes(ownReasoning), false);
});

test('one entry never carries more than 20 step lines', () => {
  const block = (index) => ({ type: 'tool-call', name: `tool-${index}`, arguments: '{}' });
  const events = [
    { type: 'assistant/message', time: 1, data: { message: { role: 'assistant', content: Array.from({ length: 30 }, (_unused, index) => block(index)) } } },
    { type: 'assistant/message', time: 2, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } } },
  ];
  assert.equal(stepsByMessage(events).get('1|assistant').split('\n').at(-1), '…还有 10 步');
  const out = createMessageSearch(events, [{ role: 'assistant', time: 1, text: 'start' }, { role: 'assistant', time: 2, text: 'done' }], { full: true });
  assert.equal(out.length, 2, 'the capped entry is kept, not dropped');
});

test('a call seen twice (block and event) is rendered once', () => {
  const events = [
    { type: 'assistant/message', time: 1, data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'mps_list', arguments: '{}' }] } } },
    { type: 'tool/call', time: 2, data: { id: 'call-1', name: 'mps_list', arguments: '{}' } },
  ];
  const rendered = stepsByMessage(events).get('1|assistant');
  assert.equal(rendered.split('〔调用〕').length - 1, 1);
});

test('a failure joins the entry that made the call, not the latest one', () => {
  const events = [
    { type: 'assistant/message', time: 1, data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'call-9', name: 'edit', arguments: '{}' }] } } },
    { type: 'assistant/message', time: 2, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'next turn' }] } } },
    { type: 'tool/result', time: 3, data: { message: { role: 'tool', toolCallId: 'call-9', isError: true, content: [{ type: 'text', text: 'boom\nsecond line' }] } } },
  ];
  const steps = stepsByMessage(events);
  assert.match(steps.get('1|assistant'), /✗ ERROR: boom/u);
  assert.equal(steps.has('2|assistant'), false);
});

test('full:false returns the very same array, so 3.13.0 output cannot drift', () => {
  const messages = [{ role: 'assistant', time: replyEvent.time, text: 'hi' }];
  assert.equal(createMessageSearch(FIXTURE, messages), messages);
  assert.equal(createMessageSearch(FIXTURE, messages, { full: false }), messages);
});
