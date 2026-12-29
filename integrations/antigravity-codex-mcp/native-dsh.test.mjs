import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNativeDshTools, loadNativeDshService, nativeDshTools } from '../collaboration-mcp-core/native-dsh.mjs';
const cwd = process.cwd();
test('native DSH entry admits persistent job without desktop or model settings in prompt input', async () => {
  const calls = [];
  const call = createNativeDshTools({ native: async () => ({}), service: async () => ({ send: async input => { calls.push(input); return { jobId: 'job-test' }; } }) });
  assert.equal((await call('delegate_to_dsh', { cwd, prompt: 'Review', requestId: 'r1' })).jobId, 'job-test');
  assert.deepEqual(calls[0], { backend: 'dsh', cwd, session: 'agy-default', requestId: 'r1', prompt: 'Review', permissions: 'deny-all', timeout: 180 });
  for (const extra of [{ policy: {} }, { namespace: 'other' }, { model: '' }, { permissions: 'approve-all' }, { cwd: 'relative' }, { session: '../bad' }]) {
    await assert.rejects(call('delegate_to_dsh', { cwd, prompt: 'Review', requestId: 'r2', ...extra }), { code: 'INVALID_INPUT' });
  }
  assert.equal(calls.length, 1);
});
test('policy absence stops admission, with no automatic desktop fallback', async () => {
  let admitted = false;
  const call = createNativeDshTools({ native: async () => { throw Object.assign(new Error('policy required'), { code: 'DSH_ACP_CONFIG_REQUIRED' }); }, service: async () => { admitted = true; } });
  await assert.rejects(call('delegate_to_dsh', { cwd, prompt: 'x', requestId: 'r' }), { code: 'DSH_ACP_CONFIG_REQUIRED' });
  assert.equal(admitted, false);
});
test('session actions preserve identity and allow idle model plus effort selection', async () => {
  const calls = [];
  const adapter = Object.fromEntries(['ensure', 'status', 'getConfig', 'configure', 'close'].map(method => [method, async args => { calls.push({ method, args }); return { method }; }]));
  const call = createNativeDshTools({ native: async () => adapter, service: async () => ({ withIdleChannel: async (_identity, fn) => fn() }) });
  for (const action of ['ensure', 'status', 'config', 'close']) await call('dsh_session', { cwd, session: 'review', action });
  await call('dsh_session', { cwd, session: 'review', action: 'configure', model: 'opaque-id', reasoningEffort: 'high' });
  assert.deepEqual(calls.map(c => c.method), ['ensure', 'status', 'getConfig', 'close', 'configure']);
  assert.ok(calls.every(c => c.args.session === 'agy-review'));
  assert.equal(calls[4].args.reasoningEffort, 'high');
  await assert.rejects(call('dsh_session', { cwd, action: 'status', model: 'm' }), { code: 'INVALID_INPUT' });
  await assert.rejects(call('dsh_session', { cwd, action: 'configure' }), { code: 'INVALID_INPUT' });
});
test('permission choice follows canonical workspace and guarded original session', async () => {
  const calls = [];
  const adapter = { authorize: async id => ({ ...id, cwd }), configure: async input => { calls.push(['configure', input]); return { permissionMode: input.permissionMode }; } };
  const call = createNativeDshTools({ native: async () => adapter, service: async () => ({ send: async input => { calls.push(['send', input]); return {}; }, withIdleChannel: async (id, fn) => { calls.push(['guard', id]); return fn(); } }) });
  await call('delegate_to_dsh', { cwd, prompt: 'x', requestId: 'dynamic-1', permissionMode: 'read-only' });
  assert.deepEqual(calls[0][1].executionConfig, { permissionMode: 'read-only' });
  await call('dsh_session', { cwd, action: 'configure', permissionMode: 'workspace-write' });
  assert.deepEqual(calls.map(x => x[0]), ['send', 'guard', 'configure']);
  assert.equal(calls[2][1].permissionMode, 'workspace-write');
});
test('operator policy loader is bounded, does not expose its data on parse errors, and supports injected factory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-native-config-'));
  try {
    const configPath = join(root, 'policy.json');
    await assert.rejects(loadNativeDshService({ root, configPath }), { code: 'DSH_ACP_CONFIG_REQUIRED' });
    await writeFile(configPath, '{ PRIVATE_secret');
    await assert.rejects(loadNativeDshService({ root, configPath }), e => e.code === 'DSH_ACP_CONFIG_REQUIRED' && !e.message.includes('PRIVATE_secret'));
    await writeFile(configPath, JSON.stringify({ marker: 'trusted' }));
    let supplied; let disposed = false;
    const result = await loadNativeDshService({ root, configPath, factory: input => { supplied = input; return { status: async () => ({ ok: true }), dispose: async () => { disposed = true; } }; } });
    assert.deepEqual(supplied, { root, trustedConfig: { marker: 'trusted' } });
    assert.deepEqual(await result.status(), { ok: true });
    for (const op of ['ensure','configure','getConfig','execute']) await assert.rejects(result[op]({}), { code:'PROJECT_ACCESS_UNSUPPORTED' });
    await writeFile(configPath, JSON.stringify({ marker: 'changed' }));
    await assert.rejects(result.status(), { code: 'CONFIGURATION_MISMATCH' });
    await rm(configPath);
    await assert.rejects(result.authorize(), { code: 'CONFIGURATION_MISMATCH' });
    await result.dispose(); assert.equal(disposed, true);
    await writeFile(configPath, ' '.repeat(128 * 1024 + 1));
    await assert.rejects(loadNativeDshService({ root, configPath }), { code: 'DSH_ACP_CONFIG_REQUIRED' });
  } finally { await rm(root, { recursive: true, force: true }); }
  assert.ok(nativeDshTools.every(t => t.inputSchema.additionalProperties === false));
});
