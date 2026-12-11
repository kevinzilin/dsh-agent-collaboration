import test from 'node:test';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import { createNativeControl, serveControl } from './runtime.mjs';

function fixture() {
  const state = { mode: 'workspace-write', approval: 'ask', preset: 'workspace-write', flushes: 0, writes: 0, descendants: [], jobs: [], lock: false };
  const session = { id: 'session-1', header: { cwd: '/workspace' } };
  const agent = { id: session.id, session, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, async runMaintenance(fn) { if (state.lock || this.status !== 'idle') throw new Error('busy'); state.lock = true; try { return await fn(new AbortController().signal); } finally { state.lock = false; } } };
  const specs = { 'read-only': { sandbox: 'read-only', approval: 'ask' }, 'workspace-write': { sandbox: 'workspace-write', approval: 'ask' }, 'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' } };
  const ctx = { profileContext: { name: 'acp' }, agents: { get: id => id === session.id ? agent : undefined }, permissionPresets: { catalog: () => ({ options: Object.keys(specs).map(value => ({ value })) }), resolve: mode => specs[mode], current: () => state.preset, set(s, mode) { assert.equal(s, session); state.writes++; state.preset = mode; state.mode = specs[mode].sandbox; state.approval = specs[mode].approval; } }, sandboxPolicy: { resolve: () => ({ mode: state.mode, workspaceRoot: '/workspace' }) }, approval: { overrideOf: () => state.approval, config: { policy: 'ask' } }, sessions: { flush: async () => { state.flushes++; } }, jobs: { list: () => state.jobs }, subagents: { listDescendants: async () => state.descendants } };
  const options = { ctx, permissionModes: ['read-only', 'workspace-write'], canonicalize: async p => p === '/alias' ? '/workspace' : p };
  return { state, session, agent, ctx, options, control: createNativeControl(options), params: { sessionId: session.id, cwd: '/workspace' } };
}
const code = suffix => ({ code: `DSH_ACP_CONTROL_${suffix}` });

test('bind/get read actual policy; configure pins and flushes native state without model calls', async () => {
  const f = fixture(); const initial = await f.control.dispatch('bind', { ...f.params, cwd: '/alias' });
  assert.deepEqual(initial, { ...f.params, permissionMode: 'workspace-write', sandboxMode: 'workspace-write', approvalPolicy: 'ask' });
  const next = await f.control.dispatch('configure', { ...f.params, permissionMode: 'read-only' });
  assert.equal(next.sandboxMode, 'read-only'); assert.equal(f.state.writes, 1); assert.equal(f.state.flushes, 1);
  assert.deepEqual(await f.control.dispatch('get', f.params), next);
});

test('unbound, mismatched, replaced Agent and unknown fields fail closed', async () => {
  const f = fixture(); await assert.rejects(f.control.dispatch('get', f.params), code('MISMATCH'));
  await assert.rejects(f.control.dispatch('bind', { ...f.params, cwd: '/elsewhere' }), code('MISMATCH'));
  await f.control.dispatch('bind', f.params);
  await assert.rejects(f.control.dispatch('get', { ...f.params, extra: true }), code('INVALID'));
  f.ctx.agents.get = () => ({ ...f.agent });
  await assert.rejects(f.control.dispatch('get', f.params), code('MISMATCH'));
});

test('explicit rebind permits native close/resume identity replacement but never workspace rebasing', async () => {
  const f = fixture(); await f.control.dispatch('bind', f.params);
  const resumed = { ...f.agent, session: { ...f.session, header: { ...f.session.header } } };
  f.ctx.agents.get = () => resumed;
  await assert.rejects(f.control.dispatch('get', f.params), code('MISMATCH'));
  assert.equal((await f.control.dispatch('bind', f.params)).sessionId, f.params.sessionId);
  await assert.rejects(f.control.dispatch('bind', { ...f.params, cwd: '/new-root' }), code('MISMATCH'));
});

test('launch permissions cannot be widened, wrong profiles and altered native presets reject', async () => {
  const f = fixture(); await f.control.dispatch('bind', f.params);
  await assert.rejects(f.control.dispatch('configure', { ...f.params, permissionMode: 'danger-full-access' }), code('DENIED'));
  f.ctx.profileContext.name = 'desktop'; assert.throws(() => createNativeControl(f.options), code('DENIED'));
  f.ctx.profileContext.name = 'acp'; f.ctx.permissionPresets.resolve = () => ({ sandbox: 'danger-full-access', approval: 'never' });
  assert.throws(() => createNativeControl(f.options), code('DENIED'));
  assert.equal(f.state.writes, 0);
});

test('busy driver, maintenance, queued input, children, diagnostics and background jobs reject before write', async () => {
  for (const change of [f => { f.agent.status = 'running'; }, f => { f.state.lock = true; }, f => { f.agent.inbox.nextTurn.push({}); }, f => { f.agent.inbox.nextStep.push({}); }, f => { f.state.descendants = [{ kind: 'child', id: 'child', mode: 'continuable', activity: 'running' }]; }, f => { f.state.descendants = [{ kind: 'diagnostic', id: 'child' }]; }, f => { f.state.descendants = [{ kind: 'child', id: 'child', mode: 'external', activity: 'inactive' }]; }, f => { f.state.jobs = [{ status: 'running' }]; }, f => { f.state.jobs = [{ status: 'stopping' }]; }, f => { f.state.jobs = [{ status: 'failed' }]; }]) {
    const f = fixture(); await f.control.dispatch('bind', f.params); change(f);
    await assert.rejects(f.control.dispatch('configure', { ...f.params, permissionMode: 'read-only' }), code('BUSY'));
    assert.equal(f.state.writes, 0);
  }
});

test('post-mutation flush and readback failures return UNKNOWN, never a false rollback', async () => {
  for (const change of [f => { f.ctx.sessions.flush = async () => { throw new Error('disk'); }; }, f => { f.ctx.permissionPresets.current = () => 'workspace-write'; }]) {
    const f = fixture(); await f.control.dispatch('bind', f.params); change(f);
    await assert.rejects(f.control.dispatch('configure', { ...f.params, permissionMode: 'read-only' }), code('UNKNOWN'));
    assert.equal(f.state.mode, 'read-only'); assert.equal(f.state.writes, 1);
  }
});

test('idle history is allowed, permissions are actual state not caller echoes', async () => {
  const f = fixture(); f.session.history = ['existing']; f.state.preset = 'danger-full-access'; f.state.mode = 'danger-full-access'; f.state.approval = 'never';
  const before = await f.control.dispatch('bind', f.params); assert.equal(before.permissionMode, 'danger-full-access');
  const after = await f.control.dispatch('configure', { ...f.params, permissionMode: 'workspace-write' }); assert.equal(after.approvalPolicy, 'ask');
});

test('private carrier uses JSONRPC ids, contains native errors, and rejects oversized frames', async () => {
  let output = ''; const stream = new Duplex({ read() {}, write(chunk, _encoding, done) { output += chunk.toString(); done(); } });
  const f = fixture(); const close = serveControl(stream, f.control);
  stream.push(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'bind', params: f.params }) + '\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.parse(output).result.sessionId, f.params.sessionId); output = '';
  stream.push(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'configure', params: { ...f.params, permissionMode: 'danger-full-access' } }) + '\n');
  await new Promise(resolve => setImmediate(resolve)); assert.equal(JSON.parse(output).error.code, 'DSH_ACP_CONTROL_DENIED');
  stream.push('x'.repeat(16385)); assert.equal(stream.destroyed, true); close();
});
