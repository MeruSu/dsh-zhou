import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs"
import { zstdDecompressSync } from "node:zlib"
/**
 * The one reader for "which preset is this Session actually running as".
 *
 * `header.agentPreset` records only what a Session was *created* with. A
 * manager can switch the preset later — `mps_set_preset` appends one
 * `agent-preset/selected` event and never rewrites the header — so a Session
 * whose first frame says `standard` can be running as `chief` right now. The
 * chief's own Session on this machine is exactly that shape.
 *
 * Every caller (tool gating, roster, fork inheritance) must ask this module
 * instead of re-deriving the rule; three slightly different readers is how the
 * ask-routing bug happened the first time.
 *
 * @module dsh-zhou/chief/preset-read
 */

/** The event that records a preset switch. */
export const PRESET_EVENT = 'agent-preset/selected';

/**
 * The last preset selected in an event list (`''` when none).
 *
 * @param {Array<{type?: string, data?: {agentPreset?: unknown}}>} events - ledger events in order.
 * @returns {string} the preset id, or `''`.
 */
export function lastSelectedPreset(events) {
  if (!Array.isArray(events)) return '';
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== PRESET_EVENT) continue;
    const id = event.data?.agentPreset;
    if (typeof id === 'string' && id !== '') return id;
  }
  return '';
}

/**
 * The preset a live Session object is running as: last selected event first,
 * then the header it was created with.
 *
 * @param {object} [session] - a Session (anything exposing `snapshotEvents()`/`header`).
 * @returns {string} the preset id, or `''` when the Session says nothing.
 */
export function presetFromSession(session) {
  let events;
  try {
    events = session?.snapshotEvents?.();
  } catch {
    events = undefined;
  }
  const selected = lastSelectedPreset(events);
  if (selected !== '') return selected;
  const header = session?.header?.agentPreset;
  return typeof header === 'string' ? header : '';
}

/** How much of a ledger's tail is scanned before giving up on the event. */
const TAIL_BYTES = 512 * 1024;
/** zstd frame magic: the only reliable way to find frame starts. */
const FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
/** file -> { stamp, preset }: `mps_list` asks once per row per call. */
const ledgerPresetCache = new Map();

/**
 * The last preset recorded in a ledger file, read from its tail.
 *
 * Only complete frames that start inside the scanned window are decoded, and a
 * truncated frame never throws -- the loop simply moves to the previous magic.
 *
 * @param {string} file - session.v4.jsonl.zstd path.
 * @returns {string} the preset id, or "" when the ledger holds no such event.
 */
export function presetFromLedgerFile(file) {
  if (typeof file !== "string" || file === "") return "";
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return "";
  }
  const stamp = stat.size + ":" + stat.mtimeMs;
  const hit = ledgerPresetCache.get(file);
  if (hit !== undefined && hit.stamp === stamp) return hit.preset;
  const length = Math.min(stat.size, TAIL_BYTES);
  let buffer;
  try {
    const fd = openSync(file, "r");
    try {
      buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, stat.size - length);
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
  let found = "";
  let at = buffer.length;
  for (let guard = 0; guard < 64; guard += 1) {
    at = buffer.lastIndexOf(FRAME_MAGIC, at - 1);
    if (at === -1) break;
    let text;
    try {
      text = zstdDecompressSync(buffer.subarray(at)).toString("utf8");
    } catch {
      continue;
    }
    const lines = text.split("\n");
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index].trim();
      if (line === "") continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      const id = event?.type === PRESET_EVENT ? event?.data?.agentPreset : undefined;
      if (typeof id === "string" && id !== "") {
        found = id;
        break;
      }
    }
    if (found !== "") break;
  }
  ledgerPresetCache.set(file, { stamp, preset: found });
  return found;
}

/**
 * The preset the projection cache last wrote for a Session.
 *
 * @param {string} file - storages/session_projcache/sessions/<id>.json.
 * @returns {string} the preset id, or "".
 */
export function presetFromProjcache(file) {
  if (typeof file !== "string" || file === "") return "";
  try {
    const doc = JSON.parse(readFileSync(file, "utf8"));
    const value = doc?.record?.rows?.agentPreset?.val ?? doc?.rows?.agentPreset?.val;
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

/**
 * The preset a Session is actually composed with, in the only order that works.
 *
 * A live Session keeps the preset it was created with, and its in-memory events
 * are frozen at load: `mps_set_preset` could change a Session once and then
 * report noChange forever, because it could not see its own write (2026-11-30).
 * So the ledger wins, the projection cache is second, and the live header is
 * only a fallback for a Session that has no files yet.
 *
 * @param {{sessionId?: string, ledgerPath?: string, projcachePath?: string, liveHeaderPreset?: string}} [input] - where to look.
 * @returns {{preset: string, source: "ledger"|"projcache"|"header"|"none"}} the answer and where it came from.
 */
export function resolveCurrentPreset(input = {}) {
  const ledgerPath = typeof input.ledgerPath === "string" ? input.ledgerPath : "";
  const projcachePath = typeof input.projcachePath === "string" ? input.projcachePath : "";
  const liveHeaderPreset = typeof input.liveHeaderPreset === "string" ? input.liveHeaderPreset : "";
  const fromLedger = presetFromLedgerFile(ledgerPath);
  if (fromLedger !== "") return { preset: fromLedger, source: "ledger" };
  const fromCache = presetFromProjcache(projcachePath);
  if (fromCache !== "") return { preset: fromCache, source: "projcache" };
  if (liveHeaderPreset !== "") return { preset: liveHeaderPreset, source: "header" };
  return { preset: "", source: "none" };
}