import { createHash } from 'node:crypto';
import { appendFile, writeSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { basename, join, win32 } from 'node:path';
import { ERROR_CODES } from './error-codes.mjs';

const ref = value => typeof value === 'string' && value
  ? createHash('sha256').update(value).digest('hex').slice(0, 20) : undefined;
const io = new Set(['SNAPSHOT_UNAVAILABLE','EXIT_UNCONFIRMED','ENOENT','EACCES','EPERM','EIO','ENOSPC','EROFS','EBUSY','ETIMEDOUT','ECONNRESET','EPIPE']);
function cause(error, depth = 0) {
  const code = error?.code;
  const node = { code: error instanceof AggregateError ? 'AGGREGATE' : ERROR_CODES.has(code) || io.has(code) ? code : 'UNKNOWN' };
  if (depth < 4) {
    if (error instanceof AggregateError) node.children = error.errors.slice(0, 8).map(e => cause(e, depth + 1));
    if (error?.cause && !error.errors?.includes?.(error.cause)) node.cause = cause(error.cause, depth + 1);
  }
  return node;
}

// Bound by the trusted service, never by the public input or project cwd.
// One private sidecar per job, outside jobs/ and all public read projections.
export const diagnosticJob = new AsyncLocalStorage();
export function diagnose(task, stage, facts = {}, error, write = writeSync) {
  try {
    if (!task?.requestId || (!error && process.env.DSH_COLLAB_DEBUG !== '1')) return;
    if (typeof facts === 'function') facts = facts();
    const row = { time: new Date().toISOString(), component: 'collab', stage,
      requestRef: ref(task.requestId), nativeRef: ref(facts.nativeId) };
    const scope = diagnosticJob.getStore();
    const jobId = scope?.jobId ?? task.jobId;
    if (/^job-[a-f0-9-]{36}$/.test(jobId)) row.jobId = jobId;
    if (['antigravity','dsh','codex'].includes(task.backend)) row.backend = task.backend;
    if (facts.command) {
      const name = basename(facts.command).toLowerCase();
      row.executable = /^(agy|node|codex)(\.exe)?$/.test(name) ? name : 'other';
      row.pathRef = ref(facts.command);
    }
    for (const key of ['pid','exitCode','optionCount']) if (Number.isSafeInteger(facts[key])) row[key] = facts[key];
    if (['SIGINT','SIGTERM','SIGKILL','SIGABRT','SIGSEGV','SIGHUP'].includes(facts.signal)) row[stage === 'wait' ? 'waitPhase' : 'signal'] = facts.signal;
    for (const key of ['agentVersion','acpx']) if (typeof facts[key] === 'string' && /^\d{1,6}(\.\d{1,6}){1,3}$/.test(facts[key])) row[key] = facts[key];
    for (const key of ['exited','descendantsExited','snapshot','modelReported','effortReported'])
      if (typeof facts[key] === 'boolean') row[key] = facts[key];
    if (['approve-reads','approve-writes','deny-all','approve-all'].includes(task.permissions)) row.approval = task.permissions;
    if (stage === 'snapshot' && process.platform === 'win32') {
      row.systemRoot = !process.env.SystemRoot ? 'missing' : win32.isAbsolute(process.env.SystemRoot) ? 'absolute' : 'relative';
      row.upperLookup = !!process.env.SYSTEMROOT;
    }
    if (error) row.failure = cause(error);
    const line = JSON.stringify(row) + '\n';
    if (scope && row.jobId) {
      appendFile(join(scope.root, row.jobId + '.diagnostic.jsonl'), line, { mode: 0o600 }, () => {});
    } else write(2, line);
  } catch { /* Diagnostics cannot participate in admission or settlement. */ }
}

export function processDiagnostics(task) {
  return {
    processLifecycle: {
      onSpawned: event => diagnose(task, 'spawned', event),
      onSpawnFailed: event => diagnose(task, 'spawn.failed', event, event.error),
      onExit: event => diagnose(task, 'exit', event),
    },
    observeRetirement: (stage, facts) => diagnose(task, stage, facts,
      facts.snapshot === false ? { code: 'SNAPSHOT_UNAVAILABLE' } :
        facts.signal === 'SIGKILL' && !(facts.exited && facts.descendantsExited) ? { code: 'EXIT_UNCONFIRMED' } : undefined),
  };
}
