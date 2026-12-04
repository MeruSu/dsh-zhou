/**
 * 3.8.0 — a target parked in a sleep-style wait is interruptible.
 *
 * The detector is deliberately narrow, and every rule around it leans the same
 * way: an uncertain reading must say "it is working", because a wrong interrupt
 * cuts real work while a missed one costs the patience 3.7.0 already had.
 *
 * These tests drive the real `send()` path — the detector never runs on its own
 * there — and feed it fabricated event streams instead of a live Host. The
 * window is passed as a fraction of a second so a wait costs milliseconds.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createChiefCore, callIsSleepStyle, shellCallIsPlainWait, sleepingOnWait } from '../../lib/chief/core.js';

import { isolateDshHome } from '../_helpers/temp-home.mjs';
isolateDshHome();

const CALLER = { id: 's-caller', title: 'caller', cwd: 'C:/work' };
const NOTICE = 'agent-message';
const NOW = 1_700_000_000_000;

/**
 * Host double with a synthetic event log.
 *
 * `state.events` is the target Agent's `session.snapshotEvents()` — the same
 * in-memory array the kernel keeps, so the detector reads exactly what it reads
 * in production, only with the timestamps a test can control.
 */
function makeHost(config = {}, { clock = () => NOW } = {}) {
  const state = { messages: [], cancels: [], resolveCalls: 0, idleWaiters: [], holdAllIdle: false, events: [], handlers: new Map(), live: new Map() };
  const inbox = {
    nextTurn: [],
    nextStep: [],
    append(target, message) { this[bucket(target)].push(message); },
    prepend(target, message) { this[bucket(target)].unshift(message); },
    remove(id) {
      for (const name of ['nextTurn', 'nextStep']) {
        const at = this[name].findIndex((entry) => entry.id === id);
        if (at >= 0) { this[name].splice(at, 1); return true; }
      }
      return false;
    },
    clear() { this.nextTurn = []; this.nextStep = []; },
    splice(target, count) { return this[bucket(target)].splice(0, count); },
  };
  const agent = {
    id: 's-target',
    status: 'idle',
    session: { id: 's-target', snapshotEvents: () => state.events },
    inbox,
    followup(message) { state.messages.push({ mode: 'followup', message }); this.status = 'running'; },
    cancel(cause, options) {
      state.cancels.push({ cause, options });
      if (options?.keepInbox !== true) inbox.clear();
      this.status = 'idle';
    },
    whenIdle() {
      state.idleCalls = (state.idleCalls ?? 0) + 1;
      if (state.holdAllIdle === true) return new Promise((resolve) => { state.idleWaiters.push(resolve); });
      return new Promise((resolve) => { setTimeout(() => { this.status = 'idle'; resolve(); }, 0); });
    },
    settle() {
      this.status = 'idle';
      for (const resolve of state.idleWaiters.splice(0)) resolve();
    },
  };
  const ctx = {
    sessionController: {
      async list() { return { items: [{ sessionId: 's-target', cwd: 'C:/work', origin: 'user', running: agent.status === 'running' }] }; },
      async resolveAgent(id) {
        state.resolveCalls += 1;
        return id === 's-target' ? { agent } : null;
      },
    },
    get(name) {
      if (name === 'sessions') return { get: (id) => state.live.get(id) };
      if (name === 'workspaceRegistry') return { list: () => [], async archiveSession() {} };
      return undefined;
    },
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
    clock,
    persist: false,
  });
  core.attach(ctx);
  return { core, state, agent, inbox };
}

function bucket(target) {
  return target === 'next-step' || target === 'nextStep' ? 'nextStep' : 'nextTurn';
}

/** A `tool/call` event as the kernel writes it: `data.name` plus `data.message.toolCallId`. */
function callEvent(name, args, { at = NOW - 5000, id = 'call-1', seq = 1 } = {}) {
  return { type: 'tool/call', time: at, seq, data: { name, arguments: args, message: { toolCallId: id } } };
}

/** The pairing `tool/result` for a call, carrying the same toolCallId. */
function resultEvent(id = 'call-1', { seq = 2 } = {}) {
  return { type: 'tool/result', time: NOW - 4000, seq, data: { message: { toolCallId: id } } };
}

function send(core, input = {}) {
  return core.send({
    to: 's-target',
    message: 'hello',
    kind: 'notice',
    waitSeconds: 0.05,
    thread: 't-sleep',
    sender: CALLER,
    ...input,
  });
}

// ── the matcher, on its own ────────────────────────────────────────────────

test('only a command that is nothing but a wait counts as one', () => {
  for (const command of ['Start-Sleep -Seconds 30', 'Start-Sleep 30', 'Sleep 30', 'timeout /t 30', 'timeout /t 30 /nobreak', '[Threading.Thread]::Sleep(30000)', '  Sleep 2  ']) {
    assert.equal(shellCallIsPlainWait(command), true, `${command} is a wait`);
  }
  for (const command of ['npm test', 'cargo build --release', 'Start-Sleep 30; npm test', 'Start-Sleep 30 | Out-Null', 'Start-Sleep 30 & echo hi', 'sleep 5 && make', 'echo $(Start-Sleep 1)', 'Start-Sleep -Seconds $n', '', '   ']) {
    assert.equal(shellCallIsPlainWait(command), false, `${JSON.stringify(command)} is work, not a wait`);
  }
});

test('the sleep tool counts, and shells only through a plain wait', () => {
  assert.equal(callIsSleepStyle('sleep', {}), true);
  assert.equal(callIsSleepStyle('sleep', undefined), true);
  assert.equal(callIsSleepStyle('pwsh', { command: 'Start-Sleep -Seconds 20' }), true);
  assert.equal(callIsSleepStyle('bash', { command: 'Sleep 20' }), true);
  assert.equal(callIsSleepStyle('pwsh', { command: 'Start-Sleep 20; dotnet build' }), false);
  assert.equal(callIsSleepStyle('read', { path: 'a.txt' }), false);
  assert.equal(callIsSleepStyle('workflow', { command: 'Sleep 20' }), false, 'only known shells are inspected');
});

// ── the detector, on fabricated streams ────────────────────────────────────

test('an old unpaired sleep call is sleeping', () => {
  const events = [callEvent('sleep', { seconds: 600 })];
  assert.equal(sleepingOnWait({ interruptOnSleep: true, sleepDetectSeconds: 1.5 }, { session: { snapshotEvents: () => events } }, NOW), true);
});

test('a paired call, a young call, or a non-sleep call is not', () => {
  const config = { interruptOnSleep: true, sleepDetectSeconds: 1.5 };
  const agent = (events) => ({ session: { snapshotEvents: () => events } });
  assert.equal(sleepingOnWait(config, agent([callEvent('sleep', {}), resultEvent()]), NOW), false, 'paired');
  assert.equal(sleepingOnWait(config, agent([callEvent('sleep', {}, { at: NOW - 800 })]), NOW), false, 'younger than the threshold');
  assert.equal(sleepingOnWait(config, agent([callEvent('read', { path: 'x' })]), NOW), false, 'not a sleep tool');
  assert.equal(sleepingOnWait(config, agent([]), NOW), false, 'no events at all');
  assert.equal(sleepingOnWait(config, agent([{ type: 'user/message', time: NOW - 5000, data: {} }]), NOW), false, 'no tool call');
});

test('with the feature off, the detector is not even consulted', () => {
  const events = [callEvent('sleep', { seconds: 600 })];
  const agent = { session: { snapshotEvents: () => events } };
  assert.equal(sleepingOnWait({ interruptOnSleep: false, sleepDetectSeconds: 1.5 }, agent, NOW), false);
});

// ── the send path ──────────────────────────────────────────────────────────

test('sleeping: the wait is skipped, the turn is cut, and the receipt says why', async () => {
  const { core, state, agent } = makeHost({ interruptOnSleep: true, sendWaitSeconds: 0.25 });
  agent.status = 'running';
  state.events = [callEvent('sleep', { seconds: 600 })];

  const receipt = await send(core);

  assert.equal(receipt.waitSkipped, 'sleeping');
  assert.equal(receipt.waitedMs, 0);
  assert.equal(receipt.interrupted, true);
  assert.equal(receipt.deliveredAtHead, true);
  assert.equal(state.cancels.length, 1, 'the parked turn was cut, not waited out');
  assert.equal(state.resolveCalls, 1, 'one resolveAgent for the whole send');
  assert.equal(state.messages.length + (agent.inbox.nextTurn.length > 0 ? 1 : 0) > 0, true);
});

test('a tool call younger than the threshold is not a sleep: the send waits and then refuses', async () => {
  const { core, state, agent } = makeHost({ interruptOnSleep: true, sendWaitSeconds: 0.05 });
  agent.status = 'running';
  state.holdAllIdle = true;
  state.events = [callEvent('sleep', { seconds: 600 }, { at: NOW - 500 })];

  await assert.rejects(send(core), (error) => error.code === 'E_TARGET_BUSY');
  assert.equal(state.cancels.length, 0, 'nothing was cut');
  assert.equal(state.messages.length, 0);
});

test('a shell command with a separator is work, so the send waits', async () => {
  const { core, state, agent } = makeHost({ interruptOnSleep: true, sendWaitSeconds: 0.05 });
  agent.status = 'running';
  state.holdAllIdle = true;
  state.events = [callEvent('pwsh', { command: 'Start-Sleep -Seconds 30; npm test' })];

  await assert.rejects(send(core), (error) => error.code === 'E_TARGET_BUSY');
  assert.equal(state.cancels.length, 0);
});

test('a target with no tool call at all is working, so the send waits', async () => {
  const { core, state, agent } = makeHost({ interruptOnSleep: true, sendWaitSeconds: 0.05 });
  agent.status = 'running';
  state.holdAllIdle = true;
  state.events = [{ type: 'user/message', time: NOW - 9000, seq: 1, data: { text: 'go' } }];

  await assert.rejects(send(core), (error) => error.code === 'E_TARGET_BUSY');
  assert.equal(state.cancels.length, 0);
});

test('the default configuration is 3.7.0 to the letter', async () => {
  // Same sleeping target, same window: with `interruptOnSleep` off the send waits,
  // skips nothing, and the receipt has no `waitSkipped` key at all.
  const { core, state, agent } = makeHost({ sendWaitSeconds: 0.05 });
  agent.status = 'running';
  state.holdAllIdle = true;
  state.events = [callEvent('sleep', { seconds: 600 })];

  await assert.rejects(send(core), (error) => error.code === 'E_TARGET_BUSY');
  assert.equal(state.cancels.length, 0);

  // And with a target that finishes inside the window, the receipt is the 3.7.0 one.
  const second = makeHost({ sendWaitSeconds: 0.25 });
  second.agent.status = 'running';
  second.state.holdAllIdle = true;
  second.state.events = [callEvent('sleep', { seconds: 600 })];
  setTimeout(() => second.agent.settle(), 20);
  const receipt = await send(second.core);
  assert.equal(receipt.waitSkipped, undefined);
  assert.ok(receipt.waitedMs > 0, 'a target that really waited must report a non-zero wait');
});
