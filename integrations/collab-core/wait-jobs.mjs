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

export function stallNotificationOf({ jobId, state }) {
  if (!['accepted', 'running', 'cancelling'].includes(state)) return;
  return { jobId, state, summary: '任务长时间无新增进展，尚未终止；请用 collab_status / collab_events 核查后决定继续等待或 collab_cancel' };
}

export function ready(jobs, mode) {
  const done = job => terminal(job.state);
  return mode === 'any' ? jobs.some(done) : jobs.every(done);
}

export async function waitJobs({
  reader, root, jobIds, mode = 'all', timeoutMs = 0, stallMs = 0, onStall, pollMs = 5000, partialRetryMs = 200, signal,
} = {}) {
  if (!Array.isArray(jobIds) || !jobIds.length || [...jobIds].some(id => typeof id !== 'string' || !id.trim()))
    throw new TypeError('jobIds must be a nonempty array of nonempty strings');
  if (mode !== 'any' && mode !== 'all') throw new TypeError('mode must be any or all');
  for (const [name, ms] of Object.entries({ timeoutMs, stallMs })) {
    if (!Number.isSafeInteger(ms) || ms < 0) throw new TypeError(name + ' must be a nonnegative safe integer');
  }
  if (!reader) {
    root ??= process.env.DSH_COLLAB_ROOT ?? join(homedir(), '.acpx', 'collaboration-v1');
    reader = createCollaborationReader({ root });
  }

  const start = performance.now();
  const jobs = [...new Set(jobIds)].map(jobId => ({ jobId, lastActiveAt: start, stalledNotified: false }));
  const pending = new Set(jobs);
  const deadline = timeoutMs ? start + timeoutMs : Infinity;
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
      const stalled = [];
      for (const item of pending) {
        const started = performance.now();
        if (!final && item.retryAt > started) continue;
        const { job, eventCount } = reader.progress
          ? await reader.progress(item.jobId) : { job: await reader.status(item.jobId) };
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
        const previous = item.state;
        item.state = job.state;
        if (terminal(job.state)) {
          pending.delete(item);
          continue;
        }
        const observedAt = performance.now();
        if (previous !== undefined && (previous !== job.state || item.lastEventCount !== eventCount)) {
          item.lastActiveAt = observedAt;
          item.stalledNotified = false;
        }
        item.lastEventCount = eventCount;
        if (stallMs && !item.stalledNotified && observedAt - item.lastActiveAt >= stallMs) {
          item.stalledNotified = true;
          stalled.push(stallNotificationOf(item));
        }
      }
      const satisfied = ready(jobs, mode);
      if (satisfied || final) {
        const notifications = jobs.filter(job => terminal(job.state)).map(notificationOf);
        return { timedOut: !satisfied, mode, notifications };
      }
      if (stalled.length) {
        if (!onStall) return { timedOut: false, stalled: true, mode, notifications: stalled };
        await onStall(stalled);
      }
      nextCheck = performance.now() + pollMs;
      for (const item of pending) {
        const nextStall = stallMs && !item.stalledNotified ? item.lastActiveAt + stallMs : Infinity;
        nextCheck = Math.min(nextCheck, item.retryAt ?? Infinity, nextStall);
      }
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
      'timeout-ms': { type: 'string' }, 'stall-ms': { type: 'string' }, root: { type: 'string' },
    } });
    if (values.root !== undefined && !values.root.trim()) throw new TypeError('Invalid root');
    const result = await waitJobs({
      jobIds: values.job, mode: values.mode, root: values.root && resolve(values.root),
      timeoutMs: Number(values['timeout-ms'] ?? 0), stallMs: Number(values['stall-ms'] ?? 0),
    });
    console.log(JSON.stringify(result));
    process.exitCode = result.stalled ? 3 : result.timedOut ? 2 : 0;
  } catch (error) {
    const code = error.code === 'JOB_NOT_FOUND' ? 'JOB_NOT_FOUND' : 'WAIT_FAILED';
    console.error(JSON.stringify({ error: code }));
    process.exitCode = 1;
  }
}
