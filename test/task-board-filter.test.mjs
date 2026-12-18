import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

/**
 * 3.14.0: the board has two tabs (进行中 / 已完成) and ONE filter bar where the
 * status chips and the five time windows share a row. The filtering itself is a
 * pure function in the client bundle, so it is driven here instead of trusting
 * the JSX to call the right predicate.
 *
 * Time windows are not interchangeable: 「今天」 is the local midnight,
 * 「近一天」 is a rolling 24 hours. A card with no usable timestamp is kept —
 * hiding a task because a field is missing is worse than showing one too many.
 */
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const source = readFileSync(join(root, 'client.js'), 'utf8');

const element = () => ({
  id: '',
  className: '',
  textContent: '',
  style: {},
  dataset: {},
  classList: { add() {}, remove() {} },
  children: [],
  firstElementChild: null,
  appendChild(child) { this.children.push(child); return child },
  append(parent) { this.children.push(parent); return parent },
  addEventListener() {},
  removeEventListener() {},
  querySelectorAll: () => [],
  setAttribute() {},
  getAttribute: () => null,
});

function load() {
  const document = {
    head: element(),
    documentElement: element(),
    body: element(),
    getElementById: () => null,
    createElement: () => element(),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  const window = {
    document,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    localStorage: { getItem: () => null, setItem() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
  };
  let captured;
  window.__ModuleLoader__ = { load: (entry) => { captured = entry } };

  const sandbox = {
    window,
    document,
    localStorage: window.localStorage,
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame() {},
    setTimeout,
    clearTimeout,
    console: { log() {}, warn() {}, error() {}, info() {} },
    URL,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'client.js' });

  const react = {
    createElement: () => null,
    Fragment: 'Fragment',
    useEffect() {},
    useState: (value) => [value, () => {}],
    useMemo: (fn) => fn(),
    useRef: (value) => ({ current: value }),
    useCallback: (fn) => fn,
    useSyncExternalStore: () => undefined,
  };
  return captured.factory((spec) => (spec === 'react' ? react : {}));
}

const board = load();
const filter = board.taskBoardFilter;
const windows = board.TASK_BOARD_WINDOWS;

assert.equal(typeof filter, 'function', 'the bundle must export taskBoardFilter');

const NOW = new Date(2026, 11, 4, 10, 0, 0).getTime() // local 2026-12-04 10:00
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

const task = (id, status, updatedAt, extra = {}) => ({ taskId: id, status, updatedAt, ...extra });

const ledger = [
  task('open-now', 'open', NOW - HOUR),
  task('progress-now', 'in_progress', NOW - 2 * HOUR),
  task('ready-now', 'ready', NOW - 3 * HOUR),
  task('done-now', 'done', NOW - 4 * HOUR, { closedAt: NOW - 4 * HOUR }),
  task('dropped-now', 'dropped', NOW - 5 * HOUR, { closedAt: NOW - 5 * HOUR }),
  task('open-yesterday', 'open', NOW - 30 * HOUR),
  task('done-three-days', 'done', NOW - 3 * DAY, { closedAt: NOW - 3 * DAY }),
  task('done-long-ago', 'done', NOW - 30 * DAY, { closedAt: NOW - 30 * DAY }),
  task('open-no-time', 'open', null),
];

/* The bundle runs in its own vm realm, so its arrays are not host arrays: copy\n   them across before comparing, or deepEqual fails on the prototype. */
const ids = (rows) => Array.from(rows, (row) => row.taskId).sort();

test('3.14.0: the 进行中 tab hides closed cards and the 已完成 tab shows only them', () => {
  assert.deepEqual(ids(filter(ledger, { tab: 'active', window: 'all' })), [
    'open-no-time', 'open-now', 'open-yesterday', 'progress-now', 'ready-now',
  ]);
  assert.deepEqual(ids(filter(ledger, { tab: 'closed', window: 'all' })), [
    'done-long-ago', 'done-now', 'done-three-days', 'dropped-now',
  ]);
});

test('3.14.0: a status chip narrows the tab without leaking the other half', () => {
  assert.deepEqual(ids(filter(ledger, { tab: 'active', status: 'open', window: 'all' })), [
    'open-no-time', 'open-now', 'open-yesterday',
  ]);
  assert.deepEqual(ids(filter(ledger, { tab: 'closed', status: 'dropped', window: 'all' })), ['dropped-now']);
  assert.deepEqual(ids(filter(ledger, { tab: 'active', status: 'done', window: 'all' })), []);
});

test('3.14.0: the five time windows are four different cuts plus 全部', () => {
  assert.deepEqual(Array.from(windows, (entry) => entry.key), ['today', 'day', 'three', 'week', 'all']);
  assert.deepEqual(ids(filter(ledger, { tab: 'active', window: 'today', now: NOW })), [
    'open-no-time', 'open-now', 'progress-now', 'ready-now',
  ]);
  // 30 小时前的那张卡已经出了 24 小时——这正是「近一天」与「今天」的差别之一。
  assert.deepEqual(ids(filter(ledger, { tab: 'active', window: 'day', now: NOW })), [
    'open-no-time', 'open-now', 'progress-now', 'ready-now',
  ]);
  assert.deepEqual(ids(filter(ledger, { tab: 'closed', window: 'three', now: NOW })), [
    'done-now', 'done-three-days', 'dropped-now',
  ]);
  assert.deepEqual(ids(filter(ledger, { tab: 'closed', window: 'week', now: NOW })), [
    'done-now', 'done-three-days', 'dropped-now',
  ]);
  assert.equal(filter(ledger, { tab: 'closed', window: 'all', now: NOW }).length, 4);
});

test('3.14.0: 「今天」 starts at local midnight, not at now minus 24 hours', () => {
  const midnight = new Date(NOW)
  midnight.setHours(0, 0, 0, 0)
  const justAfterMidnight = midnight.getTime() + 60 * 1000
  const justBeforeMidnight = midnight.getTime() - 60 * 1000
  const rows = [task('after', 'open', justAfterMidnight), task('before', 'open', justBeforeMidnight)]
  assert.deepEqual(ids(filter(rows, { tab: 'active', window: 'today', now: NOW })), ['after'])
  assert.deepEqual(ids(filter(rows, { tab: 'active', window: 'day', now: NOW })), ['after', 'before'])
});

test('3.14.0: status and time combine inside one filter bar', () => {
  assert.deepEqual(ids(filter(ledger, { tab: 'active', status: 'open', window: 'day', now: NOW })), [
    'open-no-time', 'open-now',
  ]);
  assert.deepEqual(ids(filter(ledger, { tab: 'closed', status: 'done', window: 'today', now: NOW })), ['done-now']);
});

test('3.14.0: a card with no usable timestamp is kept, never hidden', () => {
  const rows = [task('no-time', 'open', 0), task('text-time', 'open', 'nope')]
  assert.deepEqual(ids(filter(rows, { tab: 'active', window: 'today', now: NOW })), ['no-time', 'text-time'])
});

test('3.14.0: a closed card is judged by its closing time when it has one', () => {
  const rows = [
    task('finished-yesterday', 'done', NOW - 2 * HOUR, { closedAt: NOW - 30 * HOUR }),
    task('finished-now', 'done', NOW - 30 * HOUR, { closedAt: NOW - 2 * HOUR }),
  ]
  assert.deepEqual(ids(filter(rows, { tab: 'closed', window: 'today', now: NOW })), ['finished-now'])
});

test('3.39.8: taskBoardOrder puts active before closed, newest first inside each half', () => {
  const order = board.taskBoardOrder;
  assert.equal(typeof order, 'function', 'the bundle must export taskBoardOrder');
  const rows = order([
    task('closed-new', 'done', NOW - HOUR),
    task('active-old', 'open', NOW - 10 * HOUR),
    task('closed-old', 'dropped', NOW - 20 * HOUR),
    task('active-new', 'in_progress', NOW - 2 * HOUR),
    task('active-mid', 'ready', NOW - 5 * HOUR),
  ]);
  assert.deepEqual(Array.from(rows, (row) => row.taskId), [
    'active-new', 'active-mid', 'active-old', 'closed-new', 'closed-old',
  ]);
});

test('3.39.8: the task page is one list — the status/time filter bar is gone', () => {
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'client.js'), 'utf8');
  assert.ok(source.includes('mt-bar mt-filters') === false, '任务页不应再有筛选条');
  assert.ok(source.includes('taskBoardOrder(all)'), '任务页应按 taskBoardOrder 排序');
});
