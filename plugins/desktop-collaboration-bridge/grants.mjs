import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isDesktopClient } from './protocol.mjs?bridge-cdx1';
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
export function bridgeError(code, message) { return Object.assign(new Error(message), { code }); }
const hash = token => createHash('sha256').update(token).digest('hex');
export const BRIDGE_ACTIONS = Object.freeze(['send', 'status', 'events', 'result']);
/** In-memory grants deliberately expire on Host restart. No owner token is accepted. */
export function createGrantRegistry({ hostInstanceId = randomUUID(), clock = Date.now } = {}) {
  const grants = new Map();
  function requireOwner(principal) {
    if (!principal || principal.owner !== true) throw bridgeError('OWNER_REQUIRED', 'Only the desktop owner can bind or revoke a session.');
  }
  return {
    hostInstanceId,
    issue(principal, input) {
      requireOwner(principal);
      if (!input || Object.keys(input).some(k => !['sessionId', 'clientId', 'expiresInMs', 'actions', 'confirmed'].includes(k))) throw bridgeError('INVALID_GRANT', 'Invalid grant fields.');
      if (input.confirmed !== true || !id(input.sessionId) || !isDesktopClient(input.clientId)) throw bridgeError('INVALID_GRANT', 'Explicit owner confirmation, session and client identities are required.');
      const ttl = input.expiresInMs ?? 60 * 60 * 1000;
      if (!Number.isSafeInteger(ttl) || ttl < 60000 || ttl > 24 * 60 * 60 * 1000) throw bridgeError('INVALID_GRANT', 'Grant lifetime must be 1 minute to 24 hours.');
      const actions = input.actions ?? ['send', 'status', 'events', 'result'];
      if (!Array.isArray(actions) || !actions.length || actions.some(x => !BRIDGE_ACTIONS.includes(x)) || new Set(actions).size !== actions.length) throw bridgeError('INVALID_GRANT', 'Unsupported or duplicate capability.');
      const token = randomBytes(32).toString('base64url');
      const grant = { grantId: randomUUID(), hostInstanceId, sessionId: input.sessionId, clientId: input.clientId, actions: [...actions], createdAt: clock(), expiresAt: clock() + ttl };
      grants.set(hash(token), grant);
      // Returned only to the owner pairing UI; never put this in task events/logs.
      return { token, ...structuredClone(grant) };
    },
    authorize(token, { hostInstanceId: requestedHost, clientId, action } = {}) {
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw bridgeError('UNAUTHORIZED', 'Invalid or expired pairing.');
      const grant = grants.get(hash(token));
      if (!grant || grant.expiresAt <= clock() || requestedHost !== hostInstanceId || grant.clientId !== clientId || !grant.actions.includes(action)) throw bridgeError('UNAUTHORIZED', 'Invalid or expired pairing.');
      return structuredClone(grant);
    },
    // Trusted Host-only lookup for remoteAccess policy evaluation. This method
    // is never exposed as an MCP tool or HTTP endpoint and returns no bearer.
    lookup(grantId) {
      const grant = [...grants.values()].find(g => g.grantId === grantId && g.expiresAt > clock());
      return grant ? structuredClone(grant) : null;
    },
    revoke(principal, grantId) {
      requireOwner(principal);
      let removed = false;
      for (const [key, grant] of grants) if (grant.grantId === grantId) { grants.delete(key); removed = true; }
      return { revoked: removed };
    },
    list(principal) { requireOwner(principal); return [...grants.values()].filter(g => g.expiresAt > clock()).map(g => structuredClone(g)); },
    clear() { grants.clear(); },
  };
}
export function validateBridgeRequest({ remoteAddress, host, origin, method, url, expectedHost, bodyBytes, authorization }) {
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remoteAddress)) throw bridgeError('FORBIDDEN', 'Loopback connection required.');
  if (host !== expectedHost || origin !== undefined) throw bridgeError('FORBIDDEN', 'Untrusted Host or browser Origin.');
  if (method !== 'POST' || !/^\/collaboration\/(send|status|events|result|create|createStatus|listCreated|getModel|setModel)$/.test(url)) throw bridgeError('NOT_FOUND', 'Endpoint not found.');
  if (!Number.isSafeInteger(bodyBytes) || bodyBytes < 2 || bodyBytes > 256 * 1024) throw bridgeError('INVALID_BODY', 'Body size is invalid.');
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization ?? '');
  if (!match) throw bridgeError('UNAUTHORIZED', 'Pairing bearer required.');
  return { action: url.slice('/collaboration/'.length), token: match[1] };
}
