/**
 * Contract for `mps_send` as of 2.6.0: delivery, and an interrupt when the
 * target is mid-turn.
 *
 * There is still no `mode`, no `reason` and no `permission` — the caller cannot
 * choose how the message arrives. What changed in 2.6.0 is that a busy target is
 * no longer left alone: the core cuts its running turn and starts the message as
 * the next one, and the receipt says `interrupted: true` with whatever it
 * merged or how it degraded. 3.10.0 replaced `spawn_if_busy` with `just_ask`:
 * a busy target is answered by a read-only stand-in instead of spawning a worker.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { registerTools } from '../../lib/chief/tools.js';
import { parseEnvelope } from '../../lib/chief/envelope.js';

function toolRegistry() {
  const regs = [];
  const ctx = {
    tools: {
      register(definition, options) {
        regs.push({ name: definition.name, when: options?.when, definition });
        return () => {};
      },
    },
    get() { return undefined; },
    logger: { info() {}, warn() {} },
  };
  return { ctx, regs };
}

function busStub({ targetRunning = true, interrupted = false, merged } = {}) {
  const calls = [];
  return {
    calls,
    config: { deliveryTimeoutMs: 1000 },
    hasReplyWork() { return false; },
    sessionStore: { get() { return undefined; }, list() { return []; } },
    async send(input) {
      calls.push({ kind: 'send', input });
      return {
        delivered: true,
        sessionId: input.to,
        targetRunning,
        injected: 'followup',
        interrupted,
        // 2.6.1: the core reports where the message landed, so the stub must too.
        deliveredAtHead: interrupted === true,
        ...merged === undefined ? {} : { merged },
      };
    },
    async resolveRecipient(reference) {
      return { ok: true, sessionId: reference, source: 'explicit' };
    },
    async sendLeader(input) {
      calls.push({ kind: 'report', input });
      return { delivered: true, sessionId: input.to, level: 2, leader: 's-root' };
    },
  };
}

function toolNamed(regs, name) {
  const found = regs.find((entry) => entry.name === name);
  assert.ok(found, `${name} must be registered`);
  return found.definition;
}

const execAs = (preset) => ({ agent: { id: 'caller', session: { header: { agentPreset: preset } } }, signal: undefined });

test('mps_send declares no permission, no mode, no reason and no interrupt flag', () => {
  const { ctx, regs } = toolRegistry();
  registerTools(ctx, busStub());
  const definition = toolNamed(regs, 'mps_send');
  const { properties, required } = definition.parameters;
  assert.equal(properties.permission, undefined, '2.0.1: the plugin cannot raise anyone');
  assert.equal(properties.mode, undefined, '2.0.1: no queue / interrupt / inbox choice exists');
  assert.equal(properties.reason, undefined, '2.0.1: there is no running turn to stop');
  assert.deepEqual(Object.keys(properties).sort(), [
    'closing', 'dry_run', 'just_ask', 'kind', 'max_hops', 'message',
    'new_thread', 'on_timeout', 'reply_to', 'task_id', 'thread', 'to', 'wait_seconds',
  ]);
  // 3.9.3: four parameters nobody used in 412 recorded sends are gone, so the
  // model cannot pay for their descriptions on every turn.
  for (const gone of ['force', 'payload', 'attachments', 'write_scopes']) {
    assert.equal(properties[gone], undefined, `3.9.3: ${gone} is no longer a declared parameter`);
  }
  // A receipt can no longer report a payload or an attachment either: with no
  // way to send one, `payload: false` and `attachments: 0` would be sentences
  // that are always false.
  for (const gone of ['payload', 'attachments']) {
    assert.equal(definition.output.schema.properties[gone], undefined, `3.9.3: the receipt no longer carries ${gone}`);
  }
  assert.equal(required.includes('mode'), false);
  assert.equal(properties.just_ask.type, 'boolean', '3.10.0: a question goes to a read-only stand-in');
  assert.equal(properties.spawn_if_busy, undefined, '3.10.0: the worker switch is gone');
  assert.equal(required.includes('to'), false, '2.2.0: to is optional — omitted means "my leader"');
  assert.deepEqual(required, ['message'], 'the message is the only required argument');
});

test('the mps_send output schema carries the interrupt surface and no permission surface', () => {
  const { ctx, regs } = toolRegistry();
  registerTools(ctx, busStub());
  const schema = toolNamed(regs, 'mps_send').output.schema;
  for (const key of ['mode', 'permission', 'permissionChange', 'wouldInterruptRunningTurn']) {
    assert.equal(schema.properties[key], undefined, `${key} must not be declared`);
  }
  for (const key of ['interrupted', 'merged', 'degraded', 'failed', 'lost']) {
    assert.ok(schema.properties[key], `${key} is part of the 2.6.0 interrupt contract`);
  }
  assert.equal(schema.required.includes('mode'), false);
  for (const key of ['targetRunning', 'crossWorkspace', 'preambleLines', 'sourceKind', 'target', 'code', 'resolved']) {
    assert.ok(schema.properties[key], `${key} is part of the dry-run contract`);
  }
});

test('no tool named chief_interrupt is registered', () => {
  const { ctx, regs } = toolRegistry();
  registerTools(ctx, busStub());
  assert.equal(regs.some((entry) => entry.name === 'chief_interrupt'), false, 'chief_interrupt is gone for good');
});

test('a send reaches the core with the body unchanged and reports the interrupt', async () => {
  const bus = busStub({ targetRunning: true, interrupted: true, merged: ['b-old'] });
  const { ctx, regs } = toolRegistry();
  registerTools(ctx, bus);
  const definition = toolNamed(regs, 'mps_send');
  const args = { to: 'dev-1', message: '停手，改这个文件' };
  const value = await definition.execute(args, execAs('chief'));
  assert.equal(bus.calls.at(-1).input.mode, undefined, 'the tool must not invent a mode');
  assert.equal(bus.calls.at(-1).input.message, '停手，改这个文件', 'the body is delivered as written');
  assert.equal(value.interrupted, true, '2.6.0: the receipt says the running turn was cut');
  assert.deepEqual(value.merged, ['b-old'], 'and names what it folded in');
  assert.equal(value.targetRunning, true, 'the receipt still says the target was busy');
  assert.equal(value.standIn, undefined, '3.10.0: a plain send never opens a stand-in');
  const text = definition.output.render(args, value).map((block) => block.text).join('\n');
  assert.equal(value.deliveredAtHead, true, '2.6.1: and it says the message leads the next turn');
  assert.match(text, /leads the target's next turn/u);
  assert.match(text, /b-old/u);
});

test('a degraded interrupt says so and still counts as delivered', async () => {
  const bus = {
    ...busStub({ targetRunning: true }),
    async send(input) {
      this.calls.push({ kind: 'send', input });
      return { delivered: true, sessionId: input.to, targetRunning: true, injected: 'followup', interrupted: false, degraded: 'cooldown' };
    },
  };
  const { ctx, regs } = toolRegistry();
  registerTools(ctx, bus);
  const definition = toolNamed(regs, 'mps_send');
  const value = await definition.execute({ to: 'dev-1', message: '排队' }, execAs('chief'));
  assert.equal(value.degraded, 'cooldown');
  const text = definition.output.render({}, value).map((block) => block.text).join('\n');
  assert.match(text, /interrupt not attempted \(cooldown\)/u);
});

test('a lost delivery is reported as lost, with the ids to resend', async () => {
  const bus = {
    ...busStub({ targetRunning: true }),
    async send(input) {
      this.calls.push({ kind: 'send', input });
      return { delivered: true, sessionId: input.to, targetRunning: true, injected: 'lost', interrupted: true, failed: 'lost', lost: ['b-1'] };
    },
  };
  const { ctx, regs } = toolRegistry();
  registerTools(ctx, bus);
  const definition = toolNamed(regs, 'mps_send');
  const value = await definition.execute({ to: 'dev-1', message: '急事' }, execAs('chief'));
  const text = definition.output.render({}, value).map((block) => block.text).join('\n');
  assert.match(text, /DELIVERY LOST \(lost\)/u);
  assert.match(text, /b-1/u);
});

test('kind never changes the delivery: an ack takes the same real-delivery path', async () => {
  const bus = busStub({ targetRunning: true, interrupted: true });
  const { ctx, regs } = toolRegistry();
  registerTools(ctx, bus);
  const definition = toolNamed(regs, 'mps_send');
  const value = await definition.execute({ to: 'dev-1', message: '收到', kind: 'ack' }, execAs('chief'));
  assert.equal(bus.calls.at(-1).input.mode, undefined, 'kind must not inject a mode');
  assert.equal(value.delivered, true);
  assert.equal(value.interrupted, true);
});

test('dry_run reports the dry stabilizers and never a permission change', async () => {
  const calls = [];
  const bus = {
    ...busStub({ targetRunning: true }),
    async previewSend(input) {
      calls.push(input);
      return {
        dryRun: true,
        target: { sessionId: 's-dev', title: 'dev', preset: 'dev' },
        targetRunning: true,
        crossWorkspace: false,
        sourceKind: 'agent-message',
        preambleLines: 2,
        note: 'would deliver',
      };
    },
  };
  const { ctx, regs } = toolRegistry();
  registerTools(ctx, bus);
  const value = await toolNamed(regs, 'mps_send').execute({ to: 's-dev', message: 'hi', dry_run: true }, execAs('chief'));
  assert.equal(value.delivered, false);
  assert.equal(value.dryRun, true);
  assert.equal(value.preambleLines, 2);
  assert.equal(value.targetRunning, true);
  assert.equal(value.permissionChange, undefined);
  assert.equal(value.wouldInterruptRunningTurn, undefined);
  assert.deepEqual(calls[0].permission, undefined);
});

test('just_ask is a boolean that reaches the core, and the receipt names the stand-in', async () => {
  const bus = busStub({ targetRunning: true });
  const { ctx, regs } = toolRegistry();
  registerTools(ctx, bus);
  const definition = toolNamed(regs, 'mps_send');
  bus.send = async (input) => {
    bus.calls.push({ kind: 'send', input });
    return { delivered: false, sessionId: input.to, targetRunning: true, crossWorkspace: false, waitedMs: 0, standIn: { sessionId: 's-standin', target: input.to } };
  };
  const value = await definition.execute({ to: 'dev-1', message: '这个问题你来答', just_ask: true }, execAs('chief'));
  const input = bus.calls.at(-1).input;
  assert.equal(input.justAsk, true, 'the tool maps just_ask onto the core field');
  assert.equal(Object.hasOwn(input, 'spawnIfBusy'), false, '3.10.0: no worker field is ever sent');
  assert.deepEqual(value.standIn, { sessionId: 's-standin', target: 'dev-1' }, 'the receipt names the stand-in');
  const text = definition.output.render({}, value).map((block) => block.text).join('\n');
  assert.match(text, /s-standin/u);
});

test('mps_send no longer carries as_proxy, and mps_report is gone for good', () => {
  const { ctx, regs } = toolRegistry();
  registerTools(ctx, busStub());
  assert.equal(regs.some((entry) => entry.name === 'mps_report'), false, '2.2.0 merged mps_report into mps_send');
  const parameters = toolNamed(regs, 'mps_send').parameters;
  assert.equal(parameters.properties.mode, undefined, 'a send is a delivery, not a delivery mode');
  assert.equal(parameters.required.includes('mode'), false);
  assert.equal(parameters.properties.as_proxy, undefined, '2.3.0 removed the temporary reporting proxy');
});

test('a stray mode argument is refused before the core is called', async () => {
  const bus = busStub({ targetRunning: true });
  const { ctx, regs } = toolRegistry();
  registerTools(ctx, bus);
  const definition = toolNamed(regs, 'mps_send');
  await assert.rejects(
    () => definition.execute({ to: 'dev-1', message: '排队', mode: 'queue' }, execAs('chief')),
    /mode/u,
  );
  assert.equal(bus.calls.length, 0);
});

/**
 * 3.7.0 regression: the Host validates `mps_send` output against its schema, so
 * a receipt missing a required key is not "a field that defaults" — it is
 * INVALID_TOOL_OUTPUT, which replaces the whole answer with a schema error and
 * hides the refusal the caller needed to read. 2.1.0 shipped that for `mps_new`
 * once; this pins every branch of `mps_send`: a refusal, a dry run, a normal
 * delivery, and the just_ask stand-in.
 */
test('every mps_send return branch carries the required output keys', async () => {
  // The keys `core.deliver()` always returns (core.js:3282-3340); the shared
  // stub is smaller than a real delivery, so each branch adds what it would see.
  const delivery = (input) => ({
    delivered: true,
    sessionId: input.to,
    title: null,
    cwd: null,
    messageId: 'm-1',
    threadId: 't-1',
    hop: 1,
    hopBudget: 16,
    hopRemaining: 15,
    kind: null,
    closing: false,
    injected: 'followup',
    duplicate: false,
    interrupted: false,
    deliveredAtHead: true,
    targetRunning: false,
    waitedMs: 0,
    crossWorkspace: false,
    created: false,
    spooled: false,
    note: 'delivered',
  });
  const cases = [
    {
      name: 'refused recipient',
      node: (bus) => {
        bus.resolveRecipient = async () => ({ ok: false, code: 'self_send_disabled', note: 'a Session cannot send to itself' });
      },
      args: { to: 'self', message: 'x' },
    },
    {
      name: 'dry run',
      node: (bus) => {
        bus.previewSend = async () => ({
          target: { sessionId: 's-dev', title: 'dev', preset: 'prunus' },
          targetRunning: false,
          crossWorkspace: false,
          sourceKind: 'agent-message',
          preambleLines: 1,
          note: 'would be delivered',
        });
      },
      args: { to: 's-dev', message: 'x', dry_run: true },
    },
    {
      name: 'normal delivery',
      node: (bus) => { bus.send = async (input) => delivery(input); },
      args: { to: 's-dev', message: 'x' },
    },
    {
      name: 'just_ask stand-in',
      node: (bus) => {
        bus.send = async (input) => ({
          ...delivery(input),
          delivered: false,
          targetRunning: true,
          standIn: { sessionId: 's-standin', target: input.to },
        });
      },
      args: { to: 's-dev', message: 'x', just_ask: true },
    },
  ];
  for (const one of cases) {
    const bus = busStub({ targetRunning: false });
    one.node(bus);
    const { ctx, regs } = toolRegistry();
    registerTools(ctx, bus);
    const definition = toolNamed(regs, 'mps_send');
    const value = await definition.execute(one.args, execAs('prunus'));
    for (const key of definition.output.schema.required) {
      assert.ok(Object.hasOwn(value, key), `${one.name}: the receipt must carry required "${key}"`);
    }
    assert.equal(typeof value.waitedMs, 'number', `${one.name}: waitedMs is always a number (3.7.0)`);
  }
});

/**
 * 3.9.3: the four parameters nobody used are gone from the schema, and the
 * plugin's own argument validator is what tells a caller so — `defineTool`
 * rejects anything the schema does not declare. The Host runs the same check
 * first; pinning the plugin side keeps the wording honest without pretending
 * to know the Host's sentence.
 */
test('3.9.3: the four retired parameters are refused by name', async () => {
  const retired = {
    force: true,
    payload: { a: 1 },
    attachments: [{ path: 'x.txt' }],
    write_scopes: ['src/'],
  };
  for (const [key, value] of Object.entries(retired)) {
    const { ctx, regs } = toolRegistry();
    const bus = busStub();
    registerTools(ctx, bus);
    const definition = toolNamed(regs, 'mps_send');
    await assert.rejects(
      () => definition.execute({ message: 'x', [key]: value }, execAs('prunus')),
      new RegExp(`"${key}" is not a declared property`, 'u'),
      `${key} must be refused with its own name in the message`,
    );
    assert.equal(bus.calls.length, 0, `${key}: a refused call must not reach the bus`);
  }
});

/**
 * Old ledgers still carry `--- payload ---` sections written before 3.9.3. The
 * sender lost the ability to add one; the reader must still understand them.
 */
test('3.9.3: a message written before the cut still renders its payload section', () => {
  const envelope = [
    '[session-core v1] from=s-a hop=1/16 msg=m-1 thread=t-1',
    '--- message ---',
    'here is the fact table',
    '--- payload ---',
    JSON.stringify({ rows: 3, ok: true }, null, 2),
    '',
  ].join('\n');
  const parsed = parseEnvelope(envelope);
  assert.deepEqual(parsed.payload, { rows: 3, ok: true }, 'the payload section still parses');
  assert.match(parsed.body, /here is the fact table/u);
});
