import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCollaborationReader, createCollaborationService } from './index.mjs';
import { publicSelection, publicExecutionSelection } from './projection.mjs';

test('model IDs preserve namespaces and versions while excluding absolute paths and compact JWTs', () => {
  const jwt = ['{"alg":"HS256"}', '{"sub":"fixture"}', 'fake'].map(part => Buffer.from(part).toString('base64url')).join('.');
  for (const value of ['C:/test/model', '/test/model', 'D:\\test\\model', '//host/share', jwt]) {
    assert.equal(publicSelection({ model: value, reasoningEffort: value }), undefined);
  }
  for (const model of ['native/model-id', 'model:7b', 'v1.2.3', '模型-1.0']) assert.deepEqual(publicSelection({ model }), { model });
});

test('DSH routes remain private and part of execution identity while the model is visible throughout the turn', async t => {
  const root = await mkdtemp(join(tmpdir(), 'collab-dsh-model-'));
  const live = Promise.withResolvers(), finish = Promise.withResolvers();
  const model = '["PRIVATE_ROUTE","gpt-6.3-astra"]';
  const executionConfig = { model, reasoningEffort:'high' };
  assert.equal(publicExecutionSelection('codex', {model}),undefined);
  for (const invalid of ['["route"]','["route","ok","extra"]','["route","https://private"]','["route","C:/private"]','[invalid']) {
    assert.deepEqual(publicExecutionSelection('dsh',{model:invalid,reasoningEffort:'high'}),{reasoningEffort:'high'});
  }
  const service = createCollaborationService({ root, execute: async (input, {onSelection}) => {
    await onSelection(input.executionConfig);
    live.resolve(input.executionConfig);
    await finish.promise;
    return { text:'ok', reportedSelection:input.executionConfig };
  } });
  t.after(async () => { finish.resolve(); await service.close(); await rm(root, {recursive:true,force:true}); });
  const request = {backend:'dsh',cwd:root,session:'test',requestId:'r1',prompt:'test',executionConfig};
  const job = await service.send(request);
  const display = {model:'gpt-6.3-astra',reasoningEffort:'high'};
  assert.deepEqual(job.turnModels, {requested:display});
  assert.deepEqual(await live.promise,executionConfig);
  const reader = createCollaborationReader({root});
  const expected = {requested:display,reported:display};
  assert.deepEqual((await reader.status(job.jobId)).turnModels,expected);
  finish.resolve();
  const result = await service.wait(job.jobId,3000);
  assert.equal(result.job.state,'completed');
  assert.deepEqual((await reader.status(job.jobId)).turnModels,expected);
  await assert.rejects(service.send({...request,executionConfig:{...executionConfig,model:'["other","gpt-6.3-astra"]'}}),{code:'REQUEST_CONFLICT'});
  assert.doesNotMatch(await readFile(join(root,'jobs',job.jobId+'.jsonl'),'utf8'), /PRIVATE_ROUTE/);
});

test('a live selection leaves state and cursor intact and survives disconnection', async t => {
  const root = await mkdtemp(join(tmpdir(), 'collab-live-selection-'));
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const service = createCollaborationService({ root, execute: async (_, { onSelection }) => {
    started.resolve(onSelection);
    await finish.promise;
    throw Object.assign(Error('lost'), {code:'AGENT_DISCONNECTED'});
  } });
  t.after(async () => { finish.resolve(); await service.close(); await rm(root, { recursive: true, force: true }); });
  const reader = createCollaborationReader({root});
  const {jobId} = await service.send({backend:'codex', cwd:root, session:'live', requestId:'r1', prompt:'test'},
    {declared:{model:'sender'}});
  const report = await started.promise;
  const before = await reader.status(jobId), page = await reader.events({jobId});
  await report({model:'actual',reasoningEffort:'high',provider:'PRIVATE'});
  const turnModels = {declared:{model:'sender'}, reported:{model:'actual',reasoningEffort:'high'}};
  assert.equal(before.state,'running');
  assert.deepEqual(await reader.status(jobId), {...before,turnModels});
  assert.deepEqual(await reader.events({jobId}),page);
  finish.resolve();
  const {job} = await service.wait(jobId,3000);
  assert.equal(job.state,'unknown');
  assert.deepEqual(job.turnModels,turnModels);
  await report({model:'PRIVATE'});
  assert.doesNotMatch(await readFile(join(root,'jobs',jobId+'.jsonl'),'utf8'),/PRIVATE/);
});

test('only a confirmed backend refusal carries a checked session selection through a thrown error', async t => {
  const root = await mkdtemp(join(tmpdir(), 'collab-refusal-'));
  const service = createCollaborationService({ root, execute: async ({requestId}) => {
    throw Object.assign(new Error('PRIVATE'), { code: 'MODEL_AT_CAPACITY',
      reportedSelection: { model:'session-model', reasoningEffort:'low', provider:'PRIVATE' },
      details: { confirmedBackendRejection: requestId === 'confirmed', reportedSelection: { model:'PRIVATE' } } });
  } });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  for (const requestId of ['confirmed', 'unverified']) {
    const {jobId} = await service.send({ backend:'codex', cwd:root, session:'fixture', requestId, prompt:'test' });
    await service.wait(jobId, 3000);
    const reader = createCollaborationReader({ root }), job = await reader.status(jobId);
    assert.equal(job.state, 'failed');
    assert.equal((await reader.result(jobId)).result.error.code, 'MODEL_AT_CAPACITY');
    assert.deepEqual(job.turnModels, requestId === 'confirmed' ? { reported: { model:'session-model', reasoningEffort:'low' } } : undefined);
    assert.doesNotMatch(await readFile(join(root, 'jobs', jobId + '.jsonl'), 'utf8'), /PRIVATE/);
  }
});

test('per-turn observations are independent of execution, replay and later changes; journals reject extra fields', async t => {
  const root = await mkdtemp(join(tmpdir(), 'collab-turn-models-'));
  const service = createCollaborationService({ root, execute: async input => {
    assert.equal(input.declared, undefined);
    return { text: 'done', reportedSelection: { model: 'live', reasoningEffort: 'low', provider: 'PRIVATE_ROUTE' } };
  } });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  const input = { backend: 'dsh', cwd: root, session: 'fixture', requestId: 'first', prompt: 'test',
    executionConfig: { permissionMode: 'read-only', reasoningEffort: 'high' } };
  const declared = { model: 'controller', reasoningEffort: 'medium' };
  const first = await service.send(input, { declared });
  assert.deepEqual(first.turnModels, { declared, requested: { reasoningEffort: 'high' } });
  const expected = { ...first.turnModels, reported: { model: 'live', reasoningEffort: 'low' } };
  assert.deepEqual((await service.wait(first.jobId, 3000)).job.turnModels, expected);
  const second = await service.send({ ...input, requestId: 'next', executionConfig: undefined },
    { declared: { model: 'sk-abcdefghijklmnopqrstuvwxyz', reasoningEffort: 'PRIVATE credentials' } });
  assert.equal(second.turnModels, undefined);
  await service.wait(second.jobId, 3000);
  assert.deepEqual((await service.send(input, { declared: { model: 'changed' } })).turnModels, expected);
  assert.deepEqual((await createCollaborationReader({ root }).status(first.jobId)).turnModels, expected);
  const file = join(root, 'jobs', first.jobId + '.jsonl');
  const raw = await readFile(file, 'utf8');
  assert.doesNotMatch(raw, /PRIVATE|permissionMode|executionConfig|read-only/);
  await writeFile(file, raw.replace('"controller"', '"controller","provider":"PRIVATE"'));
  await assert.rejects(createCollaborationReader({ root }).status(first.jobId), { code: 'STORE_CORRUPT' });
});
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
  for (const backend of ['dsh', 'antigravity']) {
    const other = await service.send({ ...input, backend });
    assert.notEqual(other.jobId, job.jobId);
    await service.wait(other.jobId, 3000);
    assert.equal(received.backend, backend);
    assert.deepEqual(received.executionConfig, input.executionConfig);
    await assert.rejects(service.send({ ...input, backend, executionConfig: { ...input.executionConfig, provider: 'invented' } }), { code: 'INVALID_INPUT' });
  }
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
