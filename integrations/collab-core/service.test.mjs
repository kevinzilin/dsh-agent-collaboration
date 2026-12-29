import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, readdir, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCollaborationService, createCollaborationReader } from './index.mjs';
import { projectEvent } from './projection.mjs';
const fixture = fileURLToPath(new URL('./process-fixture.mjs', import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function setup(t, execute) {
  const root = await mkdtemp(join(tmpdir(), 'collab-core-test-'));
  const service = createCollaborationService({ root, execute });
  t.after(async () => { await service.close(); await sleep(80); await rm(root, { recursive: true, force: true }); });
  const input = { backend: 'codex', cwd: root, session: 'test', requestId: 'req-1', prompt: 'synthetic prompt' };
  return { root, service, input };
}
async function state(service, id, target) {
  for (let i = 0; i < 200; i++) { const job = await service.status(id); if (job.state === target) return job; await sleep(10); }
  assert.fail(`Did not reach ${target}`);
}
async function report(path) {
  for (let i = 0; i < 300; i++) {
    try { return JSON.parse(await readFile(path, 'utf8')); } catch (e) { if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e; }
    await sleep(10);
  }
  assert.fail('Child report timed out');
}
function child(root, path, mode, requestId) {
  // No pipes, real model, user scope, credentials, network or installed runner.
  const process = spawn(globalThis.process.execPath, [fixture, root, path, mode, requestId], { stdio: 'ignore' });
  process.done = new Promise((resolve, reject) => { process.once('error', reject); process.once('exit', code => resolve(code)); });
  return process;
}

test('root and executor required; input fields and elevated permissions fail closed', async t => {
  assert.throws(() => createCollaborationService({ execute() {} }), { code: 'INVALID_ROOT' });
  assert.throws(() => createCollaborationService({ root: '/tmp' }), { code: 'INVALID_EXECUTOR' });
  const { service, input } = await setup(t, async () => ({ text: 'ok' }));
  for (const patch of [{ permissions: 'approve-all' }, { timeout: 2 }, { cwd: 'relative' }, { requestId: '../bad' }, { raw: 'secret' }]) {
    await assert.rejects(service.send({ ...input, ...patch }), { code: 'INVALID_INPUT' });
  }
  assert.deepEqual((await service.list()).jobs, []);
});

test('send is asynchronous, persistent idempotency and conflicts survive restart', async t => {
  let calls = 0;
  const { root, service, input } = await setup(t, async () => { calls++; return { text: 'answer' }; });
  const first = await service.send(input);
  assert.equal(first.state, 'accepted'); assert.equal(calls, 0);
  assert.equal((await service.send(input)).jobId, first.jobId);
  await assert.rejects(service.send({ ...input, prompt: 'different' }), { code: 'REQUEST_CONFLICT' });
  const done = await service.wait(first.jobId, 3000);
  assert.equal(done.job.state, 'completed'); assert.equal(calls, 1);
  const reopened = createCollaborationService({ root, execute: async () => { assert.fail('must not replay'); } });
  t.after(() => reopened.close());
  assert.equal((await reopened.send(input)).jobId, first.jobId);
  assert.equal((await reopened.result(first.jobId)).result.answer, 'answer');
});

test('reader applies async workspace decisions inside caller scope and before offset, limit and hasMore', async t => {
  const { root, service, input } = await setup(t, async () => ({ text: 'done' }));
  for (const requestId of ['oldest', 'third', 'second', 'denied', 'foreign', 'newest']) {
    const { jobId } = await service.send({ ...input, requestId });
    await service.wait(jobId, 3000);
  }
  const reader = createCollaborationReader({ root, canAccess: job => job.requestId !== 'foreign' });
  const seen = [];
  const authorize = async job => {
    seen.push(job.requestId);
    return job.requestId !== 'denied';
  };
  const middle = await reader.list({ offset: 1, limit: 1, authorize });
  assert.deepEqual(seen, ['newest', 'denied', 'second', 'third']);
  assert.deepEqual(middle.jobs.map(job => job.requestId), ['second']);
  assert.equal(middle.hasMore, true);
  const last = await reader.list({ limit: 1, authorize: async job => job.requestId === 'oldest' });
  assert.deepEqual(last.jobs.map(job => job.requestId), ['oldest']);
  assert.equal(last.hasMore, false);
});

test('channel identity is exact backend/cwd/session and active channel is exclusive', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { service, input, root } = await setup(t, async () => { await gate; return { text: 'ok' }; });
  const first = await service.send(input);
  await assert.rejects(service.send({ ...input, requestId: 'other' }), { code: 'CHANNEL_BUSY' });
  const second = await service.send({ ...input, backend: 'antigravity', requestId: 'second' });
  const third = await service.send({ ...input, cwd: join(root, 'nested'), requestId: 'third' });
  assert.equal(new Set([first.channelId, second.channelId, third.channelId]).size, 3);
  release(); await Promise.all([first, second, third].map(j => service.wait(j.jobId, 3000)));
});

test('1005 public events and long body page without cursor duplicates; no private fields on disk', async t => {
  const body = 'public text '.repeat(150);
  const { service, input, root } = await setup(t, async (_, { onEvent }) => {
    await onEvent({ type: 'text_delta', stream: 'thought', tag: 'agent_thought_chunk', text: 'PRIVATE_THOUGHT' });
    await onEvent({ type: 'unknownraw', text: 'UNKNOWN_RAW' });
    await onEvent({ type: 'text_delta', stream: 'output', tag: 'agent_message_chunk', text: 'Bearer abcdefghijklmnop', credentials: 'CREDENTIAL_FIELD' });
    await onEvent({ type: 'tool_call', toolCallId: 'tool-1', kind: 'execute', status: 'in_progress', title: 'SECRET_TITLE', rawInput: 'SECRET_INPUT' });
    for (let i = 0; i < 1005; i++) onEvent({ type: 'text_delta', stream: 'output', tag: 'agent_message_chunk', text: `${i}:public` });
    return { text: body, reasoning: 'PRIVATE_RESULT', credentials: 'PRIVATE_AUTH', raw: 'RAW_RESULT', warnings: ['api_key=abcdefghijk'] };
  });
  const job = await service.send({ ...input, prompt: 'public password=abcdefgh' });
  assert.equal((await service.wait(job.jobId, 30000)).job.state, 'completed');
  let cursor = 0; const all = [];
  do { const page = await service.events({ jobId: job.jobId, afterSeq: cursor, limit: 67 }); all.push(...page.events); assert.ok(page.nextSeq > cursor); cursor = page.nextSeq; if (!page.hasMore) break; } while (true);
  assert.deepEqual(all.map(e => e.seq), Array.from({ length: all.length }, (_, i) => i + 1));
  assert.equal(all.filter(e => e.kind === 'message.delta').length, 1006);
  assert.equal((await service.result(job.jobId)).result.answer, body);
  const disk = await readFile(join(root, 'jobs', `${job.jobId}.jsonl`), 'utf8');
  for (const secret of ['PRIVATE_THOUGHT', 'UNKNOWN_RAW', 'CREDENTIAL_FIELD', 'SECRET_TITLE', 'SECRET_INPUT', 'PRIVATE_RESULT', 'PRIVATE_AUTH', 'RAW_RESULT', 'abcdefgh']) assert.ok(!disk.includes(secret), secret);
  assert.ok(disk.includes('[REDACTED]'));
});

test('public projection rejects ambiguous shapes and nested raw content', () => {
  assert.equal(projectEvent({ type: 'text_delta', stream: 'output', text: 'unknown origin' }), null);
  assert.equal(projectEvent({ kind: 'message.delta', visibility: 'public', actor: { role: 'assistant' }, stream: 'reasoning', payload: { text: 'private' } }), null);
  assert.deepEqual(projectEvent({ type: 'tool_call', toolCallId: 'x', status: 'completed', kind: 'execute', exitCode: 0, env: { secret: 'x' } }), { kind: 'tool.completed', role: 'assistant', toolCallId: 'x', payload: { status: 'completed', toolKind: 'execute', exitCode: 0 } });
});

test('ACP tool update tags and terminal statuses map to correct activity kinds', () => {
  const base = { type: 'tool_call', tag: 'tool_call_update', toolCallId: 'call-1' };
  for (const [status, expected] of [['completed', 'tool.completed'], ['failed', 'tool.failed'], ['in_progress', 'tool.updated'], ['cancelled', 'tool.updated']]) {
    assert.equal(projectEvent({ ...base, status }).kind, expected);
  }
  assert.equal(projectEvent({ type: 'tool_call', toolCallId: 'call-1', status: 'pending' }).kind, 'tool.started');
  assert.equal(projectEvent({ type: 'tool_call_update', toolCallId: 'call-1', status: 'in_progress' }).kind, 'tool.updated');
});

test('explicit unresolved outcomes and non-string bodies cannot report completion', async t => {
  for (const output of [{ status: 'unknown', text: 'partial' }, {status:'unknown',text:'partial',error:{code:'CLEANUP_FAILED'}}, { text: null }, { answer: 42 }, { status: 'running', ok: true, text: 'partial' }]) {
    const { service, input } = await setup(t, async () => output);
    const job = await service.send(input);
    assert.equal((await service.wait(job.jobId, 3000)).job.state, 'unknown');
    assert.equal((await service.result(job.jobId)).result.answer,'');
    assert.ok(!(await service.events({jobId:job.jobId})).events.some(e=>e.kind==='message.completed' && e.actor.role==='assistant'));
  }
});

test('result warnings, limitations and truncation are visible through events alone', async t => {
  const { service, input } = await setup(t, async () => ({ text: 'partial answer', truncated: true, traceWarning: 'trace incomplete', limitations: ['Source did not provide file evidence.'] }));
  const job = await service.send(input); await service.wait(job.jobId, 3000);
  const page = await service.events({ jobId: job.jobId });
  assert.equal(page.gap, true);
  const reasons = page.events.filter(e => e.kind === 'observation.gap').map(e => e.payload.reason);
  assert.ok(reasons.includes('trace incomplete'));
  assert.ok(reasons.includes('Source did not provide file evidence.'));
  assert.ok(reasons.some(reason => /truncated/.test(reason)));
  assert.equal(page.events.find(e => e.messageId === `${job.jobId}:answer`).payload.truncated, true);
});

test('wait timeout does not cancel; conditional cancel requires acknowledgement and completion wins', async t => {
  let release;
  const { service, input } = await setup(t, async (_, { signal }) => new Promise(resolve => { release = () => resolve({ text: 'won completion' }); signal.addEventListener('abort', () => {}, { once: true }); }));
  const job = await service.send(input);
  const running = await state(service, job.jobId, 'running');
  assert.equal((await service.wait(job.jobId, 1)).timedOut, true);
  await assert.rejects(service.cancel(job.jobId, 1), { code: 'VERSION_CONFLICT' });
  const cancelling = await service.cancel(job.jobId, running.version);
  assert.equal(cancelling.state, 'cancelling');
  release();
  assert.equal((await service.wait(job.jobId, 3000)).job.state, 'completed');
});

test('confirmed cancellation versus abort-only unknown, no automatic retry', async t => {
  const { service, input } = await setup(t, async (_, { signal }) => new Promise(resolve => signal.addEventListener('abort', () => resolve({ status: 'cancelled', cancellationConfirmed: true }), { once: true })));
  const job = await service.send(input); const running = await state(service, job.jobId, 'running');
  await service.cancel(job.jobId, running.version);
  assert.equal((await service.wait(job.jobId, 3000)).job.state, 'cancelled');
  const other = await setup(t, async (_, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('Bearer PRIVATE_DETAIL'), { code: 'ABORTED' })), { once: true })));
  const second = await other.service.send(other.input); const active = await state(other.service, second.jobId, 'running');
  await other.service.cancel(second.jobId, active.version);
  assert.equal((await other.service.wait(second.jobId, 3000)).job.state, 'unknown');
  await assert.rejects(other.service.send({ ...other.input, requestId: 'next' }), { code: 'CHANNEL_BUSY' });
  assert.ok(!JSON.stringify(await other.service.result(second.jobId)).includes('PRIVATE_DETAIL'));
});

test('cross-process active lease survives observer creation; process death becomes unknown and stays blocked', async t => {
  const { root, service, input } = await setup(t, async () => { assert.fail('must not execute'); });
  const firstPath = join(root, 'first.json');
  const first = child(root, firstPath, 'hold', 'child');
  t.after(async () => { if (first.exitCode === null) first.kill(); await first.done; });
  const firstReport = await report(firstPath);
  assert.ok(['accepted', 'running'].includes((await service.status(firstReport.job.jobId)).state));
  const secondPath = join(root, 'second.json');
  const second = child(root, secondPath, 'complete', 'other');
  assert.equal(await second.done, 0);
  assert.equal((await report(secondPath)).error.code, 'CHANNEL_BUSY');
  // Avoid terminating during a transaction: status above returned after lock release.
  await state(service, firstReport.job.jobId, 'running');
  first.kill(); await first.done;
  const reader = createCollaborationReader({ root });
  const journalPath = join(root, 'jobs', `${firstReport.job.jobId}.jsonl`);
  const beforeRead = await readFile(journalPath, 'utf8');
  const observed = await reader.status(firstReport.job.jobId);
  assert.equal(observed.state, 'unknown');
  assert.equal(observed.storedState, 'running');
  assert.equal(observed.observationGap, true);
  assert.equal(observed.observationCode, 'OWNER_UNAVAILABLE');
  assert.equal((await reader.list()).jobs[0].state, 'unknown');
  assert.equal(await readFile(journalPath, 'utf8'), beforeRead);
  const recovered = await service.status(firstReport.job.jobId);
  assert.deepEqual(recovered.observationDetails.reasons.map(r => r.code), ['OWNER_UNAVAILABLE']);
  assert.equal(recovered.state, 'unknown');
  assert.equal((await service.events({ jobId: recovered.jobId })).gap, true);
  await assert.rejects(service.send({ ...input, requestId: 'next' }), { code: 'CHANNEL_BUSY' });
});

test('completed child jobs release their channel lease', async t => {
  const { root, service, input } = await setup(t, async () => ({ text: 'next' }));
  const path = join(root, 'child.json');
  const proc = child(root, path, 'complete', 'child');
  assert.equal(await proc.done, 0);
  const completed = (await report(path)).job;
  assert.equal(completed.state, 'completed');
  const next = await service.send(input);
  assert.equal((await service.wait(next.jobId, 3000)).job.state, 'completed');
});

test('cross-process cancellation reaches only the owned executor signal', async t => {
  const { root, service } = await setup(t, async () => assert.fail('observer must not execute'));
  const path = join(root, 'cancel.json');
  const proc = child(root, path, 'cancel', 'child');
  t.after(async () => { if (proc.exitCode === null) proc.kill(); await proc.done; });
  const job = (await report(path)).job;
  const running = await state(service, job.jobId, 'running');
  await service.cancel(job.jobId, running.version);
  assert.equal((await service.wait(job.jobId, 3000)).job.state, 'cancelled');
  assert.equal(await proc.done, 0);
});

test('runner sink warnings and gaps survive final success and failure, terminal events are not completion', async t => {
  let release;
  const { service, input } = await setup(t, async (_, { onEvent }) => {
    await onEvent({ type: 'turn_result', status: 'completed', backendReported: true });
    await new Promise(resolve => { release = resolve; });
    return { text: 'public answer', eventWarning: 'event stream incomplete', eventGap: { code: 'SINK_TIMEOUT', droppedEvents: 3, deliveryUncertain: true, credentials: 'SECRET' } };
  });
  const job = await service.send(input); await state(service, job.jobId, 'running');
  while (!release) await sleep(5);
  assert.equal((await service.result(job.jobId)).result, null);
  release(); await service.wait(job.jobId, 3000);
  const result = (await service.result(job.jobId)).result;
  assert.equal(result.eventGap.droppedEvents, 3);
  assert.ok(result.warnings.includes('event stream incomplete'));
  assert.equal((await service.events({ jobId: job.jobId })).gap, true);
  assert.ok(!JSON.stringify(result).includes('SECRET'));
  const other = await setup(t, async () => { throw Object.assign(new Error('private error'), { code: 'TURN_FAILED', details: { eventWarning: 'lost events', eventGap: { code: 'SINK_ERROR', droppedEvents: 1, deliveryUncertain: true } } }); });
  const failed = await other.service.send(other.input); await other.service.wait(failed.jobId, 3000);
  assert.equal((await other.service.events({ jobId: failed.jobId })).gap, true);
  assert.equal((await other.service.result(failed.jobId)).result.eventGap.droppedEvents, 1);
});

test('incomplete tail recovery is explicit; malformed complete records fail closed', async t => {
  const { root, service, input } = await setup(t, async () => ({ text: 'ok' }));
  const job = await service.send(input); await service.wait(job.jobId, 3000);
  const path = join(root, 'jobs', `${job.jobId}.jsonl`);
  await appendFile(path, '{"incomplete":');
  const page = await service.events({ jobId: job.jobId });
  assert.equal(page.gap, true); assert.equal(page.events.at(-1).kind, 'observation.gap');
  assert.equal(page.events.at(-1).payload.code, 'INCOMPLETE_JOURNAL');
  assert.equal((await service.result(job.jobId)).result.answer, 'ok');
  await appendFile(path, 'not json\n');
  await assert.rejects(service.status(job.jobId), { code: 'STORE_CORRUPT' });
});

test('reader rejects injected private fields and unknown stored event kinds', async t => {
  const { root, service, input } = await setup(t, async () => ({ text: 'public' }));
  const job = await service.send(input); await service.wait(job.jobId, 3000);
  const path = join(root, 'jobs', `${job.jobId}.jsonl`);
  const page = await service.events({ jobId: job.jobId });
  await appendFile(path, JSON.stringify({ schemaVersion: 1, events: [{ ...page.events[0], seq: page.nextSeq + 1, private: 'PRIVATE_STORAGE' }] }) + '\n');
  const reader = createCollaborationReader({ root });
  await assert.rejects(reader.events({ jobId: job.jobId }), { code: 'STORE_CORRUPT' });
});

test('unrecognized executor result cannot fabricate success', async t => {
  const { service, input } = await setup(t, async () => undefined);
  const job = await service.send(input);
  assert.equal((await service.wait(job.jobId, 3000)).job.state, 'unknown');
});

test('close racing admission never leaves accepted work with no executor', async t => {
  const { root, service, input } = await setup(t, async () => assert.fail('must not execute after close'));
  const sending = service.send(input);
  await service.close();
  try { await sending; } catch (error) { assert.equal(error.code, 'SERVICE_CLOSED'); }
  const reader = createCollaborationReader({ root });
  assert.ok((await reader.list()).jobs.every(job => job.state === 'unknown'));
});

test('read-only reader neither creates root nor repairs tail or reconciles state', async t => {
  const { root, service, input } = await setup(t, async () => ({ text: 'readable' }));
  const missing = join(root, 'does-not-exist');
  assert.deepEqual(await createCollaborationReader({ root: missing }).list(), { jobs: [], hasMore: false });
  assert.ok(!(await readdir(root)).includes('does-not-exist'));
  const job = await service.send(input); await service.wait(job.jobId, 3000);
  const path = join(root, 'jobs', `${job.jobId}.jsonl`);
  await appendFile(path, 'partial');
  const before = await readFile(path, 'utf8');
  const reader = createCollaborationReader({ root });
  assert.equal((await reader.status(job.jobId)).state, 'completed');
  assert.equal((await reader.events({ jobId: job.jobId })).gap, true);
  assert.equal((await reader.result(job.jobId)).result.answer, 'readable');
  assert.equal(await readFile(path, 'utf8'), before);
  assert.ok(!(await readdir(root)).includes('transaction.lock'));
});

test('close marks pending unknown, never cancelled or late completed', async t => {
  let release;
  const { root, service, input } = await setup(t, async () => new Promise(resolve => { release = resolve; }));
  const job = await service.send(input); await state(service, job.jobId, 'running');
  await service.close(); release({ text: 'late completion' }); await sleep(100);
  const reader = createCollaborationService({ root, execute: async () => assert.fail('no replay') });
  t.after(() => reader.close());
  assert.equal((await reader.status(job.jobId)).state, 'unknown');
  await assert.rejects(service.list(), { code: 'SERVICE_CLOSED' });
});
