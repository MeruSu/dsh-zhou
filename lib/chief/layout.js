/**
 * session-layout — the display ruler for levels, kept outside the package.
 *
 * `rootLevel` used to come only from the plugin config, which lives in
 * `cordis.patch.yml` *inside the package*: a preference kept there is erased by
 * the next `npm install` of the plugin. 3.1.0 moved the preference to
 * `<DSH_HOME>/storages/session-layout.json`, the same place the rest of the
 * plugin keeps user-edited state:
 *
 *   { "rootLevel": 3, "leaderPattern": "lead" }
 *
 * Precedence is file > preset config > default 3. A broken file is a warning,
 * never a failed start, and the Session's numbering falls back to the configured
 * value.
 *
 * 3.9.1 reads the file **once per caller** and hands back one object carrying
 * both settings (`resolveLayout`). Before this, `core.js` and `graph-host.js`
 * each read the same small file twice per list — half a dozen syscalls per
 * call — and the two reads could even disagree if the file was edited between
 * them. One read, one answer, one warning.
 *
 * The number is a *display* ruler (`level = rootLevel + ancestorDepth`). It
 * decides nothing about visibility unless someone sets
 * `listVisibility: 'hierarchy'`, and it never limits who may send to whom.
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { clampRootLevel, MAX_ROOT_LEVEL, MIN_ROOT_LEVEL } from './tree.js';

/** The pattern a tree root is matched against when nothing says otherwise. */
export const DEFAULT_LEADER_PATTERN = 'lead';

/** `<DSH_HOME>`, resolved the same way core.js, tools.js and memo.js resolve it. */
export function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh');
}

/** `<DSH_HOME>/storages/session-layout.json`. */
export function layoutPath(home = dshHome()) {
  return join(home, 'storages', 'session-layout.json');
}

/**
 * Read the layout file once and describe both settings it may carry.
 *
 * Never throws. Every reason is spelled separately so a warning can name the
 * real problem: a file that cannot be read, a file that is not JSON, a file
 * that is not an object, a `rootLevel` that is not a usable integer, a
 * `leaderPattern` that is not a usable pattern.
 *
 * @param {string} [file] - the file to read (default `<DSH_HOME>/storages/session-layout.json`).
 * @returns {{ ok: boolean, reasons: string[], path: string, rootLevel: number|null, leaderPattern: string|null }}
 *   `ok` is false only when the file itself is unusable; the individual
 *   `*Level`/`Pattern` values are null when that one key is absent or bad.
 */
export function readLayout(file = layoutPath()) {
  const reasons = [];
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    const reason = error?.code === 'ENOENT' ? 'missing' : 'read';
    return { ok: false, reasons: [reason], path: file, rootLevel: null, leaderPattern: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reasons: ['parse'], path: file, rootLevel: null, leaderPattern: null };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reasons: ['shape'], path: file, rootLevel: null, leaderPattern: null };
  }
  let rootLevel = null;
  const rawLevel = parsed.rootLevel;
  if (rawLevel !== undefined) {
    if (typeof rawLevel === 'number' && Number.isInteger(rawLevel) && rawLevel >= MIN_ROOT_LEVEL && rawLevel <= MAX_ROOT_LEVEL) {
      rootLevel = rawLevel;
    } else {
      reasons.push('invalid:rootLevel');
    }
  }
  let leaderPattern = null;
  const rawPattern = parsed.leaderPattern;
  if (rawPattern !== undefined) {
    if (typeof rawPattern !== 'string' || rawPattern.trim() === '') {
      reasons.push('invalid:leaderPattern');
    } else if (!isUsablePattern(rawPattern)) {
      reasons.push('invalid:leaderPattern');
    } else {
      leaderPattern = rawPattern;
    }
  }
  return { ok: true, reasons, path: file, rootLevel, leaderPattern };
}

/**
 * Whether a string compiles as a regular expression (3.9.1).
 * @param {string} value - the candidate pattern.
 * @returns {boolean} true when `new RegExp(value, 'iu')` succeeds.
 */
function isUsablePattern(value) {
  try {
    new RegExp(value, 'iu');
    return true;
  } catch {
    return false;
  }
}

/**
 * The effective `rootLevel`: the layout file wins, then the preset config, then
 * the built-in default (3).
 *
 * @param {object} options - what to read.
 * @param {number} [options.config] - `config.rootLevel` from the preset block.
 * @param {string} [options.file] - the layout file (tests point this at a temp dir).
 * @param {object} [options.layout] - an already-read {@link readLayout} result, to avoid a second read.
 * @returns {{ rootLevel: number, source: string, path: string, note: string }}
 *   `source` is `session-layout.json`, `config` or `default`; `note` is the
 *   warning to log when the file was present but unusable.
 */
export function effectiveRootLevel({ config, file, layout } = {}) {
  const read = layout ?? readLayout(file);
  const path = read.path;
  if (typeof read.rootLevel === 'number') {
    return { rootLevel: read.rootLevel, source: 'session-layout.json', path, note: '' };
  }
  const configured = clampRootLevel(config);
  const named = typeof config === 'number' && Number.isInteger(config)
    && config >= MIN_ROOT_LEVEL && config <= MAX_ROOT_LEVEL;
  const source = named ? 'config' : 'default';
  const broken = read.ok === false && read.reasons.every((reason) => reason !== 'missing');
  const note = broken
    ? `meru-preset: ${path} is unusable (${read.reasons.join(', ')}); falling back to the preset config (rootLevel ${configured})`
    : (read.reasons.includes('invalid:rootLevel')
      ? `meru-preset: ${path} asks for an unusable rootLevel; falling back to the preset config (rootLevel ${configured})`
      : '');
  return { rootLevel: configured, source, path, note };
}

/**
 * Read the `leaderPattern` out of the layout file.
 *
 * A tree root whose sessionId **or title** matches this pattern is numbered 1
 * instead of `rootLevel` — the four `*-lead` Sessions in this home are the
 * reason: they are roots of their own trees and were asked to read 1.
 *
 * @param {string} [file] - the layout file.
 * @param {object} [layout] - an already-read {@link readLayout} result, to avoid a second read.
 * @returns {{ pattern: string, regex: RegExp, ok: boolean, reason: string }}
 *   `reason` is `missing` when there is no file, `invalid` when the value is not
 *   a usable pattern, `''` when it came from the file.
 */
export function readLeaderPattern(file = layoutPath(), layout) {
  const read = layout ?? readLayout(file);
  if (typeof read.leaderPattern === 'string') {
    return { pattern: read.leaderPattern, regex: new RegExp(read.leaderPattern, 'iu'), ok: true, reason: '' };
  }
  const base = { pattern: DEFAULT_LEADER_PATTERN, regex: new RegExp(DEFAULT_LEADER_PATTERN, 'iu'), ok: true, reason: 'missing' };
  if (read.ok === false) return { ...base, reason: read.reasons[0] ?? 'missing' };
  if (read.reasons.includes('invalid:leaderPattern')) return { ...base, reason: 'invalid' };
  return base;
}

/**
 * A root matches when its id **or** its title does (case-insensitive). Wrapped so
 * a caller can pass a plain predicate into `tree.js` without knowing the shape.
 */
export function leaderMatcher(regex) {
  const source = regex instanceof RegExp ? regex : new RegExp(String(regex ?? DEFAULT_LEADER_PATTERN), 'iu');
  return (id, title) => source.test(String(id ?? '')) || source.test(String(title ?? ''));
}

/**
 * Everything a level calculation needs, from **one** read of the layout file (3.9.1).
 *
 * This is the entry point callers should use: the numbers, the pattern, the
 * predicate and the warnings all come from the same snapshot of the file, so a
 * half-saved edit can never make the ruler disagree with itself.
 *
 * @param {object} [options] - what to read.
 * @param {number} [options.config] - `config.rootLevel`.
 * @param {string} [options.file] - the layout file.
 * @param {() => object} [options.read] - the reader, injectable so a test can count reads.
 * @returns {{ rootLevel: number, source: string, path: string, leaderPattern: string,
 *   matchLeader: (id: string, title: string) => boolean, warnings: string[] }}
 *   `warnings` are one-line messages for the Host log; empty when all is well.
 */
export function resolveLayout({ config, file, read: readImpl = readLayout } = {}) {
  const read = readImpl(file);
  const level = effectiveRootLevel({ config, file, layout: read });
  const pattern = readLeaderPattern(file, read);
  const warnings = [];
  if (level.note !== '') warnings.push(level.note);
  if (pattern.reason !== '' && pattern.reason !== 'missing') {
    warnings.push(
      `meru-preset: ${read.path} has an unusable leaderPattern (${pattern.reason}); matching the literal "${DEFAULT_LEADER_PATTERN}" instead`,
    );
  }
  return {
    rootLevel: level.rootLevel,
    source: level.source,
    path: level.path,
    leaderPattern: pattern.pattern,
    matchLeader: leaderMatcher(pattern.regex),
    warnings,
  };
}
