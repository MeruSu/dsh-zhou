import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore } from '../lib/chief/core.js';
import { registerTools } from '../lib/chief/tools.js';
import { clockReadings, formatClockLine, localOffsetMinutes, weekdayLabel } from '../lib/chief/clock.js';

import { isolateDshHome } from './_helpers/temp-home.mjs';
// Never let a test write the real DSH_HOME (2026-11-29 residue in state.json).
isolateDshHome();

/**
 * A Host stub for the pre-step hook: `agent/pre-step` listeners are collected,
 * and one Session id is enough to key the once-per-turn bookkeeping.
 */
function makeHost(config = {}) {
  const state = { handlers: new Map() };
  const ctx = {
    sessionController: { async list() { return { items: [] }; } },
    get() { return undefined; },
    on(type, handler) {
      if (!state.handlers.has(type)) state.handlers.set(type, []);
      state.handlers.get(type).push(handler);
    },
    logger: { warn() {}, info() {} },
  };
  const core = createChiefCore({
    ctx,
    config: { persistState: false, audit: false, ...config },
    logger: ctx.logger,
    clock: () => 1_700_000_000_000,
    persist: false,
  });
  core.attach(ctx);
  return { core, state };
}

/** Run one `agent/pre-step` pass through every registered listener. */
async function runPreStep(state, { sessionId = 's-target', turn = 1, step = 1, messages = [] } = {}) {
  let result = { kind: 'enter', messages: [...messages] };
  for (const handler of state.handlers.get('agent/pre-step') ?? []) {
    result = await handler({ agent: { id: sessionId }, turn, step }, async () => result);
  }
  return result;
}

/** The clock messages carried by a decision. */
function clockMessages(result) {
  return (result.messages ?? []).filter((message) => message?.source?.kind === 'session-core-clock');
}

/** The ctx a tool registration needs, collecting every `(name, when)` pair. */
function makeCtx() {
  const regs = [];
  return {
    regs,
    ctx: {
      tools: { register(definition, options) { regs.push({ name: definition.name, when: options?.when, definition }); return () => {}; } },
      get() { return undefined; },
      logger: { info() {} },
    },
  };
}

test('the clock line is one short local line, with no UTC reading and no second line', () => {
  // 2026-11-28T08:14:00Z is 16:14 in +08:00, a Saturday.
  const instant = Date.parse('2026-11-28T08:14:00Z');
  const line = formatClockLine(instant, 480);
  assert.equal(line, '现在 2026-11-28 16:14（周六）');
  assert.equal(line.split('\n').length, 1, 'exactly one line');
  assert.doesNotMatch(line, /T\d\d:\d\d/, 'no ISO stamp');
  assert.doesNotMatch(line, /UTC|GMT|Asia\//, 'no second time base and no zone name');
});

test('the weekday reading follows the shifted wall clock, not the machine zone', () => {
  const instant = Date.parse('2026-11-28T20:30:00Z');
  assert.equal(formatClockLine(instant, 480), '现在 2026-11-29 04:30（周日）');
  assert.equal(formatClockLine(instant, 0), '现在 2026-11-28 20:30（周六）');
  assert.equal(weekdayLabel(1), '周一');
  assert.throws(() => weekdayLabel(9), RangeError);
});

test('now readings carry the local clock, the offset, the ISO stamp and epoch ms', () => {
  const instant = Date.parse('2026-11-28T08:14:05Z');
  const readings = clockReadings(instant, 480);
  assert.equal(readings.local, '2026-11-28 16:14:05');
  assert.equal(readings.offset, '+08:00');
  assert.equal(readings.iso, '2026-11-28T16:14:05+08:00');
  assert.equal(readings.weekday, '周六');
  assert.equal(readings.epochMs, instant);
  const negative = clockReadings(instant, -330);
  assert.equal(negative.offset, '-05:30');
  assert.equal(negative.local, '2026-11-28 02:44:05');
});

test('the process offset is the flipped getTimezoneOffset', () => {
  const date = new Date('2026-11-28T08:14:00Z');
  assert.equal(localOffsetMinutes(date), -date.getTimezoneOffset());
});

test('the clock line is injected once per turn, not once per step', async () => {
  const { state } = makeHost();
  const first = await runPreStep(state, { turn: 7, step: 1 });
  assert.equal(clockMessages(first).length, 1, 'first step of the turn gets one line');
  const text = clockMessages(first)[0].content.map((part) => part.text).join('');
  assert.match(text, /^现在 \d{4}-\d\d-\d\d \d\d:\d\d（周[日一二三四五六]）$/);

  const second = await runPreStep(state, { turn: 7, step: 2 });
  assert.equal(clockMessages(second).length, 0, 'the second step of the same turn gets none');

  const third = await runPreStep(state, { turn: 7, step: 3 });
  assert.equal(clockMessages(third).length, 0, 'nor the third');

  const nextTurn = await runPreStep(state, { turn: 8, step: 1 });
  assert.equal(clockMessages(nextTurn).length, 1, 'a new turn gets its own line');
});

test('the line is appended behind the turn messages and never replaces them', async () => {
  const { state } = makeHost();
  const human = { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } };
  const result = await runPreStep(state, { turn: 1, step: 1, messages: [human] });
  assert.equal(result.messages[0], human, 'the human message stays first and untouched');
  assert.equal(result.messages.length, 2);
  assert.equal(clockMessages(result).length, 1);
});

test('a turn that already carries a clock line is left alone', async () => {
  const { state } = makeHost();
  const carried = {
    id: 'carried',
    role: 'user',
    content: [{ type: 'text', text: '现在 2026-11-28 16:14（周六）' }],
    source: { kind: 'session-core-clock' },
  };
  const result = await runPreStep(state, { turn: 4, step: 1, messages: [carried] });
  assert.equal(clockMessages(result).length, 1, 'the carried line is not duplicated');
  assert.equal(result.messages[0], carried);
});

test('clockLine: false turns the injection off', async () => {
  const { state } = makeHost({ clockLine: false });
  const result = await runPreStep(state, { turn: 1, step: 1 });
  assert.equal(clockMessages(result).length, 0);
});

test('now is registered for every preset and returns five exact readings', async () => {
  const { ctx, regs } = makeCtx();
  registerTools(ctx, { sessionStore: undefined });
  const entry = regs.find((row) => row.name === 'mps_now');
  assert.ok(entry, 'now should be registered');
  for (const preset of ['chief', 'maid', 'dev', 'clerk', 'scholar', 'modeling', 'temp']) {
    assert.equal(entry.when({ agent: { id: 'x', session: { header: { agentPreset: preset } } } }), true, `${preset} sees now`);
  }
  const value = await entry.definition.execute({}, { agent: { session: { header: { agentPreset: 'dev' } } } });
  assert.match(value.local, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  assert.match(value.offset, /^[+-]\d\d:\d\d$/);
  assert.equal(value.iso, `${value.local.replace(' ', 'T')}${value.offset}`);
  assert.match(value.weekday, /^周[日一二三四五六]$/);
  assert.ok(Math.abs(Date.now() - value.epochMs) < 5_000, 'epochMs is the current instant');
});
