import { realpath, lstat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { validModel } from './protocol.mjs';
import { validCreationModel } from './creation-grants.mjs';
import { isNativeCreationPreset } from './creation-adapter.mjs';
export const OWNER_CREATION_ENDPOINTS = ['creation-options', 'creation-status', 'creation-issue', 'creation-revoke'];
export const CREATION_TOOL_CEILING = ['read', 'glob', 'grep', 'read_image', 'write', 'edit', 'pwsh', 'bash'];
const fail = code => { throw Object.assign(new Error(`Creation operation unavailable (${code}).`), { code }); };
const exact = (x, keys) => { if (!x || typeof x !== 'object' || Array.isArray(x) || Object.keys(x).some(k => !keys.includes(k))) fail('INVALID_INPUT'); };
const routeKey = m => JSON.stringify([m.provider, m.model, m.reasoningEffort ?? null]);
const CATALOG_MODEL_SCOPE = 'catalog-efforts-v2';
const LEGACY_CATALOG_MODEL_SCOPE = 'catalog-efforts-v1';
function catalogSnapshot(allowedModels, available, scope) {
  const seen = new Set();
  return allowedModels.flatMap(model => {
    // The explicit UI acknowledgement authorizes routes, never client-supplied
    // effort lists. Snapshot the Host catalog now; later catalog growth cannot
    // expand this grant. v1 keeps omitted/off; v2 permits omitted ONLY when the
    // original catalog has no efforts, never when filtering off emptied the list.
    exact(model, ['provider', 'model']);
    if (!validModel(model) || !validCreationModel(model)) fail('MODEL_UNAVAILABLE');
    const key = routeKey(model);
    if (seen.has(key)) fail('INVALID_INPUT');
    seen.add(key);
    const row = available.models.find(m => m.provider === model.provider && m.model === model.model);
    if (!row || row.reasoningEfforts.length > 32) fail('MODEL_UNAVAILABLE');
    const allModels = [model, ...row.reasoningEfforts.map(reasoningEffort => ({ ...model, reasoningEffort }))];
    if (!allModels.every(m => validModel(m) && validCreationModel(m)) || new Set(allModels.map(routeKey)).size !== allModels.length) fail('MODEL_UNAVAILABLE');
    if (scope === LEGACY_CATALOG_MODEL_SCOPE || row.reasoningEfforts.length === 0) return allModels;
    const models = allModels.filter(m => m.reasoningEffort !== undefined && m.reasoningEffort !== 'off');
    if (!models.length) fail('MODEL_UNAVAILABLE');
    return models;
  });
}
const publicGrant = g => ({ pairingId: g.grantId, workspaceId: g.workspaceId, workspacePath: g.workspacePath, agentPreset: g.agentPreset, models: g.models, defaultModel: g.defaultModel, sandboxMode: g.sandboxMode, approvalPolicy: g.approvalPolicy, allowedTools: g.allowedTools, maxSessions: g.maxSessions, maxConcurrent: g.maxConcurrent, expiresAt: g.expiresAt });
/** Owner-only controller. The wire names an existing session, never a client cwd. */
export function createOwnerCreationOperations({ ctx, grants, store, files, url, onRevoke = async () => {} }) {
  let closed = false, chain = Promise.resolve();
  const owner = (peer, signal) => { if (closed || peer?.principal?.kind !== 'owner' || peer.signal?.aborted || signal?.aborted) fail('OWNER_REQUIRED'); };
  async function workspaceFor(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length > 160) fail('SESSION_UNAVAILABLE');
    const session = ctx.sessions.get(sessionId);
    if (!session?.header?.cwd || !isAbsolute(session.header.cwd) || session.header.origin === 'subagent') fail('SESSION_UNAVAILABLE');
    const path = await realpath(session.header.cwd);
    const workspace = ctx.workspaceRegistry.list().find(w => w.sessionIds.includes(sessionId) && w.path === path);
    if (!workspace || !(await lstat(path)).isDirectory()) fail('WORKSPACE_UNAVAILABLE');
    return { id: workspace.id, path, session };
  }
  async function options(sessionId) {
    const workspace = await workspaceFor(sessionId);
    const [presets, catalog] = await Promise.all([ctx.agentPresets.list(), ctx.sessionController.modelCatalog()]);
    const agent = ctx.agents.get(sessionId);
    const available = agent ? ctx.tools.definitions(agent).map(t => t.name) : [];
    return { protocolVersion: 2, modelScope: CATALOG_MODEL_SCOPE, workspace: { id: workspace.id, path: workspace.path },
      presets: presets.filter(p => !p.broken && isNativeCreationPreset(ctx, p.id)).map(p => ({ id: p.id, label: typeof p.name === 'string' ? p.name : p.id })),
      models: catalog.groups.flatMap(g => g.models.map(m => ({ provider: g.id, model: m.id, label: `${g.name ?? g.id} / ${m.name ?? m.id}`, reasoningEfforts: (m.reasoning?.efforts ?? []).map(e => e.id) }))),
      tools: CREATION_TOOL_CEILING.filter(name => available.includes(name)).map(name => ({ name, label: name })),
      limits: { maxSessions: 20, maxConcurrent: 4, minExpiresInMs: 60000, maxExpiresInMs: 3600000 } };
  }
  async function run(endpoint, input, peer, signal) {
    owner(peer, signal);
    if (endpoint === 'creation-options') { exact(input, ['sessionId']); return options(input.sessionId); }
    if (endpoint === 'creation-status') {
      exact(input, ['sessionId']); await workspaceFor(input.sessionId);
      const parents = grants.list(peer).filter(g => g.ownerSessionId === input.sessionId);
      const creations = [];
      for (const grant of parents) { const list = await store.invoke({ grant, action: 'listCreated', args: { limit: 100 } }); creations.push(...list.items.map(item => ({ ...item, pairingId: grant.grantId }))); }
      return { grants: parents.map(publicGrant), creations };
    }
    if (endpoint === 'creation-issue') {
      exact(input, ['sessionId', 'confirmed', 'preset', 'modelScope', 'allowedModels', 'defaultModel', 'sandbox', 'approval', 'toolAllowlist', 'maxSessions', 'maxConcurrent', 'expiresInMs']);
      if (input.confirmed !== true) fail('CONFIRMATION_REQUIRED');
      if (input.modelScope !== undefined && ![CATALOG_MODEL_SCOPE, LEGACY_CATALOG_MODEL_SCOPE].includes(input.modelScope)) fail('INVALID_INPUT');
      const available = await options(input.sessionId);
      if (!available.presets.some(p => p.id === input.preset)) fail('INVALID_INPUT');
      if (!Array.isArray(input.allowedModels) || !input.allowedModels.length || input.allowedModels.length > 16 || !validModel(input.defaultModel)) fail('INVALID_INPUT');
      let models;
      if (input.modelScope !== undefined) {
        models = catalogSnapshot(input.allowedModels, available, input.modelScope);
        const row = available.models.find(m => m.provider === input.defaultModel.provider && m.model === input.defaultModel.model);
        if (!row || input.defaultModel.reasoningEffort !== undefined && !row.reasoningEfforts.includes(input.defaultModel.reasoningEffort)) fail('MODEL_UNAVAILABLE');
      } else {
        // Legacy requests retain exact tuple semantics, even with a richer catalog.
        for (const model of input.allowedModels) {
          if (!validModel(model)) fail('MODEL_UNAVAILABLE');
          const row = available.models.find(m => m.provider === model.provider && m.model === model.model);
          if (!row || model.reasoningEffort !== undefined && !row.reasoningEfforts.includes(model.reasoningEffort)) fail('MODEL_UNAVAILABLE');
        }
        models = input.allowedModels;
      }
      if (!models.some(m => routeKey(m) === routeKey(input.defaultModel))) fail('MODEL_NOT_ALLOWED');
      if (!Array.isArray(input.toolAllowlist) || !input.toolAllowlist.length || input.toolAllowlist.some(name => !available.tools.some(t => t.name === name))) fail('INVALID_INPUT');
      owner(peer, signal);
      const grant = grants.issue(peer, { confirmed: true, ownerSessionId: input.sessionId, workspaceId: available.workspace.id, workspacePath: available.workspace.path, agentPreset: input.preset, models, defaultModel: input.defaultModel, sandboxMode: input.sandbox, approvalPolicy: input.approval, allowedTools: input.toolAllowlist, maxSessions: input.maxSessions, maxConcurrent: input.maxConcurrent, expiresInMs: input.expiresInMs });
      try {
        await files.save(grant, url); owner(peer, signal);
        return { protocolVersion: 2, ...publicGrant(grant) };
      } catch (error) { grants.retire(grant.grantId); await Promise.allSettled([onRevoke(grant.grantId), files.remove(grant.grantId)]); throw error; }
    }
    if (endpoint === 'creation-revoke') {
      exact(input, ['sessionId', 'pairingId']); await workspaceFor(input.sessionId);
      const grant = grants.lookup(input.pairingId);
      if (!grant || grant.ownerSessionId !== input.sessionId || grant.kind !== 'workspace-create') fail('GRANT_SCOPE_MISMATCH');
      const result = grants.revoke(peer, grant.grantId);
      await Promise.allSettled([onRevoke(grant.grantId), files.remove(grant.grantId)]);
      return result;
    }
    fail('NOT_FOUND');
  }
  return { invoke(endpoint, input, peer, signal) { const next = chain.then(() => run(endpoint, input, peer, signal)); chain = next.catch(() => {}); return next; }, async close() { closed = true; await chain; } };
}
