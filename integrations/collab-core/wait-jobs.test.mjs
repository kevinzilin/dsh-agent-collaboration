import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCollaborationReader } from './index.mjs';
import { notificationOf, ready, waitJobs } from './wait-jobs.mjs';

async function fixture(t, withJobs = true) {
  const root = await mkdtemp(join(tmpdir(), 'collab-wait-'));
  t.after(() => rm(root, { recursive: true }));
  if (withJobs) await mkdir(join(root, 'jobs'));
  return root;
}

function record(jobId, state, version = 1) {
  const job = {
    schemaVersion: 1, jobId, state, version, channelId: 'ch-test', requestId: jobId,
    backend: 'dsh', cwd: 'private-path', session: 'fixture', createdAt: '', updatedAt: '',
    owner: { pid: process.pid, host: hostname(), token: 'private-token' }, payloadHash: 'a'.repeat(64),
  };
  return JSON.stringify({ schemaVersion: 1, job, events: [] }) + '\n';
}

async function journal(root, state, tail = '') {
  const jobId = `job-${randomUUID()}`;
  const path = join(root, 'jobs', `${jobId}.jsonl`);
  await writeFile(path, record(jobId, state) + tail);
  return { jobId, path };
}

test('notifications allow only ID, state and a fixed summary; ready handles any/all', () => {
  const summaries = {
    completed: '任务已完成，请读取 collab_result', failed: '任务失败，请读取原任务错误',
    cancelled: '任务已确认取消', unknown: '执行结果未确认，请核查原任务，勿重发',
  };
  const jobs = Object.keys(summaries).map(state => ({ jobId: 'one', state }));
  for (const job of jobs) {
    const secret = { prompt: 'secret', result: 'body', error: new Error(), cwd: 'path', token: 'credential' };
    assert.deepEqual(notificationOf({ ...job, ...secret }), { ...job, summary: summaries[job.state] });
  }
  assert.equal(ready(jobs, 'all'), true);
  jobs.push({ state: 'running' });
  assert.equal(ready(jobs, 'all'), false);
  assert.equal(ready(jobs, 'any'), true);
  assert.equal(ready([{ state: 'cancelling' }], 'any'), false);
});

test('reject invalid inputs before accessing any reader', async () => {
  const reader = { status: () => assert.fail('unexpected read') };
  for (const jobIds of [undefined, 'x', [], [''], ['x', ' '], [1], [null]]) {
    await assert.rejects(waitJobs({ reader, jobIds }), /jobIds/);
  }
  for (const ms of [-1, 1.5, Infinity, '10', Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(waitJobs({ reader, jobIds: ['x'], timeoutMs: ms }), /timeoutMs/);
    await assert.rejects(waitJobs({ reader, jobIds: ['x'], stallMs: ms }), /stallMs/);
  }
  await assert.rejects(waitJobs({ reader, jobIds: ['x'], mode: 'either' }), /mode/);
});

test('continuous public events keep an unlimited wait active across stall deadlines', async () => {
  let eventCount = 0;
  const reader = { progress: () => ({ job: { state: ++eventCount === 6 ? 'completed' : 'running' }, eventCount }) };
  const result = await waitJobs({ reader, jobIds: ['x'], timeoutMs: 0, stallMs: 10, pollMs: 10000,
    signal: AbortSignal.timeout(2000) });
  assert.equal(result.notifications[0].state, 'completed');
});

test('only new events or a changed state rearm a quiet job until cancellation', async () => {
  const notices = [];
  let scan = 0;
  const reader = { progress() {
    scan++;
    const state = scan >= 12 ? 'cancelled' : scan >= 8 ? 'cancelling' : 'running';
    return { job: { state, version: scan }, eventCount: scan < 5 ? 4 : 5 };
  } };
  const result = await waitJobs({ reader, jobIds: ['x'], stallMs: 5, pollMs: 12,
    onStall: async batch => notices.push(...batch.map(n => n.state)) });
  assert.deepEqual(notices, ['running', 'running', 'cancelling']);
  assert.equal(result.notifications[0].state, 'cancelled');
});

test('already completed jobs return on the first scan without taking a lock; duplicate IDs collapse', async t => {
  const root = await fixture(t);
  const { jobId } = await journal(root, 'completed');
  await writeFile(join(root, 'transaction.lock'), 'held');
  const actual = createCollaborationReader({ root });
  let calls = 0;
  const reader = { status(id) { calls++; return actual.status(id); } };
  const result = await waitJobs({ root, reader, jobIds: [jobId, jobId], timeoutMs: 1000 });
  assert.deepEqual(result, { timedOut: false, mode: 'all', notifications: [notificationOf({ jobId, state: 'completed' })] });
  assert.equal(calls, 1);
  assert.equal(await readFile(join(root, 'transaction.lock'), 'utf8'), 'held');
});

test('any catches a burst during the first read, scans serially and returns only terminal jobs', async t => {
  const root = await fixture(t);
  const first = await journal(root, 'running'), second = await journal(root, 'running');
  const actual = createCollaborationReader({ root });
  let active = false;
  const calls = [];
  const reader = { async status(id) {
    assert.equal(active, false);
    active = true;
    calls.push(id);
    const snapshot = await actual.status(id);
    if (calls.length === 1) {
      await appendFile(first.path, record(id, 'running', 2));
      await appendFile(first.path, record(id, 'failed', 3));
    }
    active = false;
    return snapshot;
  } };
  const start = performance.now();
  const jobIds = [first.jobId, second.jobId];
  const result = await waitJobs({ root, reader, jobIds, mode: 'any', pollMs: 10000, timeoutMs: 3000 });
  assert.ok(performance.now() - start < 2500, 'watch should wake the waiter before the deadline');
  assert.deepEqual(calls, [...jobIds, ...jobIds]);
  assert.deepEqual(result, { timedOut: false, mode: 'any', notifications: [notificationOf({ jobId: first.jobId, state: 'failed' })] });
});

test('all falls back to polling without a jobs directory, skips finished IDs and preserves input order', async t => {
  const root = await fixture(t, false);
  const calls = [];
  const reader = { status(jobId) {
    calls.push(jobId);
    const state = jobId === 'b' ? 'cancelled' : calls.length === 1 ? 'running' : 'completed';
    return { jobId, state };
  } };
  const start = performance.now();
  const result = await waitJobs({ root, reader, jobIds: ['a', 'b', 'a'], pollMs: 30, timeoutMs: 2000 });
  const elapsed = performance.now() - start;
  assert.ok(elapsed >= 25 && elapsed < 1500);
  assert.deepEqual(calls, ['a', 'b', 'a']);
  assert.deepEqual(result, { timedOut: false, mode: 'all', notifications: [
    notificationOf({ jobId: 'a', state: 'completed' }), notificationOf({ jobId: 'b', state: 'cancelled' }),
  ] });
  assert.deepEqual(await readdir(root), []);
});

test('timeout reports confirmed jobs only and never cancels or rewrites the journal', async t => {
  const root = await fixture(t);
  const done = await journal(root, 'failed'), active = await journal(root, 'running');
  const before = await readFile(active.path);
  const result = await waitJobs({ root, jobIds: [done.jobId, active.jobId], timeoutMs: 40 });
  assert.deepEqual(result, { timedOut: true, mode: 'all', notifications: [notificationOf({ jobId: done.jobId, state: 'failed' })] });
  assert.deepEqual(await readFile(active.path), before);
  assert.deepEqual(await readdir(root), ['jobs']);
});

test('a last read at the deadline can satisfy the wait even without a wakeup', async () => {
  let calls = 0;
  const reader = { status: jobId => ({ jobId, state: ++calls === 1 ? 'running' : 'completed' }) };
  const result = await waitJobs({ reader, jobIds: ['x'], timeoutMs: 30 });
  assert.equal(result.timedOut, false);
  assert.equal(calls, 2);
});

test('a split JSONL write is reread after 200ms even when watch and poll wake earlier', async t => {
  const root = await fixture(t);
  const { jobId, path } = await journal(root, 'running', '{');
  const actual = createCollaborationReader({ root });
  const reads = [];
  const reader = { async status(id) {
    reads.push(performance.now());
    const snapshot = await actual.status(id);
    if (reads.length === 1) {
      assert.equal(snapshot.state, 'unknown');
      assert.equal(snapshot.observationCode, 'INCOMPLETE_JOURNAL');
      await appendFile(path, record(id, 'completed', 2).slice(1));
    }
    return snapshot;
  } };
  const result = await waitJobs({ root, reader, jobIds: [jobId], pollMs: 20, timeoutMs: 2000 });
  assert.equal(reads.length, 2);
  assert.ok(reads[1] - reads[0] >= 195);
  assert.deepEqual(result.notifications, [notificationOf({ jobId, state: 'completed' })]);
});

test('an incomplete tail stays untouched: no early unknown at timeout, then confirmation after one retry', async t => {
  const root = await fixture(t);
  const { jobId, path } = await journal(root, 'running', '{');
  const before = await readFile(path);
  const early = await waitJobs({ root, jobIds: [jobId], timeoutMs: 25, partialRetryMs: 5000 });
  assert.deepEqual(early, { timedOut: true, mode: 'all', notifications: [] });
  const actual = createCollaborationReader({ root });
  let calls = 0;
  const reader = { status(id) { calls++; return actual.status(id); } };
  const result = await waitJobs({ reader, root, jobIds: [jobId], timeoutMs: 1000, partialRetryMs: 30 });
  assert.equal(calls, 2);
  assert.deepEqual(result.notifications, [notificationOf({ jobId, state: 'unknown' })]);
  assert.deepEqual(await readFile(path), before);
});

test('stored unknown and unavailable owner require no retry, even alongside a projected unknown', async () => {
  const jobs = [
    { jobId: 'tail', storedState: 'running', observationCode: 'INCOMPLETE_JOURNAL' },
    { jobId: 'stored', storedState: 'unknown', observationCode: 'INCOMPLETE_JOURNAL' },
    { jobId: 'owner', storedState: 'running', observationCode: 'OWNER_UNAVAILABLE' },
    { jobId: 'durable' },
  ];
  const reader = { status: id => ({ ...jobs.find(j => j.jobId === id), state: 'unknown' }) };
  const result = await waitJobs({ reader, jobIds: jobs.map(j => j.jobId), mode: 'any', timeoutMs: 500, partialRetryMs: 5000 });
  assert.deepEqual(result.notifications, jobs.slice(1).map(j => notificationOf({ ...j, state: 'unknown' })));
});

test('abort and reader errors release listeners and allow immediate Windows directory removal', async t => {
  const root = await fixture(t);
  const controller = new AbortController();
  const reader = { status(jobId) { setImmediate(() => controller.abort()); return { jobId, state: 'running' }; } };
  await assert.rejects(waitJobs({ root, reader, jobIds: ['x'], signal: controller.signal }), { name: 'AbortError' });
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  const { signal } = new AbortController();
  await assert.rejects(waitJobs({ root, jobIds: [`job-${randomUUID()}`], signal }), { code: 'JOB_NOT_FOUND' });
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  await rm(join(root, 'jobs'), { recursive: true });
});

test('CLI emits exactly one safe JSON line for completion, timeout, stall or error', async t => {
  const root = await fixture(t);
  const { jobId } = await journal(root, 'completed');
  const active = await journal(root, 'running');
  const cli = fileURLToPath(new URL('./wait-jobs.mjs', import.meta.url));
  function run(code, ...args) {
    const child = spawnSync(process.execPath, [cli, ...args], {
      encoding: 'utf8', timeout: 5000, env: { ...process.env, DSH_COLLAB_ROOT: root },
    });
    assert.ifError(child.error);
    assert.equal(child.status, code, child.stderr);
    assert.equal(code === 1 ? child.stdout : child.stderr, '');
    const output = code === 1 ? child.stderr : child.stdout;
    assert.match(output, /^[^\r\n]+\r?\n$/);
    return JSON.parse(output);
  }
  assert.deepEqual(run(0, '--root', root, '--job', active.jobId, '--job', jobId, '--mode', 'any'), {
    timedOut: false, mode: 'any', notifications: [notificationOf({ jobId, state: 'completed' })],
  });
  assert.deepEqual(run(2, '--job', active.jobId, '--timeout-ms', '35'), { timedOut: true, mode: 'all', notifications: [] });
  const before = await readFile(active.path);
  assert.deepEqual(run(3, '--job', active.jobId, '--timeout-ms', '0', '--stall-ms', '25'), {
    timedOut: false, stalled: true, mode: 'all', notifications: [{ jobId: active.jobId, state: 'running',
      summary: '任务长时间无新增进展，尚未终止；请用 collab_status / collab_events 核查后决定继续等待或 collab_cancel' }],
  });
  assert.deepEqual(await readFile(active.path), before);
  assert.deepEqual(run(1, '--job', `job-${randomUUID()}`), { error: 'JOB_NOT_FOUND' });
  assert.deepEqual(run(1, '--job', jobId, '--mode', 'private-secret'), { error: 'WAIT_FAILED' });
  assert.deepEqual(run(1, '--private-secret'), { error: 'WAIT_FAILED' });
});
