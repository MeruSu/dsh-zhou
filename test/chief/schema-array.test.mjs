// 守卫：lib 里不允许出现数组式 `type: [...]`。
// DSH 的 value-schema 编译器只接受单一类型字符串，数组写法会让整个预设注册失败
// （曾导致 chief 预设 agent-preset/invalid，会话打不开、应用重启）。
// 可空字段必须写成 oneOf: [{ type: 'string' }, { type: 'null' }]。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const LIB = new URL('../../lib/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (name.endsWith('.js')) out.push(p);
  }
  return out;
}

test('lib 里没有数组式 type: [...]', () => {
  const offenders = [];
  for (const file of walk(LIB)) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('*') || trimmed.startsWith('//')) return; // 注释提到不算
      if (/type:\s*\[/.test(line)) offenders.push(`${file.replace(LIB, '')}:${i + 1}: ${trimmed}`);
    });
  }
  assert.deepEqual(offenders, [], '数组式 type 会让 DSH 拒绝注册整个预设:\n' + offenders.join('\n'));
});

test('可空字符串字段写成 oneOf', () => {
  const src = readFileSync(join(LIB, 'chief/tools.js'), 'utf8');
  assert.ok(
    src.includes("oneOf: [{ type: 'string' }, { type: 'null' }]"),
    "tools.js 应至少有一处 oneOf 可空写法（mps_send 的 from 等）",
  );
});
