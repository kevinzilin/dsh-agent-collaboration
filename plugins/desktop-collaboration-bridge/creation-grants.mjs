import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { bridgeError } from './grants.mjs';

/** V2 registry, separate from v1. issue(actualOwnerPeer,input) returns {token,...parent}.
 * authorize(token,{hostInstanceId,clientId,action}) returns a credential-free parent.
 * lookup(id) returns a live parent or exact child grant; lookupChild(handle,parentId)
 * requires both to remain live. derive(parentId,{creationId,sessionId}) is HOST-ONLY,
 * callable by the creation store only after provision is confirmed ready; no bearer.
 * revoke(actualOwnerPeer,parentId) and clear() cut all descendants immediately.
 * Memory authority intentionally does not survive Host restart. Stored policy is not authority.
 */
export const CREATION_ACTIONS = Object.freeze(['create', 'createStatus', 'listCreated', 'send', 'status', 'events', 'result', 'getModel', 'setModel']);
const CHILD_ACTIONS = ['send', 'status', 'events', 'result'];
const obj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const id = x => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(x);
const exact = (x, keys) => obj(x) && Object.keys(x).every(k => keys.includes(k));
const fail = code => { throw bridgeError(code, `Creation authorization unavailable (${code}).`); };
const digest = x => createHash('sha256').update(x).digest('hex');
const copy = x => structuredClone(x);
export function validCreationModel(x) {
  return exact(x, ['provider', 'model', 'reasoningEffort']) && ['provider', 'model'].every(k => typeof x[k] === 'string' && x[k].length > 0 && x[k].length <= 200 && !x[k].includes('\0')) && (x.reasoningEffort === undefined || (typeof x.reasoningEffort === 'string' && x.reasoningEffort.length > 0 && x.reasoningEffort.length <= 100 && !x.reasoningEffort.includes('\0')));
}
export const sameCreationModel = (a, b) => validCreationModel(a) && validCreationModel(b) && ['provider', 'model', 'reasoningEffort'].every(k => a[k] === b[k]);
const normalizeModel = x => ({ provider: x.provider, model: x.model, ...(x.reasoningEffort === undefined ? {} : { reasoningEffort: x.reasoningEffort }) });
// Exact snapshot ceiling: 16 owner-selected routes * (omitted + 32 efforts).
// No new persisted scope field or route limit: historical <=32 tuple grants keep
// their original meaning, including grants covering more than 16 routes.
export function validCreationParent(g) {
  return exact(g, ['schemaVersion', 'kind', 'grantId', 'hostInstanceId', 'clientId', 'ownerSessionId', 'workspaceId', 'workspacePath', 'agentPreset', 'models', 'defaultModel', 'sandboxMode', 'approvalPolicy', 'allowedTools', 'maxSessions', 'maxConcurrent', 'actions', 'createdAt', 'expiresAt']) && g.schemaVersion === 2 && g.kind === 'workspace-create' && ['grantId', 'hostInstanceId', 'clientId', 'ownerSessionId', 'workspaceId'].every(k => id(g[k])) && typeof g.workspacePath === 'string' && isAbsolute(g.workspacePath) && !g.workspacePath.includes('\0') && typeof g.agentPreset === 'string' && g.agentPreset.length > 0 && g.agentPreset.length <= 200 && !g.agentPreset.includes('\0') && Array.isArray(g.models) && g.models.length > 0 && g.models.length <= 528 && g.models.every(validCreationModel) && new Set(g.models.map(x => JSON.stringify(normalizeModel(x)))).size === g.models.length && g.models.some(x => sameCreationModel(x, g.defaultModel)) && ['read-only', 'workspace-write'].includes(g.sandboxMode) && ['ask', 'never'].includes(g.approvalPolicy) && Array.isArray(g.allowedTools) && g.allowedTools.length <= 256 && g.allowedTools.every(x => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9_./:-]{0,199}$/.test(x)) && new Set(g.allowedTools).size === g.allowedTools.length && Number.isSafeInteger(g.maxSessions) && g.maxSessions >= 1 && g.maxSessions <= 20 && Number.isSafeInteger(g.maxConcurrent) && g.maxConcurrent >= 1 && g.maxConcurrent <= Math.min(g.maxSessions, 4) && Array.isArray(g.actions) && JSON.stringify(g.actions) === JSON.stringify(CREATION_ACTIONS) && Number.isSafeInteger(g.createdAt) && Number.isSafeInteger(g.expiresAt) && g.expiresAt > g.createdAt && g.expiresAt - g.createdAt <= 3600000;
}
export function createCreationGrants({ hostInstanceId = randomUUID(), clock = Date.now } = {}) {
  if (!id(hostInstanceId)) fail('INVALID_GRANT');
  const parents = new Map(), children = new Map(), tokens = new Map(), listeners = new Set();
  const owner = peer => { if (peer?.principal?.kind !== 'owner' || peer.signal?.aborted) fail('OWNER_REQUIRED'); };
  const parent = grantId => { const g = parents.get(grantId); return g && g.expiresAt > clock() ? g : null; };
  const liveChild = grantId => { const g = children.get(grantId); return g && parent(g.parentGrantId) && g.expiresAt > clock() ? g : null; };
  const retire = grantId => { const found = parents.delete(grantId); for (const [key, value] of tokens) if (value === grantId) tokens.delete(key); for (const [key, g] of children) if (g.parentGrantId === grantId) children.delete(key); for (const fn of listeners) { try { fn(grantId); } catch {} } return { revoked: found }; };
  return {
    hostInstanceId,
    issue(peer, input) {
      owner(peer);
      if (!exact(input, ['confirmed', 'ownerSessionId', 'workspaceId', 'workspacePath', 'agentPreset', 'models', 'defaultModel', 'sandboxMode', 'approvalPolicy', 'allowedTools', 'expiresInMs', 'maxSessions', 'maxConcurrent', 'clientId']) || input.confirmed !== true) fail('INVALID_GRANT');
      const ttl = input.expiresInMs;
      if (!Number.isSafeInteger(ttl) || ttl < 60000 || ttl > 3600000 || parents.size >= 100) fail('INVALID_GRANT');
      const now = clock();
      const g = { schemaVersion: 2, kind: 'workspace-create', grantId: randomUUID(), hostInstanceId, clientId: input.clientId ?? 'antigravity', ownerSessionId: input.ownerSessionId, workspaceId: input.workspaceId, workspacePath: input.workspacePath, agentPreset: input.agentPreset, models: input.models, defaultModel: input.defaultModel, sandboxMode: input.sandboxMode, approvalPolicy: input.approvalPolicy, allowedTools: input.allowedTools, maxSessions: input.maxSessions, maxConcurrent: input.maxConcurrent, actions: [...CREATION_ACTIONS], createdAt: now, expiresAt: now + ttl };
      if (!validCreationParent(g)) fail('INVALID_GRANT');
      g.models = g.models.map(normalizeModel); g.defaultModel = normalizeModel(g.defaultModel);
      // Leave headroom for the enclosing 128 KiB ledger record. Enforce on new
      // issues only, without changing validation of historical stored grants.
      if (Buffer.byteLength(JSON.stringify(g)) > 96 * 1024) fail('INVALID_GRANT');
      const token = randomBytes(32).toString('base64url'); parents.set(g.grantId, copy(g)); tokens.set(digest(token), g.grantId);
      return { ...copy(g), token };
    },
    authorize(token, { hostInstanceId: target, clientId, action } = {}) {
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) fail('UNAUTHORIZED');
      const g = parent(tokens.get(digest(token)));
      if (!g || target !== hostInstanceId || clientId !== g.clientId || !g.actions.includes(action)) fail('UNAUTHORIZED');
      return copy(g);
    },
    lookup(grantId) { const g = parent(grantId) ?? liveChild(grantId); return g ? copy(g) : null; },
    lookupChild(handle, parentId) { const g = liveChild(handle); if (!g || g.parentGrantId !== parentId) fail('GRANT_SCOPE_MISMATCH'); return copy(g); },
    derive(parentId, { creationId, sessionId } = {}) {
      const p = parent(parentId);
      if (!p || !id(creationId) || !id(sessionId)) fail('UNAUTHORIZED');
      const existing = [...children.values()].find(g => g.parentGrantId === parentId && g.creationId === creationId);
      if (existing) { if (existing.sessionId !== sessionId) fail('REQUEST_CONFLICT'); return copy(existing); }
      if ([...children.values()].some(g => g.sessionId === sessionId) || [...children.values()].filter(g => g.parentGrantId === parentId).length >= p.maxSessions) fail('GRANT_SCOPE_MISMATCH');
      const g = { schemaVersion: 2, kind: 'created-session', grantId: `child-${randomUUID()}`, parentGrantId: parentId, creationId, hostInstanceId, sessionId, clientId: p.clientId, actions: [...CHILD_ACTIONS], createdAt: clock(), expiresAt: p.expiresAt };
      children.set(g.grantId, g); return copy(g);
    },
    list(peer) { owner(peer); return [...parents.values()].filter(g => parent(g.grantId)).map(copy); },
    revoke(peer, grantId) { owner(peer); return retire(grantId); },
    // HOST-ONLY cleanup after failed pairing persistence/owner disconnect.
    retire(grantId) { return retire(grantId); },
    onRevoke(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    clear() { const ids = [...parents.keys()]; parents.clear(); children.clear(); tokens.clear(); for (const grantId of ids) for (const fn of listeners) { try { fn(grantId); } catch {} } },
  };
}
