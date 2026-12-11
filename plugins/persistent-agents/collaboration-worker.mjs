import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { createCollaborationService } from '../../integrations/collab-core/index.mjs';
import { run, validate, assertNotAborted, withSessionLock, serializeError } from './runner.mjs';

const unavailable = 'Collaboration monitoring is unavailable for approve-all; the legacy runner preserves the requested approval policy.';
const terminal = new Set(['completed', 'failed', 'cancelled', 'unknown']);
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
  if (a.permissions === 'approve-all') {
    try {
      const result = await lock(a, () => execute(a));
      return { ...result, monitorUnavailable: unavailable };
    } catch (error) {
      error.details = { ...error.details, monitorUnavailable: unavailable };
      throw error;
    }
  }
  let rawResult, rawError, operationError, response, invoked = false, job, cancellationWarning;
  let cancelWork = Promise.resolve();
  const local = new AbortController();
  const signal = local.signal;
  const service = (deps.createService ?? createCollaborationService)({
    root: deps.root ?? process.env.DSH_COLLAB_ROOT ?? join(homedir(), '.acpx', 'collaboration-v1'),
    trustedContext: { sourceBackend: deps.sourceBackend ?? 'dsh', transport: 'acp' },
    execute: async (_input, context) => {
      invoked = true;
      const args = { ...a, signal: AbortSignal.any([signal, context.signal]), onEvent: context.onEvent, onEvents: context.onEvents };
      try {
        // A cancellation arriving during durable admission must not reach CLI,
        // even before the job receipt is available for its CAS cancel.
        assertNotAborted(a);
        assertNotAborted(args);
        rawResult = await lock(args, () => execute(args));
        return rawResult;
      } catch (error) { rawError = error; throw error; }
    },
  });
  async function requestCancel() {
    if (!job) return;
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
    });
    if (a.signal?.aborted) onAbort();
    // This worker owns execution, not an MCP response deadline. A caller's
    // observation timeout must never fall through finally and cancel the turn.
    // Explicit cancellation still uses the signal; executionTimeout is enforced
    // only by the runner when the caller deliberately supplies that separate budget.
    let current = job;
    while (!terminal.has(current.state)) {
      current = (await service.wait(job.jobId, 60000)).job;
    }
    await cancelWork;
    const refs = { jobId: job.jobId, channelId: job.channelId, requestId: a.requestId, jobState: current.state,
      ...(cancellationWarning ? { cancellationWarning } : {}) };
    if (rawError) {
      rawError.details = { ...rawError.details, ...refs };
      throw rawError;
    }
    if (invoked && rawResult !== undefined) {
      response = { ...rawResult, ...refs, ...(current.state === 'unknown' ? {
        monitorWarning: 'Public monitoring outcome is unknown; execution output alone does not establish a durable completed job.',
      } : {}) };
      return response;
    }
    // Idempotent replay cannot recreate raw output: only the public projection was
    // ever persisted. Explicitly report this rather than rerun or invent metadata.
    const stored = await service.result(job.jobId);
    if (current.state === 'completed') {
      response = { ok: true, text: stored.result?.answer ?? '', ...refs,
        replayed: true, publicResultOnly: true, warnings: stored.result?.warnings ?? [],
        limitations: stored.result?.limitations ?? [], ...(stored.result?.eventGap ? { eventGap: stored.result.eventGap } : {}) };
      return response;
    }
    const error = errorWith(current.state === 'cancelled' ? 'ABORTED' : stored.result?.error?.code ?? 'JOB_OUTCOME_UNCONFIRMED',
      current.state === 'cancelled' ? 'Job was cancelled before executor invocation' : 'Existing job did not complete; inspect the public job record');
    error.details = { ...refs, replayed: !invoked, publicResultOnly: true };
    throw error;
  } catch (error) {
    operationError = error;
    if (job) error.details = { ...error.details, jobId: job.jobId, channelId: job.channelId, requestId: a.requestId };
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
    if (a.signal !== undefined || a.onEvent !== undefined || a.onEvents !== undefined || a.stream === true) throw errorWith('INVALID_INPUT', 'Worker accepts single-result JSON input only');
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
