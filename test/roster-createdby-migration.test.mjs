import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createChiefCore } from '../lib/chief/core.js'
import { RosterLedger } from '../lib/chief/roster.js'

import { isolateDshHome } from './_helpers/temp-home.mjs';
// Never let a test write the real DSH_HOME (2026-11-29 residue in state.json).
isolateDshHome();

const CHIEF = 's-chief'
const SEATS = ['s-paper', 's-notion', 's-materials', 's-deadline', 's-maintainer']

/**
 * A home whose roster was written by 1.1.1: the field exists on every row but is
 * empty everywhere, which made every seat look like it had no creator.
 */
function makeHome(roster) {
  const home = mkdtempSync(join(tmpdir(), 'meru-roster-'))
  mkdirSync(join(home, 'storages'), { recursive: true })
  writeFileSync(join(home, 'storages', 'agent-roster.json'), JSON.stringify(roster), 'utf8')
  return home
}

const legacyRoster = () => ({
  version: 1,
  entries: [
    { title: 'chief', sessionId: CHIEF, preset: 'chief', createdBy: '', addedBy: 'session-core-01' },
    ...SEATS.map((sessionId, index) => ({
      title: `seat-${index}`,
      sessionId,
      preset: 'captain',
      createdBy: '',
      addedBy: CHIEF,
    })),
    // A row that already knows its author must not be rewritten.
    { title: 'known', sessionId: 's-known', preset: 'dev', createdBy: 's-elsewhere', addedBy: CHIEF },
  ],
})

function makeCore(home) {
  const ctx = {
    sessionController: { async list() { return { items: [] } } },
    get() { return undefined },
    on() {},
    logger: { warn() {}, info() {} },
  }
  const core = createChiefCore({
    ctx,
    config: { mainBrainId: CHIEF },
    logger: ctx.logger,
    clock: () => 1_700_000_000_000,
  })
  core.attach(ctx)
  assert.equal(core.home, home)
  return core
}

const readRoster = (home) => JSON.parse(readFileSync(join(home, 'storages', 'agent-roster.json'), 'utf8'))
const byId = (snapshot) => new Map(snapshot.entries.map((entry) => [entry.sessionId, entry]))

test('loading a 1.1.1 roster backfills createdBy on the seats the chief spawned', async () => {
  const home = makeHome(legacyRoster())
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const core = makeCore(home)
    // The migration runs in the live table, so the Host itself holds the new rows.
    for (const seat of SEATS) assert.equal(core.roster.get(seat).createdBy, CHIEF)
    assert.equal(core.roster.get(CHIEF).createdBy, '')
    assert.equal(core.roster.get('s-known').createdBy, 's-elsewhere')
    await core.persistNow()
    const saved = byId(readRoster(home))
    for (const seat of SEATS) assert.equal(saved.get(seat).createdBy, CHIEF)
    assert.equal(saved.get(CHIEF).createdBy, '')
    assert.equal(saved.get('s-known').createdBy, 's-elsewhere')
    assert.equal(readRoster(home).createdByBackfillVersion, 1)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('the backfill is idempotent: a second load changes nothing and fills nothing', async () => {
  const home = makeHome(legacyRoster())
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const first = makeCore(home)
    await first.persistNow()
    const afterFirst = readFileSync(join(home, 'storages', 'agent-roster.json'), 'utf8')

    const second = makeCore(home)
    // Nothing left to fill once the marker is on disk.
    assert.equal(second.roster.backfillCreatedBy(CHIEF), 0)
    await second.persistNow()
    const afterSecond = byId(readRoster(home))
    assert.equal(afterSecond.get(SEATS[0]).createdBy, CHIEF)
    assert.equal(readRoster(home).createdByBackfillVersion, 1)
    // Same content apart from ordering-neutral comparison of the rows we care about.
    assert.deepEqual(JSON.parse(afterFirst).entries.length, afterSecond.size)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('with no rooted chief the migration stays unarmed and touches nothing', () => {
  const roster = new RosterLedger({ clock: () => 1 })
  roster.restore(legacyRoster())
  assert.equal(roster.backfillCreatedBy(''), 0)
  assert.equal(roster.get(SEATS[0]).createdBy, '')
  assert.equal(roster.createdByBackfillVersion, 0)
})
