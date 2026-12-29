import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCollaborationReader, createCollaborationService } from './index.mjs';

const trusted = { sourceBackend: 'dsh', transport: 'acp', metadataOnly: true };
async function fixture(t, execute = () => assert.fail('execution not expected')) {
  const root = await mkdtemp(join(tmpdir(), 'collab-metadata-'));
  const services = [];
  const make = trustedContext => {
    const service = createCollaborationService({ root, execute, trustedContext });
    services.push(service);
    return service;
  };
  t.after(async () => { for (const service of services) await service.close(); await rm(root, { recursive: true, force: true }); });
  const identity = { backend: 'codex', cwd: root, session: 'fixture' };
  const input = { ...identity, requestId: 'once', prompt: 'PRIVATE_PROMPT', permissions: 'approve-all', executionConfig: { model: 'PRIVATE_MODEL' } };
  return { make, identity, input, reader: createCollaborationReader({ root }), disk: id => readFile(join(root, 'jobs', `${id}.jsonl`), 'utf8') };
}

test('elevation requires exact trusted DSH ACP context, supported target and explicit permission', async t => {
  const { make, input, reader } = await fixture(t);
  for (const ctx of [{ metadataOnly: true }, { ...trusted, sourceBackend: 'antigravity' }, { ...trusted, transport: 'desktop-bridge' }, { ...trusted, metadataOnly: 1 }, { ...trusted, metadataOnly: false }]) {
    assert.throws(() => make(ctx), { code: 'INVALID_INPUT' });
  }
  for (const ctx of [undefined, { sourceBackend: 'dsh', transport: 'acp' }, { sourceBackend: 'codex', transport: 'acp' }]) {
    const service = make(ctx);
    await assert.rejects(service.send(input), { code: 'INVALID_INPUT' });
    await assert.rejects(service.send({ ...input, metadataOnly: true }), { code: 'INVALID_INPUT' });
    await assert.rejects(service.send({ ...input, permissions: 'deny-all', trustedContext: trusted }), { code: 'INVALID_INPUT' });
  }
  const service = make(trusted);
  for (const patch of [{ permissions: undefined }, { permissions: 'deny-all' }, { permissions: 'approve-reads' }, { backend: 'dsh', executionConfig: undefined }, { metadataOnly: true }]) {
    await assert.rejects(service.send({ ...input, ...patch }), { code: 'INVALID_INPUT' });
  }
  assert.deepEqual((await reader.list()).jobs, []);
});

const sensitive = {
  reportedSelection: { model: 'PRIVATE_REPORT' },
  text: 'PRIVATE_ANSWER', answer: 'PRIVATE_TEXT', trace: ['PRIVATE_TRACE'], eventWarning: 'PRIVATE_EVENT', traceWarning: 'PRIVATE_TRACE_WARNING',
  warnings: ['PRIVATE_WARN'], limitations: ['PRIVATE_LIMIT'], truncated: true, initializationReason: 'explicit-first-turn-correction',
  eventGap: { code: 'SINK_TIMEOUT', droppedEvents: 1, deliveryUncertain: true },
};
for (const backend of ['codex', 'antigravity']) {
  test(`${backend}: metadata-only replays are observers, no messages, diagnostics or tool activity reach disk`, async t => {
    let release, entered, calls = 0;
    const started = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const { make, input, disk, reader } = await fixture(t, async (a, { onEvent, onEvents, onSelection }) => {
      calls++; entered(a);
      await onSelection(sensitive.reportedSelection);
      await onEvent({ type: 'text_delta', stream: 'output', tag: 'agent_message_chunk', text: 'PRIVATE_DELTA' });
      await onEvents([{ type: 'tool_call', toolCallId: 'PRIVATE_TOOL', kind: 'execute', status: 'completed' }]);
      await gate;
      return { ok: true, ...sensitive };
    });
    const context = { ...trusted }, owner = make(context), observer = make(trusted), regular = make();
    context.metadataOnly = false;
    const request = { ...input, backend };
    const job = await owner.send(request, { sender: { model: 'PRIVATE_SOURCE' } });
    assert.equal(job.metadataOnly, true);
    assert.equal(owner.ownsJob(job.jobId), true);
    assert.equal((await started).prompt, request.prompt);
    try {
      assert.equal((await observer.send(request)).jobId, job.jobId);
      assert.equal(observer.ownsJob(job.jobId), false);
      await assert.rejects(observer.send({ ...request, prompt: 'different' }), { code: 'REQUEST_CONFLICT' });
      await assert.rejects(regular.send({ ...request, permissions: 'approve-reads' }), { code: 'REQUEST_CONFLICT' });
      await assert.rejects(regular.send({ ...request, permissions: 'approve-reads', requestId: 'other' }), { code: 'CHANNEL_BUSY' });
      assert.doesNotMatch(await disk(job.jobId), /PRIVATE_/);
    } finally { release(); }
    assert.equal((await owner.wait(job.jobId, 3000)).job.state, 'completed');
    assert.equal((await make(trusted).send(request)).jobId, job.jobId);
    assert.equal(calls, 1);
    const page = await reader.events({ jobId: job.jobId });
    assert.deepEqual(page.events.map(e => e.kind), ['request.accepted', 'job.running', 'job.completed']);
    assert.equal(page.gap, false);
    assert.deepEqual((await reader.result(job.jobId)).result, { answer: '', limitations: [] });
    assert.doesNotMatch(await disk(job.jobId), /PRIVATE_|messageId|toolCallId|eventGap|warnings|trace|truncated/);
  });
}

test('confirmed model rejection on a metadata-only job keeps the session choice private', async t => {
  const { make, input, disk } = await fixture(t, async () => {
    throw Object.assign(new Error('PRIVATE_ERROR'), { code: 'MODEL_UNSUPPORTED', reportedSelection:sensitive.reportedSelection,
      details: { confirmedBackendRejection:true } });
  });
  const owner = make(trusted), {jobId} = await owner.send(input);
  const {job} = await owner.wait(jobId, 3000);
  assert.equal(job.state, 'failed');
  assert.equal(job.turnModels, undefined);
  assert.doesNotMatch(await disk(jobId), /PRIVATE_|turnModels/);
});

test('failure and unknown retain only normalized error metadata; unresolved work blocks all approval modes', async t => {
  let calls = 0;
  const { make, identity, input, reader, disk } = await fixture(t, async () => {
    calls++;
    const error = Object.assign(new Error('PRIVATE_ERROR'), { code: calls === 1 ? 'PRIVATE_CODE' : 'CONFIGURATION_OUTCOME_UNKNOWN', details: { ...sensitive, causeCode: 'SESSION_LOCKED', phase: 'verify', acknowledged: ['model'] } });
    if (calls === 1) return { ok: false, error, ...sensitive };
    throw error;
  });
  const owner = make(trusted), regular = make();
  for (const [state, code] of [['failed', 'EXECUTION_FAILED'], ['unknown', 'CONFIGURATION_OUTCOME_UNKNOWN']]) {
    const request = { ...input, requestId: state };
    const job = await owner.send(request);
    assert.equal((await owner.wait(job.jobId, 3000)).job.state, state);
    const { result } = await reader.result(job.jobId);
    assert.equal(result.answer, ''); assert.equal(result.error.code, code);
    assert.equal(result.error.details, undefined);
    const { observationDetails } = await reader.status(job.jobId);
    assert.equal(observationDetails.failureCode, code);
    assert.equal(observationDetails.failurePhase, undefined);
    assert.equal(observationDetails.failureCauseCode, undefined);
    assert.doesNotMatch(await disk(job.jobId), /PRIVATE_|messageId|toolCallId|eventGap|warnings|trace|truncated|causeCode/);
    assert.equal((await make(trusted).send(request)).jobId, job.jobId);
  }
  await assert.rejects(regular.withIdleChannel(identity, () => assert.fail('unknown job')), { code: 'CHANNEL_BUSY' });
  await assert.rejects(reader.assertChannelIdle(identity), { code: 'CHANNEL_BUSY' });
  await assert.rejects(regular.send({ ...input, permissions: 'deny-all' }), { code: 'CHANNEL_BUSY' });
  await assert.rejects(owner.send(input), { code: 'CHANNEL_BUSY' });
  assert.equal(calls, 2);
});
