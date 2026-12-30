import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { notificationOf, stallNotificationOf } from '../collab-core/wait-jobs.mjs';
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
  assert.deepEqual(await notifier.register({ threadId, jobIds }), {
    registered: true, jobIds, mode: 'all', timeoutMs: 0, stallMs: 180000,
  });
  await done.promise;
  assert.equal(calls.length, 1);
  const [{ file, argv, options }] = calls;
  assert.equal(file, 'trusted codex.exe');
  assert.deepEqual(argv, ['queue', '--thread', threadId, '--message', JSON.stringify(jobs.map(notificationOf))]);
  assert.equal(options.shell, false);
  assert.equal(options.windowsHide, true);
});

test('queue accepts only fixed reminders for pending jobs and rejects extra fields', async () => {
  const valid = notificationOf(jobs[0]);
  const reminders = ['accepted', 'running', 'cancelling'].map(state => stallNotificationOf({ jobId: valid.jobId, state }));
  await enqueueCodexNotification({ threadId, notifications: reminders, codexPath: 'fake',
    execFile(file, argv, options, cb) { assert.deepEqual(JSON.parse(argv.at(-1)), reminders); cb(null); } });
  const send = (threadId, notifications) => enqueueCodexNotification({ threadId, notifications,
    codexPath: 'fake', execFile: () => assert.fail('unexpected launch') });
  await assert.rejects(send(threadId + ' --resume', [valid]), { code: 'THREAD_UNAVAILABLE' });
  for (const bad of [[], [null], [{ ...valid, state: 'running' }], [{ ...valid, summary: 'private' }],
    [{ ...reminders[0], state: 'completed' }], [{ ...reminders[1], summary: 'private' }], [{ ...valid, cwd: 'private' }], [jobs[0]]])
    await assert.rejects(send(threadId, bad), { code: 'INVALID_INPUT' });
});

test('registration enforces zero or the allowed millisecond range', async t => {
  const notifier = createCodexNotifier({ reader: { status: () => jobs[0] }, enqueue() {} });
  t.after(notifier.dispose);
  const args = { threadId, jobIds: [jobIds[0]] };
  for (const [key, max] of [['timeoutMs', 3600000], ['stallMs', 1800000]]) {
    for (const ms of [-1, 1, 999, 1000.5, max + 1, '1000'])
      await assert.rejects(notifier.register({ ...args, [key]: ms }), { code: 'INVALID_INPUT' });
    for (const ms of [0, 1000, max])
      assert.equal((await notifier.register({ ...args, [key]: ms }))[key], ms);
  }
});

test('failed stall delivery is redacted and cancellation still reaches the thread', { timeout: 10000 }, async t => {
  const log = t.mock.method(console, 'error', () => {});
  const jobId = jobIds[0], sent = [], done = Promise.withResolvers();
  let state = 'running';
  const reader = {
    status: () => ({ jobId, state }),
    progress(id, thread) {
      assert.equal(thread, threadId);
      return { job: { jobId: id, state }, eventCount: 1 };
    },
  };
  const notifier = createCodexNotifier({ reader, async enqueue({ notifications }) {
    sent.push(notifications);
    if (state === 'running') {
      state = 'cancelled';
      throw Error('private command');
    }
    done.resolve();
  } });
  t.after(notifier.dispose);
  await notifier.register({ threadId, jobIds: [jobId], stallMs: 1000 });
  await done.promise;
  assert.deepEqual(sent, [[stallNotificationOf({ jobId, state: 'running' })], [notificationOf({ jobId, state })]]);
  assert.equal(log.mock.callCount(), 1);
  assert.doesNotMatch(log.mock.calls[0].arguments.join(' '), /private/);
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
