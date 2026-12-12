import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDshAcpService } from './index.mjs';

const options = (model = 'model-a', effort = 'low') => [{ id: 'model', type: 'select', currentValue: model, options: ['model-a', 'model-b'].map(value => ({ value })) }, ...(model === 'model-a' ? [{ id: 'reasoning_effort', type: 'select', currentValue: effort, options: ['low', 'high'].map(value => ({ value })) }] : [])];
const nativePolicy = permissionMode => ({ permissionMode, sandboxMode: permissionMode, approvalPolicy: permissionMode === 'danger-full-access' ? 'never' : 'ask' });
async function setup(t, flags = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-acp-v2-')), cwd = join(root, 'project'); await mkdir(cwd);
  const config = { schemaVersion: 2, approved: true, profileScope: 'v2-fixture', policyRevision: 'r2', workspacePolicy: { mode: 'explicit-cwd' }, allowedSelections: [{ model: 'model-a', reasoningEffort: 'low' }, { model: 'model-a', reasoningEffort: 'high' }, { model: 'model-b' }], defaultSelection: { model: 'model-a', reasoningEffort: 'low' }, permissionPolicy: 'reject-all', permissionModes: ['read-only', 'workspace-write'], defaultPermissionMode: 'read-only', mcpServers: [], launch: { executable: process.execPath, args: [], env: {} } };
  const calls = [], states = new Map(), listeners = new Map(); let next = 0, launched = 0, release;
  const factory = () => {
    launched++;
    return {
      async initialize() {}, async dispose() { release?.({ stopReason: 'cancelled' }); },
      configuration(id) { return states.get(id)?.options; },
      subscribe(id, cb) { listeners.set(id, cb); flags.subscribe?.(); return () => listeners.delete(id); },
      cancel() { release?.({ stopReason: 'cancelled' }); },
      async request(method, params) {
        calls.push({ method, ...params });
        if (method === 'session/new') {
          if (flags.newError) throw Object.assign(new Error('private native details'), { code: flags.newError });
          const sessionId = `native-${++next}`; states.set(sessionId, { cwd: params.cwd, options: options(), ...nativePolicy(flags.initialMode ?? 'read-only') });
          return { sessionId, configOptions: states.get(sessionId).options, ...(flags.newOverride ?? {}) };
        }
        const state = states.get(params.sessionId);
        if (method === 'session/resume') {
          if (flags.resumeError) throw Object.assign(new Error('private native details'), { code: flags.resumeError });
          return { sessionId: params.sessionId, configOptions: state.options, ...(flags.resumeOverride ?? {}) };
        }
        if (method === 'session/close') return {};
        if (method === 'session/set_config_option') { if (flags.modelFail || (flags.rejectEffort && params.configId === 'reasoning_effort')) throw Object.assign(new Error('rejected'), { code: 'DSH_ACP_RPC_ERROR', rpcCode: -32602 }); state.options = flags.setterOverride ?? (params.configId === 'model' ? options(params.value) : options(state.options[0].currentValue, params.value)); return { configOptions: state.options }; }
        if (method === 'session/prompt') {
          if (flags.holdPrompt) return new Promise(resolve => { release = resolve; flags.promptStarted?.(); });
          if (flags.prompt) return flags.prompt(listeners.get(params.sessionId));
          listeners.get(params.sessionId)?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'public answer' } }); return { stopReason: 'end_turn' };
        }
        throw new Error('Unexpected ACP method');
      },
      async control(method, params) {
        calls.push({ method: `control/${method}`, ...params });
        await flags.control?.(method, params, states);
        if (flags.controlError?.method === method) throw Object.assign(new Error('private native details'), { code: flags.controlError.code });
        const state = states.get(params.sessionId);
        if (method === 'configure') Object.assign(state, nativePolicy(params.permissionMode));
        return { sessionId: params.sessionId, cwd: state.cwd, permissionMode: state.permissionMode, sandboxMode: state.sandboxMode, approvalPolicy: state.approvalPolicy, ...(flags.responseOverride ?? {}) };
      },
    };
  };
  const services = [];
  const create = () => { const s = createDshAcpService({ root: join(root, 'ledger'), trustedConfig: config, clientFactory: factory }); services.push(s); return s; };
  const service = create(), identity = { cwd, session: 'task' };
  t.after(async () => { for (const s of services) await s.dispose(); await rm(root, { recursive: true, force: true }); });
  return { root, cwd, config, calls, states, service, identity, create, launched: () => launched, send: (requestId, extra = {}, opts) => service.execute({ ...identity, backend: 'dsh', requestId, prompt: 'hello', ...extra }, opts), release: () => release?.({ stopReason: 'end_turn' }) };
}

test('v2 authorize normalizes directory without native startup or state files', async t => {
  const x = await setup(t); const result = await x.service.authorize({ ...x.identity, cwd: join(x.cwd, '.') });
  assert.equal(result.cwd, process.platform === 'win32' ? x.cwd.toLowerCase() : x.cwd); assert.equal(result.namespace, 'agy'); assert.equal(x.launched(), 0);
  assert.deepEqual(await readdir(x.root), ['project']);
  await assert.rejects(x.service.authorize({ ...x.identity, permissionMode: 'workspace-write' }), { code: 'DSH_ACP_INVALID_INPUT' });
});
test('new RPC errors and malformed responses expose unknown consistently without prompting', async t => {
  for (const flags of [{ newError: 'DSH_ACP_RPC_ERROR' }, { newError: 'TIMEOUT' }, { newOverride: { sessionId: undefined } }, { newOverride: { configOptions: [] } }]) {
    const x = await setup(t, flags);
    await assert.rejects(x.send('new-uncertain'), { code: 'DSH_ACP_CONTROL_UNKNOWN' }); assert.equal((await x.service.status(x.identity)).state, 'unknown');
    const count = x.calls.length; await assert.rejects(x.send('new-no-retry'), { code: 'DSH_ACP_OUTCOME_UNKNOWN' }); assert.equal(x.calls.length, count);
    assert.equal(x.calls.some(x => x.method === 'session/prompt' || x.method === 'control/bind'), false);
    const ledger = (await readdir(join(x.root, 'ledger'))).find(x => x.endsWith('.json')); const persisted = JSON.parse(await readFile(join(x.root, 'ledger', ledger), 'utf8')); assert.equal(persisted.state, 'unknown'); assert.equal(persisted.configError.code, 'DSH_ACP_CONTROL_UNKNOWN');
  }
});
test('resume RPC errors mismatched IDs and invalid options remain core-consistent unknown', async t => {
  for (const patch of [{ resumeError: 'DSH_ACP_RPC_ERROR' }, { resumeOverride: { sessionId: 'different-native-id' } }, { resumeOverride: { configOptions: [] } }]) {
    const flags = {}; const x = await setup(t, flags); await x.service.ensure(x.identity); await x.service.dispose(); Object.assign(flags, patch);
    const service = x.create(); const request = { ...x.identity, backend: 'dsh', requestId: 'resume-uncertain', prompt: 'hello' };
    await assert.rejects(service.execute(request), { code: 'DSH_ACP_CONTROL_UNKNOWN' }); assert.equal((await service.status(x.identity)).state, 'unknown');
    const count = x.calls.length; await assert.rejects(service.execute({ ...request, requestId: 'no-retry' }), { code: 'DSH_ACP_OUTCOME_UNKNOWN' }); assert.equal(x.calls.length, count);
    assert.equal(x.calls.filter(x => x.method === 'session/new').length, 1); assert.equal(x.calls.some(x => x.method === 'session/prompt'), false);
  }
});
test('native workspace spelling is canonicalized while different physical directories fail', async t => {
  const flags = {}; const x = await setup(t, flags); flags.responseOverride = { cwd: process.platform === 'win32' ? x.cwd.toUpperCase() : `${x.cwd}/.` };
  const first = await x.service.ensure(x.identity); assert.equal(first.permissionMode, 'read-only'); assert.equal((await x.send('same-physical-directory')).status, 'completed');
  flags.responseOverride.cwd = x.root;
  await assert.rejects(x.send('other-physical-directory'), { code: 'DSH_ACP_CONTROL_UNKNOWN' }); assert.equal((await x.service.status(x.identity)).state, 'unknown');
});
test('v2 policy rejects malformed permission snapshots and unapproved policy', async t => {
  const x = await setup(t);
  for (const patch of [{ permissionModes: [] }, { permissionModes: ['read-only', 'read-only'] }, { permissionModes: ['not a mode'] }, { defaultPermissionMode: 'danger-full-access' }, { approved: false }, { workspacePolicy: { mode: 'unsafe' } }]) assert.throws(() => createDshAcpService({ root: join(x.root, 'other'), trustedConfig: { ...x.config, ...patch } }), { code: 'DSH_ACP_CONFIG_INVALID' });
  assert.equal(x.launched(), 0);
});
test('new bind applies default through native control and exposes actual metadata', async t => {
  const x = await setup(t, { initialMode: 'workspace-write' }); const state = await x.service.ensure(x.identity);
  assert.equal(state.permissionMode, 'read-only'); assert.equal(state.approvalPolicy, 'ask'); assert.deepEqual(state.allowedPermissionModes, ['read-only', 'workspace-write']);
  assert.deepEqual(x.calls.map(x => x.method), ['session/new', 'control/bind', 'control/configure', 'control/get']);
  assert.equal((await x.service.getConfig(x.identity)).configOptions.some(x => x.id === 'permissionMode'), false);
});
test('first bind rejects matching mode with incorrect native sandbox or approval policy', async t => {
  for (const responseOverride of [{ approvalPolicy: 'never' }, { sandboxMode: 'danger-full-access' }, { sandboxMode: 'workspace-write', approvalPolicy: 'never' }]) {
    const x = await setup(t, { responseOverride });
    await assert.rejects(x.service.ensure(x.identity), { code: 'DSH_ACP_CONFIGURATION_MISMATCH' });
    const status = await x.service.status(x.identity); assert.equal(status.state, 'configuration_failed'); assert.equal(status.permissionMode, 'read-only');
    await assert.rejects(x.send('unsafe-bind'), { code: 'DSH_ACP_CONFIG_INVALID' });
    assert.equal(x.calls.some(x => x.method === 'control/configure' || x.method === 'session/prompt'), false);
  }
});
test('full-access preset requires never approval in actual control response', async t => {
  const x = await setup(t, { initialMode: 'danger-full-access' }); const state = await x.service.ensure(x.identity);
  assert.equal(state.permissionMode, 'read-only'); assert.equal(state.approvalPolicy, 'ask');
  const invalid = await setup(t, { initialMode: 'danger-full-access', responseOverride: { approvalPolicy: 'ask' } });
  await assert.rejects(invalid.service.ensure(invalid.identity), { code: 'DSH_ACP_CONFIGURATION_MISMATCH' }); assert.equal((await invalid.service.status(invalid.identity)).state, 'configuration_failed');
});
test('task configuration uncertainty exposes one safe unknown code to core', async t => {
  for (const code of ['TIMEOUT', 'DSH_ACP_PROTOCOL_ERROR', 'EPIPE', 'DSH_ACP_CLOSED', undefined]) {
    const flags = {}; const x = await setup(t, flags); await x.service.ensure(x.identity); flags.controlError = { method: 'configure', code };
    await assert.rejects(x.send('uncertain', { executionConfig: { permissionMode: 'workspace-write' } }), { code: 'DSH_ACP_CONTROL_UNKNOWN' });
    assert.equal((await x.service.status(x.identity)).state, 'unknown'); assert.equal(x.calls.some(x => x.method === 'session/prompt'), false);
  }
});
test('permission-only and combined configuration retain native ID across turns and restart', async t => {
  const x = await setup(t); const before = await x.service.ensure(x.identity);
  await x.send('first');
  const changed = await x.service.configure({ ...x.identity, permissionMode: 'workspace-write' }); assert.equal(changed.nativeSessionId, before.nativeSessionId); assert.equal(changed.permissionMode, 'workspace-write');
  const combined = await x.service.configure({ ...x.identity, permissionMode: 'read-only', reasoningEffort: 'high' }); assert.equal(combined.selection.reasoningEffort, 'high');
  await x.service.configure({ ...x.identity, permissionMode: 'workspace-write', model: 'model-b' }); await x.send('second'); await x.service.dispose();
  const resumed = await x.create().ensure(x.identity); assert.equal(resumed.nativeSessionId, before.nativeSessionId); assert.equal(resumed.permissionMode, 'workspace-write'); assert.equal(resumed.selection.model, 'model-b');
  assert.equal(x.calls.filter(x => x.method === 'session/new').length, 1); assert.equal(x.calls.filter(x => x.method === 'session/resume').length, 1);
});
test('execute changes permission under same session lock, omission preserves current mode', async t => {
  const x = await setup(t); await x.send('first', { executionConfig: { permissionMode: 'workspace-write' } }); await x.send('second');
  const status = await x.service.status(x.identity); assert.equal(status.permissionMode, 'workspace-write'); assert.equal(status.approvalPolicy, 'ask');
  assert.equal(x.calls.filter(x => x.method === 'session/new').length, 1); assert.equal(x.calls.filter(x => x.method === 'control/configure').length, 1);
  const promptAt = x.calls.findIndex(x => x.method === 'session/prompt'); assert.equal(x.calls[promptAt - 1].method, 'control/get');
});
test('duplicate execution is checked before any native read or mutation', async t => {
  const x = await setup(t); const extra = { executionConfig: { permissionMode: 'workspace-write' } }; await x.send('same', extra);
  await x.service.configure({ ...x.identity, permissionMode: 'read-only' }); const count = x.calls.length;
  assert.equal((await x.send('same', extra)).status, 'unknown'); assert.equal(x.calls.length, count);
  await assert.rejects(x.send('same', { executionConfig: { permissionMode: 'read-only' } }), { code: 'DSH_ACP_REQUEST_CONFLICT' }); assert.equal(x.calls.length, count);
});
test('failed task configuration reserves request and never prompts or retries it', async t => {
  const flags = {}; const x = await setup(t, flags); await x.service.ensure(x.identity); flags.controlError = { method: 'configure', code: 'DSH_ACP_CONTROL_DENIED' };
  await assert.rejects(x.send('reserved', { executionConfig: { permissionMode: 'workspace-write' } }), { code: 'DSH_ACP_CONTROL_DENIED' });
  assert.equal((await x.service.status(x.identity)).state, 'configuration_failed'); const count = x.calls.length;
  assert.equal((await x.send('reserved', { executionConfig: { permissionMode: 'workspace-write' } })).status, 'unknown'); assert.equal(x.calls.length, count);
  await assert.rejects(x.send('fresh'), { code: 'DSH_ACP_CONFIG_INVALID' }); assert.equal(x.calls.some(x => x.method === 'session/prompt'), false);
});
test('uncertain control failures persist unknown and prohibit retry resume or close', async t => {
  for (const code of ['TIMEOUT', 'DSH_ACP_DISCONNECTED', 'DSH_ACP_CONTROL_UNKNOWN']) {
    const flags = {}; const x = await setup(t, flags); await x.service.ensure(x.identity); flags.controlError = { method: 'configure', code };
    await assert.rejects(x.service.configure({ ...x.identity, permissionMode: 'workspace-write' }), { code: 'DSH_ACP_CONTROL_UNKNOWN' }); assert.equal((await x.service.status(x.identity)).state, 'unknown');
    const count = x.calls.length; await assert.rejects(x.service.configure({ ...x.identity, permissionMode: 'workspace-write' }), { code: 'DSH_ACP_OUTCOME_UNKNOWN' }); await assert.rejects(x.service.close(x.identity), { code: 'DSH_ACP_OUTCOME_UNKNOWN' }); assert.equal(x.calls.length, count);
    await x.service.dispose(); await assert.rejects(x.create().ensure(x.identity), { code: 'DSH_ACP_OUTCOME_UNKNOWN' });
  }
});
test('preprompt actual control mismatch blocks prompt and persists observed policy', async t => {
  const flags = {}; const x = await setup(t, flags); await x.service.ensure(x.identity);
  flags.subscribe = () => { Object.assign(x.states.get('native-1'), nativePolicy('workspace-write')); };
  await assert.rejects(x.send('drift'), { code: 'DSH_ACP_CONFIGURATION_MISMATCH' }); const status = await x.service.status(x.identity); assert.equal(status.state, 'configuration_failed'); assert.equal(status.permissionMode, 'workspace-write'); assert.equal(x.calls.some(x => x.method === 'session/prompt'), false);
});
test('resume binds persisted permission without restoring default over native drift', async t => {
  const x = await setup(t); await x.service.ensure(x.identity); await x.service.configure({ ...x.identity, permissionMode: 'workspace-write' }); await x.service.dispose(); Object.assign(x.states.get('native-1'), nativePolicy('read-only'));
  const before = x.calls.filter(x => x.method === 'control/configure').length; const s = x.create(); await assert.rejects(s.ensure(x.identity), { code: 'DSH_ACP_CONFIGURATION_MISMATCH' }); assert.equal((await s.status(x.identity)).state, 'configuration_failed'); assert.equal(x.calls.filter(x => x.method === 'control/configure').length, before);
});
test('running prompt excludes configuration and task permission mutation', async t => {
  let started; const ready = new Promise(resolve => { started = resolve; }); const x = await setup(t, { holdPrompt: true, promptStarted: started });
  const pending = x.send('held'); await ready;
  await assert.rejects(x.service.configure({ ...x.identity, permissionMode: 'workspace-write' }), { code: 'DSH_ACP_SESSION_BUSY' }); await assert.rejects(x.send('other', { executionConfig: { permissionMode: 'workspace-write' } }), { code: 'DSH_ACP_SESSION_BUSY' }); x.release(); assert.equal((await pending).status, 'completed');
});
test('in-flight permission control excludes ACP and second configuration', async t => {
  const flags = {}; const x = await setup(t, flags); await x.service.ensure(x.identity);
  let entered, finish; const started = new Promise(resolve => { entered = resolve; }), hold = new Promise(resolve => { finish = resolve; });
  flags.control = async method => { if (method === 'configure') { entered(); await hold; } };
  const pending = x.service.configure({ ...x.identity, permissionMode: 'workspace-write' }); await started;
  await assert.rejects(x.send('during-control'), { code: 'DSH_ACP_SESSION_BUSY' }); await assert.rejects(x.service.configure({ ...x.identity, model: 'model-b' }), { code: 'DSH_ACP_SESSION_BUSY' }); finish(); assert.equal((await pending).permissionMode, 'workspace-write');
});
test('partial model change plus rejected effort cannot be adopted by permission-only recovery', async t => {
  const flags = {};
  const x = await setup(t, flags);
  const original = await x.service.configure({ ...x.identity, model: 'model-b' });
  flags.rejectEffort = true;
  // model-a/low is permitted, but it is only the intermediate native value.
  await assert.rejects(x.service.configure({ ...x.identity, model: 'model-a', reasoningEffort: 'high' }), { code: 'DSH_ACP_CONFIG_UNAVAILABLE' });
  const failed = await x.service.status(x.identity);
  assert.deepEqual(failed.selection, original.selection);
  assert.equal(failed.selectionDrift, true);
  assert.equal(failed.state, 'configuration_failed');
  await assert.rejects(x.service.configure({ ...x.identity, permissionMode: 'workspace-write' }), { code: 'DSH_ACP_CONFIGURATION_MISMATCH' });
  await assert.rejects(x.send('intermediate'), { code: 'DSH_ACP_CONFIG_INVALID' });
  assert.ok(!x.calls.some(call => ['session/prompt', 'control/configure'].includes(call.method)));
  flags.rejectEffort = false;
  const fixed = await x.service.configure({ ...x.identity, model: 'model-a', reasoningEffort: 'high' });
  assert.deepEqual(fixed.selection, { model: 'model-a', reasoningEffort: 'high' });
  assert.equal(fixed.nativeSessionId, original.nativeSessionId);
  assert.equal((await x.send('corrected')).status, 'completed');
});
test('combined partial failure preserves actual model and requires explicit recovery', async t => {
  const flags = {}; const x = await setup(t, flags); await x.service.ensure(x.identity); flags.controlError = { method: 'configure', code: 'DSH_ACP_CONTROL_DENIED' };
  await assert.rejects(x.service.configure({ ...x.identity, model: 'model-b', permissionMode: 'workspace-write' }), { code: 'DSH_ACP_CONTROL_DENIED' });
  const partial = await x.service.status(x.identity); assert.equal(partial.state, 'configuration_failed'); assert.equal(partial.selection.model, 'model-b'); assert.equal(partial.permissionMode, 'read-only');
  delete flags.controlError; await assert.rejects(x.send('blocked'), { code: 'DSH_ACP_CONFIG_INVALID' }); assert.equal((await x.service.configure({ ...x.identity, permissionMode: 'workspace-write' })).state, 'idle'); assert.equal((await x.send('recovered')).status, 'completed');
});
test('unclassified native control failure is uncertain rather than retryable', async t => {
  const flags = {}; const x = await setup(t, flags); await x.service.ensure(x.identity); flags.control = method => { if (method === 'configure') throw new Error('unclassified failure'); };
  await assert.rejects(x.service.configure({ ...x.identity, permissionMode: 'workspace-write' }), { code: 'DSH_ACP_CONTROL_UNKNOWN' }); assert.equal((await x.service.status(x.identity)).state, 'unknown');
});
test('configuration crash marker prevents implicit resume', async t => {
  const x = await setup(t); await x.service.ensure(x.identity); await x.service.dispose(); const name = (await readdir(join(x.root, 'ledger'))).find(x => x.endsWith('.json')), path = join(x.root, 'ledger', name), record = JSON.parse(await readFile(path, 'utf8')); record.state = 'configuring'; await writeFile(path, JSON.stringify(record));
  const count = x.calls.length, service = x.create(); await assert.rejects(service.ensure(x.identity), { code: 'DSH_ACP_OUTCOME_UNKNOWN' }); assert.equal(x.calls.length, count); assert.equal((await service.status(x.identity)).state, 'unknown');
});
test('malformed control response and missing peer extension fail closed', async t => {
  const flags = { responseOverride: { cwd: 'wrong' } }; const x = await setup(t, flags); await assert.rejects(x.service.ensure(x.identity), { code: 'DSH_ACP_CONTROL_UNKNOWN' }); assert.equal((await x.service.status(x.identity)).state, 'unknown');
  const service = createDshAcpService({ root: join(x.root, 'missing-control'), trustedConfig: x.config, clientFactory: () => ({ async initialize() {}, async dispose() {}, async request() { return { sessionId: 'missing', configOptions: options() }; } }) }); t.after(() => service.dispose());
  await assert.rejects(service.ensure(x.identity), { code: 'DSH_ACP_CONTROL_UNAVAILABLE' }); assert.equal((await service.status(x.identity)).state, 'configuration_failed'); await service.dispose();
});
test('same mode with changed native sandbox or approval policy blocks execution', async t => {
  const x = await setup(t); await x.service.ensure(x.identity); x.states.get('native-1').approvalPolicy = 'always';
  await assert.rejects(x.send('policy-drift'), { code: 'DSH_ACP_CONFIGURATION_MISMATCH' });
  const actual = await x.service.status(x.identity); assert.equal(actual.state, 'configuration_failed'); assert.equal(actual.approvalPolicy, 'always'); assert.equal(x.calls.some(x => x.method === 'session/prompt'), false);
});
test('same label across canonical workspaces stays independent, permission is not identity', async t => {
  const x = await setup(t); const other = join(x.root, 'other-project'); await mkdir(other);
  const first = await x.service.ensure(x.identity), second = await x.service.ensure({ ...x.identity, cwd: other }); assert.notEqual(first.nativeSessionId, second.nativeSessionId);
  const changed = await x.service.configure({ ...x.identity, cwd: join(x.cwd, '.'), permissionMode: 'workspace-write' }); assert.equal(changed.nativeSessionId, first.nativeSessionId); assert.equal((await x.service.status({ ...x.identity, cwd: other })).permissionMode, 'read-only');
});
test('v1 policy stays exact and rejects all permission expansion fields', async t => {
  const x = await setup(t), legacy = { ...x.config, schemaVersion: 1, allowedWorkspaces: [x.cwd], launch: { env: { DSH_HOME: join(x.root, 'home'), DSH_AGENTS_HOME: join(x.root, 'agents') } } };
  delete legacy.workspacePolicy; delete legacy.permissionModes; delete legacy.defaultPermissionMode;
  for (const patch of [{ permissionModes: ['workspace-write'] }, { defaultPermissionMode: 'read-only' }, { workspacePolicy: { mode: 'explicit-cwd' } }]) assert.throws(() => createDshAcpService({ root: join(x.root, 'legacy'), trustedConfig: { ...legacy, ...patch } }), { code: 'DSH_ACP_CONFIG_INVALID' });
  const s = createDshAcpService({ root: join(x.root, 'legacy'), trustedConfig: legacy, clientFactory: () => { throw new Error('must not launch'); } });
  await assert.rejects(s.configure({ ...x.identity, permissionMode: 'workspace-write' }), { code: 'DSH_ACP_INVALID_INPUT' });
  await assert.rejects(s.execute({ ...x.identity, backend: 'dsh', requestId: 'legacy', prompt: 'hello', executionConfig: { permissionMode: 'read-only' } }), { code: 'DSH_ACP_INVALID_INPUT' });
  await assert.rejects(s.authorize({ ...x.identity, cwd: x.root }), { code: 'DSH_ACP_POLICY_DENIED' }); await s.dispose();
});
test('cancellation during preprompt control read never submits prompt', async t => {
  const flags = {}, controller = new AbortController(); const x = await setup(t, flags); await x.service.ensure(x.identity);
  flags.subscribe = () => { flags.control = method => { if (method === 'get') controller.abort(); }; };
  const result = await x.send('cancel-get', {}, { signal: controller.signal }); assert.equal(result.status, 'cancelled'); assert.equal(x.calls.some(x => x.method === 'session/prompt'), false); assert.equal((await x.service.status(x.identity)).state, 'idle');
});
for (const reconnect of [false, true]) for (const target of ['model', 'effort', 'unapproved']) {
  test(`v2 ${reconnect ? 'resume' : 'live update'} rejects ${target} drift; only explicit correction restores same ID`, async t => {
    const x = await setup(t);
    const requested = { model: 'model-a', reasoningEffort: 'high' };
    const first = await x.service.configure({ ...x.identity, ...requested });
    if (reconnect) await x.service.dispose();
    const s = reconnect ? x.create() : x.service;
    const native = x.states.get(first.nativeSessionId);
    native.options = target === 'effort' ? options('model-a', 'low') : options(target === 'model' ? 'model-b' : 'outside');
    const task = { ...x.identity, backend: 'dsh', requestId: 'drift', prompt: 'must not send' };
    await assert.rejects(s.execute(task), { code: 'DSH_ACP_CONFIGURATION_MISMATCH' });
    const failed = await s.status(x.identity);
    assert.equal(failed.state, 'configuration_failed'); assert.deepEqual(failed.selection, requested);
    await assert.rejects(s.configure({ ...x.identity, permissionMode: 'workspace-write' }), { code: 'DSH_ACP_CONFIGURATION_MISMATCH' });
    assert.equal(x.calls.some(c => ['control/configure', 'session/prompt'].includes(c.method)), false);
    await s.dispose();
    const restarted = x.create();
    await assert.rejects(restarted.execute({ ...task, requestId: 'blocked' }), { code: 'DSH_ACP_CONFIG_INVALID' });
    const corrected = await restarted.configure({ ...x.identity, ...requested });
    assert.equal(corrected.nativeSessionId, first.nativeSessionId); assert.deepEqual(corrected.selection, requested);
    assert.deepEqual(native.options, options('model-a', 'high'));
    assert.equal((await restarted.execute({ ...task, requestId: 'fixed' })).status, 'completed');
    assert.equal(x.calls.filter(c => c.method === 'session/new').length, 1);
    assert.equal(x.calls.filter(c => c.method === 'session/prompt').length, 1);
  });
}

test('permission read race: check cached selection after final await and reserve rejected request', async t => {
  for (const changed of [options('model-b'), options('model-a', 'high'), options('outside'), undefined, [...options(), ...options()]]) {
    const flags = {}, x = await setup(t, flags); const original = await x.service.ensure(x.identity);
    flags.subscribe = () => { flags.control = async (method, { sessionId }, states) => {
      if (method === 'get') { await Promise.resolve(); states.get(sessionId).options = changed; }
    }; };
    await assert.rejects(x.send('last-rpc'), e => ['DSH_ACP_CONFIG_INVALID', 'DSH_ACP_CONFIGURATION_MISMATCH'].includes(e.code));
    assert.equal(x.calls.some(c => c.method === 'session/prompt'), false);
    delete flags.control; delete flags.subscribe;
    const state = await x.service.status(x.identity);
    assert.equal(state.state, 'configuration_failed'); assert.deepEqual(state.selection, original.selection);
    x.states.get(original.nativeSessionId).options = options();
    await x.service.configure({ ...x.identity, ...original.selection });
    assert.equal((await x.send('last-rpc')).status, 'unknown');
    assert.equal(x.calls.some(c => c.method === 'session/prompt'), false);
    assert.equal((await x.send('next')).status, 'completed');
  }
});

test('drift during configuration control cannot be acknowledged; explicit choice may match observed native state', async t => {
  const flags = {}, x = await setup(t, flags); const original = await x.service.ensure(x.identity);
  flags.control = (method, { sessionId }, states) => { if (method === 'configure') states.get(sessionId).options = options('model-b'); };
  await assert.rejects(x.service.configure({ ...x.identity, permissionMode: 'workspace-write' }), { code: 'DSH_ACP_CONFIGURATION_MISMATCH' });
  const failed = await x.service.status(x.identity);
  assert.equal(failed.state, 'configuration_failed'); assert.deepEqual(failed.selection, original.selection);
  const corrected = await x.service.configure({ ...x.identity, model: 'model-b' });
  assert.deepEqual(corrected.selection, { model: 'model-b' }); assert.equal(corrected.nativeSessionId, original.nativeSessionId);
});

test('a mismatched effort response cannot promote a different approved model or trigger permission mutation', async t => {
  const flags = {}, x = await setup(t, flags); const original = await x.service.ensure(x.identity);
  flags.setterOverride = options('model-b');
  await assert.rejects(x.service.configure({ ...x.identity, reasoningEffort: 'high', permissionMode: 'workspace-write' }), { code: 'DSH_ACP_CONFIGURATION_MISMATCH' });
  const failed = await x.service.status(x.identity);
  assert.deepEqual(failed.selection, original.selection); assert.equal(failed.selectionDrift, true);
  await assert.rejects(x.service.configure({ ...x.identity, permissionMode: 'workspace-write' }), { code: 'DSH_ACP_CONFIGURATION_MISMATCH' });
  assert.equal(x.calls.some(c => c.method === 'control/configure'), false);
  delete flags.setterOverride;
  const fixed = await x.service.configure({ ...x.identity, ...original.selection });
  assert.equal(fixed.state, 'idle'); assert.equal(fixed.selectionDrift, undefined);
});

test('drifted native permission is observable but cannot be adopted by a model-only change', async t => {
  const x = await setup(t); const original = await x.service.ensure(x.identity);
  Object.assign(x.states.get(original.nativeSessionId), nativePolicy('workspace-write'));
  const failed = await x.service.status(x.identity);
  assert.equal(failed.state, 'configuration_failed'); assert.equal(failed.permissionMode, 'workspace-write');
  await x.service.dispose(); const resumed = x.create();
  await assert.rejects(resumed.configure({ ...x.identity, model: 'model-b' }), { code: 'DSH_ACP_CONFIGURATION_MISMATCH' });
  assert.equal(x.calls.some(c => ['control/configure','session/set_config_option','session/prompt'].includes(c.method)), false);
  const fixed = await resumed.configure({ ...x.identity, permissionMode: 'read-only', model: 'model-b' });
  assert.equal(fixed.permissionMode, 'read-only'); assert.equal(fixed.nativeSessionId, original.nativeSessionId);
});

test('a failed pre-submit state write is unknown and retains the affected guard if no marker can be written', async t => {
  const flags = {}, x = await setup(t, flags); await x.service.ensure(x.identity);
  const directory = join(x.root, 'ledger');
  const filename = (await readdir(directory)).find(name => name.endsWith('.json'));
  assert.match(filename, /^[a-f0-9]{64}\.json$/);
  const target = join(directory, filename);
  flags.subscribe = () => { flags.control = async (method, {sessionId}, states) => {
    if (method !== 'get') return;
    states.get(sessionId).options = options('outside');
    await rename(target, `${target}.before`); await mkdir(target);
  }; };
  await assert.rejects(x.send('write-fault'), { code: 'DSH_ACP_CONTROL_UNKNOWN' });
  assert.equal(x.calls.some(c => c.method === 'session/prompt'), false);
  await assert.rejects(x.send('no-retry'), { code: 'DSH_ACP_OUTCOME_UNKNOWN' });
  assert.equal((await x.service.status(x.identity)).state, 'unknown');
  await assert.rejects(x.service.dispose(), { code: 'DSH_ACP_CLEANUP_UNKNOWN' });
  assert.equal((await readdir(directory)).filter(name => name.endsWith('.lock')).length, 1);
});

test('stream credentials split across tools are filtered before event delivery; only normal completion flushes a pending prefix', async t => {
  for (const ending of ['end_turn', 'cancelled', 'throw']) {
    const events = [], flags = {}, x = await setup(t, flags); const controller = new AbortController();
    flags.prompt = emit => {
      const text = value => emit({ sessionUpdate:'agent_message_chunk', content:{type:'text', text:value} });
      text('pass'); text('word='); emit({sessionUpdate:'tool_call',kind:'read',toolCallId:'safe-tool'});
      text('SYNTHETIC_SE'); text('NTINEL '); text('sk');
      if (ending === 'throw') throw new Error('disconnect');
      if (ending === 'cancelled') controller.abort();
      return {stopReason:ending};
    };
    const result = await x.send('split', {}, { signal:controller.signal, onEvent: async e => events.push(e) });
    assert.doesNotMatch(JSON.stringify({ result, events }), /SYNTHETIC|NTINEL/);
    assert.equal(events.some(e => e.toolCallId === 'safe-tool'), true);
    const body = events.filter(e => e.type === 'text_delta').map(e => e.text).join('');
    assert.equal(body, `password=[REDACTED] ${ending === 'end_turn' ? 'sk' : ''}`);
    assert.equal(result.status, ending === 'end_turn' ? 'completed' : ending === 'cancelled' ? 'cancelled' : 'unknown');
    if (result.status !== 'unknown') assert.equal(result.answer, body);
  }
});

test('v2 rejects unknown task fields, outside snapshot and legacy approval escalation', async t => {
  const x = await setup(t);
  for (const extra of [{ executionConfig: { permissionMode: 'danger-full-access' } }, { executionConfig: { permissionMode: 'read-only', launch: {} } }, { executionConfig: {} }, { permissions: 'approve-all' }]) await assert.rejects(x.send('invalid', extra));
  assert.equal(x.launched(), 0);
});
