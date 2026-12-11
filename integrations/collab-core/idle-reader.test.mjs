import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createCollaborationReader } from './index.mjs';
const channel = input => `ch-${createHash('sha256').update(JSON.stringify([input.backend, input.cwd, input.session])).digest('hex')}`;
test('idle assertion scans full real catalog, blocks unknown/active/tails without writes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'collab-idle-reader-')); t.after(() => rm(root, { recursive: true, force: true }));
  const jobs = join(root, 'jobs'); await mkdir(jobs); const input = { backend: 'codex', cwd: root, session: 'target' };
  const reader = createCollaborationReader({ root }); assert.deepEqual(await reader.assertChannelIdle(input), { idle: true, channelId: channel(input) });
  const write = async (identity, state, suffix = '') => { const jobId = `job-${randomUUID()}`, stamp = new Date().toISOString(); const job = { schemaVersion: 1, jobId, channelId: channel(identity), requestId: jobId, ...identity, state, version: 1, createdAt: stamp, updatedAt: stamp, owner: { pid: process.pid, host: hostname(), token: 'fixture' }, payloadHash: 'a'.repeat(64) }; const path = join(jobs, `${jobId}.jsonl`); await writeFile(path, JSON.stringify({ schemaVersion: 1, job, events: [] }) + '\n' + suffix); return path; };
  for (let i = 0; i < 110; i++) await write({ ...input, session: `other-${i}` }, 'completed');
  const pending = await write(input, 'unknown'); const before = await readFile(pending);
  assert.equal((await reader.list({ limit: 100 })).jobs.length, 100);
  await assert.rejects(reader.assertChannelIdle(input), { code: 'CHANNEL_BUSY' }); assert.deepEqual(await readFile(pending), before);
  assert.equal((await reader.assertChannelIdle({ ...input, backend: 'antigravity' })).idle, true);
  const tailIdentity = { ...input, session: 'partial' }; const tail = await write(tailIdentity, 'completed', '{'); const tailBefore = await readFile(tail);
  await assert.rejects(reader.assertChannelIdle(tailIdentity), { code: 'CHANNEL_BUSY' }); assert.deepEqual(await readFile(tail), tailBefore);
  const activeIdentity = { ...input, session: 'active' }; await write(activeIdentity, 'running'); await assert.rejects(reader.assertChannelIdle(activeIdentity), { code: 'CHANNEL_BUSY' });
  assert.equal((await readdir(root)).includes('transaction.lock'), false);
  await assert.rejects(reader.assertChannelIdle({ ...input, sourceBackend: 'dsh' }), { code: 'INVALID_INPUT' });
});
test('idle assertion does not create absent root', async t => {
  const root = await mkdtemp(join(tmpdir(), 'collab-idle-absent-')); t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal((await createCollaborationReader({ root: join(root, 'absent') }).assertChannelIdle({ backend: 'codex', cwd: root, session: 'fixture' })).idle, true); assert.deepEqual(await readdir(root), []);
});
