import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCollaborationService, createCollaborationReader } from './index.mjs';
import { FIRST_TURN_CORRECTION_WARNING } from './projection.mjs';

for (const [delivery, error] of [
  ['throw', { code: 'RUNTIME', detailCode: 'QUEUE_DISCONNECTED_BEFORE_ACK' }],
  ['throw', { code: 'RUNTIME', details: { detailCode: 'QUEUE_DISCONNECTED_BEFORE_COMPLETION' } }],
  ['return', { code: 'RUNTIME', details: { detailCode: 'QUEUE_SUBMISSION_OUTCOME_UNKNOWN' } }],
  ['return', { code: 'QUEUE_ACK_MISSING' }],
  ['direct', { code: 'RUNTIME', detailCode: 'QUEUE_PROTOCOL_UNEXPECTED_RESPONSE' }],
  ['direct', { code: 'QUEUE_PROTOCOL_MALFORMED_MESSAGE' }],
  ['return', { code: 'RUNTIME', detailCode: 'QUEUE_PROTOCOL_INVALID_JSON' }],
]) {
  test(`${delivery} ${error.detailCode ?? error.details?.detailCode ?? error.code} is unknown and never retried`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'collab-queue-')); let calls = 0;
    const service = createCollaborationService({ root, execute: async () => {
      calls++;
      const failure = { ...error, message: 'PRIVATE_FAILURE' };
      if (delivery === 'throw') throw failure;
      return delivery === 'direct' ? failure : { status: 'failed', ok: false, error: failure };
    } });
    t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
    const identity = { backend: 'antigravity', cwd: root, session: 'fixture' };
    const input = { ...identity, requestId: 'once', prompt: 'fixture' };
    const job = await service.send(input);
    assert.equal((await service.wait(job.jobId, 3000)).job.state, 'unknown');
    const result = await service.result(job.jobId);
    assert.equal(result.result.error.code, 'SESSION_OUTCOME_UNKNOWN');
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_FAILURE|QUEUE_/);
    assert.equal((await service.send(input)).jobId, job.jobId);
    await assert.rejects(service.send({ ...input, requestId: 'new' }), { code: 'CHANNEL_BUSY' });
    await assert.rejects(createCollaborationReader({ root }).assertChannelIdle(identity), { code: 'CHANNEL_BUSY' });
    assert.equal(calls, 1);
  });
}

test('unknown status preserves a supplied failure code without inventing one for an absent error', async t => {
  const root = await mkdtemp(join(tmpdir(), 'collab-unknown-status-'));
  const service = createCollaborationService({ root, execute: async ({ session }) => ({
    status: 'unknown', ...(session === 'coded' && { error: { code: 'TURN_FAILED', message: 'PRIVATE' } }),
  }) });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  for (const session of ['coded', 'uncoded']) {
    const request = { backend: 'codex', cwd: root, session, requestId: 'first', prompt: 'fixture' };
    const { jobId } = await service.send(request);
    const { job } = await service.wait(jobId, 3000);
    assert.equal(job.state, 'unknown');
    assert.equal(job.observationDetails.failureCode, session === 'coded' ? 'TURN_FAILED' : undefined);
    await assert.rejects(service.send({ ...request, requestId: 'next' }), { code: 'CHANNEL_BUSY' });
  }
});

test('first-turn correction and deliberate trace omission do not hide unrelated observations', async t => {
  const root = await mkdtemp(join(tmpdir(), 'collab-correction-'));
  const service = createCollaborationService({ root, trustedContext: { sourceBackend: 'antigravity', transport: 'acp', allowFullApproval: true }, execute: async input => ({
    text: 'done', initializationReason: 'explicit-first-turn-correction', traceWarning: '按审批策略不保存跟踪记录', ...(input.requestId === 'gap' ? { eventWarning: 'lost event' } : {}),
  }) });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  for (const requestId of ['ok', 'gap']) {
    const job = await service.send({ backend: 'codex', cwd: root, session: 'fixture', requestId, prompt: 'fixture', permissions: 'approve-all' });
    await service.wait(job.jobId, 3000);
    const page = await service.events({ jobId: job.jobId });
    assert.equal(page.gap, requestId === 'gap');
    assert.deepEqual(page.events.filter(e => e.kind === 'observation.gap').map(e => e.payload.reason), requestId === 'gap' ? ['lost event'] : []);
    assert.deepEqual((await service.result(job.jobId)).result.warnings, [FIRST_TURN_CORRECTION_WARNING, '按审批策略不保存跟踪记录', ...(requestId === 'gap' ? ['lost event'] : [])]);
  }
});
for (const code of ['EXECUTION_TIMEOUT', 'SESSION_OUTCOME_UNKNOWN', 'CONFIGURATION_OUTCOME_UNKNOWN', 'CLEANUP_TIMEOUT', 'CLEANUP_FAILED', 'TURN_INCOMPLETE', 'DSH_ACP_TURN_INCOMPLETE']) {
  test(`${code} preserves unresolved channel and safe error without retry`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'collab-uncertain-')); let calls = 0;
    const service = createCollaborationService({ root, execute: async () => { calls++; throw Object.assign(new Error('PRIVATE_ERROR_SENTINEL'), { code, details: { token: 'PRIVATE_TOKEN_SENTINEL' } }); } });
    t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
    const identity = { backend: 'codex', cwd: root, session: 'fixture' }, input = { ...identity, requestId: 'once', prompt: 'public fixture' };
    const job = await service.send(input); assert.equal((await service.wait(job.jobId, 3000)).job.state, 'unknown');
    const result = await service.result(job.jobId); assert.equal(result.result.error.code, code); assert.doesNotMatch(JSON.stringify(result), /SENTINEL/);
    await assert.rejects(service.send({ ...input, requestId: 'no-retry' }), { code: 'CHANNEL_BUSY' });
    await assert.rejects(createCollaborationReader({ root }).assertChannelIdle(identity), { code: 'CHANNEL_BUSY' }); assert.equal(calls, 1);
  });
}
for (const code of ['DSH_ACP_CONTROL_UNKNOWN', 'DSH_ACP_DISCONNECTED', 'DSH_ACP_CLEANUP_UNKNOWN']) {
  for (const delivery of ['throw', 'return']) {
    test(`${code} (${delivery}) blocks DSH send and atomic idle configuration without exposing native details`, async t => {
      const root = await mkdtemp(join(tmpdir(), 'collab-dsh-control-')); let calls = 0;
      const error = Object.assign(new Error('PRIVATE_NATIVE_DETAIL'), { code, details: { token: 'PRIVATE_TOKEN', cause: 'PRIVATE_CAUSE' } });
      const service = createCollaborationService({ root, execute: async () => { calls++; if (delivery === 'throw') throw error; return { ok: false, status: 'failed', error }; } });
      t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
      const identity = { backend: 'dsh', cwd: root, session: 'control' };
      const input = { ...identity, requestId: 'once', prompt: 'public fixture', executionConfig: { permissionMode: 'read-only' } };
      const job = await service.send(input); assert.equal((await service.wait(job.jobId, 3000)).job.state, 'unknown');
      const result = await service.result(job.jobId); assert.equal(result.result.error.code, code); assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
      assert.equal((await service.send(input)).jobId, job.jobId);
      await assert.rejects(service.send({ ...input, requestId: 'new' }), { code: 'CHANNEL_BUSY' });
      await assert.rejects(service.withIdleChannel(identity, () => assert.fail('must not configure')), { code: 'CHANNEL_BUSY' });
      await assert.rejects(createCollaborationReader({ root }).assertChannelIdle(identity), { code: 'CHANNEL_BUSY' });
      assert.equal(calls, 1);
    });
  }
}
for (const mode of ['throw-cleanup', 'return-cleanup', 'return-uncertain']) {
  test(`${mode} cannot turn an unconfirmed cleanup or wrapped outcome into failure`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'collab-nested-uncertain-'));
    const error = { code: mode === 'return-uncertain' ? 'EXECUTION_TIMEOUT' : 'TURN_FAILED', message: 'PRIVATE_SENTINEL', ...(mode !== 'return-uncertain' ? { details: { cleanupErrors: [{ code: 'PRIVATE_CODE', message: 'PRIVATE_CLEANUP' }] } } : {}) };
    const service = createCollaborationService({ root, execute: async () => { if (mode === 'throw-cleanup') throw error; return { ok: false, status: 'failed', error }; } });
    t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
    const input = { backend: 'codex', cwd: root, session: 'fixture', requestId: 'once', prompt: 'public fixture' };
    const job = await service.send(input); assert.equal((await service.wait(job.jobId, 3000)).job.state, 'unknown');
    const result = await service.result(job.jobId); assert.equal(result.result.error.code, error.code); assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
    await assert.rejects(service.send({ ...input, requestId: 'no-retry' }), { code: 'CHANNEL_BUSY' });
  });
}
