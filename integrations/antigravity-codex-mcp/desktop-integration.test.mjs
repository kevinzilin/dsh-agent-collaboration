import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDesktopClient } from './desktop-client.mjs';
import { createGrantRegistry } from '../../plugins/desktop-collaboration-bridge/grants.mjs';
import { createPairFiles, createOwnerOperations } from '../../plugins/desktop-collaboration-bridge/index.js';
import { createDesktopJobs } from '../../plugins/desktop-collaboration-bridge/jobs.mjs';
import { createSessionProjection } from '../../plugins/desktop-collaboration-bridge/session-projection.mjs';
import { startBridgeListener } from '../../plugins/desktop-collaboration-bridge/transport.mjs';

for (const clientId of ['antigravity', 'codex']) test(`${clientId} owner pairing -> local MCP client -> durable jobs -> attributed public result; three rounds`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-bridge-integrated-'));
  const grants = createGrantRegistry({ hostInstanceId: 'host-fixture' });
  const sinks = new Set(), history = []; let sends = 0, seq = -1;
  let service;
  const adapter = {
    bind() {},
    async invoke({ grant, args }) {
      sends++;
      const jobs = (await service.readSession({ currentGrant: grant, sessionId: grant.sessionId })).jobs;
      const job = jobs.find(j => j.requestId === args.requestId);
      const frames = [
        { type: 'turn/start', data: { turn: sends } },
        { type: 'user/message', data: { id: `msg-${sends}`, role: 'user', source: { kind: 'user', rpcId: job.nativeRequestId, principal: { kind: 'collab-bridge', grantId: grant.grantId, clientId: grant.clientId } }, content: [{ type: 'text', text: args.prompt }] } },
        { type: 'assistant/message', data: { turn: sends, step: 1, message: { content: [{ type: 'reasoning', text: 'PRIVATE_FIXTURE' }, { type: 'text', text: `答复${sends}` }] } } },
        { type: 'turn/end', data: { turn: sends, reason: { kind: 'completed' } } },
      ];
      for (const event of frames) {
        const frame = { type: 'event', event: { ...event, seq: ++seq, time: Date.now(), surfaceOp: 'append' } }; history.push(frame);
        for (const callback of [...sinks]) await callback(frame);
      }
      return { accepted: true };
    },
    async consumeInternalFollow(_, callback, { signal }) {
      sinks.add(callback);
      await callback({ type: 'snapshot', header: { id: 'session-fixture' }, records: history.slice(), cursor: seq, hasMore: false });
      await new Promise(resolve => { if (signal.aborted) resolve(); else signal.addEventListener('abort', resolve, { once: true }); });
      sinks.delete(callback);
    },
    async revoke(owner, id) { return grants.revoke({ owner: true }, id); },
  };
  service = await createDesktopJobs({ root: join(root, 'jobs'), adapter, createProjection: createSessionProjection, grants });
  const listener = await startBridgeListener({ grants, adapter: service });
  const files = createPairFiles(join(root, 'pairings'));
  const operations = createOwnerOperations({ sessions: { get: id => id === 'session-fixture' ? {} : undefined }, grants, adapter, jobs: service, files, url: listener.url });
  t.after(async () => { await operations.close(); await listener.close(); await service.close(); await files.close(); await rm(root, { recursive: true, force: true }); });
  const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  const identity = clientId === 'codex' ? { clientId } : {}; // Old AG callers omit the client.
  const pairing = await operations.invoke('issue', { sessionId: 'session-fixture', confirmed: true, expiresInMs: 60000, ...identity }, owner, owner.signal);
  const client = createDesktopClient({ root: join(root, 'pairings'), ...identity });
  const other = createDesktopClient({ root: join(root, 'pairings'), clientId: clientId === 'codex' ? 'antigravity' : 'codex' });
  await assert.rejects(other('send', { pairingId: pairing.pairingId, requestId: 'wrong', prompt: 'not authorized' }), { code: 'PAIRING_UNAVAILABLE' });
  for (let round = 1; round <= 3; round++) {
    const args = { pairingId: pairing.pairingId, requestId: `round-${round}`, prompt: `测试${round}` };
    const job = await client('send', args);
    assert.equal(job.clientId, clientId);
    let status = job;
    for (let count = 0; count < 100 && !['completed', 'unknown', 'failed'].includes(status.state); count++) {
      await new Promise(resolve => setTimeout(resolve, 5)); status = await client('status', { pairingId: pairing.pairingId, jobId: job.jobId });
    }
    assert.equal(status.state, 'completed', JSON.stringify(status));
    const result = await client('result', { pairingId: pairing.pairingId, jobId: job.jobId });
    assert.equal(result.result.answer, `答复${round}`);
    assert.ok(!JSON.stringify(result).includes('PRIVATE_FIXTURE'));
    assert.equal((await client('send', args)).jobId, job.jobId);
  }
  assert.equal(sends, 3);
  await operations.invoke('revoke', { sessionId: 'session-fixture', pairingId: pairing.pairingId, ...identity }, owner, owner.signal);
  await assert.rejects(client('status', { pairingId: pairing.pairingId, jobId: 'djob-fixture' }), { code: 'PAIRING_UNAVAILABLE' });
});
