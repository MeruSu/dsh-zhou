/**
 * pending — what is in the working copy but not yet in the installed package?
 *
 * `mps_info.pluginVersion` says which version is *running*; it cannot say
 * whether the tree you are editing has drifted from the one the desktop app
 * actually loaded. `pending` answers that by comparing the tool names two
 * copies of `lib/chief/tools.js` register:
 *
 *   - the newest tarball in `<repo>/dist/`, unpacked in memory, and
 *   - the copy installed under the desktop profile's `node_modules`.
 *
 * It reports only the difference (`onlyInRepo` / `onlyInstalled`) plus the two
 * versions and an `inSync` flag. It never throws: a missing repo, a missing
 * tarball, an unreadable install — each degrades to `null` with one reason.
 *
 * @module dsh-zhou/chief/pending
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

/** Where a `node_modules/dsh-zhou` copy keeps the tool registrations. */
const TOOLS_FILE = join('lib', 'chief', 'tools.js');

/**
 * The package names this tool answers to, preferred first.
 *
 * 3.17.0 renamed the package from `dsh-meru-preset` to `dsh-zhou`. Anyone who
 * installed the old one and then upgraded keeps looking at the old directory
 * and the old tarball name, so both spellings are read: the new one wins when
 * both exist, and the old one is the fallback. Nothing here rewrites or moves
 * an installed copy — it only decides which directory and which file to read.
 */
const PACKAGE_NAMES = ['dsh-zhou', 'dsh-meru-preset'];

/** `<name>-<major>.<minor>.<patch>.tgz`, one of the names above. */
const TARBALL_PATTERN = /^(dsh-zhou|dsh-meru-preset)-(\d+)\.(\d+)\.(\d+)\.tgz$/;

/** Every place an installed copy may live, preferred first. */
function installedCandidates() {
  return PACKAGE_NAMES.map((name) => join(dshHome(), 'profiles', 'desktop', 'node_modules', name));
}

/** True when `path` is a directory we can see. */
function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Compare two dotted version strings ("1.11.0", "1.7.1", "0.2.2-rc.5").
 * Returns -1 / 0 / 1. Numeric segments compare as numbers; a pre-release
 * suffix (anything after "-") sorts BEFORE the same core version, which is the
 * only ordering rule that matters here. Unparseable input falls back to a plain
 * string compare so a caller's `behind` test never throws.
 *
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
export function compareVersions(a, b) {
  const core = (v) => String(v ?? '').split('-')[0].split('.').map((n) => Number.parseInt(n, 10));
  const pre = (v) => String(v ?? '').includes('-');
  const pa = core(a);
  const pb = core(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const x = Number.isFinite(pa[i]) ? pa[i] : 0;
    const y = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  const ra = pre(a);
  const rb = pre(b);
  if (ra !== rb) return ra ? -1 : 1; // a prerelease sorts before its release
  return 0; // "1.11" and "1.11.0" are the same release
}

/**
 * One leading-newline line naming the install drift, or '' when there is none.
 *
 * The point is the running Host: `mps_list` is the first tool a lead opens, so
 * a stale install ("you edited the tree but the app still loaded 1.7.1") should
 * be impossible to miss. Shown only when the installed version is strictly
 * behind the working copy; equal or ahead stays silent.
 *
 * @param {object | null | undefined} pending - a describePending() result
 * @returns {string} a leading-newline line, or ''
 */
export function installDriftLine(pending) {
  if (pending === null || pending === undefined || pending.ok !== true) return '';
  const { installedVersion, repoVersion } = pending;
  if (typeof installedVersion !== 'string' || typeof repoVersion !== 'string') return '';
  if (compareVersions(installedVersion, repoVersion) >= 0) return '';
  return `⚠ 装机落后：${installedVersion} → ${repoVersion}（跑 mps_info 看差异）`;
}


/**
 * `<DSH_HOME>`, resolved the same way core.js and tools.js resolve it.
 * @returns {string} absolute home path
 */
const dshHome = () => process.env.DSH_HOME || join(homedir(), '.dsh');

/**
 * A plausible working-copy root: three levels up from `lib/chief/pending.js`.
 * @returns {string} absolute repo path
 */
const defaultRepo = () => join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * A minimal tar reader: return the bytes of one entry from a `.tgz` buffer.
 *
 * tarballs are ustar: 512-byte headers, then the file body padded to 512. We
 * only need a single small file, so a linear scan is enough — no dependency,
 * no extraction to disk.
 *
 * @param {Buffer} gz - the whole `.tgz` file
 * @param {string} wanted - entry path to find, e.g. `package/lib/chief/tools.js`
 * @returns {string | undefined} utf8 body, or undefined when absent
 */
export function readTarEntry(gz, wanted) {
  let tar;
  try {
    tar = gunzipSync(gz);
  } catch {
    return undefined;
  }
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    // An all-zero header marks the end of the archive.
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const sizeField = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = sizeField === '' ? 0 : parseInt(sizeField, 8) || 0;
    const bodyStart = offset + 512;
    if (name === wanted) return tar.subarray(bodyStart, bodyStart + size).toString('utf8');
    offset = bodyStart + Math.ceil(size / 512) * 512;
  }
  return undefined;
}

/**
 * Tool names registered in a `tools.js` source string.
 *
 * Matches `name: 'mps_x'` inside `defineTool({ ... })` blocks. This is a text
 * scan, not an evaluation: we never run code from a tarball or an install.
 *
 * @param {string} source - contents of tools.js
 * @returns {string[]} sorted, de-duplicated tool names
 */
export function toolNamesFromSource(source) {
  const found = new Set();
  // Pull every `name: '...'` / `name: "..."` literal, then keep the ones whose
  // text after `mps_` is all lowercase letters or underscore. A RegExp on the
  // captured value proved unreliable on this engine, so the shape check is a
  // plain every-character predicate instead.
  for (const match of String(source).matchAll(/name\s*:\s*(['"])([^'"]*)\1/g)) {
    const value = match[2];
    if (value.slice(0, 4) !== 'mps_' || value.length <= 4) continue;
    const shape = Array.from(value.slice(4)).every((ch) => ch === '_' || (ch >= 'a' && ch <= 'z'));
    if (shape) found.add(value);
  }
  return Array.from(found).sort();
}

/**
 * The newest tarball in `<repo>/dist`, preferring highest semver, then mtime.
 *
 * Both package names are accepted: after the 3.17.0 rename a `dist/` may hold
 * `dsh-zhou-3.17.0.tgz` next to a leftover `dsh-meru-preset-3.16.0.tgz`, and
 * "newest" has to mean newest by version first. A same-version tie goes to the
 * new name, so the rename cannot be masked by a stale old-name build.
 * @param {string} repo - working-copy root
 * @returns {{ path: string, name: string } | undefined} tarball, or undefined
 */
export function newestTarball(repo) {
  let entries;
  try {
    entries = readdirSync(join(repo, 'dist'));
  } catch {
    return undefined;
  }
  const tgz = entries
    .filter((name) => TARBALL_PATTERN.test(name))
    .map((name) => {
      const path = join(repo, 'dist', name);
      let mtime = 0;
      try { mtime = statSync(path).mtimeMs; } catch { mtime = 0; }
      const rank = PACKAGE_NAMES.indexOf(name.match(TARBALL_PATTERN)[1]);
      return { path, name, mtime, rank };
    })
    .sort((a, b) => {
      const av = a.name.match(TARBALL_PATTERN).slice(2, 5).map(Number);
      const bv = b.name.match(TARBALL_PATTERN).slice(2, 5).map(Number);
      for (let i = 0; i < 3; i += 1) if (av[i] !== bv[i]) return bv[i] - av[i];
      if (a.rank !== b.rank) return a.rank - b.rank;
      return b.mtime - a.mtime;
    });
  return tgz[0];
}

/**
 * Version declared in a package.json; null when it cannot be read.
 * @param {string} jsonPath - absolute path to package.json
 * @returns {string | null} version
 */
function versionAt(jsonPath) {
  try {
    const parsed = JSON.parse(readFileSync(jsonPath, 'utf8'));
    return typeof parsed?.version === 'string' && parsed.version !== '' ? parsed.version : null;
  } catch {
    return null;
  }
}

/**
 * Tool names a `tools.js` source declares, or null when the source is unreadable.
 * @param {string} toolsPath - absolute path to tools.js
 * @returns {string[] | null} names
 */
function toolNamesAt(toolsPath) {
  try {
    return toolNamesFromSource(readFileSync(toolsPath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Compare the working copy against the installed package.
 *
 * @param {object} [options] - dependency injection for tests.
 * @param {string} [options.repo] - working-copy root; defaults to three levels above this file.
 * @param {string} [options.installedRoot] - `node_modules/dsh-zhou` dir; defaults
 *   to the desktop profile, reading `dsh-zhou` first and the pre-3.17.0
 *   `dsh-meru-preset` second, so an upgraded machine keeps working.
 * @returns {object | null} the pending report, or null with a `nullReason` line.
 */
export function describePending({ repo = defaultRepo(), installedRoot } = {}) {
  const candidates = installedRoot === undefined ? installedCandidates() : [installedRoot];
  const install = candidates.find(isDirectory) ?? candidates[0];

  let repoExists = false;
  try { repoExists = statSync(repo).isDirectory(); } catch { repoExists = false; }
  if (!repoExists) {
    return { ok: false, reason: `working copy not found at ${repo}` };
  }

  const tarball = newestTarball(repo);
  if (tarball === undefined) {
    return {
      ok: false,
      reason: `no dsh-zhou-*.tgz (or the pre-3.17.0 dsh-meru-preset-*.tgz) in ${join(repo, 'dist')}`,
    };
  }

  let repoSource;
  try {
    const gz = readFileSync(tarball.path);
    repoSource = readTarEntry(gz, 'package/lib/chief/tools.js');
  } catch {
    repoSource = undefined;
  }
  if (repoSource === undefined) {
    return { ok: false, reason: `could not read ${TOOLS_FILE} inside ${tarball.name}` };
  }
  const inRepo = toolNamesFromSource(repoSource);

  // The version baked into the tarball itself: a different thing from the
  // working-copy package.json. If they disagree, the packed file is stale —
  // exactly the snapshot-drift `pending` exists to catch.
  let repoVersionFromTgz = null;
  try {
    const pkgText = readTarEntry(readFileSync(tarball.path), 'package/package.json');
    if (pkgText !== undefined) {
      const parsed = JSON.parse(pkgText);
      repoVersionFromTgz = typeof parsed?.version === 'string' && parsed.version !== '' ? parsed.version : null;
    }
  } catch {
    repoVersionFromTgz = null;
  }

  const installed = toolNamesAt(join(install, TOOLS_FILE));
  if (installed === null) {
    // The repo is there and the tarball unpacked, but the install is not
    // readable: we cannot compute a difference, so say why rather than claim
    // every repo tool is "only in repo". The two paths are spelled out because
    // "not found" is useless when the reader does not know which one we tried.
    return {
      ok: false,
      reason: `installed package not readable at ${join(install, TOOLS_FILE)}; looked in ${candidates.join(' and ')}`,
    };
  }

  const repoSet = new Set(inRepo);
  const installedSet = new Set(installed);
  const onlyInRepo = inRepo.filter((name) => !installedSet.has(name));
  const onlyInstalled = installed.filter((name) => !repoSet.has(name));
  const repoVersion = versionAt(join(repo, 'package.json'));

  return {
    ok: true,
    repo,
    repoTarball: join('dist', tarball.name),
    repoVersion,
    repoVersionFromTgz,
    versionMismatch: repoVersion !== null && repoVersionFromTgz !== null && repoVersion !== repoVersionFromTgz,
    installedVersion: versionAt(join(install, 'package.json')),
    onlyInRepo,
    onlyInstalled,
    inSync: onlyInRepo.length === 0 && onlyInstalled.length === 0,
  };
}
