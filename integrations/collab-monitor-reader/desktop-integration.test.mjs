import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDesktopJobs } from '../../plugins/desktop-collaboration-bridge/jobs.mjs';
import { createGrantRegistry } from '../../plugins/desktop-collaboration-bridge/grants.mjs';
import { createSessionProjection } from '../../plugins/desktop-collaboration-bridge/session-projection.mjs';
import { completedReplyFrames } from '../../plugins/desktop-collaboration-bridge/reply-regression-fixture.mjs';
import { createDesktopOwnerReader, createDesktopRouteRegistry, createDesktopExternalReader } from './index.mjs';
test('real desktop writer/grants/projection produces identical owner/external catalog and events without resubmission', async t => {
  const root = await mkdtemp(join(tmpdir(), 'monitor-real-desktop-')); let sends = 0, sink, subscribed;
  const ready = new Promise(resolve => { subscribed = resolve; });
  const grants = createGrantRegistry({ hostInstanceId: 'fixture-host' });
  const issued = grants.issue({ owner: true }, { sessionId: 'fixture-session', clientId: 'antigravity', confirmed: true }); const grant = grants.lookup(issued.grantId);
  const service = await createDesktopJobs({ root: join(root, 'jobs'), grants, createProjection: createSessionProjection, adapter: {
    async invoke() { sends++; return { accepted: true }; },
    async consumeInternalFollow(_, callback, { signal }) { sink = callback; subscribed(); await new Promise(resolve => { if (signal.aborted) resolve(); else signal.addEventListener('abort', resolve, { once: true }); }); },
  } });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  const job = await service.invoke({ grant, action: 'send', args: { requestId: 'fixture-request', prompt: 'public fixture only' } });
  await ready;
  const records = completedReplyFrames({ requestId: job.nativeRequestId, grantId: job.grantId });
  await sink({ type: 'snapshot', header: { id: grant.sessionId }, cursor: 19, records });
  const before = await readFile(join(root, 'jobs', `${job.jobId}.json`));
  const client = async (action, { pairingId, ...args }) => { assert.equal(pairingId, issued.grantId); return service.invoke({ grant, action, args }); };
  const registry = createDesktopRouteRegistry({ root: join(root, 'routes'), client }); await registry.register({ pairingId: issued.grantId, jobId: job.jobId });
  const owner = createDesktopOwnerReader({ root: join(root, 'jobs') }), external = createDesktopExternalReader({ registry, client });
  assert.deepEqual(await external.list(), await owner.list());
  assert.deepEqual(await external.events({ jobId: job.jobId }), await owner.events({ jobId: job.jobId }));
  const page = await owner.events({ jobId: job.jobId });
  assert.equal(page.reset, true); assert.equal(page.gap, false); assert.ok(page.events.some(e => e.payload.text === '你好，DSH 已收到 Antigravity 的连通性测试消息。'));
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE_|Bearer [A-Za-z]/); assert.equal(sends, 1);
  assert.deepEqual(await readFile(join(root, 'jobs', `${job.jobId}.json`)), before);
});
