import test from 'node:test';
import assert from 'node:assert/strict';
import { createDesktopAdapter, PRINCIPAL_KIND, registerCodexGuard } from './desktop-adapter.mjs';

function fixture() {
  let now = 1000, policy, removed = false; const calls = [], peers = [], timers = new Map(); let tid = 0;
  const grant = { grantId: 'grant1', hostInstanceId: 'host1', sessionId: 'session1', clientId: 'client1', actions: ['send', 'events', 'status', 'result'], expiresAt: 61000 };
  const records = new Map([[grant.grantId, grant]]);
  const grants = { lookup: id => records.has(id) ? structuredClone(records.get(id)) : null, revoke: (_, id) => ({ revoked: records.delete(id) }) };
  const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  const ctx = {
    connection: { createPeer(options) { const lifetime = new AbortController(); const peer = { ...options, signal: lifetime.signal, disposed: false, async dispose() { this.disposed = true; lifetime.abort(); } }; peers.push(peer); return peer; } },
    remoteAccess: { registerPolicy(kind, value) { assert.equal(kind, PRINCIPAL_KIND); policy = value; return () => { removed = true; }; }, invalidate() {} },
    typertGateway: {
      async invoke(input) { calls.push(input); enforce(input); return { accepted: true, secretExtra: 'must not return' }; },
      async stream(input) { calls.push(input); enforce(input); return (async function* () { yield { type: 'snapshot', records: [{ private: 'raw internal only' }] }; })(); },
    },
  };
  function enforce(input) {
    const bindings = policy.bindings(input.peer.principal);
    const resourceId = input.args.request.sessionId ?? input.args.request.address.sessionId;
    const binding = bindings.find(b => b.resource.id === resourceId && b.role.actions.includes(`${input.namespace}/${input.method}`));
    if (!binding || binding.condition({ action: `${input.namespace}/${input.method}`, args: input.args }).kind !== 'allow') throw new Error('policy denied');
  }
  const adapter = createDesktopAdapter({ ctx, grants, clock: () => now, setTimer: fn => { timers.set(++tid, fn); return tid; }, clearTimer: id => timers.delete(id) });
  return { adapter, ctx, grants, grant, owner, calls, peers, timers, records, get policy() { return policy; }, get removed() { return removed; }, advance(time) { now += time; } };
}

test('verified created child binding stays nonowner and cannot bind its parent or foreign child', async () => {
  const h = fixture();
  const parent = { grantId: 'parent1', kind: 'workspace-create', clientId: h.grant.clientId, hostInstanceId: 'host1', expiresAt: 61000 };
  const child = { ...h.grant, kind: 'created-session', parentGrantId: parent.grantId };
  h.records.set(parent.grantId, parent); h.records.set(child.grantId, child);
  h.grants.lookupChild = (id, parentId) => id === child.grantId && parentId === parent.grantId ? child : undefined;
  assert.throws(() => h.adapter.bindCreated(parent.grantId, parent.grantId), { code: 'GRANT_SCOPE_MISMATCH' });
  assert.throws(() => h.adapter.bindCreated('foreign', child.grantId), { code: 'GRANT_SCOPE_MISMATCH' });
  h.records.set(parent.grantId, { ...parent, clientId: 'codex' });
  assert.throws(() => h.adapter.bindCreated(parent.grantId, child.grantId), { code: 'GRANT_SCOPE_MISMATCH' });
  h.records.set(parent.grantId, parent);
  h.adapter.bindCreated(parent.grantId, child.grantId);
  await h.adapter.invoke({ grant: child, action: 'send', args: { requestId: 'created-turn', prompt: 'hello' } });
  assert.equal(h.calls[0].peer.principal.kind, 'collab-bridge');
  assert.equal(h.calls[0].args.request.sessionId, child.sessionId);
  await h.adapter.dispose();
});

test('direct Codex delegation is denied only in a turn consuming a Codex bridge message, including replay', async () => {
  const start = { type: 'turn/start' }, end = { type: 'turn/end' };
  const message = (clientId, kind = PRINCIPAL_KIND) => ({ type: 'user/message', data: { source: { kind: 'user', principal: { kind, clientId } } } });
  const owner = message('codex', 'owner'), codex = message('codex');
  const ordinary = { session: [start, owner] }, agent = { session: [start, message('antigravity')] };
  let guard;
  await registerCodexGuard({
    sessionProjections: { async register(unit) { return { stateOf: session => session.reduce(unit.apply, unit.init()) }; } },
    tools: { guard(fn) { guard = fn; } },
  }, {});
  const invoke = (name, backend = 'codex', target = agent) => guard({ agent: target, name, arguments: { backend } });
  agent.session.push({ type: 'agent/inbox/spliced', data: { inserted: [codex.data] } });
  assert.equal(invoke('subagent_codex'), undefined);
  agent.session.push(end, start, codex, owner, { type: 'step/end' });
  for (const name of ['subagent_codex', 'external_session', 'external_subagent_send']) {
    assert.match(invoke(name), /cannot delegate/);
    assert.equal(invoke(name, 'codex', ordinary), undefined);
    if (name !== 'subagent_codex') assert.equal(invoke(name, 'antigravity'), undefined);
  }
  assert.equal(invoke('read'), undefined);
  agent.session.push(end);
  assert.equal(invoke('subagent_codex'), undefined);
  agent.session.push(start, owner);
  assert.equal(invoke('external_subagent_send'), undefined);
});

test('no Host lookup fails closed; owner-only bind cannot be agent-authorized', async () => {
  assert.throws(() => createDesktopAdapter({ ctx: {}, grants: {} }), { code: 'BRIDGE_UNAVAILABLE' });
  const h = fixture();
  assert.throws(() => h.adapter.bind({ owner: true }, 'grant1'), { code: 'OWNER_REQUIRED' });
  assert.throws(() => h.adapter.bind({ principal: { kind: 'agent' } }, 'grant1'), { code: 'OWNER_REQUIRED' });
  assert.throws(() => h.adapter.bind(h.owner, 'missing'), { code: 'UNAUTHORIZED' });
  await assert.rejects(h.adapter.invoke({ grant: h.grant, action: 'send', args: { requestId: 'r1', prompt: 'hello' } }), { code: 'GRANT_SCOPE_MISMATCH' });
  await h.adapter.dispose();
});

test('send uses existing gateway with nonowner principal and fixed queue/text/session', async () => {
  const h = fixture(); h.adapter.bind(h.owner, 'grant1');
  const result = await h.adapter.invoke({ grant: h.grant, action: 'send', args: { requestId: 'r1', prompt: 'hello' } });
  assert.deepEqual(result, { accepted: true, requestId: 'r1' });
  const call = h.calls[0];
  assert.equal(call.namespace, 'session'); assert.equal(call.method, 'prompt'); assert.equal(call.peer.interactions, 'none');
  assert.deepEqual(call.peer.principal, { kind: 'collab-bridge', grantId: 'grant1', clientId: 'client1', hostInstanceId: 'host1' });
  assert.match(call.args.request.requestId, /^collab-[a-f0-9]{64}$/);
  assert.deepEqual(call.args.request.content, [{ type: 'text', text: 'hello' }]); assert.equal(call.args.request.mode, 'queue'); assert.equal(call.args.request.sessionId, 'session1');
  assert.equal(JSON.stringify(call.peer.principal).includes('token'), false);
  await h.adapter.dispose();
});

test('policy binds exactly one session, no global/approval/attachment or unrestricted dispatch', async () => {
  const h = fixture(); h.adapter.bind(h.owner, 'grant1');
  await h.adapter.invoke({ grant: h.grant, action: 'send', args: { requestId: 'r1', prompt: 'hello' } });
  const [binding] = h.policy.bindings(h.peers[0].principal);
  assert.deepEqual(binding.resource, { kind: 'session', id: 'session1' }); assert.deepEqual(binding.role.actions, ['session/prompt', 'session/follow']);
  const original = h.calls[0].args;
  for (const patch of [{ mode: 'steer' }, { sessionId: 'other' }, { content: [] }, { content: [{ type: 'file', receiptId: 'x' }] }, { requestId: 'not-admitted' }, { extra: true }]) {
    assert.equal(binding.condition({ action: 'session/prompt', args: { request: { ...original.request, ...patch } } }).kind, 'deny');
  }
  assert.deepEqual(h.policy.bindings({ ...h.peers[0].principal, clientId: 'other' }), []);
  assert.equal(binding.condition({ action: 'session/cancel', args: {} }).kind, 'deny');
  await h.adapter.dispose();
});

test('forged grant and widened parameters reject before gateway; unavailable job methods stay closed', async () => {
  const h = fixture(); h.adapter.bind(h.owner, 'grant1');
  for (const field of ['sessionId', 'clientId', 'hostInstanceId']) await assert.rejects(h.adapter.invoke({ grant: { ...h.grant, [field]: 'other' }, action: 'send', args: { requestId: 'r1', prompt: 'hi' } }), { code: 'GRANT_SCOPE_MISMATCH' });
  for (const args of [{ requestId: 'r1', prompt: 'hi', sessionId: 'other' }, { requestId: 'r1', prompt: ' ' }, { requestId: 'r1', prompt: 'hi', mode: 'steer' }]) await assert.rejects(h.adapter.invoke({ grant: h.grant, action: 'send', args }), { code: 'INVALID_BODY' });
  for (const action of ['status', 'events', 'result', 'follow', 'approve', 'cancel']) await assert.rejects(h.adapter.invoke({ grant: h.grant, action, args: {} }), { code: 'BRIDGE_UNAVAILABLE' });
  assert.equal(h.calls.length, 0); await h.adapter.dispose();
});

test('requestId mapping is stable, different payload conflicts, acceptance is not completion', async () => {
  const h = fixture(); h.adapter.bind(h.owner, 'grant1');
  const args = { requestId: 'r1', prompt: 'hello' };
  await h.adapter.invoke({ grant: h.grant, action: 'send', args }); await h.adapter.invoke({ grant: h.grant, action: 'send', args });
  assert.equal(h.calls[0].args.request.requestId, h.calls[1].args.request.requestId);
  await assert.rejects(h.adapter.invoke({ grant: h.grant, action: 'send', args: { ...args, prompt: 'different' } }), { code: 'REQUEST_CONFLICT' });
  await h.adapter.dispose();
});

test('follow is Host internal consumer only, fixed passive request; no raw return to HTTP', async () => {
  const h = fixture(); h.adapter.bind(h.owner, 'grant1'); let observed;
  const result = await h.adapter.consumeInternalFollow('grant1', frame => { observed = frame; });
  assert.equal(result, undefined); assert.equal(observed.type, 'snapshot');
  assert.deepEqual(h.calls[0].args, { request: { address: { kind: 'session', sessionId: 'session1' }, maxMessages: 50 } });
  const [binding] = h.policy.bindings(h.peers[0].principal);
  assert.equal(binding.condition({ action: 'session/follow', args: { request: { ...h.calls[0].args.request, activate: true } } }).kind, 'deny');
  await h.adapter.dispose();
});

test('revoke removes grant and policy binding, aborts streams, disposes peer', async () => {
  const h = fixture(); h.adapter.bind(h.owner, 'grant1'); let signal;
  h.ctx.typertGateway.stream = async input => { signal = input.signal; return (async function* () { await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); })(); };
  const following = h.adapter.consumeInternalFollow('grant1', () => {});
  await Promise.resolve();
  await assert.rejects(h.adapter.revoke({ principal: { kind: 'agent' } }, 'grant1'), { code: 'OWNER_REQUIRED' });
  await h.adapter.revoke(h.owner, 'grant1'); await following;
  assert.equal(signal.aborted, true); assert.equal(h.peers[0].disposed, true); assert.deepEqual(h.policy.bindings(h.peers[0].principal), []); assert.equal(h.timers.size, 0);
  await h.adapter.dispose(); assert.equal(h.removed, true);
});

test('Host retireGrant cleans failed pairing after owner disconnect without registry mutation', async () => {
  const h = fixture(); h.adapter.bind(h.owner, 'grant1'); let signal;
  h.ctx.typertGateway.stream = async input => { signal = input.signal; return (async function* () { await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); })(); };
  const following = h.adapter.consumeInternalFollow('grant1', () => {}); await Promise.resolve();
  const disconnectedOwner = { principal: { kind: 'owner' }, signal: AbortSignal.abort() };
  await assert.rejects(h.adapter.revoke(disconnectedOwner, 'grant1'), { code: 'OWNER_REQUIRED' });
  await h.adapter.retireGrant('grant1'); await following;
  assert.equal(h.records.has('grant1'), true, 'retire never mutates registry');
  assert.equal(signal.aborted, true); assert.equal(h.peers[0].disposed, true); assert.equal(h.timers.size, 0);
  assert.deepEqual(h.policy.bindings(h.peers[0].principal), []);
  assert.throws(() => h.adapter.bind(h.owner, 'grant1'), { code: 'UNAUTHORIZED' });
  await h.adapter.retireGrant('grant1'); await h.adapter.retireGrant('unknown');
  await h.adapter.dispose();
  const second = fixture(); second.adapter.bind(second.owner, 'grant1'); second.grants.revoke({}, 'grant1');
  await second.adapter.retireGrant('grant1'); assert.equal(second.peers[0].disposed, true); await second.adapter.dispose();
});

test('expiry and registry revocation fail closed; timer disposal and shutdown clean peers', async () => {
  const h = fixture(); h.adapter.bind(h.owner, 'grant1'); h.advance(60001);
  assert.deepEqual(h.policy.bindings(h.peers[0].principal), []);
  await assert.rejects(h.adapter.invoke({ grant: h.grant, action: 'send', args: { requestId: 'r1', prompt: 'hi' } }), { code: 'GRANT_SCOPE_MISMATCH' });
  [...h.timers.values()][0](); await Promise.resolve();
  assert.equal(h.peers[0].disposed, true); await h.adapter.dispose();
  const h2 = fixture(); h2.adapter.bind(h2.owner, 'grant1'); h2.records.clear();
  assert.deepEqual(h2.policy.bindings(h2.peers[0].principal), []); await h2.adapter.dispose(); assert.equal(h2.peers[0].signal.aborted, true);
});

test('pre-aborted calls never reach gateway and grants without send cannot send', async () => {
  const h = fixture(); h.adapter.bind(h.owner, 'grant1');
  await assert.rejects(h.adapter.invoke({ grant: h.grant, action: 'send', args: { requestId: 'r1', prompt: 'hi' }, signal: AbortSignal.abort() })); assert.equal(h.calls.length, 0);
  await h.adapter.dispose();
  const h2 = fixture(); h2.grant.actions = ['events']; h2.adapter.bind(h2.owner, 'grant1');
  await assert.rejects(h2.adapter.invoke({ grant: h2.grant, action: 'send', args: { requestId: 'r1', prompt: 'hi' } }), { code: 'UNAUTHORIZED' });
  await h2.adapter.dispose();
});
