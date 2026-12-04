#!/usr/bin/env node
/**
 * preset-healthcheck.mjs —— dsh-zhou 实装 vs 发布包 的只读体检
 *
 * 背景：2026-11-27 与 2026-12-02 两次事故，都是「在宿主运行中对 desktop profile 跑
 * pnpm add / dsh plugin add」→ pnpm 重链 node_modules → 正在被宿主使用的包目录被削掉
 * （一次是 skills\ 变 delete-pending 墓碑，一次是 view\ / usage\ 被删空）。
 * 这个脚本不改任何东西，只回答三个问题：
 *   1) 装了哪些文件、发布包里有哪些文件，差在哪（缺 / 多）
 *   2) 关键目录（lib / view / usage / locale）是否打不开（墓碑）或为空
 *   3) 实装版本号 vs 目标版本号
 *
 * 用法：
 *   node preset-healthcheck.mjs                          # 用实装 package.json 的版本，从 registry 取包比对
 *   node preset-healthcheck.mjs --version 2.1.4          # 指定版本
 *   node preset-healthcheck.mjs --tgz <path.tgz>         # 用本地 tgz（离线）
 *   node preset-healthcheck.mjs --dir <安装目录>          # 换安装目录
 *   node preset-healthcheck.mjs --json                   # 机器可读输出
 *
 * 退出码：0 = 齐；1 = 有缺失 / 墓碑 / 关键目录为空；2 = 自身出错
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const PKG = 'dsh-zhou';
// 3.17.0 renamed the package; a machine that has not switched yet still has the
// old name in node_modules, and versions published before the rename only exist
// under the old name on the registry. Both spellings are read, new one first.
const PKG_ALIASES = ['dsh-zhou', 'dsh-meru-preset'];

function defaultInstallDir() {
  const profiles = path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules');
  for (const name of PKG_ALIASES) {
    const dir = path.join(profiles, name);
    if (fs.existsSync(dir)) return dir;
  }
  return path.join(profiles, PKG);
}

const DEFAULT_DIR = defaultInstallDir();
// 3.19.0: skills/ 不再随包，扫它的意义只剩「看它有没有被重新装回来」，故移出关键目录。
const KEY_DIRS = ['lib', 'view', 'usage', 'locale'];
const ALLOW_EXTRA = new Set(['diag.jsonl', 'node_modules', '.bin', 'package.json.bak']);

function parseArgs(argv) {
  const out = { dir: DEFAULT_DIR, version: null, tgz: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dir') out.dir = argv[++i];
    else if (a === '--version') out.version = argv[++i];
    else if (a === '--tgz') out.tgz = argv[++i];
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') {
      console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0]);
      process.exit(0);
    } else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

function walk(root) {
  const files = new Set();
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    const abs = path.join(root, rel);
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch (err) {
      // 目录打不开 = 墓碑 / 权限坏，交给 probeDirs 报，这里只记一笔
      files.add(`__UNREADABLE__/${rel || '.'}`);
      continue;
    }
    for (const e of entries) {
      const childRel = rel ? path.join(rel, e.name) : e.name;
      if (e.isDirectory()) stack.push(childRel);
      else if (e.isFile()) files.add(childRel.split(path.sep).join('/'));
    }
  }
  return files;
}

function tarList(tgz) {
  const out = execFileSync('tar', ['-tzf', tgz], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((s) => !s.endsWith('/'))
    .map((s) => s.replace(/^package\//, ''));
}

async function downloadTgz(version) {
  // Try the current name first, then the pre-3.17.0 one: versions published
  // before the rename live only under `dsh-meru-preset` on the registry.
  let info = null;
  let used = PKG;
  let lastStatus = 0;
  for (const name of PKG_ALIASES) {
    const meta = await fetch(`https://registry.npmjs.org/${name}/${version}`, {
      signal: AbortSignal.timeout(30000),
    });
    lastStatus = meta.status;
    if (!meta.ok) continue;
    info = await meta.json();
    used = name;
    break;
  }
  if (info === null) throw new Error(`registry metadata HTTP ${lastStatus} for ${PKG_ALIASES.join(' or ')}@${version}`);
  const url = info?.dist?.tarball;
  if (!url) throw new Error(`no dist.tarball for ${used}@${version}`);
  const bin = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!bin.ok) throw new Error(`tarball HTTP ${bin.status} from ${url}`);
  const buf = Buffer.from(await bin.arrayBuffer());
  const dest = path.join(os.tmpdir(), `${used}-${version}.tgz`);
  fs.writeFileSync(dest, buf);
  return { dest, integrity: info?.dist?.integrity ?? null, url };
}

function probeDirs(root) {
  const rows = [];
  for (const name of KEY_DIRS) {
    const abs = path.join(root, name);
    let state = 'ok';
    let count = 0;
    let bytes = 0;
    try {
      const st = fs.statSync(abs);
      if (!st.isDirectory()) state = 'not-a-directory';
    } catch (err) {
      state = `打不开(${err.code ?? err.message})`;
      rows.push({ name, state, count: 0, bytes: 0 });
      continue;
    }
    if (state === 'ok') {
      const stack = [abs];
      while (stack.length) {
        const cur = stack.pop();
        let entries;
        try {
          entries = fs.readdirSync(cur, { withFileTypes: true });
        } catch (err) {
          state = `读不全(${err.code ?? err.message})`;
          break;
        }
        for (const e of entries) {
          const full = path.join(cur, e.name);
          if (e.isDirectory()) stack.push(full);
          else if (e.isFile()) {
            count += 1;
            try {
              bytes += fs.statSync(full).size;
            } catch {}
          }
        }
      }
      if (state === 'ok' && count === 0) state = '空目录';
    }
    rows.push({ name, state, count, bytes });
  }
  return rows;
}

function readVersion(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(args.dir)) throw new Error(`安装目录不存在: ${args.dir}`);

  const installedVersion = readVersion(args.dir);
  let tgz = args.tgz;
  let tgzInfo = null;
  const wantVersion = args.version ?? installedVersion;
  if (!tgz) {
    if (!wantVersion) throw new Error('无法确定版本：请给 --version 或 --tgz');
    tgzInfo = await downloadTgz(wantVersion);
    tgz = tgzInfo.dest;
  }
  if (!fs.existsSync(tgz)) throw new Error(`tgz 不存在: ${tgz}`);

  const expected = tarList(tgz);
  const actual = walk(args.dir);

  const actualFiles = new Set([...actual].filter((p) => !p.startsWith('__UNREADABLE__/')));
  const missing = expected.filter((p) => !actualFiles.has(p));
  const extra = [...actualFiles].filter((p) => !expected.includes(p) && !ALLOW_EXTRA.has(p.split('/')[0]));
  const unreadable = [...actual].filter((p) => p.startsWith('__UNREADABLE__/')).map((p) => p.slice('__UNREADABLE__/'.length));
  const dirs = probeDirs(args.dir);

  const badDirs = dirs.filter((d) => d.state !== 'ok');
  const versionMismatch = wantVersion && installedVersion && installedVersion !== wantVersion;
  const ok = missing.length === 0 && badDirs.length === 0 && unreadable.length === 0 && !versionMismatch;

  const report = {
    ok,
    dir: args.dir,
    installedVersion,
    comparedVersion: wantVersion,
    tgz: args.tgz ?? tgz,
    tgzSource: args.tgz ? 'local' : tgzInfo?.url ?? null,
    expectedFiles: expected.length,
    installedFiles: actualFiles.size,
    missing,
    extra,
    unreadableDirs: unreadable,
    keyDirs: dirs,
    versionMismatch,
  };

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`包      ${PKG}`);
    console.log(`目录    ${args.dir}`);
    console.log(`版本    实装 ${installedVersion ?? '?'}  /  对比 ${wantVersion ?? '?'}${versionMismatch ? '   ← 不一致' : ''}`);
    console.log(`文件    期望 ${expected.length}  /  实装 ${actualFiles.size}`);
    console.log('');
    console.log('关键目录');
    for (const d of dirs) {
      const mark = d.state === 'ok' ? '✔' : '✘';
      console.log(`  ${mark} ${d.name.padEnd(8)} ${String(d.count).padStart(3)} 文件 / ${d.bytes} B   ${d.state}`);
    }
    if (missing.length) {
      console.log('');
      console.log(`缺失 ${missing.length} 个：`);
      for (const m of missing.slice(0, 60)) console.log(`  - ${m}`);
      if (missing.length > 60) console.log(`  … 还有 ${missing.length - 60} 个`);
    }
    if (extra.length) {
      console.log('');
      console.log(`多出 ${extra.length} 个（不在发布包里）：`);
      for (const e of extra.slice(0, 30)) console.log(`  + ${e}`);
      if (extra.length > 30) console.log(`  … 还有 ${extra.length - 30} 个`);
    }
    if (unreadable.length) {
      console.log('');
      console.log(`打不开的目录 ${unreadable.length} 个（疑似 delete-pending 墓碑）：`);
      for (const u of unreadable) console.log(`  ! ${u || '.'}`);
    }
    console.log('');
    console.log(ok ? '结论：齐的，可以继续用。' : '结论：**有缺失 / 墓碑 / 目录为空** —— 用发布包补齐（不要对运行中的 profile 再跑 pnpm add）。');
  }

  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error(`healthcheck 出错: ${err.message}`);
  process.exit(2);
});
