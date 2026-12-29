import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { createCollaborationService } from '../../integrations/collab-core/index.mjs';
import { authorizeFullApproval, authorizeWriteApproval, withAccessGuidance } from '../../integrations/collaboration-mcp-core/access.mjs';
import { run, validate, assertNotAborted, withSessionLock, serializeError } from './runner.mjs';

const unavailable = 'approve-all: only admission and job state are recorded; no monitored prompt, events, answer or new compatibility trace. A prior trace may be older.';
const terminal = new Set(['completed', 'failed', 'cancelled', 'unknown']);
const wireFields = new Set(['action', 'backend', 'cwd', 'session', 'requestId', 'prompt', 'permissions',
  'autoEnsure', 'timeout', 'executionTimeout', 'executionConfig', 'sender', 'hostSessionId', 'stream', 'monitorFull']);
const errorWith = (code, message) => Object.assign(new Error(message), { code });

/** One activation per process. Raw runner results/errors remain in memory only;
 * the core owns the only journal writer and projects public data before saving.
 * Tests inject an explicit temp root, runner, and lock to avoid runtime/HOME I/O.
 */
export async function runCollaboration(a, deps = {}) {
  validate(a);
  assertNotAborted(a);
  if (a.action !== 'send') throw errorWith('INVALID_INPUT', 'Collaboration worker accepts send only');
  if (typeof a.requestId !== 'string' || !/^[\w.:-]{1,128}$/.test(a.requestId)) throw errorWith('INVALID_INPUT', 'Stable requestId required');
  const execute = deps.run ?? run;
  const lock = deps.withSessionLock ?? withSessionLock;
  // A requested approval policy is not a bypass for admission, ownership or
  // replay protection. Only this DSH activation constructs the private mode;
  // it is not a wire option or a capability available to another MCP caller.
  const sourceBackend = deps.sourceBackend ?? 'dsh';
  const fullApproval = a.permissions === 'approve-all';
  const metadataOnly = fullApproval && a.monitorFull !== true;
  if (fullApproval && sourceBackend !== 'dsh') throw errorWith('INVALID_INPUT', 'Unrestricted approvals require the DSH activation route');
  const { executionConfig, sender, hostSessionId, monitorFull: _monitorFull, ...activation } = a;
  let rawResult, rawError, operationError, response, invoked = false, job, cancellationWarning;
  let cancelWork = Promise.resolve();
  const local = new AbortController();
  const signal = local.signal;
  const service = (deps.createService ?? createCollaborationService)({
    root: deps.root ?? process.env.DSH_COLLAB_ROOT ?? join(homedir(), '.acpx', 'collaboration-v1'),
    trustedContext: { sourceBackend, transport: 'acp', ...(metadataOnly ? { metadataOnly: true } : fullApproval ? { allowFullApproval: true } : {}) },
    execute: async (input, context) => {
      invoked = true;
      // Execute the exact model choice admitted and hashed by the core.
      const args = { ...activation, ...input, signal: AbortSignal.any([signal, context.signal]),
        onEvent: metadataOnly ? undefined : context.onEvent, onEvents: metadataOnly ? undefined : context.onEvents,
        onSelection: metadataOnly ? undefined : context.onSelection };
      if (fullApproval !== (args.permissions === 'approve-all')) throw errorWith('INVALID_INPUT', 'Admission changed the approval policy');
      try {
        // A cancellation arriving during durable admission must not reach CLI,
        // even before the job receipt is available for its CAS cancel.
        assertNotAborted(a);
        assertNotAborted(args);
        rawResult = await lock(args, async () => {
          if (fullApproval) await (deps.authorizeFullApproval ?? authorizeFullApproval)(args.cwd, args.backend, deps.projectAccess ? { projectAccess: deps.projectAccess } : undefined, sourceBackend);
          if (args.permissions === 'approve-writes') await authorizeWriteApproval(sourceBackend, args.backend, args.cwd, deps.projectAccess);
          assertNotAborted(a);
          assertNotAborted(args);
          return execute(withAccessGuidance(args));
        });
        return rawResult;
      } catch (error) { rawError = error; throw error; }
    },
  });
  async function requestCancel() {
    // A second activation with the same requestId is only an observer; abort
    // detaches it, never cancels a separately owned, already-running request.
    if (!job || !service.ownsJob(job.jobId)) return;
    // Retrying a CAS conflict re-reads this same job only; never scope-cancels.
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await service.status(job.jobId);
      if (terminal.has(current.state) || current.state === 'cancelling') return;
      try { await service.cancel(job.jobId, current.version); return; }
      catch (error) { if (error.code !== 'VERSION_CONFLICT' || attempt === 2) throw error; }
    }
  }
  const onAbort = () => {
    cancelWork = cancelWork.then(requestCancel).catch(() => {
      cancellationWarning = 'Cancellation was signalled, but the durable job cancellation request could not be confirmed.';
    }).finally(() => local.abort());
  };
  a.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    assertNotAborted(a);
    job = await service.send({
      backend: a.backend, cwd: a.cwd, session: a.session, requestId: a.requestId,
      prompt: a.prompt, permissions: a.permissions ?? 'approve-reads', timeout: a.timeout ?? 180,
      ...(executionConfig === undefined ? {} : { executionConfig }),
    }, { sender, hostSessionId });
    if (a.signal?.aborted) onAbort();
    // This worker owns execution, not an MCP response deadline. A caller's
    // observation timeout must never fall through finally and cancel the turn.
    // Explicit cancellation still uses the signal; executionTimeout is enforced
    // only by the runner when the caller deliberately supplies that separate budget.
    let current = job;
    const observing = !terminal.has(job.state) && !service.ownsJob(job.jobId);
    while (!terminal.has(current.state)) {
      if (observing && a.signal?.aborted) throw errorWith('ABORTED', 'Detached from existing job; original execution was not cancelled');
      current = (await service.wait(job.jobId, observing ? 250 : 60000)).job;
    }
    await cancelWork;
    const refs = { jobId: job.jobId, channelId: job.channelId, requestId: a.requestId, jobState: current.state,
      ...(metadataOnly ? { monitorUnavailable: unavailable, metadataOnly: true } : {}),
      ...(cancellationWarning ? { cancellationWarning } : {}) };
    if (rawError) {
      rawError.details = { ...rawError.details, ...refs };
      throw rawError;
    }
    // A successful protocol turn can still be a failed task. Use the same
    // durable error for the first receipt and every observer/replay.
    if (rawResult !== undefined && (current.state === 'completed' || (current.state === 'unknown' && rawResult?.ok === true))) {
      response = { ...rawResult, ...refs, ...(current.state === 'unknown' ? {
        monitorWarning: 'Public monitoring outcome is unknown; execution output alone does not establish a durable completed job.',
      } : {}) };
      return response;
    }
    // Idempotent replay cannot recreate raw output: only the public projection was
    // ever persisted. Explicitly report this rather than rerun or invent metadata.
    const stored = await service.result(job.jobId);
    if (current.state === 'completed') {
      response = { ok: true, text: metadataOnly ? '' : stored.result?.answer ?? '', ...refs,
         replayed: true, publicResultOnly: true, warnings: stored.result?.warnings ?? [],
         limitations: stored.result?.limitations ?? [],
         ...(stored.result?.workspaceHealth ? { workspaceHealth: stored.result.workspaceHealth } : {}),
         ...(stored.result?.eventGap ? { eventGap: stored.result.eventGap } : {}) };
      return response;
    }
    // The service projects causes by failure code and strips them for metadata-only jobs.
    const causeCode = stored.result?.error?.details?.causeCode;
    const error = errorWith(current.state === 'cancelled' ? 'ABORTED' : stored.result?.error?.code ?? 'JOB_OUTCOME_UNCONFIRMED',
      current.state === 'cancelled' ? 'Job was cancelled' : 'Job did not complete; inspect the public job record');
    error.details = { ...refs, replayed: !invoked, publicResultOnly: true,
      ...(causeCode !== undefined && { causeCode }),
      ...(stored.result?.workspaceHealth ? { workspaceHealth: stored.result.workspaceHealth } : {}) };
    throw error;
  } catch (error) {
    operationError = error;
    if (job) error.details = { ...error.details, jobId: job.jobId, channelId: job.channelId, requestId: a.requestId,
      ...(metadataOnly ? { monitorUnavailable: unavailable, metadataOnly: true } : {}) };
    throw error;
  } finally {
    a.signal?.removeEventListener('abort', onAbort);
    local.abort();
    await cancelWork;
    try { await service.close(); }
    catch {
      const warning = 'Collaboration service cleanup could not be confirmed; inspect the job before retrying.';
      if (operationError) operationError.details = { ...operationError.details, monitorWarning: warning };
      else if (response) response.monitorWarning = warning;
      else throw errorWith('MONITOR_CLEANUP_FAILED', warning);
    }
  }
}

export async function handleCollaborationRequest(line, options = {}) {
  const write = options.write ?? (value => new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(value) + '\n', error => error ? reject(error) : resolve());
  }));
  try {
    const a = JSON.parse(line);
    validate(a);
    if (a.action !== 'send' || typeof a.requestId !== 'string' || a.stream === true || Object.keys(a).some(key => !wireFields.has(key))) {
      throw errorWith('INVALID_INPUT', 'Worker accepts single-result send requests with a requestId only');
    }
    const result = await (options.runCollaboration ?? runCollaboration)({ ...a, signal: options.signal });
    await write(result);
    return true;
  } catch (error) { await write(serializeError(error)); return false; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  const lines = createInterface({ input: process.stdin });
  let started = false;
  lines.on('line', line => {
    if (started) { try { if (JSON.parse(line).cancel === true) controller.abort(); } catch {} return; }
    if (!line.trim()) return;
    started = true;
    handleCollaborationRequest(line, { signal: controller.signal })
      .then(ok => { if (!ok) process.exitCode = 1; }).catch(() => { process.exitCode = 1; })
      .finally(() => { lines.close(); process.stdin.destroy(); });
  });
}
