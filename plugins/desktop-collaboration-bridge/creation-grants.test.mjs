import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { createCreationGrants, validCreationParent } from './creation-grants.mjs';
const owner = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal });
const model = { provider: 'test', model: 'small' };
const input = () => ({ confirmed: true, ownerSessionId: 'owner-session', workspaceId: 'workspace', workspacePath: resolve('fixture'), agentPreset: 'standard', models: [model], defaultModel: model, sandboxMode: 'read-only', approvalPolicy: 'never', allowedTools: ['read'], expiresInMs: 60000, maxSessions: 2, maxConcurrent: 1 });
test('v2 issue requires actual peer-shaped owner, explicit bounded policy and no extra fields', () => {
  const g = createCreationGrants();
  for (const clientId of ['agy', 'Codex', 'other', '', null, undefined, ['codex']]) assert.throws(() => g.issue(owner(), { ...input(), clientId }), { code: 'INVALID_GRANT' });
  assert.throws(() => g.issue({ owner: true }, input()), { code: 'OWNER_REQUIRED' });
  const aborted = new AbortController(); aborted.abort(); assert.throws(() => g.issue({ principal: { kind: 'owner' }, signal: aborted.signal }, input()), { code: 'OWNER_REQUIRED' });
  for (const patch of [{ confirmed: false }, { sandboxMode: 'danger-full-access' }, { approvalPolicy: 'always' }, { allowedTools: ['*'] }, { workspacePath: 'relative' }, { maxSessions: 21 }, { maxConcurrent: 5 }, { token: 'injected' }, { defaultModel: { provider: 'test', model: 'other' } }]) assert.throws(() => g.issue(owner(), { ...input(), ...patch }), { code: 'INVALID_GRANT' });
  const p = g.issue(owner(), input()); assert.equal(p.schemaVersion, 2); assert.equal(p.kind, 'workspace-create'); assert.equal(p.token.length, 43); assert.equal(g.lookup(p.grantId).token, undefined);
});
test('historical tuples stay readable without becoming eligible for new grants', () => {
  const grants = createCreationGrants();
  const limit = { provider: 'p'.repeat(200), model: 'm'.repeat(200), reasoningEffort: 'e'.repeat(64) };
  const issued = grants.issue(owner(), { ...input(), models: [limit], defaultModel: limit });
  const stored = grants.lookup(issued.grantId);
  for (const patch of [{ provider: ' ' }, { model: '\t' }, { reasoningEffort: ' ' }, { reasoningEffort: 'e'.repeat(100) }]) {
    const historical = { ...limit, ...patch };
    assert.ok(validCreationParent({ ...stored, models: [historical], defaultModel: historical }));
    assert.throws(() => grants.issue(owner(), { ...input(), models: [limit, historical], defaultModel: limit }), { code: 'INVALID_GRANT' });
  }
  grants.clear();
});
test('parent authorization pins host/client/actions; child is exact, internal, revoked with parent', () => {
  const g = createCreationGrants(), p = g.issue(owner(), input());
  const auth = { hostInstanceId: p.hostInstanceId, clientId: p.clientId, action: 'create' };
  assert.equal(g.authorize(p.token, auth).grantId, p.grantId);
  for (const patch of [{ hostInstanceId: 'other' }, { clientId: 'other' }, { action: 'approve' }]) assert.throws(() => g.authorize(p.token, { ...auth, ...patch }), { code: 'UNAUTHORIZED' });
  const child = g.derive(p.grantId, { creationId: 'creation-one', sessionId: 'session-one' });
  assert.equal(child.token, undefined); assert.equal(child.parentGrantId, p.grantId); assert.equal(g.lookupChild(child.grantId, p.grantId).sessionId, 'session-one');
  assert.deepEqual(g.derive(p.grantId, { creationId: 'creation-one', sessionId: 'session-one' }), child);
  assert.throws(() => g.derive(p.grantId, { creationId: 'creation-one', sessionId: 'session-two' }), { code: 'REQUEST_CONFLICT' });
  assert.throws(() => g.lookupChild(child.grantId, 'wrong-parent'), { code: 'GRANT_SCOPE_MISMATCH' });
  let revoked; g.onRevoke(id => { revoked = id; }); g.revoke(owner(), p.grantId); assert.equal(revoked, p.grantId); assert.equal(g.lookup(child.grantId), null); assert.throws(() => g.authorize(p.token, auth), { code: 'UNAUTHORIZED' });
});
test('expiry and restart never restore parent or child authority', () => {
  let now = 100; const g = createCreationGrants({ clock: () => now }), p = g.issue(owner(), input());
  const c = g.derive(p.grantId, { creationId: 'creation', sessionId: 'session' }); now += 60000;
  assert.equal(g.lookup(p.grantId), null); assert.equal(g.lookup(c.grantId), null);
  const fresh = createCreationGrants({ hostInstanceId: g.hostInstanceId }); assert.equal(fresh.lookup(c.grantId), null); assert.throws(() => fresh.authorize(p.token, { hostInstanceId: p.hostInstanceId, clientId: p.clientId, action: 'createStatus' }), { code: 'UNAUTHORIZED' });
});

test('expired parents free quota, descendant identities and tokens exactly once even before a timer tick', () => {
  let now = 100;
  const g = createCreationGrants({ clock: () => now }), revoked = [];
  g.onRevoke(id => revoked.push(id));
  const retained = g.issue(owner(), { ...input(), expiresInMs: 120000 });
  const expired = Array.from({ length: 99 }, () => g.issue(owner(), input()));
  const child = g.derive(expired[0].grantId, { creationId: 'one', sessionId: 'session' });
  assert.throws(() => g.issue(owner(), input()), { code: 'INVALID_GRANT' });
  now += 60000;
  const issued = g.issue(owner(), input());
  assert.deepEqual(revoked, expired.map(p => p.grantId));
  assert.deepEqual(g.list(owner()).map(p => p.grantId), [retained.grantId, issued.grantId]);
  assert.equal(g.lookup(child.grantId), null);
  assert.doesNotThrow(() => g.derive(issued.grantId, { creationId: 'two', sessionId: 'session' }));
  now -= 60000;
  assert.throws(() => g.authorize(expired[0].token, { hostInstanceId: g.hostInstanceId, clientId: expired[0].clientId, action: 'create' }), { code: 'UNAUTHORIZED' });
  assert.equal(g.revoke(owner(), expired[0].grantId).revoked, false);
  assert.equal(revoked.length, 99);
  g.clear();
});

test('idle expiration fires the revoke hook and explicit retirement cancels later cleanup', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 });
  const g = createCreationGrants(), expired = g.issue(owner(), input()), revoked = g.issue(owner(), input());
  const ids = []; g.onRevoke(id => ids.push(id));
  g.retire(revoked.grantId);
  t.mock.timers.tick(60000);
  assert.deepEqual(ids, [revoked.grantId, expired.grantId]);
  assert.deepEqual(g.list(owner()), []);
});

test('exact snapshot supports 528 tuples while legacy 32 routes and existing authority stay unchanged', () => {
  const grants = createCreationGrants();
  const legacyModels = Array.from({ length: 32 }, (_, i) => ({ provider: 'p', model: `legacy-${i}` }));
  const legacy = grants.issue(owner(), { ...input(), models: legacyModels, defaultModel: legacyModels[0] });
  const old = grants.lookup(legacy.grantId);
  const models = Array.from({ length: 16 }, (_, i) => [{ provider: 'p', model: `m${i}` }, ...Array.from({ length: 32 }, (_, j) => ({ provider: 'p', model: `m${i}`, reasoningEffort: `e${j}` }))]).flat();
  const snapshot = grants.issue(owner(), { ...input(), models, defaultModel: models[2] });
  assert.equal(snapshot.models.length, 528);
  models[0].model = 'changed-input'; snapshot.models[1].reasoningEffort = 'changed-output';
  assert.equal(grants.lookup(snapshot.grantId).models[0].model, 'm0');
  assert.equal(grants.lookup(snapshot.grantId).models[1].reasoningEffort, 'e0');
  assert.deepEqual(grants.lookup(legacy.grantId), old);
  assert.throws(() => grants.issue(owner(), { ...input(), models: [...snapshot.models, { provider: 'p', model: 'overflow' }], defaultModel: snapshot.defaultModel }), { code: 'INVALID_GRANT' });
});

test('expanded Unicode snapshot exceeding ledger headroom is rejected before issuing authority', () => {
  const grants = createCreationGrants();
  const models = Array.from({ length: 16 }, (_, i) => Array.from({ length: 32 }, (_, j) => ({ provider: '供'.repeat(200), model: `${'模'.repeat(197)}${i}`, reasoningEffort: `e${j}` }))).flat();
  assert.ok(Buffer.byteLength(JSON.stringify(models)) > 96 * 1024);
  assert.throws(() => grants.issue(owner(), { ...input(), models, defaultModel: models[0] }), { code: 'INVALID_GRANT' });
  assert.deepEqual(grants.list(owner()), []);
});
