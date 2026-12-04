import test from 'node:test'
import assert from 'node:assert/strict'

import { createChiefCore } from '../lib/chief/core.js'
import { registerTools } from '../lib/chief/tools.js'
import { projectToSchema } from '../lib/chief/toolkit.js'

import { isolateDshHome } from './_helpers/temp-home.mjs';
// Never let a test write the real DSH_HOME (2026-11-29 residue in state.json).
isolateDshHome();

const CHIEF = 's-chief'
const ROOTED = 's-rooted'

/**
 * A Host with two rows that nobody created, so `mps_list` has to emit
 * `leader: ''` for each: 2.4.0 has no "outside the tree" value left.
 */
function makeHost() {
  const state = { regs: [] }
  const row = (id, preset) => ({
    sessionId: id,
    title: id,
    cwd: 'C:\\' + id,
    projections: { values: { agentPreset: preset, title: id } },
  })
  const ctx = {
    sessionController: { async list() { return { items: [row(CHIEF, 'chief'), row(ROOTED, 'dev')] } } },
    get(name) {
      if (name === 'sessions') return { get: () => undefined, list: () => [] }
      if (name === 'workspaceRegistry') return { archivedSessionIds: [] }
      return undefined
    },
    on() {},
    logger: { warn() {}, info() {} },
    tools: {
      register(definition) {
        state.regs.push(definition)
        return () => {}
      },
    },
  }
  const core = createChiefCore({
    ctx,
    config: { mainBrainId: CHIEF },
    logger: ctx.logger,
    clock: () => 1_700_000_000_000,
    persist: false,
  })
  core.attach(ctx)
  core.roster.upsert({ sessionId: CHIEF, name: 'chief', preset: 'chief', state: 'active' })
  core.roster.upsert({ sessionId: ROOTED, name: 'rooted', preset: 'dev', state: 'active' })
  registerTools(ctx, core)
  return { core, state }
}

const listTool = (state) => state.regs.find((definition) => definition.name === 'mps_list')

/** A realistic tool call: DSH always hands the caller's Agent to `execute`. */
const execFor = (id, preset) => ({
  agent: {
    id,
    session: { header: { agentPreset: preset, cwd: 'C:\\' }, snapshotEvents: () => [] },
  },
})

test('an empty leader is a value the schema keeps, not a field that gets dropped', () => {
  const schema = { type: 'object', properties: { leader: { type: 'string' } } }
  assert.deepEqual(projectToSchema({ leader: '' }, schema), { leader: '' })
})

test('mps_list reports every root with leader "" — there is no null any more', async () => {
  const { state } = makeHost()
  const tool = listTool(state)
  const leaderSchema = tool.output.schema.properties.entries.items.properties.leader
  // A plain string: the null branch died with the "outside the tree" state.
  assert.equal(leaderSchema.type, 'string')
  assert.equal(leaderSchema.oneOf, undefined)

  const chiefView = await tool.execute({}, execFor(CHIEF, 'chief'))
  const chief = chiefView.entries.find((entry) => entry.sessionId === CHIEF)
  assert.equal('leader' in chief, true)
  assert.equal(chief.leader, '')
  // 1.3.4: `level` is no longer published on a row; it lives on mps_whoami.
  assert.equal('level' in chief, false, 'mps_list must not publish level any more')
  // Every key the schema requires is on the row.
  for (const key of tool.output.schema.properties.entries.items.required) {
    assert.equal(key in chief, true, `missing ${key}`)
  }

  // Each root sees itself, and 2.4.0 also every other root: a root's "above"
  // band is empty, so without the explicit root set the two tops would be blind.
  const rootedView = await tool.execute({}, execFor(ROOTED, 'dev'))
  const rooted = rootedView.entries.find((entry) => entry.sessionId === ROOTED)
  assert.equal(rooted.leader, '')
  assert.equal(rootedView.entries.some((entry) => entry.sessionId === CHIEF), true)
})

test('the rendered listing spells a root out instead of printing null', async () => {
  const { state } = makeHost()
  const tool = listTool(state)
  const value = await tool.execute({}, execFor(CHIEF, 'chief'))
  const [rendered] = tool.output.render({}, value)
  assert.match(rendered.text, /— root, reports to nobody/u)
  assert.doesNotMatch(rendered.text, /null|\bundefined\b/u)
})
