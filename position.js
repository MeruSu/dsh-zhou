/**
 * `dsh-zhou/position` — the position subsystem as a root plugin entry.
 *
 * Everything lives under `lib/position/`; this file exists so `cordis.patch.yml`
 * can name the feature like every other one (`dsh-zhou/speak-host`,
 * `dsh-zhou/usage-host`, …). The four management tools are registered globally
 * by the module itself, so no Agent-scoped wiring is needed here.
 *
 * @module dsh-zhou/position
 */

export { apply, DEFAULT_CONFIG, inject, name } from './lib/position/index.js'
