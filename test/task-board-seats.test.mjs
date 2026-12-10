import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

/**
 * The task board (2.7.0) is a second `sidebar.panellist` seat next to the graph.
 * Two seats that share a `key`, or reuse each other's `id`, do not fail loudly:
 * the second registration overwrites the first and one of the two panels simply
 * disappears from the app. So this test drives the real activation and reads the
 * seats it registers, instead of trusting the source to say `key: 'tasks'`.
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

function activate() {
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
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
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

  const registered = [];
  const slots = {
    /* The Host calls the builder once the slot exists; the seat is registered from
       inside it, so a stub that never runs the builder sees no seats at all. */
    inject(name, build) {
      const dispose = typeof build === 'function' ? build() : undefined;
      return () => { if (typeof dispose === 'function') dispose(); };
    },
    register(descriptor) {
      registered.push({ ...descriptor });
      return () => {};
    },
  };
  const ctx = {
    get(name) {
      if (name === 'slots') return slots;
      if (name === 'uiWorkspace') return { openSession() {} };
      if (name === 'remote') return {};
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
  module.apply(ctx);
  return registered;
}

test('the task board claims its own page key, so the graph page survives', () => {
  const seats = activate();
  const pages = seats.filter((seat) => seat.name === 'main');
  const keys = pages.map((seat) => seat.key);
  assert.deepEqual([...keys].sort(), ['graph', 'tasks'], 'both pages must be registered, under different keys');
  assert.equal(new Set(keys).size, keys.length, 'a repeated page key silently replaces the first page');
});

test('the task board is the second panellist seat, with an id of its own', () => {
  const seats = activate();
  const panels = seats.filter((seat) => seat.name === 'sidebar.panellist');
  const ids = panels.map((seat) => seat.id);
  assert.deepEqual([...ids].sort(), ['graph', 'tasks'], 'both sidebar buttons must be registered');
  assert.equal(new Set(ids).size, ids.length, 'a repeated seat id silently drops one button');
  const tasks = panels.find((seat) => seat.id === 'tasks');
  const graph = panels.find((seat) => seat.id === 'graph');
  assert.ok(tasks.order > graph.order, 'the task board must sit after the graph');
  assert.equal(typeof tasks.label, 'function', 'a seat needs a label function to draw its tooltip');
});
