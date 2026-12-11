import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHandler, apply } from './index.js';
import { createCompositeReader, createDesktopOwnerReader } from '../../integrations/collab-monitor-reader/index.mjs';
import { createCollaborationReader } from '../../integrations/collab-core/index.mjs';
const owner = { principal: { kind: 'owner' } };
test('host desktop schema source fields/reset/full text are read only through actual filesystem', async t => {
  const root = await mkdtemp(join(tmpdir(), 'monitor-host-')); t.after(() => rm(root, { recursive: true, force: true }));
  const jobId = 'djob-12345678-1234-1234-1234-123456789abc', text = 'public answer '.repeat(5000);
  const job = { schemaVersion: 1, jobId, grantId: 'grant-1', hostInstanceId: 'host-1', sessionId: 'session-1', clientId: 'antigravity', requestId: 'req-1', nativeRequestId: `collab-${'a'.repeat(64)}`, payloadHash: 'b'.repeat(64), state: 'completed', version: 2, createdAt: '2026-12-11T00:00:00.000Z', updatedAt: '2026-12-11T00:01:00.000Z', accepted: true, events: [{ id: 'assistant-final', nativeSeq: 17, kind: 'message.completed', actor: { role: 'assistant' }, payload: { text }, occurredAt: '2026-12-11T00:01:00.000Z', visibility: 'public', seq: 8 }], nextSeq: 8, baseSeq: 7, snapshotVersion: 1, gap: false, attribution: null, cursor: 17 };
  const path = join(root, `${jobId}.json`); await writeFile(path, JSON.stringify(job)); const before = await readFile(path);
  const reader = createCompositeReader({ local: createCollaborationReader({ root: join(root, 'absent-core') }), desktop: createDesktopOwnerReader({ root }) });
  const handler = createHandler(reader);
  const listing = await handler('list', {}, null, owner); assert.equal(listing.ok, true); assert.equal(listing.value.jobs[0].jobId, jobId); assert.equal(listing.value.jobs[0].sourceBackend, 'antigravity'); assert.equal(listing.value.jobs[0].transport, 'desktop-bridge'); assert.equal(listing.value.jobs[0].channelId, undefined); assert.equal(listing.value.jobs[0].grantId, undefined);
  const page = await handler('events', { jobId }, null, owner); assert.equal(page.ok, true); assert.equal(page.value.reset, true); assert.equal(page.value.gap, false); assert.equal(page.value.snapshotVersion, 1); assert.equal(page.value.events[0].payload.text.length, 8192); assert.equal(page.value.events[0].payload.previewTruncated, true);
  let accumulated = '', offset = 0;
  for (;;) { const result = await handler('text', { jobId, seq: 8, offset, limit: 10000 }, null, owner); assert.equal(result.ok, true); accumulated += result.value.text; offset = result.value.nextOffset; if (!result.value.hasMore) break; }
  assert.equal(accumulated, text); assert.equal((await handler('text', { jobId, seq: 7 }, null, owner)).ok, false);
  assert.equal((await handler('list', {}, null, { principal: { kind: 'external' } })).error.code, 'monitor/forbidden');
  assert.equal((await handler('events', { jobId: '../escape' }, null, owner)).ok, false);
  assert.deepEqual(await readFile(path), before);
});
test('apply uses explicit separate owner desktop root and registers only read endpoints', () => {
  const registered = [], effects = []; const ctx = { connection: { fetch: { register: route => registered.push(route.path) } }, effect: fn => { effects.push(fn); fn(); } };
  apply(ctx, { root: join(tmpdir(), 'not-created-core'), desktopJobsRoot: join(tmpdir(), 'not-created-desktop') });
  assert.deepEqual(registered, ['/api/collaboration-monitor/list', '/api/collaboration-monitor/events', '/api/collaboration-monitor/text', '/api/collaboration-monitor/conversation', '/api/collaboration-monitor/result']); assert.equal(effects.length, 6);
});
