/**
 * One-line wall clock for the model, plus the fields behind the `now` tool.
 *
 * The kernel's `@deepseek-ai/dsh-time-context` injects three long lines at every
 * eligible step, and states both the UTC reading and the local one, which is
 * exactly the pair that used to be misread. This module keeps the same injection
 * mechanism (an extra user message appended to the pre-step decision, never a
 * system-prompt rewrite) but renders a single short line in local time, and
 * exposes the precise readings through the `now` tool instead of the transcript.
 *
 * Everything here is pure: the caller supplies the instant. That keeps the
 * format and the arithmetic testable without a Host or a fake clock.
 *
 * @module dsh-session-core/clock
 */

/** Weekday names indexed by `Date#getDay()` (0 = Sunday). */
const WEEKDAY_ZH = ['日', '一', '二', '三', '四', '五', '六'];

/** Hours a fixed offset can hold, matching the range `Date#getTimezoneOffset` reports. */
const MAX_OFFSET_MINUTES = 14 * 60;

/**
 * Validate a fixed UTC offset, in minutes east of UTC.
 * @param {unknown} offsetMinutes - candidate offset.
 * @returns {number} the offset.
 * @throws {RangeError} when the value is not a whole number of minutes a zone can hold.
 */
function assertOffset(offsetMinutes) {
  if (!Number.isInteger(offsetMinutes) || Math.abs(offsetMinutes) > MAX_OFFSET_MINUTES) {
    throw new RangeError(`clock: offsetMinutes must be an integer within ±${MAX_OFFSET_MINUTES}, got ${String(offsetMinutes)}`);
  }
  return offsetMinutes;
}

/**
 * The offset the running process is in, in minutes east of UTC.
 *
 * `getTimezoneOffset()` counts minutes *behind* UTC (Asia/Singapore is −480), so
 * the sign is flipped once here and never again.
 * @param {Date} date - instant whose offset is wanted; a fixed-offset zone ignores it.
 * @returns {number} minutes east of UTC.
 */
export function localOffsetMinutes(date) {
  return -date.getTimezoneOffset();
}

/**
 * Shift an instant into a fixed offset and read its calendar fields.
 * @param {number} epochMs - instant in milliseconds.
 * @param {number} offsetMinutes - minutes east of UTC.
 * @returns {{year: number, month: number, day: number, hour: number, minute: number, second: number, weekday: number}} fields.
 */
function wallClock(epochMs, offsetMinutes) {
  assertOffset(offsetMinutes);
  const shifted = new Date(epochMs + offsetMinutes * 60_000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    weekday: shifted.getUTCDay(),
  };
}

/** Two-digit zero padding. */
function pad(value, width = 2) {
  return String(value).padStart(width, '0');
}

/**
 * The weekday label used everywhere in this plugin: `周六`.
 * @param {number} weekday - `0..6`, 0 = Sunday.
 * @returns {string} the label.
 */
export function weekdayLabel(weekday) {
  const name = WEEKDAY_ZH[weekday];
  if (name === undefined) throw new RangeError(`clock: weekday must be 0..6, got ${String(weekday)}`);
  return `周${name}`;
}

/**
 * The single line injected into a turn: `现在 2026-11-28 16:14（周六）`.
 *
 * Deliberately carries no date-of-birth ISO stamp, no IANA zone name, no gap and
 * no second line — the whole point is that one glance answers "when is it now".
 * @param {number} epochMs - instant in milliseconds.
 * @param {number} offsetMinutes - minutes east of UTC.
 * @returns {string} the line, without a trailing newline.
 */
export function formatClockLine(epochMs, offsetMinutes) {
  const t = wallClock(epochMs, offsetMinutes);
  return `现在 ${t.year}-${pad(t.month)}-${pad(t.day)} ${pad(t.hour)}:${pad(t.minute)}（${weekdayLabel(t.weekday)}）`;
}

/**
 * Everything the `now` tool returns, for callers that need exact arithmetic.
 * @param {number} epochMs - instant in milliseconds.
 * @param {number} offsetMinutes - minutes east of UTC.
 * @returns {{local: string, offset: string, iso: string, weekday: string, epochMs: number}} readings.
 */
export function clockReadings(epochMs, offsetMinutes) {
  const t = wallClock(epochMs, offsetMinutes);
  const sign = offsetMinutes < 0 ? '-' : '+';
  const absolute = Math.abs(offsetMinutes);
  const offset = `${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
  const date = `${t.year}-${pad(t.month)}-${pad(t.day)}`;
  const time = `${pad(t.hour)}:${pad(t.minute)}:${pad(t.second)}`;
  return {
    local: `${date} ${time}`,
    offset,
    iso: `${date}T${time}${offset}`,
    weekday: weekdayLabel(t.weekday),
    epochMs,
  };
}
