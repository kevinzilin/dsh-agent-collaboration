import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createCollaborationReader } from './index.mjs';
import { createCompositeReader } from '../collab-monitor-reader/index.mjs';

test('one unreadable journal cannot hide healthy shared jobs; admission remains fail closed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'reader-partial-')); t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'jobs'));
  const ids = [`job-${randomUUID()}`, `job-${randomUUID()}`];
  const job = { schemaVersion: 1, jobId: ids[0], channelId: 'ch-fixture', requestId: 'fixture', backend: 'codex', sourceBackend: 'antigravity', transport: 'acp', cwd: root, session: 'fixture', state: 'completed', version: 1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', owner: { pid: process.pid, host: hostname(), token: 'fixture' }, payloadHash: 'a'.repeat(64) };
  await writeFile(join(root, 'jobs', ids[0] + '.jsonl'), JSON.stringify({ schemaVersion: 1, job, events: [] }) + '\n');
  const bad = join(root, 'jobs', ids[1] + '.jsonl'); await writeFile(bad, '{not valid}\n');
  const before = await readFile(bad);
  const reader = createCollaborationReader({ root });
  const page = await reader.list();
  assert.equal(page.jobs.length, 1); assert.equal(page.jobs[0].jobId, ids[0]);
  assert.equal(page.partial, true); assert.equal(page.unavailableCount, 1);
  assert.equal(page.hasMore, false);
  const composite = createCompositeReader({ local: reader, desktop: { list: async () => ({ jobs: [], hasMore: false }) } });
  const merged = await composite.list();
  assert.equal(merged.jobs.length, 1); assert.equal(merged.partial, true); assert.equal(merged.unavailableCount, 1);
  assert.deepEqual(await composite.list({ projectsOnly: true }), { projects: [root], partial: true });
  await assert.rejects(reader.status(ids[1]), { code: 'STORE_CORRUPT' });
  await assert.rejects(reader.events({ jobId: ids[1] }), { code: 'STORE_CORRUPT' });
  await assert.rejects(reader.assertChannelIdle({ backend: 'codex', cwd: root, session: 'fixture' }), { code: 'STORE_CORRUPT' });
  assert.deepEqual(await readFile(bad), before);
});

test('project discovery keeps only authorized ACP paths and skips desktop discovery', async t => {
  const root = await mkdtemp(join(tmpdir(), 'reader-projects-')); t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'jobs'));
  const fixtures = [
    ['C:/older', 'old'], ['C:/work/', 'duplicate'], ['c:/Work', 'allowed'], ['C:/work', 'denied'],
    ['C:/hidden', 'foreign'], ['C:/blocked', 'denied'], ['C:/desktop', 'desktop', 'desktop-bridge'], ['relative', 'relative'],
  ];
  for (const [i, [cwd, session, transport = 'acp']] of fixtures.entries()) {
    const jobId = 'job-' + randomUUID(), stamp = new Date(i * 1000).toISOString();
    const job = { schemaVersion: 1, jobId, channelId: 'ch-fixture', requestId: jobId, backend: 'codex', transport,
      cwd, session, state: 'completed', version: 1, createdAt: stamp, updatedAt: stamp, owner: {}, payloadHash: 'a'.repeat(64) };
    await writeFile(join(root, 'jobs', jobId + '.jsonl'), JSON.stringify({ schemaVersion: 1, job, events: [] }) + '\n');
  }
  const local = createCollaborationReader({ root, canAccess: job => job.session !== 'foreign' });
  let desktopReads = 0;
  const reader = createCompositeReader({ local, desktop: { async list() { desktopReads++; } } });
  const checked = [];
  const result = await reader.list({ projectsOnly: true, authorize: async job => {
    checked.push(job.session);
    return job.session !== 'denied';
  } });
  assert.deepEqual(result, { projects: ['c:/Work', 'C:/older'] });
  assert.deepEqual(checked, ['denied', 'denied', 'allowed', 'old']);
  assert.equal(desktopReads, 0);
});
