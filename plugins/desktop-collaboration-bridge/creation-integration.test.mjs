import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, realpath } from 'node:fs/promises';
import { createPairingClient } from './client-entry.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGrantRegistry, bridgeError } from './grants.mjs';
import { createCreationGrants, sameCreationModel } from './creation-grants.mjs';
import { createCreationStore } from './creation-store.mjs';
import { createCreationRouter } from './creation-router.mjs';
import { startBridgeListener } from './transport.mjs';
import { createPairFiles, createOwnerOperations, createOwnerRoute, OWNER_PREFIX } from './index.js';
import { createOwnerCreationOperations } from './owner-creation.mjs';
import { createDesktopClient } from '../../integrations/antigravity-codex-mcp/desktop-client.mjs';

// Integration of real protocol/storage/registry/router/client, over an ephemeral
// loopback server. Native DSH and prompt execution are explicit fakes. No profile,
// real Session, provider, model generation, or actual owner credential is touched.
const modelA = { provider: 'fixture', model: 'a' }, modelB = { provider: 'fixture', model: 'b' };
const clone = x => structuredClone(x);
async function harness(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-creation-integration-'));
  const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  const legacy = createGrantRegistry(), parents = createCreationGrants({ hostInstanceId: legacy.hostInstanceId });
  const combined = {
    lookup: id => legacy.lookup(id) ?? parents.lookup(id),
    authorize(token, request) { try { return legacy.authorize(token, request); } catch (e) { if (e.code !== 'UNAUTHORIZED') throw e; return parents.authorize(token, request); } },
  };
  const sessions = new Map(), nativeCalls = [], jobsMap = new Map(), bound = new Map(), retired = [];
  const adapter = {
    bindCreated(parentId, childId) { const child = parents.lookupChild(childId, parentId); bound.set(childId, child.sessionId); },
    async retireGrant(id) { bound.delete(id); retired.push(id); },
  };
  const creationAdapter = {
    async provision(request) { nativeCalls.push(clone({ ...request, signal: undefined })); sessions.set(request.candidateSessionId, { model: clone(request.model), parentId: request.grant.grantId }); return { sessionId: request.candidateSessionId }; },
    getModel({ grant, sessionId }) { const session = sessions.get(sessionId); if (!session || session.parentId !== grant.grantId) throw bridgeError('GRANT_SCOPE_MISMATCH', 'fixture mismatch'); return { sessionId, model: clone(session.model) }; },
    setModel({ grant, sessionId, model }) { if (!grant.models.some(m => sameCreationModel(m, model))) throw bridgeError('MODEL_NOT_ALLOWED', 'fixture model not allowed'); const session = sessions.get(sessionId); if (!session || session.parentId !== grant.grantId) throw bridgeError('GRANT_SCOPE_MISMATCH', 'fixture mismatch'); session.model = clone(model); return { sessionId, model: clone(model) }; },
  };
  const jobs = {
    async readSession({ currentGrant, sessionId }) { const current = combined.lookup(currentGrant.grantId); if (!current || current.sessionId !== sessionId) throw bridgeError('GRANT_SCOPE_MISMATCH', 'fixture mismatch'); return { jobs: [...jobsMap.values()].filter(j => j.grantId === current.grantId).map(clone) }; },
    async invoke({ grant, action, args }) {
      const current = combined.lookup(grant.grantId); if (!current || current.sessionId !== grant.sessionId) throw bridgeError('UNAUTHORIZED', 'fixture inactive');
      if (action === 'send') {
        const prior = [...jobsMap.values()].find(j => j.grantId === grant.grantId && j.requestId === args.requestId);
        if (prior) { if (prior.prompt !== args.prompt) throw bridgeError('REQUEST_CONFLICT', 'fixture conflict'); return clone(prior); }
        const job = { jobId: `job-${jobsMap.size + 1}`, grantId: grant.grantId, sessionId: grant.sessionId, requestId: args.requestId, prompt: args.prompt, state: 'accepted' }; jobsMap.set(job.jobId, job); return clone(job);
      }
      const job = jobsMap.get(args.jobId); if (!job || job.grantId !== grant.grantId || job.sessionId !== grant.sessionId) throw bridgeError('GRANT_SCOPE_MISMATCH', 'fixture mismatch');
      if (action === 'result') return { jobId: job.jobId, state: job.state, result: job.state === 'completed' ? { answer: `fixture ${job.requestId}`, verified: false } : null };
      if (action === 'events') return { jobId: job.jobId, events: [], nextSeq: 0, state: job.state };
      return clone(job);
    },
  };
  const store = await createCreationStore({ root: join(root, 'creations'), grants: parents, adapter: creationAdapter });
  const router = createCreationRouter({ grants: parents, store, adapter, jobs, creationAdapter });
  const listener = await startBridgeListener({ grants: combined, adapter: { invoke: request => request.grant.kind === 'workspace-create' ? router.invoke(request) : jobs.invoke(request) } });
  const files = createPairFiles(join(root, 'pairings')), client = createDesktopClient({ root: join(root, 'pairings') });
  t.after(async () => { parents.clear(); legacy.clear(); await listener.close(); await router.close(); await store.close(); await files.close(); await rm(root, { recursive: true, force: true }); });
  async function issue(patch = {}) {
    const p = parents.issue(owner, { confirmed: true, ownerSessionId: 'owner-fixture', workspaceId: 'workspace-fixture', workspacePath: root, agentPreset: 'fixture', models: [modelA, modelB], defaultModel: modelA, sandboxMode: 'read-only', approvalPolicy: 'never', allowedTools: ['read'], expiresInMs: 60000, maxSessions: 4, maxConcurrent: 2, ...patch });
    await files.save(p, listener.url); return p;
  }
  const call = (p, action, args = {}) => client(action, { pairingId: p.grantId, ...args });
  async function create(p, requestId, caller = client) {
    const input = { pairingId: p.grantId, requestId };
    const receipt = await caller('create', input);
    for (let n = 0; n < 50; n++) { const r = await caller('createStatus', input); if (r.state === 'ready') return r; assert.notEqual(r.state, 'unknown'); }
    throw Error(`fixture create did not become ready: ${receipt.operationId}`);
  }
  return { root, owner, parents, legacy, nativeCalls, jobsMap, bound, retired, issue, call, create, files, listener, store };
}

test('owner route + client helpers: stale catalog is rejected on the actual wire, fresh consent scopes the grant', async t => {
  const h = await harness(t), path = await realpath(h.root), sessionId = 'source';
  const key = {}, efforts = [{ id: 'low' }];
  const ctx = {
    sessions: { get: () => ({ header: { cwd: path } }) },
    workspaceRegistry: { list: () => [{ id: 'workspace', path, sessionIds: [sessionId] }] },
    agentPresets: {
      list: async () => [{ id: 'standard' }], inspectCompositions: () => [{ id: 'standard', modules: [], leakedServices: [] }],
      acquireScope: async () => ({ key, async [Symbol.asyncDispose]() {} }),
    },
    tools: { getAll: scope => scope === key ? [{ name: 'read' }] : [] },
    modelController: { catalog: async () => ({ groups: [{ id: 'fixture', models: [{ id: 'a', reasoning: { efforts } }] }] }) },
  };
  const ops = createOwnerCreationOperations({ ctx, grants: h.parents, store: h.store, files: h.files, url: h.listener.url });
  t.after(() => ops.close());
  async function rpc(endpoint, payload) {
    const route = createOwnerRoute(endpoint, { admit: () => ({ peer: h.owner }) }, ops);
    const request = new Request('http://localhost' + route.path, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', method: `${OWNER_PREFIX}/${endpoint}`, rpcId: 'fixture', payload }) });
    return (await (await route.fetch(request)).json()).result;
  }
  const api = createPairingClient({}).testing;
  const options = (await rpc('creation-options', { sessionId })).value;
  const form = { ...api.blankCreation(), preset: 'standard', allowedModels: [modelA], defaultKey: api.routeKey(modelA), defaultEffort: 'low', toolAllowlist: ['read'], confirmed: true };
  const payload = api.creationPayload(sessionId, form, options);
  efforts.push({ id: 'high' });
  const stale = await rpc('creation-issue', payload);
  assert.equal(stale.error.code, 'desktop-pairing/confirmation_required');
  assert.equal(h.parents.list(h.owner).length, 0);
  const refreshed = (await rpc('creation-options', { sessionId })).value;
  const issued = await rpc('creation-issue', api.creationPayload(sessionId, form, refreshed));
  assert.deepEqual(issued.value.models, efforts.map(e => ({ ...modelA, reasoningEffort: e.id })));
  assert.equal(h.nativeCalls.length, 0);
  assert.equal(Object.hasOwn(issued.value, 'optionsSnapshot'), false);
  assert.equal(issued.value.clientId, 'antigravity');
  const codexForm = api.creationEdit(form, { clientId: 'codex' });
  const input = api.creationPayload(sessionId, { ...codexForm, confirmed: true }, refreshed);
  for (const clientId of [null, 'Codex', ' codex', '', false, ['codex']]) {
    assert.equal((await rpc('creation-issue', { ...input, clientId })).error.code, 'desktop-pairing/invalid_input');
  }
  const codex = (await rpc('creation-issue', input)).value;
  assert.equal(codex.clientId, 'codex'); assert.equal(codex.token, undefined);
  const { pairingId } = codex;
  const pairFile = join(h.root, 'pairings', `${pairingId}.json`);
  const pair = JSON.parse(await readFile(pairFile, 'utf8'));
  assert.equal(pair.clientId, 'codex');
  const wrongClient = await fetch(new URL('/collaboration/listCreated', h.listener.url), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pair.token}` }, body: JSON.stringify({ hostInstanceId: pair.hostInstanceId, clientId: 'antigravity' }) });
  assert.equal(wrongClient.status, 401); await wrongClient.arrayBuffer();
  const v1 = createOwnerOperations({ sessions: ctx.sessions, grants: h.legacy, files: h.files, adapter: { revoke() { assert.fail('must not retire a v2 grant'); } } });
  await assert.rejects(v1.invoke('revoke', { sessionId, pairingId, clientId: 'codex' }, h.owner, h.owner.signal), { code: 'GRANT_SCOPE_MISMATCH' });
  await v1.close();
  assert.equal((await rpc('creation-revoke', { sessionId, pairingId })).error.code, 'desktop-pairing/grant_scope_mismatch');
  const client = createDesktopClient({ root: join(h.root, 'pairings'), clientId: 'codex' });
  await assert.rejects(client('listCreated', { pairingId: issued.value.pairingId }), { code: 'PAIRING_UNAVAILABLE' });
  await assert.rejects(h.call(pair, 'listCreated'), { code: 'PAIRING_UNAVAILABLE' });
  const requestId = 'same-stable-id';
  const created = await h.create(pair, requestId, client);
  const ag = { grantId: issued.value.pairingId }, agChild = await h.create(ag, requestId);
  const child = h.parents.lookupChild(created.childHandle, pairingId);
  assert.equal(child.clientId, 'codex'); assert.notEqual(child.sessionId, agChild.sessionId);
  assert.equal(h.store.lookupCreation(created.operationId).grant.clientId, 'codex');
  for (const [action, extra] of [['getModel', {}], ['setModel', { model: input.defaultModel }], ['send', { prompt: 'fixture', requestId }], ['events', { jobId: 'foreign' }]]) {
    await assert.rejects(client(action, { pairingId, childHandle: agChild.childHandle, ...extra }), { code: 'GRANT_SCOPE_MISMATCH' });
    await assert.rejects(h.call(ag, action, { childHandle: child.grantId, ...extra }), { code: 'GRANT_SCOPE_MISMATCH' });
  }
  const receipt = await client('send', { pairingId, childHandle: child.grantId, requestId, prompt: 'fixture' });
  assert.equal(receipt.sessionId, created.sessionId);
  const records = (await rpc('creation-status', { sessionId })).value;
  assert.deepEqual(records.grants.map(g => g.clientId), ['antigravity', 'codex']);
  assert.equal(records.creations.find(c => c.pairingId === pairingId).clientId, 'codex');
  assert.equal((await rpc('creation-revoke', { sessionId, pairingId, clientId: 'codex' })).value.revoked, true);
  await assert.rejects(readFile(pairFile), { code: 'ENOENT' });
  assert.equal(h.parents.lookup(child.grantId), null); assert.equal(h.bound.has(child.grantId), false);
  assert.equal((await h.call(ag, 'createStatus', { requestId })).childHandle, agChild.childHandle);
});

test('HTTP integration: owner pairing creates a real ledger child, three sends and idle model switches stay scoped', async t => {
  const h = await harness(t), parent = await h.issue(), created = await h.create(parent, 'create-one');
  assert.equal(h.nativeCalls.length, 1); assert.equal(h.nativeCalls[0].candidateSessionId, created.sessionId);
  const pair = JSON.parse(await readFile(join(h.root, 'pairings', `${parent.grantId}.json`), 'utf8')); assert.equal(pair.schemaVersion, 2); assert.equal(pair.kind, 'workspace-create');
  assert.equal(JSON.stringify(created).includes(parent.token), false); assert.equal(JSON.stringify(h.store.lookupCreation(created.operationId)).includes(parent.token), false);
  const child = { childHandle: created.childHandle };
  assert.deepEqual((await h.call(parent, 'getModel', child)).model, modelA);
  // send exercises router's internal listCreated(limit:100) against the real store.
  for (let round = 1; round <= 3; round++) {
    const requestId = `round-${round}`, sent = await h.call(parent, 'send', { ...child, requestId, prompt: `fixture prompt ${round}` });
    assert.equal((await h.call(parent, 'status', { ...child, jobId: sent.jobId })).state, 'accepted');
    await assert.rejects(h.call(parent, 'setModel', { ...child, model: modelB }), { code: 'SESSION_BUSY' });
    assert.equal((await h.call(parent, 'send', { ...child, requestId, prompt: `fixture prompt ${round}` })).jobId, sent.jobId);
    h.jobsMap.get(sent.jobId).state = 'completed';
    const result = await h.call(parent, 'result', { ...child, jobId: sent.jobId }); assert.equal(result.state, 'completed'); assert.equal(result.result.verified, false);
    const selected = round % 2 ? modelB : modelA; assert.deepEqual((await h.call(parent, 'setModel', { ...child, model: selected })).model, selected); assert.deepEqual((await h.call(parent, 'getModel', child)).model, selected);
  }
  const unresolved = [...h.jobsMap.values()][0]; unresolved.state = 'unknown';
  await assert.rejects(h.call(parent, 'setModel', { ...child, model: modelA }), { code: 'SESSION_BUSY' });
  unresolved.state = 'completed';
  assert.equal(h.jobsMap.size, 3); assert.equal(h.nativeCalls.length, 1); assert.equal(h.bound.get(created.childHandle), created.sessionId);
  await assert.rejects(h.call(parent, 'setModel', { ...child, model: { provider: 'fixture', model: 'not-granted' } }), { code: 'MODEL_NOT_ALLOWED' });
  assert.equal((await h.call(parent, 'listCreated', { limit: 100 })).items.length, 1);
});

test('HTTP integration: explicit reasoning is accepted only when granted; denied create consumes no quota', async t => {
  const h = await harness(t), parent = await h.issue();
  const low = { ...modelA, reasoningEffort: 'low' };
  await assert.rejects(h.call(parent, 'create', { requestId: 'ungranted-low', model: low }), error => {
    assert.equal(error.code, 'MODEL_NOT_ALLOWED');
    assert.match(error.message, /outside the authorization snapshot/);
    assert.doesNotMatch(error.message, /Bearer|127\.0\.0\.1/);
    return true;
  });
  assert.equal((await h.call(parent, 'listCreated')).items.length, 0);
  assert.equal(h.nativeCalls.length, 0);
  const created = await h.create(parent, 'default');
  await assert.rejects(h.call(parent, 'setModel', { childHandle: created.childHandle, model: low }), { code: 'MODEL_NOT_ALLOWED' });
  assert.deepEqual((await h.call(parent, 'getModel', { childHandle: created.childHandle })).model, modelA);
  const authorized = await h.issue({ models: [low], defaultModel: low });
  await h.call(authorized, 'create', { requestId: 'allowed-low', model: low });
  const ready = await h.create(authorized, 'allowed-low');
  assert.deepEqual((await h.call(authorized, 'getModel', { childHandle: ready.childHandle })).model, low);
});

test('HTTP integration: exact catalog snapshot allows low to high and second model; 528-tuple ledger reloads without authority', async t => {
  const h = await harness(t);
  const models = Array.from({ length: 16 }, (_, i) => [{ provider: 'fixture', model: `m${i}` }, ...Array.from({ length: 32 }, (_, j) => ({ provider: 'fixture', model: `m${i}`, reasoningEffort: j === 0 ? 'low' : j === 1 ? 'high' : `e${j}` }))]).flat();
  const low = models[1], high = models[2], second = models[34];
  const parent = await h.issue({ models, defaultModel: low }), created = await h.create(parent, 'snapshot');
  const child = { childHandle: created.childHandle };
  assert.deepEqual((await h.call(parent, 'getModel', child)).model, low);
  for (const model of [high, second, low]) {
    assert.deepEqual((await h.call(parent, 'setModel', { ...child, model })).model, model);
    assert.deepEqual((await h.call(parent, 'getModel', child)).model, model);
  }
  await assert.rejects(h.call(parent, 'setModel', { ...child, model: { ...low, reasoningEffort: 'later-catalog-effort' } }), { code: 'MODEL_NOT_ALLOWED' });
  await assert.rejects(h.call(parent, 'setModel', { ...child, model: { provider: 'fixture', model: 'not-selected' } }), { code: 'MODEL_NOT_ALLOWED' });
  const pairText = await readFile(join(h.root, 'pairings', `${parent.grantId}.json`), 'utf8');
  const pair = JSON.parse(pairText);
  assert.deepEqual(Object.keys(pair).sort(), ['schemaVersion', 'kind', 'grantId', 'hostInstanceId', 'clientId', 'token', 'expiresAt', 'url'].sort());
  assert.ok(Buffer.byteLength(pairText) < 1024, 'pair files contain no expanded models');
  const recordText = await readFile(join(h.root, 'creations', `${created.operationId}.json`), 'utf8');
  assert.ok(Buffer.byteLength(recordText) < 128 * 1024);
  const record = JSON.parse(recordText);
  assert.equal(record.grant.models.length, 528);
  assert.equal(Object.hasOwn(record.grant, 'modelScope'), false);
  assert.equal(recordText.includes(parent.token), false);
  await h.store.close();
  const restarted = await createCreationStore({ root: join(h.root, 'creations'), grants: createCreationGrants(), adapter: { async provision() { assert.fail('restart must not provision'); } } });
  try {
    const reloaded = restarted.lookupCreation(created.operationId);
    assert.deepEqual(reloaded.grant.models, models);
    assert.equal(reloaded.state, 'ready'); assert.equal(reloaded.active, false);
  } finally { await restarted.close(); }
});

test('HTTP integration: cross-child jobs, cross-parent handles and absent handles fail; revoke retires bound children', async t => {
  const h = await harness(t), parent = await h.issue(), other = await h.issue();
  const first = await h.create(parent, 'one'), second = await h.create(parent, 'two');
  const job = await h.call(parent, 'send', { childHandle: first.childHandle, requestId: 'job-one', prompt: 'fixture' });
  await assert.rejects(h.call(parent, 'status', { childHandle: second.childHandle, jobId: job.jobId }), { code: 'GRANT_SCOPE_MISMATCH' });
  await assert.rejects(h.call(other, 'getModel', { childHandle: first.childHandle }), { code: 'GRANT_SCOPE_MISMATCH' });
  await assert.rejects(h.call(other, 'createStatus', { requestId: 'one' }), { code: 'GRANT_SCOPE_MISMATCH' });
  assert.deepEqual((await h.call(other, 'listCreated')).items, []);
  await assert.rejects(h.call(parent, 'send', { requestId: 'missing', prompt: 'fixture' }), { code: 'INVALID_INPUT' });
  h.parents.revoke(h.owner, parent.grantId);
  await assert.rejects(h.call(parent, 'getModel', { childHandle: first.childHandle }), { code: 'UNAUTHORIZED' });
  assert.equal(h.parents.lookup(first.childHandle), null); assert.equal(h.parents.lookup(second.childHandle), null); assert.equal(h.bound.size, 0); assert.ok(h.retired.includes(first.childHandle));
});

test('HTTP integration: v1 pairing still sends but refuses create on client and server; count cap and replay agree', async t => {
  const h = await harness(t);
  const old = h.legacy.issue({ owner: true }, { sessionId: 'existing-session', clientId: 'antigravity', confirmed: true }); await h.files.save(old, h.listener.url);
  assert.equal((await h.call(old, 'send', { requestId: 'old-send', prompt: 'v1 fixture' })).sessionId, 'existing-session');
  await assert.rejects(h.call(old, 'create', { requestId: 'cannot-create' }), { code: 'PROTOCOL_MISMATCH' });
  const raw = await fetch(new URL('/collaboration/create', h.listener.url), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${old.token}` }, body: JSON.stringify({ hostInstanceId: old.hostInstanceId, clientId: old.clientId, requestId: 'cannot-create' }) }); assert.equal(raw.status, 401); assert.equal((await raw.json()).error.code, 'UNAUTHORIZED');
  const parent = await h.issue({ maxSessions: 1, maxConcurrent: 1 }), created = await h.create(parent, 'limited');
  assert.equal((await h.call(parent, 'create', { requestId: 'limited' })).operationId, created.operationId);
  await assert.rejects(h.call(parent, 'create', { requestId: 'over-limit' }), { code: 'SESSION_BUSY' });
  assert.equal(h.nativeCalls.length, 1);
});
