import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, rm, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createCreationGrants } from './creation-grants.mjs';
import { createCreationStore } from './creation-store.mjs';
const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal };
const model = { provider: 'fixture', model: 'small' };
const input = { confirmed: true, ownerSessionId: 'owner-session', workspaceId: 'fixture-workspace', workspacePath: resolve('fixture'), agentPreset: 'fixture', models: [model, { provider: 'fixture', model: 'large' }], defaultModel: model, sandboxMode: 'read-only', approvalPolicy: 'never', allowedTools: ['read'], expiresInMs: 60000, maxSessions: 3, maxConcurrent: 2 };
const tick = () => new Promise(r => setImmediate(r));
async function setup(t, provision, patch = {}, capacity) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-create-test-'));
  const grants = createCreationGrants(), issued = grants.issue(owner, { ...input, ...patch }), grant = grants.lookup(issued.grantId);
  const store = await createCreationStore({ root, grants, adapter: { provision }, capacity });
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  const invoke = (action, args, other = grant) => store.invoke({ grant: other, action, args });
  return { root, grants, grant, store, invoke };
}
async function settled(invoke, requestId) { for (let i = 0; i < 500; i++) { const r = await invoke('createStatus', { requestId }); if (['ready', 'unknown'].includes(r.state)) return r; await tick(); } throw Error('fixture failed to settle'); }

test('durable reservation precedes one provision; idempotent calls never resubmit or send', async t => {
  let calls = 0, s;
  s = await setup(t, async request => {
    calls++; const disk = JSON.parse(await readFile(join(s.root, `${request.operationId}.json`), 'utf8'));
    assert.equal(disk.state, 'invoking'); assert.equal(disk.candidateSessionId, request.candidateSessionId); assert.equal(request.grant.token, undefined);
    assert.equal(s.store.lookupCreation(request.candidateSessionId).active, true);
    return { sessionId: request.candidateSessionId };
  });
  const [a, b] = await Promise.all([s.invoke('create', { requestId: 'one' }), s.invoke('create', { requestId: 'one' })]); assert.equal(a.operationId, b.operationId);
  const result = await settled(s.invoke, 'one'); assert.equal(result.state, 'ready'); assert.match(result.childHandle, /^child-/); assert.equal(s.grants.lookupChild(result.childHandle, s.grant.grantId).sessionId, result.sessionId);
  assert.equal((await s.invoke('create', { requestId: 'one' })).operationId, result.operationId); assert.equal(calls, 1);
  await assert.rejects(s.invoke('create', { requestId: 'one', model: input.models[1] }), { code: 'REQUEST_CONFLICT' });
  await assert.rejects(s.invoke('create', { requestId: 'two', cwd: 'other' }), { code: 'INVALID_BODY' });
  assert.equal((await s.invoke('listCreated', {})).items.length, 1);
});
test('unknown outcomes and wrong returned identity never derive or retry and consume capacity', async t => {
  let calls = 0; const s = await setup(t, async () => { calls++; throw Error('ambiguous native side effect'); }, { maxSessions: 1, maxConcurrent: 1 });
  await s.invoke('create', { requestId: 'unknown' }); assert.equal((await settled(s.invoke, 'unknown')).state, 'unknown');
  await s.invoke('create', { requestId: 'unknown' }); assert.equal(calls, 1);
  await assert.rejects(s.invoke('create', { requestId: 'next' }), { code: 'SESSION_BUSY' });
  const other = await setup(t, async () => ({ sessionId: 'wrong' })); await other.invoke('create', { requestId: 'wrong' }); const r = await settled(other.invoke, 'wrong'); assert.equal(r.reason, 'identity-mismatch'); assert.equal(r.childHandle, undefined);
});
test('revocation during provisioning cannot derive late children, policy survives for failclosed guards', async t => {
  let release, started; const entered = new Promise(r => { started = r; });
  const s = await setup(t, request => new Promise(resolve => { release = () => resolve({ sessionId: request.candidateSessionId }); started(request); }));
  const receipt = await s.invoke('create', { requestId: 'race' }), request = await entered;
  s.grants.revoke(owner, s.grant.grantId); release();
  await s.store.close(); // Wait for the durable revoke transition and late provision callback.
  const retained = s.store.lookupCreation(request.candidateSessionId); assert.equal(retained.state, 'unknown'); assert.equal(retained.active, false); assert.equal(retained.grant.sandboxMode, 'read-only');
  await assert.rejects(s.invoke('createStatus', { requestId: 'race' }), { code: 'UNAUTHORIZED' });
});
test('different parent cannot enumerate or query prior creations even with same client/workspace', async t => {
  const s = await setup(t, async r => ({ sessionId: r.candidateSessionId })); await s.invoke('create', { requestId: 'one' }); await settled(s.invoke, 'one');
  const second = s.grants.issue(owner, input), g2 = s.grants.lookup(second.grantId);
  assert.deepEqual((await s.invoke('listCreated', {}, g2)).items, []); await assert.rejects(s.invoke('createStatus', { requestId: 'one' }, g2), { code: 'GRANT_SCOPE_MISMATCH' });
});
test('restart marks pending unknown, never replays; a live lock cannot be reclaimed', async t => {
  const s = await setup(t, async r => ({ sessionId: r.candidateSessionId })); const receipt = await s.invoke('create', { requestId: 'one' }); await settled(s.invoke, 'one');
  await assert.rejects(createCreationStore({ root: s.root, grants: s.grants, adapter: { provision() {} } }), { code: 'SESSION_BUSY' });
  await s.store.close(); const path = join(s.root, `${receipt.operationId}.json`), disk = JSON.parse(await readFile(path, 'utf8')); disk.state = 'invoking'; delete disk.sessionId; delete disk.childHandle; await writeFile(path, JSON.stringify(disk));
  const grants = createCreationGrants(); let calls = 0;
  const reloaded = await createCreationStore({ root: s.root, grants, adapter: { provision() { calls++; } } });
  assert.equal(reloaded.lookupCreation(receipt.operationId).state, 'unknown'); assert.equal(reloaded.lookupCreation(receipt.operationId).active, false); assert.equal(calls, 0); await reloaded.close();
});
test('stored policy rejects extra secret fields and oversized records', async t => {
  const s = await setup(t, async r => ({ sessionId: r.candidateSessionId })); const receipt = await s.invoke('create', { requestId: 'one' }); await settled(s.invoke, 'one'); await s.store.close();
  const path = join(s.root, `${receipt.operationId}.json`), disk = JSON.parse(await readFile(path, 'utf8')); disk.grant.token = 'secret'; await writeFile(path, JSON.stringify(disk));
  await assert.rejects(createCreationStore({ root: s.root, grants: createCreationGrants(), adapter: { provision() {} } }), { code: 'BRIDGE_FAILED' });
  assert.ok(!(await readdir(s.root)).includes('creations.lock'));
});
test('expiry aborts pending provision without replay, using injected clock and timer', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-create-expiry-'));
  let now = 1000, expire, started;
  const entered = new Promise(r => { started = r; });
  const grants = createCreationGrants({ clock: () => now }); const issued = grants.issue(owner, input), grant = grants.lookup(issued.grantId);
  const store = await createCreationStore({ root, grants, clock: () => now, setTimer: fn => { expire = fn; return {}; }, clearTimer() {}, adapter: { provision: request => { started(request); return new Promise(() => {}); } } });
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  const receipt = await store.invoke({ grant, action: 'create', args: { requestId: 'expire' } }); const request = await entered;
  now += 60000; expire(); assert.equal(request.signal.aborted, true); assert.equal(store.lookupCreation(receipt.operationId).active, false);
  await store.close(); assert.equal(store.lookupCreation(receipt.operationId).state, 'unknown');
});
test('close settles even if native provision ignores cancellation; no authority revives', async t => {
  let started; const entered = new Promise(r => { started = r; });
  const s = await setup(t, () => { started(); return new Promise(() => {}); });
  const receipt = await s.invoke('create', { requestId: 'stalled' }); await entered;
  await s.store.close(); assert.equal(s.store.lookupCreation(receipt.operationId).state, 'unknown');
});

test('capacity archives only inactive confirmed records; both guard lookups survive interrupted archival and restart', async t => {
  const s = await setup(t, async r => ({ sessionId: r.candidateSessionId }), {}, 1);
  await s.invoke('create', { requestId: 'one' }); const one = await settled(s.invoke, 'one');
  const next = s.grants.lookup(s.grants.issue(owner, input).grantId);
  await assert.rejects(s.invoke('create', { requestId: 'two' }, next), { code: 'SESSION_BUSY' });
  assert.equal((await s.invoke('create', { requestId: 'one' })).operationId, one.operationId);
  s.grants.retire(s.grant.grantId);
  await mkdir(join(s.root, 'archive'));
  const name = `${one.operationId}.json`;
  await link(join(s.root, name), join(s.root, 'archive', name)); // crash after first link
  await s.invoke('create', { requestId: 'two' }, next);
  assert.equal((await settled((a, b) => s.invoke(a, b, next), 'two')).state, 'ready');
  assert.equal((await readdir(s.root)).filter(x => x.endsWith('.json')).length, 1);
  assert.equal(s.store.lookupCreation(one.operationId).active, false);
  await s.store.close();
  const reopened = await createCreationStore({ root: s.root, grants: createCreationGrants(), adapter: { provision: assert.fail } });
  try {
    const record = reopened.lookupCreation(one.sessionId);
    assert.deepEqual(record, reopened.lookupCreation(one.operationId));
    assert.equal(record.active, false); assert.equal(record.grant.grantId, s.grant.grantId);
    assert.equal(record.grant.sandboxMode, 'read-only');
  } finally { await reopened.close(); }
});

test('unknown creations never leave the working set to make room for another grant', async t => {
  const s = await setup(t, async () => { throw Error('uncertain'); }, {}, 1);
  await s.invoke('create', { requestId: 'one' }); const one = await settled(s.invoke, 'one');
  s.grants.retire(s.grant.grantId);
  const next = s.grants.lookup(s.grants.issue(owner, input).grantId);
  await assert.rejects(s.invoke('create', { requestId: 'two' }, next), { code: 'SESSION_BUSY' });
  assert.equal(s.store.lookupCreation(one.operationId).state, 'unknown');
  assert.ok(!(await readdir(s.root)).includes('archive'));
});
