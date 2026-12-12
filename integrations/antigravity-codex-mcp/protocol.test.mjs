import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { resolve, join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { startMcpServer, persistent, inspect } from './server.mjs';

test('codex_status preserves both the public label and native session selection',async()=>{
  const summary={model:'selected',desiredOptions:{reasoning_effort:'high'},nativeSessionId:'original',configOptions:[{category:'thought_level',currentValue:'high'}]};
  const result=await inspect('status',{session:'review',cwd:resolve('fixture')},{
    lock:async(a,fn)=>{assert.equal(a.session,'agy-review');return fn();},
    execute:async a=>{assert.equal(a.action,'status');return {ok:true,status:[],session:summary};},
  });
  assert.equal(result.session,'review');assert.deepEqual(result.sessionDetails,summary);
});

test('legacy persistent entry retains synchronous result and exposes monitor job without changing permissions', async () => {
  const calls = [];
  const deps = {
    root: resolve('fixture'),
    withSessionLock: async (a, fn) => { calls.push(['lock', a.action]); return fn(); },
    run: async a => { calls.push(['run', a.action, a.signal]); return { ok: true }; },
    runCollaboration: async a => { calls.push(['send', a.permissions, a.session, a.requestId]); return { ok: true, text: 'done', stopReason: 'end_turn', jobId: 'j1', channelId: 'ch1', jobState: 'completed', traceWarning: 'fixture warning' }; },
  };
  const result = await persistent({ cwd: resolve('fixture'), prompt: 'hello', permissions: 'deny-all' }, deps);
  assert.equal(result.answer, 'done'); assert.equal(result.jobId, 'j1'); assert.equal(result.traceWarning, 'fixture warning');
  assert.equal(calls[2][1], 'deny-all'); assert.equal(calls[2][2], 'agy-default'); assert.ok(calls[2][3]);
  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(persistent({ cwd: resolve('fixture'), prompt: 'hello', signal: aborted.signal }, deps));
  assert.equal(calls.length, 3);
});

test('desktop tools require owner-issued pairing and never expose pairing authority tools', async t => {
  const calls = [];
  const h = harness(t, { desktopClient: async (action, args) => { calls.push([action, args]); return { accepted: true, jobId: 'dsh-job1' }; } });
  const listing = await h.request('tools/list');
  assert.ok(listing.result.tools.some(tool => tool.name === 'dsh_desktop_send'));
  assert.ok(!listing.result.tools.some(tool => /pair|grant|approve/.test(tool.name)));
  const reply = await h.request('tools/call', { name: 'dsh_desktop_send', arguments: { pairingId: 'fixture', requestId: 'r1', prompt: 'test' } });
  assert.equal(reply.result.structuredContent.jobId, 'dsh-job1');
  assert.deepEqual(calls, [['send', { pairingId: 'fixture', requestId: 'r1', prompt: 'test' }]]);
});

test('desktop jobs appear in App snapshot and route events only through submitted pairing', async t => {
  const h = harness(t, {
    serviceFactory: async () => ({ list: async () => ({ jobs: [], hasMore: false }), events: async () => { throw new Error('wrong reader'); }, close: async () => {} }),
    desktopClient: async (action, args) => {
      assert.equal(args.pairingId, 'fixture');
      if (action === 'send' || action === 'status') return desktopJob();
      return desktopPage();
    },
  });
  await h.request('tools/call', { name: 'dsh_desktop_send', arguments: { pairingId: 'fixture', requestId: 'r1', prompt: 'hello' } });
  const listing = await h.request('tools/call', { name: 'collab_app_snapshot', arguments: {} });
  assert.equal(listing.result.structuredContent.jobs[0].backend, 'dsh');
  assert.equal(listing.result.structuredContent.jobs[0].sourceBackend, 'antigravity');
  assert.equal(listing.result.structuredContent.jobs[0].transport, 'desktop-bridge');
  assert.equal(listing.result.structuredContent.jobs[0].observationGap, false);
  assert.ok(!JSON.stringify(listing).includes('pairingId'));
  const events = await h.request('tools/call', { name: 'collab_app_events', arguments: { jobId: 'djob-fixture', afterSeq: 1 } });
  assert.equal(events.result.structuredContent.events[0].jobId, 'djob-fixture');
  assert.equal(events.result.structuredContent.reset, true);
  assert.equal(events.result.structuredContent.gap, false);
  assert.equal(events.result.structuredContent.observationGap, false);
});

function desktopJob(overrides = {}) {
  return { jobId: 'djob-fixture', grantId: 'grant-fixture', hostInstanceId: 'host-fixture', clientId: 'antigravity', sessionId: 'session-fixture',
    state: 'completed', gap: false, snapshotVersion: 1, nextSeq: 4, createdAt: '2026-12-10T12:00:00Z', ...overrides };
}
function desktopPage(overrides = {}) {
  return { jobId: 'djob-fixture', events: [{ seq: 4, nativeSeq: 18, kind: 'message.completed', actor: { role: 'assistant' }, payload: { text: 'hello' }, visibility: 'public' }],
    snapshotVersion: 1, nextSeq: 4, hasMore: false, reset: true, gap: true, ...overrides };
}
const emptyReader = () => ({ list: async () => ({ jobs: [], hasMore: false }), events: async () => { throw new Error('Unknown shared job'); }, close: async () => {} });
const call = (h, name, args = {}) => h.request('tools/call', { name, arguments: args });

function harness(t, options) {
  const input = new PassThrough(), output = new PassThrough();
  const pending = new Map(); let seq = 0;
  const lines = createInterface({ input: output });
  lines.on('line', line => { const m = JSON.parse(line); const p = pending.get(m.id); if (p) { clearTimeout(p.timer); pending.delete(m.id); p.resolve(m); } });
  const server = startMcpServer({ input, output, desktopRegistryRoot: null, ...options });
  t.after(async () => { await server.close(); lines.close(); input.destroy(); output.destroy(); });
  return {
    notify: (method, params) => input.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'),
    request(method, params) {
      const id = ++seq;
      const promise = new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('Protocol response timeout')), 2000); pending.set(id, { resolve, timer }); });
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      return promise;
    },
  };
}

test('MCP advertises legacy and async tools and serves real monitor resources without starting executor', async t => {
  let started = 0;
  const h = harness(t, { serviceFactory: () => { started++; throw new Error('Unexpected execution'); } });
  const init = await h.request('initialize', { protocolVersion: '2024-11-05' });
  assert.ok(init.result.capabilities.resources);
  assert.equal(init.result.serverInfo.name, 'collaboration-mcp');
  assert.equal(init.result.serverInfo.title, 'Agent Collaboration');
  assert.match(init.result.instructions, /Persistent conversation is the default/);
  assert.match(init.result.instructions, /Infer reuse versus a new persistent conversation/);
  assert.match(init.result.instructions, /delegate_to_dsh using native ACP/);
  assert.match(init.result.instructions, /explicitly requests an existing desktop conversation/);
  assert.match(init.result.instructions, /rather than silently falling back/);
  assert.match(init.result.instructions, /never require tool names/i);
  const listing = await h.request('tools/list');
  assert.ok(listing.result.tools.some(x => x.name === 'delegate_to_codex'));
  assert.ok(listing.result.tools.some(x => x.name === 'collab_send'));
  const opener = listing.result.tools.find(x => x.name === 'collab_open_monitor');
  assert.equal(opener._meta['com.google.antigravity/ui'].entrypoints[0].type, 'aux_pane');
  assert.equal(opener._meta.ui.resourceUri, 'ui://collab/monitor.html');
  assert.match(opener.description, /Select a job/);
  assert.match(opener.description, /durably registered/);
  assert.match(opener.description, /explicit dsh_desktop_status/);
  assert.match(opener.description, /never scans pairing credentials/);
  const resources = await h.request('resources/list');
  assert.ok(resources.result.resources.length > 0);
  const uri = resources.result.resources[0].uri;
  const page = await h.request('resources/read', { uri });
  assert.equal(page.result.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.match(page.result.contents[0].text, /collab_app_snapshot/);
  const missing = await h.request('resources/read', { uri: 'file:///private' });
  assert.ok(missing.error);
  assert.equal(started, 0);
});

test('native ACP tools stay lazy until invoked and dispatch without desktop fallback', async t => {
  const calls = []; let started = 0;
  const h = harness(t, { nativeServiceFactory: () => { started++; return { ensure: async id => ({ ...id, nativeSessionId: 'native-test' }), dispose: async () => {} }; }, serviceFactory: () => ({ ...emptyReader(), withIdleChannel: async (_id, fn) => fn(), send: async args => { calls.push(args); return { jobId: 'job-native-test' }; } }) });
  const listed = await h.request('tools/list');
  assert.ok(listed.result.tools.some(x => x.name === 'delegate_to_dsh'));
  assert.ok(listed.result.tools.some(x => x.name === 'dsh_session')); assert.equal(started, 0);
  const ensured = await call(h, 'dsh_session', { action: 'ensure', cwd: resolve('fixture') });
  assert.equal(ensured.result.structuredContent.nativeSessionId, 'native-test');
  const sent = await call(h, 'delegate_to_dsh', { cwd: resolve('fixture'), prompt: 'test', requestId: 'native-r1' });
  assert.equal(sent.result.structuredContent.jobId, 'job-native-test');
  assert.equal(calls[0].backend, 'dsh'); assert.equal(calls[0].permissions, 'deny-all'); assert.equal(started, 1);
});

test('durable desktop routes survive a fresh MCP connection and revoked access is not exposed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-mcp-routes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = 'djob-11111111-1111-4111-8111-111111111111', pairingId = '22222222-2222-4222-8222-222222222222';
  const job = { schemaVersion: 1, jobId: id, grantId: 'grant-1', hostInstanceId: 'host-1', sessionId: 'session-1', clientId: 'antigravity', requestId: 'r1', nativeRequestId: `collab-${'a'.repeat(64)}`, state: 'completed', accepted: true, version: 3, createdAt: '2026-12-11T04:42:51.000Z', updatedAt: '2026-12-11T04:42:54.000Z', gap: false, nextSeq: 1, baseSeq: 0, snapshotVersion: 1 };
  let revoked = false, sends = 0;
  const client = async (action, args) => { assert.equal(args.pairingId, pairingId); if (revoked) throw new Error('Revoked'); if (action === 'send') sends++; return job; };
  const options = { serviceFactory: emptyReader, desktopClient: client, desktopRegistryRoot: root };
  const first = harness(t, options);
  await call(first, 'dsh_desktop_status', { pairingId, jobId: id });
  const second = harness(t, options);
  const snapshot = await call(second, 'collab_app_snapshot');
  assert.equal(snapshot.result.structuredContent.jobs[0].jobId, id);
  assert.equal(snapshot.result.structuredContent.jobs[0].sourceBackend, 'antigravity');
  assert.equal(sends, 0);
  revoked = true;
  const denied = await call(second, 'collab_app_snapshot');
  assert.deepEqual(denied.result.structuredContent.jobs, []);
  assert.equal(denied.result.structuredContent.partial, true);
  assert.ok(!JSON.stringify(denied).includes(id));
});

test('desktop reset correction requires fresh same-scope same-window status and preserves real gaps', async t => {
  const cases = [
    ['authoritative false', {}, {}, false],
    ['real observation gap', { gap: true }, {}, true],
    ['explicit page observation gap', {}, { observationGap: true }, true],
    ['missing authoritative gap', { gap: undefined }, {}, true],
    ['other job', { jobId: 'another-job' }, {}, true],
    ['other grant', { grantId: 'another-grant' }, {}, true],
    ['other host', { hostInstanceId: 'another-host' }, {}, true],
    ['other session', { sessionId: 'another-session' }, {}, true],
    ['other client', { clientId: 'another-client' }, {}, true],
    ['new window', { snapshotVersion: 2 }, {}, true],
    ['missing page window', {}, { snapshotVersion: undefined }, true],
    ['stale status cursor', { nextSeq: 3 }, {}, true],
    ['status failed', null, {}, true],
  ];
  for (const [label, status, page, expectedGap] of cases) await t.test(label, async t => {
    const calls = [];
    const h = harness(t, { serviceFactory: emptyReader, desktopClient: async (action, args) => {
      calls.push([action, args]);
      if (action === 'send') return desktopJob();
      if (action === 'events') return desktopPage(page);
      if (status === null) throw new Error('offline');
      return desktopJob(status);
    } });
    await call(h, 'dsh_desktop_send', { pairingId: 'parent-fixture', childHandle: 'child-fixture', requestId: 'r1', prompt: 'hello' });
    const result = (await call(h, 'collab_app_events', { jobId: 'djob-fixture', afterSeq: 0 })).result.structuredContent;
    assert.equal(result.reset, true);
    assert.equal(result.gap, expectedGap);
    assert.equal(result.observationGap, expectedGap);
    assert.deepEqual(calls.map(([action]) => action), ['send', 'events', 'status']);
    for (const [, args] of calls) { assert.equal(args.pairingId, 'parent-fixture'); assert.equal(args.childHandle, 'child-fixture'); }
    assert.equal(calls[2][1].jobId, 'djob-fixture');
  });
});

test('desktop non-reset pages do not turn native metadata sequence spacing into gaps', async t => {
  const h = harness(t, { serviceFactory: emptyReader, desktopClient: async action => {
    if (action === 'send') return desktopJob();
    assert.equal(action, 'events'); // No status request is needed for unambiguous pages.
    return desktopPage({ reset: false, gap: false, events: [
      { seq: 3, nativeSeq: 10, kind: 'message.completed', actor: { role: 'user' }, payload: { text: 'request' }, visibility: 'public' },
      { seq: 4, nativeSeq: 18, kind: 'message.completed', actor: { role: 'assistant' }, payload: { text: 'reply' }, visibility: 'public' },
    ] });
  } });
  await call(h, 'dsh_desktop_send', { pairingId: 'fixture', requestId: 'r1', prompt: 'hello' });
  const value = (await call(h, 'collab_app_events', { jobId: 'djob-fixture', afterSeq: 2 })).result.structuredContent;
  assert.equal(value.gap, false); assert.equal(value.observationGap, false);
  assert.deepEqual(value.events.map(e => e.nativeSeq), [10, 18]);
});

test('new desktop reset-only page with gap false needs no legacy status correction', async t => {
  const h = harness(t, { serviceFactory: emptyReader, desktopClient: async action => {
    if (action === 'send') return desktopJob();
    assert.equal(action, 'events');
    return desktopPage({ reset: true, gap: false });
  } });
  await call(h, 'dsh_desktop_send', { pairingId: 'fixture', requestId: 'r1', prompt: 'hello' });
  const value = (await call(h, 'collab_app_events', { jobId: 'djob-fixture' })).result.structuredContent;
  assert.equal(value.reset, true); assert.equal(value.gap, false); assert.equal(value.observationGap, false);
});

test('cached clear snapshot never masks a later failed status or true non-reset gap', async t => {
  let statusReads = 0;
  let reset = true;
  const h = harness(t, { serviceFactory: emptyReader, desktopClient: async action => {
    if (action === 'send') return desktopJob();
    if (action === 'status') { if (++statusReads > 1) throw new Error('offline'); return desktopJob(); }
    return desktopPage({ reset });
  } });
  await call(h, 'dsh_desktop_send', { pairingId: 'fixture', requestId: 'r1', prompt: 'hello' });
  await call(h, 'collab_app_snapshot');
  assert.equal((await call(h, 'collab_app_events', { jobId: 'djob-fixture' })).result.structuredContent.gap, true);
  reset = false;
  assert.equal((await call(h, 'collab_app_events', { jobId: 'djob-fixture' })).result.structuredContent.gap, true);
  assert.equal(statusReads, 2);
});

test('desktop provenance is controlled by exact client binding, never labels or upstream display hints', async t => {
  for (const clientId of ['antigravity', 'different-client', undefined]) await t.test(String(clientId), async t => {
    const job = desktopJob({ clientId, sessionId: 'agy-default', sourceBackend: 'antigravity', transport: 'invented' });
    const h = harness(t, { serviceFactory: emptyReader, desktopClient: async () => job });
    await call(h, 'dsh_desktop_send', { pairingId: 'fixture', requestId: 'r1', prompt: 'hello' });
    const value = (await call(h, 'collab_app_snapshot')).result.structuredContent.jobs[0];
    assert.equal(value.backend, 'dsh'); assert.equal(value.transport, 'desktop-bridge');
    assert.equal(value.sourceBackend, clientId === 'antigravity' ? 'antigravity' : undefined);
  });
});

test('scope mismatch cannot replace catalog identity or change the original route', async t => {
  let mismatch = false;
  const routes = [];
  const h = harness(t, { serviceFactory: emptyReader, desktopClient: async (action, args) => {
    routes.push(args.pairingId);
    if (action === 'send') return desktopJob();
    if (action === 'status') return desktopJob(mismatch ? { grantId: 'wrong', sessionId: 'wrong' } : {});
    return desktopPage({ jobId: 'wrong' });
  } });
  await call(h, 'dsh_desktop_send', { pairingId: 'fixture', requestId: 'r1', prompt: 'hello' });
  const rebound = await call(h, 'dsh_desktop_send', { pairingId: 'wrong-route', requestId: 'r1', prompt: 'hello' });
  assert.equal(rebound.result.isError, true);
  mismatch = true;
  const item = (await call(h, 'collab_app_snapshot')).result.structuredContent.jobs[0];
  assert.equal(item.sessionId, 'session-fixture'); assert.equal(item.state, 'unknown'); assert.equal(item.observationGap, true);
  const events = await call(h, 'collab_app_events', { jobId: 'djob-fixture' });
  assert.equal(events.result.isError, true);
  assert.equal(JSON.parse(events.result.content[0].text).code, 'GRANT_SCOPE_MISMATCH');
  assert.deepEqual(routes, ['fixture', 'wrong-route', 'fixture', 'fixture']);
});

test('shared catalog retains target backend without guessed source; reconnect does not restore desktop grants', async t => {
  const jobs = [{ jobId: 'j1', backend: 'codex', session: 'agy-default' }, { jobId: 'j2', backend: 'antigravity', session: 'dsh-looking' }];
  let reads = 0;
  const h = harness(t, { serviceFactory: () => ({ ...emptyReader(), list: async () => ({ jobs, hasMore: false }), events: async args => { reads++; return { events: [], nextSeq: args.afterSeq ?? 0, gap: false }; } }),
    desktopClient: async () => { throw new Error('Must not guess pairing or recover previous desktop jobs'); } });
  assert.deepEqual((await call(h, 'collab_open_monitor')).result.structuredContent.jobs, jobs);
  const result = await call(h, 'collab_app_events', { jobId: 'djob-from-another-connection' });
  assert.equal(result.result.isError, false); assert.equal(reads, 1);
  const injected = await call(h, 'collab_app_events', { jobId: 'j1', pairingId: 'injected' });
  assert.equal(injected.result.isError, true); assert.equal(reads, 1);
});

test('explicit authorized desktop status recovers a monitor route without sending a new turn', async t => {
  const calls = [];
  const h = harness(t, { serviceFactory: emptyReader, desktopClient: async (action, args) => {
    calls.push([action, args]);
    assert.notEqual(action, 'send');
    assert.equal(args.pairingId, 'original-pairing'); assert.equal(args.childHandle, 'original-child');
    return action === 'status' ? desktopJob({ sourceBackend: 'invented' }) : desktopPage();
  } });
  assert.deepEqual((await call(h, 'collab_app_snapshot')).result.structuredContent.jobs, []);
  assert.equal(calls.length, 0);
  const recovered = await call(h, 'dsh_desktop_status', { pairingId: 'original-pairing', childHandle: 'original-child', jobId: 'djob-fixture' });
  assert.equal(recovered.result.isError, false);
  assert.equal(calls.length, 1); assert.equal(calls[0][0], 'status');
  const item = (await call(h, 'collab_app_snapshot')).result.structuredContent.jobs[0];
  assert.equal(item.sourceBackend, 'antigravity'); assert.equal(item.backend, 'dsh'); assert.equal(item.transport, 'desktop-bridge');
  const page = (await call(h, 'collab_app_events', { jobId: 'djob-fixture' })).result.structuredContent;
  assert.equal(page.gap, false);
  assert.deepEqual(calls.map(([action]) => action), ['status', 'status', 'events', 'status']);
});

test('explicit status recovery rejects unverified scope and leaves catalog empty', async t => {
  for (const overrides of [null, { jobId: 'wrong-job' }, { clientId: 'other' }, { clientId: undefined }, { grantId: undefined }, { sessionId: '' }, { hostInstanceId: undefined }]) {
    await t.test(JSON.stringify(overrides), async t => {
      let calls = 0;
      const h = harness(t, { serviceFactory: emptyReader, desktopClient: async action => {
        calls++; assert.equal(action, 'status');
        if (overrides === null) throw new Error('unauthorized');
        return desktopJob(overrides);
      } });
      const reply = await call(h, 'dsh_desktop_status', { pairingId: 'fixture', jobId: 'djob-fixture' });
      assert.equal(reply.result.isError, true);
      assert.deepEqual((await call(h, 'collab_app_snapshot')).result.structuredContent.jobs, []);
      assert.equal(calls, 1);
    });
  }
});

test('explicit status cannot rebind a recovered job to another pair child or scope', async t => {
  for (const change of [{ pairingId: 'other-pair' }, { childHandle: 'other-child' }, { grantId: 'other-grant' }, { sessionId: 'other-session' }]) {
    await t.test(JSON.stringify(change), async t => {
      let changed = false;
      const routes = [];
      const h = harness(t, { serviceFactory: emptyReader, desktopClient: async (action, args) => {
        assert.equal(action, 'status'); routes.push(args);
        return desktopJob(changed ? Object.fromEntries(Object.entries(change).filter(([key]) => ['grantId', 'sessionId'].includes(key))) : {});
      } });
      const original = { pairingId: 'original-pair', childHandle: 'original-child', jobId: 'djob-fixture' };
      await call(h, 'dsh_desktop_status', original);
      changed = true;
      const requestChange = Object.fromEntries(Object.entries(change).filter(([key]) => ['pairingId', 'childHandle'].includes(key)));
      const rejected = await call(h, 'dsh_desktop_status', { ...original, ...requestChange });
      assert.equal(rejected.result.isError, true);
      changed = false;
      const item = (await call(h, 'collab_app_snapshot')).result.structuredContent.jobs[0];
      assert.equal(item.sessionId, 'session-fixture'); assert.equal(item.grantId, 'grant-fixture');
      assert.deepEqual(routes[2], original);
    });
  }
});

test('MCP async wait returns handle; cancellation notification does not become a task cancel', async t => {
  const calls = [];
  const fake = {
    send: async args => { calls.push(['send', args]); return { jobId: 'j1', state: 'running' }; },
    status: async jobId => ({ jobId, state: 'running' }),
    cancel: async (...args) => { calls.push(['cancel', ...args]); return { state: 'cancelling' }; },
    close: async () => {},
  };
  const h = harness(t, { serviceFactory: async () => fake });
  const accepted = await h.request('tools/call', { name: 'collab_send', arguments: { requestId: 'r1', cwd: resolve('fixture'), prompt: 'read only' } });
  assert.equal(accepted.result.structuredContent.jobId, 'j1');
  h.notify('notifications/cancelled', { requestId: 1 });
  h.notify('tools/call', { name: 'collab_send', arguments: { requestId: 'notification-must-not-execute', cwd: resolve('fixture'), prompt: 'no execution without id' } });
  const status = await h.request('tools/call', { name: 'collab_status', arguments: { jobId: 'j1' } });
  assert.equal(status.result.structuredContent.state, 'running');
  assert.equal(calls.filter(c => c[0] === 'cancel').length, 0);
  assert.equal(calls.filter(c => c[0] === 'send').length, 1);
  const invalid = await h.request('tools/call', { name: 'collab_send', arguments: { requestId: 'r2', cwd: resolve('fixture'), prompt: 'x', permissions: 'approve-all' } });
  assert.equal(invalid.result.isError, true);
  assert.equal(JSON.parse(invalid.result.content[0].text).code, 'INVALID_INPUT');
});
