import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOwnerCreationOperations } from './owner-creation.mjs';
import { createCreationGrants } from './creation-grants.mjs';
import { createCreationStore } from './creation-store.mjs';
async function setup(t) {
 const cleanup = [];
 const root = await mkdtemp(join(tmpdir(), 'owner-create-')); t.after(async () => { for (const close of cleanup) await close(); await rm(root, { recursive: true, force: true }); });
 const path = await realpath(root), peer = { principal: { kind: 'owner' }, signal: new AbortController().signal };
 const workspace = { id: 'w1', path, sessionIds: ['s1'] }; const grants = createCreationGrants(); let writes = 0;
 const ctx = { sessions: { get: id => id === 's1' ? { header: { cwd: path } } : null }, workspaceRegistry: { list: () => [workspace] }, agents: { get: () => ({ id: 's1' }) }, tools: { definitions: () => [{ name: 'read' }, { name: 'pwsh' }, { name: 'plugin_manager' }] }, agentPresets: { list: async () => [{ id: 'standard' }, { id: 'ptc' }], inspectCompositions: () => [{ id: 'standard', modules: [{ moduleName: '@deepseek-ai/dsh-tool-executor-native' }], leakedServices: [] }, { id: 'ptc', modules: [{ moduleName: '@deepseek-ai/dsh-tool-executor-ptc' }], leakedServices: [] }] }, sessionController: { modelCatalog: async () => ({ groups: [{ id: 'p', models: [{ id: 'm', reasoning: { efforts: [{ id: 'high' }] } }] }] }) } };
 const files = { save: async () => { writes++; }, remove: async () => {} };
 const ops = createOwnerCreationOperations({ ctx, grants, store: { invoke: async () => ({ items: [] }) }, files, url: 'http://127.0.0.1:12345' }); t.after(() => ops.close());
 const input = { sessionId: 's1', confirmed: true, preset: 'standard', allowedModels: [{ provider: 'p', model: 'm', reasoningEffort: 'high' }], defaultModel: { provider: 'p', model: 'm', reasoningEffort: 'high' }, sandbox: 'workspace-write', approval: 'never', toolAllowlist: ['read', 'pwsh'], maxSessions: 3, maxConcurrent: 1, expiresInMs: 60000 };
 return { ctx, path, cleanup, ops, grants, peer, input, files, writes: () => writes };
}
test('owner options use existing workspace and filtered tools; issue never creates a session', async t => {
 const f = await setup(t); const options = await f.ops.invoke('creation-options', { sessionId: 's1' }, f.peer, f.peer.signal);
 assert.equal(options.protocolVersion, 2); assert.deepEqual(options.tools.map(t => t.name), ['read', 'pwsh']); assert.deepEqual(options.presets.map(p => p.id), ['standard']);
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

const scope = 'catalog-efforts-v2';
const route = { provider: 'p', model: 'm' };
const low = { ...route, reasoningEffort: 'low' }, high = { ...route, reasoningEffort: 'high' };
function setCatalog(f, models) { f.ctx.sessionController.modelCatalog = async () => ({ groups: [{ id: 'p', models }] }); }
const catalogModels = () => [{ id: 'm', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }, { id: 'second' }];
const scopedInput = f => ({ ...f.input, modelScope: scope, allowedModels: [route, { provider: 'p', model: 'second' }], defaultModel: low });

test('explicit catalog scope snapshots all supported exact efforts and independent default; no mode is persisted', async t => {
 const f = await setup(t); setCatalog(f, catalogModels());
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
 setCatalog(f, [{ id: 'm', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'new-effort' }] } }, { id: 'second' }]);
 await f.ops.invoke('creation-options', { sessionId: 's1' }, f.peer, f.peer.signal);
 assert.deepEqual(f.grants.lookup(issued.pairingId), grant);
 for (const model of [route, { ...route, reasoningEffort: 'off' }, { ...route, reasoningEffort: 'new-effort' }, { provider: 'p', model: 'not-authorized' }]) {
   await assert.rejects(store.invoke({ grant, action: 'create', args: { requestId: 'denied', model } }), { code: 'MODEL_NOT_ALLOWED' });
 }
 assert.equal(calls.length, 3);
});

test('legacy scope keeps exact effort including omitted, without expanding old grants', async t => {
 const f = await setup(t); setCatalog(f, catalogModels());
 for (const model of [route, low]) {
   const issued = await f.ops.invoke('creation-issue', { ...f.input, allowedModels: [model], defaultModel: model }, f.peer, f.peer.signal);
   assert.deepEqual(issued.models, [model]);
   const grant = f.grants.lookup(issued.pairingId);
   await f.ops.invoke('creation-issue', scopedInput(f), f.peer, f.peer.signal);
   assert.deepEqual(f.grants.lookup(issued.pairingId), grant);
 }
});

test('catalog scope rejects unsupported default, implicit authorization, duplicate routes and extra effort fields', async t => {
 const f = await setup(t); setCatalog(f, catalogModels());
 const input = scopedInput(f);
 for (const [patch, code] of [
   [{ defaultModel: { ...route, reasoningEffort: 'unsupported' } }, 'MODEL_UNAVAILABLE'],
   [{ allowedModels: [{ provider: 'p', model: 'second' }] }, 'MODEL_NOT_ALLOWED'],
   [{ allowedModels: [low] }, 'INVALID_INPUT'],
   [{ allowedModels: [{ ...route, reasoningEffort: undefined }] }, 'INVALID_INPUT'],
   [{ allowedModels: [route, route] }, 'INVALID_INPUT'],
   [{ allowedModels: Array.from({ length: 17 }, () => route) }, 'INVALID_INPUT'],
   [{ modelScope: 'wildcard' }, 'INVALID_INPUT'],
   [{ allowedModels: [] }, 'INVALID_INPUT'],
 ]) await assert.rejects(f.ops.invoke('creation-issue', { ...input, ...patch }, f.peer, f.peer.signal), { code });
 assert.equal(f.writes(), 0);
 assert.equal(f.grants.list(f.peer).length, 0);
});

test('no-effort catalogs permit omitted, never invent none; malformed or unbounded efforts fail closed', async t => {
 const f = await setup(t); setCatalog(f, [{ id: 'm' }]);
 const input = { ...scopedInput(f), allowedModels: [route], defaultModel: route };
 const issued = await f.ops.invoke('creation-issue', input, f.peer, f.peer.signal);
 assert.deepEqual(issued.models, [route]);
 await assert.rejects(f.ops.invoke('creation-issue', { ...input, defaultModel: { ...route, reasoningEffort: 'none' } }, f.peer, f.peer.signal), { code: 'MODEL_UNAVAILABLE' });
 for (const ids of [Array.from({ length: 33 }, (_, i) => `effort-${i}`), ['x'.repeat(65)], ['low', 'low'], ['']]) {
   setCatalog(f, [{ id: 'm', reasoning: { efforts: ids.map(id => ({ id })) } }]);
   await assert.rejects(f.ops.invoke('creation-issue', input, f.peer, f.peer.signal), { code: 'MODEL_UNAVAILABLE' });
 }
 assert.equal(f.writes(), 1);
});

test('v2 catalog scope permits the bounded 16 by 32 explicit snapshot', async t => {
 const f = await setup(t);
 const models = Array.from({ length: 16 }, (_, n) => ({ id: `m${n}`, reasoning: { efforts: Array.from({ length: 32 }, (_, i) => ({ id: `e${i}` })) } }));
 setCatalog(f, models);
 const allowedModels = models.map(m => ({ provider: 'p', model: m.id }));
 const issued = await f.ops.invoke('creation-issue', { ...scopedInput(f), allowedModels, defaultModel: { ...allowedModels[15], reasoningEffort: 'e31' } }, f.peer, f.peer.signal);
 assert.equal(issued.models.length, 512);
 assert.deepEqual(issued.defaultModel, { ...allowedModels[15], reasoningEffort: 'e31' });
 const legacy = await f.ops.invoke('creation-issue', { ...scopedInput(f), modelScope: 'catalog-efforts-v1', allowedModels, defaultModel: allowedModels[15] }, f.peer, f.peer.signal);
 assert.equal(legacy.models.length, 528, 'v1 keeps its original omitted-plus-32 cap');
 assert.deepEqual(legacy.defaultModel, allowedModels[15]);
});


test('v2 requires explicit default for effort models and never snapshots off or omitted', async t => {
  const f = await setup(t);
  setCatalog(f, [{ id: 'm', reasoning: { efforts: ['off', 'none', 'low', 'high'].map(id => ({ id })) } }]);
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
    setCatalog(f, [{ id: 'm', reasoning }]);
    const issued = await f.ops.invoke('creation-issue', { ...scopedInput(f), allowedModels: [route], defaultModel: route }, f.peer, f.peer.signal);
    assert.deepEqual(issued.models, [route]);
  }
  setCatalog(f, [{ id: 'm', reasoning: { efforts: [{ id: 'off' }] } }, { id: 'second' }]);
  const options = await f.ops.invoke('creation-options', { sessionId: 's1' }, f.peer, f.peer.signal);
  assert.deepEqual(options.models.map(m => m.reasoningEfforts), [['off'], []], 'preserve original distinction for UI');
  for (const defaultModel of [route, { ...route, reasoningEffort: 'off' }, { provider: 'p', model: 'second' }]) {
    await assert.rejects(f.ops.invoke('creation-issue', { ...scopedInput(f), defaultModel }, f.peer, f.peer.signal), { code: 'MODEL_UNAVAILABLE' });
  }
  assert.equal(f.writes(), 3);
});

test('explicit v1 retains its original omitted and off snapshot; legacy exact records are never rewritten', async t => {
  const f = await setup(t);
  setCatalog(f, [{ id: 'm', reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }] } }]);
  const off = { ...route, reasoningEffort: 'off' };
  const parents = [];
  for (const defaultModel of [route, off, low]) {
    const issued = await f.ops.invoke('creation-issue', { ...scopedInput(f), modelScope: 'catalog-efforts-v1', allowedModels: [route], defaultModel }, f.peer, f.peer.signal);
    assert.deepEqual(issued.models, [route, off, low, high]);
    parents.push(f.grants.lookup(issued.pairingId));
  }
  const exact = await f.ops.invoke('creation-issue', { ...f.input, allowedModels: [off], defaultModel: off }, f.peer, f.peer.signal);
  parents.push(f.grants.lookup(exact.pairingId));
  const fresh = await f.ops.invoke('creation-issue', { ...scopedInput(f), allowedModels: [route] }, f.peer, f.peer.signal);
  assert.deepEqual(fresh.models, [low, high]);
  const status = await f.ops.invoke('creation-status', { sessionId: 's1' }, f.peer, f.peer.signal);
  for (const parent of parents) {
    assert.deepEqual(f.grants.lookup(parent.grantId), parent);
    assert.deepEqual(status.grants.find(g => g.pairingId === parent.grantId).models, parent.models);
  }
  await assert.rejects(f.ops.invoke('creation-issue', { ...scopedInput(f), modelScope: 'catalog-efforts-v3' }, f.peer, f.peer.signal), { code: 'INVALID_INPUT' });
});
