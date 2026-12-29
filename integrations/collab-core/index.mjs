import { RUNTIME_ERROR_CODES } from './error-codes.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import { hostname } from 'node:os';
import { diagnose, diagnosticJob } from './diagnostic.mjs';
import { createStore, fault, alive, terminal } from './store.mjs';
import { projectEvent, projectResult, publicText, publicError, publicTurnModels, publicExecutionSelection, taskFailureCode, uncertainQueueCode, FIRST_TURN_CORRECTION_WARNING } from './projection.mjs';
import { snapshotEvidence, summarizeEvidence, WINDOWS_GRANT_WARNING } from './observation-details.mjs';
import { inMonitorProject, monitorPath, projectHintKey } from './monitor-project.mjs';
import { dispatchReference, rememberDispatch } from './dispatch-project.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const now = () => new Date().toISOString();
const clone = value => structuredClone(value);
const uncertainError = error => !!uncertainQueueCode(error) || ['ABORTED', 'TIMEOUT', 'EXECUTION_TIMEOUT', 'SESSION_OUTCOME_UNKNOWN', 'CONFIGURATION_OUTCOME_UNKNOWN', 'CLEANUP_TIMEOUT', 'CLEANUP_FAILED', 'TURN_INCOMPLETE', 'AGENT_DISCONNECTED', 'DSH_ACP_OUTCOME_UNKNOWN', 'DSH_ACP_TURN_INCOMPLETE', 'DSH_ACP_CONTROL_UNKNOWN', 'DSH_ACP_DISCONNECTED', 'DSH_ACP_CLEANUP_UNKNOWN', 'WORKSPACE_PROBE_UNKNOWN'].includes(error?.code) || (Array.isArray(error?.details?.cleanupErrors) && error.details.cleanupErrors.length > 0);
// Uncertainty still blocks the channel. A probe that never submitted a prompt
// does not by itself imply that any public events were lost.
function unresolvedLimitations(result, reason = 'Execution or cancellation outcome is unconfirmed; channel remains blocked.') {
  const limitations = result.limitations ?? [];
  return result.workspaceHealth?.promptSubmitted === false ? limitations : [...limitations, reason];
}
// Only definite rejections are safe to release after an error. A callback
// throwing an unfamiliar error may already have submitted a native mutation.
const definiteControlRejections = new Set([
  // Classified only at the loader, before any native control is invoked.
  ...RUNTIME_ERROR_CODES,
  'PROJECT_ACCESS_DENIED', 'PROJECT_ACCESS_UNSUPPORTED',
  'INVALID_INPUT', 'CHANNEL_BUSY', 'SESSION_LOCKED', 'SESSION_OWNER_ACTIVE', 'SESSION_STATUS_UNKNOWN',
  'SESSION_MISMATCH', 'SESSION_NOT_FOUND', 'SESSION_BUSY', 'MODEL_UNSUPPORTED', 'MODEL_NOT_ALLOWED',
  'CONFIGURATION_MISMATCH', 'CONFIGURATION_FAILED', 'DSH_ACP_CONFIGURATION_MISMATCH',
  'DSH_ACP_CONFIG_REQUIRED', 'DSH_ACP_CONFIG_INVALID', 'DSH_ACP_CONFIG_UNAVAILABLE', 'DSH_ACP_INVALID_INPUT',
  'DSH_ACP_WORKSPACE_UNAVAILABLE',
  'DSH_ACP_POLICY_DENIED', 'DSH_ACP_POLICY_CHANGED', 'DSH_ACP_SESSION_BUSY', 'DSH_ACP_SESSION_RETIRED',
  'DSH_ACP_SESSION_NOT_FOUND', 'DSH_ACP_SESSION_MISMATCH', 'DSH_ACP_CONTROL_DENIED', 'DSH_ACP_CONTROL_BUSY',
  'DSH_ACP_CONTROL_MISMATCH', 'DSH_ACP_CONTROL_UNAVAILABLE', 'DSH_ACP_RUNTIME_VERSION', 'DSH_ACP_CAPABILITY_MISSING',
]);
function controlSettled(value, rejected) {
  // Only the owner observing the boundary can prove no session RPC ran.
  if (rejected && value?.beforeLaunch===true && !value.details?.cleanupErrors?.length && !uncertainError(value.error)
      && ['ABORTED','AGENT_STARTUP_FAILED','AGENT_SPAWN_ENOENT','AUTH_REQUIRED','TIMEOUT','DSH_ACP_LAUNCH_FAILED'].includes(value.code)) return true;
  if (uncertainError(value) || uncertainError(value?.error)) return false;
  const states = [value?.status, value?.state];
  if (states.some(state => ['unknown', 'pending', 'running', 'creating', 'configuring', 'cancelling', 'cancelled', 'canceled', 'aborted', 'timeout'].includes(state))) return false;
  if (rejected || value?.ok === false || value?.error || value?.code || states.includes('failed')) {
    return definiteControlRejections.has((value?.error ?? value)?.code);
  }
  return true;
}
function integer(value, min, max, field) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw fault('INVALID_INPUT', `${field} must be ${min}..${max}.`);
  return value;
}
function validate(input, metadataOnly, allowFullApproval = false) {
  if (!input || !['codex', 'antigravity', 'dsh'].includes(input.backend)) throw fault('INVALID_INPUT', 'Unsupported backend.');
  if (typeof input.cwd !== 'string' || !isAbsolute(input.cwd) || input.cwd.includes('\0')) throw fault('INVALID_INPUT', 'Absolute cwd required.');
  if (typeof input.session !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(input.session)) throw fault('INVALID_INPUT', 'Invalid session.');
  if (typeof input.requestId !== 'string' || !/^[\w.:-]{1,128}$/.test(input.requestId)) throw fault('INVALID_INPUT', 'Invalid requestId.');
  if (typeof input.prompt !== 'string' || !input.prompt.trim() || Buffer.byteLength(input.prompt) > 1024 * 1024) throw fault('INVALID_INPUT', 'Prompt required, maximum 1 MiB.');
  const permissions = input.permissions ?? 'approve-reads';
  if (metadataOnly) {
    if (!['codex', 'antigravity'].includes(input.backend) || permissions !== 'approve-all') throw fault('INVALID_INPUT', 'Invalid metadata-only approval route.');
  } else if (permissions === 'approve-all') {
    if (!allowFullApproval || !['codex', 'antigravity'].includes(input.backend)) throw fault('INVALID_INPUT', 'Unrestricted approval requires an authorized ACP route.');
  } else if (!['deny-all', 'approve-reads', 'approve-writes'].includes(permissions)) throw fault('INVALID_INPUT', 'Only deny-all, approve-reads and approve-writes are supported.');
  const timeout = integer(input.timeout ?? 180, 10, 1800, 'timeout');
  const allowed = new Set(['backend', 'cwd', 'session', 'requestId', 'prompt', 'permissions', 'timeout', 'executionConfig']);
  if (Object.keys(input).some(k => !allowed.has(k))) throw fault('INVALID_INPUT', 'Unknown send fields are not supported.');
  let executionConfig;
  if (input.executionConfig !== undefined) {
    const value = input.executionConfig;
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) throw fault('INVALID_INPUT', 'Invalid execution configuration.');
    const fields = ['model', 'reasoningEffort'];
    if (input.backend === 'dsh') fields.push('permissionMode');
    if (Object.keys(value).some(key => !fields.includes(key)) || Object.values(value).some(item => typeof item !== 'string' || !item.trim() || item.length > 256 || /[\u0000-\u001f\u007f]/.test(item))) throw fault('INVALID_INPUT', 'Invalid execution configuration.');
    if (Object.hasOwn(value, 'permissionMode') && !/^[a-z][a-z0-9-]{0,63}$/.test(value.permissionMode)) throw fault('INVALID_INPUT', 'Invalid DSH permission mode name.');
    // Stable across callers and object key order. Authorization belongs to the target adapter.
    executionConfig = Object.fromEntries(fields.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
  }
  return { backend: input.backend, cwd: input.cwd, session: input.session, requestId: input.requestId, prompt: input.prompt, permissions, timeout, ...(executionConfig ? { executionConfig } : {}) };
}
function validateIdentity(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['backend', 'cwd', 'session'].includes(key)) || !['codex', 'antigravity', 'dsh'].includes(input.backend) || typeof input.cwd !== 'string' || !isAbsolute(input.cwd) || input.cwd.includes('\0') || typeof input.session !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(input.session)) throw fault('INVALID_INPUT', 'Exact channel identity required.');
  return { backend: input.backend, cwd: input.cwd, session: input.session };
}
async function channelDirectory({ backend, cwd }) {
  // Match the runner's textual path resolution for ACP channels. Do not
  // require existence, follow symlinks or case-fold those project names.
  if (backend !== 'dsh') return resolve(cwd);
  try {
    const path = await realpath(cwd);
    if (!(await stat(path)).isDirectory()) throw new Error();
    return process.platform === 'win32' ? path.toLowerCase() : path;
  } catch { throw fault('INVALID_INPUT', 'DSH cwd must resolve to an existing directory.'); }
}
const channelFor = input => `ch-${hash([input.backend, input.cwd, input.session])}`;
const unresolved = snapshot => snapshot.tail || !terminal(snapshot.job.state) || snapshot.job.state === 'unknown';
async function matchingSnapshots(snapshots, identity) {
  const matches = [];
  for (const snapshot of snapshots) {
    const job = snapshot.job;
    if (job.backend !== identity.backend || job.session !== identity.session) continue;
    if (job.cwd === identity.cwd) { matches.push({ ...snapshot, identityCertain: true }); continue; }
    try {
      if (await channelDirectory(job) === identity.cwd) matches.push({ ...snapshot, identityCertain: true });
    } catch {
      // A deleted/inaccessible legacy link cannot be proven to name another
      // workspace. Never admit against possibly identical unresolved work.
      matches.push({ ...snapshot, identityCertain: false });
    }
  }
  return matches;
}
function visible(job) { const { owner, payloadHash, ...rest } = job; return clone(rest); }
function observedJob(snapshot, job = visible(snapshot.job)) {
  const evidence = snapshot.evidence ?? snapshotEvidence({ ...snapshot, events: snapshot.gapEvents });
  job.observationDetails = summarizeEvidence(evidence, job);
  return job;
}
function eventPage(snapshot, job, afterSeq) {
  const events = snapshot.events, nextSeq = events.at(-1)?.seq ?? afterSeq;
  return { events, nextSeq, hasMore: snapshot.eventCount > nextSeq, gap: job.observationGap === true, observationDetails: job.observationDetails };
}
function resultView(snapshot, state = snapshot.job.state) {
  const { job, result } = snapshot;
  // Store reads return detached snapshots. Never echo a journal's error message
  // or an unfamiliar backend code through the public result API.
  if (result?.error) result.error = publicError(job.metadataOnly ? { code: result.error.code } : result.error);
  return { jobId: job.jobId, state, result };
}
function recordSelection(job, selection) {
  const reported = !job.metadataOnly && publicExecutionSelection(job.backend, selection);
  if (reported) job.turnModels = { ...job.turnModels, reported };
  return reported;
}
function event(job, seq, kind, payload = {}, extra = {}) {
  return { schemaVersion: 1, channelId: job.channelId, jobId: job.jobId, requestId: job.requestId, seq, occurredAt: now(), kind, actor: { backend: job.backend, role: 'system' }, visibility: 'public', payload, ...extra };
}

/** No runtime imports, default roots, model calls or automatic execution retry. */
export function createCollaborationService({ root, execute, trustedContext = {}, canAccess = () => true } = {}) {
  if (typeof execute !== 'function') throw fault('INVALID_EXECUTOR', 'An execute function is required.');
  // Validate the construction-time snapshot, never a send field or an
  // inherited property. Approval is not a separate channel or request key.
  if (!trustedContext || typeof trustedContext !== 'object' || Array.isArray(trustedContext)) throw fault('INVALID_INPUT', 'Invalid trusted caller context.');
  const { allowFullApproval: rawFull, ...rawContext } = trustedContext;
  const provenance = Object.fromEntries(Object.entries(rawContext).filter(([, value]) => value !== undefined));
  const metadataOnly = Object.hasOwn(provenance, 'metadataOnly') && provenance.metadataOnly === true;
  const allowFullApproval = Object.hasOwn(trustedContext, 'allowFullApproval') && rawFull === true;
  if (Object.keys(trustedContext).some(k => !['sourceBackend', 'transport', 'metadataOnly', 'allowFullApproval'].includes(k)) ||
      (provenance.sourceBackend !== undefined && !['dsh', 'codex', 'antigravity'].includes(provenance.sourceBackend)) ||
      (provenance.transport !== undefined && !['acp', 'desktop-bridge'].includes(provenance.transport)) ||
      (Object.hasOwn(trustedContext, 'metadataOnly') && (!metadataOnly || provenance.sourceBackend !== 'dsh' || provenance.transport !== 'acp')) ||
      (Object.hasOwn(trustedContext, 'allowFullApproval') && (!allowFullApproval || metadataOnly || !provenance.sourceBackend || provenance.transport !== 'acp'))) {
    throw fault('INVALID_INPUT', 'Invalid trusted caller context.');
  }
  const store = createStore(root);
  const owner = { pid: process.pid, host: hostname(), token: randomUUID() };
  const active = new Map();
  // Only the final persistence catch may mark an abandoned local execution.
  // Missing active entries alone say nothing (e.g. admission before dispatch).
  const orphans = new Set();
  let closed = false;
  const assertOpen = () => { if (closed) throw fault('SERVICE_CLOSED', 'Service is closed.'); };

  async function load(id, page = {limit: 0}, requireAccess = false) {
    const snapshot = await store.read(id, page);
    // Admission still sees every channel, including tails. Never repair an
    // inaccessible journal as a side effect of another caller's submission.
    if (canAccess(visible(snapshot.job)) !== true) {
      if (requireAccess) throw fault('JOB_NOT_FOUND', 'Job unavailable.');
      return snapshot;
    }
    const localOrphan = orphans.has(id) && snapshot.job.owner.token === owner.token && !terminal(snapshot.job.state);
    if (!localOrphan) orphans.delete(id);
    const lost = !terminal(snapshot.job.state) && !alive(snapshot.job.owner);
    if (snapshot.tail || lost || localOrphan) {
      if (snapshot.tail) await store.repairTail(id, snapshot.validBytes);
      const job = { ...snapshot.job, state: !terminal(snapshot.job.state) || (snapshot.tail && snapshot.job.backend === 'dsh') ? 'unknown' : snapshot.job.state, version: snapshot.job.version + 1, updatedAt: now(), observationGap: true };
      const reason = snapshot.tail ? 'Incomplete journal tail discarded; backend outcome cannot be inferred.'
        : localOrphan ? 'Local terminal persistence could not be confirmed; no automatic retry or lease release.'
        : 'Execution owner is gone; no automatic retry or lease release.';
      const events = [event(job, snapshot.eventCount + 1, 'observation.gap', { reason })];
      if (job.state === 'unknown') events.push(event(job, snapshot.eventCount + 2, 'job.state', { state: 'unknown' }));
      await store.append(id, { job, events });
      orphans.delete(id);
      // Re-read the requested window after repair; do not splice a terminal
      // event onto a page whose cursor may be thousands of events behind it.
      return store.read(id, page);
    }
    return snapshot;
  }
  async function mutate(id, fn, page) { return store.transaction(async () => fn(await load(id, page, true))); }
  function logJob(job, stage, facts, error) {
    diagnosticJob.run({ root, jobId: job.jobId }, diagnose, job, stage, facts, error);
  }
  async function transition(snapshot, state, result) {
    // Public deltas remain in the timeline. Never publish an interrupted
    // turn's partial output as a message.completed or a final answer.
    if (state === 'unknown' && result?.answer) result = { ...result, answer: '' };
    // Enforce at the final write boundary too, including close/cancel initiated
    // by a different (non-metadata) service. Never retain diagnostic details.
    if (snapshot.job.metadataOnly && result) {
      result = { answer: '', limitations: [], ...(result.error ? { error: publicError({ code: result.error.code }) } : {}) };
    }
    const notices = [...(result?.warnings ?? []), ...(result?.limitations ?? [])].filter(text => ![FIRST_TURN_CORRECTION_WARNING, WINDOWS_GRANT_WARNING, 'Trace not persisted for approve-all; a stored trace may belong to an earlier turn.', 'Tool activity is a schema-limited observation, not a complete audit or independent verification.', 'Public-text filtering is not comprehensive secret detection.'].includes(text));
    const job = { ...snapshot.job, state, version: snapshot.job.version + 1, updatedAt: now(), ...(result?.eventGap || notices.length || result?.truncated ? { observationGap: true } : {}) };
    const events = [event(job, snapshot.eventCount + 1, `job.${state}`, { state, version: job.version })];
    if (result?.eventGap) events.push(event(job, snapshot.eventCount + events.length + 1, 'observation.gap', result.eventGap));
    for (const reason of notices) events.push(event(job, snapshot.eventCount + events.length + 1, 'observation.gap', { reason }));
    if (result?.answer) events.push(event(job, snapshot.eventCount + events.length + 1, 'message.completed', { text: result.answer, ...(result.truncated ? { truncated: true } : {}) }, { actor: { backend: job.backend, role: 'assistant' }, messageId: `${job.jobId}:answer` }));
    try { await store.append(job.jobId, { job, events, result }); }
    catch (error) { logJob(job, 'job.persist', {}, error); throw error; }
    logJob(job, 'job.' + state, {}, result?.error ?? (state === 'unknown' ? { code: 'SESSION_OUTCOME_UNKNOWN' } : undefined));
    return job;
  }
  // Compact only the yet-to-be-written batch. Published sequence numbers,
  // start/terminal records and transitions between tools are never rewritten.
  function compactBatch(batch, priorCount, priorBytes) {
    const rows = [];
    for (const item of batch) {
      const prev = rows.at(-1), a = prev?.payload, b = item.payload;
      if (item.kind==='tool.updated' && prev?.kind===item.kind && item.toolCallId===prev.toolCallId &&
          a.status===b.status && a.toolKind===b.toolKind && a.exitCode===undefined && b.exitCode===undefined &&
          !['completed','failed','cancelled'].includes(b.status)) {
        // These are identical *public* projections; retain their multiplicity.
        a.updateCount = (a.updateCount ?? 1) + 1;
      } else if ((priorCount + rows.length >= 12000 || priorBytes >= 20*1024*1024) &&
          item.kind==='message.delta' && prev?.kind===item.kind && item.messageId===prev.messageId &&
          prev.role===item.role && !a.truncated && !b.truncated && a.text.length+b.text.length<=8192) {
        // Near the hard cap, save the entire text rather than charging one
        // journal envelope per token. Never cross an activity/message boundary.
        a.text += b.text;
      } else rows.push(item);
    }
    return rows;
  }
  async function drive(input, jobId, control) {
    const queue = [];
    const settled = Promise.resolve();
    let drain = settled, worker = null, queuedBytes = 0, admitted = 0;
    let persistenceFailed = false, intakeClosed = false, collectionLimited = false;
    let collectionFailure;
    const failCollection = code => {
      collectionFailure ??= fault(code, 'Public event collection failed; outcome requires reconciliation.');
      persistenceFailed = true; intakeClosed = true;
      queue.length = 0; queuedBytes = 0; admitted = 0;
      control.abort();
    };
    async function flush() {
      // The worker's own finally clears ownership synchronously with loop exit:
      // a chained .finally() leaves a microtask window that can strand new input.
      try {
        // Coalesce synchronous legacy callbacks without a Promise per event.
        await new Promise(resolve => setImmediate(resolve));
        while (queue.length && !persistenceFailed) {
        const batch = []; let bytes = 0;
        while (queue.length && batch.length < 256) {
          if (batch.length && bytes + queue[0].size > 256 * 1024) break;
          const item = queue.shift(); batch.push(item.projected); bytes += item.size;
        }
        await mutate(jobId, async snapshot => {
          if (terminal(snapshot.job.state) || closed) return;
          const events = []; let estimatedBytes = snapshot.validBytes;
          for (const projected of compactBatch(batch, snapshot.eventCount, snapshot.validBytes)) {
            if (snapshot.eventCount + events.length >= 20000 || estimatedBytes >= 32 * 1024 * 1024) { collectionLimited = true; break; }
            const { role, ...fields } = projected;
            const item = event(snapshot.job, snapshot.eventCount + events.length + 1, fields.kind, fields.payload, { ...fields, actor: { backend: snapshot.job.backend, role } });
            events.push(item);
            // Conservative per-item JSONL overhead bounds a batch crossing the
            // byte limit to one bounded event, never an entire batch overshoot.
            estimatedBytes += Buffer.byteLength(JSON.stringify({ schemaVersion: 1, events: [item] })) + 1;
          }
          let job;
          if (collectionLimited) {
            job = { ...snapshot.job, observationGap: true };
            events.push(event(job, snapshot.eventCount + events.length + 1, 'observation.gap', { reason: 'Event limit reached; detailed events stopped. Final result remains separate.' }));
          }
          if (events.length) await store.append(jobId, { ...(job ? { job } : {}), events });
        });
        queuedBytes -= bytes; admitted -= batch.length;
        if (collectionLimited) { queue.length = 0; queuedBytes = 0; admitted = 0; break; }
        // The cross-process store retries contention every 10ms. setImmediate
        // alone lets a hot writer repeatedly reacquire before those timers fire;
        // leave a retry window after EVERY batch, including awaited producers.
        await new Promise(resolve => setTimeout(resolve, 12));
      }
      if (collectionFailure) throw collectionFailure;
      } catch (error) { failCollection(error?.code ?? 'EVENT_PERSISTENCE_FAILED'); throw collectionFailure; }
      finally { worker = null; }
    }
    const onEvents = rawEvents => {
      if (metadataOnly || intakeClosed || collectionLimited || closed) return drain;
      if (!Array.isArray(rawEvents)) failCollection('EVENT_COLLECTION_INVALID');
      for (const raw of Array.isArray(rawEvents) ? rawEvents : []) {
        const projected = projectEvent(raw);
        if (!projected) continue;
        const size = Buffer.byteLength(JSON.stringify(projected));
        if (admitted >= 2048 || queuedBytes + size > 4 * 1024 * 1024) { failCollection('EVENT_COLLECTION_OVERFLOW'); break; }
        queue.push({ projected, size }); queuedBytes += size; admitted++;
      }
      if (!worker && (queue.length || collectionFailure)) {
        worker = flush();
        drain = worker;
        // Non-awaiting adapters must not produce unhandled rejections. This
        // observer does not swallow failure for callers awaiting the durable ack.
        drain.catch(() => {});
      }
      return drain;
    };
    const onEvent = raw => onEvents([raw]);
    let selectionWrite = settled;
    const onSelection = selection => {
      if (metadataOnly || intakeClosed || closed) return;
      // One verified observation at prompt dispatch. No event or state change:
      // clients keep their cursor and cancellation version.
      selectionWrite = mutate(jobId, async ({ job }) => {
        if (!closed && !terminal(job.state) && recordSelection(job, selection)) {
          await store.append(jobId, { job, events: [] });
          logJob(job,'selection.saved',{ modelReported: !!selection.model, effortReported: !!selection.reasoningEffort });
        }
      }).catch(() => {}); // Optional observation. The final result reports again.
      return selectionWrite;
    };
    const finishEvents = async () => { intakeClosed = true; await Promise.all([drain, selectionWrite]); };
    let timer, executorReturned = false;
    try {
      const job = await mutate(jobId, async snapshot => {
        if (snapshot.job.state === 'accepted') return transition(snapshot, 'running');
        if (snapshot.job.state === 'cancelling') return transition(snapshot, 'cancelled', { answer: '', limitations: ['Cancelled before executor invocation.'] });
        return snapshot.job;
      });
      if (terminal(job.state) || closed) return;
      if (control.signal.aborted) {
        await mutate(jobId, snapshot => snapshot.job.state === 'cancelling' ? transition(snapshot, 'cancelled', { answer: '', limitations: ['Cancelled before executor invocation.'] }) : undefined);
        return;
      }
      // Cross-process cancellation is a durable request, never a session-wide kill.
      let polling = false;
      timer = setInterval(async () => {
        if (polling) return;
        polling = true;
        try { const snapshot = await store.read(jobId,{limit:0}); if (snapshot.job.state === 'cancelling' || terminal(snapshot.job.state)) control.abort(); }
        catch { failCollection('EVENT_PERSISTENCE_FAILED'); }
        finally { polling = false; }
      }, 50);
      timer.unref?.();
      const output = await diagnosticJob.run({ root, jobId }, execute, clone(input), { signal: control.signal, onEvent, onEvents, onSelection });
      executorReturned = true;
      await finishEvents();
      await mutate(jobId, async snapshot => {
        if (terminal(snapshot.job.state)) return;
        if (persistenceFailed) return transition(snapshot, 'unknown', { answer: '', limitations: ['Public event persistence failed; outcome requires reconciliation.'] });
        const result = metadataOnly ? { answer: '', limitations: [] } : projectResult(output, snapshot.job.backend);
        recordSelection(snapshot.job, output?.reportedSelection);
        // A queue disconnect may arrive as a thrown error, a direct result or
        // nested in a failure envelope. It outranks nominal success/cancellation.
        const error = uncertainQueueCode(output) ? output : output?.error ?? output;
        const uncertain = uncertainError(error) || uncertainError(output);
        const confirmed = output?.status === 'cancelled' && output?.cancellationConfirmed === true;
        if (!uncertain && confirmed && snapshot.job.state === 'cancelling') return transition(snapshot, 'cancelled', result);
        if (uncertain || output?.ok === false || output?.status === 'failed' || (output?.status === 'unknown' && error?.code)) {
          const unknown = uncertain || output?.status === 'unknown' || output?.status === 'cancelled' || control.signal.aborted;
          return transition(snapshot, unknown ? 'unknown' : 'failed', { ...result, error: publicError(error), ...(unknown ? { limitations: unresolvedLimitations(result) } : {}) });
        }
        if (output?.status === 'cancelled') return transition(snapshot, 'unknown', { answer: '', limitations: ['Cancellation was not confirmed for a requested job.'],
          ...(result.workspaceHealth && { workspaceHealth: result.workspaceHealth }),
          ...(result.warnings?.includes(WINDOWS_GRANT_WARNING) && { warnings: [WINDOWS_GRANT_WARNING] }) });
        if (output?.status !== undefined && output.status !== 'completed') return transition(snapshot, 'unknown', { ...result, limitations: unresolvedLimitations(result, 'Executor returned an explicit non-success status; outcome is unconfirmed.') });
        if (!output || typeof output !== 'object' || !(output.ok === true || output.status === 'completed' || typeof output.text === 'string' || typeof output.answer === 'string')) return transition(snapshot, 'unknown', { answer: '', limitations: ['Executor returned no recognized completion result.'] });
        const code = taskFailureCode(output);
        if (code) return transition(snapshot, 'failed', { ...result, answer: '', error: publicError({ code }) });
        return transition(snapshot, 'completed', result);
      });
    } catch (error) {
      intakeClosed = true;
      await Promise.all([drain.catch(() => {}), selectionWrite]);
      try {
        await mutate(jobId, snapshot => {
          if (terminal(snapshot.job.state)) return;
          const failure = uncertainError(error?.error) ? error.error : error;
          if (error?.details?.confirmedBackendRejection === true) recordSelection(snapshot.job, error.reportedSelection);
          // A failed commit after execution is not a confirmed executor rejection.
          const uncertain = executorReturned || control.signal.aborted || persistenceFailed || error?.status === 'unknown' || uncertainError(failure) || uncertainError(error);
          // Thrown failure details can contain arbitrary IO paths and backend
          // prose. Persist only the structured health snapshot and event gap;
          // normal successful outputs may still carry bounded public warnings.
          const diagnostics = metadataOnly ? {} : projectResult({ ok: false, workspaceHealth: error?.details?.workspaceHealth ?? error?.error?.details?.workspaceHealth,
            eventGap: error?.details?.eventGap ?? error?.error?.details?.eventGap }, snapshot.job.backend);
          const limitations = persistenceFailed ? ['Public event collection or persistence failed; outcome requires reconciliation and channel remains blocked.']
            : uncertain ? unresolvedLimitations({ workspaceHealth: diagnostics.workspaceHealth }) : [];
          return transition(snapshot, uncertain ? 'unknown' : 'failed', { ...diagnostics, answer: '', error: publicError(failure), limitations });
        });
      } catch { orphans.add(jobId); } // next successful owner read reconciles under the transaction
    } finally { clearInterval(timer); active.delete(jobId); }
  }
  const api = {
    async send(raw, { sender, declared, hostSessionId } = {}) {
      assertOpen();
      const input = validate(raw, metadataOnly, allowFullApproval);
      const turnModels = !metadataOnly && publicTurnModels({ sender, declared, requested: input.executionConfig }, input.backend);
      input.cwd = await channelDirectory(input);
      const channelId = channelFor(input);
      const payloadHash = hash(input);
      let created = false;
      const job = await store.transaction(async () => {
        assertOpen();
        const snapshots = [];
        for (const id of await store.ids()) {
          // DSH admission is an observation, not recovery: keep tails intact
          // so another admission cannot mistake a repaired tail for idle.
          snapshots.push(input.backend === 'dsh' ? await store.read(id,{limit:0}) : await load(id));
        }
        const matches = await matchingSnapshots(snapshots, input);
        const previous = matches.filter(snapshot => snapshot.job.requestId === input.requestId);
        if (previous.length) {
          if (previous.length !== 1 || !previous[0].identityCertain) throw fault('REQUEST_CONFLICT', 'Legacy request identity is ambiguous; no execution was started.');
          const job = previous[0].job;
          if (canAccess(visible(job)) !== true) throw fault('REQUEST_CONFLICT', 'Request belongs to another scope.');
          // Legacy journals hashed the original cwd. Reconstruct that hash
          // using the stored spelling, never weaken comparison of other fields.
          const samePayload = job.payloadHash === payloadHash || (job.cwd !== input.cwd && job.payloadHash === hash({ ...input, cwd: job.cwd }));
          if (!samePayload || ['sourceBackend', 'transport'].some(key => job[key] !== undefined && provenance[key] !== undefined && job[key] !== provenance[key])) throw fault('REQUEST_CONFLICT', 'requestId was already used with different payload or recorded caller context.');
          // Old records remain unchanged: replay never backfills a guessed origin.
          return job;
        }
        // A receipt is replayable even while a later control holds the channel.
        await store.assertNoControl(channelId);
        if (matches.some(unresolved)) throw fault('CHANNEL_BUSY', 'Channel has an active or unresolved job; this version does not queue or retry.');
        const timestamp = now();
        const job = { schemaVersion: 1, jobId: `job-${randomUUID()}`, channelId, requestId: input.requestId, backend: input.backend, ...provenance, cwd: input.cwd, session: input.session, state: 'accepted', version: 1, createdAt: timestamp, updatedAt: timestamp, payloadHash, owner };
        if (turnModels) job.turnModels = turnModels;
        if (canAccess(visible(job)) !== true) throw fault('INVALID_INPUT', 'Submission outside caller scope.');
        const events = [event(job, 1, 'request.accepted', { state: 'accepted' })];
        if (!metadataOnly) events.push(event(job, 2, 'message.completed', { text: publicText(input.prompt) }, { actor: { backend: 'client', role: 'user' }, messageId: `${job.jobId}:prompt` }));
        try { await store.append(job.jobId, { job, events }, true); }
        catch (error) { logJob(job, 'job.admit', {}, error); throw error; }
        logJob(job, 'job.accepted');
        // Order by admission under the same lock, never by completion or replay.
        // A monitor I/O failure cannot invalidate an already committed receipt.
        if (job.transport === 'acp' && hostSessionId) {
          await rememberDispatch(root, job.sourceBackend, hostSessionId, job.jobId).catch(() => {});
        }
        created = true;
        return job;
      });
      if (created && closed) {
        const stopped = await mutate(job.jobId, snapshot => transition(snapshot, 'unknown', { answer: '', limitations: ['Service closed during admission; executor was not invoked.'] }));
        return visible(stopped);
      }
      if (created) {
        const control = new AbortController();
        const entry = { control, done: null };
        active.set(job.jobId, entry);
        // Do not invoke execute inline with send: the durable receipt returns first.
        entry.done = new Promise(resolve => setImmediate(resolve)).then(() => drive(input, job.jobId, control));
      }
      return visible(job);
    },
    async withIdleChannel(raw, fn) {
      assertOpen();
      const identity = validateIdentity(raw);
      if (typeof fn !== 'function') throw fault('INVALID_INPUT', 'An idle session control callback is required.');
      identity.cwd = await channelDirectory(identity);
      const channelId = channelFor(identity);
      const token = await store.transaction(async () => {
        assertOpen();
        await store.assertNoControl(channelId);
        const snapshots = [];
        for (const id of await store.ids()) snapshots.push(await store.read(id,{limit:0}));
        const matches = await matchingSnapshots(snapshots, identity);
        if (matches.some(unresolved)) throw fault('CHANNEL_BUSY', 'Channel has active or unresolved work; session control is blocked.');
        assertOpen();
        return store.reserveControl(channelId);
      });
      // Never hold the root transaction across a native RPC. No timeout race,
      // owner-death recovery or blanket finally-release of unconfirmed work.
      const release = () => store.transaction(() => store.releaseControl(channelId, token));
      if (closed) { await release(); assertOpen(); } // callback not invoked
      let result;
      try { result = await fn(); }
      catch (error) {
        if (controlSettled(error, true)) await release();
        throw error;
      }
      if (controlSettled(result, false)) await release();
      return result;
    },
    ownsJob(jobId) { return !closed && active.has(jobId); },
    async status(jobId) { assertOpen(); return mutate(jobId, observedJob, { summary: true }); },
    async events({ jobId, afterSeq = 0, limit = 100 } = {}) {
      assertOpen(); integer(afterSeq, 0, Number.MAX_SAFE_INTEGER, 'afterSeq'); integer(limit, 1, 500, 'limit');
      return mutate(jobId, snapshot => eventPage(snapshot, observedJob(snapshot), afterSeq), { afterSeq, limit, includeGaps: true });
    },
    async result(jobId) { assertOpen(); return mutate(jobId, resultView); },
    async list({ limit = 50, offset = 0 } = {}) {
      integer(offset, 0, 10000, 'offset');
      assertOpen(); integer(limit, 1, 500, 'limit');
      return store.transaction(async () => {
        const jobs = [];
        for (const id of await store.ids()) {
          const snapshot = await load(id, { summary: true });
          const job = visible(snapshot.job);
          if (canAccess(job) === true) jobs.push(observedJob(snapshot, job));
        }
        jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.jobId.localeCompare(a.jobId));
        return { jobs: jobs.slice(offset, offset + limit), hasMore: jobs.length > offset + limit };
      });
    },
    async wait(jobId, timeoutMs = 25000) {
      assertOpen(); integer(timeoutMs, 0, 60000, 'timeoutMs');
      const deadline = Date.now() + timeoutMs;
      while (true) {
        const job = await api.status(jobId);
        if (terminal(job.state)) return { job, timedOut: false };
        if (Date.now() >= deadline) return { job, timedOut: true };
        await new Promise(resolve => setTimeout(resolve, Math.min(50, deadline - Date.now())));
      }
    },
    async cancel(jobId, expectedVersion) {
      assertOpen(); integer(expectedVersion, 1, Number.MAX_SAFE_INTEGER, 'expectedVersion');
      const job = await mutate(jobId, snapshot => {
        if (snapshot.job.version !== expectedVersion) throw fault('VERSION_CONFLICT', 'Job state changed; read status before cancelling.');
        if (terminal(snapshot.job.state) || snapshot.job.state === 'cancelling') return snapshot.job;
        return transition(snapshot, 'cancelling');
      });
      if (job.state === 'cancelling') active.get(jobId)?.control.abort();
      return visible(job);
    },
    async close() {
      if (closed) return;
      closed = true;
      // Closing is not proof of backend cancellation. Avoid waiting forever on an
      // executor that ignores abort; retain unknown and prevent late completion.
      for (const [jobId, entry] of active) {
        entry.control.abort();
        await mutate(jobId, snapshot => terminal(snapshot.job.state) ? undefined : transition(snapshot, 'unknown', { answer: '', limitations: ['Service closed before a confirmed terminal outcome.'] }));
      }
    },
  };
  return api;
}

/** Strictly read-only projection: no mkdir, lock, repair, recovery or execution. */
export function createCollaborationReader({ root, canAccess = () => true, sourceBackend } = {}) {
  const store = createStore(root, { readOnly: true });
  const observed = snapshot => {
    const job = visible(snapshot.job);
    if (canAccess(job) !== true) throw fault('JOB_NOT_FOUND', 'Job unavailable.');
    const dead = !terminal(job.state) && !alive(snapshot.job.owner);
    if (snapshot.tail || dead) {
      job.observationGap = true;
      job.storedState = job.state;
      job.observationNote = snapshot.tail ? 'Incomplete journal tail; read-only observation did not repair it.' : 'Owner PID is gone; read-only observation did not reconcile the journal.';
      if (!terminal(job.state) || (snapshot.tail && job.backend === 'dsh')) job.state = 'unknown';
    }
    return observedJob(snapshot, job);
  };
  return {
    async assertChannelIdle(input) {
      const identity = validateIdentity(input);
      identity.cwd = await channelDirectory(identity);
      // Scan the complete read-only catalog, not a recent UI page. Unknown and
      // incomplete/dead-owner observations remain blocked; never repair/release.
      const snapshots = [];
      for (const id of await store.ids()) snapshots.push(await store.read(id,{limit:0}));
      const matches = await matchingSnapshots(snapshots, identity);
      if (matches.some(unresolved)) throw fault('CHANNEL_BUSY', 'Channel has active or unresolved work; session control is blocked.');
      const channelId = channelFor(identity);
      await store.assertNoControl(channelId);
      return { idle: true, channelId };
    },
    async status(jobId) { return observed(await store.read(jobId, { summary: true })); },
    async list({ limit = 50, offset = 0, authorize, cwd, projectsOnly = false, hostSessionId } = {}) {
      integer(offset, 0, 10000, 'offset');
      integer(limit, 1, 500, 'limit');
      let jobs = [], unavailableCount = 0;
      const reference = projectsOnly ? undefined : await dispatchReference(root, sourceBackend, hostSessionId);
      let dispatch;
      // A monitor can show healthy records without weakening execution admission.
      // status/events/assertChannelIdle remain strict; no journal is repaired here.
      for (const id of await store.ids()) {
        try {
          const job = observed(await store.read(id, { summary: true }));
          if (id === reference && job.sourceBackend === sourceBackend && job.transport === 'acp') dispatch = job;
          if (inMonitorProject(job, cwd)) jobs.push(job);
        }
        catch (error) { if (error.code !== 'JOB_NOT_FOUND') unavailableCount++; }
      }
      jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.jobId.localeCompare(a.jobId));
      if (projectsOnly) {
        const projects = new Map();
        for (const job of jobs) {
          if (job.transport !== 'acp') continue;
          const path = monitorPath(job.cwd), key = projectHintKey(path);
          // A denied session cannot hide another authorized one in the same project.
          if (!key || projects.has(key)) continue;
          if (!authorize || await authorize(job) === true) projects.set(key, path);
        }
        return { projects: [...projects.values()], ...(unavailableCount && { partial: true }) };
      }
      // Current workspace authorization can require I/O. Apply it after the
      // fixed caller scope, but before pagination, including the hasMore row.
      const dispatchProject = dispatch && (!authorize || await authorize(dispatch) === true) && monitorPath(dispatch.cwd);
      if (authorize) {
        const allowed = [];
        for (const job of jobs) {
          if (job === dispatch ? dispatchProject : await authorize(job) === true) allowed.push(job);
          if (allowed.length > offset + limit) break;
        }
        jobs = allowed;
      }
      return { jobs: jobs.slice(offset, offset + limit), hasMore: jobs.length > offset + limit,
        ...(dispatchProject && { dispatchProject }),
        ...(unavailableCount ? { partial: true, unavailableCount } : {}) };
    },
    async events({ jobId, afterSeq = 0, limit = 100 } = {}) {
      integer(afterSeq, 0, Number.MAX_SAFE_INTEGER, 'afterSeq'); integer(limit, 1, 500, 'limit');
      const snapshot = await store.read(jobId, {afterSeq,limit,includeGaps:true});
      return eventPage(snapshot, observed(snapshot), afterSeq);
    },
    async result(jobId) { const snapshot = await store.read(jobId, { limit: 0 }); return resultView(snapshot, observed(snapshot).state); },
  };
}
