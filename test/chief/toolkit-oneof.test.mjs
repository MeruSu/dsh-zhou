/**
 * 3.11.0: the toolkit's `checkValue` now understands `oneOf`.
 *
 * The hole this closes: a nullable parameter is spelled
 * `oneOf: [{ type: 'string' }, { type: 'null' }]` (the DSH value-schema compiler
 * rejects `type: ['string', 'null']`), and a node with only `oneOf` has no
 * `type`. `checkValue` switched on `spec.type`, so those nodes fell to
 * `default: break` and **every value was accepted**. The visible damage was
 * `mps_memo` taking a number as `expected_hash` and treating it as "no hash
 * given", i.e. an unconditional overwrite.
 *
 * These tests pin three things:
 *   1. the validator's semantics for `oneOf` (at least one branch must match,
 *      and the refusal names each branch and its constraints);
 *   2. the real parameter schemas that carry `oneOf` reject wrong types
 *      (`mps_set_info.leader`, `mps_memo.expected_hash`);
 *   3. a generic sweep over every registered tool: no `oneOf` parameter accepts
 *      a value that matches none of its branches.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { registerTools } from '../../lib/chief/tools.js';
import { validateArgs } from '../../lib/chief/toolkit.js';

/** Collect every tool definition with a throwaway registry (nothing executes). */
function registeredTools() {
  const definitions = [];
  const ctx = { tools: { register(definition) { definitions.push(definition); return () => {}; } } };
  registerTools(ctx, {});
  return definitions;
}

const TOOLS = registeredTools();

function tool(name) {
  const found = TOOLS.find((entry) => entry.name === name);
  assert.ok(found, `tool ${name} must be registered`);
  return found;
}

/** Arguments that pass every non-`oneOf` check for one tool, plus one override. */
function violationsFor(name, args) {
  return validateArgs(tool(name).parameters, args);
}

test('oneOf accepts a value that matches a branch and refuses one that matches none', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    properties: { leader: { oneOf: [{ type: 'string' }, { type: 'null' }] } },
  };
  assert.deepEqual(validateArgs(schema, { leader: 's-root' }), []);
  assert.deepEqual(validateArgs(schema, { leader: null }), []);
  for (const bad of [42, 0, true, {}, [], ['s-root']]) {
    const violations = validateArgs(schema, { leader: bad });
    assert.equal(violations.length, 1, `leader=${JSON.stringify(bad)} must be refused`);
    assert.match(violations[0], /^"leader" must match one of: string \| null$/, violations[0]);
  }
});

test('a oneOf refusal names each branch and its enumerable constraints', () => {
  const schema = {
    type: 'object',
    properties: {
      retries: {
        oneOf: [
          { type: 'integer' },
          { type: 'string', enum: ['many', 'all'] },
          { type: 'string', const: 'never' },
        ],
      },
    },
  };
  assert.deepEqual(validateArgs(schema, { retries: 3 }), []);
  assert.deepEqual(validateArgs(schema, { retries: 'all' }), []);
  assert.deepEqual(validateArgs(schema, { retries: 'never' }), []);
  const [violation] = validateArgs(schema, { retries: true });
  assert.equal(
    violation,
    '"retries" must match one of: integer | string one of ["many","all"] | string exactly "never"',
  );
});

test('a bare type:"null" branch only admits null', () => {
  const schema = { type: 'object', properties: { nothing: { oneOf: [{ type: 'null' }] } } };
  assert.deepEqual(validateArgs(schema, { nothing: null }), []);
  assert.match(validateArgs(schema, { nothing: 'x' })[0], /must match one of: null/);
});

test('mps_set_info.leader refuses everything that is neither a string nor null', () => {
  for (const bad of [42, false, {}, [], ['s-x']]) {
    const violations = violationsFor('mps_set_info', { sessionId: 's-target', leader: bad });
    assert.equal(violations.length, 1, `leader=${JSON.stringify(bad)} must be refused`);
    assert.match(violations[0], /"leader" must match one of: string \| null/);
  }
  assert.deepEqual(violationsFor('mps_set_info', { sessionId: 's-target', leader: 's-root' }), []);
  assert.deepEqual(violationsFor('mps_set_info', { sessionId: 's-target', leader: null }), []);
});

test('mps_memo.expected_hash refuses everything that is neither a string nor null', () => {
  // 3.9.3 removed the old payload/attachments parameters; `expected_hash` is
  // the one nullable argument left on the memo tool.
  for (const bad of [42, 1700000000000, true, {}, []]) {
    const violations = violationsFor('mps_memo', { expected_hash: bad });
    assert.equal(violations.length, 1, `expected_hash=${JSON.stringify(bad)} must be refused`);
    assert.match(violations[0], /"expected_hash" must match one of: string \| null/);
  }
  assert.deepEqual(violationsFor('mps_memo', { expected_hash: 'AbC123' }), []);
  assert.deepEqual(violationsFor('mps_memo', { expected_hash: null }), []);
});

test('mps_set_preset still refuses a wrong type on the plain-type path', () => {
  const violations = violationsFor('mps_set_preset', { session: 's-target', preset: 42 });
  assert.equal(violations.length, 1);
  assert.match(violations[0], /"preset" must be a string/);
});

test('no oneOf parameter anywhere accepts a value that matches none of its branches', () => {
  const defects = [];
  for (const definition of TOOLS) {
    const properties = definition.parameters?.properties ?? {};
    for (const [key, spec] of Object.entries(properties)) {
      if (!Array.isArray(spec?.oneOf)) continue;
      const branches = spec.oneOf.filter((branch) => branch && typeof branch === 'object');
      const types = new Set(branches.map((branch) => branch.type));
      // Pick a value no branch can accept: a number is refused by string/null/
      // boolean/object branches, which is every oneOf this repo declares today.
      const probe = types.has('number') || types.has('integer') ? { not: 'a match' } : 42;
      const violations = validateArgs(
        { type: 'object', properties: { [key]: spec } },
        { [key]: probe },
      );
      if (violations.length === 0) defects.push(`${definition.name}.${key} accepted ${JSON.stringify(probe)}`);
    }
  }
  assert.deepEqual(defects, []);
});
