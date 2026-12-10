import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

/**
 * Activating the browser half is a contract with the Host, and it has been broken
 * once without any test noticing: an activation whose `apply()` returned a value
 * was rejected with `TypeError: Invalid effect`, the whole entry stayed dark, and
 * the usage heatmap plus the sidebar token count vanished from the window while
 * every other plugin kept working (measured 2026-12-01, dsh-zhou 1.7.1).
 *
 * So this test runs the real factory in a sandbox and calls the real `apply()`
 * with a context that refuses any non-void, non-disposable return — the same rule
 * cordis enforces. A stray `return something` anywhere in the activation body is
 * then a red test instead of a missing panel.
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

const slotRegistry = { inject() {}, register: () => ({ dispose() {} }) };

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
  assert.ok(captured, 'client.js must register itself with __ModuleLoader__');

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
  const require = (spec) => {
    if (spec === 'react') return react
    return {}
  };
  const module = captured.factory(require);
  assert.equal(typeof module.apply, 'function', 'the browser half must expose apply(ctx)');
  /* The array comes from the vm realm, so compare contents, not prototypes. */
  assert.deepEqual([...module.inject], ['slots', 'uiWorkspace', 'remote']);

  const seen = [];
  const ctx = {
    get(name) {
      if (name === 'slots') return slotRegistry
      if (name === 'uiWorkspace') return { openSession() {} }
      if (name === 'remote') return {}
      return undefined;
    },
    /* cordis: an effect callback may return nothing or a disposable. Anything else
       is refused with exactly this message, and the whole entry fails to activate. */
    effect(fn) {
      const result = fn();
      if (result !== undefined && typeof result !== 'function') {
        throw new TypeError('Invalid effect');
      }
      seen.push(result);
      return { dispose() {} };
    },
    on() { return () => {} },
    emit() {},
  };
  return { module, ctx, document, seen };
}

test('activating the browser half returns nothing, so the Host keeps the entry alive', () => {
  const { module, ctx } = activate();
  const returned = module.apply(ctx);
  assert.equal(returned, undefined, 'apply() must not return a value: cordis treats it as an effect');
});

test('the activation installs the hidden-preset style in the document it is given', () => {
  const { module, ctx, document } = activate();
  module.apply(ctx);
  const style = document.head.children.find((node) => node.id === 'dsh-zhou-hidden-presets-style');
  assert.ok(style, 'the style element that hides standard/ptc/minimal must be appended to <head>');
  assert.match(style.textContent, /\[data-agent-preset-id="standard"\]/);
  assert.match(style.textContent, /\[data-agent-preset-id="ptc"\]/);
  assert.match(style.textContent, /\[data-agent-preset-id="minimal"\]/);
  assert.doesNotMatch(style.textContent, /display:none[^}]*\*/);
});
