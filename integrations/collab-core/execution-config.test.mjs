import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCollaborationService } from './index.mjs';
test('execution configuration is exact executor-only input, canonical durable hash rejects changed config', async t => {
  const root = await mkdtemp(join(tmpdir(), 'collab-config-')); let received;
  const service = createCollaborationService({ root, execute: async input => { received = input; return { text: 'answer' }; } });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  const input = { backend: 'codex', cwd: root, session: 'fixture', requestId: 'config-1', prompt: 'public request', executionConfig: { model: 'native/model-id', reasoningEffort: 'high' } };
  const job = await service.send(input); await service.wait(job.jobId, 3000);
  assert.deepEqual(received.executionConfig, input.executionConfig); assert.equal(Object.hasOwn(job, 'executionConfig'), false);
  assert.equal((await service.send({ ...input, executionConfig: { reasoningEffort: 'high', model: 'native/model-id' } })).jobId, job.jobId);
  await assert.rejects(service.send({ ...input, executionConfig: { model: 'other' } }), { code: 'REQUEST_CONFLICT' });
  await assert.rejects(service.send({ ...input, executionConfig: undefined }), { code: 'REQUEST_CONFLICT' });
  for (const executionConfig of [null, [], {}, { model: '' }, { model: ' ' }, { model: 'x\nflag' }, { model: 'x'.repeat(257) }, { reasoningEffort: 2 }, { provider: 'invented' }, { model: 'ok', secret: 'not-allowed' }]) await assert.rejects(service.send({ ...input, executionConfig }), { code: 'INVALID_INPUT' });
  await assert.rejects(service.send({ ...input, backend: 'dsh' }), { code: 'INVALID_INPUT' });
});
test('known source context keeps one native channel busy across callers', async t => {
  const root = await mkdtemp(join(tmpdir(), 'collab-source-lock-')); let release, job;
  const gate = new Promise(resolve => { release = resolve; });
  const first = createCollaborationService({ root, trustedContext: { sourceBackend: 'dsh', transport: 'acp' }, execute: () => gate });
  const second = createCollaborationService({ root, trustedContext: { sourceBackend: 'antigravity', transport: 'acp' }, execute: async () => assert.fail('must not execute') });
  t.after(async () => { release({ text: 'done' }); if (job) { const settled = await first.wait(job.jobId, 5000); assert.equal(settled.timedOut, false); } await first.close(); await second.close(); await rm(root, { recursive: true, force: true }); });
  const input = { backend: 'codex', cwd: root, session: 'fixture', requestId: 'same-native', prompt: 'public request' };
  job = await first.send(input); await assert.rejects(second.send(input), { code: 'REQUEST_CONFLICT' });
  await assert.rejects(second.send({ ...input, requestId: 'another-request' }), { code: 'CHANNEL_BUSY' });
});
