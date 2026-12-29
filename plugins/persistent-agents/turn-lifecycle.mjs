import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createAcpClient } from '../../integrations/acpx/acp-client.mjs';
import { spawnOwned } from '../../integrations/acpx/owned-process.mjs';
import { redactText } from '../../integrations/collab-core/stream-redaction.mjs';
import { createSessionStore, scopeKey } from './session-store.mjs';
import { configureSelection } from './session-selection.mjs';
import { normalizeConfigurationFailure } from './configuration-error.mjs';
import { validateApprovalMode } from './approval-mode.mjs';
import { publicHistory } from './public-history.mjs';
import { createTurnCollector, executeTurn } from './shared-send.mjs';

const fail = code => Object.assign(new Error(code), { code });
const now = () => new Date().toISOString();
const scope = ({ backend, cwd, session }) => ({ backend, cwd, session });
const validId = value => typeof value === 'string' && !!value.trim();
const locks = new AsyncLocalStorage();
export function defaultStore(deps = {}) {
  return deps.store ?? createSessionStore({ root: deps.sessionRoot });
}

// Some hosts acquire the lock around admission and then call run({...input}).
// Only that callback's mutation can borrow the lease, never a parallel turn.
export function withSessionLock(input, fn, deps = {}) {
  const key = scopeKey(input), owner = deps.store ?? deps.sessionRoot;
  return defaultStore(deps).withLock(scope(input), lease => {
    const slot = { key, owner, lease };
    return locks.run(slot, async () => {
      try { return await fn(lease); } finally { slot.lease = null; }
    });
  }, { signal: input.signal });
}
async function mutate(input, deps, fn) {
  const slot = locks.getStore();
  async function run(lease) {
    const current = locks.getStore();
    if (current.busy) throw fail('SESSION_BUSY');
    current.busy = true;
    try { input.signal?.throwIfAborted(); return await fn(lease); }
    finally { current.busy = false; }
  }
  return slot?.lease && slot.owner === (deps.store ?? deps.sessionRoot) && slot.key === scopeKey(input)
    ? run(slot.lease) : withSessionLock(input, run, deps);
}

function identity({ recordId, nativeSessionId, name }) {
  return { recordId, nativeSessionId, acpxRecordId: recordId, acpxSessionId: nativeSessionId, name };
}
export function summarizeRecord(record) {
  return { ...identity(record), agentSessionId: record.agentSessionId, cwd: record.cwd, state: record.state,
    closed: record.state === 'closed', model: record.selection?.model ?? null,
    reasoningEffort: record.selection?.reasoningEffort ?? null, configOptions: record.configOptions ?? [],
    messageCount: record.history?.length ?? 0, lastTurn: record.lastTurn ?? null };
}
async function snapshot(input, deps) {
  const record = await defaultStore(deps).readSnapshot(scope(input));
  if (!record) throw fail('SESSION_NOT_FOUND');
  return record;
}
export async function getSessionStatus(input, deps = {}) {
  const record = await snapshot(input, deps);
  return { ok: true, session: summarizeRecord(record), status: [{ action: 'status_snapshot',
    ...identity(record), status: record.locked ? 'busy' : record.state, locked: record.locked }] };
}
export async function getSessionHistory(input, deps = {}) {
  return publicHistory(await snapshot(input, deps), { limit: input.limit });
}

async function openRecord(lease, input, create) {
  const record = await lease.read();
  if (input.signal?.aborted) throw Object.assign(fail('ABORTED', 'Operation aborted'), { beforeLaunch: true });
  if (record && !['idle', 'reserved', 'closed'].includes(record.state)) throw fail('SESSION_OUTCOME_UNKNOWN');
  if (record?.state === 'closed' || (!record && !create)) throw fail('SESSION_MISMATCH');
  const { backend, cwd, session: name, argv: launcher } = input;
  if (!Array.isArray(launcher) || !validId(launcher[0]) || launcher.some(v => typeof v !== 'string')) throw fail('INVALID_INPUT');
  if (record) {
    const reserved = record.state === 'reserved' && record.nativeSessionId === null;
    if (scopeKey({ ...record, session: record.name }) !== scopeKey(input) || !isDeepStrictEqual(record.launcher, launcher) ||
        (!reserved && !validId(record.nativeSessionId)))
      throw fail('SESSION_MISMATCH');
    return { record, created: false };
  }
  const reserved = { schema: 1, backend, cwd, name, launcher, recordId: randomUUID(), state: 'reserved',
    nativeSessionId: null, agentSessionId: null, history: [], createdAt: now(), updatedAt: now() };
  return { record: await lease.commit(reserved), created: true };
}
export function ensureSession(input, deps = {}) {
  return mutate(input, deps, async lease => {
    const { record, created } = await openRecord(lease, input, true);
    return { ok: true, exitCode: 0, rows: [{ action: 'session_ensured', created, ...identity(record), agentSessionId: record.agentSessionId }] };
  });
}
export function closeSession(input, deps = {}) {
  return mutate(input, deps, async lease => {
    const { record } = await openRecord(lease, input, false);
    const saved = await lease.commit({ ...record, state: 'closed', updatedAt: now() });
    return { ok: true, exitCode: 0, rows: [{ action: 'session_closed', ...identity(saved) }] };
  });
}

function completedTurn(record, input, result) {
  const finishedAt = now();
  const history = [...(record.history ?? []), { role: 'user', timestamp: record.updatedAt, textPreview: redactText(input.prompt).slice(0, 4000) }];
  if (result.text) history.push({ role: 'assistant', timestamp: finishedAt, textPreview: result.text.slice(0, 4000) });
  return { history: history.slice(-100), lastTurn: { requestId: result.requestId, stopReason: result.stopReason, exitConfirmed: true, finishedAt } };
}

async function runOwned(lease, input, deps, send) {
  validateApprovalMode(input.permissions);
  const { cwd, backend, signal, permissions } = input;
  let { record } = await openRecord(lease, input, input.autoEnsure !== false);
  const previousState = record.state;
  const save = async changes => record = await lease.commit({ ...record, ...changes, updatedAt: now() });
  const collector = createTurnCollector({ ...input, sinkTimeoutMs: deps.sinkTimeoutMs, sinkFinishMs: deps.sinkFinishMs });
  signal?.throwIfAborted();
  const proc = await (deps.spawnOwned ?? spawnOwned)({ argv: record.launcher, cwd, env: deps.env,
    graceMs: deps.graceMs, killGraceMs: deps.killGraceMs });
  let client, selection, result, phase = 'initialization';
  try {
    try {
      client = (deps.createAcpClient ?? createAcpClient)(proc.child, { onFrame: collector.onFrame,
        onPermission: collector.onPermission, controlTimeoutMs: deps.controlTimeoutMs });
      await client.initialize();
      signal?.throwIfAborted();
      await save({ state: 'pending' });
      phase = 'resume';
      signal?.throwIfAborted();
      const id = record.nativeSessionId;
      const session = id ? await client.loadSession({ cwd, sessionId: id }) : await client.newSession({ cwd });
      if (!validId(session?.sessionId) || (id && session.sessionId !== id) ||
          (session.agentSessionId != null && !validId(session.agentSessionId)) ||
          (record.agentSessionId && session.agentSessionId && session.agentSessionId !== record.agentSessionId)) throw fail('SESSION_MISMATCH');
      if (!id) await save({ nativeSessionId: session.sessionId, agentSessionId: session.agentSessionId ?? null });
      const model = send ? input.executionConfig?.model : input.model;
      const reasoningEffort = send ? input.executionConfig?.reasoningEffort : input.reasoning_effort ?? input.reasoningEffort;
      phase = model !== undefined ? 'configure_model' : reasoningEffort !== undefined ? 'configure_effort' : 'verify';
      selection = await configureSelection(client, session, { backend, model, reasoningEffort, savedSelection: record.selection,
        permissions, confirmMode: send, signal });
      if (send) {
        const requestId = input.requestId ?? randomUUID();
        await save({ state: 'prompting', lastTurn: { requestId, exitConfirmed: false } });
        phase = 'prompt';
        result = await executeTurn({ client, input: { ...input, requestId, cancelGraceMs: deps.cancelGraceMs },
          record, selection, permissions, collector });
      }
    } finally {
      try {
        let exit;
        try { exit = await proc.retire(); } finally { client?.dispose?.(); }
        if (exit?.rootExited !== true || exit.descendantsExited !== true) throw fail('CLEANUP_FAILED');
      } catch { throw fail('CLEANUP_FAILED'); }
    }
    phase = 'persist';
    const saved = await save({ state: 'idle', selection: selection.selection, configOptions: selection.configOptions,
      ...(send && completedTurn(record, input, result)) });
    return send ? { ...result, configOptions: saved.configOptions } : { ok: true, action: 'configured', session: summarizeRecord(saved) };
  } catch (error) {
    if (error.code === 'CLEANUP_FAILED') {
      await lease.quarantine('CLEANUP_FAILED');
      if (result) error.details = { traceAvailable: result.traceAvailable, trace: result.trace, summary: result.summary };
      throw error;
    }
    if (phase === 'initialization') throw error;
    if (error.code === 'MODEL_UNSUPPORTED' && phase === 'configure_model') {
      await save({ state: previousState }); // No native setter was invoked. Keep the new native ID.
      throw error;
    }
    await lease.quarantine('OUTCOME_UNKNOWN');
    if (!send) throw Object.assign(fail('CONFIGURATION_OUTCOME_UNKNOWN'), { details: normalizeConfigurationFailure(error, phase, []) });
    if (['SESSION_RESUME_FAILED', 'SESSION_MISMATCH', 'CODEX_MODE_UNCONFIRMED', 'CONFIGURATION_MISMATCH',
      'ABORTED', 'EXECUTION_TIMEOUT', 'TURN_INCOMPLETE'].includes(error.code)) throw error;
    throw Object.assign(fail('SESSION_OUTCOME_UNKNOWN'), { details: error.details });
  }
}
export function configureSession(input, deps = {}) {
  return mutate(input, deps, lease => runOwned(lease, input, deps, false));
}
export function sendTurn(input, deps = {}) {
  return mutate(input, deps, lease => runOwned(lease, input, deps, true));
}
