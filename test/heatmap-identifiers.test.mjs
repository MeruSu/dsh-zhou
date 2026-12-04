import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const file = new URL('../client.js', import.meta.url)
const source = readFileSync(file, 'utf8')

/* 2026-11-28 事故：改热力图布局时写了 `CELL`（从未存在的标识符），
   语法检查过、单测也过，但浏览器渲染时 ReferenceError，宿主直接把
   conversation.hero.frame 这个槽判为 crashed，整块热力图消失。
   语法检查抓不到「未声明标识符」，所以在这里补一道针对布局常量的静态扫描：
   只允许 CELL_MAX / CELL_MIN，出现裸 CELL 就红。 */
test('client.js 里不允许出现裸 CELL 标识符（2026-11-28 槽崩溃事故）', () => {
  const stripped = source.replace(/CELL_MAX/g, 'X').replace(/CELL_MIN/g, 'X')
  const hits = []
  const pattern = /\bCELL\b/g
  let match = pattern.exec(stripped)
  while (match) {
    const before = stripped.slice(0, match.index)
    const line = before.split('\n').length
    hits.push(line)
    match = pattern.exec(stripped)
  }
  assert.deepEqual(hits, [], '出现未声明的裸 CELL，行号：' + hits.join(','))
})

test('热力图按实测宽度算列数，且用的是已声明的 CELL_MAX', () => {
  assert.match(source, /fitWeeks = Math\.max\(1, Math\.floor\(\(contentWidth \+ GAP\) \/ \(CELL_MAX \+ GAP\)\)\)/)
  assert.match(source, /const contentWidth = Math\.max\(0, \(boxWidth \|\|/)
  assert.match(source, /new ResizeObserver\(read\)/)
})

test('短边固定：行轨用 --mu-cell，不再用 aspect-ratio 把格子拉成自适应', () => {
  assert.match(source, /grid-template-rows:repeat\(7,var\(--mu-cell,11px\)\)/)
  assert.doesNotMatch(source, /aspect-ratio:1\/1/)
})
