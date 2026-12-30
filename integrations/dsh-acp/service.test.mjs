import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDshAcpService } from './index.mjs';

const options = (model = 'opaque-A', effort = 'low') => [{ id: 'model', type: 'select', currentValue: model, options: [{ group: 'p', options: ['opaque-A', 'opaque-B'].map(value => ({ value, name: value })) }] }, ...(model === 'opaque-B' ? [] : [{ id: 'reasoning_effort', type: 'select', currentValue: effort, options: ['low', 'high', 'off', ''].map(value => ({ value })) }])];
async function setup(t, flags = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-acp-unit-')); const cwd = join(root, 'workspace'); await mkdir(cwd);
  const config = { schemaVersion: 1, approved: true, profileScope: 'test-scope', policyRevision: 'r1', allowedWorkspaces: [cwd], allowedSelections: [{ model: 'opaque-A', reasoningEffort: 'low' }, { model: 'opaque-A', reasoningEffort: 'high' }, { model: 'opaque-B' }], defaultSelection: { model: 'opaque-A', reasoningEffort: 'low' }, permissionPolicy: 'reject-all', mcpServers: [], launch: { executable: process.execPath, args: [], env: { DSH_HOME: join(root, 'home'), DSH_AGENTS_HOME: join(root, 'agents') } } };
  const calls = [], listeners = new Map(); let state = options(), resolvePrompt;
  const factory = () => ({ async initialize() {}, configuration() { return flags.changedConfig ? options('not-allowed') : state; }, subscribe(id, cb) { listeners.set(id, cb); flags.onSubscribe?.(); return () => listeners.delete(id); }, cancel(id) { calls.push(['session/cancel', { sessionId: id }]); resolvePrompt?.({ stopReason: 'cancelled' }); }, async dispose() { if (flags.cleanupFail) throw new Error('not exited'); resolvePrompt?.({ stopReason: 'cancelled' }); }, async request(method, params, requestOptions) {
    calls.push([method, params, requestOptions]);
    if (method === 'session/new' || method === 'session/resume') { if (method === 'session/resume' && flags.failResume) throw new Error('resume missing'); return { sessionId: 'native-1', configOptions: state }; }
    if (method === 'session/set_config_option') { if (flags.failConfig || (flags.failEffort && params.configId === 'reasoning_effort')) throw new Error('private secret'); state = params.configId === 'model' ? options(params.value) : options(state[0].currentValue, params.value); return { configOptions: state }; }
    if (method === 'session/close') return {};
    if (method === 'session/prompt') {
      if (flags.disconnect) throw new Error('raw secret');
      if (flags.hold) return new Promise(resolve => { resolvePrompt = resolve; });
      const emit = listeners.get(params.sessionId);
      emit({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'PRIVATE_REASONING_SENTINEL' } });
      emit({ sessionUpdate: 'tool_call', toolCallId: 'think-1', kind: 'think', rawInput: 'SECRET_TOOL_SENTINEL' });
      emit({ sessionUpdate: 'tool_call_update', toolCallId: 'think-1', status: 'completed', content: 'PRIVATE_REASONING_SENTINEL' });
      emit({ sessionUpdate: 'tool_call', toolCallId: 'read-1', kind: 'read', status: 'in_progress', rawInput: { password: 'SECRET_TOOL_SENTINEL' } });
      emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Public answer' } });
      return { stopReason: 'end_turn' };
    }
    throw new Error('Unexpected method');
  } });
  const service = createDshAcpService({ root: join(root, 'ledger'), trustedConfig: config, clientFactory: factory }); t.after(() => service.dispose());
  const identity = { cwd, session: 'task' };
  const send = requestId => service.execute({ ...identity, backend: 'dsh', requestId, prompt: 'hello', permissions: 'deny-all' });
  return { root, cwd, config, factory, calls, service, identity, send, release: () => resolvePrompt?.({ stopReason: 'end_turn' }) };
}

test('missing policy refuses before launch', () => assert.throws(() => createDshAcpService(), { code: 'DSH_ACP_CONFIG_REQUIRED' }));
test('v1 permits exact per-turn model and effort without accepting permission overrides', async t => {
  const x = await setup(t);
  const task = { ...x.identity, backend: 'dsh', requestId: 'one', prompt: 'hello', executionConfig: { reasoningEffort: 'high' } };
  const first = await x.service.execute(task);
  assert.equal(first.status, 'completed');
  assert.deepEqual(first.reportedSelection, { model: 'opaque-A', reasoningEffort: 'high' });
  assert.deepEqual((await x.service.status(x.identity)).selection, { model: 'opaque-A', reasoningEffort: 'high' });
  const next = { ...task, requestId: 'two', executionConfig: { model: 'opaque-B' } };
  assert.equal((await x.service.execute(next)).status, 'completed');
  assert.deepEqual((await x.service.status(x.identity)).selection, { model: 'opaque-B' });
  await assert.rejects(x.service.execute({ ...next, executionConfig: { model: 'opaque-B', permissionMode: 'read-only' } }), { code: 'DSH_ACP_INVALID_INPUT' });
  assert.equal((await x.service.execute(task)).status, 'unknown');
  assert.equal(x.calls.filter(([m]) => m === 'session/prompt').length, 2);
});
test('three turns, idle effort/model changes, restart resumes exact identity not load', async t => {
  const x = await setup(t); await x.service.ensure(x.identity);
  assert.equal((await x.send('r1')).status, 'completed');
  await x.service.configure({ ...x.identity, reasoningEffort: 'high' }); await x.send('r2');
  await x.service.configure({ ...x.identity, model: 'opaque-B' }); await x.send('r3');
  assert.equal(x.calls.filter(([m]) => m === 'session/new').length, 1);
  await x.service.dispose();
  const s = createDshAcpService({ root: join(x.root, 'ledger'), trustedConfig: x.config, clientFactory: x.factory }); t.after(() => s.dispose());
  assert.equal((await s.ensure(x.identity)).nativeSessionId, 'native-1');
  assert.equal(x.calls.filter(([m]) => m === 'session/resume').length, 1);
  assert.equal(x.calls.some(([m]) => m === 'session/load'), false);
});
test('denies prompt deployment overrides and off without sending', async t => {
  const x = await setup(t);
  await assert.rejects(x.service.ensure({ ...x.identity, args: ['--evil'] }), { code: 'DSH_ACP_INVALID_INPUT' });
  await x.service.ensure(x.identity);
  await assert.rejects(x.service.configure({ ...x.identity, reasoningEffort: 'off' }), { code: 'DSH_ACP_MODEL_NOT_ALLOWED' });
  assert.equal(x.calls.some(([m]) => m === 'session/prompt'), false);
});
test('public collector drops thoughts raw tool input and think updates; awaits sink', async t => {
  const x = await setup(t), events = [];
  const result = await x.service.execute({ ...x.identity, backend: 'dsh', requestId: 'r1', prompt: 'hi' }, { onEvent: async event => { await Promise.resolve(); events.push(event); } });
  assert.equal(result.answer, 'Public answer'); assert.equal(events.length, 2);
  assert.doesNotMatch(JSON.stringify({ result, events }), /PRIVATE_REASONING_SENTINEL|SECRET_TOOL_SENTINEL|think-1|rawInput/);
  const files = await readdir(join(x.root, 'ledger'));
  for (const file of files) assert.doesNotMatch(await readFile(join(x.root, 'ledger', file), 'utf8'), /PRIVATE_REASONING_SENTINEL|SECRET_TOOL_SENTINEL|Public answer/);
});
test('disconnect leaves unknown, blocks resend and resume', async t => {
  const x = await setup(t, { disconnect: true }), result = await x.send('r1');
  assert.equal(result.status, 'unknown');
  assert.deepEqual(result.reportedSelection, { model: 'opaque-A', reasoningEffort: 'low' });
  await assert.rejects(x.send('r2'), { code: 'DSH_ACP_OUTCOME_UNKNOWN' });
  assert.equal((await x.service.status(x.identity)).state, 'unknown');
  assert.equal(x.calls.filter(([m]) => m === 'session/prompt').length, 1);
});
test('caller wait timeout does not become native execution deadline', async t => {
  const x = await setup(t); await x.service.execute({ ...x.identity, backend: 'dsh', requestId: 'wait-budget', prompt: 'hello', timeout: 10 });
  assert.equal(x.calls.find(([m]) => m === 'session/prompt')[2].deadlineMs, 0);
});
test('duplicate request never resends', async t => {
  const x = await setup(t); await x.send('r1'); const duplicate = await x.send('r1');
  assert.equal(duplicate.status, 'unknown');
  assert.equal(duplicate.reportedSelection, undefined);
  assert.equal(x.calls.filter(([m]) => m === 'session/prompt').length, 1);
});
test('concurrent session configuration rejected and abort awaits native cancellation', async t => {
  const x = await setup(t, { hold: true }); await x.service.ensure(x.identity);
  const controller = new AbortController();
  const selections = [];
  const pending = x.service.execute({ ...x.identity, backend: 'dsh', requestId: 'r1', prompt: 'hi' }, { signal: controller.signal, onSelection: value => selections.push(value) });
  while (!x.calls.some(([m]) => m === 'session/prompt')) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(selections, [{model:'opaque-A', reasoningEffort:'low'}]);
  await assert.rejects(x.service.configure({ ...x.identity, reasoningEffort: 'high' }), { code: 'DSH_ACP_SESSION_BUSY' });
  controller.abort(); const result = await pending; assert.equal(result.status, 'cancelled'); assert.equal(result.cancellationConfirmed, true);
});
test('second service cannot take over live native session', async t => {
  const x = await setup(t); await x.service.ensure(x.identity);
  const other = createDshAcpService({ root: join(x.root, 'ledger'), trustedConfig: x.config, clientFactory: x.factory }); t.after(() => other.dispose());
  await assert.rejects(other.ensure(x.identity), { code: 'DSH_ACP_SESSION_BUSY' });
});
test('partial config state saved; prompt blocked', async t => {
  const x = await setup(t, { failConfig: true }); await x.service.ensure(x.identity);
  await assert.rejects(x.service.configure({ ...x.identity, reasoningEffort: 'high' }));
  assert.equal((await x.service.status(x.identity)).state, 'configuration_failed');
  await assert.rejects(x.send('r1'), { code: 'DSH_ACP_CONFIG_INVALID' });
});
test('abort after subscribe and before durable submit sends no prompt or cancel', async t => {
  const controller = new AbortController(); const x = await setup(t, { onSubscribe: () => controller.abort() });
  const result = await x.service.execute({ ...x.identity, backend: 'dsh', requestId: 'r1', prompt: 'hello' }, { signal: controller.signal });
  assert.equal(result.status, 'cancelled'); assert.equal(result.cancellationConfirmed, true);
  assert.equal(x.calls.some(([m]) => ['session/prompt', 'session/cancel'].includes(m)), false);
});
test('dynamic config update outside approved snapshot blocks prompt', async t => {
  const flags = {}; const x = await setup(t, flags); await x.service.ensure(x.identity); flags.changedConfig = true;
  await assert.rejects(x.send('r1'), { code: 'DSH_ACP_CONFIG_INVALID' });
  assert.equal(x.calls.some(([m]) => m === 'session/prompt'), false);
});
test('model change succeeds but effort fails; persists partial and never prompts', async t => {
  const flags = {}; const x = await setup(t, flags); await x.service.ensure(x.identity);
  await x.service.configure({ ...x.identity, model: 'opaque-B' }); flags.failEffort = true;
  await assert.rejects(x.service.configure({ ...x.identity, model: 'opaque-A', reasoningEffort: 'high' }));
  const status = await x.service.status(x.identity); assert.equal(status.state, 'configuration_failed'); assert.deepEqual(status.selection, { model: 'opaque-A', reasoningEffort: 'low' });
  await assert.rejects(x.send('r1'), { code: 'DSH_ACP_CONFIG_INVALID' });
});
test('resume failure never creates replacement and remains unresolved', async t => {
  const flags = {}; const x = await setup(t, flags); await x.service.ensure(x.identity); await x.service.dispose(); flags.failResume = true;
  const s = createDshAcpService({ root: join(x.root, 'ledger'), trustedConfig: x.config, clientFactory: x.factory }); t.after(() => s.dispose());
  await assert.rejects(s.ensure(x.identity)); assert.equal((await s.status(x.identity)).state, 'unknown');
  await assert.rejects(s.ensure(x.identity), { code: 'DSH_ACP_OUTCOME_UNKNOWN' });
  assert.equal(x.calls.filter(([m]) => m === 'session/new').length, 1);
});
test('close absent or detached session never launches or resumes', async t => {
  const x = await setup(t); await assert.rejects(x.service.close(x.identity), { code: 'DSH_ACP_SESSION_NOT_FOUND' }); assert.equal(x.calls.length, 0);
  await x.service.ensure(x.identity); await x.service.dispose(); const before = x.calls.length;
  const s = createDshAcpService({ root: join(x.root, 'ledger'), trustedConfig: x.config, clientFactory: x.factory }); t.after(() => s.dispose());
  assert.equal((await s.close(x.identity)).state, 'retired'); assert.equal(x.calls.length, before);
});
test('dispose drains active prompt before ownership release', async t => {
  const x = await setup(t, { hold: true }); await x.service.ensure(x.identity); const pending = x.send('dispose-race');
  while (!x.calls.some(([m]) => m === 'session/prompt')) await new Promise(resolve => setImmediate(resolve));
  await x.service.dispose(); await pending;
  assert.equal((await readdir(join(x.root, 'ledger'))).some(x => x.endsWith('.lock')), false);
});
test('unconfirmed cleanup retains ownership lock', async t => {
  const x = await setup(t, { cleanupFail: true }); await x.service.ensure(x.identity);
  await assert.rejects(x.service.dispose(), { code: 'DSH_ACP_CLEANUP_UNKNOWN' });
  assert.equal((await readdir(join(x.root, 'ledger'))).some(x => x.endsWith('.lock')), true);
});
test('disposal races admission without launching afterward', async t => {
  const x = await setup(t); const operation = x.service.ensure(x.identity); await x.service.dispose(); await assert.rejects(operation, { code: 'DSH_ACP_CLOSED' });
  assert.equal(x.calls.length, 0);
});
test('close retires label instead of silently recreating', async t => {
  const x = await setup(t); await x.service.ensure(x.identity); await x.service.close(x.identity);
  await assert.rejects(x.service.ensure(x.identity), { code: 'DSH_ACP_SESSION_RETIRED' });
});
