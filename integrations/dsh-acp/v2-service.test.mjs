import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises';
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
        if (method === 'session/set_config_option') { if (flags.modelFail) throw Object.assign(new Error('rejected'), { code: 'DSH_ACP_RPC_ERROR' }); state.options = params.configId === 'model' ? options(params.value) : options(state.options[0].currentValue, params.value); return { configOptions: state.options }; }
        if (method === 'session/prompt') {
          if (flags.holdPrompt) return new Promise(resolve => { release = resolve; flags.promptStarted?.(); });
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
  assert.equal((await x.send('drift')).status, 'unknown'); const status = await x.service.status(x.identity); assert.equal(status.state, 'configuration_failed'); assert.equal(status.permissionMode, 'workspace-write'); assert.equal(x.calls.some(x => x.method === 'session/prompt'), false);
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
test('v2 rejects unknown task fields, outside snapshot and legacy approval escalation', async t => {
  const x = await setup(t);
  for (const extra of [{ executionConfig: { permissionMode: 'danger-full-access' } }, { executionConfig: { permissionMode: 'read-only', launch: {} } }, { executionConfig: {} }, { permissions: 'approve-all' }]) await assert.rejects(x.send('invalid', extra));
  assert.equal(x.launched(), 0);
});
