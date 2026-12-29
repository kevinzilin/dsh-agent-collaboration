import test from 'node:test';
import assert from 'node:assert/strict';
import { submitCodex, configureCodex } from './codex-async.mjs';
const cwd = process.cwd();
test('Codex returns job receipt without waiting or attaching request cancellation to execution', async () => {
  let seen, observation;
  const job = { jobId: 'job-1', state: 'accepted' };
  const result = await submitCodex({ cwd, prompt: 'review', model: 'm', reasoning_effort: 'xhigh', sender_model: 'caller', sender_reasoning_effort: 'low', requestId: 'r1', timeout: 180 }, { service: async () => ({ send: async (args, context) => { seen = args; observation = context; return job; } }) });
  assert.deepEqual(observation, { declared: { model: 'caller', reasoningEffort: 'low' } });
  assert.equal(seen.sender_model, undefined);
  assert.equal(result.asynchronous, true); assert.equal(result.answer, ''); assert.equal(result.jobId, 'job-1');
  assert.match(result.note, /one-shot background command instead of polling/);
  assert.match(result.note, /wait-jobs\.mjs.*completion notification.*collab_result/);
  assert.match(result.note, /timeout does not cancel the job; never resubmit automatically/);
  assert.doesNotMatch(result.note, /Poll collab_status/i);
  assert.deepEqual(seen.executionConfig, { model: 'm', reasoningEffort: 'xhigh' });
  assert.equal(seen.timeout, 180); assert.equal(seen.signal, undefined); assert.equal(seen.executionTimeout, undefined);
});
test('explicit configure holds atomic channel reservation across the session lock and control', async () => {
  const calls = []; const idles = [];
  const result = await configureCodex({ cwd, session: 'existing', reasoning_effort: 'high' }, { service: async () => ({ withIdleChannel: async (id,fn) => { idles.push(id); calls.push('reserve'); try{return await fn();}finally{calls.push('release');} } }), withSessionLock: async (args, fn) => { calls.push('lock'); return fn(); }, run: async args => { calls.push('configure'); return args; } });
  assert.deepEqual(calls, ['reserve', 'lock', 'configure', 'release']); assert.equal(result.session, 'agy-existing'); assert.equal(result.action, 'configure');
  assert.deepEqual(idles[0], { backend: 'codex', cwd, session: 'agy-existing' });
  await assert.rejects(configureCodex({ cwd, model: 'm' }, { service: async () => ({ withIdleChannel: async () => { throw Object.assign(Error('busy'), { code: 'CHANNEL_BUSY' }); } }), run: () => assert.fail(), withSessionLock: () => assert.fail() }), { code: 'CHANNEL_BUSY' });
});
test('unknown configuration keeps its code but never exposes native error details', async () => {
  await assert.rejects(configureCodex({ cwd, model: 'm' }, { service: async () => ({ withIdleChannel: async (_id,fn) => fn() }), withSessionLock: async (_a, fn) => fn(), run: async () => { throw Object.assign(new Error('PRIVATE_NATIVE_SECRET'), { code: 'CONFIGURATION_OUTCOME_UNKNOWN', details: { raw: 'PRIVATE_NATIVE_SECRET' } }); } }), e => e.code === 'CONFIGURATION_OUTCOME_UNKNOWN' && !e.message.includes('PRIVATE_NATIVE_SECRET') && e.details === undefined);
});
test('async admission does not silently change explicit approval policy or allow source injection', async () => {
  const deps = { service: () => assert.fail('Must not admit') };
  for (const permissions of ['approve-all', 'approve-writes']) {
    await assert.rejects(submitCodex({ cwd, prompt: 'x', permissions }, deps), { code: 'PROJECT_ACCESS_UNSUPPORTED' });
  }
  for (const extra of [{ permissions: 'unexpected' }, { sourceBackend: 'dsh' }, { session: '../x' }, { timeout: 0 }]) {
    await assert.rejects(submitCodex({ cwd, prompt: 'x', ...extra }, deps), { code: 'INVALID_INPUT' });
  }
});

test('async send and configure never coerce labels; synchronous response options are not accepted', async () => {
  const deps = {service: () => assert.fail('must reject before reaching a session')};
  for (const session of [null, ['audit'], 1, true]) {
    await assert.rejects(submitCodex({cwd,session,prompt:'x'}, deps), {code:'INVALID_INPUT'});
    await assert.rejects(configureCodex({cwd,session,model:'m'}, deps), {code:'INVALID_INPUT'});
  }
  for (const extra of [{include_summary:true},{include_trace:true},{trace_limit:1},{requestId:['r1']}]) {
    await assert.rejects(submitCodex({cwd,prompt:'x',...extra}, deps), {code:'INVALID_INPUT'});
  }
});
