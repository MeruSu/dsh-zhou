/* 3.24.x 胶囊接线的守卫测试。

   浏览器半边没法在 node 里真跑（它要 React、DOM 和宿主的 slot 体系），但这次
   的 bug 恰恰在「它自己说了算」这件事上：胶囊只读 `localStorage`、点「永久」
   只删本地标记，宿主队列行原封不动。所以这里守的是接线形状 —— 读宿主、宿主
   说了才算、宿主没答就明说 —— 而不是只断言某个函数名存在。

   宿主那一侧是真跑的：`test/temp-queue-host.test.mjs` 直接调路由、核对
   `storages/temp-pending.json` 的内容。两边合起来才是完整的一条路。 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const client = readFileSync(join(root, 'client.js'), 'utf8')
const host = readFileSync(join(root, 'temp-queue-host.js'), 'utf8')

test('the capsule asks the Host routes, and the Host serves exactly those paths', () => {
  assert.match(client, /'\/meru-temp\/state'/u, 'client.js must read the Host queue')
  assert.match(client, /'\/meru-temp\/mark'/u, 'client.js must write through to the Host queue')
  assert.match(host, /path: '\/meru-temp\/state'/u)
  assert.match(host, /path: '\/meru-temp\/mark'/u)
})

test('a click cannot flip the icon before the Host has recorded it', () => {
  const start = client.indexOf('const pick = (next) => {')
  assert.ok(start > 0, 'the pick handler must exist')
  const body = client.slice(start, start + 900)

  assert.match(body, /tempMarkOf\(sessionId, next\)/u, 'the click must go through the Host write')
  assert.match(body, /answer\.ok !== true/u, 'a refused write must be checked, not assumed')
  assert.doesNotMatch(
    body,
    /setTemp\(next\)/u,
    'the old code set the local state first and wrote nothing anywhere: the panel must never show a choice the Host did not take',
  )
})

test('a refusal is shown, not swallowed', () => {
  assert.match(client, /没写进宿主/u, 'the panel must say the write did not land')
  assert.match(client, /宿主没有应答/u, 'and it must say when the Host did not answer at all')
})

test('localStorage is a cache, not the source of truth', () => {
  // The comment that claimed "this browser half has no route into that table" is
  // exactly the assumption that broke: the routes exist now.
  assert.doesNotMatch(client, /no route into that table/u)
  assert.match(client, /localStorage map is only the/u)
})

test('the host module is exported and shipped', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  assert.equal(manifest.exports['./temp-queue-host'], './temp-queue-host.js')
  assert.equal(manifest.files.includes('temp-queue-host.js'), true)
})
