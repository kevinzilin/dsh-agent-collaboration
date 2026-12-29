import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOwnerCreationOperations } from './owner-creation.mjs';
import { createCreationGrants } from './creation-grants.mjs';
import { createCreationStore } from './creation-store.mjs';
async function setup(t, clock) {
 const cleanup = [];
 const root = await mkdtemp(join(tmpdir(), 'owner-create-')); t.after(async () => { for (const close of cleanup) await close(); await rm(root, { recursive: true, force: true }); });
 const path = await realpath(root), peer = { principal: { kind: 'owner' }, signal: new AbortController().signal };
 const workspace = { id: 'w1', path, sessionIds: ['s1'] }; const grants = createCreationGrants({ clock }); let writes = 0;
 const keys = { standard: {}, minimal: {} }, released = [];
 const ctx = {
   sessions: { get: id => workspace.sessionIds.includes(id) ? { header: { cwd: path } } : null }, workspaceRegistry: { list: () => [workspace] },
   agents: { get: () => ({ id: 's1' }) }, shell: { sandboxMode: 'workspace-write' },
   tools: { getAll: key => (key === keys.minimal ? ['pwsh'] : key === keys.standard ? ['read', 'pwsh', 'plugin_manager'] : ['write']).map(name => ({ name })) },
   agentPresets: {
     list: async () => [{ id: 'standard' }, { id: 'minimal' }, { id: 'ptc' }],
     inspectCompositions: () => [{ id: 'standard', modules: [{ moduleName: '@deepseek-ai/dsh-tool-registry-native' }], leakedServices: [] }, { id: 'minimal', modules: [], leakedServices: [] }, { id: 'ptc', modules: [{ moduleName: '@deepseek-ai/dsh-tool-registry-ptc' }], leakedServices: [] }],
     acquireScope: async id => ({ key: keys[id], async [Symbol.asyncDispose]() { released.push(id); } }),
   },
   modelController: { catalog: async () => ({ groups: [{ id: 'p', models: [{ id: 'm', reasoning: { efforts: [{ id: 'high' }] } }] }] }) },
 };
 const files = { save: async () => { writes++; }, remove: async () => {} };
 const ops = createOwnerCreationOperations({ ctx, grants, store: { invoke: async () => ({ items: [] }) }, files, url: 'http://127.0.0.1:12345' }); t.after(() => ops.close());
 const refresh = async () => ops.invoke('creation-options', { sessionId: 's1' }, peer, peer.signal);
 const { modelScope, optionsSnapshot } = await refresh();
 const input = { sessionId: 's1', confirmed: true, preset: 'standard', modelScope, optionsSnapshot, allowedModels: [route], defaultModel: high, sandbox: 'workspace-write', approval: 'never', toolAllowlist: ['read', 'pwsh'], maxSessions: 3, maxConcurrent: 1, expiresInMs: 60000 };
 return { ctx, path, cleanup, ops, grants, peer, input, files, keys, released, workspace, refresh, writes: () => writes };
}
test('owner options use existing workspace and filtered tools; issue never creates a session', async t => {
 const f = await setup(t); const options = await f.ops.invoke('creation-options', { sessionId: 's1' }, f.peer, f.peer.signal);
 assert.equal(options.protocolVersion, 2); assert.equal(options.tools, undefined);
 assert.deepEqual(options.presets.map(p => [p.id, p.tools.map(t => t.name)]), [['standard', ['read', 'pwsh']], ['minimal', ['pwsh']]]);
 assert.deepEqual(f.released, ['standard', 'minimal', 'standard', 'minimal']);
 await assert.rejects(f.ops.invoke('creation-issue', { ...f.input, preset: 'minimal', toolAllowlist: ['read'] }, f.peer, f.peer.signal), { code: 'INVALID_INPUT' });
 const issued = await f.ops.invoke('creation-issue', f.input, f.peer, f.peer.signal);
 assert.equal(issued.sandboxMode, 'workspace-write'); assert.equal(issued.token, undefined); assert.equal(f.writes(), 1);
 await f.ops.invoke('creation-revoke', { sessionId: 's1', pairingId: issued.pairingId }, f.peer, f.peer.signal);
 assert.equal(f.grants.lookup(issued.pairingId), null);
});
test('owner cannot accidentally grant unknown routes, widened tools, cwd or unconfirmed config', async t => {
 const f = await setup(t);
 for (const input of [{ ...f.input, confirmed: false }, { ...f.input, cwd: 'C:\\' }, { ...f.input, toolAllowlist: ['plugin_manager'] }, { ...f.input, allowedModels: [{ provider: 'p', model: 'unknown' }] }, { ...f.input, defaultModel: { provider: 'p', model: 'm' } }]) await assert.rejects(f.ops.invoke('creation-issue', input, f.peer, f.peer.signal));
 assert.equal(f.writes(), 0);
 await assert.rejects(f.ops.invoke('creation-options', { sessionId: 's1' }, { principal: { kind: 'collab-bridge' } }, f.peer.signal), { code: 'OWNER_REQUIRED' });
});
test('owner disconnect after pairing write retires grant without faking owner liveness', async t => {
 const f = await setup(t), control = new AbortController();
 f.files.save = async () => { control.abort(); };
 const peer = { principal: { kind: 'owner' }, signal: control.signal };
 await assert.rejects(f.ops.invoke('creation-issue', f.input, peer, control.signal), { code: 'OWNER_REQUIRED' });
 assert.equal(f.grants.list(f.peer).length, 0);
});

const scope = 'catalog-efforts-v3';
const route = { provider: 'p', model: 'm' };
const low = { ...route, reasoningEffort: 'low' }, high = { ...route, reasoningEffort: 'high' };
async function setCatalog(f, models) {
  f.ctx.modelController.catalog = async () => ({ groups: [{ id: 'p', models }] });
  f.input.optionsSnapshot = (await f.refresh()).optionsSnapshot;
}
const catalogModels = () => [{ id: 'm', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }, { id: 'second' }];
const scopedInput = f => ({ ...f.input, modelScope: scope, allowedModels: [route, { provider: 'p', model: 'second' }], defaultModel: low });

test('explicit catalog scope snapshots all supported exact efforts and independent default; no mode is persisted', async t => {
 const f = await setup(t); await setCatalog(f, catalogModels());
 const options = await f.ops.invoke('creation-options', { sessionId: 's1' }, f.peer, f.peer.signal);
 assert.equal(options.modelScope, scope);
 const issued = await f.ops.invoke('creation-issue', scopedInput(f), f.peer, f.peer.signal);
 assert.deepEqual(issued.models, [low, high, { provider: 'p', model: 'second' }]);
 assert.deepEqual(issued.defaultModel, low);
 const grant = f.grants.lookup(issued.pairingId);
 assert.equal(Object.hasOwn(grant, 'modelScope'), false);
 assert.equal(Object.hasOwn(grant, 'allowedModels'), false);
 // Exercise the real durable store's exact-combination validation, without DSH.
 const calls = [];
 const store = await createCreationStore({ root: join(f.path, 'ledger'), grants: f.grants, adapter: { async provision(request) { calls.push(request); return { sessionId: request.candidateSessionId }; } } });
 f.cleanup.push(() => store.close());
 for (const [index, model] of [low, high, { provider: 'p', model: 'second' }].entries()) {
   const args = { requestId: `allowed-${index}`, model };
   await store.invoke({ grant, action: 'create', args });
   // Drain scheduled fake provisioning via an actual event-loop turn.
   for (let n = 0; n < 100; n++) {
     const status = await store.invoke({ grant, action: 'createStatus', args: { requestId: args.requestId } });
     if (status.state === 'ready') break;
     assert.notEqual(status.state, 'unknown');
     await new Promise(resolve => setTimeout(resolve, 1));
   }
   assert.equal((await store.invoke({ grant, action: 'createStatus', args: { requestId: args.requestId } })).state, 'ready');
 }
 assert.deepEqual(calls.map(c => c.model), [low, high, { provider: 'p', model: 'second' }]);
 await setCatalog(f, [{ id: 'm', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'new-effort' }] } }, { id: 'second' }]);
 await f.ops.invoke('creation-options', { sessionId: 's1' }, f.peer, f.peer.signal);
 assert.deepEqual(f.grants.lookup(issued.pairingId), grant);
 for (const model of [route, { ...route, reasoningEffort: 'off' }, { ...route, reasoningEffort: 'new-effort' }, { provider: 'p', model: 'not-authorized' }]) {
   await assert.rejects(store.invoke({ grant, action: 'create', args: { requestId: 'denied', model } }), { code: 'MODEL_NOT_ALLOWED' });
 }
 assert.equal(calls.length, 3);
});

test('a catalog or workspace change invalidates consent, even for non-default effort growth', async t => {
 const f = await setup(t); await setCatalog(f, catalogModels());
 const stale = scopedInput(f);
 const changes = [
   [{ id: 'm', reasoning: { efforts: ['low', 'high', 'max'].map(id => ({ id })) } }, { id: 'second' }],
   [catalogModels()[0], { id: 'second', reasoning: { efforts: [{ id: 'new' }] } }],
   [{ id: 'm', reasoning: { efforts: [{ id: 'low' }] } }, { id: 'second' }],
 ];
 for (const models of changes) {
   await setCatalog(f, models);
   await assert.rejects(f.ops.invoke('creation-issue', stale, f.peer, f.peer.signal), { code: 'CONFIRMATION_REQUIRED' });
 }
 await setCatalog(f, catalogModels());
 f.workspace.sessionIds.push('s2');
 await assert.rejects(f.ops.invoke('creation-issue', { ...stale, sessionId: 's2' }, f.peer, f.peer.signal), { code: 'CONFIRMATION_REQUIRED' });
 f.workspace.id = 'another';
 await assert.rejects(f.ops.invoke('creation-issue', stale, f.peer, f.peer.signal), { code: 'CONFIRMATION_REQUIRED' });
 assert.equal(f.writes(), 0);
 const fresh = { ...stale, optionsSnapshot: (await f.refresh()).optionsSnapshot };
 const issued = await f.ops.invoke('creation-issue', fresh, f.peer, f.peer.signal);
 assert.equal(issued.workspaceId, 'another'); assert.deepEqual(issued.models, [low, high, { provider: 'p', model: 'second' }]);
});

test('catalog scope rejects unsupported default, implicit authorization, duplicate routes and extra effort fields', async t => {
 const f = await setup(t); await setCatalog(f, catalogModels());
 const input = scopedInput(f);
 for (const [patch, code] of [
   [{ defaultModel: { ...route, reasoningEffort: 'unsupported' } }, 'MODEL_UNAVAILABLE'],
   [{ allowedModels: [{ provider: 'p', model: 'second' }] }, 'MODEL_NOT_ALLOWED'],
   [{ allowedModels: [low] }, 'INVALID_INPUT'],
   [{ allowedModels: [{ ...route, reasoningEffort: undefined }] }, 'INVALID_INPUT'],
   [{ allowedModels: [route, route] }, 'INVALID_INPUT'],
   [{ allowedModels: Array.from({ length: 17 }, () => route) }, 'INVALID_INPUT'],
   [{ modelScope: 'wildcard' }, 'CONFIRMATION_REQUIRED'],
   [{ allowedModels: [] }, 'INVALID_INPUT'],
 ]) await assert.rejects(f.ops.invoke('creation-issue', { ...input, ...patch }, f.peer, f.peer.signal), { code });
 assert.equal(f.writes(), 0);
 assert.equal(f.grants.list(f.peer).length, 0);
});

test('no-effort catalogs permit omitted, never invent none; malformed or unbounded efforts fail closed', async t => {
 const f = await setup(t); await setCatalog(f, [{ id: 'm' }]);
 const input = { ...scopedInput(f), allowedModels: [route], defaultModel: route };
 const issued = await f.ops.invoke('creation-issue', input, f.peer, f.peer.signal);
 assert.deepEqual(issued.models, [route]);
 await assert.rejects(f.ops.invoke('creation-issue', { ...input, defaultModel: { ...route, reasoningEffort: 'none' } }, f.peer, f.peer.signal), { code: 'MODEL_UNAVAILABLE' });
 for (const ids of [Array.from({ length: 33 }, (_, i) => `effort-${i}`), ['x'.repeat(65)], ['low', 'low'], ['']]) {
   await setCatalog(f, [{ id: 'm', reasoning: { efforts: ids.map(id => ({ id })) } }]);
   await assert.rejects(f.ops.invoke('creation-issue', { ...input, optionsSnapshot: f.input.optionsSnapshot }, f.peer, f.peer.signal), { code: 'MODEL_UNAVAILABLE' });
 }
 assert.equal(f.writes(), 1);
});

test('v3 catalog scope permits the bounded 16 by 32 explicit snapshot', async t => {
 const f = await setup(t);
 const models = Array.from({ length: 16 }, (_, n) => ({ id: `m${n}`, reasoning: { efforts: Array.from({ length: 32 }, (_, i) => ({ id: `e${i}` })) } }));
 await setCatalog(f, models);
 const allowedModels = models.map(m => ({ provider: 'p', model: m.id }));
 const issued = await f.ops.invoke('creation-issue', { ...scopedInput(f), allowedModels, defaultModel: { ...allowedModels[15], reasoningEffort: 'e31' } }, f.peer, f.peer.signal);
 assert.equal(issued.models.length, 512);
 assert.deepEqual(issued.defaultModel, { ...allowedModels[15], reasoningEffort: 'e31' });
});


test('v3 requires explicit default for effort models and never snapshots off or omitted', async t => {
  const f = await setup(t);
  await setCatalog(f, [{ id: 'm', reasoning: { efforts: ['off', 'none', 'low', 'high'].map(id => ({ id })) } }]);
  const input = { ...scopedInput(f), allowedModels: [route] };
  for (const defaultModel of [route, { ...route, reasoningEffort: 'off' }]) {
    await assert.rejects(f.ops.invoke('creation-issue', { ...input, defaultModel }, f.peer, f.peer.signal), { code: 'MODEL_NOT_ALLOWED' });
  }
  assert.equal(f.writes(), 0);
  for (const reasoningEffort of ['none', 'low', 'high']) {
    const issued = await f.ops.invoke('creation-issue', { ...input, defaultModel: { ...route, reasoningEffort } }, f.peer, f.peer.signal);
    assert.deepEqual(issued.models, ['none', 'low', 'high'].map(reasoningEffort => ({ ...route, reasoningEffort })));
    assert.equal(issued.defaultModel.reasoningEffort, reasoningEffort);
  }
});

test('off-only differs from originally empty catalog and cannot be allowed even as a non-default model', async t => {
  const f = await setup(t);
  for (const reasoning of [undefined, false, { efforts: [] }]) {
    await setCatalog(f, [{ id: 'm', reasoning }]);
    const issued = await f.ops.invoke('creation-issue', { ...scopedInput(f), allowedModels: [route], defaultModel: route }, f.peer, f.peer.signal);
    assert.deepEqual(issued.models, [route]);
  }
  await setCatalog(f, [{ id: 'm', reasoning: { efforts: [{ id: 'off' }] } }, { id: 'second' }]);
  const options = await f.ops.invoke('creation-options', { sessionId: 's1' }, f.peer, f.peer.signal);
  assert.deepEqual(options.models.map(m => m.reasoningEfforts), [['off'], []], 'preserve original distinction for UI');
  for (const defaultModel of [route, { ...route, reasoningEffort: 'off' }, { provider: 'p', model: 'second' }]) {
    await assert.rejects(f.ops.invoke('creation-issue', { ...scopedInput(f), defaultModel }, f.peer, f.peer.signal), { code: 'MODEL_UNAVAILABLE' });
  }
  assert.equal(f.writes(), 3);
});

test('legacy issue requests cannot bypass confirmation; existing omitted/off and exact grants are not rewritten', async t => {
  const f = await setup(t);
  await setCatalog(f, [{ id: 'm', reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }] } }]);
  const off = { ...route, reasoningEffort: 'off' };
  const parents = [];
  for (const models of [[route, off, low, high], [off], [low], [route]]) {
    const issued = f.grants.issue(f.peer, { confirmed: true, ownerSessionId: 's1', workspaceId: 'w1', workspacePath: f.path, agentPreset: 'standard', models, defaultModel: models[0], sandboxMode: 'read-only', approvalPolicy: 'never', allowedTools: ['read'], maxSessions: 1, maxConcurrent: 1, expiresInMs: 60000 });
    parents.push(f.grants.lookup(issued.grantId));
  }
  for (const modelScope of [undefined, 'catalog-efforts-v1', 'catalog-efforts-v2', scope]) {
    for (const optionsSnapshot of [undefined, 'wrong', f.input.optionsSnapshot]) {
      if (modelScope === scope && optionsSnapshot === f.input.optionsSnapshot) continue;
      await assert.rejects(f.ops.invoke('creation-issue', { ...f.input, modelScope, optionsSnapshot }, f.peer, f.peer.signal), { code: 'CONFIRMATION_REQUIRED' });
    }
  }
  assert.equal(f.writes(), 0);
  const fresh = await f.ops.invoke('creation-issue', { ...scopedInput(f), allowedModels: [route] }, f.peer, f.peer.signal);
  assert.deepEqual(fresh.models, [low, high]);
  const status = await f.ops.invoke('creation-status', { sessionId: 's1' }, f.peer, f.peer.signal);
  for (const parent of parents) {
    assert.deepEqual(f.grants.lookup(parent.grantId), parent);
    assert.deepEqual(status.grants.find(g => g.pairingId === parent.grantId).models, parent.models);
  }
});

test('unverifiable preset scopes never borrow source or global tools and leases always release', async t => {
  const f = await setup(t);
  f.ctx.tools.getAll = key => { if (key === f.keys.minimal) throw new Error('unavailable'); return [{ name: 'read' }]; };
  assert.deepEqual((await f.refresh()).presets.map(p => p.id), ['standard']);
  assert.deepEqual(f.released, ['standard', 'minimal', 'standard', 'minimal']);
  await assert.rejects(f.ops.invoke('creation-issue', f.input, f.peer, f.peer.signal), { code: 'CONFIRMATION_REQUIRED' });
  f.ctx.agentPresets.acquireScope = async () => ({ async [Symbol.asyncDispose]() {} });
  assert.deepEqual((await f.refresh()).presets, []);
  delete f.ctx.agentPresets.acquireScope;
  assert.deepEqual((await f.refresh()).presets, []);
  assert.equal(f.writes(), 0);
});

test('expiry cleans pairing files, even if owner never manually revokes', async t => {
  let now = 100;
  const f = await setup(t, () => now), removed = [];
  f.files.remove = async id => { removed.push(id); };
  const issued = await f.ops.invoke('creation-issue', f.input, f.peer, f.peer.signal);
  now += 60000;
  assert.deepEqual((await f.ops.invoke('creation-status', { sessionId: 's1' }, f.peer, f.peer.signal)).grants, []);
  assert.deepEqual(removed, [issued.pairingId]);
});
