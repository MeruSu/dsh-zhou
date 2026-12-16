/**
 * `dsh-zhou/cot-injector` — Chain-of-Thought (CoT) step-level context injector,
 * safe single-rule management tool (`cot_rule_manage`), and dashboard HTTP API.
 *
 * Everything lives under `lib/cot-injector/`; default rules & stats live in
 * `<DSH_HOME>/dsh-zhou/cot-injector/`.
 *
 * @module dsh-zhou/cot-injector
 */

export { apply, inject, name } from './lib/cot-injector/index.js'
