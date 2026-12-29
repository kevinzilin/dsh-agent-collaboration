import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createCollaborationService, createCollaborationReader } from './index.mjs';
import { createStore } from './store.mjs';
import { publicObservationDetails, publicWorkspaceHealth, summarizeSnapshot } from './observation-details.mjs';
import { projectResult, publicError, taskFailureCode } from './projection.mjs';

const checkedAt = '2026-12-21T03:45:52.000Z';
const privateData = { message: 'PRIVATE_ERROR', path: 'C:\\PRIVATE_PATH', details: { identity: 'PRIVATE_KEY' } };
const refusals = [
  ['permission-blocked', 'WINDOWS_WORKSPACE_GRANT_DENIED'],
  ['runtime-error', 'WORKSPACE_PROBE_FAILED'],
  ['runtime-error', 'EXTERNAL_LAUNCH_UNAVAILABLE'],
];
async function fixture(t, execute, metadataOnly = false) {
  const root = await mkdtemp(join(tmpdir(), 'collab-health-'));
  const trustedContext = metadataOnly ? { sourceBackend: 'dsh', transport: 'acp', metadataOnly } : undefined;
  const service = createCollaborationService({ root, execute, trustedContext });
  t.after(async () => {
    await service.close();
    assert.ok(dirname(root) === tmpdir() && root.startsWith(join(tmpdir(), 'collab-health-')));
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const identity = { backend: 'codex', cwd: root, session: 'fixture' };
  const input = { ...identity, prompt: metadataOnly ? 'PRIVATE_PROMPT' : 'test', permissions: metadataOnly ? 'approve-all' : 'deny-all' };
  const reader = createCollaborationReader({ root });
  const run = async (requestId, patch = {}) => {
    const { jobId } = await service.send({ ...input, requestId, ...patch });
    assert.equal((await service.wait(jobId, 5000)).timedOut, false);
    const row = await service.result(jobId);
    assert.deepEqual(await reader.result(jobId), row);
    assert.doesNotMatch(await readFile(join(root, 'jobs', `${jobId}.jsonl`), 'utf8'), /PRIVATE_/);
    return row;
  };
  return { service, reader, run, root, identity };
}

test('health only projects bounded own data fields, at both public boundaries', () => {
  for (const status of ['healthy', 'permission-blocked', 'runtime-error', 'unknown', 'not-applicable', 'unchecked', 'stale']) {
    const safe = { status, checkedAt, cached: false, promptSubmitted: true };
    const raw = { ...safe, ...privateData, code: 'PRIVATE_CODE', toJSON() { throw new Error('raw serialization'); } };
    assert.deepEqual(publicWorkspaceHealth(raw), safe);
    assert.deepEqual(projectResult({ workspaceHealth: raw }).workspaceHealth, safe);
    assert.deepEqual(publicObservationDetails({ schemaVersion: 1, workspaceHealth: raw }).workspaceHealth, safe);
  }
  for (const value of [null, [], 'healthy', Object.create({ status: 'healthy' }), { status: ['healthy'] }, { status: 'constructor' }, { get status() { throw new Error(); } }]) {
    assert.equal(publicWorkspaceHealth(value), undefined);
    assert.equal(Object.hasOwn(projectResult({ workspaceHealth: value }), 'workspaceHealth'), false);
  }
  for (const invalid of ['2026-02-29T00:00:00Z', checkedAt + ' PRIVATE_', '2026-12-21', '0', 42, [checkedAt]]) {
    assert.deepEqual(publicWorkspaceHealth({ status: 'stale', checkedAt: invalid, cached: 'true', code: ['WORKSPACE_PROBE_FAILED'], promptSubmitted: 0 }), { status: 'stale' });
  }
  for (const code of [...refusals.map(row => row[1]), 'WORKSPACE_PROBE_UNKNOWN', 'EXTERNAL_PROBE_UNAVAILABLE']) {
    const safe = publicError({ code, ...privateData });
    assert.equal(safe.code, code);
    assert.doesNotMatch(JSON.stringify(safe), /PRIVATE_|Turn ended/);
    assert.equal(publicObservationDetails({ schemaVersion: 1, failureCode: code }).failureCode, code);
    assert.equal(taskFailureCode({ stopReason: 'end_turn', text: 'public report', taskFailure: code }), undefined);
    if (code !== 'WINDOWS_WORKSPACE_GRANT_DENIED') assert.equal(taskFailureCode({ stopReason: 'end_turn', text: '', taskFailure: code }), undefined);
  }
});

test('definite preflight failures persist once without reporting a lost event or an empty turn', async t => {
  let calls = 0;
  const f = await fixture(t, async ({ requestId }) => {
    calls++;
    const [status, code] = refusals[requestId];
    return { status: 'failed', ok: false, error: { code, ...privateData }, text: 'PRIVATE_LAUNCHER', warnings: ['PRIVATE_LOG'],
      stopReason: 'end_turn', taskFailure: 'EMPTY_RESPONSE', workspaceHealth: { status, code, checkedAt, cached: false, promptSubmitted: false, ...privateData } };
  });
  for (const [i, [status, code]] of refusals.entries()) {
    const requestId = String(i), patch = { backend: i < 2 ? 'dsh' : 'codex' };
    const row = await f.run(requestId, patch);
    const { jobId, result } = row;
    assert.equal(row.state, 'failed');
    assert.equal(result.answer, '');
    assert.equal(result.error.code, code);
    assert.deepEqual(result.workspaceHealth, { status, code, checkedAt, cached: false, promptSubmitted: false });
    const page = await f.reader.events({ jobId });
    assert.equal(page.gap, false);
    assert.equal(page.events.some(e => e.kind === 'observation.gap' || e.actor.role === 'assistant'), false);
    const job = await f.reader.status(jobId);
    assert.equal(job.observationGap, undefined);
    assert.deepEqual(job.observationDetails, page.observationDetails);
    assert.deepEqual((await f.reader.list()).jobs.find(j => j.jobId === jobId).observationDetails, page.observationDetails);
    assert.equal(page.observationDetails.failureCode, code);
    assert.deepEqual(page.observationDetails.workspaceHealth, result.workspaceHealth);
    assert.deepEqual(await f.run(requestId, patch), row);
    assert.equal((await f.reader.assertChannelIdle({ ...f.identity, ...patch })).idle, true);
  }
  assert.equal(calls, refusals.length);
});

test('unknown execution outranks rejection; safe health is independent of real delivery gaps', async t => {
  const health = { status: 'unknown', code: 'WORKSPACE_PROBE_UNKNOWN', promptSubmitted: false };
  const f = await fixture(t, async ({ requestId }) => {
    const error = { code: health.code, details: { workspaceHealth: { ...privateData, ...health }, traceWarning: 'PRIVATE_LOG' } };
    if (requestId === 'throw') throw error;
    if (requestId === 'nested') throw { code: 'WORKSPACE_PROBE_FAILED', error };
    if (requestId === 'queue') return { ok: false, status: 'failed', error: { code: 'WORKSPACE_PROBE_FAILED', detailCode: 'QUEUE_ACK_MISSING' }, workspaceHealth: health,
      eventGap: { code: 'SINK_TIMEOUT', deliveryUncertain: true, droppedEvents: 2 } };
    return { status: 'failed', ok: false, error };
  });
  for (const session of ['throw', 'nested', 'return', 'queue']) {
    const row = await f.run(session, { session });
    assert.equal(row.state, 'unknown');
    assert.equal(row.result.error.code, session === 'queue' ? 'SESSION_OUTCOME_UNKNOWN' : health.code);
    assert.deepEqual(row.result.workspaceHealth, health);
    const details = (await f.reader.status(row.jobId)).observationDetails;
    assert.equal(details.failureCode, row.result.error.code);
    assert.equal(details.sourceGap, session === 'queue');
    await assert.rejects(f.run('other', { session }), { code: 'CHANNEL_BUSY' });
    await assert.rejects(f.reader.assertChannelIdle({ ...f.identity, session }), { code: 'CHANNEL_BUSY' });
  }
  await assert.rejects(f.service.withIdleChannel(f.identity, () => { throw { code: health.code }; }), { code: health.code });
  await assert.rejects(f.reader.assertChannelIdle(f.identity), { code: 'CHANNEL_BUSY' });
});

test('unavailable health never overrides a real answer, a different error or a legacy record', async t => {
  const health = { status: 'unknown', code: 'EXTERNAL_PROBE_UNAVAILABLE', promptSubmitted: true };
  const f = await fixture(t, async ({ requestId }) => {
    if (requestId === 'old') return { text: 'historical' };
    if (requestId === 'error') throw { code: 'CONFIGURATION_MISMATCH', details: { workspaceHealth: { ...health, ...privateData } } };
    return { text: 'public', stopReason: 'end_turn', taskFailure: 'WINDOWS_WORKSPACE_GRANT_DENIED', workspaceHealth: health };
  });
  const old = await f.run('old');
  assert.equal(Object.hasOwn(old.result, 'workspaceHealth'), false);
  assert.equal(Object.hasOwn((await f.reader.status(old.jobId)).observationDetails, 'workspaceHealth'), false);
  const answer = await f.run('report');
  assert.equal(answer.state, 'completed');
  assert.equal(answer.result.answer, 'public');
  assert.deepEqual(answer.result.workspaceHealth, health);
  const error = await f.run('error');
  assert.equal(error.state, 'failed');
  assert.equal(error.result.error.code, 'CONFIGURATION_MISMATCH');
  assert.deepEqual(error.result.workspaceHealth, health);
  const store = createStore(f.root);
  for (const workspaceHealth of [null, { ...health, checkedAt: 'PRIVATE_DATE' }, { ...health, cached: 0 }, { ...health, path: 'PRIVATE_PATH' }, { status: 'PRIVATE_STATUS' }]) {
    await assert.rejects(store.append(old.jobId, { result: { ...old.result, workspaceHealth } }), { code: 'STORE_CORRUPT' });
  }
  assert.deepEqual(await f.reader.result(old.jobId), old);
});

test('external backend healthy claims are downgraded without corrupting old journals', async t => {
  for (const backend of ['codex', 'antigravity']) {
    const f = await fixture(t, async () => ({ text: 'public', workspaceHealth: { status: 'healthy', checkedAt, cached: false, promptSubmitted: true } }));
    const row = await f.run(backend, { backend });
    assert.equal(row.state, 'completed');
    assert.deepEqual(row.result.workspaceHealth, { status: 'unchecked', code: 'EXTERNAL_PROBE_UNAVAILABLE', promptSubmitted: true });
    const status = await f.reader.status(row.jobId);
    assert.deepEqual(status.observationDetails.workspaceHealth, row.result.workspaceHealth);
    assert.equal((await f.reader.list()).jobs[0].observationDetails.workspaceHealth.status, 'unchecked');
  }
});

test('thrown failure warnings are not persisted, while structured event gaps remain', async t => {
  const f = await fixture(t, async () => {
    throw { code: 'WORKSPACE_PROBE_FAILED', details: {
      workspaceHealth: { status: 'runtime-error', code: 'WORKSPACE_PROBE_FAILED', promptSubmitted: false },
      traceWarning: 'D:\\PRIVATE\\absolute\\io\\path', eventWarning: 'PRIVATE_EVENT_PATH',
      eventGap: { code: 'SINK_ERROR', droppedEvents: 3, deliveryUncertain: true, raw: 'PRIVATE' },
    } };
  });
  const row = await f.run('thrown-warning');
  assert.equal(row.result.error.code, 'WORKSPACE_PROBE_FAILED');
  assert.deepEqual(row.result.workspaceHealth, { status: 'runtime-error', code: 'WORKSPACE_PROBE_FAILED', promptSubmitted: false });
  assert.deepEqual(row.result.eventGap, { code: 'SINK_ERROR', droppedEvents: 3, deliveryUncertain: true });
  assert.doesNotMatch(JSON.stringify(row), /PRIVATE|absolute|io\\path/);
});

test('metadata-only results and summaries never expose health diagnostics', async t => {
  const workspaceHealth = { status: 'runtime-error', code: 'EXTERNAL_LAUNCH_UNAVAILABLE', checkedAt, promptSubmitted: false };
  const f = await fixture(t, async () => { throw { code: workspaceHealth.code, details: { workspaceHealth: { ...workspaceHealth, ...privateData } } }; }, true);
  const row = await f.run('failure');
  assert.equal(row.result.error.code, workspaceHealth.code);
  assert.equal(row.result.workspaceHealth, undefined);
  const job = await f.reader.status(row.jobId);
  assert.equal(job.observationDetails.workspaceHealth, undefined);
  assert.equal(summarizeSnapshot({ job, result: { workspaceHealth } }).workspaceHealth, undefined);
  await assert.rejects(createStore(f.root).append(row.jobId, { result: { ...row.result, workspaceHealth } }), { code: 'STORE_CORRUPT' });
});
