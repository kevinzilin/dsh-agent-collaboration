import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';
import { notificationOf, stallNotificationOf, waitJobs } from '../collab-core/wait-jobs.mjs';

export const notifyTool = {
  name: 'collab_notify',
  description: 'Follow jobs until terminal by default while connected. After stallMs without progress (default 3 minutes), send one read-only reminder per quiet period without stopping jobs. Zero disables reminders. Explicit timeout is silent.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['jobIds'],
    properties: {
      jobIds: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 16 },
      mode: { type: 'string', enum: ['all', 'any'], default: 'all' },
      timeoutMs: { type: 'integer', minimum: 0, maximum: 3600000, default: 0, description: '0 or 1000–3600000 ms' },
      stallMs: { type: 'integer', minimum: 0, maximum: 1800000, default: 180000, description: '0 or 1000–1800000 ms' },
    },
  },
};

const fields = notifyTool.inputSchema.properties;
const fail = code => Object.assign(new Error(code), { code });
function checkThread(threadId) {
  if (typeof threadId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(threadId))
    throw fail('THREAD_UNAVAILABLE');
}

export async function enqueueCodexNotification({ threadId, notifications, codexPath, execFile = nodeExecFile, signal }) {
  checkThread(threadId);
  if (!Array.isArray(notifications) || !notifications.length || notifications.length > fields.jobIds.maxItems)
    throw fail('INVALID_INPUT');
  const payload = Array.from(notifications, item => {
    const { jobId, state, summary } = item ?? {};
    if (typeof jobId !== 'string' || !jobId.trim() || typeof state !== 'string' ||
        typeof summary !== 'string' || !summary.trim() || Object.keys(item).length !== 3)
      throw fail('INVALID_INPUT');
    // Only the manual probe can supply free text. Job summaries come from the core projection.
    const probe = notifications.length === 1 && jobId === 'wakeup-probe' && state === 'completed';
    if (!probe && summary !== notificationOf(item).summary && summary !== stallNotificationOf(item)?.summary)
      throw fail('INVALID_INPUT');
    return { jobId, state, summary };
  });
  codexPath ??= (await import('../acpx/runtime-paths.mjs')).resolveCodexLaunchPaths().codexPath;
  await promisify(execFile)(codexPath, ['queue', '--thread', threadId, '--message', JSON.stringify(payload)],
    { shell: false, windowsHide: true, timeout: 15000, signal });
}

export function createCodexNotifier({ reader, root, resolveCodexPath, enqueue = enqueueCodexNotification, maxActive = 32 }) {
  const lifetime = new AbortController();
  let active = 0;
  async function register({ threadId, jobIds, mode = fields.mode.default, timeoutMs = fields.timeoutMs.default,
    stallMs = fields.stallMs.default, signal }) {
    checkThread(threadId);
    if (!Array.isArray(jobIds) || !jobIds.length || jobIds.length > fields.jobIds.maxItems ||
        jobIds.some(id => typeof id !== 'string' || !id.trim()) || !fields.mode.enum.includes(mode) ||
        Object.entries({ timeoutMs, stallMs }).some(([key, ms]) =>
          !Number.isInteger(ms) || (ms !== 0 && ms < 1000) || ms > fields[key].maximum))
      throw fail('INVALID_INPUT');
    signal = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
    signal.throwIfAborted();
    if (active >= maxActive) throw fail('NOTIFY_LIMIT');
    active++;
    try {
      for (const id of jobIds) {
        await reader.status(id, threadId);
        signal.throwIfAborted();
      }
      const codexPath = resolveCodexPath?.();
      const scoped = {
        status: id => reader.status(id, threadId),
        progress: reader.progress && (id => reader.progress(id, threadId)),
      };
      void deliver({ reader: scoped, root, jobIds, mode, timeoutMs, stallMs, signal }, threadId, codexPath);
      return { registered: true, jobIds, mode, timeoutMs, stallMs };
    } catch (error) {
      active--;
      throw error;
    }
  }
  async function deliver(options, threadId, codexPath) {
    const { signal, reader } = options;
    async function send(batch, stall) {
      const confirmed = [];
      for (const item of batch) {
        if (signal.aborted) return;
        try {
          const job = await reader.status(item.jobId);
          if (!stall || job.state === item.state) confirmed.push(item);
        } catch {
          if (!signal.aborted) console.error('collab_notify authorization check failed');
        }
      }
      if (signal.aborted || !confirmed.length) return;
      try {
        await enqueue({ threadId, notifications: confirmed, codexPath, signal });
      } catch {
        // Child process errors may contain the command and payload.
        if (!signal.aborted) console.error(stall ? 'collab_notify stall queue failed' : 'collab_notify queue failed');
      }
    }
    try {
      const result = await waitJobs({ ...options, onStall: batch => send(batch, true) });
      if (!result.timedOut) await send(result.notifications, false);
    } catch {
      if (!signal.aborted) console.error('collab_notify wait failed');
    } finally {
      active--;
    }
  }
  return { register, dispose: () => lifetime.abort() };
}
