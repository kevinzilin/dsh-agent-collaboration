import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDshAcpService } from './index.mjs';
import { createCollaborationReader, createCollaborationService } from '../collab-core/index.mjs';
import { createNativeDshTools } from '../collaboration-mcp-core/native-dsh.mjs';
import { createWorkspaceHealth } from '../collaboration-mcp-core/workspace-health.mjs';
import { queryAccess, withAccessGuidance } from '../collaboration-mcp-core/access.mjs';

const options = (model = 'model-a', effort = 'low') => [{ id: 'model', type: 'select', currentValue: model, options: ['model-a', 'model-b'].map(value => ({ value })) }, ...(model === 'model-a' ? [{ id: 'reasoning_effort', type: 'select', currentValue: effort, options: ['low', 'high'].map(value => ({ value })) }] : [])];
const nativePolicy = permissionMode => ({ permissionMode, sandboxMode: permissionMode, approvalPolicy: permissionMode === 'danger-full-access' ? 'never' : 'ask' });
async function setup(t, flags = {}) {
  const nativeOptions = flags.options ?? options;
  const root = await mkdtemp(join(tmpdir(), 'dsh-acp-v2-')), cwd = join(root, 'project'); await mkdir(cwd);
  const config = { schemaVersion: 2, approved: true, profileScope: 'v2-fixture', policyRevision: 'r2', workspacePolicy: { mode: 'explicit-cwd' }, allowedSelections: [{ model: 'model-a', reasoningEffort: 'low' }, { model: 'model-a', reasoningEffort: 'high' }, { model: 'model-b' }], defaultSelection: { model: 'model-a', reasoningEffort: 'low' }, permissionPolicy: 'reject-all', permissionModes: ['read-only', 'workspace-write'], defaultPermissionMode: 'read-only', mcpServers: [], launch: { executable: process.execPath, args: [], env: {} } };
  const calls = [], states = new Map(), listeners = new Map(); let next = 0, launched = 0, release;
  const factory = () => {
    launched++;
    if(flags.startupFailure)throw Object.assign(Error('offline startup failure'),{code:'DSH_ACP_LAUNCH_FAILED',beforeLaunch:true});
    return {
      get closed() { return flags.closed; },
      async initialize() {}, async dispose() { release?.({ stopReason: 'cancelled' }); if (flags.cleanupError) throw new Error('uncertain cleanup'); },
      configuration(id) { return states.get(id)?.options; },
      subscribe(id, cb, permission) { listeners.set(id, cb); flags.subscribe?.(permission); return () => listeners.delete(id); },
      cancel() { release?.({ stopReason: 'cancelled' }); },
      async request(method, params) {
        calls.push({ method, ...params });
        if (method === 'session/new') {
          if (flags.newError) throw Object.assign(new Error('private native details'), { code: flags.newError });
          const sessionId = `native-${++next}`; states.set(sessionId, { cwd: params.cwd, options: nativeOptions(), ...nativePolicy(flags.initialMode ?? 'read-only') });
          return { sessionId, configOptions: states.get(sessionId).options, ...(flags.newOverride ?? {}) };
        }
        const state = states.get(params.sessionId);
        if (method === 'session/resume') {
          if (flags.resumeError) throw Object.assign(new Error('private native details'), { code: flags.resumeError });
          return { sessionId: params.sessionId, configOptions: state.options, ...(flags.resumeOverride ?? {}) };
        }
        if (method === 'session/close') { if (flags.closeError) throw new Error('ambiguous close'); return {}; }
        if (method === 'session/set_config_option') {
          if (flags.setterError) throw Object.assign(new Error('private native details'), { code: flags.setterError });
          if (flags.modelFail || (flags.rejectEffort && params.configId === 'reasoning_effort')) throw Object.assign(new Error('rejected'), { code: 'DSH_ACP_RPC_ERROR', rpcCode: -32602 });
          state.options = flags.setterOverride ?? (params.configId === 'model' ? nativeOptions(params.value) : nativeOptions(state.options[0].currentValue, params.value));
          return { configOptions: state.options };
        }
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
        if (method === 'probe') return flags.probe?.(params) ?? { status: 'healthy' };
        const state = states.get(params.sessionId);
        if (method === 'configure') Object.assign(state, nativePolicy(params.permissionMode));
        return { sessionId: params.sessionId, cwd: state.cwd, permissionMode: state.permissionMode, sandboxMode: state.sandboxMode, approvalPolicy: state.approvalPolicy, ...(flags.responseOverride ?? {}) };
      },
    };
  };
  const services = [];
  const create = (trustedConfig = config, options = {}) => { const s = createDshAcpService({ root: join(root, 'ledger'), trustedConfig, clientFactory: factory, ...options }); services.push(s); return s; };
  const service = create(), identity = { cwd, session: 'task' };
  t.after(async () => { for (const s of services) await s.dispose(); await rm(root, { recursive: true, force: true }); });
  return { root, cwd, config, calls, states, service, identity, create, launched: () => launched, send: (requestId, extra = {}, opts) => service.execute({ ...identity, backend: 'dsh', requestId, prompt: 'hello', ...extra }, opts), release: () => release?.({ stopReason: 'end_turn' }) };
}

async function ledgerEntry(x, extension = '.json') {
  const directory = join(x.root, 'ledger');
  const files = (await readdir(directory)).filter(name => name.endsWith(extension));
  assert.equal(files.length, 1);
  const path = join(directory, files[0]);
  return { path, value: JSON.parse(await readFile(path, 'utf8')) };
}

test('only a current bound AUTH receipt explains a failed prompt RPC without unblocking the job', async t => {
  const flags = { responseOverride: { seq: 10 } };
  const x = await setup(t, flags), root = join(x.root, 'jobs');
  const jobs = createCollaborationService({ root, trustedContext: { sourceBackend: 'antigravity', transport: 'acp' },
    execute: (request, context) => x.service.execute(request, context) });
  t.after(() => jobs.close());
  const call = createNativeDshTools({ native: () => x.service, service: () => jobs });
  for (const authSeq of [undefined, 10, 19]) {
    flags.responseOverride = { seq: 10 };
    flags.prompt = () => {
      flags.responseOverride = { seq: 19, authSeq };
      throw Object.assign(new Error('PRIVATE 401 INVALID_API_KEY'), { code: 'DSH_ACP_RPC_ERROR', rpcCode: -32603 });
    };
    const req = { cwd: x.cwd, session: 'auth-' + authSeq, requestId: 'one', prompt: 'test' };
    const { jobId } = await call('delegate_to_dsh', req);
    assert.equal((await jobs.wait(jobId, 5000)).job.state, 'unknown');
    const reader = createCollaborationReader({ root });
    const status = await reader.status(jobId);
    assert.equal(status.observationDetails.failureCode, authSeq === 19 ? 'AUTHENTICATION_FAILED' : 'DSH_ACP_RPC_ERROR');
    assert.doesNotMatch(JSON.stringify([status, await reader.result(jobId)]), /PRIVATE|INVALID_API_KEY|authSeq/);
    await assert.rejects(call('delegate_to_dsh', { ...req, requestId: 'two' }), { code: 'CHANNEL_BUSY' });
  }
  assert.equal(x.calls.filter(c => c.method === 'session/prompt').length, 3);
});

test('submitted prompt and permission errors retain safe diagnostics through the job journal and replay', async t => {
  const flags = {}, x = await setup(t, flags), root = join(x.root, 'jobs');
  const jobs = createCollaborationService({ root, trustedContext: { sourceBackend: 'antigravity', transport: 'acp' },
    execute: (request, context) => x.service.execute(request, context) });
  const reader = createCollaborationReader({ root });
  const call = createNativeDshTools({ native: () => x.service, service: () => jobs });
  try {
    for (const code of ['DSH_ACP_DISCONNECTED', 'DSH_ACP_RPC_ERROR', 'DSH_ACP_PROTOCOL_ERROR', 'TIMEOUT',
      'DSH_ACP_PRIVATE', 'PERMISSION_DENIED', 'DSH_ACP_CONTROL_DENIED', 'DSH_ACP_CONTROL_BUSY',
      'DSH_ACP_CONTROL_INVALID', 'DSH_ACP_CONTROL_UNAVAILABLE', 'DSH_ACP_CONTROL_MISMATCH']) {
      const control = code.startsWith('DSH_ACP_CONTROL_');
      const expected = ['DSH_ACP_PRIVATE', 'PERMISSION_DENIED'].includes(code) ? 'DSH_ACP_OUTCOME_UNKNOWN' : code;
      const state = control && code !== 'DSH_ACP_CONTROL_MISMATCH' ? 'failed' : 'unknown';
      const id = { cwd: x.cwd, session: 'case-' + x.calls.length };
      flags.controlError = control ? { method: 'configure', code } : undefined;
      flags.prompt = () => { throw Object.assign(new Error('PRIVATE native error'), { code, rpcCode: -32602 }); };
      const request = { ...id, requestId: 'once', prompt: 'test', ...(control && { permissionMode: 'workspace-write' }) };
      const before = x.calls.length;
      const { jobId } = await call('delegate_to_dsh', request);
      assert.equal((await jobs.wait(jobId, 5000)).job.state, state, code);
      const result = await reader.result(jobId), status = await reader.status(jobId);
      assert.equal(result.result.error.code, expected);
      assert.equal(status.observationDetails.failureCode, expected);
      assert.doesNotMatch(JSON.stringify({ result, status }), /PRIVATE|rpcCode|native details/);
      assert.equal(x.calls.slice(before).filter(c => c.method === 'session/prompt').length, control ? 0 : 1);
      const count = x.calls.length;
      assert.equal((await call('delegate_to_dsh', request)).jobId, jobId);
      if (state === 'unknown') {
        assert.equal((await call('dsh_session', { ...id, action: 'status' })).state, 'unknown');
        await assert.rejects(call('dsh_session', { ...id, action: 'configure', permissionMode: 'read-only' }), { code: 'CHANNEL_BUSY' });
        await assert.rejects(call('delegate_to_dsh', { ...request, requestId: 'other' }), { code: 'CHANNEL_BUSY' });
      }
      assert.equal(x.calls.length, count);
    }
    const change = { cwd: x.cwd, session: 'manual', action: 'configure', permissionMode: 'workspace-write' };
    flags.controlError = { method: 'configure', code: 'DSH_ACP_CONTROL_MISMATCH' };
    await assert.rejects(call('dsh_session', change), { code: 'DSH_ACP_CONTROL_MISMATCH' });
    const count = x.calls.length;
    await assert.rejects(call('dsh_session', change), { code: 'CHANNEL_BUSY' });
    assert.equal(x.calls.length, count);
  } finally { await jobs.close(); }
});

test('end_turn evidence stays transient and session-local; cancellation and incomplete turns are unchanged', async t => {
  let receipt, answer = '', stopReason = 'end_turn', permission = 'PERMISSION_DENIED';
  const x = await setup(t, {
    subscribe: callback => { receipt = callback; },
    prompt: emit => {
      if (permission) receipt(permission);
      emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } });
      return { stopReason };
    },
  });
  const first = await x.send('denied');
  assert.equal(first.status, 'completed');
  assert.equal(first.stopReason, 'end_turn');
  assert.equal(first.taskFailure, 'PERMISSION_DENIED');
  assert.equal((await x.send('denied')).status, 'unknown');
  answer = 'public report';
  assert.equal((await x.send('report')).taskFailure, undefined);
  answer = ' \n'; permission = undefined;
  assert.equal((await x.send('empty')).taskFailure, 'EMPTY_RESPONSE');
  permission = 'PERMISSION_CANCELLED';
  for (const reason of ['cancelled', 'max_tokens']) {
    stopReason = reason;
    const result = await x.send(reason);
    assert.equal(result.status, reason === 'cancelled' ? 'cancelled' : 'failed');
    assert.equal(result.taskFailure, undefined);
  }
  assert.equal(x.calls.filter(c => c.method === 'session/new').length, 1);
  assert.equal((await x.service.status(x.identity)).state, 'idle');
  assert.doesNotMatch(JSON.stringify((await ledgerEntry(x)).value), /taskFailure|PERMISSION_DENIED|public report/);
});

test('project checks bind the actual mode, allow explicit read-only recovery, and never change native identity', async t => {
  const x = await setup(t, { initialMode: 'workspace-write' });
  const policy = { ...x.config, defaultPermissionMode: 'workspace-write' };
  const checked = [];
  let granted = 0;
  const service = x.create(policy, {
    initialPermissionMode: 'read-only',
    async checkProjectMode(cwd, mode) {
      checked.push([cwd, mode]);
      if (mode !== 'read-only' && granted-- <= 0) throw Object.assign(new Error('denied'), { code: 'PROJECT_ACCESS_DENIED' });
    },
  });
  const id = x.identity, write = { permissionMode: 'workspace-write' }, read = { permissionMode: 'read-only' };
  const send = (requestId, executionConfig) => service.execute({ ...id, backend: 'dsh', requestId, prompt: 'fixture', executionConfig });
  const denied = { code: 'PROJECT_ACCESS_DENIED' };
  assert.equal((await service.status(id)).defaultPermissionMode, 'read-only');
  await assert.rejects(service.configure({ ...id, ...write }), denied);
  await assert.rejects(send('blocked', write), denied);
  assert.equal(x.launched(), 0);
  assert.equal((await send('default')).status, 'completed');
  const first = await service.status(id);
  assert.equal(first.permissionMode, 'read-only');
  assert.equal(first.defaultPermissionMode, 'read-only');
  assert.deepEqual(checked.slice(-2), [[first.cwd, 'read-only'], [first.cwd, 'read-only']]);
  granted = 1; // authorized for configuration, revoked before the prompt
  await assert.rejects(send('revoked', write), denied);
  const state = await service.status(id);
  assert.equal(state.state, 'idle');
  assert.equal(state.permissionMode, 'workspace-write');
  await assert.rejects(send('inherited'), denied);
  await assert.rejects(service.configure({ ...id, model: 'model-b' }), denied);
  assert.equal(x.calls.filter(c => c.method === 'session/prompt').length, 1);
  assert.equal((await send('recover', read)).status, 'completed');
  assert.equal((await service.status(id)).nativeSessionId, first.nativeSessionId);
  await service.dispose();
  // Changing only the adapter default is not a native security hash change.
  const resumed = await x.create(policy).ensure(id);
  assert.equal(resumed.nativeSessionId, first.nativeSessionId);
  assert.equal(resumed.permissionMode, 'read-only');
  assert.equal(resumed.defaultPermissionMode, 'workspace-write');
  assert.throws(() => x.create(policy, { initialPermissionMode: 'danger-full-access' }), { code: 'DSH_ACP_CONFIG_INVALID' });
});

test('revocation blocks ensure/getConfig before create or resume, but status, explicit downgrade and close remain available', async t => {
  const x = await setup(t);
  const policy = { ...x.config, defaultPermissionMode: 'workspace-write' };
  const original = x.create(policy);
  const existing = await original.ensure(x.identity);
  const closing = { ...x.identity, session: 'closing' };
  await original.ensure(closing);
  await original.dispose();
  const service = x.create(policy, { async checkProjectMode(_, mode) {
    if (mode !== 'read-only') throw Object.assign(new Error('PRIVATE'), { code: 'PROJECT_ACCESS_DENIED' });
  } });
  const before = x.calls.length;
  for (const identity of [x.identity, { ...x.identity, session: 'absent' }]) {
    for (const method of ['ensure', 'getConfig']) await assert.rejects(service[method](identity), { code: 'PROJECT_ACCESS_DENIED' });
  }
  const status = await service.status(x.identity);
  assert.equal(status.state, 'idle');
  assert.equal(status.permissionMode, 'workspace-write');
  assert.doesNotMatch(JSON.stringify(status), /PRIVATE/);
  assert.equal(x.calls.length, before);
  const corrected = await service.configure({ ...x.identity, permissionMode: 'read-only' });
  assert.equal(corrected.nativeSessionId, existing.nativeSessionId);
  assert.equal((await service.getConfig(x.identity)).permissionMode, 'read-only');
  assert.equal((await service.close(closing)).state, 'retired');
  assert.equal(x.calls.some(c => c.method === 'session/prompt'), false);
});

test('off must be explicitly approved and advertised; it is not a blank provider default', async t => {
  const flags = {}, x = await setup(t, flags);
  const off = { model:'model-a', reasoningEffort:'off' };
  const input = { ...x.identity, ...off };
  const grant = selection => ({ ...x.config, allowedSelections:[...x.config.allowedSelections, selection] });
  for (const reasoningEffort of ['', '  ']) assert.throws(() => x.create(grant({ ...off, reasoningEffort })), {code:'DSH_ACP_CONFIG_INVALID'});
  const service = x.create(grant(off));
  await assert.rejects(service.configure(input), {code:'DSH_ACP_CONFIG_UNAVAILABLE'});
  const advertised = options('model-a','off');
  advertised[1].options.push({value:'off'});
  flags.setterOverride = advertised;
  const id = { ...x.identity, session:'supported' };
  const original = await service.ensure(id);
  x.states.get(original.nativeSessionId).options[1].options.push({value:'off'});
  assert.deepEqual((await service.configure({...id,...off})).selection,off);
  assert.equal((await service.getConfig(id)).nativeSessionId,original.nativeSessionId);
  assert.equal(x.calls.some(c => c.method === 'session/prompt'),false);
});

test('native Codex requires a guard receipt on bind and immediately before each prompt', async t => {
  const flags = {};
  const x = await setup(t, flags);
  const config = { ...x.config, launch: { ...x.config.launch, control: { permissionModes: x.config.permissionModes, toolGuard: 'codex' } } };
  const service = x.create(config);
  const request = { ...x.identity, backend: 'dsh', requestId: 'test', prompt: 'fixture' };
  await assert.rejects(service.execute(request), { code: 'DSH_ACP_CONTROL_DENIED' });
  flags.responseOverride = { toolGuard: 'codex' };
  const identity = { ...x.identity, session: 'guarded' };
  await service.ensure(identity);
  let gets = 0;
  flags.control = method => { if (method === 'get' && ++gets === 2) delete flags.responseOverride; };
  await assert.rejects(service.execute({ ...request, ...identity }), { code: 'DSH_ACP_CONTROL_DENIED' });
  assert.equal(x.calls.some(call => call.method === 'session/prompt'), false);
  await service.dispose();
  const unguarded = x.create({ ...config, launch: { ...config.launch, control: { permissionModes: x.config.permissionModes } } });
  await assert.rejects(unguarded.ensure(identity), { code: 'DSH_ACP_POLICY_CHANGED' });
});

test('absent close, detached duplicates and retired preflight do not pin another service out', async t => {
  const x = await setup(t);
  await assert.rejects(x.service.close(x.identity), { code: 'DSH_ACP_SESSION_NOT_FOUND' });
  assert.equal(x.launched(), 0);
  const other = x.create();
  const request = { ...x.identity, backend: 'dsh', requestId: 'once', prompt: 'hello' };
  assert.equal((await other.execute(request)).status, 'completed');
  await assert.rejects(x.service.ensure(x.identity), { code: 'DSH_ACP_SESSION_BUSY' });
  await other.dispose();
  assert.equal((await x.service.execute(request)).status, 'unknown');
  await assert.rejects(x.service.execute({ ...request, prompt: 'changed' }), { code: 'DSH_ACP_REQUEST_CONFLICT' });
  assert.equal((await x.create().close(x.identity)).state, 'retired');
  for (const s of [x.service, x.create()]) await assert.rejects(s.ensure(x.identity), { code: 'DSH_ACP_SESSION_RETIRED' });
  assert.equal(x.launched(), 1);
});

test('failed detached read releases the guard and a whole-policy digest cannot replace security metadata', async t => {
  const x = await setup(t); await x.service.ensure(x.identity); await x.service.dispose();
  const { path, value } = await ledgerEntry(x);
  await writeFile(path, '{');
  await assert.rejects(x.create().ensure(x.identity), SyntaxError);
  delete value.securityHash; delete value.providerRoutes; value.policyHash = 'a'.repeat(64);
  await writeFile(path, JSON.stringify(value));
  await assert.rejects(x.create().close(x.identity), { code: 'DSH_ACP_POLICY_CHANGED' });
  assert.equal(x.launched(), 1);
});

test('unconfirmed new and close retain ownership; confirmed process exit still leaves a durable unknown', async t => {
  for (const flags of [{ newError: 'TIMEOUT' }, { closeError: true }]) {
    const x = await setup(t, flags);
    if (flags.closeError) await x.service.ensure(x.identity);
    await assert.rejects(flags.closeError ? x.service.close(x.identity) : x.service.ensure(x.identity), { code: 'DSH_ACP_CONTROL_UNKNOWN' });
    const other = x.create();
    await assert.rejects(other.ensure(x.identity), { code: 'DSH_ACP_SESSION_BUSY' });
    await x.service.dispose();
    await assert.rejects(other.close(x.identity), { code: 'DSH_ACP_OUTCOME_UNKNOWN' });
    assert.equal((await other.status(x.identity)).state, 'unknown');
  }
});

test('unconfirmed process exit fences every owned native session against reclamation', async t => {
  const x = await setup(t, { cleanupError: true });
  await x.service.ensure(x.identity); await x.service.ensure({ ...x.identity, session: 'another' });
  await assert.rejects(x.service.dispose(), { code: 'DSH_ACP_CLEANUP_UNKNOWN' });
  const directory = join(x.root, 'ledger');
  const locks = (await readdir(directory)).filter(name => name.endsWith('.lock'));
  assert.equal(locks.length, 2);
  for (const name of locks) assert.equal(JSON.parse(await readFile(join(directory, name), 'utf8')).fenced, true);
});

test('same revision cannot cross schemas in either direction, including detached retirement', async t => {
  for (const fromV1 of [true, false]) {
    const x = await setup(t);
    const v1 = { ...x.config, schemaVersion: 1, allowedWorkspaces: [x.cwd], launch: { env: { DSH_HOME: join(x.root, 'home'), DSH_AGENTS_HOME: join(x.root, 'agents') } } };
    delete v1.workspacePolicy; delete v1.permissionModes; delete v1.defaultPermissionMode;
    const original = fromV1 ? x.create(v1) : x.service;
    const wrong = fromV1 ? x.service : x.create(v1);
    const first = await original.ensure(x.identity); await original.dispose();
    const { value } = await ledgerEntry(x);
    const count = x.calls.length;
    for (const method of ['ensure', 'getConfig', 'configure', 'close', 'execute']) {
      const input = method === 'execute' ? { ...x.identity, backend: 'dsh', requestId: 'blocked', prompt: 'blocked' } : x.identity;
      await assert.rejects(wrong[method](input), { code: 'DSH_ACP_POLICY_CHANGED' });
    }
    assert.deepEqual((await ledgerEntry(x)).value, value); assert.equal(x.calls.length, count);
    const same = x.create(fromV1 ? v1 : x.config);
    assert.equal((await same.ensure(x.identity)).nativeSessionId, first.nativeSessionId);
    assert.match((await ledgerEntry(x)).value.securityHash, /^[a-f0-9]{64}$/);
  }
});

test('security changes block duplicate admission, resume and retirement without starting or pinning a native client', async t => {
  const x = await setup(t); await x.send('existing'); await x.service.dispose();
  const before = (await ledgerEntry(x)).value;
  for (const patch of [
    { policyRevision: 'different' }, { workspacePolicy: { mode: 'exact', paths: [x.cwd] } }, { promptTimeoutMs: 1000 },
    { permissionModes: [...x.config.permissionModes, 'danger-full-access'] }, { defaultPermissionMode: 'workspace-write' },
    { mcpServers: [{ name: 'another' }] }, { launch: { ...x.config.launch, env: { DSH_HOME: x.root } } },
    { launch: { ...x.config.launch, args: ['--profile', 'another'] } },
    { launch: { ...x.config.launch, control: { permissionModes: ['read-only'] } } },
  ]) {
    const service = x.create({ ...x.config, ...patch });
    await assert.rejects(service.ensure(x.identity), { code: 'DSH_ACP_POLICY_CHANGED' });
    await assert.rejects(service.execute({ ...x.identity, backend: 'dsh', requestId: 'existing', prompt: 'hello' }), { code: 'DSH_ACP_POLICY_CHANGED' });
    await assert.rejects(service.close(x.identity), { code: 'DSH_ACP_POLICY_CHANGED' });
  }
  assert.equal(x.launched(), 1); assert.deepEqual((await ledgerEntry(x)).value, before);
  assert.equal((await x.create().ensure(x.identity)).nativeSessionId, before.nativeSessionId);
});

test('catalog additions, credential rotation and runtime diagnostics preserve identity but changing a pinned endpoint does not', async t => {
  const x = await setup(t);
  const installed = (routes, version) => {
    const path = join(x.root, `patch-${version}.json`);
    return { ...x.config,
      runtime: { mode: 'installed', expectedVersion: version, ...(routes.length ? { providerPatch: { path, sha256: version.repeat(64) } } : {}) },
      launch: { executable: process.execPath, entry: { cliPath: 'cli', profile: 'acp' }, overlay: 'control', providerPatch: routes.length ? path : undefined,
        runtimeVersion: version, versionNote: `diagnostic-${version}`, providerRouteHashes: routes,
        env: { SUB_API_KEY: `FAKE_SECRET_${version}`, APPDATA: `ambient-${version}` } },
    };
  };
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  for (const [routes, version] of [[[], '1'], [[a], '2'], [[a, b], '3']]) {
    const config = installed(routes, version);
    if (routes.length) config.allowedSelections = [...config.allowedSelections, { model: `added-${version}` }];
    const service = x.create(config);
    assert.equal((await service.ensure(x.identity)).nativeSessionId, 'native-1'); await service.dispose();
    assert.doesNotMatch(JSON.stringify((await ledgerEntry(x)).value), /FAKE_SECRET|diagnostic-|ambient-|SUB_API_KEY/);
  }
  for (const routes of [[b], ['c'.repeat(64), b]]) await assert.rejects(x.create(installed(routes, '4')).ensure(x.identity), { code: 'DSH_ACP_POLICY_CHANGED' });
  assert.equal(x.launched(), 3);
  const desktop = installed([a, b], '5');
  desktop.runtime.providerPatch = 'desktop';
  for (const patch of [{ executable: 'other' }, { entry: { ...desktop.launch.entry, cliPath: 'other' } }, { overlay: 'other' }]) {
    const service = x.create({ ...desktop, launch: { ...desktop.launch, ...patch } });
    await assert.rejects(service.ensure(x.identity), { code: 'DSH_ACP_POLICY_CHANGED' });
  }
  const changed = structuredClone(desktop);
  changed.launch.providerRouteHashes = [a, 'c'.repeat(64)];
  const before = await ledgerEntry(x);
  const refused = x.create(changed);
  await assert.rejects(refused.ensure(x.identity), { code: 'DSH_ACP_POLICY_CHANGED' });
  assert.equal(x.launched(), 3);
  assert.deepEqual((await ledgerEntry(x)).value, before.value);
  assert.equal((await x.create(desktop).ensure(x.identity)).nativeSessionId, 'native-1');
});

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
test('first explicit selection bypasses an unavailable default, then switches on the original resumed session', async t => {
  const x = await setup(t);
  const unavailable = { model: 'not-advertised', reasoningEffort: 'low' };
  const policy = { ...x.config, defaultSelection: unavailable, allowedSelections: [...x.config.allowedSelections, unavailable] };
  const service = x.create(policy);
  const first = { ...x.identity, backend: 'dsh', requestId: 'selected', prompt: 'one', executionConfig: { model: 'model-a', reasoningEffort: 'high', permissionMode: 'workspace-write' } };
  assert.equal((await service.execute(first)).status, 'completed');
  const initial = await service.status(x.identity);
  assert.deepEqual(initial.selection, { model: 'model-a', reasoningEffort: 'high' });
  assert.equal(initial.permissionMode, 'workspace-write');
  assert.deepEqual(x.calls.filter(c => c.method === 'session/set_config_option').map(c => c.value), ['high']);
  assert.ok(x.calls.findIndex(c => c.method === 'session/set_config_option') < x.calls.findIndex(c => c.method === 'session/prompt'));
  await service.dispose();
  const resumed = x.create(policy), before = x.calls.length;
  const reordered = { ...first, executionConfig: { permissionMode: 'workspace-write', reasoningEffort: 'high', model: 'model-a' } };
  assert.equal((await resumed.execute(reordered)).status, 'unknown');
  await assert.rejects(resumed.execute({ ...first, executionConfig: { reasoningEffort: 'low' } }), { code: 'DSH_ACP_REQUEST_CONFLICT' });
  assert.equal(x.calls.length, before);
  for (const [requestId, executionConfig, selection] of [
    ['second', { model: 'model-b' }, { model: 'model-b' }],
    ['third', { model: 'model-a', reasoningEffort: 'high' }, { model: 'model-a', reasoningEffort: 'high' }],
    ['fourth', { reasoningEffort: 'low' }, { model: 'model-a', reasoningEffort: 'low' }],
    ['fifth', undefined, { model: 'model-a', reasoningEffort: 'low' }],
  ]) {
    assert.equal((await resumed.execute({ ...first, requestId, executionConfig })).status, 'completed');
    const status = await resumed.status(x.identity);
    assert.deepEqual(status.selection, selection);
    assert.equal(status.permissionMode, 'workspace-write');
    assert.equal(status.nativeSessionId, initial.nativeSessionId);
  }
  assert.equal(x.calls.filter(c => c.method === 'session/new').length, 1);
  assert.equal(x.calls.filter(c => c.method === 'session/resume').length, 1);
  assert.equal(x.calls.filter(c => c.method === 'session/prompt').length, 5);
});
test('unique bare names select native IDs on first turn and switch, retaining same-model effort', async t => {
  const model = '["sub","gpt-6.3-astra"]';
  const x = await setup(t, { options(current = 'model-a', effort) {
    const result = options(current === model ? 'model-a' : current, effort);
    result[0].currentValue = current;
    result[0].options.push({ value: model });
    return result;
  } });
  const selection = { model, reasoningEffort: 'high' };
  const service = x.create({ ...x.config, allowedSelections: [...x.config.allowedSelections,
    selection, { model, reasoningEffort: 'low' }, { model: '["sub","model-b"]' }] });
  const send = (requestId, executionConfig) => service.execute({ ...x.identity, backend: 'dsh', requestId, prompt: 'hello', executionConfig });
  const bare = { model: 'gpt-6.3-astra', reasoningEffort: 'high' };
  await assert.rejects(send('invalid', { ...bare, reasoningEffort: 'off' }), { code: 'DSH_ACP_MODEL_NOT_ALLOWED' });
  assert.equal(x.launched(), 0);
  await send('first', bare);
  assert.deepEqual((await service.status(x.identity)).selection, selection);
  await send('same', { model: bare.model });
  assert.deepEqual((await service.status(x.identity)).selection, selection);
  await send('exact', { model: 'model-b' });
  await send('switch', bare);
  assert.deepEqual(x.calls.filter(c => c.configId === 'model').map(c => c.value), [model, 'model-b', model]);
  assert.deepEqual((await service.status(x.identity)).selection, selection);
});
test('a shared bare name cannot select a provider even when only one matches the effort', async t => {
  const x = await setup(t);
  const service = x.create({ ...x.config, allowedSelections: [...x.config.allowedSelections,
    { model: '["sub","shared"]', reasoningEffort: 'high' }, { model: '["other","shared"]' }] });
  await assert.rejects(service.configure({ ...x.identity, model: 'shared', reasoningEffort: 'high' }), { code: 'DSH_ACP_MODEL_NOT_ALLOWED' });
  assert.equal(x.launched(), 0);
});
test('first-turn invalid selections do not launch a client or mutate the session', async t => {
  const x = await setup(t);
  for (const executionConfig of [{ model: 'outside' }, { reasoningEffort: 'off' }, { model: 'model-b', reasoningEffort: 'high' }, { reasoningEffort: 'other' }])
    await assert.rejects(x.send('bad', { executionConfig }), { code: 'DSH_ACP_MODEL_NOT_ALLOWED' });
  for (const executionConfig of [[], { model: null }, { reasoningEffort: 1 }, { model: 'bad\nchoice' }, { model: 'a'.repeat(257) }])
    await assert.rejects(x.send('bad', { executionConfig }), { code: 'DSH_ACP_INVALID_INPUT' });
  assert.equal(x.launched(), 0);
  assert.equal((await x.service.status(x.identity)).state, 'absent');
  await x.send('ok', { executionConfig: { model: 'model-b' } });
  const count = x.calls.length;
  await assert.rejects(x.send('missing-effort', { executionConfig: { model: 'model-a' } }), { code: 'DSH_ACP_MODEL_NOT_ALLOWED' });
  assert.equal(x.calls.length, count);
});
test('first-turn setter rejection reserves the request; explicit correction cannot replay it', async t => {
  const flags = { rejectEffort: true }, x = await setup(t, flags);
  const extra = { executionConfig: { reasoningEffort: 'high', permissionMode: 'workspace-write' } };
  await assert.rejects(x.send('rejected', extra), { code: 'DSH_ACP_CONFIG_UNAVAILABLE' });
  assert.equal((await x.service.status(x.identity)).state, 'configuration_failed');
  assert.ok(!x.calls.some(c => ['session/prompt', 'control/configure'].includes(c.method)));
  flags.rejectEffort = false;
  await x.service.configure({ ...x.identity, reasoningEffort: 'high' });
  const count = x.calls.length;
  assert.equal((await x.send('rejected', extra)).status, 'unknown');
  assert.equal(x.calls.length, count);
  assert.equal((await x.send('fresh')).status, 'completed');
});
test('uncertain task model change blocks resume, fallback and automatic retries', async t => {
  for (const first of [true, false]) {
    const flags = { setterError: 'DSH_ACP_RPC_ERROR' }, x = await setup(t, flags);
    if (!first) await x.service.ensure(x.identity);
    const extra = { executionConfig: { model: 'model-b' } };
    await assert.rejects(x.send('attempt', extra), { code: 'DSH_ACP_CONTROL_UNKNOWN' });
    await x.service.dispose();
    const next = x.create();
    const count = x.calls.length;
    assert.equal((await next.status(x.identity)).state, 'unknown');
    await assert.rejects(next.ensure(x.identity), { code: 'DSH_ACP_OUTCOME_UNKNOWN' });
    await assert.rejects(next.execute({ ...x.identity, backend: 'dsh', prompt: 'hello', requestId: 'other', ...extra }), { code: 'DSH_ACP_OUTCOME_UNKNOWN' });
    assert.equal(x.calls.length, count);
    assert.ok(!x.calls.some(c => c.method === 'session/prompt'));
  }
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

test('native extensions do not enter the ledger or become model configuration', async t => {
  const extension = { id: 'custom', type: 'boolean', currentValue: true, metadata: 'PRIVATE' };
  const flags = { newOverride: { configOptions: [extension, ...options()] }, setterOverride: [...options('model-a', 'high'), extension, extension] };
  const x = await setup(t, flags);
  const configured = await x.service.configure({ ...x.identity, reasoningEffort: 'high' });
  const state = x.states.get(configured.nativeSessionId);
  state.options.push({ id: 'other', type: 'range' });
  const result = await x.service.getConfig(x.identity);
  assert.equal(result.configRevision, configured.configRevision);
  assert.deepEqual(result.configOptions.map(x => x.id), ['model', 'reasoning_effort']);
  assert.equal((await x.send('extensions')).status, 'completed');
  assert.doesNotMatch(JSON.stringify((await ledgerEntry(x)).value), /PRIVATE|custom|other/);
});

test('consumed options remain unique, typed and bounded despite extensions', async t => {
  const x = await setup(t);
  const original = await x.service.ensure(x.identity);
  const state = x.states.get(original.nativeSessionId);
  const [model, effort] = options();
  for (const invalid of [[model, model], [model, effort, effort], [{ ...model, currentValue: 1 }, effort],
    [model, { ...effort, type: 'boolean' }], [model, effort, ...Array(31).fill({ id: 'other' })]]) {
    state.options = invalid;
    await assert.rejects(x.service.getConfig(x.identity), { code: 'DSH_ACP_CONFIG_INVALID' });
  }
  assert.equal(x.calls.some(c => c.method === 'session/prompt'), false);
});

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
  assert.equal((await ledgerEntry(x, '.lock')).value.fenced, true);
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

async function healthSetup(t, flags = {}) {
  const x = await setup(t, flags), checks = [], invalidations = [];
  const create = (trustedConfig = x.config) => x.create(trustedConfig, {
    preparePrompt: withAccessGuidance,
    async checkProjectMode(cwd, mode) {
      if (flags.revoked && mode === 'workspace-write') throw Object.assign(new Error('denied'), { code: 'PROJECT_ACCESS_DENIED' });
    },
    workspaceHealth: {
      async check(input) {
        checks.push({ cwd: input.cwd, nativeSessionId: input.nativeSessionId, refresh: input.refresh });
        return flags.check ? flags.check(input) : input.run();
      },
      async invalidate(input) { invalidations.push(input); await flags.invalidate?.(); },
    },
  });
  const service = create(), id = x.identity, write = { permissionMode: 'workspace-write' };
  const request = (requestId, executionConfig) => ({ ...id, backend: 'dsh', requestId, prompt: 'test', executionConfig });
  const methods = () => x.calls.map(c => c.method);
  return { ...x, create, service, id, write, request, checks, invalidations, methods };
}

test('review after reconnect requires live read-only confirmation on the original write session', async t => {
  for (const drift of [false, true]) {
    const flags = {}, x = await healthSetup(t, flags);
    const { nativeSessionId } = await x.service.configure({ ...x.id, ...x.write });
    await x.service.dispose();
    flags.revoked = true;
    // Drift after the successful setter readback, just before the final check.
    if (drift) flags.subscribe = () => Object.assign(x.states.get(nativeSessionId), nativePolicy('workspace-write'));
    const resumed = x.create();
    const review = resumed.execute(x.request('review', { permissionMode: 'read-only' }));
    if (drift) {
      await assert.rejects(review, { code: 'DSH_ACP_CONFIGURATION_MISMATCH' });
      assert.equal(x.methods().includes('session/prompt'), false);
    } else {
      assert.equal((await review).status, 'completed');
      const prompt = x.calls.at(-1);
      assert.equal(prompt.method, 'session/prompt');
      assert.equal(prompt.sessionId, nativeSessionId);
      assert.match(prompt.prompt[0].text, /read-only[\s\S]*\n\ntest$/i);
      assert.equal((await resumed.status(x.id)).permissionMode, 'read-only');
    }
    assert.deepEqual(x.calls.filter(c => c.method === 'control/configure').map(c => c.permissionMode), ['workspace-write', 'read-only']);
    assert.equal(x.methods().filter(method => method === 'session/new').length, 1);
    assert.equal(x.checks.length, 0);
  }
});

test('collab_access observes only a warm matching idle write session without RPC or ledger changes', async t => {
  const flags = {}, x = await setup(t, flags);
  const health = createWorkspaceHealth({
    caller: 'codex', policyHash: 'test', launch: x.config.launch,
    verifyPolicy: async () => {}, identity: async id => [id.cwd, 'grant'],
  });
  const create = () => x.create(x.config, { checkProjectMode: async () => {}, workspaceHealth: health });
  const service = create(), id = { cwd: x.cwd, namespace: 'codex', session: 'cdx-task' };
  const read = async (session, adapter = service) => (await queryAccess('codex', 'collab_access',
    { cwd: x.cwd, backend: 'dsh', ...(session && { session }) }, {
      projectAccess: async () => ({ cwd: x.cwd, develop: true }),
      native: async () => ({ accessModes: async () => ['workspace-write'], health: adapter.health }),
    })).workspaceHealth;
  assert.equal((await read('task')).status, 'unchecked');
  assert.equal(x.launched(), 0);
  assert.deepEqual(await readdir(x.root), ['project']);
  const write = { ...id, permissionMode: 'workspace-write' };
  await service.configure(write);
  const result = await service.probe(id);
  assert.deepEqual((await readdir(x.root)).sort(), ['ledger', 'project']);
  const count = x.calls.length, before = await ledgerEntry(x);
  assert.deepEqual(await read('task'), { ...result, cached: true });
  assert.equal((await read()).status, 'unchecked');
  assert.equal((await read('other')).status, 'unchecked');
  assert.equal((await read('task', create())).status, 'unchecked');
  assert.equal(x.launched(), 1);
  assert.equal(x.calls.length, count);
  assert.deepEqual(await ledgerEntry(x), before);
  const storedRead = health.read, started = Promise.withResolvers(), release = Promise.withResolvers();
  health.read = async (...args) => {
    const evidence = await storedRead(...args);
    started.resolve(); await release.promise;
    return evidence;
  };
  const observed = read('task');
  await started.promise;
  await service.configure({ ...id, permissionMode: 'read-only' });
  release.resolve();
  assert.equal((await observed).status, 'unchecked');
  assert.equal((await read('task')).status, 'unchecked');
  await service.configure(write);
  assert.equal((await read('task')).status, 'unchecked');
  await service.probe(id);
  assert.equal((await read('task')).status, 'healthy');
  await service.close(id);
  assert.equal((await read('task')).status, 'unchecked');
  const other = { ...write, session: 'cdx-other' };
  await service.configure(other);
  await service.probe({ ...id, session: other.session });
  flags.closed = true;
  assert.equal((await read('other')).status, 'unchecked');
});

test('command health is diagnostic only for explicit, inherited and resumed writes', async t => {
  const flags = {}, x = await healthSetup(t, flags), { service, request, id, write } = x;
  const { nativeSessionId } = await service.configure({ ...id, ...write });
  flags.probe = () => ({ status: 'permission-blocked', code: 'WINDOWS_WORKSPACE_GRANT_DENIED' });
  assert.equal((await service.probe(id)).status, 'permission-blocked');
  const turn = request('first', write);
  const result = await service.execute(turn);
  assert.equal(result.status, 'completed');
  assert.equal(result.workspaceHealth, undefined);
  const count = x.calls.length;
  assert.equal((await service.execute(turn)).status, 'unknown');
  await assert.rejects(service.execute({ ...turn, prompt: 'changed' }), { code: 'DSH_ACP_REQUEST_CONFLICT' });
  assert.equal(x.calls.length, count);
  assert.equal((await service.execute(request('inherited'))).status, 'completed');
  await service.dispose();
  const resumed = x.create();
  assert.equal((await resumed.execute(request('after-restart'))).status, 'completed');
  assert.equal((await resumed.execute(request('read', { permissionMode: 'read-only' }))).status, 'completed');
  assert.equal(x.checks.length, 1);
  assert.deepEqual(x.calls.filter(c => c.method === 'session/prompt').map(c => c.sessionId), Array(4).fill(nativeSessionId));
});

test('admission: recheck grant, live identity, permission and selection before submission', async t => {
  for (const change of ['grant', 'identity', 'permission', 'selection']) {
    const flags = {}, x = await healthSetup(t, flags), { service, id, request, write } = x;
    const input = request(change, write);
    flags.subscribe = () => {
      if (change === 'grant') flags.revoked = true;
      if (change === 'identity') flags.responseOverride = { sessionId: 'another-native' };
      if (change === 'permission') Object.assign(x.states.get('native-1'), nativePolicy('read-only'));
      if (change === 'selection') x.states.get('native-1').options = options('model-b');
    };
    if (change === 'identity') {
      const result = await service.execute(input);
      assert.equal(result.status, 'unknown'); assert.equal(result.workspaceHealth, undefined);
    } else await assert.rejects(service.execute(input), e => e.code === (change === 'grant' ? 'PROJECT_ACCESS_DENIED' : 'DSH_ACP_CONFIGURATION_MISMATCH'));
    assert.equal((await service.status(id)).state, change === 'grant' ? 'idle' : change === 'identity' ? 'unknown' : 'configuration_failed');
    assert.equal((await service.execute(input)).status, 'unknown');
    assert.equal(x.methods().includes('session/prompt'), false);
  }
});

test('admission: reserve inherited requests before a failing first get, including across explicit repair', async t => {
  const flags = {}, x = await healthSetup(t, flags), { service, id, request, write } = x;
  await service.configure({ ...id, ...write });
  flags.controlError = { method: 'get', code: 'DSH_ACP_CONTROL_DENIED' };
  await assert.rejects(service.execute(request('reserved')), { code: 'DSH_ACP_CONTROL_DENIED' });
  delete flags.controlError;
  await service.configure({ ...id, ...write });
  assert.equal((await service.execute(request('reserved'))).status, 'unknown');
  assert.equal(x.checks.length, 0); assert.equal(x.methods().includes('session/prompt'), false);
});

test('manual probe: coordinator errors cannot grant access or trigger a prompt', async t => {
  const flags = {}, x = await healthSetup(t, flags);
  await x.service.configure({ ...x.id, ...x.write });
  for (const code of ['PROJECT_ACCESS_DENIED', 'CONFIGURATION_MISMATCH']) {
    flags.check = () => { throw Object.assign(new Error('policy changed'), { code }); };
    await assert.rejects(x.service.probe(x.id), { code });
  }
  flags.check = () => { throw Object.assign(new Error('probe'), { code: 'WORKSPACE_PROBE_FAILED' }); };
  assert.equal((await x.service.probe(x.id)).status, 'runtime-error');
  assert.equal((await x.service.status(x.id)).state, 'idle');
  assert.equal(x.methods().includes('session/prompt'), false);
  assert.equal(x.methods().includes('control/probe'), false);
});

test('manual probe: abort before control, deny missing grants, and refresh after native drift correction', async t => {
  const controller = new AbortController(), flags = {}, x = await healthSetup(t, flags);
  const initial = await x.service.configure({ ...x.id, ...x.write });
  flags.check = ({ run }) => { controller.abort(); return run(); };
  await assert.rejects(x.service.probe(x.id, { signal: controller.signal }), { code: 'ABORTED' });
  assert.equal(x.methods().includes('control/probe'), false);
  assert.equal((await x.service.status(x.id)).state, 'idle');
  delete flags.check;
  Object.assign(x.states.get(initial.nativeSessionId), nativePolicy('read-only'));
  await assert.rejects(x.service.probe(x.id), { code: 'DSH_ACP_CONFIGURATION_MISMATCH' });
  await x.service.configure({ ...x.id, ...x.write });
  assert.equal((await x.service.probe(x.id)).status, 'healthy');
  assert.equal(x.checks.at(-1).refresh, true);
  const other = await setup(t);
  await assert.rejects(other.service.probe(other.identity), { code: 'PROJECT_ACCESS_UNSUPPORTED' });
  assert.throws(() => other.create(other.config, { workspaceHealth: { check() {}, invalidate() {} } }), { code: 'DSH_ACP_CONFIG_INVALID' });
  assert.equal(other.launched(), 0);
});

test('admission: lock excludes competing calls, and both cancellation paths stop before submission', async t => {
  for (const local of [true, false]) {
    const controller = new AbortController(), entered = Promise.withResolvers(), release = Promise.withResolvers();
    const flags = { subscribe() { flags.control = async () => { entered.resolve(); await release.promise; }; } };
    const x = await healthSetup(t, flags);
    const pending = x.service.execute(x.request('cancel', x.write), { signal: controller.signal });
    await entered.promise;
    await assert.rejects(x.service.probe(x.id), { code: 'DSH_ACP_SESSION_BUSY' });
    await assert.rejects(x.service.configure({ ...x.id, ...x.write }), { code: 'DSH_ACP_SESSION_BUSY' });
    if (local) await x.service.cancel(x.id); else controller.abort();
    release.resolve();
    assert.equal((await pending).status, 'cancelled');
    assert.equal((await x.service.status(x.id)).state, 'idle');
    assert.equal(x.methods().includes('session/prompt'), false);
    assert.equal((await x.service.execute(x.request('cancel', x.write))).status, 'unknown');
  }
});

test('manual probe: ambiguous control outranks concurrent cancellation and fences the session', async t => {
  for (const code of ['TIMEOUT', 'DSH_ACP_DISCONNECTED', 'DSH_ACP_CONTROL_UNKNOWN', undefined]) {
    const controller = new AbortController();
    const x = await healthSetup(t, { probe() {
      controller.abort();
      if (code) throw Object.assign(new Error('PRIVATE'), { code });
      return { status: 'unknown', code: 'WORKSPACE_PROBE_UNKNOWN' };
    } });
    await x.service.configure({ ...x.id, ...x.write });
    const result = await x.service.probe(x.id, { signal: controller.signal });
    assert.deepEqual(result, { status: 'unknown', code: 'WORKSPACE_PROBE_UNKNOWN' });
    assert.equal((await x.service.status(x.id)).state, 'unknown');
    await assert.rejects(x.service.probe(x.id), { code: 'DSH_ACP_OUTCOME_UNKNOWN' });
    assert.equal(x.methods().at(-1), 'control/probe');
  }
});

test('ambiguous probe or write readback fences the original session', async t => {
  for (const code of ['DSH_ACP_CONTROL_MISMATCH', 'DSH_ACP_CONTROL_UNKNOWN']) {
    for (const manual of [true, false]) {
      const flags = {}, x = await healthSetup(t, flags);
      await x.service.configure({ ...x.id, ...x.write });
      if (manual) flags.controlError = { method: 'probe', code };
      else flags.subscribe = () => { flags.controlError = { method: 'get', code }; };
      const outcome = manual ? await x.service.probe(x.id) : await x.service.execute(x.request('fenced'));
      assert.equal(outcome.status, 'unknown');
      assert.equal((await x.service.status(x.id)).state, 'unknown');
      await assert.rejects(x.service.probe(x.id), { code: 'DSH_ACP_OUTCOME_UNKNOWN' });
      assert.equal(x.methods().at(-1), manual ? 'control/probe' : 'control/get');
      assert.equal(x.methods().includes('session/prompt'), false);
    }
  }
});

test('manual probe: existing granted idle write only, refresh exact resume without configure, prompt or new session', async t => {
  const flags = {}, x = await healthSetup(t, flags), { service, id, write } = x;
  await assert.rejects(service.probe(id), { code: 'DSH_ACP_SESSION_NOT_FOUND' });
  await assert.rejects(service.probe({ ...id, ...write }), { code: 'DSH_ACP_INVALID_INPUT' });
  await assert.rejects(x.create().probe(id, { signal: AbortSignal.abort() }), { code: 'ABORTED' });
  assert.equal(x.launched(), 0);
  const first = await service.ensure(id);
  await assert.rejects(service.probe(id), { code: 'DSH_ACP_POLICY_DENIED' });
  await service.configure({ ...id, ...write }); await service.dispose();
  const resumed = x.create(), count = x.calls.length;
  flags.revoked = true;
  await assert.rejects(resumed.probe(id), { code: 'PROJECT_ACCESS_DENIED' });
  assert.equal(x.calls.length, count);
  flags.revoked = false;
  assert.deepEqual(await resumed.probe(id), { status: 'healthy' });
  flags.probe = () => ({ status: 'permission-blocked' });
  assert.deepEqual(await resumed.probe(id), { status: 'permission-blocked', code: 'WINDOWS_WORKSPACE_GRANT_DENIED' });
  flags.probe = () => { flags.revoked = true; return { status: 'healthy' }; };
  await assert.rejects(resumed.probe(id), { code: 'PROJECT_ACCESS_DENIED' });
  assert.equal((await resumed.status(id)).state, 'idle');
  flags.revoked = false; flags.probe = () => ({ status: 'unknown' });
  assert.equal((await resumed.probe(id)).status, 'unknown');
  assert.equal((await resumed.status(id)).state, 'unknown');
  assert.equal(x.checks.length, 4);
  assert.ok(x.checks.every(c => c.refresh && c.cwd === first.cwd));
  assert.ok(x.calls.slice(count).every(c => c.sessionId === first.nativeSessionId && ['session/resume', 'control/bind', 'control/get', 'control/probe'].includes(c.method)));
});

test('manual probe: cold resume with MCP declarations is refused before native resume, while warm probe remains allowed', async t => {
  const flags = {}, x = await healthSetup(t, flags);
  const config = { ...x.config, mcpServers: [{ name: 'project-tools', command: 'fixture' }] };
  const cold = x.create(config);
  await cold.execute(x.request('seed', x.write));
  const nativeSessionId = (await cold.status(x.id)).nativeSessionId;
  assert.deepEqual(await cold.probe(x.id), { status: 'healthy' });
  await cold.dispose();
  const calls = x.calls.length, resumed = x.create(config);
  await assert.rejects(resumed.probe(x.id), { code: 'PROJECT_ACCESS_UNSUPPORTED' }, `cold probe should refuse MCP; calls=${JSON.stringify(x.calls)}`);
  assert.equal(x.calls.length, calls);
  assert.equal((await resumed.status(x.id)).state, 'idle');
  assert.equal(x.calls.filter(c => c.method === 'session/resume').length, 0);
  assert.equal(x.calls.filter(c => c.method === 'control/probe').at(-1).sessionId, nativeSessionId);
  assert.equal(nativeSessionId, 'native-1');
});

test('actual Windows command denials retain submission evidence and invalidate health', async t => {
  for (const ending of ['end_turn', 'max_tokens', 'cancelled', 'disconnect']) {
    const flags = {}, x = await healthSetup(t, flags);
    const { cwd } = await x.service.authorize(x.id);
    flags.prompt = emit => {
      if (process.platform === 'win32') {
        const text = `Error: sandbox-local: windows-acl workspace grant failed: Win32Error: SetNamedSecurityInfoW failed (Win32 5): grantWrite(${cwd}). The command did not run; PRIVATE`;
        emit({ sessionUpdate: 'tool_call', title: 'pwsh', kind: 'other', status: 'in_progress', toolCallId: 'one' });
        emit({ sessionUpdate: 'tool_call_update', toolCallId: 'one', status: 'failed', content: [{ type: 'content', content: { type: 'text', text } }] });
      }
      emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'report' } });
      if (ending === 'disconnect') throw new Error('PRIVATE');
      return { stopReason: ending };
    };
    flags.invalidate = () => { throw new Error('PRIVATE'); };
    const result = await x.service.execute(x.request(ending, x.write));
    assert.equal(result.status, { end_turn: 'completed', max_tokens: 'failed', cancelled: 'cancelled', disconnect: 'unknown' }[ending]);
    if (ending === 'end_turn') assert.equal(result.answer, 'report');
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
    if (process.platform === 'win32') {
      assert.equal(result.workspaceHealth.promptSubmitted, true);
      assert.equal(result.workspaceHealth.status, 'permission-blocked');
      assert.equal(result.workspaceHealth.code, 'WINDOWS_WORKSPACE_GRANT_DENIED');
      assert.deepEqual(x.invalidations, [{ cwd, nativeSessionId: (await x.service.status(x.id)).nativeSessionId }]);
      if (ending === 'end_turn') {
        delete flags.prompt;
        await x.service.execute(x.request('after-store-fault'));
        assert.equal(x.checks.length, 0);
      }
    } else assert.equal(result.workspaceHealth, undefined);
  }
});

for(const caller of ['codex','antigravity'])test(caller+' → native DSH: same identity, admission failure and lost terminal',async t=>{
  const flags={}, x=await setup(t,flags);
  let native=x.service;
  const jobs=createCollaborationService({root:join(x.root,'jobs'),trustedContext:{sourceBackend:caller,transport:'acp'},
    execute:(request,context)=>native.execute({...request,...(caller==='codex' && {namespace:caller})},context)});
  const call=createNativeDshTools({caller,native:()=>native,service:()=>jobs});
  const run=async(requestId,access='read')=>{
    const {jobId}=await call('delegate_to_dsh',{...x.identity,requestId,access,prompt:requestId});
    return (await jobs.wait(jobId,5000)).job.state;
  };
  const prompts=()=>x.calls.filter(c=>c.method==='session/prompt');
  try{
    assert.equal(await run('first'),'completed');
    const id=prompts()[0].sessionId;
    await native.dispose();
    native=x.create();
    flags.startupFailure=true;
    assert.equal(await run('before'),'failed');
    assert.equal(prompts().length,1);
    flags.startupFailure=false;
    for(const [access,mode] of [['develop','workspace-write'],['read','read-only']]){
      assert.equal(await run(access,access),'completed');
      assert.equal(x.states.get(id).permissionMode,mode);
      const saved=(await ledgerEntry(x)).value;
      assert.equal(saved.nativeSessionId,id);
      assert.equal(saved.state,'idle');
      assert.equal(saved.permission.permissionMode,mode);
    }
    flags.prompt=()=>{throw Object.assign(Error('lost terminal'),{code:'DSH_ACP_DISCONNECTED'});};
    assert.equal(await run('uncertain'),'unknown');
    assert.equal((await ledgerEntry(x)).value.state,'unknown');
    const count=x.calls.length;
    for(const action of ['ensure','configure','close'])await assert.rejects(call('dsh_session',{
      ...x.identity,action,...(action==='configure' && {model:'model-a'})}),{code:'CHANNEL_BUSY'});
    await assert.rejects(run('blocked'),{code:'CHANNEL_BUSY'});
    assert.equal(x.calls.length,count);
    assert.equal(x.states.size,1);
    assert.deepEqual(prompts().map(p=>p.sessionId),[id,id,id,id]);
  }finally{await jobs.close();}
});
