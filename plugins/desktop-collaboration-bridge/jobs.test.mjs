import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, readFile, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createDesktopJobs } from './jobs.mjs';
import { createGrantRegistry } from './grants.mjs';
import { createSessionProjection } from './session-projection.mjs';
import { completedReplyFrames } from './reply-regression-fixture.mjs';
const pause = ms => new Promise(r => setTimeout(r, ms));
const hash = s => createHash('sha256').update(s).digest('hex');
async function setup(t, projectionFactory) {
  const root = await mkdtemp(join(tmpdir(), 'desktop-jobs-test-'));
  const grants = createGrantRegistry({ hostInstanceId: 'host-test' });
  const issued = grants.issue({ owner: true }, { sessionId: 'session-test', clientId: 'client-test', confirmed: true });
  const grant = grants.lookup(issued.grantId);
  let sink, sends = 0, followSignal;
  const adapter = {
    async invoke() { sends++; return { accepted: true }; },
    async consumeInternalFollow(_, callback, { signal }) { sink = callback; followSignal = signal; await new Promise(resolve => { if (signal.aborted) resolve(); else signal.addEventListener('abort', resolve, { once: true }); }); },
  };
  const createProjection = projectionFactory ?? (() => ({ ingest: frame => frame.projected }));
  const service = await createDesktopJobs({ root, grants, adapter, createProjection });
  t.after(async () => { await service.close(); await pause(20); await rm(root, { recursive: true, force: true }); });
  const invoke = (action, args, selected = grant) => service.invoke({ grant: selected, action, args });
  async function follow(frame) { for (let i = 0; i < 100 && !sink; i++) await pause(5); assert.ok(sink); await sink(frame); }
  return { root, grants, grant, adapter, createProjection, service, invoke, follow, sends: () => sends, followSignal: () => followSignal };
}
const attr = (job, patch = {}) => ({ status: 'consumed', requestId: job.nativeRequestId, grantId: job.grantId, messageId: 'm1', queuedSeq: 1, consumedSeq: 3, turn: 1, mixed: false, gap: false, ...patch });
const event = (n, text) => ({ id: `native:${n}:message.completed`, nativeSeq: n, kind: 'message.completed', actor: { role: 'assistant' }, payload: { text }, occurredAt: new Date(0).toISOString(), visibility: 'public' });
const projected = (job, events, state = 'running', patch = {}) => ({ projected: { events, attribution: attr(job), state, cursor: 4, gap: false, reset: false, ...patch } });

test('send durably records binding before async invoke, idempotent conflict and no raw prompt', async t => {
  const s = await setup(t);
  const args = { requestId: 'req-1', prompt: 'synthetic PRIVATE_PROMPT password=SECRET' };
  const job = await s.invoke('send', args);
  assert.equal(s.sends(), 0); assert.equal(job.state, 'accepted'); assert.equal(job.accepted, false);
  assert.equal(job.nativeRequestId, `collab-${hash(`${s.grant.grantId}:req-1`)}`);
  assert.equal((await s.invoke('send', args)).jobId, job.jobId);
  await assert.rejects(s.invoke('send', { ...args, prompt: 'changed' }), { code: 'REQUEST_CONFLICT' });
  const disk = await readFile(join(s.root, `${job.jobId}.json`), 'utf8');
  assert.ok(!disk.includes('PRIVATE_PROMPT')); assert.ok(!disk.includes('SECRET'));
  await s.follow(projected(job, [], 'running'));
  assert.equal(s.sends(), 1);
  assert.equal((await s.invoke('result', { jobId: job.jobId })).result, null);
});

test('projection completion must be matched, consumed and unmixed; raw fields never escape', async t => {
  const s = await setup(t);
  const job = await s.invoke('send', { requestId: 'r', prompt: 'synthetic' });
  await s.follow(projected(job, [{ ...event(4, 'Bearer abcdefghijklmnopqrstuvwxyz'), raw: 'PRIVATE_RAW', reasoning: 'PRIVATE_THOUGHT' }], 'completed'));
  const status = await s.invoke('status', { jobId: job.jobId }); assert.equal(status.state, 'completed');
  const page = await s.invoke('events', { jobId: job.jobId });
  assert.equal(page.events[0].seq, 1); assert.ok(page.events[0].payload.text.includes('REDACTED'));
  assert.ok(!JSON.stringify(page).includes('PRIVATE_'));
  assert.equal((await s.invoke('result', { jobId: job.jobId })).result.verified, false);
  const other = await setup(t);
  const ambiguous = await other.invoke('send', { requestId: 'r2', prompt: 'synthetic' });
  await other.follow(projected(ambiguous, [event(4, 'mixed answer')], 'completed', { attribution: attr(ambiguous, { mixed: true }) }));
  assert.equal((await other.invoke('status', { jobId: ambiguous.jobId })).state, 'unknown');
});

test('real projection preserves completed reply through native metadata and runtime context in durable jobs', async t => {
  for (const opening of [false, true]) {
    const s = await setup(t, createSessionProjection);
    const job = await s.invoke('send', { requestId: 'native-reply', prompt: 'connection test' });
    const records = completedReplyFrames({ requestId: job.nativeRequestId, grantId: job.grantId });
    if (opening) await s.follow({ type: 'snapshot', header: { id: s.grant.sessionId }, cursor: 19, records });
    else for (const frame of records) await s.follow(frame);
    const result = await s.invoke('result', { jobId: job.jobId });
    assert.equal(result.state, 'completed'); assert.equal(result.gap, false);
    assert.equal(result.result.answer, '你好，DSH 已收到 Antigravity 的连通性测试消息。');
    assert.equal(result.result.verified, false); // No independent factual verification is claimed.
    const disk = await readFile(join(s.root, `${job.jobId}.json`), 'utf8');
    assert.equal(disk.includes('PRIVATE_'), false);
    const page = await s.invoke('events', { jobId: job.jobId });
    assert.deepEqual(page.events.map(e => e.nativeSeq), [4, 9, 17, 19]);
    assert.equal(page.gap, false);
    assert.equal(page.reset, opening);
    assert.equal(s.sends(), 1);
    assert.equal(s.followSignal().aborted, true);
  }
  for (const mutation of ['missing', 'mixed', 'unknown-source']) {
    const s = await setup(t, createSessionProjection);
    const job = await s.invoke('send', { requestId: `native-${mutation}`, prompt: 'connection test' });
    const records = completedReplyFrames({ requestId: job.nativeRequestId, grantId: job.grantId });
    if (mutation === 'mixed') records[11].event.data.source = { kind: 'user', rpcId: 'other' };
    if (mutation === 'unknown-source') records[11].event.data.source = { kind: 'unverified-context' };
    for (const frame of records) if (mutation !== 'missing' || frame.event.seq !== 16) await s.follow(frame);
    const result = await s.invoke('result', { jobId: job.jobId });
    assert.equal(result.state, 'unknown'); assert.equal(result.result.answer, '');
    const page = await s.invoke('events', { jobId: job.jobId, afterSeq: 999 });
    assert.equal(page.reset, true);
    assert.equal(page.gap, result.gap); // Actual gaps survive a cursor reset.
  }
});

test('reset snapshots replace prior events and version stale cursors without duplicates', async t => {
  const s = await setup(t); const job = await s.invoke('send', { requestId: 'reset', prompt: 'synthetic' });
  await s.follow(projected(job, [event(4, 'old')], 'running'));
  const first = await s.invoke('events', { jobId: job.jobId }); assert.equal(first.nextSeq, 1);
  await s.follow(projected(job, [event(4, 'corrected')], 'completed', { reset: true }));
  const corrected = await s.invoke('events', { jobId: job.jobId, afterSeq: 0 });
  assert.equal(corrected.reset, true); assert.equal(corrected.snapshotVersion, 1);
  assert.equal(corrected.gap, false); // A full replacement window is not missing observations.
  assert.equal(corrected.events.length, 1); assert.equal(corrected.events[0].payload.text, 'corrected');
  assert.equal(corrected.nextSeq, 2);
  await s.follow(projected(job, [event(4, 'corrected')], 'completed'));
  assert.equal((await s.invoke('events', { jobId: job.jobId, afterSeq: 2 })).events.length, 0);
});

test('revoked, wrong-scope and new grants cannot read old jobs or readSession', async t => {
  const s = await setup(t); const job = await s.invoke('send', { requestId: 'bound', prompt: 'synthetic' });
  await assert.rejects(s.invoke('status', { jobId: job.jobId }, { ...s.grant, sessionId: 'other' }), { code: 'UNAUTHORIZED' });
  await assert.rejects(s.service.readSession({ currentGrant: s.grant, sessionId: 'other' }), { code: 'GRANT_SCOPE_MISMATCH' });
  assert.equal((await s.service.readSession({ currentGrant: s.grant, sessionId: s.grant.sessionId })).jobs.length, 1);
  const next = s.grants.issue({ owner: true }, { sessionId: s.grant.sessionId, clientId: s.grant.clientId, confirmed: true });
  await assert.rejects(s.invoke('status', { jobId: job.jobId }, s.grants.lookup(next.grantId)), { code: 'GRANT_SCOPE_MISMATCH' });
  s.grants.revoke({ owner: true }, s.grant.grantId);
  await assert.rejects(s.invoke('status', { jobId: job.jobId }), { code: 'UNAUTHORIZED' });
  await assert.rejects(s.service.readSession({ currentGrant: s.grant, sessionId: s.grant.sessionId }), { code: 'UNAUTHORIZED' });
});

test('exclusive root lock, restart marks unresolved unknown and never resubmits', async t => {
  const s = await setup(t); const job = await s.invoke('send', { requestId: 'restart', prompt: 'synthetic' });
  await assert.rejects(createDesktopJobs({ root: s.root, grants: s.grants, adapter: s.adapter, createProjection: s.createProjection }), { code: 'SESSION_BUSY' });
  await s.service.close();
  // Simulated crash journal after the operator verified/released the stale root lock.
  const path = join(s.root, `${job.jobId}.json`), saved = JSON.parse(await readFile(path, 'utf8'));
  saved.state = 'running'; delete saved.reason;
  await writeFile(path, JSON.stringify(saved));
  let count = 0;
  const restarted = await createDesktopJobs({ root: s.root, grants: s.grants, adapter: { ...s.adapter, invoke: async () => { count++; throw new Error('must not replay'); } }, createProjection: s.createProjection });
  try {
    const recovered = await restarted.invoke({ grant: s.grant, action: 'send', args: { requestId: 'restart', prompt: 'synthetic' } });
    assert.equal(recovered.state, 'unknown'); assert.equal(recovered.reason, 'restart-unresolved'); assert.equal(count, 0);
  } finally { await restarted.close(); }
});

test('wrong snapshot session and wrong attribution fail closed', async t => {
  const s = await setup(t); const job = await s.invoke('send', { requestId: 'scope', prompt: 'synthetic' });
  await s.follow({ type: 'snapshot', header: { id: 'another-session' }, ...projected(job, [event(2, 'other private session')], 'completed') });
  assert.equal((await s.invoke('status', { jobId: job.jobId })).state, 'unknown');
  assert.deepEqual((await s.invoke('events', { jobId: job.jobId })).events, []);
  const other = await setup(t); const j = await other.invoke('send', { requestId: 'attr', prompt: 'synthetic' });
  await other.follow(projected(j, [event(2, 'wrong')], 'completed', { attribution: attr(j, { requestId: 'other' }) }));
  assert.equal((await other.invoke('status', { jobId: j.jobId })).reason, 'projection-invalid');
});

test('job storage rejects extra fields and oversized files without exposing stored JSON', async t => {
  const s = await setup(t); const job = await s.invoke('send', { requestId: 'bad', prompt: 'synthetic' }); await s.service.close();
  const path = join(s.root, `${job.jobId}.json`), saved = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify({ ...saved, private: 'SECRET' }));
  await assert.rejects(createDesktopJobs({ root: s.root, grants: s.grants, adapter: s.adapter, createProjection: s.createProjection }), { code: 'BRIDGE_FAILED' });
  await writeFile(path, ' '.repeat(4 * 1024 * 1024 + 1));
  await assert.rejects(createDesktopJobs({ root: s.root, grants: s.grants, adapter: s.adapter, createProjection: s.createProjection }), { code: 'BRIDGE_FAILED' });
  assert.ok(!(await readdir(s.root)).includes('jobs.lock'));
});

test('same-session active and unknown jobs block new requests but preserve idempotent replay', async t => {
  const s = await setup(t), args = { requestId: 'busy-1', prompt: 'synthetic' };
  const job = await s.invoke('send', args);
  await assert.rejects(s.invoke('send', { requestId: 'busy-2', prompt: 'synthetic' }), { code: 'SESSION_BUSY' });
  assert.equal((await s.invoke('send', args)).jobId, job.jobId);
  await s.follow(projected(job, [], 'unknown'));
  await assert.rejects(s.invoke('send', { requestId: 'busy-3', prompt: 'synthetic' }), { code: 'SESSION_BUSY' });
  assert.equal((await s.invoke('send', args)).state, 'unknown');
});

test('terminal projection aborts follow and ignores late correction without changing completion', async t => {
  const s = await setup(t); const job = await s.invoke('send', { requestId: 'terminal', prompt: 'synthetic' });
  await s.follow(projected(job, [event(4, 'confirmed answer')], 'completed'));
  assert.equal(s.followSignal().aborted, true);
  await s.follow(projected(job, [event(4, 'late correction')], 'running', { reset: true }));
  assert.equal((await s.invoke('status', { jobId: job.jobId })).state, 'completed');
  assert.equal((await s.invoke('result', { jobId: job.jobId })).result.answer, 'confirmed answer');
});

test('follow ending without a terminal outcome aborts a pending invoke and records unknown', async t => {
  const s = await setup(t); let invokeSignal;
  s.adapter.invoke = async ({ signal }) => { invokeSignal = signal; await new Promise(resolve => { if (signal.aborted) resolve(); else signal.addEventListener('abort', resolve, { once: true }); }); throw new Error('synthetic aborted admission'); };
  s.adapter.consumeInternalFollow = async () => {};
  const job = await s.invoke('send', { requestId: 'follow-end', prompt: 'synthetic' });
  let observed;
  for (let i = 0; i < 100; i++) { observed = await s.invoke('status', { jobId: job.jobId }); if (observed.state === 'unknown' && invokeSignal?.aborted) break; await pause(5); }
  assert.equal(observed.state, 'unknown');
  assert.equal(observed.reason, 'follow-ended');
  assert.equal(invokeSignal.aborted, true);
  assert.equal(observed.accepted, false);
});

test('event cap marks gap and prevents false success', async t => {
  const s = await setup(t); const job = await s.invoke('send', { requestId: 'cap', prompt: 'synthetic' });
  await s.follow(projected(job, Array.from({ length: 2001 }, (_, n) => event(n, 'small')), 'completed'));
  const status = await s.invoke('status', { jobId: job.jobId });
  assert.equal(status.state, 'unknown'); assert.equal(status.gap, true); assert.equal(status.reason, 'window-limit');
  assert.ok((await stat(join(s.root, `${job.jobId}.json`))).size < 4 * 1024 * 1024);
});
