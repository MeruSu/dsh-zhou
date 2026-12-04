import test from 'node:test'
import assert from 'node:assert/strict'

import { createChiefCore } from '../lib/chief/core.js'

import { isolateDshHome } from './_helpers/temp-home.mjs';
// Never let a test write the real DSH_HOME (2026-11-29 residue in state.json).
isolateDshHome();

const CHIEF = 's-chief'
const OTHER_CHIEF = 's-chief-2'
const MAID = 's-maid'
const DEV = 's-dev'
const GRAND = 's-grand'
const ORPHAN = 's-orphan'
const STALE = 's-stale'

/**
 * A Host stub whose Sessions form a creation chain:
 * chief → maid → dev → grand, plus a second chief, a Session nobody created,
 * and one whose author the Host no longer reports.
 */
function makeHost() {
  const state = { clock: 1_700_000_000_000, handlers: new Map(), delivered: [] }
  const row = (id, preset, extra = {}) => ({
    sessionId: id,
    title: id,
    cwd: 'C:\\' + id,
    projections: { values: { agentPreset: preset, title: id } },
    ...extra,
  })
  state.rows = [
    row(CHIEF, 'chief'),
    row(OTHER_CHIEF, 'chief'),
    row(MAID, 'maid'),
    row(DEV, 'dev'),
    row(GRAND, 'dev'),
    row(ORPHAN, 'dev'),
    row(STALE, 'dev'),
  ]
  const ctx = {
    sessionController: {
      async list() {
        return { items: state.rows }
      },
      async resolveAgent(sessionId) {
        return {
          agent: {
            id: sessionId,
            inbox: { nextTurn: [], nextStep: [] },
            session: { id: sessionId, snapshotEvents: () => [] },
            followup(message) {
              state.delivered.push({ id: sessionId, mode: 'followup', message })
            },
            steer() {},
            inject() {},
          },
        }
      },
      async prompt() {},
      async create({ sessionId }) {
        return { sessionId }
      },
    },
    get(name) {
      if (name === 'sessions') return { get: () => undefined, list: () => [] }
      if (name === 'workspaceRegistry') return { archivedSessionIds: [] }
      return undefined
    },
    on(event, handler) {
      const list = state.handlers.get(event) ?? []
      list.push(handler)
      state.handlers.set(event, list)
    },
    logger: { warn() {}, info() {} },
  }
  const core = createChiefCore({
    ctx,
    config: { persistState: false, mainBrainId: CHIEF },
    logger: ctx.logger,
    clock: () => state.clock,
    persist: false,
  })
  core.attach(ctx)
  // Who created whom, and nothing else: the maid was spawned by the chief, the dev
  // by the maid, the grandchild by the dev. The orphan has no author at all; the
  // stale one names an author the Host stopped reporting.
  core.roster.upsert({ sessionId: MAID, name: 'maid', preset: 'maid', state: 'active', createdBy: CHIEF })
  core.roster.upsert({ sessionId: DEV, name: 'dev', preset: 'dev', state: 'active', createdBy: MAID })
  core.roster.upsert({ sessionId: GRAND, name: 'grand', preset: 'dev', state: 'active', createdBy: DEV })
  core.roster.upsert({ sessionId: ORPHAN, name: 'orphan', preset: 'dev', state: 'active' })
  core.roster.upsert({ sessionId: STALE, name: 'stale', preset: 'dev', state: 'active', createdBy: 's-deleted-long-ago' })
  return { core, state }
}

const byId = async (core) => new Map((await core.listSessions({ limit: 100 })).entries.map((row) => [row.sessionId, row]))

test('the leader is whoever created the Session, and the level is rootLevel plus its depth', async () => {
  const { core } = makeHost()
  const rows = await byId(core)
  // 3.1.0: the main brain reads 0 by identity, so its chain counts 0/1/2/3.
  assert.equal(rows.get(CHIEF).level, 0)
  assert.equal(rows.get(CHIEF).leader, '')
  assert.equal(rows.get(MAID).leader, CHIEF)
  assert.equal(rows.get(MAID).level, 1)
  assert.equal(rows.get(DEV).leader, MAID)
  assert.equal(rows.get(DEV).level, 2)
  assert.equal(rows.get(GRAND).leader, DEV)
  assert.equal(rows.get(GRAND).level, 3)
})

test('a second chief is a root too: rootLevel and nobody above it', async () => {
  const { core } = makeHost()
  const rows = await byId(core)
  assert.equal(rows.get(OTHER_CHIEF).level, 3)
  assert.equal(rows.get(OTHER_CHIEF).leader, '')
  assert.equal(rows.get(OTHER_CHIEF).leaderless, false)})

test('a Session nobody created is simply a root: rootLevel, leader ""', async () => {
  const { core } = makeHost()
  const rows = await byId(core)
  assert.equal(rows.get(ORPHAN).leader, '')
  assert.equal(rows.get(ORPHAN).level, 3, '2.4.0: a root is rootLevel, never 1')
  assert.equal(rows.get(ORPHAN).leaderless, false)
})

test('an author the Host no longer reports cannot become an edge', async () => {
  const { core } = makeHost()
  const rows = await byId(core)
  assert.equal(rows.get(STALE).leader, '')
  assert.equal(rows.get(STALE).level, 3, '2.4.0: an unresolvable author means no parent, so a root')
})


test('send_leader: depth decides upward, and a root may still be addressed', async () => {
  const { core, state } = makeHost()
  // dev (level 5) -> maid (level 4) is upward and allowed.
  const up = await core.sendLeader({ message: 'status?', sender: { id: DEV } })
  assert.equal(up.sessionId, MAID)
  // dev → grandchild is downward, and downward is allowed since 2026-11-30:
  // a report may address any Session it can resolve, level never limits reach.
  const down = await core.sendLeader({ message: 'down', to: GRAND, sender: { id: DEV } })
  assert.equal(down.sessionId, GRAND)
  // The orphan has no leader at all, so an implied report goes to the main brain
  // (the pointer) instead of failing: no leader is not an error (2026-11-30).
  const orphanReport = await core.sendLeader({ message: 'hi', sender: { id: ORPHAN } })
  assert.equal(orphanReport.sessionId, CHIEF)
  // ...but an explicit `to` still reaches: delegation is never limited by level.
  const explicit = await core.sendLeader({ message: 'hi', to: CHIEF, sender: { id: ORPHAN } })
  assert.equal(explicit.sessionId, CHIEF)
  assert.equal(state.delivered.at(-1).id, CHIEF)
})
