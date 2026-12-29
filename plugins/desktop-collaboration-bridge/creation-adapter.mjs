import { bridgeError } from './grants.mjs?bridge-cdx1';

// Host-only adapter for installed DSH 0.3.0-rc.1. No import from ASAR in Node tests.
// Canonical setters are injected by the Host bundle, never supplied by callers.
// Sources: session-controller/src/agent.ts:229-233,332-450 (blank reuse is NOT
// strict idempotency); agent/runtime-types.ts:223-232 (true-idle maintenance),
// 278-291 (creation listeners awaited before queued input); tools/src/index.ts:
// 155-188,379-400 (global restrictions + scoped execution guards).
// Pins an official native executor in each Agent's exact scope. This is not an
// isolation boundary against trusted Host plugins that bypass tool execution.
export const CREATED_SESSION_PREFIX = 'collab-created-';
export const CREATION_TOOL_CEILING = Object.freeze(['read', 'read_image', 'glob', 'grep', 'write', 'edit', 'pwsh', 'bash']);
const ceiling = new Set(CREATION_TOOL_CEILING);
/** Compatibility gate: can this preset be provisioned with a pinned native
 * executor? This does NOT infer its current executor. Registry's public retained-
 * revision inventory: 0.3.0-rc.1 index.ts180-187. No preset executor is fine,
 * because install pins official native in the closer Agent scope. Explicit PTC
 * or custom executor modules are unsupported; workflow-ptc is NOT an executor.
 * Omitted agentContext checks ALL retained revisions; otherwise the joined one.
 * Host plugins/module identities are trusted, not an adversarial security proof.
 */
export function isNativeCreationPreset(ctx, id, agentContext) {
  try {
    const rows = ctx.agentPresets.inspectCompositions(agentContext).filter(row => row.id === id);
    return rows.length > 0 && rows.every(row => {
      if (row.broken || row.leakedServices?.length || !Array.isArray(row.modules)) return false;
      const names = row.modules.map(module => module.moduleName);
      return !names.some(name => typeof name !== 'string' || /(?:executor|registry)/i.test(name) && name !== '@deepseek-ai/dsh-tool-registry-native');
    });
  } catch { return false; }
}
// acquireScope leases the current revision's registration key: the parent of
// the Agent scope that mount() will bind. A source Agent can instead be on an
// older revision, have its own tools, or belong to a different preset entirely.
export async function creationPresetTools(ctx, id) {
  if (!identity(id) || !isNativeCreationPreset(ctx, id)) return [];
  try {
    const lease = await ctx.agentPresets.acquireScope(id);
    if (typeof lease?.[Symbol.asyncDispose] !== 'function') return [];
    try {
      if (!plain(lease.key) || !isNativeCreationPreset(ctx, id)) return [];
      const names = new Set(ctx.tools.getAll(lease.key).map(tool => tool.name));
      return CREATION_TOOL_CEILING.filter(name => names.has(name) && shellSupported(ctx, name));
    } finally { await lease[Symbol.asyncDispose](); }
  } catch { return []; } // No source, unscoped, or module-name guesses.
}
const shellSupported = (ctx, name) => !['pwsh', 'bash'].includes(name) || ['read-only', 'workspace-write', 'danger-full-access'].includes(ctx.shell?.sandboxMode);
const fail = (code, message = code) => bridgeError(code, message);
const identity = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const route = value => {
  if (!plain(value) || Object.keys(value).some(k => !['provider', 'model', 'reasoningEffort'].includes(k)) || ![value.provider, value.model].every(v => typeof v === 'string' && v.length > 0 && v.length < 256) || (value.reasoningEffort !== undefined && (typeof value.reasoningEffort !== 'string' || !value.reasoningEffort || value.reasoningEffort.length > 128))) throw fail('MODEL_UNAVAILABLE');
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort }) };
};
const sameModel = (a, b) => a?.provider === b?.provider && a?.model === b?.model && a?.reasoningEffort === b?.reasoningEffort;
const samePolicy = (a, b) => ['grantId', 'hostInstanceId', 'clientId', 'workspaceId', 'workspacePath', 'agentPreset', 'sandboxMode', 'approvalPolicy', 'expiresAt'].every(k => a?.[k] === b?.[k]) && JSON.stringify(a?.allowedTools) === JSON.stringify(b?.allowedTools) && JSON.stringify(a?.models) === JSON.stringify(b?.models);

/** lookupCreation is a synchronous, Host-owned durable-ledger mirror. It keeps
 * policy snapshots after revoke/restart; unknown operations NEVER recreate.
 * Provision expects an already persisted invoking record, before native create.
 */
export function createCreationAdapter({ ctx, lookupCreation, setSandboxMode, setApprovalPolicy, createNativeRoot, clock = Date.now }) {
  const required = [ctx?.on, ctx?.sessionController?.create, ctx?.modelController?.catalog, ctx?.agents?.get, ctx?.agents?.list, ctx?.agentPresets?.presetForSession, ctx?.agentPresets?.inspectCompositions, ctx?.workspaceRegistry?.get, ctx?.sandboxPolicy?.resolve, ctx?.llm?.resolveCallConfig, lookupCreation, setSandboxMode, setApprovalPolicy, createNativeRoot];
  if (required.some(fn => typeof fn !== 'function')) throw fail('CREATION_UNAVAILABLE', 'Required safe creation services are unavailable.');
  const initialized = new WeakMap(), operations = new Set(), locks = new Map(), inNativeCreate = new Map(), quarantined = new Set();
  let disposed = false;
  const recordFor = id => lookupCreation(id);
  const managed = id => typeof id === 'string' && (quarantined.has(id) || id.startsWith(CREATED_SESSION_PREFIX) || recordFor(id) !== undefined && recordFor(id) !== null);
  const checkSignal = signal => { if (disposed) throw fail('CREATION_UNAVAILABLE'); signal?.throwIfAborted(); };
  function validatePolicy(grant) {
    if (!plain(grant) || !identity(grant.grantId) || !identity(grant.workspaceId) || typeof grant.workspacePath !== 'string' || !grant.workspacePath || grant.workspacePath.includes('\0') || !identity(grant.agentPreset) || !['read-only', 'workspace-write'].includes(grant.sandboxMode) || !['never', 'ask'].includes(grant.approvalPolicy) || !Array.isArray(grant.allowedTools) || grant.allowedTools.some(t => !ceiling.has(t)) || new Set(grant.allowedTools).size !== grant.allowedTools.length || !Array.isArray(grant.models) || !grant.models.length || !Number.isFinite(grant.expiresAt)) throw fail('CREATION_POLICY_INVALID');
    grant.models.forEach(route);
  }
  function validRecord(id, grant, { ready = true, active = true } = {}) {
    const record = recordFor(id);
    if (!record || !samePolicy(record.grant, grant) || (record.sessionId ?? record.candidateSessionId) !== id || (ready && record.state !== 'ready') || (active && (record.active !== true || grant.expiresAt <= clock()))) throw fail('GRANT_SCOPE_MISMATCH');
    validatePolicy(record.grant);
    return record;
  }
  function placement(agent, record) {
    const grant = record.grant;
    const workspace = ctx.workspaceRegistry.get(grant.workspaceId);
    if (!workspace || workspace.path !== grant.workspacePath || agent.session.header.cwd !== grant.workspacePath || ctx.agentPresets.presetForSession(agent.session) !== grant.agentPreset) throw fail('CREATION_POLICY_CHANGED');
  }
  function assertPinned(agent, record) {
    placement(agent, record);
    if (!isNativeCreationPreset(ctx, record.grant.agentPreset, agent.ctx)) throw fail('CREATION_EXECUTOR_UNSUPPORTED');
    const policy = ctx.sandboxPolicy.resolve({ session: agent.session });
    const pin = initialized.get(agent);
    if (!pin || pin.invalid || !samePolicy(pin.grant, record.grant) || policy.mode !== record.grant.sandboxMode || policy.workspaceRoot !== record.grant.workspacePath || (policy.additionalWritableRoots?.length ?? 0) > 0) throw fail('CREATION_POLICY_CHANGED');
  }
  function permittedStep(agent, model) {
    if (disposed || quarantined.has(agent.id)) return false;
    try {
      const record = recordFor(agent.id);
      validRecord(agent.id, record?.grant);
      assertPinned(agent, record);
      if (!record.grant.models.some(choice => sameModel(choice, model ?? agent.model.current()))) return false;
      return true;
    } catch { return false; }
  }
  function install(agent) {
    // Controller can mint another ID on a naming conflict. Reject publication
    // of an unexpected same-workspace create while provisioning. A concurrent
    // owner create may also be rejected; safe failure beats an unpinned Agent.
    if (!managed(agent.id) && [...inNativeCreate.values()].some(r => r.grant.workspacePath === agent.session.header.cwd)) {
      quarantined.add(agent.id);
      throw fail('CREATION_ID_CHANGED');
    }
    if (!managed(agent.id)) return;
    const record = recordFor(agent.id);
    if (!record) throw fail('CREATION_RECORD_MISSING');
    validatePolicy(record.grant);
    placement(agent, record);
    if (!isNativeCreationPreset(ctx, record.grant.agentPreset, agent.ctx)) throw fail('CREATION_EXECUTOR_UNSUPPORTED');
    if (initialized.has(agent)) return;
    // A reloaded Host registry never revives old grants. Surviving Agents retain
    // their exact-scope executor and old fail-closed guards; do not register a
    // second executor. Add fresh deny guards even if this is a rehydrated Agent.
    if (record.active !== true || record.grant.expiresAt <= clock()) {
      if (!agent.ctx?.on || !agent.ctx?.tools?.guard) throw fail('CREATION_UNAVAILABLE');
      const state = { grant: structuredClone(record.grant), invalid: true, disposers: [] };
      initialized.set(agent, state);
      state.disposers.push(agent.ctx.on('agent/pre-step', async () => ({ kind: 'reject' }), { prepend: true }));
      state.disposers.push(agent.ctx.tools.guard(() => 'Desktop collaboration authorization is inactive.'));
      return;
    }
    if (!agent.ctx?.on || !agent.ctx?.tools?.setRoot || !agent.ctx?.tools?.restrict || !agent.ctx?.tools?.guard || !agent.model?.select || !agent.model?.current || !agent.runMaintenance) throw fail('CREATION_UNAVAILABLE');
    if (!record.grant.allowedTools.every(name => shellSupported(ctx, name))) throw fail('CREATION_UNCONFINED_SHELL');
    const state = { grant: structuredClone(record.grant), invalid: false, disposers: [] };
    initialized.set(agent, state);
    try {
      // Public exact-scope root selection overrides any inherited Host/preset
      // registry. A duplicate in this Agent scope throws rather than replacing.
      // The root comes only from the Host's installed official native module.
      const root = createNativeRoot(agent.ctx);
      if (!root || typeof root.get !== 'function' || typeof root.getAll !== 'function') throw fail('CREATION_EXECUTOR_UNSUPPORTED');
      state.disposers.push(agent.ctx.tools.setRoot(root));
      // Global allow names must exist in the restrictable registry. A scoped
      // or missing name fails closed rather than silently widening the mask.
      state.disposers.push(agent.ctx.on('agent/pre-step', async ({ agent: current, modelSelection }, next) => {
        if (current !== agent || !permittedStep(agent, modelSelection)) return { kind: 'reject' };
        const result = await next();
        return permittedStep(agent, modelSelection) ? result : { kind: 'reject' };
      }, { prepend: true }));
      state.disposers.push(agent.ctx.tools.restrict({ allow: [...record.grant.allowedTools] }));
      state.disposers.push(agent.ctx.tools.guard(exec => {
        if (disposed || exec.agent !== agent || !permittedStep(agent) || !record.grant.allowedTools.includes(exec.name)) return 'Desktop collaboration scope denies this tool.';
        if (plain(exec.arguments) && Object.hasOwn(exec.arguments, 'sandbox_permissions')) return 'Desktop collaboration cannot escalate sandbox permissions.';
        return undefined;
      }));
      setSandboxMode(agent.session, record.grant.sandboxMode);
      setApprovalPolicy(agent.session, record.grant.approvalPolicy);
      assertPinned(agent, record);
    } catch (error) { state.invalid = true; throw error; }
  }
  // Registered before any create. Rehydrated managed IDs are also pinned; a
  // missing durable record is never mistaken for an ordinary owner Session.
  const removePreStep = ctx.on('agent/pre-step', async ({ agent, modelSelection }, next) => {
    if (!managed(agent.id)) return next();
    if (!permittedStep(agent, modelSelection)) return { kind: 'reject' };
    const result = await next();
    return permittedStep(agent, modelSelection) ? result : { kind: 'reject' };
  }, { prepend: true });
  const removeCreated = ctx.on('agent/created', ({ agent }) => { install(agent); }, { prepend: true });
  // Runtime policy changes disable the scope rather than quietly accepting an
  // owner/default switch. Canonical initialization occurs before pin validation.
  const removeEvent = ctx.on('session/event', (session, event) => {
    const agent = ctx.agents.get(session.id), state = agent && initialized.get(agent);
    if (!state) return;
    if (event.type === 'sandbox/mode' && event.data.mode !== state.grant.sandboxMode || event.type === 'approval/policy' && event.data.policy !== state.grant.approvalPolicy || event.type === 'agent-preset/selected' && event.data.agentPreset !== state.grant.agentPreset) state.invalid = true;
  });
  try { for (const agent of ctx.agents.list()) install(agent); }
  catch (error) { removePreStep(); removeCreated(); removeEvent(); throw error; }
  async function validateModel(grant, selection) {
    const selected = route(selection);
    if (!grant.models.some(choice => sameModel(choice, selected))) throw fail('MODEL_NOT_ALLOWED');
    const catalog = await ctx.modelController.catalog();
    const model = catalog.groups?.find(group => group.id === selected.provider)?.models?.find(item => item.id === selected.model);
    if (!model || (selected.reasoningEffort !== undefined && !model.reasoning?.efforts?.some(e => e.id === selected.reasoningEffort))) throw fail('MODEL_UNAVAILABLE');
    await ctx.llm.resolveCallConfig(selected);
    return selected;
  }
  const locked = (id, task) => {
    const result = (locks.get(id) ?? Promise.resolve()).then(task);
    const settled = result.then(() => undefined, () => undefined);
    locks.set(id, settled);
    return result.finally(() => { if (locks.get(id) === settled) locks.delete(id); });
  };
  return {
    capabilities: Object.freeze({ executionGuard: 'builtin-pipeline', supportedExecutor: 'native-only', profileDefaultsChanged: false }),
    async provision({ operationId, candidateSessionId, grant, model, signal }) {
      checkSignal(signal); validatePolicy(grant);
      if (!isNativeCreationPreset(ctx, grant.agentPreset)) throw fail('CREATION_EXECUTOR_UNSUPPORTED');
      if (!identity(operationId) || !identity(candidateSessionId) || !candidateSessionId.startsWith(CREATED_SESSION_PREFIX)) throw fail('INVALID_CREATION_ID');
      const record = validRecord(candidateSessionId, grant, { ready: false });
      if (record.operationId !== operationId || record.state !== 'invoking' || operations.has(operationId) || ctx.agents.get(candidateSessionId)) throw fail('CREATION_ALREADY_ATTEMPTED');
      operations.add(operationId);
      const selected = await validateModel(grant, model);
      // Recheck for drift before the irreversible create. Older Hosts without
      // leases still enforce the actual Agent's native root, mask and guards.
      if (typeof ctx.agentPresets.acquireScope === 'function') {
        const tools = await creationPresetTools(ctx, grant.agentPreset);
        if (!grant.allowedTools.every(name => tools.includes(name))) throw fail('CREATION_POLICY_CHANGED');
      }
      checkSignal(signal); validRecord(candidateSessionId, grant, { ready: false });
      const workspace = ctx.workspaceRegistry.get(grant.workspaceId);
      if (!workspace || workspace.path !== grant.workspacePath) throw fail('CREATION_POLICY_CHANGED');
      let result;
      inNativeCreate.set(candidateSessionId, record);
      try { result = await ctx.sessionController.create({ workspaceId: grant.workspaceId, sessionId: candidateSessionId, agentPreset: grant.agentPreset }); }
      finally { inNativeCreate.delete(candidateSessionId); }
      if (result?.sessionId !== candidateSessionId) throw fail('CREATION_ID_CHANGED', 'Native create returned another identity; reconciliation is required.');
      checkSignal(signal); validRecord(candidateSessionId, grant, { ready: false });
      const agent = ctx.agents.get(candidateSessionId);
      if (!agent) throw fail('CREATION_UNAVAILABLE');
      install(agent); assertPinned(agent, record);
      if (!workspace.sessionIds?.includes(candidateSessionId)) throw fail('CREATION_WORKSPACE_UNBOUND');
      await agent.runMaintenance(async maintenanceSignal => {
        checkSignal(signal); maintenanceSignal.throwIfAborted();
        validRecord(candidateSessionId, grant, { ready: false }); assertPinned(agent, record);
        agent.model.select(selected);
      });
      return { sessionId: candidateSessionId, agentPreset: grant.agentPreset, model: { ...selected } };
    },
    getModel({ grant, sessionId }) {
      checkSignal(); const record = validRecord(sessionId, grant); const agent = ctx.agents.get(sessionId);
      if (!agent) throw fail('SESSION_UNAVAILABLE');
      assertPinned(agent, record);
      return { selected: route(agent.model.current()), when: 'next-step' };
    },
    setModel({ grant, sessionId, model, signal }) {
      return locked(sessionId, async () => {
        checkSignal(signal); const record = validRecord(sessionId, grant); const agent = ctx.agents.get(sessionId);
        if (!agent) throw fail('SESSION_UNAVAILABLE');
        assertPinned(agent, record);
        return agent.runMaintenance(async maintenanceSignal => {
          const selected = await validateModel(grant, model);
          checkSignal(signal); maintenanceSignal.throwIfAborted();
          validRecord(sessionId, grant); assertPinned(agent, record);
          agent.model.select(selected);
          return { selected, when: 'next-step' };
        });
      });
    },
    async dispose() {
      disposed = true;
      await Promise.allSettled([...locks.values()]);
      // Do not remove guards from surviving Agents: closures remain fail-closed
      // until the Agent's own context unwinds. Host listener lifetime is removed.
      removeCreated(); removeEvent(); removePreStep();
      // Agent-owned scoped pre-step closures and guards remain fail-closed for
      // surviving Agents; they disappear only with each Agent's own scope.
    },
  };
}
