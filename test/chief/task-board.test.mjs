import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The task board's data side, 2.7.0. Two things must stay true, because the board
 * draws whatever this returns and a wrong answer looks like "no tasks":
 *
 * - a broken or missing `state.json` is an answer (`ok:false` + a reason), never
 *   an empty board and never a 500 — an empty board would hide a corrupted file;
 * - the route reads the file on every request, so a task closed by another
 *   Session shows up on the next draw instead of the next restart.
 */
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const { describeTasks, tasksStatePath } = await import(`file://${join(root, 'lib', 'chief', 'task-board.js')}`);
const { apply } = await import(`file://${join(root, 'graph-host.js')}`);

function withHome(tasks) {
  const home = mkdtempSync(join(tmpdir(), 'meru-tasks-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const file = tasksStatePath(home);
  const write = (value) => {
    mkdirSync(join(home, 'session-core'), { recursive: true });
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    return home;
  };
  const cleanup = () => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  };
  return { home, write, cleanup };
}

const task = (over) => ({
  taskId: 't-1',
  title: 'one',
  status: 'open',
  owner: 's-a',
  assignee: null,
  notes: [],
  createdAt: 1000,
  updatedAt: 2000,
  closedAt: null,
  ...over,
});

test('a healthy state.json becomes rows plus four counters', async () => {
  const box = withHome();
  box.write({ tasks: { tasks: [task(), task({ taskId: 't-2', status: 'in_progress', notes: [{}, {}] }), task({ taskId: 't-3', status: 'done', closedAt: 3000 })] } });
  try {
    const data = await describeTasks();
    assert.equal(data.ok, true);
    assert.equal(data.source, 'state.json');
    assert.deepEqual({ ...data.counts }, { open: 1, in_progress: 1, done: 1, dropped: 0, total: 3 });
    const second = data.tasks.find((row) => row.taskId === 't-2');
    assert.equal(second.notes, 2, 'notes is a count, not the note bodies');
    assert.equal(data.tasks.find((row) => row.taskId === 't-3').closedAt, 3000);
  } finally { box.cleanup() }
});

test('a missing file says it is missing instead of pretending the board is empty', async () => {
  const box = withHome();
  try {
    const data = await describeTasks();
    assert.equal(data.ok, false);
    assert.equal(data.reason, 'missing');
    assert.equal(data.mtimeMs, 0);
  } finally { box.cleanup() }
});

test('a broken file is reported, not swallowed', async () => {
  const box = withHome();
  box.write('{"tasks":{"tasks":[');
  try {
    const data = await describeTasks();
    assert.equal(data.ok, false);
    assert.equal(data.reason, 'parse');
    assert.ok(data.error, 'the reason must carry what the parser said');
  } finally { box.cleanup() }
});

test('valid JSON without a tasks.tasks array is not an empty board either', async () => {
  const box = withHome();
  box.write({ tasks: { tasks: {} } });
  try {
    const data = await describeTasks();
    assert.equal(data.ok, false);
    assert.equal(data.reason, 'parse');
    assert.match(data.error, /no tasks\.tasks array/);
  } finally { box.cleanup() }
});

test('the counters leave room for statuses the board does not draw', async () => {
  const box = withHome();
  box.write({ tasks: { tasks: [task(), task({ taskId: 't-2', status: 'ready' })] } });
  try {
    const data = await describeTasks();
    assert.equal(data.ok, true);
    assert.equal(data.counts.total, 2, 'total counts every row');
    assert.equal(data.counts.open, 1, 'the four known counters stay separate from total');
  } finally { box.cleanup() }
});

test('the route answers 200 for a broken file and never caches', async () => {
  const box = withHome();
  box.write('not json');
  try {
    const routes = [];
    apply({
      effect(fn) { fn(); return { dispose() {} } },
      webServer: { register(route) { routes.push(route); return { dispose() {} } } },
      sessionController: {},
      workspaceRegistry: {},
    });
    const route = routes.find((entry) => entry.path === '/meru-tasks/tasks');
    assert.ok(route, 'the task board route must be registered next to the graph routes');

    let status = 0;
    let headers = {};
    let body = '';
    const res = {
      writeHead(code, map) { status = code; headers = map },
      end(text) { body = text ?? '' },
    };
    await route.handler({ url: '/meru-tasks/tasks' }, res);
    assert.equal(status, 200, 'a broken state file is a state the board draws, not an HTTP error');
    assert.equal(headers['cache-control'], 'no-store');
    const parsed = JSON.parse(body);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.reason, 'parse');

    box.write({ tasks: { tasks: [task()] } });
    body = '';
    await route.handler({ url: '/meru-tasks/tasks' }, res);
    assert.equal(JSON.parse(body).ok, true, 'a second request must see the file as it is now');
    assert.equal(JSON.parse(body).counts.total, 1);
  } finally {
    box.cleanup();
  }
});
