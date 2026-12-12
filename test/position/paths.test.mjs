/**
 * The one-time carry-over from the standalone `dsh-position` package.
 *
 * Three behaviours matter and nothing else does: a machine that never had the
 * old package is untouched, an old directory is moved and then renamed so a
 * second start is a no-op, and a file that exists on both sides is backed up
 * before the legacy side wins.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { legacyPositionDir, migrateLegacyPositionDir, positionDir } from '../../lib/position/paths.js'

const home = () => {
  const dir = mkdtempSync(join(tmpdir(), 'position-paths-'))
  return { env: { DSH_HOME: dir }, dir }
}

test('a machine with no legacy directory is left alone', () => {
  const { env, dir } = home()
  const warnings = []
  const result = migrateLegacyPositionDir({ env, warn: (message) => warnings.push(message), now: () => 7 })

  assert.deepEqual(result, { moved: [], backedUp: [], renamed: false })
  assert.deepEqual(warnings, [])
  assert.equal(existsSync(positionDir(env)), false, 'nothing is created just to check')
  rmSync(dir, { recursive: true, force: true })
})

test('the legacy directory is moved and then renamed out of the way', () => {
  const { env, dir } = home()
  mkdirSync(legacyPositionDir(env), { recursive: true })
  writeFileSync(join(legacyPositionDir(env), 'positions.json'), '{"positions":{}}')

  const first = migrateLegacyPositionDir({ env, now: () => 11 })
  assert.deepEqual(first.moved, ['positions.json'])
  assert.equal(first.renamed, true)
  assert.equal(readFileSync(join(positionDir(env), 'positions.json'), 'utf8'), '{"positions":{}}')
  assert.equal(existsSync(legacyPositionDir(env)), false, 'the old path is gone, so the next start does nothing')

  const second = migrateLegacyPositionDir({ env, now: () => 12 })
  assert.deepEqual(second, { moved: [], backedUp: [], renamed: false })
  rmSync(dir, { recursive: true, force: true })
})

test('a file that exists on both sides is backed up, and the legacy side wins', () => {
  const { env, dir } = home()
  mkdirSync(legacyPositionDir(env), { recursive: true })
  mkdirSync(positionDir(env), { recursive: true })
  writeFileSync(join(legacyPositionDir(env), 'positions.json'), '{"from":"legacy"}')
  writeFileSync(join(positionDir(env), 'positions.json'), '{"from":"new"}')

  const result = migrateLegacyPositionDir({ env, now: () => 99 })
  assert.deepEqual(result.backedUp, ['positions.json'])
  assert.equal(result.renamed, true)
  assert.equal(readFileSync(join(positionDir(env), 'positions.json'), 'utf8'), '{"from":"legacy"}')
  assert.equal(readFileSync(join(positionDir(env), 'position.bak-99', 'positions.json'), 'utf8'), '{"from":"new"}')
  assert.ok(readdirSync(join(positionDir(env))).includes('position.bak-99'))
  rmSync(dir, { recursive: true, force: true })
})
