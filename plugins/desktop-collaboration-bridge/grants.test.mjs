import test from 'node:test';
import assert from 'node:assert/strict';
import { createGrantRegistry, validateBridgeRequest } from './grants.mjs';
const owner = { owner: true };
test('only explicit owner issues grants; scope, expiry and revocation fail closed', () => {
  let now = 1000;
  const r = createGrantRegistry({ hostInstanceId: 'host-test', clock: () => now });
  const input = { sessionId: 'session-test', clientId: 'antigravity', confirmed: true, expiresInMs: 60000 };
  assert.throws(() => r.issue({ owner: false }, input), { code: 'OWNER_REQUIRED' });
  assert.throws(() => r.issue(owner, { ...input, confirmed: false }), { code: 'INVALID_GRANT' });
  assert.throws(() => r.issue(owner, { ...input, actions: ['approve'] }), { code: 'INVALID_GRANT' });
  const grant = r.issue(owner, input);
  const scope = { hostInstanceId: 'host-test', clientId: 'antigravity', action: 'send' };
  assert.equal(r.authorize(grant.token, scope).sessionId, 'session-test');
  assert.ok(!JSON.stringify(r.list(owner)).includes(grant.token));
  for (const patch of [{ hostInstanceId: 'other' }, { clientId: 'other' }, { action: 'cancel' }, { action: 'approve' }]) assert.throws(() => r.authorize(grant.token, { ...scope, ...patch }), { code: 'UNAUTHORIZED' });
  now += 60001;
  assert.throws(() => r.authorize(grant.token, scope), { code: 'UNAUTHORIZED' });
  const fresh = r.issue(owner, input);
  assert.equal(r.revoke(owner, fresh.grantId).revoked, true);
  assert.throws(() => r.authorize(fresh.token, scope), { code: 'UNAUTHORIZED' });
  const restarted = createGrantRegistry({ hostInstanceId: 'host-test', clock: () => now });
  assert.throws(() => restarted.authorize(grant.token, scope), { code: 'UNAUTHORIZED' });
});
test('HTTP boundary rejects browser origins, DNS rebinding, remote clients and arbitrary paths', () => {
  const request = { remoteAddress: '127.0.0.1', host: '127.0.0.1:12345', expectedHost: '127.0.0.1:12345', method: 'POST', url: '/collaboration/send', bodyBytes: 2, authorization: `Bearer ${'a'.repeat(43)}` };
  assert.equal(validateBridgeRequest(request).action, 'send');
  for (const patch of [{ origin: 'null' }, { origin: 'http://127.0.0.1:12345' }, { host: 'attacker.example:12345' }, { remoteAddress: '192.168.1.2' }, { method: 'GET' }, { url: '/api/session/prompt' }, { url: '/collaboration/send?x=1' }, { bodyBytes: 300000 }, { authorization: 'Bearer owner-token' }]) assert.throws(() => validateBridgeRequest({ ...request, ...patch }));
});
