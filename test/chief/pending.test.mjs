/**
 * Tests for `mps_info.pending`: what the working copy has that the installed
 * package does not, and the reverse.
 *
 * The point is a diff, not a dump: `onlyInRepo` must name exactly the tools the
 * repo tarball adds, `onlyInstalled` exactly the ones a rollback left behind,
 * and a missing tree/tarball/install must degrade to a reason, never throw.
 *
 * Every fixture is built in a temp dir: a real `.tgz` (built with node:zlib and
 * a hand-written ustar header) so `pending` walks the same code path it will in
 * production, and a fake install with its own `tools.js`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

import {
  describePending,
  newestTarball,
  readTarEntry,
  toolNamesFromSource,
} from '../../lib/chief/pending.js';

/** Build one ustar header + body for a regular file. */
function tarHeader(name, size) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'utf8'); // mode
  header.write('0000000\0', 108, 8, 'utf8'); // uid
  header.write('0000000\0', 116, 8, 'utf8'); // gid
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8'); // size
  header.write('00000000000\0', 136, 12, 'utf8'); // mtime
  header.write('        ', 148, 8, 'utf8'); // checksum placeholder
  header.write('0', 156, 1, 'utf8'); // type: regular file
  header.write('ustar\0', 257, 6, 'utf8');
  header.write('00', 263, 2, 'utf8');
  // Checksum: sum of all bytes with the checksum field as spaces.
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8');
  return header;
}

/** A `.tgz` buffer holding two entries: tools.js and package.json. */
function makeTgz(toolsText, pkgVersion) {
  const entries = [
    ['package/lib/chief/tools.js', Buffer.from(toolsText, 'utf8')],
    ['package/package.json', Buffer.from(JSON.stringify({ name: 'dsh-zhou', version: pkgVersion }), 'utf8')],
  ];
  const parts = [];
  for (const [name, body] of entries) {
    const header = tarHeader(name, body.length);
    const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512);
    body.copy(padded);
    parts.push(header, padded);
  }
  parts.push(Buffer.alloc(1024)); // two zero blocks end the archive
  return gzipSync(Buffer.concat(parts));
}

/** A tools.js body that registers exactly these mps_ names. */
function toolsSource(names) {
  return names.map((n) => `  ctx.tools.register(defineTool({ name: '${n}', parameters: {} }));`).join('\n');
}

/**
 * Create a temp repo + install fixture, return their roots and a cleanup fn.
 * `tgzVersion` defaults to `repoVersion`; pass it explicitly to simulate a
 * stale tarball whose baked version differs from the source package.json.
 */
function fixture({ repoVersion = '1.10.0', tgzVersion = undefined, installedVersion = '1.9.0', repoTools, installedTools, withTarball = true }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-'));
  const repo = path.join(root, 'repo');
  const install = path.join(root, 'install');
  fs.mkdirSync(path.join(repo, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(install, 'lib', 'chief'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'dsh-zhou', version: repoVersion }));
  fs.writeFileSync(path.join(install, 'package.json'), JSON.stringify({ name: 'dsh-zhou', version: installedVersion }));
  if (repoTools !== undefined) {
    fs.writeFileSync(path.join(install, 'lib', 'chief', 'tools.js'), toolsSource(installedTools));
    if (withTarball) {
      fs.writeFileSync(
        path.join(repo, 'dist', `dsh-zhou-${repoVersion}.tgz`),
        makeTgz(toolsSource(repoTools), tgzVersion ?? repoVersion),
      );
    }
  }
  return { root, repo, install, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('readTarEntry pulls one file out of a gzipped ustar archive', () => {
  const gz = makeTgz("name: 'mps_list'", '1.0.0');
  assert.equal(readTarEntry(gz, 'package/lib/chief/tools.js'), "name: 'mps_list'");
  assert.match(readTarEntry(gz, 'package/package.json'), /"version":"1\.0\.0"/);
  assert.equal(readTarEntry(gz, 'package/other.js'), undefined);
  assert.equal(readTarEntry(Buffer.from('not gzip'), 'x'), undefined);
});

test('toolNamesFromSource reads only mps_ tool registrations', () => {
  const src = "name: 'mps_list'\nname: 'mps_bogus_Upper'\nname: \"mps_send\"\nother: 'mps_notatool'";
  // mps_bogus_Upper has an uppercase letter (not a real tool name), and
  // `other:` is not a registration; only the lowercase mps_ names count.
  assert.deepEqual(toolNamesFromSource(src), ['mps_list', 'mps_send']);
});

test('toolNamesFromSource skips a name with an uppercase letter', () => {
  assert.deepEqual(toolNamesFromSource("name: 'mps_Bogus'"), []);
});

test('onlyInRepo names the tool the working copy adds', () => {
  const fx = fixture({
    repoTools: ['mps_list', 'mps_info', 'mps_pending_demo'],
    installedTools: ['mps_list', 'mps_info'],
  });
  try {
    const pending = describePending({ repo: fx.repo, installedRoot: fx.install });
    assert.equal(pending.ok, true);
    assert.deepEqual(pending.onlyInRepo, ['mps_pending_demo']);
    assert.deepEqual(pending.onlyInstalled, []);
    assert.equal(pending.inSync, false);
    assert.equal(pending.repoVersion, '1.10.0');
    assert.equal(pending.installedVersion, '1.9.0');
  } finally {
    fx.cleanup();
  }
});

test('onlyInstalled names a tool a rollback left in the install', () => {
  const fx = fixture({
    repoTools: ['mps_list', 'mps_info'],
    installedTools: ['mps_list', 'mps_info', 'mps_removed_demo'],
  });
  try {
    const pending = describePending({ repo: fx.repo, installedRoot: fx.install });
    assert.equal(pending.ok, true);
    assert.deepEqual(pending.onlyInRepo, []);
    assert.deepEqual(pending.onlyInstalled, ['mps_removed_demo']);
    assert.equal(pending.inSync, false);
  } finally {
    fx.cleanup();
  }
});

test('a tarball missing from dist is null-with-reason, never a throw', () => {
  const fx = fixture({
    repoTools: ['mps_list'],
    installedTools: ['mps_list'],
    withTarball: false,
  });
  try {
    const pending = describePending({ repo: fx.repo, installedRoot: fx.install });
    assert.equal(pending.ok, false);
    assert.match(pending.reason, /no dsh-zhou-\*\.tgz/);
  } finally {
    fx.cleanup();
  }
});

test('a missing working copy is null-with-reason', () => {
  const pending = describePending({ repo: path.join(os.tmpdir(), 'pending-does-not-exist-xyz'), installedRoot: os.tmpdir() });
  assert.equal(pending.ok, false);
  assert.match(pending.reason, /working copy not found/);
});

test('an unreadable install is null-with-reason, not "everything is only in repo"', () => {
  const fx = fixture({ repoTools: ['mps_list'], installedTools: ['mps_list'] });
  try {
    fs.rmSync(path.join(fx.install, 'lib', 'chief', 'tools.js'));
    const pending = describePending({ repo: fx.repo, installedRoot: fx.install });
    assert.equal(pending.ok, false);
    assert.match(pending.reason, /installed package not readable/);
  } finally {
    fx.cleanup();
  }
});

test('when both sides match, inSync is true and both diffs are empty', () => {  const fx = fixture({
    repoTools: ['mps_list', 'mps_info', 'mps_send'],
    installedTools: ['mps_list', 'mps_info', 'mps_send'],
  });
  try {
    const pending = describePending({ repo: fx.repo, installedRoot: fx.install });
    assert.equal(pending.ok, true);
    assert.equal(pending.inSync, true);
    assert.deepEqual(pending.onlyInRepo, []);
    assert.deepEqual(pending.onlyInstalled, []);
    assert.equal(pending.repoVersionFromTgz, '1.10.0');
    assert.equal(pending.versionMismatch, false);
  } finally {
    fx.cleanup();
  }
});

test('a tarball whose baked version differs from source flags versionMismatch', () => {
  const fx = fixture({
    repoVersion: '1.11.0',
    tgzVersion: '1.10.0', // the pack is stale compared to the source tree
    repoTools: ['mps_list'],
    installedTools: ['mps_list'],
  });
  try {
    const pending = describePending({ repo: fx.repo, installedRoot: fx.install });
    assert.equal(pending.ok, true);
    assert.equal(pending.repoVersion, '1.11.0');
    assert.equal(pending.repoVersionFromTgz, '1.10.0');
    assert.equal(pending.versionMismatch, true);
    // Tool sets still match, so inSync alone would have hidden this drift.
    assert.equal(pending.inSync, true);
  } finally {
    fx.cleanup();
  }
});

// 3.17.0 renamed the package to `dsh-zhou`. A machine that upgraded from the old
// name still has `dsh-meru-preset-*.tgz` in dist and `node_modules/dsh-meru-preset`
// installed; both spellings must keep working, with the new one winning ties.

test('a tarball still named dsh-meru-preset is found, so an upgrade does not look empty', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-old-'));
  try {
    const dist = path.join(root, 'dist');
    fs.mkdirSync(dist, { recursive: true });
    fs.writeFileSync(path.join(dist, 'dsh-meru-preset-3.16.0.tgz'), makeTgz(toolsSource(['mps_list']), '3.16.0'));
    const found = newestTarball(root);
    assert.equal(found?.name, 'dsh-meru-preset-3.16.0.tgz');
    assert.equal(found?.path, path.join(dist, 'dsh-meru-preset-3.16.0.tgz'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('when both names ship the same version, the dsh-zhou tarball wins', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-tie-'));
  try {
    const dist = path.join(root, 'dist');
    fs.mkdirSync(dist, { recursive: true });
    fs.writeFileSync(path.join(dist, 'dsh-zhou-3.17.0.tgz'), makeTgz(toolsSource(['mps_new']), '3.17.0'));
    fs.writeFileSync(path.join(dist, 'dsh-meru-preset-3.17.0.tgz'), makeTgz(toolsSource(['mps_old']), '3.17.0'));
    assert.equal(newestTarball(root)?.name, 'dsh-zhou-3.17.0.tgz', 'the rename cannot be masked by a stale old-name build');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the install falls back to node_modules/dsh-meru-preset when that is all there is', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-home-'));
  const fx = fixture({ repoVersion: '3.17.0', repoTools: ['mps_list'], installedTools: ['mps_list'] });
  const previous = process.env.DSH_HOME;
  try {
    process.env.DSH_HOME = home;
    const legacy = path.join(home, 'profiles', 'desktop', 'node_modules', 'dsh-meru-preset');
    fs.cpSync(fx.install, legacy, { recursive: true });
    const pending = describePending({ repo: fx.repo });
    assert.equal(pending.ok, true, pending.reason);
    assert.equal(pending.installedVersion, '1.9.0');
    assert.equal(pending.inSync, true);
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    fx.cleanup();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('when both installs exist, dsh-zhou is the one read', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-home-'));
  const fx = fixture({ repoVersion: '3.17.0', repoTools: ['mps_list', 'mps_new'], installedTools: ['mps_list'] });
  const previous = process.env.DSH_HOME;
  try {
    process.env.DSH_HOME = home;
    const nodeModules = path.join(home, 'profiles', 'desktop', 'node_modules');
    fs.mkdirSync(nodeModules, { recursive: true });
    fs.cpSync(fx.install, path.join(nodeModules, 'dsh-meru-preset'), { recursive: true });
    // The new-name copy is deliberately richer: if the old one were read, the
    // diff would be empty.
    fs.cpSync(fx.install, path.join(nodeModules, 'dsh-zhou'), { recursive: true });
    fs.writeFileSync(
      path.join(nodeModules, 'dsh-zhou', 'lib', 'chief', 'tools.js'),
      toolsSource(['mps_list', 'mps_new']),
    );
    const pending = describePending({ repo: fx.repo });
    assert.equal(pending.ok, true, pending.reason);
    assert.deepEqual(pending.onlyInRepo, [], 'the new-name install already has mps_new');
    assert.deepEqual(pending.onlyInstalled, []);
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    fx.cleanup();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

