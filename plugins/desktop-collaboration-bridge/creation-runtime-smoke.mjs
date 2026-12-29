/** Installed-runtime isolated smoke. Only real in-memory fixture Sessions are
 * created, in a fresh Cordis root. No connection to running Host, persistence,
 * user configuration, credentials, real shell process, or model generation.
 * Controller/preset/workspace/catalog are fixture adapters, explicitly reported.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createCreationAdapter, creationPresetTools } from './creation-adapter.mjs';
import { createSessionProjection } from './session-projection.mjs';
import { completedReplyFrames } from './reply-regression-fixture.mjs';
import { registerCodexGuard } from './desktop-adapter.mjs';
assert.ok(process.versions.electron, 'Run installed Electron with ELECTRON_RUN_AS_NODE=1');
const requireInstalled = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
const load = name => requireInstalled(`@deepseek-ai/${name}`);
const { Context } = load('cordis');
const { setSandboxMode } = load('dsh-sandbox-policy');
const { setApprovalPolicy } = load('dsh-user-approval');
const { defineTool } = load('dsh-tools');
const { NativeToolRegistry } = load('dsh-tool-registry-native');
const root = new Context(); const fibers = []; let adapter, handle, presetScope;
const temp = await mkdtemp(join(tmpdir(), 'dsh-creation-real-agent-'));
assert.ok(resolve(temp).startsWith(resolve(tmpdir()) + sep));
const report = { runtime: process.versions.electron, realServices: [], controller: 'fixture-delegates-to-real-agents.create', preset: 'fixture-standard-style-no-executor-with-workflow-ptc', inheritedExecutor: 'real-official-ptc', workspace: 'fixture-temp-directory', modelGenerationCalls: 0, shellProcessCalls: 0, realAgentsCreated: 0, pinned: false, restricted: false, nativeGuard: false, maintenance: false, cleaned: false };
const model = { provider: 'fixture', model: 'small' };
const grant = { grantId: 'grant-real-smoke', hostInstanceId: 'isolated', workspaceId: 'workspace-smoke', workspacePath: temp, agentPreset: 'fixture', sandboxMode: 'workspace-write', approvalPolicy: 'never', allowedTools: ['read', 'pwsh'], models: [model, { provider: 'fixture', model: 'other' }, { ...model, reasoningEffort: 'low' }, { ...model, reasoningEffort: 'high' }], expiresAt: Date.now() + 60000 };
const id = 'collab-created-runtime-smoke';
const record = { operationId: 'op-smoke', candidateSessionId: id, state: 'invoking', active: true, grant, model };
const workspace = { path: temp, sessionIds: [] };
const mounted = async (plugin, config) => { const fiber = await root.plugin(plugin, config); fibers.push(fiber); assert.equal(fiber.state, 2, `Inactive plugin ${plugin.name}`); return fiber; };
try {
  await mounted({ name: 'isolated-metadata-fixtures', apply(ctx) {
    ctx.provide('systemPrompt', { variable() {}, context() {}, section() {}, tools() {}, getContextOrder() { return 1; }, getSectionOrder() { return 1; } });
    ctx.provide('llm', { async resolveCallConfig() { return {}; }, async prepareCall() { report.modelGenerationCalls++; throw new Error('Generation prohibited'); } });
    ctx.provide('shell', { sandboxMode: 'danger-full-access' });
    ctx.provide('ptcRuntime', { language: 'javascript' });
    ctx.provide('agentPresets', { presetForSession: session => session.header.agentPreset, inspectCompositions: () => [{ id: 'fixture', modules: [{ moduleName: '@deepseek-ai/dsh-workflow-ptc' }], leakedServices: [] }] });
    ctx.provide('workspaceRegistry', { get: key => key === grant.workspaceId ? workspace : undefined });
  } });
  const projection = load('dsh-session-projection');
  const sessionData = (projection.default ?? projection).inject?.includes('sessionData') ? ['dsh-session-data-persisted'] : [];
  for (const name of ['dsh-session-store', ...sessionData, 'dsh-session-projection', 'dsh-agent', 'dsh-tools', 'dsh-user-approval']) {
    const mod = load(name); await mounted(mod.default ?? mod, name === 'dsh-user-approval' ? { policy: 'never' } : undefined); report.realServices.push(name);
  }
  await mounted(load('dsh-sandbox-policy').default, { mode: 'danger-full-access', workspaceRoot: temp }); report.realServices.push('dsh-sandbox-policy');
  await mounted(load('dsh-tool-registry-ptc')); report.realServices.push('dsh-tool-registry-ptc', 'dsh-tool-registry-native(agent-scoped)');
  await mounted(load('dsh-agent-loop').default, { agents: [], maxParallelToolCalls: 1 }); report.realServices.push('dsh-agent-loop');
  await mounted({ name: 'fixture-tools-and-controller', inject: ['tools', 'agents'], apply(ctx) {
    for (const name of ['read', 'pwsh', 'plugin_manager']) ctx.tools.register(defineTool({ name, description: 'No-I/O fixture tool', parameters: { sandbox_permissions: { type: 'string' } }, output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, execute: async () => 'fixture-result' }));
    ctx.provide('modelController', {
      async catalog() { return { groups: [{ id: 'fixture', models: [{ id: 'small', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }, { id: 'other' }] }] }; },
    });
    ctx.provide('sessionController', {
      async create(request) {
        handle = await ctx.agents.create({ sessionId: request.sessionId, meta: { cwd: temp, agentPreset: request.agentPreset }, agentOptions: model });
        report.realAgentsCreated++; workspace.sessionIds.push(handle.agent.id);
        return { sessionId: handle.agent.id, agentPreset: request.agentPreset };
      },
    });
  } });
  await mounted({ name: 'creation-adapter-runtime-owner', inject: ['agents', 'sessionController', 'modelController', 'sandboxPolicy', 'llm', 'agentPresets', 'workspaceRegistry', 'shell', 'tools'], apply(ctx) {
    adapter = createCreationAdapter({ ctx, lookupCreation: key => key === id ? record : undefined, setSandboxMode, setApprovalPolicy, createNativeRoot: () => new NativeToolRegistry('creation runtime smoke') });
  } });
  // Model a native preset generation separately from the PTC-inherited Agent
  // below. The lease is a fixture; keys, lookup, restrictions and roots are real.
  const key = {};
  presetScope = load('dsh-scope').createScope(root, key);
  const fixture = await presetScope.ctx.plugin({ name: 'fixture-preset-scope', inject: ['tools'], apply(ctx) {
    ctx.tools.setRoot(new NativeToolRegistry('fixture-preset'));
    ctx.tools.restrict({ deny: ['read'] });
  } });
  assert.equal(fixture.state, 2);
  let releases = 0;
  const presetCtx = { tools: root.tools, shell: root.shell, agentPresets: {
    inspectCompositions: () => root.agentPresets.inspectCompositions(),
    acquireScope: async () => ({ key, async [Symbol.asyncDispose]() { releases++; } }),
  } };
  assert.deepEqual(await creationPresetTools(presetCtx, 'fixture'), ['pwsh']);
  assert.equal(releases, 1); report.presetScopeLookup = 'native-restriction-observed';
  const { createUserMessage, boundContextSummary } = load('dsh-llm');
  const ids = { requestId: 'fixture', grantId: 'fixture' };
  const frames = completedReplyFrames(ids), reader = createSessionProjection(ids);
  frames[11].event.data = createUserMessage({ source: { kind: 'model-selection', form: 'notice', summary: boundContextSummary('small → other') },
    content: [{ type: 'text', text: '[model changed: assistant turns above this point were generated by small; the session continues with other]' }] });
  const reply = frames.map(frame => reader.ingest(frame)).at(-1);
  assert.equal(reply.state, 'completed'); assert.deepEqual(reply.gaps, []); report.modelNoticeProjection = reply.state;
  await adapter.provision({ operationId: record.operationId, candidateSessionId: id, grant, model });
  const agent = handle.agent;
  assert.equal(root.sandboxPolicy.resolve({ session: agent.session }).mode, 'workspace-write');
  assert.equal(agent.status, 'idle'); report.pinned = true;
  record.state = 'ready';
  assert.deepEqual(adapter.getModel({ grant, sessionId: id }).selected, model);
  const visible = root.tools.getAll(agent).map(tool => tool.name);
  assert.ok(visible.includes('read') && visible.includes('pwsh')); assert.ok(!visible.includes('plugin_manager')); report.restricted = true;
  const call = async (name, args = {}) => root.tools.execute({ agent, calls: [{ type: 'tool-call', id: `call-${name}`, name, arguments: JSON.stringify(args) }], signal: new AbortController().signal });
  // checkGuards is the real registry policy seam, and native execute below must
  // not run an otherwise valid explicit sandbox-escalation fixture call.
  const denial = root.tools.checkGuards({ agent, name: 'pwsh', arguments: { sandbox_permissions: 'danger-full-access' } });
  assert.equal(typeof denial?.reason, 'string');
  // A PTC-inherited Agent would reject a model-direct native tool; this success
  // proves the exact Agent scope's newly pinned native executor actually won.
  const permitted = await call('read'); assert.equal(permitted.results[0].result.isError, false);
  assert.throws(() => agent.ctx.tools.setRoot(new NativeToolRegistry()), /already has a live root|Only one/);
  const denied = await call('pwsh', { sandbox_permissions: 'danger-full-access' });
  assert.equal(denied.results[0].result.isError, true);
  assert.ok(denied.results[0].result.content.some(item => item.type === 'text' && item.text.includes('cannot escalate'))); report.nativeGuard = true;
  for (const selected of grant.models.slice(2)) {
    await adapter.setModel({ grant, sessionId: id, model: selected });
    assert.deepEqual(agent.model.current(), selected);
  }
  await assert.rejects(adapter.setModel({ grant, sessionId: id, model: { ...model, reasoningEffort: 'max' } }), { code: 'MODEL_NOT_ALLOWED' });
  assert.deepEqual(agent.model.current(), grant.models[3]);
  report.sameSessionEffortSwitch = 'low-to-high';
  await adapter.setModel({ grant, sessionId: id, model: grant.models[1] });
  assert.deepEqual(agent.model.current(), grant.models[1]);
  let release; const waiting = agent.runMaintenance(() => new Promise(resolve => { release = resolve; }));
  await assert.rejects(adapter.setModel({ grant, sessionId: id, model })); release(); await waiting; report.maintenance = true;
  assert.equal(report.modelGenerationCalls, 0); assert.equal(report.shellProcessCalls, 0);
  // Register after a simulated committed Codex input to exercise reactivation
  // mid-turn. No followup, tool dispatch or model request is made.
  const session = agent.session;
  session.append('turn/start', { turn: 1 });
  session.append('user/message', createUserMessage({ source: { kind: 'user', principal: { kind: 'collab-bridge', clientId: 'codex' } }, content: [{ type: 'text', text: 'fixture' }] }), { surfaceOp: 'append' });
  const guard = await mounted({ name: 'fixture-bridge-turn-policy', inject: ['sessionProjections', 'tools'], apply: ctx => registerCodexGuard(ctx, requireInstalled('zod').boolean()) });
  const check = () => root.tools.checkGuards({ agent, name: 'subagent_codex', arguments: {} })?.reason;
  assert.match(check(), /cannot delegate/);
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  assert.doesNotMatch(check() ?? '', /cannot delegate/);
  await guard.dispose(); report.codexTurnGuard = true;
} finally {
  await adapter?.dispose(); await handle?.dispose(); await presetScope?.dispose();
  for (const fiber of fibers.reverse()) await fiber.dispose();
  // Exact generated temp path validated above; never inspect or delete user paths.
  await rm(temp, { recursive: true, force: true }); report.cleaned = true;
}
console.log(JSON.stringify(report, null, 2));
