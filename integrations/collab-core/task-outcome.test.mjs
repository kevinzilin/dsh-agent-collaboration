import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCollaborationService, createCollaborationReader } from './index.mjs';

const end = { ok: true, stopReason: 'end_turn', text: '\n \t', taskFailure: 'EMPTY_RESPONSE' };
async function setup(t, execute, trustedContext) {
  const root = await mkdtemp(join(tmpdir(), 'task-outcome-'));
  const service = createCollaborationService({ root, execute, trustedContext });
  const reader = createCollaborationReader({ root });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  const identity = { backend: 'codex', cwd: root, session: 'fixture' };
  const input = { ...identity, prompt: 'fixture', permissions: trustedContext?.metadataOnly ? 'approve-all' : 'deny-all' };
  async function send(requestId, patch) {
    const job = await service.send({ ...input, requestId, ...patch });
    assert.equal((await service.wait(job.jobId, 5000)).timedOut, false);
    return reader.result(job.jobId);
  }
  const journal = id => readFile(join(root, 'jobs', `${id}.jsonl`), 'utf8');
  return { reader, service, identity, input, send, journal };
}

test('ordinary reply text stays intact without becoming status metadata', async t => {
  const answer = '无法核对测试记录。\n[REVIEW:INSUFFICIENT]';
  const f = await setup(t, async () => ({ ok: true, text: answer }), { sourceBackend: 'antigravity', transport: 'acp' });
  const { jobId, state, result } = await f.send('review');
  assert.equal(state, 'completed');
  assert.equal(result.answer, answer);
  for (const view of [await f.reader.status(jobId), (await f.reader.list()).jobs[0], await f.reader.events({ jobId })]) {
    assert.equal(Object.hasOwn(view.observationDetails, 'reviewVerdict'), false);
    assert.equal(view.observationDetails.final.characters, answer.length);
  }
  assert.doesNotMatch(await f.journal(jobId), /reviewVerdict/);
});

test('unconfirmed Codex mode exposes a safe pre-send failure and releases the channel', async t => {
  const code = 'CODEX_MODE_UNCONFIRMED';
  const f = await setup(t, async ({ requestId }) => {
    if (requestId === 'follow') return { ok: true, text: 'report' };
    throw Object.assign(new Error('PRIVATE'), { code, details: { mode: 'PRIVATE' } });
  }, { sourceBackend: 'antigravity', transport: 'acp' });
  const { jobId, state, result } = await f.send('review');
  assert.equal(state, 'failed');
  assert.equal(result.error.code, code);
  assert.match(result.error.message, /No prompt was sent/);
  assert.doesNotMatch(await f.journal(jobId), /PRIVATE/);
  assert.equal((await f.reader.status(jobId)).observationDetails.failureCode, code);
  assert.equal((await f.send('follow')).state, 'completed');
});

test('all six directions store a bounded failure code, release the channel and replay without sending', async t => {
  const agents = ['codex', 'antigravity', 'dsh'];
  const codes = ['PERMISSION_DENIED', 'PERMISSION_CANCELLED', 'TOOL_FAILED_NO_ANSWER', 'EMPTY_RESPONSE'];
  let n = 0;
  for (const sourceBackend of agents) {
    let calls = 0;
    const f = await setup(t, async ({ backend, requestId }) => {
      calls++;
      if (requestId === 'follow') return { ok: true, text: 'report' };
      const success = backend === 'dsh' ? { status: 'completed', answer: '' } : { ok: true, text: '  ' };
      return { ...success, stopReason: 'end_turn', taskFailure: requestId, raw: 'PRIVATE', details: { approval: 'PRIVATE' } };
    }, { sourceBackend, transport: 'acp' });
    for (const backend of agents.filter(name => name !== sourceBackend)) {
      const code = codes[n++ % codes.length];
      const first = await f.send(code, { backend });
      assert.equal(first.state, 'failed');
      assert.equal(first.result.error.code, code);
      assert.equal(first.result.answer, '');
      assert.doesNotMatch(await f.journal(first.jobId), /PRIVATE|taskFailure|job.completed/);
      const { events, observationDetails } = await f.reader.events({ jobId: first.jobId });
      assert.equal(events.at(-1).kind, 'job.failed');
      assert.equal(observationDetails.failureCode, code);
      assert.deepEqual((await f.reader.status(first.jobId)).observationDetails, observationDetails);
      assert.deepEqual((await f.reader.list()).jobs.find(job => job.jobId === first.jobId).observationDetails, observationDetails);
      assert.deepEqual(await f.send(code, { backend }), first);
      assert.equal((await f.send('follow', { backend })).state, 'completed');
    }
    assert.equal(calls, 4);
  }
});

test('empty projections and untrusted or contradictory hints cannot manufacture task failures', async t => {
  const variants = [
    { text: '', stopReason: 'end_turn', toolEvents: [{ status: 'failed' }] },
    { ...end, taskFailure: 'PRIVATE' }, { ...end, taskFailure: { code: 'PERMISSION_DENIED' } },
    { ...end, stopReason: 'max_tokens' }, { ...end, stopReason: undefined },
    { ...end, text: undefined }, { ...end, text: 'report' }, { ...end, answer: 'report' },
    { ...end, truncated: true, taskFailure: undefined },
  ];
  const f = await setup(t, async ({ requestId }) => variants[requestId]);
  for (const i of variants.keys()) {
    const row = await f.send(String(i));
    assert.equal(row.state, 'completed', `variant ${i}`);
    assert.equal(row.result.error, undefined);
    assert.doesNotMatch(await f.journal(row.jobId), /PRIVATE|taskFailure/);
  }
});

test('metadata-only judges the actual turn and stores no diagnostics or answer', async t => {
  const f = await setup(t, async ({ requestId }) => ({ ...end, text: requestId === 'ok' ? 'PRIVATE answer' : '', warnings: ['PRIVATE'] }),
    { sourceBackend: 'dsh', transport: 'acp', metadataOnly: true });
  for (const name of ['ok', 'empty']) {
    const row = await f.send(name);
    assert.equal(row.state, name === 'ok' ? 'completed' : 'failed');
    assert.equal(row.result.error?.code, name === 'ok' ? undefined : 'EMPTY_RESPONSE');
    assert.equal(row.result.answer, '');
    assert.doesNotMatch(await f.journal(row.jobId), /PRIVATE|taskFailure|message.completed/);
  }
});

test('explicit rejection, ambiguous outcome and confirmed cancellation outrank an empty turn hint', async t => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const f = await setup(t, async ({ requestId }, { signal }) => {
    if (requestId === 'config') return { ...end, ok: false, error: { code: 'CONFIGURATION_FAILED' } };
    if (requestId === 'unknown') return { ...end, status: 'unknown' };
    if (requestId === 'queue') return { ...end, error: { detailCode: 'QUEUE_ACK_MISSING' } };
    started();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return { ...end, status: 'cancelled', cancellationConfirmed: true };
  });
  assert.equal((await f.send('config')).result.error.code, 'CONFIGURATION_FAILED');
  for (const session of ['unknown', 'queue']) {
    const row = await f.send(session, { session });
    assert.equal(row.state, 'unknown');
    assert.notEqual(row.result.error?.code, end.taskFailure);
    await assert.rejects(f.send('retry', { session }), { code: 'CHANNEL_BUSY' });
  }
  const job = await f.service.send({ ...f.input, requestId: 'cancel' });
  await ready;
  await f.service.cancel(job.jobId, (await f.service.status(job.jobId)).version);
  assert.equal((await f.service.wait(job.jobId, 5000)).job.state, 'cancelled');
  assert.equal((await f.reader.result(job.jobId)).result.error, undefined);
});

test('definite project refusals release idle-channel control reservations', async t => {
  const f = await setup(t, async () => ({ text: 'read' }));
  for (const code of ['PROJECT_ACCESS_DENIED', 'PROJECT_ACCESS_UNSUPPORTED']) {
    await assert.rejects(f.service.withIdleChannel(f.identity, async () => { throw Object.assign(new Error('denied'), { code }); }), { code });
  }
  assert.equal((await f.send('read')).state, 'completed');
});
