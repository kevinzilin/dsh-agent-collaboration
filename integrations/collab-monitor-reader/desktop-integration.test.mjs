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
for (const variant of ['normal', 'blank', 'truncated', 'window-limit']) test(`real desktop writer and owner/external monitors agree without resubmission (${variant})`, async t => {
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
  if (variant === 'blank') records[17].event.data.message.content[0].text = ' \n ';
  if (variant === 'truncated') records[17].event.data.message.content[0].text = 'x'.repeat(100001);
  if (variant === 'window-limit') {
    records.length = 17;
    for (let seq = 17; seq <= 10000; seq++) records.push({ type: 'event', event: { seq, time: seq, type: 'step/start', data: {} } });
  }
  await sink({ type: 'snapshot', header: { id: grant.sessionId }, cursor: records.length - 1, records });
  const before = await readFile(join(root, 'jobs', `${job.jobId}.json`));
  const client = async (action, { pairingId, ...args }) => { assert.equal(pairingId, issued.grantId); return service.invoke({ grant, action, args }); };
  const registry = createDesktopRouteRegistry({ root: join(root, 'routes'), client }); await registry.register({ pairingId: issued.grantId, jobId: job.jobId });
  const owner = createDesktopOwnerReader({ root: join(root, 'jobs') }), external = createDesktopExternalReader({ registry, client });
  assert.deepEqual(await external.list(), await owner.list());
  assert.deepEqual(await external.events({ jobId: job.jobId }), await owner.events({ jobId: job.jobId }));
  const page = await owner.events({ jobId: job.jobId });
  const live = await client('result', { pairingId: issued.grantId, jobId: job.jobId });
  assert.deepEqual(await owner.result(job.jobId), { jobId: job.jobId, state: live.state, result: live.result });
  assert.equal(page.reset, true); assert.equal(page.gap, variant === 'window-limit');
  assert.equal(page.observationDetails.final.availability, 'unknown');
  if (variant === 'normal') {
    assert.ok(page.events.some(e => e.payload.text === '你好，DSH 已收到 Antigravity 的连通性测试消息。'));
    assert.equal(live.state, 'completed');
  } else if (variant === 'blank') {
    assert.equal(live.state, 'failed');
    assert.equal(live.result.error.code, 'EMPTY_RESPONSE');
    assert.equal(page.observationDetails.failureCode, 'EMPTY_RESPONSE');
  } else if (variant === 'truncated') {
    assert.equal(live.state, 'completed');
    assert.equal(live.result.answer.length, 100000);
    assert.equal(live.result.truncated, true);
    assert.deepEqual(page.observationDetails.reasons.map(r => r.code), ['SOURCE_TRUNCATED']);
  } else {
    assert.equal(live.state, 'unknown');
    assert.ok(live.result.limitations.includes('window-limit'));
    assert.deepEqual(page.observationDetails.reasons.map(r => r.code), ['EVENT_LIMIT']);
  }
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE_|Bearer [A-Za-z]/); assert.equal(sends, 1);
  assert.deepEqual(await readFile(join(root, 'jobs', `${job.jobId}.json`)), before);
});
