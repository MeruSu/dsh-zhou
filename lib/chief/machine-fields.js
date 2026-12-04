/**
 * Machine-readable projection for the two preset tools.
 *
 * 2026-11-28 (lead, m11462 / f1cb386): a prose sentence is not a contract. The caller of
 * these tools is an LLM that only ever sees the rendered text, so the fields have to be IN
 * that text — one flat JSON object after the sentence — or "the tool returns fields" is
 * only true for a program that never exists. `message` carries the sentence itself.
 *
 * Kept in its own module so the field lists can be unit-tested without booting a Host:
 * `test\chief\machine-fields.test.mjs` asserts that every field promised to the caller is
 * actually projected, and that the tool output schemas agree with these lists.
 */

export const MACHINE_FIELDS = {
  mps_set_preset: [
    'ok', 'code', 'sessionId', 'title', 'from', 'to', 'channel', 'applied', 'dryRun',
    'noChange', 'effective', 'liveNow', 'recordChanged', 'seqBefore', 'seqAfter', 'backupPath', 'message',
  ],
  mps_remove: [
    'ok', 'code', 'sessionId', 'parentSessionId', 'dryRun', 'applied', 'alreadyRemoved',
    'neutralized', 'catalogEntries', 'backupPath', 'verified', 'message',
  ],
}

/** Flat, stable JSON object: every promised field appears, missing ones become null. */
export function projectFields(tool, value) {
  const fields = MACHINE_FIELDS[tool]
  if (fields === undefined) throw new Error(`unknown tool "${tool}"`)
  const out = {}
  for (const key of fields) {
    if (key === 'message') out.message = value?.message || value?.note || ''
    else out[key] = value?.[key] === undefined ? null : value[key]
  }
  return out
}
