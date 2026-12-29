import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { publicError, publicConfigurationFailureDetails, validConfigurationFailureDetails } from './projection.mjs';
import { createStore } from './store.mjs';
import { createCollaborationService, createCollaborationReader } from './index.mjs';

const sentinel = 'PRIVATE_SENTINEL_C:\\credentials\\token';
const safe = { causeCode: 'SESSION_RESUME_REQUIRED', phase: 'resume', acknowledged: [] };

test('external launch and approval failures keep only their code; disconnect does not unlock the channel', async t => {
  const root = await mkdtemp(join(tmpdir(), 'collab-launch-codes-'));
  const service = createCollaborationService({root, execute: async ({session}) => {
    throw Object.assign(new Error(sentinel), {code:session, details:{stderr:sentinel}});
  }});
  t.after(async () => { await service.close(); await rm(root,{recursive:true,force:true}); });
  for (const code of ['PROJECT_ACCESS_UNSUPPORTED','AGENT_SPAWN_ENOENT','AGENT_STARTUP_FAILED','AGENT_DISCONNECTED','AUTH_REQUIRED','SESSION_RESUME_REQUIRED','RUNTIME_MODULE_MISMATCH','RUNTIME_MODULE_LOAD_FAILED']) {
    const request = {backend:'codex',cwd:root,session:code,requestId:code,prompt:'fixture'};
    const job = await service.send(request);
    const disconnected = code === 'AGENT_DISCONNECTED';
    assert.equal((await service.wait(job.jobId,3000)).job.state,disconnected ? 'unknown' : 'failed');
    assert.equal((await service.result(job.jobId)).result.error.code,code);
    assert.equal((await service.status(job.jobId)).observationDetails.failureCode, code);
    assert.doesNotMatch(await readFile(join(root,'jobs',job.jobId+'.jsonl'),'utf8'),/PRIVATE_SENTINEL/);
    if (disconnected) await assert.rejects(service.send({...request,requestId:'another'}),{code:'CHANNEL_BUSY'});
  }
});

test('publicError adds only safe configuration details, leaving error semantics unchanged', () => {
  const error = { code: 'CONFIGURATION_OUTCOME_UNKNOWN', message: sentinel, cause: { nested: sentinel }, stack: sentinel,
    details: { ...safe, token: sentinel, raw: { nested: sentinel }, cause: { code: sentinel } } };
  assert.deepEqual(publicError(error).details, safe);
  assert.equal(publicError(error).code, 'CONFIGURATION_OUTCOME_UNKNOWN');
  assert.doesNotMatch(JSON.stringify(publicError(error)), /PRIVATE_SENTINEL|credentials/);
  assert.equal(publicError({ ...error, code: 'TURN_FAILED' }).details, undefined);
  // A definitive refusal can be corrected explicitly; do not hide it behind EXECUTION_FAILED.
  assert.equal(publicError({ ...error, code: 'CONFIGURATION_FAILED' }).code, 'CONFIGURATION_FAILED');
  assert.deepEqual(publicError({ ...error, code: 'CONFIGURATION_FAILED' }).details, safe);
  assert.equal(publicError({ code: 'CONFIGURATION_OUTCOME_UNKNOWN' }).details, undefined);
});

test('projection strips nested sentinels and malformed values while storage validation is strict', () => {
  const projected = publicConfigurationFailureDetails({ causeCode: { nested: sentinel }, phase: 'persist', acknowledged: ['model', { nested: sentinel }, sentinel, 'model'], raw: sentinel });
  assert.deepEqual(projected, { causeCode: 'UNKNOWN', phase: 'persist', acknowledged: ['model'] });
  assert.equal(validConfigurationFailureDetails(projected), true);
  for (const value of [null, [], {}, { ...safe, raw: sentinel }, { ...safe, causeCode: sentinel }, { ...safe, phase: sentinel }, { ...safe, acknowledged: [sentinel] }, { ...safe, acknowledged: ['model', 'model'] }, { ...safe, acknowledged: { token: sentinel } }, { ...safe, causeCode: '-32602' }]) {
    assert.equal(validConfigurationFailureDetails(value), false);
  }
  assert.equal(publicConfigurationFailureDetails({ ...safe, phase: { nested: sentinel } }), undefined);
});

for (const [causeCode, phase] of [['SESSION_RESUME_REQUIRED', 'resume'], ['ACP_MODEL_UNSUPPORTED', 'configure_model'], [-32602, 'configure_effort'], ['EIO', 'persist'], ['UNKNOWN', 'verify']]) {
  test(`journal safely retains ${phase} diagnostics and unknown-channel controls`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'collab-config-details-'));
    const details = { causeCode, phase, acknowledged: ['model'] };
    let calls = 0;
    const service = createCollaborationService({ root, execute: async () => { calls++; throw Object.assign(new Error(sentinel), { code: 'CONFIGURATION_OUTCOME_UNKNOWN', details: { ...details, cause: { secret: sentinel }, path: sentinel } }); } });
    t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
    const identity = { backend: 'codex', cwd: root, session: 'fixture' };
    const job = await service.send({ ...identity, requestId: 'once', prompt: 'public fixture' });
    const terminal = (await service.wait(job.jobId, 3000)).job;
    assert.equal(terminal.state, 'unknown');
    for (const api of [service, createCollaborationReader({ root })]) {
      for (const view of [terminal, await api.status(job.jobId), (await api.list()).jobs[0], await api.events({ jobId: job.jobId, limit: 1 })]) {
        assert.equal(view.observationDetails.failureCode, 'CONFIGURATION_OUTCOME_UNKNOWN');
        assert.equal(view.observationDetails.failurePhase, phase);
        assert.equal(view.observationDetails.failureCauseCode, causeCode);
        assert.doesNotMatch(JSON.stringify(view.observationDetails), /PRIVATE_SENTINEL|acknowledged/);
      }
    }
    assert.deepEqual((await service.result(job.jobId)).result.error.details, details);
    const store = createStore(root, { readOnly: true });
    assert.deepEqual((await store.read(job.jobId)).result.error.details, details);
    assert.doesNotMatch(await readFile(join(root, 'jobs', `${job.jobId}.jsonl`), 'utf8'), /PRIVATE_SENTINEL|credentials/);
    await assert.rejects(service.send({ ...identity, requestId: 'no-retry', prompt: 'not sent' }), { code: 'CHANNEL_BUSY' });
    await assert.rejects(createCollaborationReader({ root }).assertChannelIdle(identity), { code: 'CHANNEL_BUSY' });
    assert.equal(calls, 1);
  });
}

test('post-prompt causes survive replay without changing the original channel decision', async t => {
  const root = await mkdtemp(join(tmpdir(),'collab-replay-cause-'));
  const service = createCollaborationService({root,execute:async ({session})=>{
    const details={causeCode:session,stderr:sentinel,phase:'verify'};
    if(session.startsWith('WINDOWS_'))return {ok:false,status:'failed',error:{code:'TURN_CANCELLED_AFTER_DENIAL',details}};
    throw Object.assign(Error(sentinel),{code:'SESSION_OUTCOME_UNKNOWN',details});
  }});
  t.after(async()=>{await service.close();await rm(root,{recursive:true,force:true});});
  for(const cause of ['AUTH_REQUIRED','OUTPUT_LIMIT','WINDOWS_PROCESS_DENIED','WINDOWS_TEMP_DENIED','WINDOWS_PIPE_DENIED']){
    const req={backend:'codex',cwd:root,session:cause,requestId:'once',prompt:'test'};
    const {jobId}=await service.send(req);
    const {job}=await service.wait(jobId,5000);
    const reader=createCollaborationReader({root});
    assert.equal(job.state,cause.startsWith('WINDOWS_')?'failed':'unknown');
    for(const view of [job,await reader.status(jobId),await reader.events({jobId,limit:1})]){
      assert.equal(view.observationDetails.failureCauseCode,cause);
      assert.equal(view.observationDetails.failurePhase,undefined);
    }
    assert.deepEqual((await service.result(jobId)).result.error.details,{causeCode:cause});
    assert.doesNotMatch(await readFile(join(root,'jobs',jobId+'.jsonl'),'utf8'),/PRIVATE_SENTINEL/);
    if(job.state==='unknown')await assert.rejects(service.send({...req,requestId:'next'}),{code:'CHANNEL_BUSY'});
  }
});

test('old records without details remain readable; invalid complete details fail closed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'collab-config-schema-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createStore(root);
  const write = async details => {
    const jobId = `job-${randomUUID()}`;
    const job = { schemaVersion: 1, jobId, channelId: 'channel', requestId: 'request', backend: 'codex', cwd: root, session: 'fixture', state: 'failed', version: 1, createdAt: 'now', updatedAt: 'now', owner: {}, payloadHash: '0'.repeat(64) };
    const error = { code: 'CONFIGURATION_FAILED', message: 'public configuration error', ...(details === undefined ? {} : { details }) };
    await store.transaction(() => store.append(jobId, { job, result: { answer: '', limitations: [], error } }, true));
    return jobId;
  };
  const old = await write(undefined);
  assert.equal((await store.read(old)).result.error.details, undefined);
  const current = await write(safe);
  assert.deepEqual((await store.read(current)).result.error.details, safe);
  for (const details of [null, { ...safe, nested: { credentials: sentinel } }, { ...safe, causeCode: sentinel }, { ...safe, acknowledged: [{ secret: sentinel }] }]) {
    // New writes fail before publication. Independently simulate a damaged
    // existing journal so the reader's fail-closed check is still exercised.
    await assert.rejects(write(details), { code: 'STORE_CORRUPT' });
    const id = await write(undefined);
    const file = join(root, 'jobs', `${id}.jsonl`);
    const raw = JSON.parse(await readFile(file, 'utf8'));
    raw.result.error.details = details;
    await writeFile(file, JSON.stringify(raw) + '\n');
    await assert.rejects(store.read(id), { code: 'STORE_CORRUPT' });
  }
});
