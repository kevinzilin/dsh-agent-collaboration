import { notificationOf, waitJobs as observe } from '../../integrations/collab-core/wait-jobs.mjs';

export function validateBatch(items, mode, timeoutMs) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 8) throw new TypeError('Expected 1..8 tasks');
  if (mode !== 'all' && mode !== 'any') throw new TypeError('Expected all or any');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new TypeError('Invalid batch timeout');
}

// Only the observer receives the cancellation signal; it never owns a worker.
export async function runBatch({ items, mode = 'all', timeoutMs = 900000, signal,
  startItem, waitJobs = observe, reader, root }) {
  validateBatch(items, mode, timeoutMs);
  signal?.throwIfAborted();
  const admissions = await Promise.allSettled(Array.from(items, async item => {
    const { jobId } = await startItem(item);
    if (typeof jobId !== 'string' || !jobId.trim()) throw new Error('Missing receipt');
    return jobId;
  }));
  const jobIds = [], notifications = [];
  admissions.forEach((entry, index) => {
    if (entry.status === 'fulfilled') jobIds.push(entry.value);
    // Indexed placeholders are not journal IDs. ANY/ALL observe admitted jobs only.
    else notifications.push({ jobId: `dispatch:${index + 1}`, state: 'failed', summary: '未取得受理回执，请核查原会话，勿重发' });
  });
  const result = jobIds.length ? await waitJobs({ reader, root, jobIds, mode, timeoutMs, signal })
    : { timedOut: false, notifications: [] };
  notifications.push(...result.notifications.map(notificationOf));
  const pendingJobIds = jobIds.filter(id => !notifications.some(n => n.jobId === id));
  return { timedOut: result.timedOut, mode, notifications, pendingJobIds };
}
