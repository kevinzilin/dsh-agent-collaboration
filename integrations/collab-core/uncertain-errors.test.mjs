import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCollaborationService, createCollaborationReader } from './index.mjs';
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
