// 2.0.1 / 2.6.0: the plugin has no permission layer, and no caller-chosen
// delivery mode.
//
// This file is the durable guard for the breaking surgery: whatever else
// changes, these surfaces must not come back. Approval is the external
// `dsh-approval-router`'s job (Host seams `tools/pre-execute` and
// `approval/request`), never this plugin's. 2.6.0 does interrupt a running
// target, but that is core behaviour reported afterwards — the caller still
// cannot predict or pick it, so `wouldInterruptRunningTurn` must stay gone.

import test from 'node:test';
import assert from 'node:assert/strict';

import { registerTools } from '../../lib/chief/tools.js';

function registry() {
  const regs = [];
  const ctx = {
    tools: {
      register(definition, options) {
        regs.push({ name: definition.name, definition, when: options?.when });
        return () => {};
      },
    },
    get() { return undefined; },
    logger: { info() {}, warn() {} },
  };
  const bus = {
    config: { deliveryTimeoutMs: 1000 },
    hasReplyWork() { return false; },
    sessionStore: { get() { return undefined; }, list() { return []; } },
    async send(input) { return { delivered: true, sessionId: input.to, targetRunning: false, injected: 'followup' }; },
    async sendLeader(input) { return { delivered: true, sessionId: input.to, level: 2, leader: 's-root' }; },
    async task() { return { ok: true }; },
  };
  registerTools(ctx, bus);
  const tool = (name) => {
    const found = regs.find((entry) => entry.name === name);
    assert.ok(found, `${name} must be registered`);
    return found.definition;
  };
  return { tool };
}

test('mps_send exposes no permission, no mode and no interrupt prediction', () => {
  const { tool } = registry();
  const definition = tool('mps_send');
  for (const key of ['permission', 'mode', 'wouldInterruptRunningTurn']) {
    assert.equal(definition.parameters.properties[key], undefined, `mps_send must not accept ${key}`);
  }
  for (const key of ['permission', 'mode', 'wouldInterruptRunningTurn', 'permissionChange']) {
    assert.equal(definition.output.schema.properties[key], undefined, `mps_send must not report ${key}`);
  }
  // 2.6.0 reports what actually happened; it never predicts or offers a choice.
  assert.equal(definition.output.schema.properties.interrupted.type, 'boolean');
});

test('mps_task action enum has no approve / deny / register_main / revoke_permission', () => {
  const { tool } = registry();
  const action = tool('mps_task').parameters.properties.action;
  // 3.14.0 folded create/get/claim/update/set_timeout into open/list/report and
  // added demand/group/drop/context. The old names stay as aliases so a stale
  // caller keeps working for one version; what must never come back is approval.
  for (const name of ['list', 'report', 'open', 'demand', 'group', 'drop', 'context']) {
    assert.equal(action.enum.includes(name), true, `${name} must be offered`);
  }
  for (const removed of ['approve', 'deny', 'register_main', 'revoke_permission']) {
    assert.equal(action.enum.includes(removed), false, `${removed} must be gone`);
  }
});

test('mps_task accepts no permission or force argument either', () => {
  const { tool } = registry();
  const { properties } = tool('mps_task').parameters;
  assert.equal(properties.permission, undefined);
  assert.equal(properties.force, undefined);
});

test('no tool description advertises an interrupt or an elevation path', () => {
  const { tool } = registry();
  for (const name of ['mps_send', 'mps_new', 'mps_task']) {
    const description = JSON.stringify(tool(name).description);
    for (const banned of ['wouldInterruptRunningTurn', 'revoke_permission', 'register_main', 'permission/preset']) {
      assert.equal(description.includes(banned), false, `${name} description mentions ${banned}`);
    }
  }
});
