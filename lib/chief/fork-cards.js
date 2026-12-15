/**
 * The takeover: make the native fork button produce a card-first child.
 *
 * `dsh-handoff-fork`'s own takeover seeds the child ledger with one
 * `user/message` whose `source.kind` is `'user'` (fork.js:54-59), so the Web UI
 * draws it as a chat bubble — the child looks as if the human typed the whole
 * hand-off. This variant keeps the artifact (the same `planFork` bytes, same
 * file) but creates a **blank** child instead of a seeded one, then injects the
 * branch notice and the artifact as agent-sourced cards through the very same
 * `agent/inbox/spliced` path `mps_new` already uses.
 *
 * Why not simply rewrite the seed's `source.kind`: `MessageSource` is a closed
 * union of known kinds in both the ledger schema and the client renderer, so an
 * unknown kind risks a child ledger the Host refuses to load. A blank child plus
 * inbox cards cannot corrupt anything, and it is the path already verified on a
 * real Host.
 *
 * Every exit is traced; any failure falls back to the original fork so the
 * button never dies.
 *
 * @module dsh-zhou/chief/fork-cards
 */

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { planFork } from 'dsh-handoff-fork/lib/fork.js';

import { presetFromSession } from './preset-read.js';
import { appendPresetFrame, lastSelectedPresetInLedger } from './preset-write.js';

/**
 * Which preset the child inherits.
 *
 * The parent's *current* preset is not the first frame's `agentPreset`: a
 * manager that ran `mps_set_preset` appended an `agent-preset/selected` event
 * and never rewrote the header, so the chief's own Session still says
 * `standard` in frame 0 while running as `chief`. Priority:
 *
 *   1. explicit (config) — an operator override wins;
 *   2. the parent's live Session (its own event list is authoritative);
 *   3. the parent ledger, walked backwards for the last selected event;
 *   4. whatever the planner read from the header;
 *   5. nothing → the Host's default preset.
 *
 * @param {{explicit?: string, session?: object, ledgerPath?: string, headerPreset?: string}} input
 *   the four sources, in priority order.
 * @returns {{preset: string, source: 'explicit'|'live'|'ledger'|'header'|'default'}} the choice.
 */
export function resolvePreset({ explicit, session, ledgerPath, headerPreset } = {}) {
  const clean = (value) => (typeof value === 'string' && value !== '' ? value : '');
  const override = clean(explicit);
  if (override !== '') return { preset: override, source: 'explicit' };
  const live = presetFromSession(session);
  if (live !== '') return { preset: live, source: 'live' };
  if (typeof ledgerPath === 'string' && ledgerPath !== '') {
    const read = lastSelectedPresetInLedger(ledgerPath);
    if (read.ok && read.preset !== '') return { preset: read.preset, source: 'ledger' };
  }
  const header = clean(headerPreset);
  if (header !== '') return { preset: header, source: 'header' };
  return { preset: '', source: 'default' };
}

/**
 * Build the card-first takeover.
 *
 * @param {object} options - wiring from the plugin.
 * @param {string} options.sessionsDir - `<DSH_HOME>/sessions`.
 * @param {string} options.artifactsDir - `<stateDir>/artifacts`.
 * @param {object} options.history - `History` instance.
 * @param {object} [options.config] - `{budget, tailBudget, lang}`.
 * @param {object} [options.logger] - logger with `info`/`warn`.
 * @param {(line: string) => void} [options.trace] - one-line diagnostics sink.
 * @param {(childId: string, messages: Array<{text: string, kind: string}>) => Promise<void>} options.inject
 *   injects the cards into the fresh child.
 * @param {(parentId: string) => Promise<string>} options.noticeOf - branch notice body.
 * @param {(sessionId: string) => object|undefined} [options.sessionOf] - look up the child's Session object.
 * @param {(session: object) => void} [options.flush] - durability checkpoint for that Session.
 * @param {() => Promise<Array<object>>} [options.workspaces] - the registry's workspace list, for the cwd fallback.
 * @param {(input: {sessionId: string, parent: string, preset: string}) => Promise<void>} [options.rosterTouch]
 *   records the child's lineage (`forkedFrom`), which is what makes `mps_expand` visible to it.
 * @returns {{install: Function, fork: Function, stats: object, disabledReason: Function}} the takeover.
 */
export function createCardFork(options) {
  const {
    sessionsDir,
    artifactsDir,
    history,
    config,
    logger,
    trace,
    inject,
    noticeOf,
    sessionOf,
    flush,
    workspaces,
    rosterTouch,
  } = options;
  const record = (line) => {
    try {
      trace?.(line);
    } catch {
      // Diagnostics only.
    }
  };
  const log = {
    info: (line) => logger?.info?.(`[meru-fork] ${line}`),
    warn: (line) => logger?.warn?.(`[meru-fork] ${line}`),
  };
  const stats = { state: 'idle', forks: 0, cards: 0, fallbacks: 0, lastReason: null, lastChild: null, lastPreset: '', lastPresetSource: null };

  function disabledReason() {
    const budget = Number(config?.budget ?? 0);
    if (!(budget > 0)) return 'budget is 0: hand-off is disabled, so fork falls back to the native copy';
    return null;
  }

  /** Fall back to the Host's own fork, recording why. */
  async function fallback(original, request, reason) {
    stats.fallbacks += 1;
    stats.lastReason = reason;
    record(`fallback: ${String(reason)}`);
    log.warn(`${reason}; falling back to the native fork for ${request?.sessionId}`);
    const value = await original(request);
    // The library's own fork seeds the child from the parent's *first frame*,
    // so a manager that was switched later would come back as its original
    // preset. Pin the current one on disk once the child exists.
    try {
      const childId = String(value?.sessionId ?? '');
      if (childId !== '') pinPresetOnDisk(childId, resolvePreset({ explicit: config?.preset, session: sessionOf?.(request?.sessionId), ledgerPath: locateParentLedger(request?.sessionId), headerPreset: undefined }).preset);
    } catch (error) {
      record(`the native child kept its seeded preset: ${messageOf(error)}`);
    }
    return value;
  }

  /** The parent's ledger file, found across project slugs (read-only). */
  function locateParentLedger(sessionId) {
    const id = String(sessionId ?? '');
    if (id === '') return '';
    let projects = [];
    try {
      projects = readdirSync(sessionsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(sessionsDir, d.name));
    } catch {
      return '';
    }
    for (const project of projects) {
      const file = join(project, id, 'session.v4.jsonl.zstd');
      if (existsSync(file)) return file;
    }
    return '';
  }

  /** Append `agent-preset/selected` to a child ledger so a seeded fork inherits too. */
  function pinPresetOnDisk(childId, preset) {
    if (typeof preset !== 'string' || preset === '') return;
    const file = locateParentLedger(childId);
    if (file === '') return;
    const result = appendPresetFrame({ filePath: file, preset });
    record(`native child ${childId}: inherited preset ${preset} (seq ${result.maxSeq})`);
    stats.lastPreset = preset;
    stats.lastPresetSource = 'ledger-pinned';
  }

  /** One fork through the card-first path when it can work. */
  async function runFork(service, original, request) {
    stats.forks += 1;
    record(`fork called for ${String(request?.sessionId ?? '(none)')}`);
    const off = disabledReason();
    if (off) return fallback(original, request, off);
    const started = Date.now();
    const parentId = String(request?.sessionId ?? '');
    let plan;
    try {
      plan = planFork({
        sessionsDir,
        artifactsDir,
        sessionId: parentId,
        budget: Number(config.budget),
        tailBudget: Number(config.tailBudget ?? 0),
        lang: config.lang,
      });
    } catch (error) {
      return fallback(original, request, `the hand-off could not be built: ${messageOf(error)}`);
    }
    try {
      if (typeof service?.create !== 'function') throw new Error('the controller exposes no create()');
      // A blank child, not a seeded one: the ledger stays a normal ledger, so
      // the Host can never mistake it for a corrupt seeded copy.
      const header = plan.header ?? {};
      // The child inherits the parent's *current* identity, not the one its
      // first frame recorded: a branch of a manager stays a manager.
      const choice = resolvePreset({
        explicit: config?.preset,
        session: sessionOf?.(parentId),
        ledgerPath: plan.srcPath,
        headerPreset: header.agentPreset,
      });
      const createRequest = {};
      if (header.cwd !== undefined) createRequest.cwd = header.cwd;
      if (choice.preset !== '') createRequest.agentPreset = choice.preset;
      record(`inherited preset: ${choice.preset === '' ? '(Host default)' : choice.preset} (from ${choice.source})`);
      const created = await service.create(createRequest);
      const childId = String(created?.sessionId ?? '');
      if (childId === '') throw new Error('the controller returned no Session id');
      const attached = await attachWorkspace({ service, header: { ...header, id: parentId }, childId, workspaces, record });
      const notice = await noticeOf(parentId);
      await inject(childId, [
        { text: notice, kind: 'handoff-branch-notice' },
        { text: plan.seed, kind: 'handoff-artifact' },
      ]);
      history?.add?.({
        child: childId,
        parent: parentId,
        mode: 'cards',
        artifact: plan.artifact.path,
        artifactSha256: plan.artifact.sha256,
        budget: plan.artifact.budget,
        etokens: plan.artifact.tokens,
        tail: plan.tail,
        tokens: plan.tokens,
        seedSha256: plan.seedSha256,
        title: null,
        preset: choice.preset,
        presetSource: choice.source,
      });
      if (typeof rosterTouch === 'function') {
        try {
          await rosterTouch({ sessionId: childId, parent: parentId, preset: choice.preset });
        } catch (error) {
          record(`the child's lineage was not recorded: ${messageOf(error)}`);
        }
      }
      stats.cards += 1;
      stats.lastReason = null;
      stats.lastChild = childId;
      stats.lastPreset = choice.preset;
      stats.lastPresetSource = choice.source;
      log.info(`fork ${parentId} → ${childId} by cards (preset ${choice.preset === '' ? '(Host default)' : choice.preset} from ${choice.source}; ${plan.tokens.total} tok = artifact ${plan.tokens.artifact} + tail ${plan.tokens.tail}; ${attached ? 'workspace attached' : 'workspace not attached'}; ${Date.now() - started} ms)`);
      return { sessionId: childId };
    } catch (error) {
      return fallback(original, request, `the card child could not be created: ${messageOf(error)}`);
    }
  }

  /** Install on the live service; returns an uninstaller. */
  function install(ctxOrService) {
    let service = ctxOrService;
    if (service && typeof service.get === 'function' && typeof service.fork !== 'function') {
      service = service.get('sessionController', false);
    }
    if (!service || typeof service.fork !== 'function') throw new Error('meru-fork: the Host mounts no sessionController.fork');
    const original = service.fork.bind(service);
    const wrapped = async function fork(request) {
      try {
        return await runFork(service, original, request);
      } catch (error) {
        log.warn(`the wrapper itself failed (${messageOf(error)}); using the native fork`);
        return original(request);
      }
    };
    const own = (target) =>
      Object.defineProperty(target, 'fork', { value: wrapped, writable: true, configurable: true, enumerable: false });
    // 0.3 hands the Web UI its own handle on the controller, and that handle may
    // be a scoped instance rather than this one. Patch the class prototype as
    // well as the instance so every accessor, however it was obtained, lands on
    // the wrapper.
    const proto = Object.getPrototypeOf(service);
    const layers = [];
    try {
      own(service);
      layers.push('instance');
    } catch {
      // A frozen instance is survivable when the prototype still takes the patch.
    }
    if (proto !== null && typeof proto === 'object') {
      try {
        own(proto);
        layers.push('prototype');
      } catch {
        // Nothing else to patch.
      }
    }
    if (layers.length === 0) throw new Error('meru-fork: sessionController.fork is not writable');
    const uninstall = () => {
      if (service.fork === wrapped) {
        Object.defineProperty(service, 'fork', { value: original, writable: true, configurable: true, enumerable: false });
      }
      if (proto !== null && typeof proto === 'object' && proto.fork === wrapped) {
        Object.defineProperty(proto, 'fork', { value: original, writable: true, configurable: true, enumerable: false });
      }
      stats.state = 'uninstalled';
    };
    stats.state = 'installed';
    record(`installed on sessionController.fork (${layers.join('+')})`);
    Object.defineProperty(service, '__meruForkCards', { value: { stats, uninstall, original }, configurable: true });
    log.info('native fork takeover installed (sessionController.fork, card-first)');
    return uninstall;
  }

  return { install, fork: runFork, stats, disabledReason };
}

/**
 * Put the new child into the workspace that owns the parent's directory.
 *
 * `service.forkWorkspace(header)` looks the **parent** up by
 * `workspace.sessionIds.includes(header.id)`
 * (`dsh-api-session-controller/lib/index.js:1089-1098`) — handing it the child's
 * id never matches, which is why the attach silently stopped happening. If that
 * lookup still comes back empty (the parent is live but not yet persisted into a
 * workspace row), fall back to matching `rootPath` against `header.cwd`, and if
 * even that fails say so instead of skipping in silence.
 *
 * @param {object} args - `{service, header, childId, workspaces, record}`.
 * @returns {Promise<boolean>} whether a workspace took the child.
 */
async function attachWorkspace({ service, header, childId, workspaces, record }) {
  try {
    if (typeof service?.forkWorkspace === 'function') {
      const workspace = await service.forkWorkspace(header);
      if (workspace !== undefined && workspace !== null && typeof workspace.attachSession === 'function') {
        await workspace.attachSession(childId);
        return true;
      }
    }
  } catch (error) {
    record(`workspace attach via forkWorkspace failed: ${messageOf(error)}`);
  }
  const cwd = header?.cwd;
  try {
    const list = await workspaces?.();
    const hit = (Array.isArray(list) ? list : []).find(
      (row) => row !== null && typeof row === 'object' && typeof row.attachSession === 'function' && samePath(row.rootPath, cwd),
    );
    if (hit !== undefined) {
      await hit.attachSession(childId);
      return true;
    }
  } catch (error) {
    record(`workspace lookup by cwd failed: ${messageOf(error)}`);
  }
  record(`attach skipped: no workspace owns cwd=${String(cwd)}`);
  return false;
}

/** Compare two paths the way Windows means them (case- and separator-insensitive). */
function samePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || left === '' || right === '') return false;
  const norm = (value) => value.replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase();
  return norm(left) === norm(right);
}

/** Short error text. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
