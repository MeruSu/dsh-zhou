/**
 * Tests for the read-only `runtime_info` tool and the `list_session` footer.
 *
 * The point of this tool is that it cannot lie: `has` and `toolsCount` come from
 * the same `definitions(scope, toolSet)` call the kernel uses to build the
 * model-facing schema, so a gate and its report can never disagree. The harness
 * below therefore implements that call **from the registered `when`
 * predicates** — if the tool ever grew its own copy of the gate, these
 * assertions would go red.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { registerTools } from '../../lib/chief/tools.js';
import { validateArgs } from '../../lib/chief/toolkit.js';
import { readToolRegistry, toolNames } from '../../lib/chief/tool-registry.js';
import {
  WATCHED_TOOLS,
  describeRuntime,
  dshVersion,
  hostStart,
  isoLocal,
  pluginVersion,
  resetRuntimeCache,
  runtimeLine,
  visibleToolNames,
} from '../../lib/chief/runtime-info.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE = JSON.parse(fs.readFileSync(path.join(HERE, '..', '..', 'package.json'), 'utf8'));

/** A chief core stub: only `hasReplyWork` and `config` are touched at registration. */
function makeBus({ replyWork = false } = {}) {
  return {
    config: { deliveryTimeoutMs: 1000 },
    hasReplyWork() { return replyWork; },
    sessionStore: { get() { return undefined; }, list() { return []; } },
  };
}

/**
 * A ctx whose `tools` service both collects registrations and answers
 * `definitions()` by evaluating each `when` predicate — the real admission shape.
 */
function makeCtx({ replyWork = false } = {}) {
  const regs = [];
  const service = {
    register(definition, options) {
      regs.push({ name: definition.name, when: options?.when, definition });
      return () => {};
    },
    definitions(agent, toolSet) {
      return regs
        .filter((entry) => (typeof entry.when !== 'function' ? true : entry.when({ agent, toolSet })))
        .map((entry) => ({ name: entry.name }));
    },
  };
  const ctx = {
    tools: service,
    get(key) { return key === 'tools' ? service : undefined; },
    logger: { info() {} },
  };
  return { ctx, regs };
}

/**
 * A ctx whose `tools` service is whatever shape the test hands in — used to
 * prove the three registry postures: only `getAll`, only `definitions`, neither.
 */
function makeCtxFromService(makeService) {
  const regs = [];
  const service = makeService(regs);
  const ctx = {
    tools: service,
    get(key) { return key === 'tools' ? service : undefined; },
    logger: { info() {} },
  };
  return { ctx, regs };
}

/** The exec object the Host hands a tool body. */
function execFor(preset, extra = {}) {
  return {
    agent: {
      id: 'caller',
      session: { header: { agentPreset: preset, cwd: 'C:\\Meru\\WorkSpace\\Seek\\Plugins' } },
    },
    toolSet: {},
    ...extra,
  };
}

function runtimeTool(regs) {
  const found = regs.find((entry) => entry.name === 'mps_info');
  assert.ok(found, 'mps_info must be registered');
  return found.definition;
}

test('has/toolsCount come from the same admission as the gate', async () => {
  for (const preset of ['chief', 'maid', 'dev', 'scholar']) {
    const { ctx, regs } = makeCtx();
    registerTools(ctx, makeBus());
    const value = await runtimeTool(regs).execute({}, execFor(preset));
    const visible = regs
      .filter((entry) => (typeof entry.when !== 'function' ? true : entry.when({ agent: execFor(preset).agent, toolSet: {} })))
      .map((entry) => entry.name);
    assert.equal(value.toolsCount, visible.length, `${preset}: toolsCount must equal the admitted tool count`);
    for (const name of WATCHED_TOOLS) {
      assert.equal(value.has[name], visible.includes(name), `${preset}: has.${name} must match the gate`);
    }
  }
});

test('has reflects THIS step admission, not the wider registered view', () => {
  // The step admitted one tool; the scope view would admit two. The tool must
  // report the step, because that is the set the model actually had.
  const tools = {
    definitions(_agent, toolSet) {
      return toolSet === undefined
        ? [{ name: 'mps_list' }, { name: 'mps_set_preset' }]
        : [{ name: 'mps_list' }];
    },
  };
  const step = describeRuntime({ tools, agent: { id: 'x' }, toolSet: {}, nowMs: 0, uptimeSeconds: 0 });
  assert.equal(step.admission, 'step');
  assert.equal(step.toolsCount, 1);
  assert.equal(step.has.mps_set_preset, false);
  assert.equal(step.has.mps_list, true);

  const registered = describeRuntime({ tools, agent: { id: 'x' }, nowMs: 0, uptimeSeconds: 0 });
  assert.equal(registered.admission, 'registered');
  assert.equal(registered.has.mps_set_preset, true);
  assert.match(registered.note, /step admission was not available/);
});
test('3.34.1: a non-chief caller sees set_preset and remove too (gate removed)', async () => {
  const { ctx, regs } = makeCtx();
  registerTools(ctx, makeBus());
  const value = await runtimeTool(regs).execute({}, execFor('dev'));
  assert.equal(value.has.mps_set_preset, true);
  assert.equal(value.has.mps_remove, true);
  assert.equal(value.has.mps_list, true);
  assert.equal(value.has.mps_send, true);
  assert.equal(value.preset, 'dev');
  assert.equal(value.admission, 'step');
});

test('3.34.1: an unknown preset reads as empty but still sees every tool', async () => {
  const { ctx, regs } = makeCtx();
  registerTools(ctx, makeBus());
  const value = await runtimeTool(regs).execute({}, { agent: { id: 'x' }, toolSet: {} });
  assert.equal(value.preset, '');
  assert.equal(value.has.mps_set_preset, true);
  assert.equal(value.has.mps_remove, true);
  assert.equal(value.has.mps_send, true);
  assert.equal(value.has.mps_list, true);
});

test('pluginVersion is the version of the loaded package.json', () => {
  resetRuntimeCache();
  assert.equal(pluginVersion(), PACKAGE.version);
  assert.equal(describeRuntime({ nowMs: 0, uptimeSeconds: 0 }).pluginVersion, PACKAGE.version);
});

test('hostStart turns uptime into a start stamp on the local wall clock', () => {
  const now = Date.UTC(2026, 10, 28, 12, 0, 0);
  const { startedAt, uptimeSeconds } = hostStart(now, 3600);
  assert.equal(uptimeSeconds, 3600);
  // Same instant, written in the machine's own offset.
  assert.equal(Date.parse(startedAt), now - 3600 * 1000);
  assert.match(startedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
});

test('isoLocal keeps the local offset, and pads every field', () => {
  const stamp = isoLocal(new Date(Date.UTC(2026, 0, 5, 1, 2, 3)));
  assert.match(stamp, /^2026-01-0[5-6]T\d{2}:0[0-9]:0[0-9][+-]\d{2}:\d{2}$/);
});

test('every documented field is present and no undefined leaks in', async () => {
  const { ctx, regs } = makeCtx();
  registerTools(ctx, makeBus());
  const value = await runtimeTool(regs).execute({}, execFor('chief'));
  const expected = [
    'ok', 'hostPid', 'hostStartedAt', 'uptimeSeconds', 'dshVersion', 'pluginVersion',
    'toolsCount', 'has', 'cwd', 'preset', 'admission', 'pending', 'note',
    'rosterSavesSkipped',
    // 3.20.14: interrupts and turn-boundary skips are counted apart, so "why
    // did nothing get aborted" is answerable from the info call.
    'interruptTurns', 'boundarySkips',
  ];
  assert.deepEqual(Object.keys(value).sort(), expected.slice().sort());
  for (const key of expected) assert.notEqual(value[key], undefined, `${key} must not be undefined`);
  assert.equal(value.ok, true);
  // 3.20.9: the skip counter has a readable home. A bus that never skipped
  // (this stub has no counter at all) reports 0, never undefined.
  assert.equal(value.rosterSavesSkipped, 0);
  assert.equal(value.hostPid, process.pid);
  assert.deepEqual(Object.keys(value.has).sort(), WATCHED_TOOLS.slice().sort());
  assert.equal(value.cwd, 'C:\\Meru\\WorkSpace\\Seek\\Plugins');
  assert.equal(typeof value.note, 'string');
  // pending is either null or an object with an ok flag; on this machine it may
  // resolve to a real diff, so only assert the shape, never the content.
  assert.ok(value.pending === null || (typeof value.pending === 'object' && 'ok' in value.pending),
    'pending must be null or an object carrying ok');
});

test('a field that cannot be read is null and note says so, never invented', () => {
  resetRuntimeCache();
  const originalVersion = process.env.DSH_VERSION;
  const originalArgv = process.argv;
  delete process.env.DSH_VERSION;
  try {
    process.argv = ['node', 'C:\\definitely\\not\\a\\dsh\\bin.js'];
    resetRuntimeCache();
    assert.equal(dshVersion(), null);
    const value = describeRuntime({ nowMs: Date.now(), uptimeSeconds: 0 });
    assert.equal(value.dshVersion, null);
    assert.match(value.note, /dshVersion could not be read/);
    // No tools service at all: the reading degrades instead of throwing.
    assert.equal(value.toolsCount, 0);
    assert.equal(value.admission, 'unavailable');
    assert.match(value.note, /tools service was not reachable/);
  } finally {
    process.argv = originalArgv;
    if (originalVersion !== undefined) process.env.DSH_VERSION = originalVersion;
    resetRuntimeCache();
  }
});

test('visibleToolNames reports which admission answered', () => {
  const defs = [{ name: 'a' }, { name: 'b' }];
  const tools = { definitions: (_agent, toolSet) => (toolSet === undefined ? defs : defs.slice(0, 1)) };
  assert.deepEqual(visibleToolNames({ tools, agent: {}, toolSet: {} }), { names: ['a'], admission: 'step' });
  assert.deepEqual(visibleToolNames({ tools, agent: {} }), { names: ['a', 'b'], admission: 'registered' });
  assert.deepEqual(visibleToolNames({ tools: undefined, agent: {} }), { names: [], admission: 'unavailable' });
  const throwing = { definitions() { throw new Error('boom'); } };
  assert.equal(visibleToolNames({ tools: throwing, agent: {} }).admission, 'unavailable');
});

test('list_session footer names the process, and the renderer prints it last', async () => {
  const { ctx, regs } = makeCtx();
  const bus = makeBus();
  bus.listSessions = async () => ({
    total: 0,
    shown: 0,
    entries: [],
    note: 'nothing here',
  });
  registerTools(ctx, bus);
  const listTool = regs.find((entry) => entry.name === 'mps_list');
  assert.ok(listTool, 'list_session must be registered');
  // The stub bus exposes `list` rather than `listSessions`; feed the tool the
  // shape it returns so the footer can be asserted without a full core.
  bus.list = async () => ({ total: 0, shown: 0, entries: [], note: 'nothing here' });
  const rendered = listTool.definition.output.render({}, {
    total: 0,
    shown: 0,
    entries: [],
    note: 'nothing here',
    runtime: 'runtime: pid 1 started 2026-11-28T20:30:40+08:00 · preset chief · plugin 1.1.34 · tools 42',
  });
  const text = rendered.map((block) => block.text).join('\n');
  assert.match(text, /^runtime: pid 1 started 2026-11-28T20:30:40\+08:00 · preset chief · plugin 1\.1\.34 · tools 42$/m);
  assert.ok(text.indexOf('runtime: pid') > text.indexOf('nothing here'), 'the footer must come last');
});

test('runtimeLine is one line and survives unreadable fields', () => {
  const line = runtimeLine({
    hostPid: 12345,
    hostStartedAt: '2026-11-28T20:30:40+08:00',
    preset: '',
    pluginVersion: null,
    toolsCount: 0,
  });
  assert.equal(line, 'runtime: pid 12345 started 2026-11-28T20:30:40+08:00 · preset ? · plugin ? · tools 0');
});

test('the runtime_info output schema declares every field the body returns', async () => {
  const { ctx, regs } = makeCtx();
  registerTools(ctx, makeBus());
  const definition = runtimeTool(regs);
  const schemaFields = Object.keys(definition.output.schema.properties).sort();
  // 3.20.15: lastIdleSettle is the one field that is deliberately optional,
  // so properties equals required plus that single name — never minus more.
  assert.deepEqual(
    schemaFields.filter((name) => name !== 'lastIdleSettle'),
    definition.output.schema.required.slice().sort(),
  );
  assert.ok(!definition.output.schema.required.includes('lastIdleSettle'),
    'lastIdleSettle must stay optional: a Host that never interrupted has no number to report');
  const value = await definition.execute({}, execFor('chief'));
  for (const key of Object.keys(value)) {
    assert.ok(schemaFields.includes(key), `${key} is returned but not declared`);
  }
  assert.deepEqual(Object.keys(definition.output.schema.properties.has.properties).sort(), WATCHED_TOOLS.slice().sort());
});

test('3.20.15: a Host that never interrupted leaves lastIdleSettle out entirely', async () => {
  const { ctx, regs } = makeCtx();
  const bus = makeBus();
  registerTools(ctx, bus);
  const value = await runtimeTool(regs).execute({}, execFor('chief'));
  assert.equal('lastIdleSettle' in value, false, 'the key must be absent, not {} or null');
  assert.equal(JSON.stringify(value).includes('lastIdleSettle'), false,
    'nothing in the payload may carry the name either');
});

test('3.20.15: a sampled Host reports three keys, and both nullable shapes validate', async () => {
  const { ctx, regs } = makeCtx();
  const bus = makeBus();
  bus.lastIdleSettle = {
    settledMs: 0,
    lastTurnEndAgoMs: null,
    sampledAt: '2026-12-04T16:14:00.000Z',
  };
  registerTools(ctx, bus);
  const definition = runtimeTool(regs);
  const nullSettled = await definition.execute({}, execFor('chief'));
  assert.deepEqual(Object.keys(nullSettled.lastIdleSettle).sort(), ['lastTurnEndAgoMs', 'sampledAt', 'settledMs']);
  assert.ok(nullSettled.lastIdleSettle.settledMs >= 0);
  assert.equal(nullSettled.lastIdleSettle.lastTurnEndAgoMs, null);
  assert.deepEqual(validateArgs(definition.output.schema, nullSettled), [],
    'a null lastTurnEndAgoMs is legal');

  bus.lastIdleSettle = { settledMs: 19, lastTurnEndAgoMs: 19, sampledAt: '2026-12-04T16:14:00.000Z' };
  const numberSettled = await definition.execute({}, execFor('chief'));
  assert.equal(numberSettled.lastIdleSettle.lastTurnEndAgoMs, 19);
  assert.deepEqual(validateArgs(definition.output.schema, numberSettled), [],
    'an integer lastTurnEndAgoMs is legal too');

  // The pair above proves the field is reachable; this proves the oneOf node is
  // actually checked rather than skipped (the 3.9.4 trap).
  const broken = { ...numberSettled, lastIdleSettle: { ...numberSettled.lastIdleSettle, lastTurnEndAgoMs: '19' } };
  const violations = validateArgs(definition.output.schema, broken);
  assert.ok(violations.some((line) => line.includes('lastTurnEndAgoMs')),
    'a string must be rejected by the oneOf node, not waved through');
});

/* --------------------------- 0.3.0-rc.2: the registry lost definitions() */

test('tool-registry: getAll wins, definitions is the fallback, and neither is unavailable', () => {
  // The names of a definition ride on `name`, or on `toolName` if a build set
  // only that one.
  const fresh = { getAll: () => [{ name: 'a' }, { toolName: 'b' }, { description: 'no name' }] };
  assert.deepEqual(toolNames(fresh), ['a', 'b']);
  assert.equal(readToolRegistry(fresh).source, 'getAll');

  const legacy = { definitions: () => [{ name: 'c' }] };
  assert.deepEqual(toolNames(legacy), ['c']);
  assert.equal(readToolRegistry(legacy).source, 'definitions');

  // Both readers present: the new one answers, so a kernel is never read
  // through a method that another build may already have removed.
  const both = { getAll: () => [{ name: 'new' }], definitions: () => [{ name: 'old' }] };
  assert.deepEqual(toolNames(both), ['new']);
  assert.equal(readToolRegistry(both).source, 'getAll');

  // Neither reader: unavailable, which is a different fact from "no tools".
  assert.deepEqual(toolNames({ register() {} }), []);
  assert.equal(readToolRegistry({ register() {} }).source, 'unavailable');
  assert.equal(readToolRegistry(undefined).source, 'unavailable');
  // A reader that answers with something that is not a list cannot be read.
  assert.equal(readToolRegistry({ getAll: () => undefined }).source, 'unavailable');
  assert.equal(readToolRegistry({ getAll: () => { throw new Error('boom'); } }).source, 'unavailable');
});

test('visibleToolNames answers all three registry postures', () => {
  const names = ['mps_list', 'mps_send'];
  // 0.3.0-rc.2: only getAll(). It cannot see a step, so even a step call is
  // reported as the registered view — never as `unavailable`, and never `step`.
  const fresh = { getAll: () => names.map((name) => ({ name })) };
  assert.deepEqual(visibleToolNames({ tools: fresh, agent: {}, toolSet: {} }),
    { names, admission: 'registered' });
  assert.deepEqual(visibleToolNames({ tools: fresh, agent: {} }),
    { names, admission: 'registered' });

  // Scope is still the Agent, exactly what `definitions(agent)` meant.
  let seenScope;
  const agent = { id: 'caller' };
  const scoped = { getAll: (scope) => { seenScope = scope; return [{ name: 'a' }]; } };
  assert.deepEqual(visibleToolNames({ tools: scoped, agent }), { names: ['a'], admission: 'registered' });
  assert.equal(seenScope, agent);

  // A build whose getAll() takes no argument at all still answers.
  const strict = {
    getAll(...args) {
      if (args.length > 0) throw new Error('takes no scope');
      return [{ name: 'a' }];
    },
  };
  assert.deepEqual(visibleToolNames({ tools: strict, agent }), { names: ['a'], admission: 'registered' });

  // Legacy reader: a real step admission is still readable, so `step` survives.
  const old = { definitions: (_agent, toolSet) => (toolSet === undefined ? [{ name: 'x' }, { name: 'y' }] : [{ name: 'x' }]) };
  assert.deepEqual(visibleToolNames({ tools: old, agent: {}, toolSet: {} }), { names: ['x'], admission: 'step' });
  assert.deepEqual(visibleToolNames({ tools: old, agent: {} }), { names: ['x', 'y'], admission: 'registered' });

  // Neither reader: unavailable.
  assert.deepEqual(visibleToolNames({ tools: { register() {} }, agent: {} }),
    { names: [], admission: 'unavailable' });
});

test('0.3.0-rc.2: mps_info counts a getAll-only registry instead of reporting zero', async () => {
  const { ctx, regs } = makeCtxFromService((collected) => ({
    register(definition, options) {
      collected.push({ name: definition.name, when: options?.when, definition });
      return () => {};
    },
    getAll(scope) {
      return collected
        .filter((entry) => (typeof entry.when !== 'function' ? true : entry.when({ agent: scope })))
        .map((entry) => ({ name: entry.name, description: 'stub', parameters: { type: 'object' } }));
    },
  }));
  registerTools(ctx, makeBus());
  const agent = execFor('chief').agent;
  const admitted = regs
    .filter((entry) => (typeof entry.when !== 'function' ? true : entry.when({ agent })))
    .map((entry) => entry.name);

  const value = await runtimeTool(regs).execute({}, execFor('chief'));
  assert.ok(value.toolsCount > 0, 'a reachable registry must not read as zero tools');
  assert.equal(value.toolsCount, admitted.length);
  for (const name of WATCHED_TOOLS) {
    assert.equal(value.has[name], admitted.includes(name), `has.${name} must match the registry`);
  }
  // getAll() has no toolSet, so the honest label is the registered view.
  assert.equal(value.admission, 'registered');
  assert.match(value.note, /step admission was not available/);
  assert.doesNotMatch(value.note, /no registry reader/);
});

test('0.3.0-rc.2: a reachable service with no reader says exactly that', async () => {
  const { ctx, regs } = makeCtxFromService((collected) => ({
    register(definition, options) {
      collected.push({ name: definition.name, when: options?.when, definition });
      return () => {};
    },
  }));
  registerTools(ctx, makeBus());
  const value = await runtimeTool(regs).execute({}, execFor('chief'));
  assert.equal(value.toolsCount, 0);
  assert.equal(value.admission, 'unavailable');
  for (const name of WATCHED_TOOLS) assert.equal(value.has[name], false);
  // The old wording claimed the service was unreachable; here it is right there.
  assert.match(value.note, /no registry reader/);
  assert.doesNotMatch(value.note, /not reachable/);
});

test('0.3.0-rc.2: the step admission is read from toolStep, with toolSet kept as the old name', async () => {
  const { ctx, regs } = makeCtxFromService((collected) => ({
    register(definition, options) {
      collected.push({ name: definition.name, when: options?.when, definition });
      return () => {};
    },
    definitions(_agent, toolSet) {
      return toolSet === undefined
        ? [{ name: 'mps_list' }, { name: 'mps_send' }]
        : [{ name: 'mps_list' }];
    },
  }));
  registerTools(ctx, makeBus());
  const tool = runtimeTool(regs);

  const byNewName = await tool.execute({}, { ...execFor('chief'), toolSet: undefined, toolStep: {} });
  assert.equal(byNewName.admission, 'step', 'toolStep must be recognised as the step admission');
  assert.equal(byNewName.toolsCount, 1);

  const byOldName = await tool.execute({}, execFor('chief'));
  assert.equal(byOldName.admission, 'step', 'toolSet must keep working on an older kernel');
  assert.equal(byOldName.toolsCount, 1);

  const neither = await tool.execute({}, { ...execFor('chief'), toolSet: undefined });
  assert.equal(neither.admission, 'registered');
  assert.equal(neither.toolsCount, 2);
});
