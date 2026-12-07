import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { registerTools } from '../lib/chief/tools.js';

/** Build a stub bus: only registration-time fields are needed to wire tools. */
function makeBus({ sessions = [], storeMap = {}, replyWork = false, tasks = [], heartbeat = null } = {}) {
  const promptCalls = [];
  const scheduleCalls = [];
  const sessionsApi = {
    async list(_request, _signal) {
      return { items: sessions };
    },
    async prompt(request, _signal) {
      promptCalls.push(request);
      return { ok: true };
    },
    async resolveAgent() {
      return { error: 'not-implemented' };
    },
  };
  const store = {
    get(id) {
      return storeMap[id];
    },
    list() {
      return Object.values(storeMap);
    },
  };
  const bus = {
    config: { deliveryTimeoutMs: 1000 },
    sessionsApi,
    sessionStore: store,
    hasReplyWork() { return replyWork; },
    async list() { return {}; },
    async send(input) {
      promptCalls.push(input);
      return { delivered: true, sessionId: input.to, targetRunning: true, injected: 'followup' };
    },
    async admitQuestion(input) {
      promptCalls.push({ sessionId: input.sessionId, mode: input.mode, content: [{ type: 'text', text: input.text }] });
      return { admitted: { injected: 'followup' }, sessionId: input.sessionId };
    },
    async resolveRecipient(reference) {
      return reference === undefined || reference === 'leader'
        ? { ok: false, code: 'leaderless_no_leader', note: 'no leader' }
        : { ok: true, sessionId: reference, source: 'explicit' };
    },
    async sendLeader(input) {
      promptCalls.push({ sessionId: input.to, mode: input.mode, content: [{ type: 'text', text: input.message }] });
      return {
        admitted: { admitted: { injected: 'followup' } },
        sessionId: input.to,
        level: 2,
        leader: 's-root',
        note: 'stub',
      };
    },
    async read() { return {}; },
    async spawn() { return {}; },
    async find() { return {}; },
    async task(input) {
      if (input.action === 'list') return { tasks, total: tasks.length, note: 'listed' };
      return { task: input.action === 'get' ? tasks[0] : { ...tasks[0], status: input.status ?? 'open' }, note: 'ok' };
    },
    async heartbeat(input) {
      return { active: true, minutes: input.minutes ?? 15, note: 'heartbeat call recorded' };
    },
  };
  return { bus, promptCalls, scheduleCalls, heartbeat };
}

/** A ctx whose tools.register collects each (name, when) pair. */
function makeCtx() {
  const regs = [];
  const ctx = {
    tools: {
      register(definition, options) {
        regs.push({ name: definition.name, when: options?.when, definition });
        return () => {};
      },
    },
    // No optional service is available in the stub Host: every `ctx.get` misses,
    // which is exactly the "service not installed" path mps_rename must survive.
    get() { return undefined; },
    logger: { info() {} },
  };
  return { ctx, regs };
}

/** The activation object the Host hands to a `when` callback. */
function activation(preset) {
  return { agent: { id: 'caller', session: { header: { agentPreset: preset } } } };
}

/** The exec object a tool call receives. */
function execAs(preset) {
  return { agent: { session: { header: { agentPreset: preset } } }, signal: undefined };
}

function visibleNames(regs, preset) {
  return regs
    .filter((entry) => (typeof entry.when === 'function' ? entry.when(activation(preset)) : true))
    .map((entry) => entry.name)
    .sort();
}

function toolNamed(regs, name) {
  const found = regs.find((entry) => entry.name === name);
  assert.ok(found, `${name} should be registered`);
  return found.definition;
}

/**
 * The 20 `mps_*` tools, alphabetically (2.2.0 merged `mps_report` into `mps_send`;
 * the memo tool joined in 2.9.0; 3.1.0 added `mps_keep`; 3.9.1 added `mps_wait`; 3.21.0 added `mps_speak`).
 *
 * ADDING A TOOL MEANS CHANGING THE COUNTS BELOW. The numbers are the point of
 * these tests: 17 declared tools, 16 for a coordination preset (branch-only
 * `mps_expand` excluded), 8 for every other preset. A surface that silently
 * grows is exactly the failure this file exists to catch, so the assertions must
 * state why each number is what it is.
 *
 * 1.2.7 removed `mps_heartbeat` (the Host's own `schedule_create` replaced it)
 * and made `mps_expand` branch-only: it reads an `[evt a–b]` pointer, and only a
 * branch carries one. The stub Host in this file has no `isBranchSession`, so
 * the coordination presets see 17 and every other preset sees 9 (1.7.0 moved
 * `mps_handover` into the always-on set; 2.9.0 added `mps_memo`, which every
 * Session needs because every Session owns its own memo file; 3.1.0 added
 * `mps_keep`, because any Session may need to say "do not clean me up").
 */
const MPS_TOOLS = [
  'mps_expand',
  'mps_find',
  'mps_info',
  'mps_keep',
  'mps_list',
  'mps_mail',
  'mps_memo',
  'mps_new',
  'mps_handover',
  'mps_now',
  'mps_read',
  'mps_remove',
  'mps_rename',
  'mps_send',
  'mps_set_info',
  'mps_set_preset',
  'mps_speak',
  'mps_task',
  'mps_temp',
  'mps_wait',
  'mps_whoami',
];

/** Everything except the branch-only `mps_expand`: a coordinator sees these 16. */
const COORDINATION_TOOLS = MPS_TOOLS.filter((name) => name !== 'mps_expand');

/** What every preset sees, 六官 included. 1.7.0: handover; 2.9.0: memo; 3.1.0: keep. */
const EVERYONE_TOOLS = ['mps_handover', 'mps_info', 'mps_keep', 'mps_list', 'mps_mail', 'mps_memo', 'mps_now', 'mps_send', 'mps_speak', 'mps_temp', 'mps_wait', 'mps_whoami'];

/** The coordination pair: 六官 only since 3.0.0. */
const REPLY_TOOLS = ['mps_task'];

const sort = (names) => [...names].sort();

test('the mps_* surface is exactly the 21 declared tools, and no chief_* survives', () => {
  const { bus } = makeBus();
  const { ctx, regs } = makeCtx();
  registerTools(ctx, bus);
  const registered = regs.map((entry) => entry.name);
  const unique = new Set(registered);
  assert.equal(unique.size, registered.length, `every tool name is registered once: ${sort([...unique]).join(', ')}`);
  assert.equal(unique.size, 21, `exactly 21 tools expected, got ${unique.size}: ${sort([...unique]).join(', ')}`);
  for (const name of MPS_TOOLS) assert.ok(unique.has(name), `${name} must be registered`);
  assert.deepEqual(registered.filter((name) => name.startsWith('chief_')), [], 'no chief_* tool may be registered');
});

test('a 六官 head preset sees every coordination tool — 20 in total, expand excluded', () => {
  const { bus } = makeBus();
  const { ctx, regs } = makeCtx();
  registerTools(ctx, bus);
  const visible = visibleNames(regs, 'wisteria');
  assert.equal(visible.length, 20, `a coordinator must see exactly 20 tools, got ${visible.length}`);
  assert.deepEqual(visible, sort(COORDINATION_TOOLS));
});

test('every 六官 seat coordinates too, and may rename; expand stays branch-only', () => {
  const { bus } = makeBus();
  const { ctx, regs } = makeCtx();
  registerTools(ctx, bus);
  assert.deepEqual(visibleNames(regs, 'prunus'), sort(COORDINATION_TOOLS));
});

test('mps_expand shows up only for a Session that is a branch', () => {
  const branchId = 'session-branch-1';
  const { bus } = makeBus();
  bus.isBranchSession = (id) => id === branchId;
  const { ctx, regs } = makeCtx();
  registerTools(ctx, bus);
  const entry = regs.find((row) => row.name === 'mps_expand');
  assert.ok(entry, 'mps_expand should be registered');
  assert.equal(entry.when({ agent: { id: branchId } }), true);
  assert.equal(entry.when(activation('chief')), false, 'a plain chief Session is not a branch');
  assert.equal(entry.when({ agent: { id: 'x', session: { header: { agentPreset: 'chief' } } } }), false);
  assert.equal(entry.when({}), false, 'no identity means no tool');
});

test('every other preset sees only the always-on eight, busy or idle', () => {
  // 2.2.0: `mps_send` is open to every preset again (it is how anyone answers or
  // reports), while `mps_task` stays a coordination tool.
  for (const replyWork of [false, true]) {
    const { bus } = makeBus({ replyWork });
    const { ctx, regs } = makeCtx();
    registerTools(ctx, bus);
    assert.deepEqual(visibleNames(regs, 'dev'), sort(EVERYONE_TOOLS), `dev, replyWork=${replyWork}`);
    assert.deepEqual(visibleNames(regs, 'temp'), sort(EVERYONE_TOOLS), `temp, replyWork=${replyWork}`);
    assert.deepEqual(
      visibleNames(regs, 'dev').filter((name) => REPLY_TOOLS.includes(name)),
      [],
      'a worker must never see mps_task',
    );
  }
});

test("lib/chief has no name: 'bus_ residue and exactly twenty-one name: 'mps_ tools", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(path.join(here, '..', 'lib', 'chief', 'tools.js'), 'utf8');
  const busCount = (source.match(/name: 'bus_/g) || []).length;
  const mpsCount = (source.match(/name: 'mps_/g) || []).length;
  const chiefCount = (source.match(/name: 'chief_/g) || []).length;
  assert.equal(busCount, 0, "no `name: 'bus_` tool residue expected");
  assert.equal(chiefCount, 0, "no `name: 'chief_` tool may remain");
  assert.equal(mpsCount, 21, 'exactly twenty-one `name: \'mps_` tools expected');
});

test("no model-facing text still names a `bus_` tool", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dir = path.join(here, '..', 'lib', 'chief');
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.js') || file === 'prompt.js') continue;
    const source = fs.readFileSync(path.join(dir, file), 'utf8');
    const hits = source.match(/\bbus_(send|task|read|find|list|spawn|attention|roles|threads|lease)\b/g) || [];
    assert.deepEqual(hits, [], `${file} must not name an upstream bus_ tool`);
  }
});

test('mps_task maps the ledger view onto the declared tool shape', async () => {
  const { bus } = makeBus({
    tasks: [{
      taskId: 't-1',
      title: '把热表的座位改成九个',
      status: 'in_progress',
      owner: 'chief-1',
      assignee: 'dev-1',
      acceptance: ['九个座位都出现'],
      constraints: ['不要动其它插件'],
      evidence: ['npm test'],
      notes: [{ at: '2026-11-26T00:00:00.000Z', by: 'dev-1', text: '开工' }],
      openAttentions: 0,
      createdAt: '2026-11-26T00:00:00.000Z',
      updatedAt: '2026-11-26T00:00:00.000Z',
    }],
  });
  const { ctx, regs } = makeCtx();
  registerTools(ctx, bus);
  const value = await toolNamed(regs, 'mps_task').execute({ action: 'get', task_id: 't-1' }, execAs('chief'));
  assert.equal(value.task.taskId, 't-1');
  assert.deepEqual(value.task.evidence, ['npm test']);
  assert.equal(value.task.noteTexts[0].text, '开工');
  assert.equal(value.note, 'ok');
});

test('mps_send delivers into the inbox without claiming an interrupt', async () => {
  const { bus } = makeBus();
  const { ctx, regs } = makeCtx();
  registerTools(ctx, bus);
  const value = await toolNamed(regs, 'mps_send').execute(
    { to: 'dev-1', message: '停手，改这个文件' },
    execAs('chief'),
  );
  assert.equal(value.interrupted, undefined, '2.0.1: delivery never reports an interrupt');
  assert.equal(value.mode, undefined, '2.0.1: there is no mode');
  assert.equal(value.sessionId, 'dev-1');
  assert.equal(value.standIn, undefined, 'a plain send never opens a stand-in');
  const text = toolNamed(regs, 'mps_send').output.render({}, value)[0].text;
  assert.equal(text.includes('已打断'), false, 'no interrupt wording survives');
});

// 这些断言钉住的是退役参数不得回归：`spawn_if_busy` 与两个从未存在过的别名
// 都必须继续是 undefined，否则就说明有人把 worker 开关偷偷加了回来。
test('3.10.0: mps_send carries just_ask, and the worker switch is gone', () => {
  const { bus } = makeBus();
  const { ctx, regs } = makeCtx();
  registerTools(ctx, bus);
  const parameters = toolNamed(regs, 'mps_send').parameters;
  assert.equal(parameters.properties.spawn_if_busy, undefined, '3.10.0 removed the worker hand-off');
  assert.equal(parameters.properties.ifBusy, undefined, 'ifBusy never existed');
  assert.equal(parameters.properties.when_busy, undefined, 'when_busy never existed');
  assert.ok(parameters.properties.just_ask, 'just_ask must exist');
  assert.equal(parameters.properties.just_ask.type, 'boolean');
  assert.equal(parameters.properties.mode, undefined, '2.0.1: mps_send has no delivery mode');
  assert.equal(parameters.properties.permission, undefined, '2.0.1: the plugin cannot raise anyone');
  assert.equal(parameters.properties.reason, undefined, '2.0.1: there is no running turn to stop');
  assert.equal(parameters.required.includes('mode'), false);
});

test('mps_rename is coordinator-only (the six 六官), never a worker', async () => {
  const { bus } = makeBus();
  const { ctx, regs } = makeCtx();
  registerTools(ctx, bus);
  const entry = regs.find((row) => row.name === 'mps_rename');
  assert.ok(entry, 'mps_rename should be registered');
  assert.equal(entry.when(activation('wisteria')), true);
  assert.equal(entry.when(activation('prunus')), true);
  assert.equal(entry.when(activation('temp')), false);

  const notLive = await entry.definition.execute({ sessionId: 'gone-1', newTitle: 'x' }, execAs('wisteria'));
  assert.equal(notLive.ok, false);
  assert.equal(notLive.code, 'E_SESSION_RENAME_NOT_LIVE');
});

test('2026-12-01: the six 六官 presets carry the coordination surface, workers do not', () => {
  const { bus } = makeBus();
  const { ctx, regs } = makeCtx();
  registerTools(ctx, bus);
  const coordination = [
    'mps_new', 'mps_read', 'mps_find',
    'mps_task', 'mps_rename', 'mps_set_preset', 'mps_remove',
  ];
  // 六个工作区负责人：加进来是为了「一个不能派活的头儿只是个头衔」。
  for (const preset of ['wisteria', 'mutabilis', 'orchid', 'hydrangea', 'begonia', 'prunus']) {
    for (const name of coordination) {
      const entry = regs.find((row) => row.name === name);
      assert.ok(entry, `${name} 应该注册过`);
      assert.equal(entry.when(activation(preset)), true, `${preset} 应当拿到 ${name}`);
    }
  }
  // 3.0.0：执行面的旧预设已经删块，改用仍存在的非协调预设 `temp` 当 worker 样本
  // —— 换成 `temp` 而不是删断言，否则这道守卫就没人看着了。
  for (const name of coordination) {
    const entry = regs.find((row) => row.name === name);
    assert.equal(entry.when(activation('temp')), false, `temp 不该拿到 ${name}`);
    assert.equal(entry.when(activation('standard')), false, `standard 不该拿到 ${name}`);
  }
  // 认不出的预设必须当 worker 处理，绝不能被当成协调者。
  for (const name of coordination) {
    const entry = regs.find((row) => row.name === name);
    assert.equal(entry.when(activation(undefined)), false, `未知预设不该拿到 ${name}`);
  }
  // `mps_set_info` 当时仍归 chief / maid；2026-12-02 另开了一个测试。
  const setInfo = regs.find((row) => row.name === 'mps_set_info');
  assert.equal(typeof setInfo.when, 'function', 'mps_set_info 有自己的门');
});

test('2026-12-02: the six 六官 heads may also re-point reporting lines (mps_set_info)', () => {
  const { bus } = makeBus();
  const { ctx, regs } = makeCtx();
  registerTools(ctx, bus);
  const entry = regs.find((row) => row.name === 'mps_set_info');
  assert.ok(entry, 'mps_set_info 应该注册过');
  // 工作区负责人要能给自己名下的会话指定 leader。
  for (const preset of ['wisteria', 'mutabilis', 'orchid', 'hydrangea', 'begonia', 'prunus']) {
    assert.equal(entry.when(activation(preset)), true, `${preset} 应当能改 leader`);
  }
  // 3.0.0：chief / maid 的预设块已删，它们不再有特权（这道门不能为了历史名字留口子）。
  assert.equal(entry.when(activation('chief')), false, 'chief 已删除，不该再有特权');
  assert.equal(entry.when(activation('maid')), false, 'maid 已删除，不该再有特权');
  // 执行面绝不能自己认领关系。
  for (const preset of ['temp', 'standard', undefined]) {
    assert.equal(entry.when(activation(preset)), false, `${preset} 不该能改 leader`);
  }
  // 这道门只放 leader，不能顺手把改名 / 改预设也带出去。
  for (const name of ['mps_rename', 'mps_set_preset', 'mps_remove']) {
    const other = regs.find((row) => row.name === name);
    assert.equal(other.when(activation('temp')), false, `temp 不该拿到 ${name}`);
  }
});

test('mps_rename reports a missing title service instead of throwing', async () => {
  const live = { id: 'live-1' };
  const { bus } = makeBus({ storeMap: { 'live-1': live } });
  const { ctx, regs } = makeCtx();
  registerTools(ctx, bus);
  const entry = regs.find((row) => row.name === 'mps_rename');
  const value = await entry.definition.execute({ sessionId: 'live-1', newTitle: '新标题' }, execAs('chief'));
  assert.equal(value.ok, false);
  assert.equal(value.code, 'E_SESSION_RENAME_UNAVAILABLE');
});

test('mps_rename rewrites the title through the service and reads it back', async () => {
  const seen = { title: '旧标题' };
  const live = { id: 'live-2' };
  const { bus } = makeBus({ storeMap: { 'live-2': live } });
  const { ctx, regs } = makeCtx();
  const titles = {
    get: () => ({ title: seen.title }),
    rename: async (_session, next) => { seen.title = next; return { title: next, eventSeq: 0, source: { kind: 'user' } }; },
  };
  ctx.get = (name) => (name === 'sessionTitle' ? titles : undefined);
  registerTools(ctx, bus);
  const entry = regs.find((row) => row.name === 'mps_rename');

  const blank = await entry.definition.execute({ sessionId: 'live-2', newTitle: '   ' }, execAs('chief'));
  assert.equal(blank.code, 'E_SESSION_RENAME_ARGS');

  const value = await entry.definition.execute({ sessionId: 'live-2', newTitle: '新标题' }, execAs('chief'));
  assert.equal(value.ok, true);
  assert.equal(value.previousTitle, '旧标题');
  assert.equal(value.title, '新标题');
  assert.equal(value.source, 'user');
  assert.equal(seen.title, '新标题');
});
