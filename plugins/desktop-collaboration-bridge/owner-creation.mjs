import { createHmac, randomBytes } from 'node:crypto';
import { realpath, lstat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { ownerClient, validModel } from './protocol.mjs?bridge-cdx1';
import { validCreationModel } from './creation-grants.mjs?bridge-cdx1';
import { creationPresetTools } from './creation-adapter.mjs?bridge-cdx1';
export { CREATION_TOOL_CEILING } from './creation-adapter.mjs?bridge-cdx1';
export const OWNER_CREATION_ENDPOINTS = ['creation-options', 'creation-status', 'creation-issue', 'creation-revoke'];
const fail = code => { throw Object.assign(new Error(`Creation operation unavailable (${code}).`), { code }); };
const exact = (x, keys) => { if (!x || typeof x !== 'object' || Array.isArray(x) || Object.keys(x).some(k => !keys.includes(k))) fail('INVALID_INPUT'); };
const routeKey = m => JSON.stringify([m.provider, m.model, m.reasoningEffort ?? null]);
const CATALOG_MODEL_SCOPE = 'catalog-efforts-v3';
function catalogSnapshot(allowedModels, available) {
  const seen = new Set();
  return allowedModels.flatMap(model => {
    // Only expand routes against the Host options the owner actually reviewed.
    exact(model, ['provider', 'model']);
    if (!validModel(model) || !validCreationModel(model)) fail('MODEL_UNAVAILABLE');
    const key = routeKey(model);
    if (seen.has(key)) fail('INVALID_INPUT');
    seen.add(key);
    const row = available.models.find(m => m.provider === model.provider && m.model === model.model);
    if (!row || row.reasoningEfforts.length > 32) fail('MODEL_UNAVAILABLE');
    const allModels = [model, ...row.reasoningEfforts.map(reasoningEffort => ({ ...model, reasoningEffort }))];
    if (!allModels.every(m => validModel(m) && validCreationModel(m)) || new Set(allModels.map(routeKey)).size !== allModels.length) fail('MODEL_UNAVAILABLE');
    if (row.reasoningEfforts.length === 0) return allModels;
    const models = allModels.filter(m => m.reasoningEffort !== undefined && m.reasoningEffort !== 'off');
    if (!models.length) fail('MODEL_UNAVAILABLE');
    return models;
  });
}
const publicGrant = g => ({ pairingId: g.grantId, clientId: g.clientId, workspaceId: g.workspaceId, workspacePath: g.workspacePath, agentPreset: g.agentPreset, models: g.models, defaultModel: g.defaultModel, sandboxMode: g.sandboxMode, approvalPolicy: g.approvalPolicy, allowedTools: g.allowedTools, maxSessions: g.maxSessions, maxConcurrent: g.maxConcurrent, expiresAt: g.expiresAt });
/** Owner-only controller. The wire names an existing session, never a client cwd. */
export function createOwnerCreationOperations({ ctx, grants, store, files, url, onRevoke = async () => {} }) {
  let closed = false, chain = Promise.resolve();
  // Bind the form to this Host lifetime, source session and complete options.
  // No per-form storage or large effort arrays in the 4 KiB owner request.
  const snapshotKey = randomBytes(32);
  const retiring = new Map();
  // Expiry, explicit revocation and shutdown all cut authority synchronously.
  // Drain best-effort file cleanup before acknowledging a revoke or closing.
  const unsubscribe = grants.onRevoke(id => {
    const pending = Promise.allSettled([Promise.resolve().then(() => onRevoke(id)), Promise.resolve().then(() => files.remove(id))]);
    retiring.set(id, pending);
    pending.finally(() => retiring.delete(id));
  });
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
    const [presets, catalog] = await Promise.all([ctx.agentPresets.list(), ctx.modelController.catalog()]);
    const checked = await Promise.all(presets.filter(p => !p.broken).map(async p => ({
      id: p.id, label: typeof p.name === 'string' ? p.name : p.id,
      tools: (await creationPresetTools(ctx, p.id)).map(name => ({ name, label: name })),
    })));
    const value = { protocolVersion: 2, modelScope: CATALOG_MODEL_SCOPE, workspace: { id: workspace.id, path: workspace.path },
      presets: checked.filter(p => p.tools.length),
      models: catalog.groups.flatMap(g => g.models.map(m => ({ provider: g.id, model: m.id, label: `${g.name ?? g.id} / ${m.name ?? m.id}`, reasoningEfforts: (m.reasoning?.efforts ?? []).map(e => e.id) }))),
      limits: { maxSessions: 20, maxConcurrent: 4, minExpiresInMs: 60000, maxExpiresInMs: 3600000 } };
    return { ...value, optionsSnapshot: createHmac('sha256', snapshotKey).update(JSON.stringify([sessionId, value])).digest('base64url') };
  }
  async function run(endpoint, input, peer, signal) {
    owner(peer, signal);
    if (endpoint === 'creation-options') { exact(input, ['sessionId']); return options(input.sessionId); }
    if (endpoint === 'creation-status') {
      exact(input, ['sessionId']); await workspaceFor(input.sessionId);
      const parents = grants.list(peer).filter(g => g.ownerSessionId === input.sessionId);
      const creations = [];
      for (const grant of parents) { const list = await store.invoke({ grant, action: 'listCreated', args: { limit: 100 } }); creations.push(...list.items.map(item => ({ ...item, pairingId: grant.grantId, clientId: grant.clientId }))); }
      return { grants: parents.map(publicGrant), creations };
    }
    if (endpoint === 'creation-issue') {
      exact(input, ['sessionId', 'clientId', 'confirmed', 'preset', 'modelScope', 'optionsSnapshot', 'allowedModels', 'defaultModel', 'sandbox', 'approval', 'toolAllowlist', 'maxSessions', 'maxConcurrent', 'expiresInMs']);
      const clientId = ownerClient(input);
      if (input.confirmed !== true) fail('CONFIRMATION_REQUIRED');
      if (input.modelScope !== CATALOG_MODEL_SCOPE || typeof input.optionsSnapshot !== 'string') fail('CONFIRMATION_REQUIRED');
      const available = await options(input.sessionId);
      if (input.optionsSnapshot !== available.optionsSnapshot) fail('CONFIRMATION_REQUIRED');
      const preset = available.presets.find(p => p.id === input.preset);
      if (!preset) fail('INVALID_INPUT');
      if (!Array.isArray(input.allowedModels) || !input.allowedModels.length || input.allowedModels.length > 16 || !validModel(input.defaultModel)) fail('INVALID_INPUT');
      const models = catalogSnapshot(input.allowedModels, available);
      const row = available.models.find(m => m.provider === input.defaultModel.provider && m.model === input.defaultModel.model);
      if (!row || input.defaultModel.reasoningEffort !== undefined && !row.reasoningEfforts.includes(input.defaultModel.reasoningEffort)) fail('MODEL_UNAVAILABLE');
      if (!models.some(m => routeKey(m) === routeKey(input.defaultModel))) fail('MODEL_NOT_ALLOWED');
      if (!Array.isArray(input.toolAllowlist) || !input.toolAllowlist.length || input.toolAllowlist.some(name => !preset.tools.some(t => t.name === name))) fail('INVALID_INPUT');
      owner(peer, signal);
      const grant = grants.issue(peer, { confirmed: true, clientId, ownerSessionId: input.sessionId, workspaceId: available.workspace.id, workspacePath: available.workspace.path, agentPreset: input.preset, models, defaultModel: input.defaultModel, sandboxMode: input.sandbox, approvalPolicy: input.approval, allowedTools: input.toolAllowlist, maxSessions: input.maxSessions, maxConcurrent: input.maxConcurrent, expiresInMs: input.expiresInMs });
      try {
        await files.save(grant, url); owner(peer, signal);
        if (!grants.lookup(grant.grantId)) fail('CREATION_UNAVAILABLE');
        return { protocolVersion: 2, ...publicGrant(grant) };
      } catch (error) {
        const { revoked } = grants.retire(grant.grantId);
        await retiring.get(grant.grantId);
        // Shutdown/expiry may have raced save before the file was owned.
        if (!revoked) await Promise.resolve().then(() => files.remove(grant.grantId)).catch(() => {});
        throw error;
      }
    }
    if (endpoint === 'creation-revoke') {
      exact(input, ['sessionId', 'pairingId', 'clientId']); await workspaceFor(input.sessionId);
      const clientId = ownerClient(input);
      const grant = grants.lookup(input.pairingId);
      if (!grant || grant.ownerSessionId !== input.sessionId || grant.clientId !== clientId || grant.kind !== 'workspace-create') fail('GRANT_SCOPE_MISMATCH');
      const result = grants.revoke(peer, grant.grantId);
      await retiring.get(grant.grantId);
      return result;
    }
    fail('NOT_FOUND');
  }
  return {
    invoke(endpoint, input, peer, signal) { const next = chain.then(() => run(endpoint, input, peer, signal)); chain = next.catch(() => {}); return next; },
    async close() { closed = true; await chain; unsubscribe(); await Promise.allSettled(retiring.values()); },
  };
}
