import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createPairingClient } from './client-entry.js';
import { apply, createOwnerOperations, createOwnerRoute, createPairFiles } from './index.js';
import { createGrantRegistry } from './grants.mjs';

const peer = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal });
const signal = () => new AbortController().signal;
const request = (action, payload, extra = {}) => new Request(`http://localhost/api/desktop-collaboration-owner/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost' }, body: JSON.stringify({ type: 'client-request', rpcId: 'fixture', method: `desktop-collaboration-owner/${action}`, payload, ...extra }) });
function fixture(files = { save: async () => {}, remove: async () => {} }) {
  const grants = createGrantRegistry(); const bindings = []; const revoked = [];
  const adapter = { bind(p, id) { bindings.push([p, id]); }, async revoke(p, id) { revoked.push([p, id]); return grants.revoke({ owner: true }, id); }, async retireGrant(id) { revoked.push([null, id]); } };
  let sends = 0;
  const jobs = { readSession: async () => ({ jobs: [] }), invoke: async ({ action }) => { if (action === 'send') sends++; return {}; } };
  const operations = createOwnerOperations({ sessions: { get: id => id === 'session-fixture' ? {} : undefined }, grants, adapter, jobs, files, url: 'http://127.0.0.1:12345' });
  return { grants, operations, bindings, revoked, sends: () => sends };
}

test('owner operations require actual caller peer and explicit scope/confirmation, never send', async () => {
  const f = fixture(), actual = peer();
  const input = { sessionId: 'session-fixture', confirmed: true, expiresInMs: 3600000 };
  await assert.rejects(f.operations.invoke('issue', input, { principal: { kind: 'collab-bridge' }, signal: signal() }, signal()), /OWNER_REQUIRED/);
  await assert.rejects(f.operations.invoke('issue', { ...input, confirmed: false }, actual, signal()), /CONFIRMATION_REQUIRED/);
  await assert.rejects(f.operations.invoke('issue', { ...input, clientId: 'other' }, actual, signal()), /INVALID_INPUT/);
  await assert.rejects(f.operations.invoke('issue', { ...input, sessionId: 'missing' }, actual, signal()), /SESSION_UNAVAILABLE/);
  const issued = await f.operations.invoke('issue', input, actual, signal());
  assert.equal(f.bindings[0][0], actual);
  assert.equal(issued.clientId, 'antigravity'); assert.equal(issued.token, undefined);
  assert.deepEqual(issued.actions, ['send', 'status', 'events', 'result']);
  assert.equal(f.sends(), 0);
  const status = await f.operations.invoke('status', { sessionId: 'session-fixture' }, actual, signal());
  assert.equal(status.pairings[0].pairingId, issued.pairingId);
  assert.doesNotMatch(JSON.stringify(status), /token|Bearer/);
  await f.operations.invoke('revoke', { sessionId: 'session-fixture', pairingId: issued.pairingId }, actual, signal());
  assert.equal(f.revoked[0][0], actual); assert.equal(f.grants.lookup(issued.pairingId), null);
  await f.operations.close();
});

test('pairing secret only reaches exclusive local file, removed on revoke cleanup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-owner-pair-'));
  assert.ok(resolve(root).startsWith(resolve(tmpdir()) + '\\') || resolve(root).startsWith(resolve(tmpdir()) + '/'));
  try {
    const files = createPairFiles(join(root, 'pairs')), f = fixture(files), actual = peer();
    const issued = await f.operations.invoke('issue', { sessionId: 'session-fixture', confirmed: true, expiresInMs: 60000 }, actual, signal());
    const path = join(root, 'pairs', `${issued.pairingId}.json`);
    const pair = JSON.parse(await readFile(path, 'utf8'));
    assert.match(pair.token, /^[A-Za-z0-9_-]{43}$/); assert.equal(pair.clientId, 'antigravity'); assert.equal(pair.grantId, issued.pairingId);
    assert.equal(pair.url, 'http://127.0.0.1:12345');
    if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal(JSON.stringify(issued).includes(pair.token), false);
    await f.operations.invoke('revoke', { sessionId: 'session-fixture', pairingId: issued.pairingId }, actual, signal());
    assert.deepEqual(await readdir(join(root, 'pairs')), []);
    await files.close(); await f.operations.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('v1 owner pairs both clients in one session, rejects unknown identities and cannot unlink a different scope', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-owner-clients-'));
  const files = createPairFiles(root), f = fixture(files), owner = peer(), sessionId = 'session-fixture';
  t.after(async () => { await f.operations.close(); await files.close(); await rm(root, { recursive: true, force: true }); });
  const rpc = (action, args) => f.operations.invoke(action, { sessionId, ...args }, owner, owner.signal);
  const issue = args => rpc('issue', { confirmed: true, expiresInMs: 60000, ...args });
  for (const clientId of ['Codex', ' codex', '', null, false, undefined, ['codex']]) await assert.rejects(issue({ clientId }), { code: 'INVALID_INPUT' });
  const ag = await issue({}), codex = await issue({ clientId: 'codex' });
  const pair = async ({ pairingId }) => JSON.parse(await readFile(join(root, `${pairingId}.json`), 'utf8'));
  assert.deepEqual((await rpc('status')).pairings.map(p => p.clientId), ['antigravity', 'codex']);
  for (const [own, other] of [[ag, codex], [codex, ag]]) {
    const file = await pair(own);
    assert.equal(file.clientId, own.clientId);
    assert.throws(() => f.grants.authorize(file.token, { ...file, clientId: other.clientId, action: 'send' }), { code: 'UNAUTHORIZED' });
    await assert.rejects(rpc('revoke', { pairingId: own.pairingId, clientId: other.clientId }), { code: 'GRANT_SCOPE_MISMATCH' });
    assert.deepEqual(await pair(own), file);
  }
  await assert.rejects(rpc('revoke', { pairingId: codex.pairingId }), { code: 'GRANT_SCOPE_MISMATCH' });
  assert.equal(f.revoked.length, 0);
  await rpc('revoke', { pairingId: codex.pairingId, clientId: 'codex' });
  assert.deepEqual(await readdir(root), [`${ag.pairingId}.json`]);
  assert.equal(f.grants.lookup(ag.pairingId).clientId, 'antigravity');
  assert.equal(f.sends(), 0);
});

test('a managed v2 session cannot be paired independently, even by the same client after a reload', async () => {
  const grants = createGrantRegistry(), operations = createOwnerOperations({ sessions: { get: () => ({}) }, grants });
  const route = createOwnerRoute('issue', { admit: () => ({ peer: peer() }) }, operations);
  for (const clientId of ['antigravity', 'codex']) {
    const reply = await route.fetch(request('issue', { sessionId: 'collab-created-fixture', clientId, confirmed: true, expiresInMs: 60000 }));
    assert.equal((await reply.json()).result.error.code, 'desktop-pairing/managed_session');
  }
  assert.deepEqual(grants.list({ owner: true }), []); await operations.close();
});

test('failed local write revokes just-issued grant and returns no secret', async () => {
  const f = fixture({ save: async () => { throw new Error('secret raw failure'); }, remove: async () => {} });
  await assert.rejects(f.operations.invoke('issue', { sessionId: 'session-fixture', confirmed: true, expiresInMs: 60000 }, peer(), signal()));
  assert.deepEqual(f.grants.list({ owner: true }), []);
  assert.equal(f.revoked.length, 1);
});

test('exact route re-admits original Request and forwards identical Peer, strict wire bounds', async () => {
  const actual = peer(); let admitted, received, calls = 0;
  const connection = { admit(req) { admitted = req; return { peer: actual }; } };
  const route = createOwnerRoute('status', connection, { invoke: async (action, args, p) => { calls++; received = p; return { action, args }; } });
  const req = request('status', { sessionId: 'session-fixture' });
  const response = await route.fetch(req); const body = await response.json();
  assert.equal(admitted, req); assert.equal(received, actual); assert.equal(body.type, 'server-response'); assert.equal(body.rpcId, 'fixture'); assert.equal(body.result.ok, true);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal((await route.fetch(request('status', {}, { peer: { principal: { kind: 'owner' } } }))).status, 400);
  const huge = new Request('http://localhost/api/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(4097) });
  assert.equal((await route.fetch(huge)).status, 413);
  const denied = createOwnerRoute('issue', { admit: () => ({ rejection: 401 }) }, { invoke: () => { throw new Error('must not call'); } });
  assert.equal((await denied.fetch(request('issue', {}))).status, 401);
  const outsider = createOwnerRoute('issue', { admit: () => ({ peer: { principal: { kind: 'collab-bridge' }, signal: signal() } }) }, {});
  assert.equal((await outsider.fetch(request('issue', {}))).status, 403);
  assert.equal(calls, 1);
});

test('owner status job reads remain scoped and never call send', async () => {
  const f = fixture(), actual = peer();
  await assert.rejects(f.operations.invoke('status', { sessionId: 'session-fixture', pairingId: 'other', jobId: 'djob-other' }, actual, signal()), /GRANT_SCOPE_MISMATCH/);
  assert.equal(f.sends(), 0);
});

test('Host lifecycle registers v1 and v2 exact routes and releases isolated locks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bridge-host-'));
  assert.ok(resolve(root).startsWith(resolve(tmpdir()) + '\\') || resolve(root).startsWith(resolve(tmpdir()) + '/'));
  const effects = [], routes = []; let disposedPolicy = false;
  try {
    await apply({ on: () => () => {}, sessionProjections: { register: async () => ({ stateOf: () => false }) }, tools: { guard() {} }, agents: { get() {}, list: () => [] }, agentPresets: { presetForSession() {}, inspectCompositions: () => [] }, workspaceRegistry: { get() {} }, sandboxPolicy: { resolve() {} }, llm: { resolveCallConfig() {} }, sessionController: { create() { throw new Error('must not create'); } }, modelController: { catalog() {} }, effect: fn => { effects.push(fn()); }, sessions: { get: () => undefined }, connection: { createPeer: () => { throw new Error('must not bind on startup'); }, admit: () => ({ rejection: 401 }), fetch: { register: route => { routes.push(route); return () => {}; } } }, remoteAccess: { registerPolicy: () => () => { disposedPolicy = true; } }, typertGateway: { invoke: () => { throw new Error('must not send'); }, stream: () => { throw new Error('must not follow'); } } }, { jobsRoot: root, creationsRoot: join(root, 'creations') }, { pairRoot: join(root, 'pairs'), policyWriters: { setSandboxMode() {}, setApprovalPolicy() {}, createNativeRoot() {} } });
    assert.equal(routes.length, 7); assert.ok(routes.every(r => r.path.startsWith('/api/desktop-collaboration-owner/')));
    assert.ok((await readdir(root)).includes('jobs.lock'));
    for (const dispose of effects.reverse()) await dispose();
    assert.equal(disposedPolicy, true); assert.equal((await readdir(root)).includes('jobs.lock'), false);
  } finally { for (const dispose of effects.reverse()) await dispose(); await rm(root, { recursive: true, force: true }); }
});

test('Client registers owned localized current-session UI with no tool or credential display', async () => {
  const source = await readFile(new URL('./client-entry.js', import.meta.url), 'utf8');
  const plugin = createPairingClient({ createElement(type, props) { return { type, props }; } });
  const { en, zh } = plugin.testing.locales; assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  const effects = []; let params, component;
  plugin.apply({ effect: fn => { effects.push(fn()); }, locale: { bind: () => k => k, register: () => () => {} }, sidebarRightTabs: { register: def => { assert.equal(def.kind, 'desktop-collaboration-pairing'); return () => {}; } }, slots: { inject: (_name, fn) => fn(), register: (def, body) => { params = def.inject('session-fixture'); component = body; return () => {}; } }, connection: { rpc: {} } });
  assert.equal(params.sessionId, 'session-fixture');
  assert.equal(component(params).props.key, 'session-fixture');
  assert.equal(component({ ...params, sessionId: 'session-other' }).props.key, 'session-other');
  assert.match(source, /mounted\.current = false; sequence\.current\+\+; pending\.current\?\.abort\(\)/);
  effects.reverse().forEach(fn => fn());
  assert.doesNotMatch(source, /innerHTML|dangerouslySetInnerHTML|\.token|Bearer|tools\.register|document\.body/);
});
