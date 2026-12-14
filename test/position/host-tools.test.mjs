/**
 * Host tools vs extension tools (3.36.0).
 *
 * The rule under test is the one that replaced "not `mcp__*` and not from the
 * MCP client plugin": 0.3.0-rc.2 stopped reporting `plugin` on registry
 * entries, so that test classified every extension tool as Host-made and made
 * `disabled` rows inert. What is pinned here:
 *
 * - the allowlist is explicit — membership, not prefix or timing, decides;
 * - `config.hostTools` may add names but can never remove a builtin one;
 * - the three self-lock names are Host tools whatever the config says;
 * - `'mcp-only'` reproduces the old behaviour, so a rollback is one line;
 * - a `disabled` row actually removes an extension tool from the visible set,
 *   while a Host tool ignores it.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BUILTIN_HOST_TOOLS,
  HOST_TOOLS_MODE_AUTO,
  HOST_TOOLS_MODE_MCP_ONLY,
  SELF_LOCK_TOOLS,
  hostToolSet,
  hostToolsMode,
  isHostToolName,
  isSelfLocked,
} from '../../lib/position/host-tools.js'
import { classifyTools, isHostTool, visibleToolNames } from '../../lib/position/surface.js'

const tool = (name) => ({ name, description: name, parameters: {} })

test('a builtin name is a Host tool', () => {
  // Only names the Host registers at the profile root: those are the ones a
  // position could otherwise hide.
  for (const name of ['present', 'send_message', 'skill', 'subagent', 'web_search']) {
    assert.equal(isHostToolName(tool(name), { hostNames: hostToolSet() }), true, name)
  }
})

test('an extension tool is not a Host tool', () => {
  const names = hostToolSet()
  for (const name of ['mps_now', 'mps_find', 'mst_cut_check', 'ego_health', 'jo_recall', 'tg_get']) {
    assert.equal(isHostToolName(tool(name), { hostNames: names }), false, name)
  }
})

test('mcp tools are never Host tools', () => {
  const names = hostToolSet()
  // A name that is both prefixed and allowlisted stays an extension tool: the
  // prefix check runs first, so a config entry cannot promote one.
  const set = new Set([...names, 'mcp__merumem__recall'])
  assert.equal(isHostToolName(tool('mcp__merumem__recall'), { hostNames: set }), false)
})

test('config.hostTools adds names', () => {
  const names = hostToolSet({ hostTools: ['mps_emoji'] })
  assert.equal(isHostToolName(tool('mps_emoji'), { hostNames: names }), true)
  // Everything else keeps its builtin answer.
  assert.equal(isHostToolName(tool('mps_now'), { hostNames: names }), false)
})

test('config cannot remove a builtin name', () => {
  // There is no removal syntax on purpose. A config that omits `present` is not
  // a config that removes it.
  const names = hostToolSet({ hostTools: ['mps_emoji'] })
  assert.equal(names.has('present'), true)
  assert.equal(names.has('send_message'), true)
})

test('the self-lock names survive any config', () => {
  for (const config of [{}, { hostTools: [] }, { hostTools: ['x'], hostToolsMode: 'auto' }]) {
    const names = hostToolSet(config)
    for (const name of SELF_LOCK_TOOLS) assert.equal(names.has(name), true, name)
  }
  assert.equal(isSelfLocked('mps_tool_root'), true)
  assert.equal(isSelfLocked('present'), false)
})

test('a non-array hostTools is ignored, not treated as "clear"', () => {
  const names = hostToolSet({ hostTools: 'mps_now' })
  assert.equal(names.has('present'), true)
  assert.equal(names.has('mps_now'), false)
})

test('the mode defaults to auto and only mcp-only opts out', () => {
  assert.equal(hostToolsMode({}), HOST_TOOLS_MODE_AUTO)
  assert.equal(hostToolsMode({ hostToolsMode: 'nonsense' }), HOST_TOOLS_MODE_AUTO)
  assert.equal(hostToolsMode({ hostToolsMode: HOST_TOOLS_MODE_MCP_ONLY }), HOST_TOOLS_MODE_MCP_ONLY)
})

test('mcp-only restores the pre-3.36 judgement', () => {
  const mode = HOST_TOOLS_MODE_MCP_ONLY
  assert.equal(isHostToolName(tool('mps_now'), { mode }), true)
  assert.equal(isHostToolName(tool('mst_cut_check'), { mode }), true)
  assert.equal(isHostToolName(tool('mcp__merumem__recall'), { mode }), false)
})

test('without an explicit set the builtin list still applies', () => {
  // A caller that forgets the argument gets the narrow, safe answer rather than
  // the old "everything is a Host tool".
  assert.equal(isHostTool(tool('present')), true)
  assert.equal(isHostTool(tool('mps_now')), false)
})

test('a disabled row hides an extension tool', () => {
  const position = { table: [{ tool: 'mps_now', tier: 'disabled', group: '' }, { tool: 'mps_find', tier: 'base', group: '' }] }
  const schemas = [tool('present'), tool('mps_now'), tool('mps_find')]
  const classified = classifyTools(schemas, position, [], { hostNames: hostToolSet() })
  assert.deepEqual(classified.host, ['present'])
  assert.deepEqual(classified.disabled, ['mps_now'])
  assert.deepEqual(classified.always, ['mps_find'])

  const visible = visibleToolNames(classified, { groups: [], tools: [] }, position)
  assert.equal(visible.has('present'), true)
  assert.equal(visible.has('mps_now'), false, 'disabled must actually disappear')
  assert.equal(visible.has('mps_find'), true)
})

test('a disabled row naming a Host tool is ignored', () => {
  const position = { table: [{ tool: 'present', tier: 'disabled', group: '' }] }
  const schemas = [tool('present')]
  const classified = classifyTools(schemas, position, [], { hostNames: hostToolSet() })
  assert.deepEqual(classified.host, ['present'])
  assert.deepEqual(classified.disabled, [])
  const visible = visibleToolNames(classified, { groups: [], tools: [] }, position)
  assert.equal(visible.has('present'), true)
})

test('the self-lock names are inside the Host allowlist', () => {
  // The self-lock is the real guard: those three are how a Session gets itself
  // back out of a table it cannot read.
  for (const name of SELF_LOCK_TOOLS) {
    assert.equal(hostToolSet().has(name), true, name)
  }
})

test('preset-mounted kernel tools are NOT claimed as Host tools', () => {
  // `preset-standard` mounts `read`/`write`/`edit`/`apply_patch`/`glob`/`grep`/
  // `pwsh`/`todo_write` into the Agent scope, and an own-layer registration is
  // answered before `restrict` is consulted (`dsh-tools\lib\index.js:639`).
  // Claiming them here would be a guard that does nothing, so the list is gone
  // on purpose: a position row naming one of them must still show up as a row
  // the tiers are free to classify, not as a silently ignored Host entry.
  for (const name of ['read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'pwsh', 'todo_write']) {
    assert.equal(BUILTIN_HOST_TOOLS.includes(name), false, name)
    assert.equal(hostToolSet().has(name), false, name)
  }
})
