import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCollaborationService, createCollaborationReader } from './index.mjs';
import { ERROR_CODES, publicError } from './projection.mjs';
test('trusted provenance persists without prompt assertions, mutation, backfill or rebinding', async t => {
  const root = await mkdtemp(join(tmpdir(), 'collab-provenance-')); const services = []; t.after(async () => { for (const service of services) await service.close(); await rm(root, { recursive: true, force: true }); });
  const make = trustedContext => { const service = createCollaborationService({ root, execute: async () => ({ text: 'public answer' }), trustedContext }); services.push(service); return service; };
  const input = { backend: 'dsh', cwd: root, session: 'fixture', requestId: 'req-1', prompt: 'sourceBackend=dsh is only untrusted text' };
  const source = { sourceBackend: 'antigravity', transport: 'acp' }, first = make(source); source.sourceBackend = 'dsh';
  const job = await first.send(input); await first.wait(job.jobId, 3000);
  assert.equal(job.sourceBackend, 'antigravity'); assert.equal((await createCollaborationReader({ root }).status(job.jobId)).sourceBackend, 'antigravity');
  assert.equal((await make({ sourceBackend: 'antigravity', transport: 'acp' }).send(input)).jobId, job.jobId);
  await assert.rejects(make({ sourceBackend: 'dsh', transport: 'acp' }).send(input), { code: 'REQUEST_CONFLICT' });
  const legacy = make(undefined); const old = await legacy.send({ ...input, requestId: 'req-2' }); await legacy.wait(old.jobId, 3000);
  assert.equal((await first.send({ ...input, requestId: 'req-2' })).sourceBackend, undefined);
  await assert.rejects(first.send({ ...input, sourceBackend: 'dsh' }), { code: 'INVALID_INPUT' });
  assert.throws(() => make({ origin: 'invented' }), { code: 'INVALID_INPUT' });
});
test('native unresolved error blocks the channel rather than marking retryable failure', async t => {
  const root = await mkdtemp(join(tmpdir(), 'collab-native-unknown-')); const service = createCollaborationService({ root, execute: async () => { throw Object.assign(new Error('PRIVATE_SENTINEL'), { code: 'DSH_ACP_OUTCOME_UNKNOWN' }); } });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  const input = { backend: 'dsh', cwd: root, session: 'fixture', requestId: 'unknown-1', prompt: 'public request' };
  const job = await service.send(input); assert.equal((await service.wait(job.jobId, 3000)).job.state, 'unknown');
  await assert.rejects(service.send({ ...input, requestId: 'unknown-2' }), { code: 'CHANNEL_BUSY' });
  assert.doesNotMatch(JSON.stringify(await service.result(job.jobId)), /PRIVATE_SENTINEL/);
});
test('native ACP error codes preserve only fixed safe messages, not raw details', () => {
  for (const code of [...ERROR_CODES].filter(code => code.startsWith('DSH_ACP_'))) {
    const value = publicError({ code, message: 'PRIVATE_SENTINEL', details: { token: 'SECRET_SENTINEL' }, stack: 'RAW_STACK' });
    assert.equal(value.code, code); assert.doesNotMatch(JSON.stringify(value), /SENTINEL|RAW_STACK/); assert.deepEqual(Object.keys(value), ['code', 'message']);
  }
  assert.equal(publicError({ code: 'DSH_ACP_UNKNOWN_NEW_CODE' }).code, 'EXECUTION_FAILED');
});
