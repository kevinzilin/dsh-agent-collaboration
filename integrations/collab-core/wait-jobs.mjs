import { watch } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createCollaborationReader } from './index.mjs';
import { INCOMPLETE_JOURNAL } from './observation-details.mjs';
import { terminal } from './store.mjs';

const summaries = {
  completed: '任务已完成，请读取 collab_result',
  failed: '任务失败，请读取原任务错误',
  cancelled: '任务已确认取消',
  unknown: '执行结果未确认，请核查原任务，勿重发',
};

export function notificationOf({ jobId, state }) {
  return { jobId, state, summary: summaries[state] };
}

export function ready(jobs, mode) {
  const done = job => terminal(job.state);
  return mode === 'any' ? jobs.some(done) : jobs.every(done);
}

export async function waitJobs({
  reader, root, jobIds, mode = 'all', timeoutMs = 900000, pollMs = 5000, partialRetryMs = 200, signal,
} = {}) {
  if (!Array.isArray(jobIds) || !jobIds.length || [...jobIds].some(id => typeof id !== 'string' || !id.trim()))
    throw new TypeError('jobIds must be a nonempty array of nonempty strings');
  if (mode !== 'any' && mode !== 'all') throw new TypeError('mode must be any or all');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new TypeError('timeoutMs must be a positive integer');
  if (!reader) {
    root ??= process.env.DSH_COLLAB_ROOT ?? join(homedir(), '.acpx', 'collaboration-v1');
    reader = createCollaborationReader({ root });
  }

  const jobs = [...new Set(jobIds)].map(jobId => ({ jobId }));
  const pending = new Set(jobs);
  const deadline = performance.now() + timeoutMs;
  let watcher, timer, wake, nextCheck = 0, changedAt = Infinity;
  const interrupt = () => wake?.();
  // Keep the first edge even during a read. A continuous stream cannot defer a scan forever.
  function changed() {
    if (changedAt !== Infinity) return;
    changedAt = performance.now() + 25;
    interrupt();
  }

  try {
    signal?.addEventListener('abort', interrupt);
    if (root) {
      try {
        watcher = watch(join(root, 'jobs'), changed);
        watcher.on('error', () => watcher.close());
      } catch { /* Missing directory or unsupported watcher: polling still works. */ }
    }

    while (true) {
      signal?.throwIfAborted();
      const now = performance.now();
      const delay = Math.min(nextCheck, changedAt, deadline) - now;
      if (delay > 0) {
        await new Promise(resolve => {
          wake = resolve;
          timer = setTimeout(resolve, Math.min(delay, 2147483647));
        });
        clearTimeout(timer);
        wake = undefined;
        continue;
      }

      changedAt = Infinity;
      const final = now >= deadline;
      for (const item of pending) {
        const started = performance.now();
        if (!final && item.retryAt > started) continue;
        const job = await reader.status(item.jobId);
        signal?.throwIfAborted();
        // Only a projected unknown needs a grace period, not a durable unknown or a lost owner.
        if (job.state === 'unknown' && job.observationCode === INCOMPLETE_JOURNAL && job.storedState !== 'unknown') {
          if (item.retryAt === undefined) {
            item.retryAt = performance.now() + partialRetryMs;
            continue;
          }
          if (started < item.retryAt) continue;
        }
        delete item.retryAt;
        if (terminal(job.state)) {
          item.state = job.state;
          pending.delete(item);
        }
      }
      const satisfied = ready(jobs, mode);
      if (satisfied || final) {
        const notifications = jobs.filter(job => terminal(job.state)).map(notificationOf);
        return { timedOut: !satisfied, mode, notifications };
      }
      nextCheck = performance.now() + pollMs;
      for (const item of pending) nextCheck = Math.min(nextCheck, item.retryAt ?? Infinity);
    }
  } finally {
    clearTimeout(timer);
    watcher?.close();
    signal?.removeEventListener('abort', interrupt);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      job: { type: 'string', multiple: true }, mode: { type: 'string' },
      'timeout-ms': { type: 'string' }, root: { type: 'string' },
    } });
    if (values.root !== undefined && !values.root.trim()) throw new TypeError('Invalid root');
    const result = await waitJobs({
      jobIds: values.job, mode: values.mode, root: values.root && resolve(values.root),
      timeoutMs: values['timeout-ms'] === undefined ? undefined : Number(values['timeout-ms']),
    });
    console.log(JSON.stringify(result));
    process.exitCode = result.timedOut ? 2 : 0;
  } catch (error) {
    const code = error.code === 'JOB_NOT_FOUND' ? 'JOB_NOT_FOUND' : 'WAIT_FAILED';
    console.error(JSON.stringify({ error: code }));
    process.exitCode = 1;
  }
}
