import { test } from 'node:test'
import assert from 'node:assert/strict'

import { GROUP_WINDOW, TOOL_WINDOW, createRecentTracker, toolNameOf } from '../../lib/position/recent.js'

const group = (id, members) => ({ id, members })
const membersOf = (groups) => (id) => groups.find((entry) => entry.id === id)?.members ?? []

test('a group survives calls that touch it and closes after a full window without', () => {
  const tracker = createRecentTracker()
  const groups = [group('ego', ['ego_open', 'ego_click'])]
  const view = { groups: ['ego'], tools: [], membersOf: membersOf(groups) }

  // First call touches the group: its clock starts now.
  assert.deepEqual(tracker.observe('s1', 'ego_open', view), { closeGroups: [], releaseTools: [] })

  // Six more calls that touch nothing: still inside the 7-call window.
  for (let index = 0; index < GROUP_WINDOW - 1; index += 1) {
    const changes = tracker.observe('s1', 'read_file', view)
    assert.deepEqual(changes.closeGroups, [], `call ${index + 2} must not close yet`)
  }

  // The eighth call has been untouched for 7 calls: it goes.
  const closed = tracker.observe('s1', 'read_file', view)
  assert.deepEqual(closed.closeGroups, ['ego'])
})

test('one more call of a member resets the group clock', () => {
  const tracker = createRecentTracker()
  const groups = [group('ego', ['ego_open', 'ego_click'])]
  const view = { groups: ['ego'], tools: [], membersOf: membersOf(groups) }

  tracker.observe('s1', 'ego_open', view)
  for (let index = 0; index < GROUP_WINDOW - 1; index += 1) tracker.observe('s1', 'read_file', view)
  // Right before the deadline the model uses the group again.
  tracker.observe('s1', 'ego_click', view)
  for (let index = 0; index < GROUP_WINDOW - 1; index += 1) {
    assert.deepEqual(tracker.observe('s1', 'read_file', view).closeGroups, [])
  }
  assert.deepEqual(tracker.observe('s1', 'read_file', view).closeGroups, ['ego'])
})

test('a group opened and never used closes exactly one window later', () => {
  const tracker = createRecentTracker()
  const view = { groups: ['empty'], tools: [], membersOf: () => [] }
  tracker.markOpened('s1', 'empty')
  for (let index = 0; index < GROUP_WINDOW - 1; index += 1) {
    assert.deepEqual(tracker.observe('s1', 'read_file', view).closeGroups, [])
  }
  assert.deepEqual(tracker.observe('s1', 'read_file', view).closeGroups, ['empty'])
})

test('a get-ted tool has its own, longer window', () => {
  const tracker = createRecentTracker()
  const view = { groups: [], tools: ['mst_word_export'], membersOf: () => [] }
  tracker.markHeld('s1', ['mst_word_export'])

  for (let index = 0; index < TOOL_WINDOW - 1; index += 1) {
    assert.deepEqual(tracker.observe('s1', 'read_file', view).releaseTools, [])
  }
  assert.deepEqual(tracker.observe('s1', 'read_file', view).releaseTools, ['mst_word_export'])
})

test('using the get-ted tool resets its window', () => {
  const tracker = createRecentTracker()
  const view = { groups: [], tools: ['mst_word_export'], membersOf: () => [] }
  tracker.markHeld('s1', ['mst_word_export'])

  for (let index = 0; index < TOOL_WINDOW - 1; index += 1) tracker.observe('s1', 'read_file', view)
  tracker.observe('s1', 'mst_word_export', view)
  for (let index = 0; index < TOOL_WINDOW - 1; index += 1) {
    assert.deepEqual(tracker.observe('s1', 'read_file', view).releaseTools, [])
  }
  assert.deepEqual(tracker.observe('s1', 'read_file', view).releaseTools, ['mst_word_export'])
})

test('a tool in no open group is never reported', () => {
  const tracker = createRecentTracker()
  const view = { groups: ['ego'], tools: [], membersOf: membersOf([group('ego', ['ego_open'])]) }
  for (let index = 0; index < GROUP_WINDOW * 3; index += 1) {
    const changes = tracker.observe('s1', 'read_file', view)
    assert.deepEqual(changes.releaseTools, [])
  }
})

test('sessions are tracked apart', () => {
  const tracker = createRecentTracker()
  const groups = [group('ego', ['ego_open'])]
  const view = { groups: ['ego'], tools: [], membersOf: membersOf(groups) }
  tracker.observe('a', 'ego_open', view)
  for (let index = 0; index < GROUP_WINDOW; index += 1) tracker.observe('b', 'read_file', { ...view, groups: [] })
  // b's calls say nothing about a.
  assert.deepEqual(tracker.observe('a', 'read_file', view).closeGroups, [])
})

test('forget drops the session, so a restart closes nothing', () => {
  const tracker = createRecentTracker()
  const view = { groups: ['ego'], tools: [], membersOf: () => [] }
  tracker.observe('s1', 'read_file', view)
  tracker.forget('s1')
  assert.equal(tracker.peek('s1'), null)
  assert.deepEqual(tracker.observe('s1', 'read_file', view).closeGroups, [])
})

test('toolNameOf reads the name a tool/call event carries, and nothing else', () => {
  assert.equal(toolNameOf({ type: 'tool/call', data: { name: 'read_file' } }), 'read_file')
  assert.equal(toolNameOf({ type: 'tool/call', data: { message: { name: 'mst_word_open' } } }), 'mst_word_open')
  assert.equal(toolNameOf({ type: 'tool/call', data: {} }), '')
  assert.equal(toolNameOf({ type: 'tool/result', data: { name: 'read_file' } }), '')
  assert.equal(toolNameOf({ type: 'assistant/message' }), '')
  assert.equal(toolNameOf(null), '')
})
