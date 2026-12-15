/**
 * Hand-off fork integration for the chief preset.
 *
 * The `dsh-handoff-fork` package is used as a library: its takeover wraps the
 * Host's `sessionController.fork` so a fork produces a hand-off child (artifact
 * plus a budget-sized verbatim tail) instead of a full ledger copy. None of its
 * tools are registered and it never mounts itself.
 *
 * Two entry points back the `mps_new` and `mps_expand` tools:
 *  - {@link openSession} creates a blank Session, or forks one through the
 *    takeover, waits for it to become live, then injects the branch notice and
 *    the caller's message as agent-sourced cards.
 *  - {@link expandEvents} resolves an `[evt a–b]` pointer back to the original
 *    events of a stored ledger.
 *
 * {@link installSubagentNotice} gives every blank subagent two agent-sourced
 * cards before the caller's prompt: who it is (and that it is not a branch),
 * and the parent's hand-off summary.
 *
 * @module dsh-zhou/chief/handoff
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { createCardFork } from './fork-cards.js';
import { ARTIFACT_MAX_BYTES, CAP_LABEL, elideTurns } from './history-budget.js';
import { buildArtifact } from 'dsh-handoff-fork/lib/artifact.js';
import { History } from 'dsh-handoff-fork/lib/history.js';
import { privateRoot } from 'dsh-handoff-fork/lib/paths.js';
import { createEngine } from 'dsh-handoff-fork/lib/engine.js';

/** The service this module installed the takeover on; one installation per service. */
let installedFor = undefined;

/** The Context whose late `internal/service` listener is already registered. */
let lateFor = undefined;

/** Reusable file-level engine, keyed by `<home>|<stateDir>`. */
let engineCache = undefined;

/** The budget and language the installed takeover builds its artifacts with. */
let forkSettings = { budget: 85000, lang: 'zh' };

/**
 * Build the hand-off artifact for one Session — the single source both the fork
 * path and the subagent history card take their bytes from.
 *
 * `engine.build` is the same `buildArtifact` call the takeover's `planFork`
 * makes (fork.js:127-133): same source ledger, same budget, same language, same
 * `<sessionId>.<tokens>.md` bytes under `<DSH_HOME>/handoff-fork/artifacts`.
 *
 * @param {object} core - the chief core (`home` names the DSH home).
 * @param {string} sessionId - the Session whose ledger is summarised.
 * @param {{budget?: number, lang?: string}} [options] - overrides.
 * @returns {object} the engine's build result, including `markdown`.
 */
export function buildHandoffArtifact(core, sessionId, options = {}) {
  const engine = engineFor(core);
  const budget = Number.isFinite(options?.budget) ? options.budget : forkSettings.budget;
  const lang = typeof options?.lang === 'string' ? options.lang : forkSettings.lang;
  try {
    return engine.build({ sessionId, budget, lang });
  } catch (error) {
    // A read-only DSH home cannot take the artifact file; the bytes are still
    // the same builder's output, so hand them over without persisting.
    const src = engine.read(sessionId);
    const artifact = buildArtifact(src, { budget, lang });
    return {
      sessionId: src.sessionId ?? sessionId,
      artifactPath: undefined,
      artifactSha256: createHash('sha256').update(artifact.markdown).digest('hex'),
      markdown: artifact.markdown,
      estTokens: artifact.tokens,
      budget,
      fits: artifact.fits,
      tight: artifact.tight,
      turns: artifact.turns,
      sourcePath: src.path,
      persisted: false,
      reason: detail(error),
    };
  }
}

/**
 * Mount the hand-off takeover on the Host's session controller.
 *
 * Failure is never fatal: the preset keeps loading and only a warning is
 * logged. When the controller is not mounted yet, the takeover is installed as
 * soon as the service appears.
 *
 * @param {object} ctx - plugin context.
 * @param {object} [config] - chief settings; hand-off keys are optional.
 * @param {object} [core] - the chief core; used to reach the new child's live Agent.
 * @returns {void}
 */
export function installForkTakeover(ctx, config = {}, core = undefined) {
  try {
    const home = dshHome(config?.dshHome);
    if (home === undefined) {
      warn(ctx, 'handoff takeover not installed: DSH_HOME is unknown');
      return;
    }
    const stateDir = privateRoot(home);
    const paths = {
      sessionsDir: join(home, 'sessions'),
      artifactsDir: join(stateDir, 'artifacts'),
      stateDir,
    };
    try {
      mkdirSync(stateDir, { recursive: true });
    } catch (error) {
      warn(ctx, `handoff takeover not installed: cannot create ${stateDir}: ${detail(error)}`);
      return;
    }
    // Diagnostics for the install itself: without these, a takeover that never
    // attaches looks exactly like one that attaches and is never called.
    const probe = (line) => {
      try {
        appendFileSync(join(stateDir, 'takeover.log'), `${new Date().toISOString()} probe: ${line}\n`);
      } catch {
        // Diagnostics only.
      }
    };
    // Defaults matter: the takeover treats a zero budget as "disabled" and
    // silently falls back to the native full-copy fork.
    const settings = {
      budget: 85000,
      tailBudget: 50000,
      lang: 'zh',
      ...(config !== null && typeof config === 'object' ? config : {}),
      takeover: true,
    };
    // The subagent history card reuses this budget and language, so the fork
    // path and the card are built by the same call with the same options.
    forkSettings = { budget: Number.isFinite(settings.budget) ? settings.budget : 85000, lang: settings.lang ?? 'zh' };
    const history = new History({ dir: stateDir, max: 200 });
    // The two cards the fork child must show, injected through the same
    // `agent/inbox/spliced` path `mps_new` uses. Kinds are the ones the chief
    // asked for; when the Host rejects an unknown kind the card falls back to
    // `agent-message` (a kind the client renders as a card) instead of a bubble.
    const injectCards = async (childId, messages) => {
      const agent = await findAgent(core, childId);
      if (agent === undefined || agent === null) throw new Error(`no live Agent for ${childId}`);
      for (const item of messages) {
        try {
          deliver(agent, inbound(item.text, item.kind));
        } catch (error) {
          warn(ctx, `fork card "${item.kind}" was rejected (${detail(error)}); injecting as agent-message`);
          deliver(agent, inbound(item.text, 'agent-message'));
        }
      }
    };
    const noticeOf = async (parentId) => branchNotice(await sourceTitle(core, parentId), new Date());
    const takeover = createCardFork({
      sessionsDir: paths.sessionsDir,
      artifactsDir: paths.artifactsDir,
      history,
      config: settings,
      logger: ctx?.logger,
      inject: injectCards,
      noticeOf,
      // The native fork button goes through the library, not through openSession,
      // so the child's lineage is written from here. Failure only warns: a card
      // child without a roster row still works, it just sits outside the tree.
      rosterTouch: async ({ sessionId, parent, preset: childPreset }) => {
        try {
          await core?.rosterTouch?.({
            sessionId,
            preset: childPreset,
            forkedFrom: parent,
            parentSession: parent,
            createdBy: parent,
            addedBy: parent,
          });
        } catch (error) {
          warn(ctx, `fork child ${sessionId} was not recorded in the roster: ${detail(error)}`);
        }
      },
      // The fork child must land at the same level the other paths pin, so the
      // knob event and the workspace fallback are wired here as well.
      sessionOf: (id) => {
        try {
          return core?.sessionStore?.get?.(id);
        } catch {
          return undefined;
        }
      },
      flush: (session) => {
        try {
          core?.sessionStore?.flush?.(session);
        } catch {
          // Best effort.
        }
      },
      workspaces: async () => {
        try {
          const registry = typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry', false) : undefined;
          if (registry === undefined || registry === null) return [];
          if (typeof registry.list === 'function') {
            const listed = await registry.list();
            return Array.isArray(listed) ? listed : [];
          }
          if (typeof registry.getSnapshot === 'function') {
            const snapshot = registry.getSnapshot();
            return Array.isArray(snapshot?.workspaces) ? snapshot.workspaces : [];
          }
          return [];
        } catch {
          return [];
        }
      },
      trace: (line) => {
        try {
          appendFileSync(join(stateDir, 'takeover.log'), `${new Date().toISOString()} ${line}\n`);
        } catch {
          // Diagnostics only.
        }
      },
    });
    const installOn = (service) => {
      if (!service || installedFor === service) return;
      try {
        const uninstall = takeover.install(service);
        installedFor = service;
        probe(`attached to sessionController.fork (${typeof service.fork})`);
        if (typeof ctx?.effect === 'function') ctx.effect(() => uninstall, 'meru-preset.takeover');
      } catch (error) {
        probe(`attach failed: ${detail(error)}`);
        warn(ctx, `handoff takeover not installed: ${detail(error)}`);
      }
    };
    const service = typeof ctx?.get === 'function' ? ctx.get('sessionController', false) : undefined;
    probe(`lookup at start: ctx.get(sessionController) = ${service ? 'present' : 'missing'}`);
    if (service) {
      installOn(service);
      return;
    }
    // 0.3 composes the controller later than this plugin. Poll as well as
    // listening, because the event name is not part of the public contract.
    let tries = 0;
    const timer = setInterval(() => {
      tries += 1;
      const late = typeof ctx?.get === 'function' ? ctx.get('sessionController', false) : undefined;
      if (late) {
        clearInterval(timer);
        probe(`lookup after ${tries * 2}s: present`);
        installOn(late);
        return;
      }
      if (tries >= 30) {
        clearInterval(timer);
        probe('lookup gave up after 60s: sessionController never appeared');
      }
    }, 2000);
    if (typeof timer?.unref === 'function') timer.unref();
    // The controller is mounted later: install on the event instead of polling.
    if (typeof ctx?.on === 'function' && lateFor !== ctx) {
      lateFor = ctx;
      const off = ctx.on('internal/service', (name, value) => {
        probe(`event internal/service ${String(name)} = ${value ? 'present' : 'missing'}`);
        if (name === 'sessionController' && value) installOn(value);
      });
      if (typeof ctx?.effect === 'function') ctx.effect(() => off, 'meru-preset.takeover-late');
    }
  } catch (error) {
    warn(ctx, `handoff takeover not installed: ${detail(error)}`);
  }
}

/**
 * Open a Session for `mps_new`: blank when `from` is absent, otherwise a fork
 * of `from` through the takeover.
 *
 * The message is delivered as an agent-sourced inbound card, never through the
 * controller's prompt method, so the Web UI shows no `role=user` chat bubble.
 * On the fork path a branch notice is injected first, then the message.
 *
 * @param {object} core - the chief core (`sessionsApi`, `taskLedger`, `sessionStore`).
 * @param {object} args - `{message, from, sessionId, name, preset, cwd, taskId, is_temp, sandboxMode}`.
 * @returns {Promise<object>} `{ok, sessionId, path, noticeInjected, messageInjected, warnings, note}` — always, success or failure.
 */
export async function openSession(core, args) {
  return shapeOpenResult(await openSessionInner(core, args));
}

/**
 * Fill an `openSession` reply out to one shape.
 *
 * `mps_new` declares `ok`, `sessionId`, `path` and `note` as required in its
 * output schema, but the branches that fail before a Session exists (no
 * sessionController, create/fork refused, controller returned no id, fork never
 * went live) answer only `{ok:false, code, message}`. Those replies are
 * legitimate, so the boundary supplies the missing keys instead of teaching
 * every branch to repeat them: an error that violates its own output schema
 * reaches the model as `INVALID_TOOL_OUTPUT`, the real code and reason swallowed.
 *
 * @param {unknown} value whatever `openSessionInner` produced.
 * @returns {object} a value that always satisfies the declared schema.
 */
export function shapeOpenResult(value) {
  const out = value !== null && typeof value === 'object' ? value : {};
  const failed = out.ok === false;
  const reason = out.message ?? out.code ?? '未知原因';
  return {
    noticeInjected: false,
    messageInjected: false,
    warnings: [],
    ...out,
    sessionId: typeof out.sessionId === 'string' ? out.sessionId : '',
    path: typeof out.path === 'string' ? out.path : '',
    note: typeof out.note === 'string' && out.note !== ''
      ? out.note
      : (failed ? `创建会话失败：${reason}` : '创建会话完成。'),
  };
}

async function openSessionInner(core, args) {
  const input = args !== null && typeof args === 'object' ? args : {};
  const message = typeof input.message === 'string' ? input.message : '';
  if (message.trim() === '') {
    return {
      ok: false,
      code: 'E_MESSAGE',
      message: 'openSession needs a non-empty message',
      note: '创建会话失败：缺少首条消息。',
    };
  }
  const from = text(input.from);
  const requestedId = text(input.sessionId);
  const name = text(input.name);
  const requestedCwd = text(input.cwd);
  // Without an explicit `cwd` the controller falls back to the *Host process*
  // directory (`profiles\desktop`), which is nobody's workspace. A new Session
  // belongs where its caller works, so inherit that instead.
  const callerCwd = text(input.callerCwd);
  const callerId = text(input.callerId);
  const cwd = requestedCwd ?? callerCwd;
  const taskId = text(input.taskId);
  const isTemp = input.is_temp === true;
  const sandboxMode = text(input.sandboxMode);
  const warnings = [];

  // 3.1.0: `is_temp` no longer masquerades as the `temp` preset. It is a row in
  // the pending-cleanup table (temp-pending.json), written after the Session
  // exists; the sweep reads that table and nothing else.
  const preset = text(input.preset);

  let api;
  try {
    api = core?.sessionsApi;
  } catch (error) {
    return { ok: false, code: 'E_NO_CONTROLLER', message: detail(error) };
  }
  if (!api) {
    return { ok: false, code: 'E_NO_CONTROLLER', message: 'this Host mounts no sessionController' };
  }
  // Only the method the chosen path needs is required, so a blank-open stub
  // without `fork` (and a fork stub without `create`) still works.
  if (from === undefined && typeof api.create !== 'function') {
    return { ok: false, code: 'E_NO_CONTROLLER', message: 'this Host mounts no sessionController.create' };
  }
  if (from !== undefined && typeof api.fork !== 'function') {
    return { ok: false, code: 'E_NO_CONTROLLER', message: 'this Host mounts no sessionController.fork' };
  }

  let sessionId = '';
  let path = 'blank';
  try {
    if (from !== undefined) {
      if (requestedId !== undefined) warnings.push('sessionId is ignored when from is given: a fork chooses its own id');
      if (cwd !== undefined) warnings.push('cwd is ignored when from is given: the fork inherits the source workspace');
      if (preset !== undefined) warnings.push('preset is ignored when from is given: the fork inherits the source preset');
      // No atSeq: both the native fork and the takeover cut at the last
      // completed turn, which is the boundary this tool promises.
      const forked = await api.fork({ sessionId: from });
      sessionId = String(forked?.sessionId ?? '');
      path = 'fork';
    } else {
      // `task:<id>` is the idempotency key: a retried open with the same task
      // reuses the blank Session instead of leaving a second one behind.
      const idempotentId = requestedId ?? (taskId === undefined ? undefined : derivedSessionId(`task:${taskId}`));
      const request = {};
      if (cwd !== undefined) request.cwd = cwd;
      if (preset !== undefined) request.agentPreset = preset;
      if (idempotentId !== undefined) request.sessionId = idempotentId;
      const created = await api.create(request);
      sessionId = String(created?.sessionId ?? idempotentId ?? '');
    }
  } catch (error) {
    return {
      ok: false,
      code: from === undefined ? 'E_CREATE' : 'E_FORK',
      message: detail(error),
      note: '创建会话失败：Host 的 sessionController 拒绝了这条创建请求。',
    };
  }
  if (sessionId === '') {
    return {
      ok: false,
      code: from === undefined ? 'E_CREATE_NO_ID' : 'E_FORK_NO_ID',
      message: 'the controller returned no Session id',
      note: '创建会话失败：Host 没有返回会话 id。',
    };
  }

  if (!(await waitLive(core, sessionId, 10_000))) {
    return {
      ok: false,
      code: 'E_NEW_NOT_LIVE',
      message: `Session ${sessionId} was created but never became live within 10s`,
      sessionId,
      note: `创建会话失败：${sessionId} 建出来了，但 10 秒内没有变成 live。`
    };
  }

  if (name !== undefined) {
    if (typeof api.rename !== 'function') {
      warnings.push('the new Session was not renamed: this Host has no session rename');
    } else {
      try {
        await api.rename({ sessionId, title: name });
      } catch (error) {
        warnings.push(`the new Session was not renamed: ${detail(error)}`);
      }
    }
  }

  if (taskId !== undefined) {
    try {
      const ledger = core?.taskLedger;
      if (ledger === undefined || ledger === null || typeof ledger.bind !== 'function') {
        warnings.push(`task ${taskId} was not bound: this core exposes no task ledger`);
      } else {
        ledger.bind({ taskId, sessionId, assignee: sessionId });
      }
    } catch (error) {
      warnings.push(`task ${taskId} was not bound: ${detail(error)}`);
    }
  }

  let noticeInjected = false;
  let messageInjected = false;
  let sandboxModeApplied = false;
  try {
    const agent = await findAgent(core, sessionId);
    if (agent === undefined || agent === null) throw new Error(`no live Agent for ${sessionId}`);
    // 3.18.0: the mode has to be on the ledger *before* the first message, or the
    // stand-in's first turn is composed against the preset's default sandbox and
    // the lock arrives one turn too late to stop a write.
    // 3.18.1: and if it cannot be written, nothing is delivered. A stand-in that
    // quietly runs unlocked is the worse failure: the caller believes the question
    // was asked, while it sits in a Session with write and command tools.
    if (sandboxMode !== undefined) {
      const locked = applySandboxMode(agent, sandboxMode, warnings);
      if (locked.ok === true) {
        sandboxModeApplied = true;
      } else {
        return {
          ok: false,
          code: 'E_STAND_IN_UNLOCKED',
          message: `could not set sandbox mode "${sandboxMode}" on ${sessionId}: ${locked.reason}`,
          reason: locked.reason,
          sessionId,
          warnings,
          note: `${sessionId} 已建出，但没锁成 ${sandboxMode}，首条消息没有注入。`,
        };
      }
    }
    await touchRoster(core, {
      sessionId,
      name,
      cwd,
      preset,
      callerId,
      forkedFrom: path === 'fork' ? from : undefined,
      warnings,
    });
    if (path === 'fork') {
      const title = await sourceTitle(core, from);
      const notice = branchNotice(title, new Date());
      deliver(agent, inbound(notice, 'handoff-branch-notice'));
      noticeInjected = true;
    }
    deliver(agent, inbound(message, 'agent-message'));
    messageInjected = true;
  } catch (error) {
    return {
      ok: false,
      code: 'E_INJECT',
      message: detail(error),
      sessionId,
      warnings,
      note: `创建会话失败：${sessionId} 已建出但首条消息注入失败。`,
    };
  }

  if (isTemp) {
    try {
      const { addPending, pendingPath } = await import('./temp-pending.js');
      const home = dshHome() ?? join(process.env.USERPROFILE ?? 'C:', '.dsh');
      const written = await addPending(pendingPath(home), { sessionId, reason: 'is-temp' });
      if (written.ok !== true) warnings.push(`is_temp was not recorded in temp-pending.json: ${written.error ?? written.reason}`);
    } catch (error) {
      warnings.push(`is_temp was not recorded in temp-pending.json: ${detail(error)}`);
    }
  }

  return {
    ok: true,
    sessionId,
    path,
    noticeInjected,
    messageInjected,
    warnings,
    ...(isTemp ? { is_temp: true } : {}),
    ...(sandboxModeApplied ? { sandboxMode } : {}),
    note: `已通过 ${path} 打开 ${sessionId}，首条消息已作为 agent-message 卡片注入。`,
  };
}

/**
 * Record the new Session in the roster so the reporting tree can see it.
 *
 * Without a roster row the Session sits outside the tree (`level 1`, its own
 * root, `reports to —`): `#leaderOf()` derives the leader from `createdBy` and the
 * `parentSession` column comes from the same row. Session creation itself
 * cannot express lineage, so the row is written here, right after creation.
 *
 * @param {object} core - the chief core.
 * @param {object} args - `{sessionId, name, cwd, preset, callerId, forkedFrom, warnings}`.
 * @returns {Promise<void>}
 */
async function touchRoster(core, { sessionId, name, cwd, preset, callerId, forkedFrom, warnings }) {
  if (typeof core?.rosterTouch !== 'function') {
    warnings.push('the new Session was not recorded in the roster: this core exposes no roster');
    return;
  }
  if (callerId === undefined) {
    warnings.push('the new Session has no creator: the caller identity is unknown');
  }
  try {
    await core.rosterTouch({
      sessionId,
      ...(name === undefined ? {} : { title: name }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(preset === undefined ? {} : { preset }),
      ...(callerId === undefined ? {} : { createdBy: callerId, addedBy: callerId, parentSession: callerId }),
      // A branch is a child *of another Session*, not a subordinate: `forkedFrom`
      // is what makes `mps_expand` visible to it, so it is recorded here and not
      // inferred later.
      ...(forkedFrom === undefined ? {} : { forkedFrom }),
    });
  } catch (error) {
    warnings.push(`the new Session was not recorded in the roster: ${detail(error)}`);
  }
}

/**
 * Expand an `[evt a–b]` pointer to the original events of a stored ledger.
 *
 * @param {object} core - the chief core; only `home` is needed for the paths.
 * @param {object} args - `{sessionId, range, limit}`.
 * @returns {Promise<object>} `{ok, sessionId, range, count, exact, turn, text, warnings}` or `{ok:false, code, message}`.
 */
export async function expandEvents(core, args) {
  const input = args !== null && typeof args === 'object' ? args : {};
  const sessionId = text(input.sessionId);
  if (sessionId === undefined) {
    return { ok: false, code: 'E_SESSION', message: 'expandEvents needs a sessionId' };
  }
  const range = normalizeRange(input.range);
  if (range === undefined) {
    return { ok: false, code: 'E_RANGE', message: 'expandEvents needs a range such as "[evt 12–40]"' };
  }
  const limit = Number.isFinite(input.limit)
    ? Math.max(1, Math.min(500, Math.trunc(input.limit)))
    : 60;
  let engine;
  try {
    engine = engineFor(core);
  } catch (error) {
    return { ok: false, code: 'E_NO_HOME', message: detail(error) };
  }
  try {
    const result = engine.expand({ sessionId, range, limit });
    return {
      ok: true,
      sessionId: result.sessionId ?? sessionId,
      range: `[evt ${result.range.from}–${result.range.to}]`,
      count: result.count,
      exact: result.exact,
      turn: result.turn,
      text: result.rendered,
      warnings: [],
    };
  } catch (error) {
    return { ok: false, code: 'E_EXPAND', message: detail(error) };
  }
}

/**
 * Resolve the DSH home from explicit config or this process.
 * @param {string} [explicit] - `config.dshHome`.
 * @returns {string|undefined} a trimmed absolute-ish path.
 */
function dshHome(explicit) {
  for (const value of [explicit, process.env.DSH_HOME, process.env.DSH_TEST_HOME]) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return undefined;
}

/**
 * Build (or reuse) the file-level hand-off engine for one DSH home.
 * @param {object} core - chief core whose `home` names the DSH home.
 * @returns {object} the engine.
 */
function engineFor(core) {
  const home = dshHome(core?.home);
  if (home === undefined) throw new Error('DSH_HOME is unknown');
  const stateDir = privateRoot(home);
  const key = `${home}|${stateDir}`;
  if (engineCache !== undefined && engineCache.key === key) return engineCache.engine;
  const history = new History({ dir: stateDir, max: 200 });
  const engine = createEngine({
    sessionsDir: join(home, 'sessions'),
    artifactsDir: join(stateDir, 'artifacts'),
    history,
  });
  engineCache = { key, engine };
  return engine;
}

/**
 * Wait until the controller can resolve the new Session as live.
 * @param {object} core - chief core.
 * @param {string} sessionId - Session to check.
 * @param {number} timeoutMs - deadline.
 * @returns {Promise<boolean>} whether it became live.
 */
async function waitLive(core, sessionId, timeoutMs) {
  // A fake/core that exposes no liveness probe cannot be checked; assume the
  // controller's own create returned a usable Session rather than block 10s.
  if (!hasProbe(core)) return true;
  const started = Date.now();
  for (;;) {
    if (await isLive(core, sessionId)) return true;
    if (Date.now() - started >= timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/**
 * Whether this core can answer "is that Session live".
 * @param {object} core - chief core.
 * @returns {boolean} true when a probe exists.
 */
function hasProbe(core) {
  try {
    if (typeof core?.sessionStore?.get === 'function') return true;
  } catch {
    // Service absent.
  }
  try {
    if (typeof core?.sessionsApi?.resolveAgent === 'function') return true;
  } catch {
    // Service absent.
  }
  return false;
}

/**
 * One liveness check.
 * @param {object} core - chief core.
 * @param {string} sessionId - Session to check.
 * @returns {Promise<boolean>} true when live.
 */
async function isLive(core, sessionId) {
  try {
    if (core?.sessionStore?.get?.(sessionId)) return true;
  } catch {
    // Service absent.
  }
  try {
    const resolved = await core?.sessionsApi?.resolveAgent?.(sessionId);
    if (resolved?.agent ?? resolved) return true;
  } catch {
    // Not live yet.
  }
  return false;
}

/**
 * Write one `sandbox/mode` event into a freshly opened Session (3.18.0).
 *
 * This is the kernel's own mechanism, not a re-implementation: `setSandboxMode()`
 * in `@deepseek-ai/dsh-sandbox-policy` is one line — `session.append('sandbox/mode',
 * { mode })` — and the execution side resolves the last such event through
 * `sandboxPolicy`. So the plugin appends the event itself instead of importing a
 * host package, whose module path is not ours to depend on.
 *
 * It has to happen *before* the first message reaches the Session: a turn that
 * was already composed reads the mode it started with.
 *
 * Failure never blocks the delivery — a stand-in that can write is worse than no
 * stand-in, but a question that never gets asked is worse still — so the reason
 * goes back to the caller as `sandboxModeSkipped`.
 *
 * @param {object} agent - the live Agent record, whose `session` is the Session.
 * @param {'read-only'|string} mode - the mode to write.
 * @param {string[]} warnings - the open call's warning sink.
 * @returns {{ok: boolean, reason?: string}}
 */
function applySandboxMode(agent, mode, warnings) {
  const session = agent?.session;
  if (session === undefined || session === null || typeof session.append !== 'function') {
    const reason = 'the new Session exposes no append()';
    warnings.push(`sandbox mode "${mode}" was not set: ${reason}`);
    return { ok: false, reason };
  }
  try {
    session.append('sandbox/mode', { mode });
    return { ok: true };
  } catch (error) {
    const reason = detail(error);
    warnings.push(`sandbox mode "${mode}" was not set: ${reason}`);
    return { ok: false, reason };
  }
}

/**
 * Find the live Agent that can receive an inbound message.
 * @param {object} core - chief core.
 * @param {string} sessionId - target Session.
 * @returns {Promise<object|undefined>} the agent record.
 */
async function findAgent(core, sessionId) {
  try {
    const resolved = await core?.sessionsApi?.resolveAgent?.(sessionId);
    const agent = resolved?.agent ?? resolved;
    if (agent !== undefined && agent !== null && typeof agent === 'object') return agent;
  } catch {
    // Fall through to the stores.
  }
  try {
    const live = core?.sessionStore?.get?.(sessionId);
    if (live !== undefined) return live;
  } catch {
    // Service absent.
  }
  try {
    const agents = core?.ctx?.get?.('agents', false);
    return agents?.get?.(sessionId);
  } catch {
    return undefined;
  }
}

/**
 * Push one inbound card into the target Agent.
 *
 * The card is queued as the target's next Turn (`followup`), which also wakes a
 * cold Session. It never steers and never injects into a running turn: the
 * target reads it at its next interruptible point. The controller's prompt
 * method is deliberately never used: it would post a `role=user` chat bubble.
 *
 * @param {object} agent - live Agent record.
 * @param {object} message - frozen inbound message.
 * @returns {'followup'} the delivery path used.
 */
function deliver(agent, message) {
  if (typeof agent?.followup !== 'function') {
    throw new Error('the live Agent does not accept followup delivery');
  }
  agent.followup(message);
  return 'followup';
}

/**
 * Build one agent-sourced inbound message, frozen like the core's own.
 * @param {string} text - body.
 * @param {string} kind - source kind.
 * @returns {object} the message.
 */
function inbound(text, kind) {
  return deepFreeze(structuredClone({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind },
  }));
}

/**
 * The branch notice, verbatim.
 * @param {string} parentTitle - source Session title.
 * @param {Date} at - fork time.
 * @returns {string} the notice body.
 */
function branchNotice(parentTitle, at) {
  return [
    `【分支会话】你是「${parentTitle}」在 ${stamp(at)} 分出的分支，不是它的延续。`,
    '',
    '父会话分叉时的任务已经中断，请不要接着往下做。',
    '那部分工作留在父会话里，由它自己收尾，或另行安排。',
    '',
    '- 交接单只写到分叉点，之后父会话做了什么，你这里看不到。',
    '- 需要细节，用 mps_expand 按 [evt a–b] 指针取原文。',
    '- 收到新任务再动手；没有新任务就等着。',
  ].join('\n');
}

/**
 * Source Session title, falling back to the id.
 * @param {object} core - chief core.
 * @param {string} from - source Session id.
 * @returns {Promise<string>} the title.
 */
async function sourceTitle(core, from) {
  try {
    const live = core?.sessionStore?.get?.(from);
    if (typeof live?.title === 'string' && live.title.trim() !== '') return live.title.trim();
  } catch {
    // Service absent.
  }
  try {
    const listed = await core?.sessionsApi?.list?.({});
    const item = (listed?.items ?? []).find((row) => row?.sessionId === from);
    if (typeof item?.title === 'string' && item.title.trim() !== '') return item.title.trim();
  } catch {
    // Listing is optional.
  }
  return from;
}

/**
 * Local timestamp for the notice.
 * @param {Date} date - time.
 * @returns {string} `YYYY-MM-DD HH:mm`.
 */
function stamp(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Normalize the range notation the tools document.
 * @param {unknown} raw - `[evt 12–40]`, `evt 12–40`, `12..40`, ...
 * @returns {string|undefined} `12..40`, or undefined when empty.
 */
function normalizeRange(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const match = /^\s*\[?\s*(?:evt\s*)?(\d+)\s*(?:\.\.|–|—|-)\s*(\d+)\s*\]?\s*$/iu.exec(raw);
  if (match === null) return raw.trim();
  return `${match[1]}..${match[2]}`;
}

/**
 * Derive the same stable Session id the core uses for an idempotency key.
 * @param {string} key - idempotency key.
 * @returns {string} the Session id.
 */
function derivedSessionId(key) {
  return `session-core-${createHash('sha256').update(key).digest('hex').slice(0, 20)}`;
}

/**
 * First non-empty trimmed string.
 * @param {unknown} value - candidate.
 * @returns {string|undefined} the value.
 */
function text(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * Freeze a JSON-shaped value and every object nested inside it.
 * @param {object} value - value to freeze.
 * @returns {object} the same value.
 */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

/**
 * Short error text.
 * @param {unknown} error - thrown value.
 * @returns {string} the message.
 */
function detail(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Log one warning without depending on a particular logger shape.
 * @param {object} ctx - plugin context.
 * @param {string} message - warning text.
 * @returns {void}
 */
function warn(ctx, message) {
  if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(`[meru-preset] ${message}`);
}

/* ------------------------------------------------------------------------- */
/* Subagent notice                                                           */
/* ------------------------------------------------------------------------- */

/**
 * Carries the activation spec around one `subagents.startActivation` call, so
 * the nested `agents.create` can read the task label and prompt. An async-local
 * store keeps concurrent delegations apart without matching them by order.
 */
const delegations = new AsyncLocalStorage();

/** The installation this module performed: wrapped services and their undo. */
let notice = undefined;

/**
 * Sessions this process already annotated.
 *
 * Field evidence (2026-11-29, session `c468ec48`): one subagent creation wrote
 * the role + history pair at seq 4/5, 6/7, 8/9, 10/11 — the same two cards four
 * times, ~500 KB of history each. `agents.create` is reached more than once per
 * child (the kernel may create, drop and re-create while the activation settles,
 * and a re-wrapped service adds another layer), so injection must be idempotent
 * per Session rather than per call.
 */
const annotatedSessions = new Set();

/** The Context whose late `internal/service` listener is already registered. */
let noticeCtx = undefined;

/**
 * Give blank subagents two agent-sourced cards before the caller's prompt.
 *
 * A subagent is created through `agents.create`, inside the `startActivation`
 * that the caller awaits; `sessionController.create` is not involved, so this
 * wraps both services and reads the pre-creation `meta` the kernel already
 * fills in (`origin: 'subagent'`, `isSeeded: false`, `parentSession`). Seeded
 * forks and ordinary Sessions are left alone. The Session log is appended to
 * only: nothing that is already there is rewritten or removed.
 *
 * Failure is never fatal: the subagent is still created, only a warning is
 * logged.
 *
 * @param {object} ctx - plugin context.
 * @param {object} core - the chief core, used to read the parent's hand-off.
 * @returns {void}
 */
export function installSubagentNotice(ctx, core) {
  try {
    installNotice(ctx, core);
    if (noticeCtx === ctx) return;
    noticeCtx = ctx;
    // Services may be mounted after this plugin; wrap them when they appear.
    if (typeof ctx?.on === 'function') {
      const off = ctx.on('internal/service', (name) => {
        if (name !== 'agents' && name !== 'subagents') return;
        try {
          installNotice(ctx, core);
        } catch (error) {
          warn(ctx, `subagent notice not installed: ${detail(error)}`);
        }
      });
      if (typeof ctx?.effect === 'function') ctx.effect(() => off, 'meru-preset.subagent-notice-late');
    }
    if (typeof ctx?.effect === 'function') {
      ctx.effect(() => () => detachNotice(), 'meru-preset.subagent-notice');
    }
  } catch (error) {
    warn(ctx, `subagent notice not installed: ${detail(error)}`);
  }
}

/**
 * Wrap the current agents/subagents services once.
 * @param {object} ctx - plugin context.
 * @param {object} core - the chief core.
 * @returns {void}
 */
function installNotice(ctx, core) {
  const agents = ctx?.get?.('agents', false);
  const subagents = ctx?.get?.('subagents', false);
  if (!agents || typeof agents.create !== 'function') return;
  if (notice !== undefined && notice.agents === agents && notice.subagents === subagents) return;
  detachNotice();
  const undo = [];
  // Never stack a second copy of our own wrapper: a nested layer would run
  // `annotate` twice for the same create (the duplicate-card bug).
  let offCreate;
  if (agents.create?.__meruNotice !== true) {
    offCreate = replaceMethod(agents, 'create', (original) => {
      const wrapped = async function create(options) {
        const handle = await original.call(this, options);
        try {
          annotate(handle, options, agents, core);
        } catch (error) {
          warn(ctx, `subagent notice not injected: ${detail(error)}`);
        }
        return handle;
      };
      Object.defineProperty(wrapped, '__meruNotice', { value: true });
      return wrapped;
    });
  }
  if (offCreate !== undefined) undo.push(offCreate);
  if (subagents !== undefined && typeof subagents.startActivation === 'function') {
    const offStart = replaceMethod(subagents, 'startActivation', (original) => function startActivation(spec) {
      const delegation = {
        label: text(spec?.label),
        prompt: promptText(spec?.prompt),
        parent: text(spec?.parent),
      };
      return delegations.run(delegation, () => original.call(this, spec));
    });
    if (offStart !== undefined) undo.push(offStart);
  }
  notice = { agents, subagents, undo };
}

/** Remove the current wrappers, newest first. */
function detachNotice() {
  const current = notice;
  notice = undefined;
  if (current === undefined) return;
  for (const undo of [...current.undo].reverse()) {
    try {
      undo();
    } catch {
      // A disposer must never break unloading.
    }
  }
}

/**
 * Replace one method with a wrapper, keeping the original reachable.
 * @param {object} target - service instance.
 * @param {string} key - method name.
 * @param {(original: Function) => Function} wrap - wrapper factory.
 * @returns {(() => void)|undefined} the undo, or undefined when the method is absent.
 */
function replaceMethod(target, key, wrap) {
  const original = target?.[key];
  if (typeof original !== 'function') return undefined;
  const wrapped = wrap(original);
  const own = Object.prototype.hasOwnProperty.call(target, key);
  target[key] = wrapped;
  return () => {
    // Someone wrapped on top of us: leave their wrapper in place.
    if (target[key] !== wrapped) return;
    if (own) target[key] = original;
    else delete target[key];
  };
}

/**
 * Inject the two cards into a freshly created subagent.
 *
 * Only a blank today-Session (`origin: 'subagent'`, `isSeeded: false`) is
 * annotated: a seeded fork already carries the parent's history, and an
 * ordinary Session is not a subagent at all.
 *
 * @param {object} handle - the `AgentHandle` returned by `agents.create`.
 * @param {object} options - the create options, including `meta`.
 * @param {object} agents - the agents service (for the parent's title).
 * @param {object} core - the chief core.
 * @returns {void}
 */
function annotate(handle, options, agents, core) {
  const meta = options?.meta;
  if (meta === null || typeof meta !== 'object') return;
  if (meta.origin !== 'subagent') return;
  if (meta.isSeeded !== false) return;
  const agent = handle?.agent;
  if (!agent || typeof agent.inject !== 'function') return;
  // One pair of cards per Session, ever: a second create() for the same child
  // (re-wrap, retry, re-activation) must not paste the same 500 KB again.
  const sessionId = sessionIdOf(handle, agent);
  if (sessionId !== undefined) {
    if (annotatedSessions.has(sessionId)) return;
    annotatedSessions.add(sessionId);
  }
  const delegation = delegations.getStore();
  const parentId = text(meta.parentSession);
  const title = parentId === undefined ? '父会话' : parentTitleOf(agents, core, parentId);
  const role = roleNotice(title, summaryOf(delegation));
  agent.inject(inbound(role, 'subagent-role'));
  const brief = artifactBrief(core, parentId);
  if (brief === undefined) return;
  // One cap for the hand-off document (1.2.6): 500 KB, hard-coded. Under it the
  // history is passed through byte-for-byte; over it the middle turns collapse
  // into an [evt a–b] pointer so mps_expand can still resolve them.
  const fitted = elideTurns(brief.markdown, { maxBytes: ARTIFACT_MAX_BYTES });
  agent.inject(inbound(historyNotice(fitted.markdown), 'subagent-history'));
  if (fitted.over) {
    warn(noticeCtx, `artifact: ${fitted.originalBytes} bytes > ${CAP_LABEL}, elided ${fitted.elided} turns`);
  }
}

/**
 * The Session id behind an AgentHandle, however the handle exposes it.
 * @param {object} handle - `agents.create` result.
 * @param {object} agent - `handle.agent`.
 * @returns {string|undefined} the id.
 */
function sessionIdOf(handle, agent) {
  const candidates = [
    handle?.sessionId,
    handle?.session?.id,
    agent?.session?.header?.id,
    agent?.session?.id,
    agent?.sessionId,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return undefined;
}

/**
 * Parent Session title, falling back to the id. Synchronous lookups only: a
 * listing await would stall the child's creation.
 * @param {object} agents - the agents service.
 * @param {object} core - the chief core.
 * @param {string} parentId - parent Session id.
 * @returns {string} the title.
 */
function parentTitleOf(agents, core, parentId) {
  try {
    const live = agents?.get?.(parentId);
    const title = live?.session?.header?.title ?? live?.session?.title;
    if (typeof title === 'string' && title.trim() !== '') return title.trim();
  } catch {
    // Service absent.
  }
  try {
    const row = core?.sessionStore?.get?.(parentId);
    const title = row?.title ?? row?.header?.title;
    if (typeof title === 'string' && title.trim() !== '') return title.trim();
  } catch {
    // Service absent.
  }
  return parentId;
}

/**
 * One-line task summary from the activation spec.
 * @param {object|undefined} delegation - the async-local store value.
 * @returns {string} the summary.
 */
function summaryOf(delegation) {
  const label = delegation?.label;
  if (label !== undefined) return oneLine(label, 80);
  const prompt = delegation?.prompt;
  if (prompt !== undefined) {
    const line = prompt.split('\n').map((part) => part.trim()).find((part) => part !== '');
    if (line !== undefined) return oneLine(line, 80);
  }
  return '父会话派发的这一项任务';
}

/**
 * Flatten the text blocks of an activation prompt.
 * @param {unknown} prompt - the spec's prompt parts.
 * @returns {string|undefined} the joined text.
 */
function promptText(prompt) {
  if (typeof prompt === 'string') return text(prompt);
  if (!Array.isArray(prompt)) return undefined;
  const parts = prompt
    .map((block) => (block !== null && typeof block === 'object' && typeof block.text === 'string' ? block.text : ''))
    .filter((part) => part !== '');
  if (parts.length === 0) return undefined;
  return parts.join('\n\n');
}

/**
 * The parent's hand-off summary, read from its persisted ledger.
 *
 * This is the same artifact the fork path hands to a child: `engine.build` runs
 * the identical `buildArtifact` call the takeover's `planFork` runs, with the
 * same budget and language, and writes the same `<sessionId>.<tokens>.md`
 * bytes. `engine.read` only reads, so the parent ledger stays untouched.
 *
 * @param {object} core - the chief core.
 * @param {string|undefined} parentId - parent Session id.
 * @returns {{ markdown: string, budget: number|undefined, estTokens: number|undefined }|undefined}
 *   the artifact and the budget it was built with, or undefined when there is none.
 */
function artifactBrief(core, parentId) {
  if (parentId === undefined) return undefined;
  const built = buildHandoffArtifact(core, parentId);
  const markdown = typeof built?.markdown === 'string' ? built.markdown.trim() : '';
  if (markdown === '') return undefined;
  return { markdown, budget: built?.budget, estTokens: built?.estTokens };
}

/**
 * The role card, verbatim.
 * @param {string} parentTitle - parent Session title.
 * @param {string} summary - one-line task summary.
 * @returns {string} the card body.
 */
function roleNotice(parentTitle, summary) {
  return [
    `【子智能体】你是「${parentTitle}」派出的子智能体，只负责这次交付：${summary}。`,
    '',
    '- 你不是分支，也不是父会话的延续；父会话的其它事不归你。',
    '- 做完就回报，不要顺手改别的东西。',
  ].join('\n');
}

/**
 * The history card, verbatim.
 * @param {string} markdown - the parent's hand-off summary.
 * @returns {string} the card body.
 */
function historyNotice(markdown) {
  return [
    '【历史】父会话到目前为止的关键上下文：',
    '',
    markdown,
    '',
    '- 细节用 mps_expand 按 [evt a–b] 指针取原文。',
  ].join('\n');
}

/**
 * Collapse whitespace and cut a value to one short line.
 * @param {string} value - text.
 * @param {number} max - maximum length.
 * @returns {string} the one-liner.
 */
function oneLine(value, max) {
  const flat = value.replace(/\s+/gu, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * Build the hand-over card body: a project moves to a Session that already
 * exists (as opposed to a fork, which creates one). The wording is deliberate —
 * the receiver is a successor, not a branch, and it is told where the archive
 * lives instead of being handed the source Session's whole history.
 *
 * @param {string} fromTitle - source Session title.
 * @param {Date} at - hand-over time.
 * @param {string} artifact - the hand-off markdown.
 * @returns {string} the card body.
 */
function handoverCard(fromTitle, at, artifact) {
  return [
    `【项目移交】「${fromTitle}」在 ${stamp(at)} 把一个进行中的项目移交给你，你是它的接手方。`,
    '',
    '- 下面这份交接单写到移交这一刻，之后它做了什么你这里看不到。',
    `- 它本身仍在，是原始档案：需要细节回「${fromTitle}」里查，或让它在自己那边用 mps_expand 展开 [evt a–b]。`,
    '- 不要假定你知道移交前发生的一切；拿不准就回问。',
    '',
    '---- 交接单 ----',
    artifact,
  ].join('\n');
}

/**
 * Move a running project from one existing Session to another by delivering the
 * hand-off artifact as one card into the receiver's next turn.
 *
 * Nothing is forked and no Session is created: the source ledger is read-only,
 * the receiver keeps its own history, and the card is the only thing that moves.
 *
 * @param {object} core - the chief core.
 * @param {object} input - `{from, to, budget?, dryRun?}`.
 * @returns {Promise<object>} `{ok, code?, from, to, artifactBytes, artifactTokens, truncated, messageId, note}`.
 */
export async function handoverSession(core, input = {}) {
  const args = input !== null && typeof input === 'object' ? input : {};
  const fromRef = text(args.from);
  const toRef = text(args.to);
  const dryRun = args.dryRun === true;
  // Every refusal still has to satisfy the tool's declared output schema: the
  // Host rejects a result that is missing a required property, so a failure
  // without these five would surface as "invalid output" instead of the real
  // reason. The zeroes are honest here — no artifact was delivered.
  const fail = (code, message, extra = {}) => ({
    ok: false,
    code,
    from: fromRef,
    to: toRef,
    artifactBytes: 0,
    artifactTokens: 0,
    truncated: false,
    messageId: '',
    message,
    note: message,
    ...extra,
  });

  if (fromRef === '') return fail('E_HANDOVER_FROM', 'from is required: the Session whose project moves');
  if (toRef === '') return fail('E_HANDOVER_TO', 'to is required: the Session that takes the project over');
  if (typeof core?.resolveTarget !== 'function') return fail('E_HANDOVER_NO_CORE', 'this Host exposes no Session resolver');

  let source;
  let target;
  try {
    source = await core.resolveTarget(fromRef, { allowSelf: true });
  } catch (error) {
    return fail('E_HANDOVER_FROM_UNKNOWN', `找不到来源会话：${detail(error)}`);
  }
  try {
    target = await core.resolveTarget(toRef, { allowSelf: true });
  } catch (error) {
    return fail('E_HANDOVER_TO_UNKNOWN', `找不到接手会话：${detail(error)}`);
  }
  const fromId = String(source?.sessionId ?? '');
  const toId = String(target?.sessionId ?? '');
  if (fromId === '') return fail('E_HANDOVER_FROM_UNKNOWN', 'the source reference resolved to no Session id');
  if (toId === '') return fail('E_HANDOVER_TO_UNKNOWN', 'the target reference resolved to no Session id');
  if (fromId === toId) return fail('E_HANDOVER_SELF', `不能移交给它自己：${fromId} 既是来源又是接手方`);
  if (target?.isSubagent === true) {
    return fail('E_HANDOVER_SUBAGENT', `${toId} 是子会话：子会话由父会话驱动，不能当接手方`);
  }
  if (source?.running === true) {
    return fail('E_LEDGER_CONTRACT', `${fromId} 正在跑，账本此刻在写；等它空闲再移交`);
  }

  const budget = Number.isFinite(args.budget) ? Number(args.budget) : undefined;
  let artifact;
  try {
    artifact = buildHandoffArtifact(core, fromId, budget === undefined ? {} : { budget });
  } catch (error) {
    return fail('E_HANDOVER_BUILD', `交接单生成失败（账本可能损坏）：${detail(error)}`);
  }
  const markdown = typeof artifact?.markdown === 'string' ? artifact.markdown : '';
  // An unreadable ledger and an empty one look the same from here: the builder
  // returns no turns. Both mean there is nothing to hand over, and a card that
  // carries no work would be worse than a refusal.
  const turns = Number(artifact?.turns);
  if (markdown === '' || Number.isFinite(turns) && turns === 0) {
    return fail('E_HANDOVER_EMPTY', `${fromId} 的交接单是空的：没有可移交的内容（账本可能损坏，或这个会话还没有跑完一轮）`);
  }
  const artifactBytes = Buffer.byteLength(markdown, 'utf8');
  const artifactTokens = Number.isFinite(artifact?.estTokens) ? Number(artifact.estTokens) : 0;
  const truncated = artifact?.fits === false;
  // The resolver already knows the title; the ledger helper is only a fallback
  // (a Session that never got a title falls back to its id, which reads badly in
  // a card that is addressed to a human).
  const title = text(source?.title) || await sourceTitle(core, fromId);
  const body = handoverCard(title, new Date(), markdown);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      from: fromId,
      to: toId,
      artifactBytes,
      artifactTokens,
      truncated,
      messageId: '',
      note: `预演：交接单 ${artifactBytes} 字节 / 约 ${artifactTokens} token，将投给「${text(target?.title) || toId}」；没有投递。`,
    };
  }

  let agent;
  try {
    agent = await findAgent(core, toId);
  } catch (error) {
    return fail('E_HANDOVER_NOT_LIVE', `找不到 ${toId} 的 live Agent：${detail(error)}`, { artifactBytes, artifactTokens, truncated });
  }
  if (agent === undefined || agent === null) {
    return fail('E_HANDOVER_NOT_LIVE', `${toId} 没有 live Agent：它没打开过，接手方必须先被打开一次`, { artifactBytes, artifactTokens, truncated });
  }
  const message = inbound(body, 'handoff-artifact');
  let mode;
  try {
    mode = deliver(agent, message);
  } catch (error) {
    return fail('E_HANDOVER_DELIVER', `投递失败：${detail(error)}`, { artifactBytes, artifactTokens, truncated });
  }
  return {
    ok: true,
    from: fromId,
    to: toId,
    artifactBytes,
    artifactTokens,
    truncated,
    messageId: message.id,
    note: `已把「${title}」的交接单投给「${text(target?.title) || toId}」（mode=${mode}，${artifactBytes} 字节 / 约 ${artifactTokens} token）。它收到后不会自动开跑。`,
  };
}
