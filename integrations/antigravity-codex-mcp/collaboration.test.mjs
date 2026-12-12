import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { collaborationTools, createCollaborationTools, createRunnerExecutor } from './collaboration.mjs';

test('async tools pin Codex and agy scope; omit approvals that cannot be granted by a model', async () => {
  let received;
  const call = createCollaborationTools({ service: { send: async input => (received = input, { jobId: 'test' }) } });
  await call('collab_send', { requestId: 'r1', cwd: resolve('fixture'), prompt: 'hello' });
  assert.equal(received.session, 'agy-default');
  assert.equal(received.backend, 'codex');
  assert.equal(received.permissions, 'approve-reads');
  await assert.rejects(call('collab_send', { requestId: 'r2', cwd: resolve('fixture'), prompt: 'hello', permissions: 'approve-all' }), { code: 'INVALID_INPUT' });
  await assert.rejects(call('collab_send', { requestId: 'r2', cwd: resolve('fixture'), prompt: 'hello', backend: 'dsh' }), { code: 'INVALID_INPUT' });
  await assert.rejects(call('collab_send', { requestId: 'r2', cwd: 'relative', prompt: 'hello' }), { code: 'INVALID_INPUT' });
});

test('collab_send selects the model per new session and never silently drops a choice',async()=>{
  const inputs=[];
  const call=createCollaborationTools({service:{send:async input=>inputs.push(input)}});
  const base={cwd:resolve('fixture'),prompt:'test'};
  await call('collab_send',{...base,session:'first',requestId:'a',model:'gpt-6.2-sol',reasoning_effort:'high'});
  await call('collab_send',{...base,session:'second',requestId:'b',model:'gpt-6.3-astra'});
  await call('collab_send',{...base,session:'first',requestId:'c'});
  assert.deepEqual(inputs.map(x=>[x.session,x.executionConfig]),[
    ['agy-first',{model:'gpt-6.2-sol',reasoningEffort:'high'}],['agy-second',{model:'gpt-6.3-astra'}],['agy-first',undefined]]);
  await assert.rejects(call('collab_send',{...base,requestId:'d',model:' bad '}),{code:'INVALID_INPUT'});
  assert.equal(inputs.length,3);
});

test('poll and wait are passive, cursor and version pass through exactly', async () => {
  const calls = [];
  const service = Object.fromEntries(['status', 'events', 'result', 'list', 'wait', 'cancel'].map(k => [k, async (...args) => (calls.push([k, ...args]), {})]));
  const call = createCollaborationTools({ service });
  await call('collab_app_events', { jobId: 'j1', afterSeq: 5, limit: 20 });
  await call('collab_wait', { jobId: 'j1', timeoutMs: 0 });
  await call('collab_cancel', { jobId: 'j1', expectedVersion: 3 });
  assert.deepEqual(calls, [['events', { jobId: 'j1', afterSeq: 5, limit: 20 }], ['wait', 'j1', 0], ['cancel', 'j1', 3]]);
  await assert.rejects(call('collab_events', { jobId: 'j1', afterSeq: -1 }), { code: 'INVALID_INPUT' });
  await assert.rejects(call('collab_status', { jobId: 'j1', signal: {} }), { code: 'INVALID_INPUT' });
  assert.deepEqual(collaborationTools.find(t => t.name === 'collab_app_events')._meta.ui.visibility, ['app']);
});

test('executor delegates through shared runner lock and forwards signal and event sink', async () => {
  const signal = new AbortController().signal;
  const onEvent = () => {};
  const onEvents = () => {};
  const calls = [];
  const execute = createRunnerExecutor({ withSessionLock: async (a, f) => { calls.push(['lock', a]); return f(); }, run: async a => { calls.push(['run', a]); return { text: 'done' }; } });
  assert.deepEqual(await execute({ backend: 'codex', cwd: resolve('.'), session: 'agy-default', prompt: 'hello' }, { signal, onEvent, onEvents }), { text: 'done' });
  assert.equal(calls[1][1].signal, signal);
  assert.equal(calls[1][1].onEvent, onEvent);
  assert.equal(calls[2][1].onEvents, onEvents, 'send forwards durable batch sink');
  assert.equal(calls[1][1].action, 'ensure');
  assert.equal(calls[2][1].action, 'send');
  assert.equal(calls[2][1].autoEnsure, false);
  const c = new AbortController(); c.abort();
  await assert.rejects(execute({}, { signal: c.signal, onEvent }));
  assert.equal(calls.length, 3);
  calls.length = 0;
  await execute({ backend: 'codex', cwd: resolve('.'), session: 'agy-default', prompt: 'next', executionConfig: { model: 'native-m', reasoningEffort: 'high' } }, { signal, onEvent });
  assert.deepEqual(calls.map(([kind, input]) => kind === 'run' ? input.action : kind), ['lock', 'send']);
  assert.deepEqual(calls[1][1].executionConfig,{model:'native-m',reasoningEffort:'high'});
});
