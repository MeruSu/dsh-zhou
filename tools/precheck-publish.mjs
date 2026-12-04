// Pre-publish gate for dsh-zhou (and any package in this workspace).
// Runs before C:\Meru\Shared\scripts\publish-preset.ps1, which only screens
// test/ and node_modules/. This one also screens skills/, credentials, probe
// leftovers, checks the version really moved past the registry, and checks the
// CHANGELOG has an entry. Exit code 1 = do not publish.
//
// Usage: node tools/precheck-publish.mjs [--dir <packageDir>] [--json]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto'
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const dirArg = args.includes('--dir') ? args[args.indexOf('--dir') + 1] : '.';
const asJson = args.includes('--json');
const pkgDir = path.resolve(dirArg);
const fail = [];
const notes = [];

function note(line) {
  notes.push(line);
}

// tar listing without shelling out: the sandbox refuses spawnSync(tar).
function listTarEntries(tgzBytes) {
  const raw = zlib.gunzipSync(tgzBytes);
  const out = [];
  let off = 0;
  while (off + 512 <= raw.length) {
    const header = raw.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const size = parseInt(header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim(), 8) || 0;
    const type = header[156];
    if (name && type !== 53) out.push(name);
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
note(`package: ${pkg.name}@${pkg.version}`);

// --- 1. version must be new on the registry ----------------------------------
// 用 fetch（node 自带的 TLS）问 registry，不走 Invoke-RestMethod、也不 shell 出 npm：
// 本机 PowerShell 的 .NET TLS 栈连不上 registry，而 execFileSync('npm') 在沙箱里会被拒
// （之前就是这样静默降级成「offline，跳过重复检查」，于是闸门永远绿）。
let published = [];
try {
  const res = await fetch(`https://registry.npmjs.org/${pkg.name}`, {
    headers: { accept: 'application/vnd.npm.install-v1+json' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const meta = await res.json()
  published = Object.keys(meta.versions ?? {})
} catch (error) {
  // 查不到版本号就没法判断「是不是新版本」，此时放行等于关掉这道闸门，所以按失败处理。
  fail.push(`could not read ${pkg.name} versions from the registry (${error.message}) — refusing to guess`)
}
if (published.includes(pkg.version)) fail.push(`version ${pkg.version} is already on the registry`);

// --- 2. CHANGELOG entry ------------------------------------------------------
const changelogPath = path.join(pkgDir, 'CHANGELOG.md');
if (!fs.existsSync(changelogPath)) {
  fail.push('CHANGELOG.md missing');
} else if (!fs.readFileSync(changelogPath, 'utf8').includes(`## ${pkg.version}`)) {
  fail.push(`CHANGELOG.md has no "## ${pkg.version}" section`);
} else {
  note(`changelog: "## ${pkg.version}" present`);
}

// --- 3. pack into a throwaway dir and inspect --------------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'precheck-pack-'));
fs.writeFileSync(path.join(tmp, 'empty.npmrc'), '');
const packEnv = { ...process.env, npm_config_cache: path.join(tmp, 'cache') };
execFileSync('npm', ['pack', '--pack-destination', tmp], { cwd: pkgDir, env: packEnv, stdio: 'ignore', shell: true });
const tgz = fs.readdirSync(tmp).find((f) => f.endsWith('.tgz'));
if (!tgz) {
  fail.push('npm pack produced no tarball');
} else {
  const bytes = fs.readFileSync(path.join(tmp, tgz));
  const entries = listTarEntries(bytes);
  note(`tarball: ${tgz} ${bytes.length} bytes, ${entries.length} entries`);
  note(`sha256  : ${crypto.createHash('sha256').update(bytes).digest('hex')}`);
  note(`shasum  : ${crypto.createHash('sha1').update(bytes).digest('hex')}`);
  note(`integrity: sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`);

  const forbidden = [
    [/^package\/(test|tests|node_modules)\//, 'test/ or node_modules/'],
    [/^package\/skills\/[^/]+\/(?!SKILL\.md$)/, 'skills/<name>/<file other than SKILL.md>'],
    [/^package\/skills\/\.gitkeep$/, 'skills/.gitkeep'],
    [/\.npmrc$/, '.npmrc'],
    [/\.env(\.|$)/, '.env'],
    [/(凭据|credential)/i, 'credential file'],
    [/\.bak(-\d+)?$|\.bak-/, 'backup file'],
    [/diag\.jsonl$/, 'diag.jsonl'],
    [/(^|\/)\.git\//, '.git/'],
  ].filter(Boolean);
  for (const entry of entries) {
    for (const [re, label] of forbidden) {
      if (re.test(entry)) fail.push(`tarball contains ${label}: ${entry}`);
    }
  }

  const mustHave = ['package/package.json', 'package/cordis.patch.yml'];
  for (const want of mustHave) {
    if (!entries.includes(want)) fail.push(`tarball is missing ${want}`);
  }
  if (fs.existsSync(path.join(pkgDir, 'README.md')) && !entries.includes('package/README.md')) {
    fail.push('README.md exists in the package dir but is not in the tarball');
  }
  // Skills shipped with the package (1.2.6): the preset carries two handbooks,
  // nothing else. Each one must be a single SKILL.md whose frontmatter parses,
  // whose `name` is kebab-case and equals its directory, and whose description
  // is one line — the same shape the loader insists on.
  const skillsDir = path.join(pkgDir, 'skills');
  if (fs.existsSync(skillsDir)) {
    const dirs = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    if (dirs.length === 0) fail.push('skills/ exists but holds no skill directory');
    for (const dir of dirs) {
      const rel = `skills/${dir.name}/SKILL.md`;
      const abs = path.join(skillsDir, dir.name, 'SKILL.md');
      if (!fs.existsSync(abs)) {
        fail.push(`${rel} is missing`);
        continue;
      }
      if (!entries.includes(`package/${rel}`)) fail.push(`tarball is missing package/${rel}`);
      const text = fs.readFileSync(abs, 'utf8');
      const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
      if (front === null) {
        fail.push(`${rel}: frontmatter is not delimited by --- lines`);
        continue;
      }
      const body = front[1];
      const name = /^name:\s*(\S+)\s*$/m.exec(body)?.[1];
      if (name === undefined) fail.push(`${rel}: frontmatter has no name`);
      else {
        if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) fail.push(`${rel}: name "${name}" is not kebab-case`);
        if (name !== dir.name) fail.push(`${rel}: name "${name}" does not match its directory "${dir.name}"`);
      }
      const description = /^description:\s*(.+)$/m.exec(body)?.[1];
      if (description === undefined || description.trim() === '') fail.push(`${rel}: frontmatter has no description`);
      else if (body.split(/\r?\n/).filter((line) => /^description:/.test(line)).length !== 1) {
        fail.push(`${rel}: description must be a single line`);
      }
    }
  }
}

// --- report ------------------------------------------------------------------
if (asJson) {
  console.log(JSON.stringify({ ok: fail.length === 0, pkgDir, version: pkg.version, notes, fail }, null, 2));
} else {
  for (const line of notes) console.log(line);
  if (fail.length === 0) {
    console.log('[OK] prechecks passed — safe to run publish-preset.ps1');
  } else {
    for (const line of fail) console.log(`[FAIL] ${line}`);
    console.log('[STOP] prechecks failed — do not publish');
  }
}
process.exit(fail.length === 0 ? 0 : 1);