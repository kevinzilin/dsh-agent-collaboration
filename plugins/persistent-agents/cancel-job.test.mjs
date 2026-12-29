import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCollaborationService } from '../../integrations/collab-core/index.mjs';
import { handleRequest, run } from './runner.mjs';

const noCli = () => assert.fail('Cancellation must not touch ACPX');

async function fixture(t, context = { sourceBackend: 'dsh', transport: 'acp' }) {
  const root = await mkdtemp(join(tmpdir(), 'collab-codex-cancel-'));
  const action = { action: 'cancel', backend: 'codex', cwd: join(root, 'project'), session: 'agy-sample' };
  const turns = new Map();
  const owner = createCollaborationService({
    root, trustedContext: context,
    execute: ({ requestId }, { signal }) => new Promise(resolve => {
      turns.set(requestId, { signal, finish: resolve });
    }),
  });
  t.after(async () => {
    for (const turn of turns.values()) turn.finish({ text: 'done' });
    for (const { jobId } of (await owner.list()).jobs) await owner.wait(jobId, 3000);
    await owner.close();
    await rm(root, { recursive: true, force: true });
  });
  const start = async (requestId, patch = {}) => {
    const { backend, cwd, session } = action;
    const job = await owner.send({ backend, cwd, session, prompt: 'offline', requestId, ...patch });
    for (let i = 0; i < 300 && !turns.has(requestId); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(turns.has(requestId));
    return job;
  };
  return { root, action, owner, turns, start };
}

test('DSH wire cancels only its own exact Codex job through a separate service, without a session lock', async t => {
  const { root, action, owner, turns, start } = await fixture(t);
  const job = await start('target');
  const { signal, finish } = turns.get('target');
  signal.addEventListener('abort', () => finish({ status: 'cancelled', cancellationConfirmed: true }), { once: true });
  await start('child', { cwd: join(action.cwd, 'child') });
  await start('another', { session: 'agy-sample2' });
  await start('backend', { backend: 'antigravity' });
  await assert.rejects(run(action, noCli, { root, sourceBackend: 'antigravity' }), { code: 'NO_ACTIVE_JOB' });
  const frames = [];
  const ok = await handleRequest(JSON.stringify(action), {
    run: a => run(a, noCli, { root }), write: frame => frames.push(frame),
  });
  assert.equal(ok, true);
  assert.deepEqual(frames, [{ ok: true, cancellationRequested: true, jobId: job.jobId, version: 3, jobState: 'cancelling' }]);
  assert.equal((await owner.wait(job.jobId, 3000)).job.state, 'cancelled');
  for (const [id, turn] of turns) assert.equal(turn.signal.aborted, id === 'target');
  await assert.rejects(run(action, noCli, { root }), { code: 'NO_ACTIVE_JOB' });
});

test('Antigravity caller must be bound by the adapter, not the session prefix or wire fields', async t => {
  const { root, action, owner, start, turns } = await fixture(t, { sourceBackend: 'antigravity', transport: 'acp' });
  const job = await start('owned');
  await assert.rejects(run({ ...action, sourceBackend: 'antigravity' }, noCli, { root }), { code: 'NO_ACTIVE_JOB' });
  const result = await run(action, noCli, { root, sourceBackend: 'antigravity' });
  assert.equal(result.jobId, job.jobId);
  assert.deepEqual(await run(action, noCli, { root, sourceBackend: 'antigravity' }), result);
  turns.get('owned').finish({ status: 'cancelled' });
  assert.equal((await owner.wait(job.jobId, 3000)).job.state, 'unknown');
  await assert.rejects(run(action, noCli, { root, sourceBackend: 'antigravity' }), { code: 'NO_ACTIVE_JOB' });
});

test('Codex cancellation excludes other transports and records without a trusted source', async t => {
  for (const context of [{ sourceBackend: 'dsh', transport: 'desktop-bridge' }, { transport: 'acp' }]) {
    const { root, action, owner, start } = await fixture(t, context);
    const job = await start('outside');
    await assert.rejects(run(action, noCli, { root }), { code: 'NO_ACTIVE_JOB' });
    assert.equal((await owner.status(job.jobId)).state, 'running');
  }
});

test('completion between lookup and cancel cannot redirect the CAS to the next turn', async t => {
  const { root, action, owner, start, turns } = await fixture(t);
  const first = await start('first');
  let next;
  const createService = options => {
    const service = createCollaborationService(options);
    return { ...service, async cancel(jobId, version) {
      assert.equal(jobId, first.jobId);
      turns.get('first').finish({ text: 'completed' });
      assert.equal((await owner.wait(jobId, 3000)).job.state, 'completed');
      next = await start('second');
      return service.cancel(jobId, version);
    } };
  };
  await assert.rejects(run(action, noCli, { root, createService }),
    e => e.code === 'NO_ACTIVE_JOB' && e.details.jobId === first.jobId && e.details.jobState === 'completed');
  assert.equal((await owner.status(next.jobId)).state, 'running');
});

test('DSH targets the Antigravity job even on an owned first turn without a queue', async t => {
  const {root,action,owner,start,turns}=await fixture(t);
  const job=await start('first',{backend:'antigravity'});
  const {signal,finish}=turns.get('first');
  signal.addEventListener('abort',()=>finish({status:'cancelled',cancellationConfirmed:true}),{once:true});
  await start('codex');
  const result=await run({...action,backend:'antigravity'},noCli,{root});
  assert.equal(result.jobId,job.jobId);
  assert.equal((await owner.wait(job.jobId,3000)).job.state,'cancelled');
  assert.equal(turns.get('codex').signal.aborted,false);
});
