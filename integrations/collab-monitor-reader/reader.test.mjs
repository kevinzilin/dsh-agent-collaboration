import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createDesktopOwnerReader, createDesktopRouteRegistry, createDesktopExternalReader, createCompositeReader } from './index.mjs';
import { createCollaborationService, createCollaborationReader } from '../collab-core/index.mjs';
const uuid = '12345678-1234-1234-1234-123456789abc';
export const fixture = (overrides = {}) => ({ schemaVersion: 1, jobId: `djob-${uuid}`, grantId: uuid, hostInstanceId: 'host-1', sessionId: 'session-1', clientId: 'antigravity', requestId: 'req-1', nativeRequestId: `collab-${'a'.repeat(64)}`, payloadHash: 'b'.repeat(64), state: 'completed', version: 2, createdAt: '2026-12-11T00:00:00.000Z', updatedAt: '2026-12-11T00:01:00.000Z', accepted: true, events: [{ id: 'assistant-final', nativeSeq: 17, kind: 'message.completed', actor: { role: 'assistant' }, payload: { text: 'public answer' }, occurredAt: '2026-12-11T00:01:00.000Z', visibility: 'public', seq: 8 }], nextSeq: 8, baseSeq: 7, snapshotVersion: 1, gap: false, attribution: null, cursor: 17, ...overrides });
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'monitor-reader-')); t.after(() => rm(root, { recursive: true, force: true }));
  const jobs = join(root, 'jobs'); await mkdir(jobs); let job = fixture();
  const save = async value => { job = value; await writeFile(join(jobs, `${job.jobId}.json`), JSON.stringify(job)); };
  await save(job); const owner = createDesktopOwnerReader({ root: jobs });
  return { root, jobs, owner, save, job };
}
function bridge(job, controls = {}) {
  return async (action, args) => {
    controls.calls?.push({ action, args });
    if (controls.revoked || args.pairingId !== uuid || args.childHandle !== 'child-1') throw Object.assign(new Error('denied'), { code: 'UNAUTHORIZED' });
    if (action === 'status') { const { events, payloadHash, ...status } = job; return { ...status, ...(controls.changedScope ? { sessionId: 'other-session' } : {}) }; }
    if (action === 'events') return { jobId: job.jobId, events: job.events.slice(0, args.limit), nextSeq: job.nextSeq, hasMore: false, reset: true, snapshotVersion: job.snapshotVersion, gap: controls.oldResetGap ? true : job.gap };
    assert.fail(`unexpected action ${action}`);
  };
}
test('composite native views expose only recorded public diagnostics without changing historical journals', async t => {
  const { root, jobs, owner } = await setup(t);
  const reader = createCompositeReader({ local: createCollaborationReader({ root }), desktop: owner });
  const jobId = `job-${uuid}`, path = join(jobs, `${jobId}.jsonl`);
  const stamp = '2026-12-11T00:00:00.000Z';
  for (const [state, code] of [['failed', 'PROJECT_ACCESS_DENIED'], ['failed', 'EXECUTION_FAILED'], ['failed', 'PRIVATE_SENTINEL'],
    ['unknown', 'CONFIGURATION_OUTCOME_UNKNOWN'], ['unknown'], ['completed']]) {
    const job = { schemaVersion: 1, jobId, channelId: 'ch-fixture', requestId: 'req-1', backend: 'codex', sourceBackend: 'antigravity', transport: 'acp', cwd: root, session: 'fixture', state, version: 1, createdAt: stamp, updatedAt: stamp, owner: { pid: 1, host: 'fixture', token: 'PRIVATE_SENTINEL' }, payloadHash: 'a'.repeat(64) };
    const details = code === 'CONFIGURATION_OUTCOME_UNKNOWN' ? { phase: 'resume', causeCode: 'SESSION_LOCKED', acknowledged: [] } : undefined;
    const result = { answer: ' \n\t', limitations: [], ...(code && { error: { code, message: 'PRIVATE_SENTINEL', details } }) };
    const bytes = JSON.stringify({ schemaVersion: 1, job, result, events: [] }) + '\n';
    await writeFile(path, bytes);
    const view = await reader.status(jobId), listing = await reader.list(), page = await reader.events({ jobId });
    assert.equal(view.state, state); assert.equal(page.gap, false); assert.deepEqual(listing.jobs.find(item => item.jobId === jobId), view);
    assert.deepEqual(page.observationDetails, view.observationDetails);
    assert.equal(view.observationDetails.failureCode, code === 'PRIVATE_SENTINEL' ? undefined : code);
    assert.equal(view.observationDetails.failurePhase, details?.phase);
    assert.equal(view.observationDetails.failureCauseCode, details?.causeCode);
    assert.equal(view.observationDetails.final.availability, 'unavailable');
    const saved = await reader.result(jobId);
    assert.doesNotMatch(JSON.stringify([view, listing, page, saved]), /PRIVATE_SENTINEL/);
    assert.equal(saved.result.answer, result.answer);
    assert.equal(saved.result.error?.code, code === 'PRIVATE_SENTINEL' ? 'EXECUTION_FAILED' : code);
    assert.equal(await readFile(path, 'utf8'), bytes);
  }
});

test('owner reads complete public desktop schema without changing any old file/state/lock', async t => {
  const { jobs, owner, job } = await setup(t); await writeFile(join(jobs, 'jobs.lock'), 'owner lock');
  const path = join(jobs, `${job.jobId}.json`), before = await readFile(path);
  const view = await owner.status(job.jobId);
  assert.equal(view.transport, 'desktop-bridge'); assert.equal(view.sourceBackend, 'antigravity'); assert.equal(view.backend, 'dsh'); assert.equal(view.channelId, undefined);
  for (const secret of ['payloadHash', 'grantId', 'hostInstanceId', 'nativeRequestId', 'cursor', 'attribution']) assert.equal(Object.hasOwn(view, secret), false);
  const page = await owner.events({ jobId: job.jobId, afterSeq: 0, limit: 1 });
  assert.equal(page.reset, true); assert.equal(page.gap, false); assert.equal(page.events[0].seq, 8); assert.equal(page.events[0].messageId, 'assistant-final'); assert.equal(page.hasMore, false);
  assert.equal((await owner.result(job.jobId)).result.answer, 'public answer');
  assert.deepEqual(await readFile(path), before); assert.equal(await readFile(join(jobs, 'jobs.lock'), 'utf8'), 'owner lock');
  assert.deepEqual((await owner.list()).jobs, [view]);
});
test('desktop snapshot retention is not source loss and synthesized messages never prove independent final', async t => {
  const { owner, save, job } = await setup(t);
  const initial = (await owner.status(job.jobId)).observationDetails;
  assert.equal(initial.snapshotRetention, true); assert.equal(initial.sourceGap, false);
  assert.deepEqual(initial.final, { availability: 'unknown', sourceTruncated: null, characters: null });
  await save({ ...job, gap: true });
  const details = (await owner.events({ jobId: job.jobId })).observationDetails;
  assert.equal(details.sourceGap, true); assert.equal(details.reasonUnknown, true); assert.deepEqual(details.reasons, []);
  assert.equal(details.final.availability, 'unknown');
});

test('owner never guesses source from session namespace and keeps unknown/nonterminal stored state unchanged', async t => {
  const { owner, save, job } = await setup(t);
  await save({ ...job, state: 'unknown', sessionId: 'agy-synthetic', clientId: 'other-client' });
  assert.equal((await owner.status(job.jobId)).sourceBackend, undefined); assert.equal((await owner.status(job.jobId)).state, 'unknown');
  await save({ ...job, state: 'running' }); assert.equal((await owner.status(job.jobId)).state, 'running');
  assert.equal((await owner.status(job.jobId)).storedState, 'running'); assert.match((await owner.list()).jobs[0].observationNote, /does not verify/);
});
test('owner rejects unsupported raw fields, malformed event/attribution, limits and traversal', async t => {
  const { owner, save, job, jobs } = await setup(t);
  const invalid = [{ ...job, raw: 'PRIVATE_SENTINEL' }, { ...job, attribution: {} }, { ...job, events: [{ ...job.events[0], actor: { role: 'analysis' } }] }, { ...job, events: [{ ...job.events[0], payload: { text: 'public answer', reasoning: 'PRIVATE_SENTINEL' } }] }, { ...job, nextSeq: 99 }, { ...job, createdAt: 'bad' }];
  for (const value of invalid) { await save(value); await assert.rejects(owner.status(job.jobId), { code: 'STORE_CORRUPT' }); const listed = await owner.list(); assert.equal(listed.jobs.length, 0); assert.equal(listed.unavailableCount, 1); assert.equal(listed.partial, true); }
  await assert.rejects(owner.status('../escape'), { code: 'INVALID_JOB_ID' });
  await writeFile(join(jobs, `${job.jobId}.json`), ' '.repeat(4 * 1024 * 1024 + 1)); await assert.rejects(owner.status(job.jobId));
});
test('missing owner root remains missing; symlink roots and files cannot escape', async t => {
  const { root, jobs, job } = await setup(t); const missing = join(root, 'absent');
  assert.deepEqual((await createDesktopOwnerReader({ root: missing }).list()).jobs, []); assert.equal((await readdir(root)).includes('absent'), false);
  const alias = join(root, 'alias'); await symlink(jobs, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(createDesktopOwnerReader({ root: alias }).status(job.jobId), { code: 'STORE_CORRUPT' });
});
test('durable routes survive reader restart and reproduce owner projection; each read revalidates original child', async t => {
  const { root, owner, job } = await setup(t); const calls = [], controls = { calls }, client = bridge(job, controls), routesRoot = join(root, 'routes');
  const registry = createDesktopRouteRegistry({ root: routesRoot, client });
  await registry.register({ pairingId: uuid, childHandle: 'child-1', jobId: job.jobId });
  const disk = await readFile(join(routesRoot, `${job.jobId}.json`), 'utf8');
  assert.doesNotMatch(disk, /token|payloadHash|public answer|nativeRequestId|url/i);
  const reopened = createDesktopRouteRegistry({ root: routesRoot, client });
  const external = createDesktopExternalReader({ registry: reopened, client });
  assert.deepEqual((await external.list()).jobs, (await owner.list()).jobs);
  assert.deepEqual(await external.events({ jobId: job.jobId }), await owner.events({ jobId: job.jobId }));
  const count = calls.filter(c => c.action === 'status').length; await external.status(job.jobId); assert.equal(calls.filter(c => c.action === 'status').length, count + 1);
  assert.ok(calls.every(c => c.args.pairingId === uuid && c.args.childHandle === 'child-1'));
  controls.revoked = true; const denied = await external.list(); assert.equal(denied.jobs.length, 0); assert.equal(denied.unavailableCount, 1); assert.equal(JSON.stringify(denied).includes(job.sessionId), false);
  await assert.rejects(external.events({ jobId: job.jobId }), { code: 'UNAUTHORIZED' });
});
test('owner projects Codex desktop identity but AG cannot register or reopen a Codex route', async t => {
  const { root, owner, save, job } = await setup(t);
  const codex = { ...job, clientId: 'codex', sessionId: 'agy-not-an-identity', events: [{ ...job.events[0], actor: { role: 'user' } }] };
  await save(codex);
  const [view] = (await owner.list()).jobs;
  assert.equal(view.sourceBackend, 'codex'); assert.equal(view.backend, 'dsh'); assert.equal(view.transport, 'desktop-bridge');
  assert.equal(Object.hasOwn(view, 'clientId'), false);
  assert.deepEqual((await owner.events({ jobId: job.jobId })).events[0].actor, { role: 'user', backend: 'codex' });
  const calls = [], client = bridge(codex, { calls }), routes = join(root, 'routes');
  const registry = createDesktopRouteRegistry({ root: routes, client });
  const input = { pairingId: uuid, childHandle: 'child-1', jobId: job.jobId };
  await assert.rejects(registry.register(input), { code: 'GRANT_SCOPE_MISMATCH' });
  assert.deepEqual((await registry.list()).routes, []);
  await mkdir(routes, { recursive: true });
  const binding = Object.fromEntries(['jobId', 'grantId', 'hostInstanceId', 'sessionId', 'clientId'].map(key => [key, codex[key]]));
  await writeFile(join(routes, `${job.jobId}.json`), JSON.stringify({ schemaVersion: 1, pairingId: uuid, childHandle: 'child-1', binding }));
  const external = createDesktopExternalReader({ registry, client });
  assert.deepEqual(await external.list(), { jobs: [], hasMore: false, partial: true, unavailableCount: 1 });
  await assert.rejects(external.status(job.jobId), { code: 'STORE_CORRUPT' });
  await assert.rejects(external.events({ jobId: job.jobId }), { code: 'STORE_CORRUPT' });
  assert.equal(calls.length, 1, 'invalid route rejected before contacting the desktop client');
});
test('registry rejects unauthorized discovery/rebinding and external revalidates changed scope', async t => {
  const { root, job } = await setup(t); const controls = {}, client = bridge(job, controls);
  const registry = createDesktopRouteRegistry({ root: join(root, 'routes'), client });
  await assert.rejects(registry.register({ pairingId: uuid, childHandle: 'wrong-child', jobId: job.jobId }));
  assert.equal((await registry.list()).routes.length, 0);
  await registry.register({ pairingId: uuid, childHandle: 'child-1', jobId: job.jobId });
  controls.changedScope = true;
  await assert.rejects(registry.register({ pairingId: uuid, childHandle: 'child-1', jobId: job.jobId }), { code: 'GRANT_SCOPE_MISMATCH' });
  const external = createDesktopExternalReader({ registry, client }); await assert.rejects(external.status(job.jobId), { code: 'GRANT_SCOPE_MISMATCH' });
});
test('external old reset gap is corrected only with same freshly authorized snapshot', async t => {
  const { root, job } = await setup(t); const client = bridge(job, { oldResetGap: true });
  const registry = createDesktopRouteRegistry({ root: join(root, 'routes'), client }); await registry.register({ pairingId: uuid, childHandle: 'child-1', jobId: job.jobId });
  const page = await createDesktopExternalReader({ registry, client }).events({ jobId: job.jobId }); assert.equal(page.reset, true); assert.equal(page.gap, false);
});
for (const sourceBackend of ['antigravity', 'codex']) test(`${sourceBackend} native DSH persistent trusted context and composite routing/offset use real filesystem only`, async t => {
  const { root, owner, job } = await setup(t); const coreRoot = join(root, 'core');
  const service = createCollaborationService({ root: coreRoot, trustedContext: { sourceBackend, transport: 'acp' }, execute: async () => ({ status: 'completed', text: 'native public answer' }) }); t.after(() => service.close());
  const input = { backend: 'dsh', cwd: root, session: 'fixture', requestId: 'native-1', prompt: 'public request' };
  await assert.rejects(service.send({ ...input, sourceBackend: 'dsh' }), { code: 'INVALID_INPUT' });
  const native = await service.send(input); await service.wait(native.jobId, 3000);
  const local = createCollaborationReader({ root: coreRoot }), reader = createCompositeReader({ local, desktop: owner });
  assert.equal((await local.status(native.jobId)).sourceBackend, sourceBackend); assert.equal((await local.status(native.jobId)).transport, 'acp');
  assert.equal((await reader.list()).jobs.find(j => j.jobId === native.jobId).sourceBackend, sourceBackend);
  assert.equal((await reader.list()).jobs.length, 2); const first = await reader.list({ limit: 1 }), second = await reader.list({ limit: 1, offset: 1 });
  assert.equal(first.hasMore, true); assert.equal(second.hasMore, false); assert.notEqual(first.jobs[0].jobId, second.jobs[0].jobId);
  assert.equal((await reader.events({ jobId: job.jobId })).events[0].payload.text, 'public answer');
  assert.equal((await reader.result(native.jobId)).result.answer, 'native public answer');
  await assert.rejects(reader.events({ jobId: '../arbitrary' }), { code: 'INVALID_JOB_ID' });
  const legacy = createCollaborationService({ root: join(root, 'legacy'), execute: async () => ({ text: 'legacy' }) }); t.after(() => legacy.close());
  const old = await legacy.send({ ...input, backend: 'codex' }); await legacy.wait(old.jobId, 3000); assert.equal((await legacy.status(old.jobId)).sourceBackend, undefined);
});
test('composite paginates beyond per-reader 500 cap without duplicates and preserves partial signal', async () => {
  const all = Array.from({ length: 530 }, (_, i) => ({ jobId: `job-${randomUUID()}`, createdAt: new Date(1000000 - i).toISOString() }));
  const local = { list: async ({ limit, offset = 0 }) => ({ jobs: all.slice(offset, offset + limit), hasMore: offset + limit < all.length }) };
  const reader = createCompositeReader({ local, desktop: { list: async () => ({ jobs: [], hasMore: false, partial: true, unavailableCount: 2 }) } });
  const page = await reader.list({ limit: 20, offset: 510 }); assert.deepEqual(page.jobs, all.slice(510)); assert.equal(page.hasMore, false); assert.equal(page.partial, true); assert.equal(page.unavailableCount, 2);
});
