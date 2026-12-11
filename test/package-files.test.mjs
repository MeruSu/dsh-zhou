// 3.30.2 的教训：新插件文件写好了、patch 行也加了、包也发了，但 package.json 的
// `files` 白名单里没有它 —— 装到别人机器上那一行永远 OneBot 不到模块，宿主只会
// 静默不加载。这条测试盯的就是「说了要发的，真的在文件清单里」。
//
// 判据两条，都从 package.json 自己推，不另写一份名单：
//   1. exports 里每个指向本地文件的出口，必须被 files 覆盖（文件本身，或它所在的目录）；
//   2. cordis.patch.yml 里每一行 `name: dsh-zhou/<sub>`，必须有一个同名 exports 出口。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

// files 条目既可能是文件也可能是一个目录；目录前缀也算覆盖。
const covered = (rel) => {
  const target = rel.replace(/^\.\//, '');
  return pkg.files.some((entry) => {
    const clean = entry.replace(/\/$/, '');
    return target === clean || target.startsWith(`${clean}/`);
  });
};

// 1) exports → files
const missing = [];
for (const [key, value] of Object.entries(pkg.exports)) {
  if (key === './package.json') continue; // npm 永远会带上它，不必列
  if (typeof value !== 'string') continue; // 子路径映射按需扩展，当前没有
  if (!value.startsWith('./')) continue;
  if (value.includes('*')) continue; // 通配出口由 files 里对应的目录覆盖
  if (!covered(value)) missing.push(`${key} -> ${value}`);
}
assert.deepEqual(missing, [], `exports 里有出口没进 files 白名单：${missing.join(', ')}`);

// 2) patch 行 → exports
const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8');
const rows = [...patch.matchAll(/^ {4}- id: ([\w-]+)\n {6}name: (dsh-zhou\/[\w-]+)$/gm)].map(
  (m) => ({ id: m[1], spec: m[2] }),
);
assert.ok(rows.length >= 1, 'patch 里应当至少有一行 name: dsh-zhou/<sub>');

const noExport = rows.filter(({ spec }) => {
  const sub = spec.slice('dsh-zhou/'.length);
  return pkg.exports[`./${sub}`] === undefined;
});
assert.deepEqual(
  noExport.map((row) => row.spec),
  [],
  '这几行 patch 指向的包出口不存在',
);

// 3) 反过来：每个 name: dsh-zhou/<sub> 的入口文件都真的在盘上（发之前先崩，别等装的人崩）
import { existsSync } from 'node:fs';
const gone = rows.filter(({ spec }) => {
  const sub = spec.slice('dsh-zhou/'.length);
  const target = posix.join(root.replace(/\\/g, '/'), pkg.exports[`./${sub}`].replace(/^\.\//, ''));
  return !existsSync(target);
});
assert.deepEqual(gone.map((row) => row.spec), [], '这几行的入口文件不在工作区里');

console.log(`package-files.ok rows=${rows.length} exports=${Object.keys(pkg.exports).length}`);
