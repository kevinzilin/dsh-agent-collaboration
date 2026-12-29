import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHandler, apply } from './index.js';
import { createMonitorWorker } from './worker-client.mjs';

const owner = { principal: { kind: 'owner' } };
test('DSH scopes the directory before paging and every detail read to its outbound ACP jobs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'monitor-host-'));
  const worker = createMonitorWorker({ root });
  t.after(async () => { await worker.dispose(); await rm(root, { recursive: true, force: true }); });
  await mkdir(join(root, 'jobs'));
  const sender = { model: 'controller', reasoningEffort: 'high' };
  const write = async (n, sourceBackend, backend, transport = 'acp', cwd = root) => {
    const jobId = 'job-' + String(n).padStart(8, '0') + '-1234-4234-8234-123456789abc';
    const createdAt = new Date(Date.UTC(2026, 11, 21, 0, 0, n)).toISOString();
    const ids = { schemaVersion: 1, jobId, channelId: 'ch-fixture', requestId: 'req-' + n };
    const job = { ...ids, sourceBackend, backend, transport, session: 'same', cwd, state: 'completed',
      ...(n === 1 && { turnModels: { sender } }),
      version: 1, createdAt, updatedAt: createdAt, owner: { pid: 1, host: 'fixture', token: 'private' }, payloadHash: 'a'.repeat(64) };
    const event = { ...ids, seq: 1, occurredAt: createdAt, visibility: 'public', kind: 'message.completed',
      actor: { role: 'assistant', backend }, payload: { text: 'reply' } };
    const record = { schemaVersion: 1, job, events: [event], result: { answer: 'reply', limitations: [] } };
    await writeFile(join(root, 'jobs', jobId + '.jsonl'), JSON.stringify(record) + '\n');
    return jobId;
  };
  const codex = await write(1, 'dsh', 'codex');
  const other = join(root, 'other-project');
  const agy = await write(2, 'dsh', 'antigravity', 'acp', other);
  const hidden = [
    await write(3, 'codex', 'dsh'), await write(4, 'antigravity', 'dsh'),
    await write(5, 'codex', 'antigravity'), await write(6, undefined, 'codex'),
    await write(7, 'dsh', 'dsh'), await write(8, 'dsh', 'codex', 'desktop-bridge'),
  ];
  for (let i = 9; i < 109; i++) await write(i, 'antigravity', 'codex');
  const handler = createHandler(worker);
  const read = (endpoint, args) => handler(endpoint, args, null, owner);
  const listing = await read('list', { limit: 100 });
  assert.deepEqual(listing.value.jobs.map(j => j.jobId), [agy, codex]);
  assert.deepEqual(listing.value.jobs.map(j => j.turnModels), [undefined, { sender }]);
  assert.equal(listing.value.hasMore, false);
  assert.ok(!listing.value.partial);
  const first = await read('list', { limit: 1 });
  assert.equal(first.value.hasMore, true);
  assert.deepEqual((await read('list', { limit: 1, offset: 1 })).value.jobs.map(j => j.jobId), [codex]);
  for (const [cwd, expected] of [[root, [codex]], [other, [agy]], [join(root, 'empty'), []]]) {
    const scoped = await read('list', { limit: 1, cwd });
    assert.deepEqual(scoped.value.jobs.map(j => j.jobId), expected);
    assert.equal(scoped.value.hasMore, false);
  }
  for (const cwd of [null, 42, '', 'relative', root + '\0suffix']) {
    assert.equal((await read('list', { cwd })).error.code, 'monitor/invalid-input');
  }
  for (const hostSessionId of [null, 42, '', ' ', {}]) {
    assert.equal((await read('list', { hostSessionId })).error.code, 'monitor/invalid-input');
  }
  assert.equal((await read('list', { hostSessionId: 'caller', sourceBackend: 'codex' })).error.code, 'monitor/invalid-input');
  for (const endpoint of ['events', 'conversation', 'text', 'result']) {
    const args = jobId => endpoint === 'text' ? { jobId, seq: 1 } : { jobId };
    for (const id of [codex, agy]) assert.equal((await read(endpoint, args(id))).ok, true);
    for (const id of hidden) assert.equal((await read(endpoint, args(id))).error.code, 'monitor/job-not-found');
    assert.equal((await read(endpoint, args('d' + agy))).error.code, 'monitor/invalid-input');
  }
  assert.equal((await handler('list', {}, null, { principal: { kind: 'external' } })).error.code, 'monitor/forbidden');
});

test('apply registers only read endpoints for the shared ACP root', () => {
  const registered = [], effects = []; const ctx = { connection: { fetch: { register: route => registered.push(route.path) } }, effect: fn => { effects.push(fn); fn(); } };
  apply(ctx, { root: join(tmpdir(), 'not-created-core') });
  assert.deepEqual(registered, ['/api/collaboration-monitor/list', '/api/collaboration-monitor/events', '/api/collaboration-monitor/text', '/api/collaboration-monitor/conversation', '/api/collaboration-monitor/result']); assert.equal(effects.length, 6);
});
