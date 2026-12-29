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

test('project picker is a separate app-only catalog query without job or page arguments', async () => {
  const calls = [];
  const call = createCollaborationTools({ service: { list: async args => { calls.push(args); return { projects: [] }; } } });
  assert.deepEqual(await call('collab_app_snapshot', { projectsOnly: true }), { projects: [] });
  for (const args of [{ projectsOnly: 'true' }, { projectsOnly: true, limit: 1 }, { projectsOnly: true, jobId: 'x' }, { projectsOnly: true, cwd: resolve('.') }]) {
    await assert.rejects(call('collab_app_snapshot', args), { code: 'INVALID_INPUT' });
  }
  await assert.rejects(call('collab_open_monitor', { projectsOnly: true }), { code: 'INVALID_INPUT' });
  assert.deepEqual(calls, [{ projectsOnly: true }]);
});

test('executor delegates through shared runner lock and forwards signal and event sink', async () => {
  const signal = new AbortController().signal;
  const onEvent = () => {};
  const onEvents = () => {};
  const onSelection = () => {};
  const calls = [];
  const execute = createRunnerExecutor({ withSessionLock: async (a, f) => { calls.push(['lock', a]); return f(); }, run: async a => { calls.push(['run', a]); return { text: 'done' }; } });
  assert.deepEqual(await execute({ backend: 'codex', cwd: resolve('.'), session: 'agy-default', prompt: 'hello' }, { signal, onEvent, onEvents, onSelection }), { text: 'done' });
  assert.equal(calls[1][1].signal, signal);
  assert.equal(calls[1][1].onEvent, onEvent);
  assert.equal(calls[1][1].onEvents, onEvents, 'send forwards durable batch sink');
  assert.equal(calls[1][1].onSelection, onSelection);
  assert.deepEqual(calls.map(([kind, input]) => kind === 'run' ? input.action : kind), ['lock', 'send']);
  assert.equal(Object.hasOwn(calls[1][1], 'autoEnsure'), false);
  const c = new AbortController(); c.abort();
  await assert.rejects(execute({}, { signal: c.signal, onEvent }));
  assert.equal(calls.length, 2);
  calls.length = 0;
  await execute({ backend: 'codex', cwd: resolve('.'), session: 'agy-default', prompt: 'next', executionConfig: { model: 'native-m', reasoningEffort: 'high' } }, { signal, onEvent });
  assert.deepEqual(calls.map(([kind, input]) => kind === 'run' ? input.action : kind), ['lock', 'send']);
  assert.deepEqual(calls[1][1].executionConfig,{model:'native-m',reasoningEffort:'high'});
  assert.equal(Object.hasOwn(calls[1][1], 'autoEnsure'), false);
});

test('develop rechecks the grant inside the lock and cancellation after authorization stops the send', async () => {
  for (const executionConfig of [undefined, { model:'native-m' }]) {
    for (const outcome of ['revoked','cancelled','allowed']) {
      const calls = [], controller = new AbortController();
      const execute = createRunnerExecutor({
        withSessionLock: async (a, fn) => { calls.push('lock'); return fn(); },
        projectAccess: async () => {
          calls.push('grant');
          if (outcome === 'cancelled') controller.abort();
          return { develop:outcome !== 'revoked' };
        },
        run: async a => calls.push(a.action),
      });
      const sent = execute({ cwd:process.cwd(), session:'agy-f', backend:'codex', permissions:'approve-writes', executionConfig }, { signal:controller.signal });
      if (outcome === 'allowed') await sent;
      else await assert.rejects(sent, outcome === 'cancelled' ? { name:'AbortError' } : { code:'PROJECT_ACCESS_DENIED' });
      assert.deepEqual(calls, outcome === 'allowed' ? ['lock','grant','send'] : ['lock','grant']);
    }
  }
});
