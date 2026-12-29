import test from 'node:test';
import assert from 'node:assert/strict';
import { createCreationAdapter, CREATED_SESSION_PREFIX, isNativeCreationPreset } from './creation-adapter.mjs';

const baseModel = { provider: 'fixture', model: 'small' };
function harness({ fallback = false, missing = false } = {}) {
  const handlers = new Map(), agents = new Map(), records = new Map(); let created = 0, catalogWait;
  const grant = { grantId: 'grant-a', hostInstanceId: 'host-a', workspaceId: 'ws-a', workspacePath: 'C:\\safe-work', agentPreset: 'standard', sandboxMode: 'workspace-write', approvalPolicy: 'never', allowedTools: ['read', 'pwsh'], models: [baseModel, { provider: 'fixture', model: 'other', reasoningEffort: 'high' }], expiresAt: 10000 };
  const candidate = `${CREATED_SESSION_PREFIX}one`;
  const record = { operationId: 'op-a', candidateSessionId: candidate, state: 'invoking', active: true, grant, model: baseModel };
  records.set(candidate, record);
  const workspace = { path: grant.workspacePath, sessionIds: [] };
  function emit(name, ...args) { for (const fn of handlers.get(name) ?? []) fn(...args); }
  async function serial(name, ...args) { for (const fn of handlers.get(name) ?? []) await fn(...args); }
  const ctx = {
    on(name, fn, options) { const list = handlers.get(name) ?? []; options?.prepend ? list.unshift(fn) : list.push(fn); handlers.set(name, list); return () => { const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1); }; },
    agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    agentPresets: { presetForSession: session => session.header.agentPreset, inspectCompositions: () => [{ id: grant.agentPreset, modules: [{ moduleName: '@deepseek-ai/dsh-tool-registry-native' }], leakedServices: [] }] },
    workspaceRegistry: { get: id => id === grant.workspaceId ? workspace : undefined },
    shell: { sandboxMode: 'danger-full-access' },
    sandboxPolicy: { resolve: ({ session }) => ({ mode: session.sandbox, workspaceRoot: session.header.cwd, additionalWritableRoots: session.extraRoots ?? [] }) },
    llm: { async resolveCallConfig() {} },
    modelController: {
      async catalog() { if (catalogWait) await catalogWait; return { groups: [{ id: 'fixture', models: [{ id: 'small' }, { id: 'other', reasoning: { efforts: [{ id: 'high' }] } }] }] }; },
    },
    sessionController: {
      async create(request) {
        created++;
        const id = fallback ? 'native-minted-other' : request.sessionId;
        const agent = makeAgent(id); agents.set(id, agent);
        try { await serial('agent/created', { agent, source: 'startup' }); } catch (error) { agents.delete(id); throw error; }
        workspace.sessionIds.push(id); return { sessionId: id, agentPreset: request.agentPreset };
      },
    },
  };
  function makeAgent(id) {
    let selected; let maintenance = false;
    const session = { id, header: { cwd: grant.workspacePath, agentPreset: grant.agentPreset }, sandbox: 'danger-full-access', approval: 'never', append(type, data) { if (type === 'sandbox/mode') this.sandbox = data.mode; if (type === 'approval/policy') this.approval = data.policy; emit('session/event', session, { type, data }); } };
    const agent = { id, session, status: 'idle', guards: [], masks: [], ctx: { on: (name, fn, options) => ctx.on(name, (payload, next) => payload.agent === agent ? fn(payload, next) : next(), options), shell: { sandboxMode: 'danger-full-access' }, tools: {
      setRoot(root) { if (agent.root) throw new Error('Only one tool root may be selected in each scope'); agent.root = root; return () => {}; },
      restrict(mask) { agent.masks.push(mask); return () => {}; },
      guard(fn) { agent.guards.push(fn); return () => {}; },
    } }, model: { current: () => selected, select(value) { selected = { ...value }; } }, async runMaintenance(task) {
      if (maintenance || this.status !== 'idle') throw Object.assign(new Error('busy'), { code: 'BUSY' });
      maintenance = true; try { return await task(new AbortController().signal); } finally { maintenance = false; }
    } };
    return agent;
  }
  if (missing) delete ctx.sandboxPolicy;
  const adapter = () => createCreationAdapter({ ctx, createNativeRoot: () => ({ get() {}, getAll() { return []; } }), lookupCreation: id => records.get(id), clock: () => 1000, setSandboxMode: (s, mode) => s.append('sandbox/mode', { mode }), setApprovalPolicy: (s, policy) => s.append('approval/policy', { policy }) });
  async function pre(agent, selected = agent.model.current()) { const list = handlers.get('agent/pre-step') ?? []; const next = i => i === list.length ? Promise.resolve({ kind: 'enter', messages: [] }) : list[i]({ agent, modelSelection: selected }, () => next(i + 1)); return next(0); }
  return { ctx, grant, record, candidate, agents, records, workspace, adapter, makeAgent, pre, get created() { return created; }, setCatalogWait(value) { catalogWait = value; } };
}
async function provision(h, adapter = h.adapter()) { const result = await adapter.provision({ operationId: 'op-a', candidateSessionId: h.candidate, grant: h.grant, model: baseModel }); return { adapter, result, agent: h.agents.get(h.candidate) }; }

test('pins before publication, creates once, returns actual identity and never prompts or changes defaults', async () => {
  const h = harness(); const { adapter, result, agent } = await provision(h);
  assert.equal(result.sessionId, h.candidate); assert.equal(h.created, 1);
  assert.equal(agent.session.sandbox, 'workspace-write'); assert.equal(agent.session.approval, 'never');
  assert.deepEqual(agent.masks, [{ allow: ['read', 'pwsh'] }]);
  assert.equal((await h.pre(agent)).kind, 'reject');
  h.record.state = 'ready'; assert.equal((await h.pre(agent)).kind, 'enter');
  assert.deepEqual(adapter.getModel({ grant: h.grant, sessionId: h.candidate }).selected, baseModel);
  await assert.rejects(provision(h, adapter), { code: 'CREATION_ALREADY_ATTEMPTED' });
  assert.equal(h.created, 1);
});
test('reload keeps inactive surviving Agents denied without selecting a duplicate root', async () => {
  const h = harness(); const { adapter, agent } = await provision(h); h.record.state = 'ready';
  const root = agent.root;
  await adapter.dispose(); h.record.active = false;
  const reloaded = h.adapter();
  assert.equal(agent.root, root);
  assert.equal((await h.pre(agent)).kind, 'reject');
  assert.equal(typeof agent.guards.at(-1)({ agent, name: 'read', arguments: {} }), 'string');
  assert.throws(() => reloaded.getModel({ grant: h.grant, sessionId: h.candidate }), { code: 'GRANT_SCOPE_MISMATCH' });
  await reloaded.dispose();
});
test('rehydrated inactive Agents receive deny guards without installing a root', async () => {
  const h = harness(); h.record.active = false; h.record.state = 'ready';
  const agent = h.makeAgent(h.candidate); h.agents.set(agent.id, agent);
  const adapter = h.adapter();
  assert.equal(agent.root, undefined); assert.equal((await h.pre(agent)).kind, 'reject');
  assert.equal(typeof agent.guards.at(-1)({ agent, name: 'read', arguments: {} }), 'string');
  await adapter.dispose();
});
test('guard rejects ungranted/scoped mutators and one-shot escalation; permits approved shell', async () => {
  const h = harness(); const { agent } = await provision(h); h.record.state = 'ready';
  const guard = agent.guards[0];
  assert.equal(guard({ agent, name: 'pwsh', arguments: { command: 'test' } }), undefined);
  for (const name of ['plugin_manager', 'mcp_mutator', 'write', 'permissions']) assert.equal(typeof guard({ agent, name, arguments: {} }), 'string');
  assert.equal(typeof guard({ agent, name: 'pwsh', arguments: { sandbox_permissions: 'danger-full-access' } }), 'string');
  h.record.active = false; assert.equal(typeof guard({ agent, name: 'read', arguments: {} }), 'string');
});
test('unknown policy, missing required capability and model allowlist fail before create', async () => {
  assert.throws(() => harness({ missing: true }).adapter(), { code: 'CREATION_UNAVAILABLE' });
  const h = harness(); const a = h.adapter(); h.grant.allowedTools.push('plugin_manager');
  await assert.rejects(provision(h, a), { code: 'CREATION_POLICY_INVALID' }); assert.equal(h.created, 0);
  const j = harness(); await assert.rejects(j.adapter().provision({ operationId: 'op-a', candidateSessionId: j.candidate, grant: j.grant, model: { provider: 'fixture', model: 'not-granted' } }), { code: 'MODEL_NOT_ALLOWED' }); assert.equal(j.created, 0);
});
test('provision rechecks target registrations before native create and releases the revision', async () => {
  const h = harness(), key = {}, reads = []; let disposed = 0;
  h.ctx.agentPresets.acquireScope = async id => { assert.equal(id, 'standard'); return { key, async [Symbol.asyncDispose]() { disposed++; } }; };
  h.ctx.tools = { getAll(scope) { reads.push(scope); return [{ name: 'read' }]; } };
  await assert.rejects(provision(h), { code: 'CREATION_POLICY_CHANGED' });
  assert.equal(reads.length, 1); assert.equal(reads[0], key); assert.equal(disposed, 1); assert.equal(h.created, 0);
});
test('controller fallback is quarantined before Agent publication', async () => {
  const h = harness({ fallback: true }); await assert.rejects(provision(h), { code: 'CREATION_ID_CHANGED' });
  assert.equal(h.agents.size, 0); assert.equal(h.created, 1);
});
test('idle maintenance prevents step-preparation race and checks revocation after async validation', async () => {
  const h = harness(); const { adapter, agent } = await provision(h); h.record.state = 'ready';
  agent.status = 'running'; await assert.rejects(adapter.setModel({ grant: h.grant, sessionId: h.candidate, model: baseModel }), { code: 'BUSY' });
  agent.status = 'idle'; let release; h.setCatalogWait(new Promise(r => { release = r; }));
  const switching = adapter.setModel({ grant: h.grant, sessionId: h.candidate, model: h.grant.models[1] });
  await Promise.resolve(); await Promise.resolve();
  h.record.active = false; release(); await assert.rejects(switching, { code: 'GRANT_SCOPE_MISMATCH' });
  assert.deepEqual(agent.model.current(), baseModel);
});
test('model updates use exact allowed effort and never accept provider fallback', async () => {
  const h = harness(); const { adapter, agent } = await provision(h); h.record.state = 'ready';
  await assert.rejects(adapter.setModel({ grant: h.grant, sessionId: h.candidate, model: { ...baseModel, reasoningEffort: 'low' } }), { code: 'MODEL_NOT_ALLOWED' });
  assert.deepEqual(agent.model.current(), baseModel);
  const result = await adapter.setModel({ grant: h.grant, sessionId: h.candidate, model: h.grant.models[1] });
  assert.deepEqual(result.selected, h.grant.models[1]); assert.deepEqual(agent.model.current(), h.grant.models[1]);
  await assert.rejects(adapter.setModel({ grant: h.grant, sessionId: h.candidate, model: { provider: 'fixture', model: 'other' } }), { code: 'MODEL_NOT_ALLOWED' });
});
test('real adapter permits same-model low to high and a second model within exact snapshot', async () => {
  const h = harness(), low = { ...baseModel, reasoningEffort: 'low' }, high = { ...baseModel, reasoningEffort: 'high' };
  const second = h.grant.models[1];
  h.grant.models = [baseModel, low, high, second]; h.record.model = low;
  const efforts = [{ id: 'low' }, { id: 'high' }];
  h.ctx.modelController.catalog = async () => ({ groups: [{ id: 'fixture', models: [{ id: 'small', reasoning: { efforts } }, { id: 'other', reasoning: { efforts: [{ id: 'high' }] } }] }] });
  const adapter = h.adapter();
  await adapter.provision({ operationId: 'op-a', candidateSessionId: h.candidate, grant: h.grant, model: low });
  h.record.state = 'ready'; const agent = h.agents.get(h.candidate);
  assert.deepEqual(agent.model.current(), low);
  for (const model of [high, second, low, baseModel]) {
    const result = await adapter.setModel({ grant: h.grant, sessionId: h.candidate, model });
    assert.deepEqual(result.selected, model);
    assert.deepEqual(adapter.getModel({ grant: h.grant, sessionId: h.candidate }).selected, model);
    assert.equal((await h.pre(agent)).kind, 'enter');
  }
  efforts.push({ id: 'new-effort' });
  const newEffort = { ...baseModel, reasoningEffort: 'new-effort' };
  await assert.rejects(adapter.setModel({ grant: h.grant, sessionId: h.candidate, model: newEffort }), { code: 'MODEL_NOT_ALLOWED' });
  assert.equal((await h.pre(agent, newEffort)).kind, 'reject');
  assert.equal((await h.pre(agent, { provider: 'fixture', model: 'not-granted' })).kind, 'reject');
  assert.deepEqual(agent.model.current(), baseModel);
  await adapter.dispose();
});
test('durable scope survives restart; orphan prefix and changed permission stay fail closed', async () => {
  const h = harness(); const orphan = h.makeAgent(`${CREATED_SESSION_PREFIX}orphan`); h.agents.set(orphan.id, orphan);
  assert.throws(() => h.adapter(), { code: 'CREATION_RECORD_MISSING' });
  h.agents.delete(orphan.id); const { adapter, agent } = await provision(h); h.record.state = 'ready';
  agent.session.append('approval/policy', { policy: 'ask' }); assert.equal((await h.pre(agent)).kind, 'reject');
  assert.throws(() => adapter.getModel({ grant: h.grant, sessionId: h.candidate }), { code: 'CREATION_POLICY_CHANGED' });
});
test('additional writable roots and grant expiry cannot widen or continue scope', async () => {
  const h = harness(); const { agent } = await provision(h); h.record.state = 'ready';
  agent.session.extraRoots = ['C:\\outside']; assert.equal((await h.pre(agent)).kind, 'reject');
  agent.session.extraRoots = []; h.grant.expiresAt = 999; assert.equal((await h.pre(agent)).kind, 'reject');
});
test('runtime requires a confining shell provider even when default is full-access', async () => {
  const h = harness(); const original = h.ctx.sessionController.create;
  h.ctx.on('agent/created', ({ agent }) => { delete agent.ctx.shell; }, { prepend: true });
  // Adapter's prepend listener comes first; use a constructor restore path to
  // exercise a previously live unconfined Agent without invoking real tools.
  const existing = h.makeAgent(h.candidate); delete h.ctx.shell; h.agents.set(existing.id, existing);
  assert.throws(() => h.adapter(), { code: 'CREATION_UNCONFINED_SHELL' });
  assert.equal(h.created, 0); assert.equal(typeof original, 'function');
});
test('ledger disappearance, disposal, and revocation during downstream pre-step fail closed', async () => {
  const h = harness(); const { adapter, agent } = await provision(h); h.record.state = 'ready';
  h.ctx.on('agent/pre-step', async (_payload, next) => { h.record.active = false; return next(); });
  assert.equal((await h.pre(agent)).kind, 'reject');
  h.record.active = true; h.records.clear(); assert.equal((await h.pre(agent)).kind, 'reject');
  h.records.set(h.candidate, h.record); await adapter.dispose(); assert.equal((await h.pre(agent)).kind, 'reject');
});
test('native preset compatibility rejects PTC/custom registry and revision drift', async () => {
  const h = harness(); assert.equal(isNativeCreationPreset(h.ctx, h.grant.agentPreset), true);
  for (const names of [['@deepseek-ai/dsh-tool-registry-ptc'], ['@deepseek-ai/dsh-tool-registry-native', '@local/custom-executor']]) {
    h.ctx.agentPresets.inspectCompositions = () => [{ id: h.grant.agentPreset, modules: names.map(moduleName => ({ moduleName })), leakedServices: [] }];
    assert.equal(isNativeCreationPreset(h.ctx, h.grant.agentPreset), false);
    await assert.rejects(provision(h), { code: 'CREATION_EXECUTOR_UNSUPPORTED' });
    assert.equal(h.created, 0);
  }
  const j = harness(); const { agent } = await provision(j); j.record.state = 'ready';
  j.ctx.agentPresets.inspectCompositions = () => [];
  assert.equal((await j.pre(agent)).kind, 'reject');
});
test('standard-style preset without registry and workflow-ptc is pinned native per Agent', async () => {
  const h = harness(); h.ctx.agentPresets.inspectCompositions = () => [{ id: h.grant.agentPreset, modules: [{ moduleName: '@deepseek-ai/dsh-workflow-ptc' }], leakedServices: [] }];
  assert.equal(isNativeCreationPreset(h.ctx, h.grant.agentPreset), true);
  const { agent } = await provision(h); assert.equal(typeof agent.root.getAll, 'function');
  assert.throws(() => agent.ctx.tools.setRoot({}), /Only one tool root/);
});
test('required trusted native factory is not optional', () => {
  const h = harness();
  assert.throws(() => createCreationAdapter({ ctx: h.ctx, lookupCreation: () => h.record, setSandboxMode() {}, setApprovalPolicy() {} }), { code: 'CREATION_UNAVAILABLE' });
});
test('abort during preflight never calls create', async () => {
  const h = harness(); const a = h.adapter(); const controller = new AbortController(); controller.abort();
  await assert.rejects(a.provision({ operationId: 'op-a', candidateSessionId: h.candidate, grant: h.grant, model: baseModel, signal: controller.signal })); assert.equal(h.created, 0);
});
