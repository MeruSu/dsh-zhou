import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

/**
 * 窄条扩展口（dsh-meru 的 window.__dshMeruRail）挂了两个入口：关系图（head）与
 * 任务和消息表（tail）。点了要走宿主 layout.selectPanel 切到对应主面板；
 * dsh-meru 客户端可能比本插件晚加载，所以 rail API 还没出现时要等，不能直接丢掉。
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
  append(child) { this.children.push(child); return child },
  addEventListener() {},
  removeEventListener() {},
  querySelectorAll: () => [],
  setAttribute() {},
  getAttribute: () => null,
});

function activate({ withRail = true } = {}) {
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
  const intervals = [];
  const window = {
    document,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    localStorage: { getItem: () => null, setItem() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length },
    clearInterval: () => {},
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
  const module = captured.factory((spec) => (spec === 'react' ? react : {}));

  const slots = {
    inject(name, build) {
      const dispose = typeof build === 'function' ? build() : undefined;
      return () => { if (typeof dispose === 'function') dispose(); };
    },
    register() { return () => {}; },
  };
  const selected = [];
  const ctx = {
    get(name) {
      if (name === 'slots') return slots;
      if (name === 'uiWorkspace') return { openSession() {} };
      if (name === 'remote') return {};
      if (name === 'layout') return { selectPanel: (id) => { selected.push(id) } };
      return undefined;
    },
    effect(fn) {
      const result = fn();
      if (result !== undefined && typeof result !== 'function') throw new TypeError('Invalid effect');
      return { dispose() {} };
    },
    on() { return () => {} },
    emit() {},
  };

  const rail = []
  if (withRail) {
    window.__dshMeruRail = {
      register(input) {
        rail.push(input);
        return () => { input.__disposed = true };
      },
    };
  }
  module.apply(ctx);
  return { module, ctx, window, rail, selected, intervals };
}

test('rail buttons: 关系图在 head，任务和消息表在 tail，各占自己的 id', () => {
  const { rail } = activate();
  assert.equal(rail.length, 2);
  const graph = rail.find((item) => item.id === 'dsh-zhou-graph');
  const tasks = rail.find((item) => item.id === 'dsh-zhou-tasks');
  assert.ok(graph, '关系图按钮应注册');
  assert.ok(tasks, '任务和消息表按钮应注册');
  assert.equal(graph.zone, 'head');
  assert.equal(graph.label, '关系图');
  assert.equal(tasks.zone, 'tail');
  assert.equal(tasks.label, '任务和消息表');
});

test('rail buttons: 点击用 layout.selectPanel 切到对应主面板', () => {
  const { rail, selected } = activate();
  const graph = rail.find((item) => item.id === 'dsh-zhou-graph');
  const tasks = rail.find((item) => item.id === 'dsh-zhou-tasks');
  graph.onClick();
  tasks.onClick();
  assert.deepEqual(selected, ['graph', 'tasks']);
});

test('rail buttons: dsh-meru 晚加载时轮询等它出现，出现后注册并停表', () => {
  const { window, rail, intervals } = activate({ withRail: false });
  assert.equal(rail.length, 0);
  assert.ok(intervals.length >= 1, 'rail API 未出现时应装一个轮询');
  const timer = intervals.find((item) => item.ms === 500);
  assert.ok(timer, '轮询间隔应为 500ms');
  window.__dshMeruRail = {
    register(input) {
      rail.push(input);
      return () => {};
    },
  };
  timer.fn();
  assert.equal(rail.length, 2);
  assert.deepEqual([...rail.map((item) => item.zone)].sort(), ['head', 'tail']);
});
