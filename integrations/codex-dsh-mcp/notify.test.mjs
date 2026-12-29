import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { notificationOf } from '../collab-core/wait-jobs.mjs';
import { createCodexNotifier, enqueueCodexNotification } from './notify.mjs';

const threadId = randomUUID();
const jobs = ['completed', 'failed', 'cancelled', 'unknown'].map(state =>
  ({ jobId: 'job-' + randomUUID(), state, result: 'private answer', cwd: 'private path', stack: 'private stack' }));
const jobIds = jobs.map(job => job.jobId);

test('all sends only terminal projections in one shell-free queue invocation', { timeout: 3000 }, async t => {
  const calls = [], done = Promise.withResolvers();
  const notifier = createCodexNotifier({
    reader: { status: id => jobs.find(job => job.jobId === id) },
    resolveCodexPath: () => 'trusted codex.exe',
    enqueue: args => enqueueCodexNotification({ ...args, execFile(file, argv, options, cb) {
      calls.push({ file, argv, options });
      cb(null);
      done.resolve();
    } }),
  });
  t.after(notifier.dispose);
  assert.deepEqual(await notifier.register({ threadId, jobIds }), { registered: true, jobIds, mode: 'all', timeoutMs: 900000 });
  await done.promise;
  assert.equal(calls.length, 1);
  const [{ file, argv, options }] = calls;
  assert.equal(file, 'trusted codex.exe');
  assert.deepEqual(argv, ['queue', '--thread', threadId, '--message', JSON.stringify(jobs.map(notificationOf))]);
  assert.equal(options.shell, false);
  assert.equal(options.windowsHide, true);
});

test('queue rejects invalid threads, nonterminal states and extra payload fields before launch', async () => {
  const valid = notificationOf(jobs[0]);
  const send = (threadId, notifications) => enqueueCodexNotification({ threadId, notifications,
    codexPath: 'fake', execFile: () => assert.fail('unexpected launch') });
  await assert.rejects(send(threadId + ' --resume', [valid]), { code: 'THREAD_UNAVAILABLE' });
  for (const bad of [[], [null], [{ ...valid, state: 'running' }], [{ ...valid, summary: 'private' }], [{ ...valid, cwd: 'private' }], [jobs[0]]])
    await assert.rejects(send(threadId, bad), { code: 'INVALID_INPUT' });
});

test('any reports only finished jobs, but all times out silently even with partial results', { timeout: 4000 }, async t => {
  const sent = [];
  const notifier = createCodexNotifier({ maxActive: 1, reader: { status(id) {
    if (id === jobIds[0]) return jobs[0];
    return { jobId: id, state: 'running' };
  } }, enqueue: ({ notifications }) => sent.push(notifications) });
  t.after(notifier.dispose);
  const args = { threadId, jobIds: jobIds.slice(0, 2), timeoutMs: 1000 };
  await notifier.register({ ...args, mode: 'any' });
  await setImmediate();
  assert.deepEqual(sent, [[notificationOf(jobs[0])]]);
  await notifier.register(args);
  await setTimeout(1100);
  assert.equal(sent.length, 1);
  await notifier.register(args);
});

test('queue failure releases capacity without retrying or logging the command', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const enqueue = t.mock.fn(async () => { throw Error('private command'); });
  const notifier = createCodexNotifier({ reader: { status: () => jobs[0] }, maxActive: 1, enqueue });
  t.after(notifier.dispose);
  const args = { threadId, jobIds: [jobIds[0]] };
  await notifier.register(args);
  await setImmediate();
  assert.equal(enqueue.mock.callCount(), 1);
  assert.equal(log.mock.callCount(), 1);
  assert.doesNotMatch(log.mock.calls[0].arguments.join(' '), /private/);
  await notifier.register(args);
  notifier.dispose();
});

test('active limit includes pending authorization and cancellation frees the slot', async t => {
  const pending = Promise.withResolvers(), controller = new AbortController();
  const sent = [];
  const notifier = createCodexNotifier({ reader: { status: () => pending.promise }, maxActive: 1, enqueue: n => sent.push(n) });
  t.after(notifier.dispose);
  const args = { threadId, jobIds: [jobIds[0]] };
  const first = notifier.register({ ...args, signal: controller.signal });
  await assert.rejects(notifier.register(args), { code: 'NOTIFY_LIMIT' });
  controller.abort();
  pending.resolve(jobs[0]);
  await assert.rejects(first, { name: 'AbortError' });
  await notifier.register(args);
  notifier.dispose();
  await setImmediate();
  assert.deepEqual(sent, []);
});
