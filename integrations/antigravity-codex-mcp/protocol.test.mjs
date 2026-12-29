import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { resolve, join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { projectHintKey } from '../collab-core/monitor-project.mjs';
import { startMcpServer, inspect } from './server.mjs';
import { collaborationRoot, createRunnerExecutor } from './collaboration.mjs';
import { createCollaborationService } from '../collab-core/index.mjs';

test('Codex catalog is discoverable, accepts no launch overrides and does not constrain effort to a stale enum', async t => {
  const h = harness(t);
  const { result } = await h.request('tools/list');
  const fields = name => result.tools.find(tool => tool.name === name).inputSchema.properties;
  assert.deepEqual(Object.keys(fields('codex_models')), ['cwd','model']);
  for (const name of ['delegate_to_codex','codex_send','codex_configure']) {
    assert.equal(fields(name).reasoning_effort.type,'string');
    assert.equal(fields(name).reasoning_effort.enum,undefined);
  }
  for (const args of [{cwd:'.'}, {cwd:process.cwd(),prompt:'forbidden'}, {cwd:process.cwd(),model:'--invalid'}, {cwd:process.cwd(),argv:[]}]) {
    const reply=await h.request('tools/call',{name:'codex_models',arguments:args});
    assert.equal(reply.result.isError,true);
  }
});

test('all Antigravity aliases reject unsupported access and the one-shot route cannot bypass approval', async t => {
  const h = harness(t, { projectAccess: async ({ cwd }) => ({ cwd, review: false, develop: false, full: false, managed: false }),
    serviceFactory: async () => ({ send: async () => assert.fail('cannot admit'), close: async () => {} }) });
  const {result} = await h.request('tools/list');
  const fields = name => result.tools.find(tool => tool.name === name).inputSchema.properties;
  assert.deepEqual(fields('collab_inspect').backend.enum, ['dsh','codex']);
  assert.deepEqual(Object.keys(fields('collab_check_workspace')), ['cwd','backend','session','refresh']);
  assert.equal(result.tools.find(t=>t.name==='collab_check_workspace').annotations.readOnlyHint,false);
  assert.deepEqual(fields('codex_exec').permissions.enum, ['approve-reads','deny-all']);
  for (const name of ['codex_exec','delegate_to_codex','codex_send']) {
    assert.match(fields(name).prompt.description, /read-only commands/);
    assert.doesNotMatch(fields(name).prompt.description, /Do not invoke a shell/);
  }
  const call = async (name, more) => {
    const reply = await h.request('tools/call',{name,arguments:{cwd:process.cwd(),prompt:'test',...more}});
    assert.equal(reply.result.isError,true);
    return JSON.parse(reply.result.content[0].text).code;
  };
  for(const name of ['codex_send','delegate_to_codex','collab_send']) {
    assert.equal(await call(name,{requestId:'test',access:'full'}),'PROJECT_ACCESS_DENIED');
  }
  for(const more of [{permissions:'approve-all'},{permissions:'unexpected'},{timeout:1}]) assert.equal(await call('codex_exec',more),more.permissions==='approve-all'?'PROJECT_ACCESS_UNSUPPORTED':'INVALID_INPUT');
  assert.equal(await call('codex_exec',{access:'full'}),'PROJECT_ACCESS_UNSUPPORTED');
});

test('codex_status never forwards a private runner exception or CLI rows',async()=>{
  for(const [code,expected] of [['PRIVATE_CODE','SESSION_STATUS_UNKNOWN'],['AUTHENTICATION_FAILED','AUTHENTICATION_FAILED']]){
    await assert.rejects(inspect('status',{cwd:resolve('fixture')},{
      lock:async(a,fn)=>fn(),execute:async()=>{throw Object.assign(Error('PRIVATE stderr'),{code,details:{rows:['PRIVATE'],message:'PRIVATE'}});}
    }),e=>{
      assert.equal(e.code,expected);
      assert.doesNotMatch(e.message+JSON.stringify(e),/PRIVATE/);
      return true;
    });
  }
});

test('codex_status preserves both the public label and native session selection',async()=>{
  const summary={model:'selected',desiredOptions:{reasoning_effort:'high'},nativeSessionId:'original',configOptions:[{category:'thought_level',currentValue:'high'}]};
  const result=await inspect('status',{session:'review',cwd:resolve('fixture')},{
    lock:async(a,fn)=>{assert.equal(a.session,'agy-review');return fn();},
    execute:async a=>{assert.equal(a.action,'status');return {ok:true,status:[],session:summary};},
  });
  assert.equal(result.session,'review');assert.deepEqual(result.sessionDetails,summary);
});

test('codex_cancel scopes the runner to this host and exact project/session', async () => {
  const cwd = resolve('fixture');
  const result = await inspect('cancel', { cwd, session:'review', sourceBackend:'dsh', root:'injected' }, {
    lock: async (_input, fn) => fn(),
    execute: async (input, cli, deps) => {
      assert.equal(input.action, 'cancel');
      assert.equal(input.cwd, cwd);
      assert.equal(input.session, 'agy-review');
      assert.equal(cli, undefined);
      assert.deepEqual(deps, { sourceBackend:'antigravity', root:collaborationRoot() });
      return { ok:true };
    },
  });
  assert.equal(result.session,'review');
});

test('both persistent aliases return the same durable job and execute once under the grant and lock', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'codex-async-send-'));
  const calls = [];
  const projectAccess = async () => { calls.push('grant'); return { develop:true }; };
  const execute = createRunnerExecutor({
    projectAccess,
    withSessionLock: async (_a, fn) => {
      calls.push('lock');
      try { return await fn(); } finally { calls.push('unlock'); }
    },
    run: async a => {
      calls.push([a.action, a.session, a.permissions, a.executionConfig, a.requestId]);
      return { ok:true, text:'done', stopReason:'end_turn' };
    },
  });
  const service = createCollaborationService({ root:cwd, execute, trustedContext:{ sourceBackend:'antigravity', transport:'acp' } });
  const h = harness(t, { projectAccess, serviceFactory:async () => service });
  t.after(() => rm(cwd, { recursive:true, force:true }));
  const read = { cwd, prompt:'read', requestId:'r1', permissions:'deny-all' };
  const submit = async (name, args) => {
    const { result } = await call(h, name, args);
    assert.equal(result.isError, false, result.content[0].text);
    const receipt = result.structuredContent;
    assert.equal(receipt.asynchronous, true);
    assert.equal(receipt.answer, '');
    assert.ok(receipt.jobId);
    return receipt.jobId;
  };
  const first = await submit('delegate_to_codex', read);
  assert.equal(await submit('codex_send', read), first);
  assert.equal((await service.wait(first, 3000)).job.state, 'completed');
  const next = await submit('codex_send', { cwd, prompt:'write', requestId:'r2', session:'two', access:'develop', model:'native-m' });
  assert.equal((await service.wait(next, 3000)).job.state, 'completed');
  assert.deepEqual(calls, [
    'lock', ['send','agy-default','deny-all',undefined,'r1'], 'unlock',
    'grant', 'lock', 'grant', ['send','agy-two','approve-writes',{model:'native-m'},'r2'], 'unlock',
  ]);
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
  const events = await h.request('tools/call', { name: 'collab_app_events', arguments: { jobId: fixtureId, afterSeq: 1 } });
  assert.equal(events.result.structuredContent.events[0].jobId, fixtureId);
  assert.equal(events.result.structuredContent.reset, true);
  assert.equal(events.result.structuredContent.gap, false);
  assert.equal(events.result.structuredContent.observationGap, false);
});

const fixtureId = 'djob-11111111-1111-4111-8111-111111111111';
function desktopJob(overrides = {}) {
  return { schemaVersion: 1, version: 3, requestId: 'r1', nativeRequestId: 'collab-' + 'a'.repeat(64),
    accepted: true, updatedAt: '2026-12-10T12:00:00Z', baseSeq: 0, jobId: fixtureId, grantId: 'grant-fixture', hostInstanceId: 'host-fixture', clientId: 'antigravity', sessionId: 'session-fixture',
    state: 'completed', gap: false, snapshotVersion: 1, nextSeq: 4, createdAt: '2026-12-10T12:00:00Z', ...overrides };
}
function desktopPage(overrides = {}) {
  const page = { jobId: fixtureId, events: [{ seq: 4, nativeSeq: 18, kind: 'message.completed', actor: { role: 'assistant' }, payload: { text: 'hello' }, visibility: 'public' }],
    snapshotVersion: 1, nextSeq: 4, hasMore: false, reset: true, gap: true, ...overrides };
  page.events = page.events.map(e => ({ ...e, id: 'message-' + e.seq, occurredAt: '2026-12-10T12:00:00Z' }));
  return page;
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

test('monitor uses per-call workspace hints and filters the local reader without exposing unrelated metadata',async t=>{
  const seen=[];
  const h=harness(t,{serviceFactory:()=>({list:async args=>{
    seen.push(args);
    return {jobs:[],hasMore:false};
  },close:async()=>{}})});
  const cwd=resolve('project-B');
  const {result}=await h.request('tools/call',{name:'collab_app_snapshot',arguments:{cwd},_meta:{
    'antigravity.google/workspace_paths':[cwd], 'antigravity.google/conversation_id':'private',
  }});
  assert.deepEqual(result.structuredContent,{jobs:[],hasMore:false,hostProject:cwd});
  assert.deepEqual(seen,[{limit:50,cwd,hostSessionId:'private'}]);
  assert.ok(!JSON.stringify(result).includes('private'));
});

test('Codex-delegated Antigravity cannot start the reverse MCP server', () => {
  const previous = process.env.DSH_COLLAB_CODEX_TO_AGY;
  try {
    process.env.DSH_COLLAB_CODEX_TO_AGY = '1';
    assert.throws(() => startMcpServer({ input: new PassThrough(), output: new PassThrough(), desktopRegistryRoot: null }), { code: 'COLLAB_REENTRY_DENIED' });
  } finally {
    if (previous === undefined) delete process.env.DSH_COLLAB_CODEX_TO_AGY;
    else process.env.DSH_COLLAB_CODEX_TO_AGY = previous;
  }
});

test('AG monitor lists and opens only its own ACP jobs, independently of shared job controls', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ag-job-scope-'));
  const previous = process.env.DSH_COLLAB_ROOT;
  process.env.DSH_COLLAB_ROOT = root;
  const h = harness(t);
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_COLLAB_ROOT;
    else process.env.DSH_COLLAB_ROOT = previous;
    await rm(root, { recursive: true, force: true });
  });
  async function seed(sourceBackend, backend, session) {
    const service = createCollaborationService({ root, trustedContext: { sourceBackend, transport: 'acp' }, execute: async () => ({ text: 'fixture' }) });
    try {
      const { jobId } = await service.send({ backend, cwd: root, session, requestId: session, prompt: 'fixture', permissions: 'deny-all' }, {hostSessionId:'private-conversation'});
      return (await service.wait(jobId, 3000)).job;
    } finally { await service.close(); }
  }
  const shared = await seed('dsh', 'antigravity', 'agy-shared');
  const other = await seed('dsh', 'codex', 'agy-other');
  for (const [backend, session] of [['antigravity', 'cdx-ag-review'], ['dsh', 'cdx-review']]) {
    const { jobId, version } = await seed('codex', backend, session);
    for (const name of ['collab_status', 'collab_events', 'collab_result', 'collab_wait', 'collab_cancel', 'collab_open_monitor', 'collab_app_snapshot', 'collab_app_events']) {
      const { result } = await call(h, name, { jobId, ...(name === 'collab_cancel' ? { expectedVersion: version } : {}) });
      assert.equal(JSON.parse(result.content[0].text).code, 'JOB_NOT_FOUND', name);
    }
  }
  assert.equal((await call(h,'collab_status',{jobId:shared.jobId})).result.structuredContent.jobId,shared.jobId);
  assert.deepEqual((await call(h,'collab_app_snapshot',{projectsOnly:true})).result.structuredContent.projects,[]);
  for (const name of ['collab_open_monitor', 'collab_app_snapshot', 'collab_app_events']) {
    for (const job of [shared,other]) {
      assert.equal((await call(h,name,{jobId:job.jobId})).result.structuredContent.code,'JOB_NOT_FOUND');
    }
  }
  const peer = await seed('antigravity', 'codex', 'agy-direct');
  const native = await seed('antigravity', 'dsh', 'agy-native');
  const snapshot = async (server, id, args={}) => (await server.request('tools/call', {
    name:'collab_app_snapshot', arguments:args, _meta:{'antigravity.google/conversation_id':id,'antigravity.google/workspace_paths':[tmpdir()]},
  })).result.structuredContent;
  for (const args of [{},{cwd:tmpdir()}]) {
    const page=await snapshot(h,'private-conversation',args);
    assert.equal(projectHintKey(page.dispatchProject),projectHintKey(root));
    assert.doesNotMatch(JSON.stringify(page),/private-conversation/);
  }
  assert.equal((await snapshot(h,'different')).dispatchProject,undefined);
  assert.equal((await snapshot(h,'private-conversation',{projectsOnly:true})).dispatchProject,undefined);
  for (const name of ['collab_open_monitor','collab_app_snapshot']) {
    const page=(await call(h,name,{cwd:root})).result.structuredContent;
    assert.deepEqual(page.jobs.map(j=>j.jobId).sort(),[peer.jobId,native.jobId].sort());
    assert.equal(page.hasMore,false);
  }
  const directory=(await call(h,'collab_app_snapshot',{projectsOnly:true})).result.structuredContent;
  assert.deepEqual(directory.projects.map(projectHintKey),[projectHintKey(root)]);
  const direct = harness(t, { standalone: true });
  assert.equal((await snapshot(direct,'private-conversation')).dispatchProject,undefined);
  for (const name of ['collab_open_monitor', 'collab_app_snapshot']) {
    const result = (await call(direct, name, { jobId: peer.jobId })).result;
    assert.deepEqual(result.structuredContent.jobs.map(j => j.jobId), [peer.jobId]);
    assert.equal((await call(direct, name, { jobId: shared.jobId })).result.structuredContent.code, 'JOB_NOT_FOUND');
    assert.equal((await call(direct, name, { jobId: native.jobId })).result.structuredContent.code, 'JOB_NOT_FOUND');
  }
});

test('MCP advertises legacy and async tools and serves real monitor resources without starting executor', async t => {
  let started = 0;
  const h = harness(t, { serviceFactory: () => { started++; throw new Error('Unexpected execution'); } });
  assert.equal((await h.request('initialize')).result.protocolVersion, '2024-11-05');
  const init = await h.request('initialize', { protocolVersion: '2026-01-01' });
  assert.equal(init.result.protocolVersion, '2026-01-01');
  assert.ok(init.result.capabilities.resources);
  assert.equal(init.result.serverInfo.name, 'collaboration-mcp');
  assert.equal(init.result.serverInfo.title, 'Agent Collaboration');
  assert.match(init.result.instructions, /Persistent conversation is the default/);
  assert.match(init.result.instructions, /Infer reuse versus a new persistent conversation/);
  assert.match(init.result.instructions, /delegate_to_dsh using native ACP/);
  assert.match(init.result.instructions, /explicitly requests an existing desktop conversation/);
  assert.match(init.result.instructions, /rather than silently falling back/);
  assert.match(init.result.instructions, /never require tool names/i);
  assert.ok(init.result.instructions.includes('node integrations/collab-core/wait-jobs.mjs --mode all|any --job <jobId>'));
  assert.match(init.result.instructions, /wakes you on exit.*collab_result/);
  const listing = await h.request('tools/list');
  assert.ok(listing.result.tools.some(x => x.name === 'delegate_to_codex'));
  assert.ok(listing.result.tools.some(x => x.name === 'collab_send'));
  const opener = listing.result.tools.find(x => x.name === 'collab_open_monitor');
  assert.equal(opener._meta['com.google.antigravity/ui'].entrypoints[0].type, 'aux_pane');
  assert.equal(opener._meta['openai/ui'], undefined);
  assert.equal(opener._meta.ui.resourceUri, 'ui://collab/monitor.html');
  assert.match(opener.description, /Select a job/);
  assert.match(opener.description, /durably registered/);
  assert.match(opener.description, /explicit dsh_desktop_status/);
  assert.match(opener.description, /never scans pairing credentials/);
  const resources = await h.request('resources/list');
  assert.ok(resources.result.resources.length > 0);
  assert.deepEqual((await h.request('resources/templates/list')).result, { resourceTemplates: [] });
  const uri = resources.result.resources[0].uri;
  const page = await h.request('resources/read', { uri });
  assert.equal(page.result.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.match(page.result.contents[0].text, /collab_app_snapshot/);
  const missing = await h.request('resources/read', { uri: 'file:///private' });
  assert.equal(missing.error.code, -32000);
  assert.deepEqual(missing.error.data, { code: -32602, details: null });
  assert.doesNotMatch(JSON.stringify(missing), /private/);
  assert.equal((await h.request('unknown')).error.data.code, 'METHOD_NOT_FOUND');
  assert.equal(started, 0);
});

test('every Antigravity delegation advertises per-turn declarations and keeps them out of executor options', async t => {
  const seen = [];
  const h = harness(t, {
    nativeServiceFactory: () => ({ dispose: async () => {} }),
    serviceFactory: () => ({ ...emptyReader(), send: async (input, observation) => {
      seen.push({ input, observation });
      return { jobId: 'fixture' };
    } }),
  });
  assert.match((await h.request('initialize')).result.instructions, /sender_model and sender_reasoning_effort/);
  const { tools } = (await h.request('tools/list')).result;
  for (const name of ['delegate_to_codex', 'codex_send', 'collab_send', 'delegate_to_dsh']) {
    const tool = tools.find(tool => tool.name === name);
    assert.match(tool.description, /sender_model and sender_reasoning_effort/);
    const { result } = await h.request('tools/call', {name, _meta:{'antigravity.google/conversation_id':'private'},
      arguments:{ cwd: process.cwd(), requestId: name, prompt: 'test',
      model: 'executor', sender_model: 'current', sender_reasoning_effort: 'high' }});
    assert.equal(result.isError, false);
    const { input, observation } = seen.at(-1);
    assert.deepEqual(observation, { hostSessionId:'private', declared: { model: 'current', reasoningEffort: 'high' } });
    assert.equal(input.hostSessionId,undefined);
    assert.deepEqual(input.executionConfig, { model: 'executor' });
    assert.equal(input.sender_model, undefined);
    assert.equal(input.sender_reasoning_effort, undefined);
  }
  assert.equal(seen.length, 4);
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
  let failure, sends = 0;
  const client = async (action, args) => { assert.equal(args.pairingId, pairingId); if (failure) throw Object.assign(new Error('private connection details'), { code: failure }); if (action === 'send') sends++; return job; };
  const options = { serviceFactory: emptyReader, desktopClient: client, desktopRegistryRoot: root };
  const first = harness(t, options);
  await call(first, 'dsh_desktop_status', { pairingId, jobId: id });
  const second = harness(t, options);
  const snapshot = await call(second, 'collab_app_snapshot');
  assert.equal(snapshot.result.structuredContent.jobs[0].jobId, id);
  assert.equal(snapshot.result.structuredContent.jobs[0].sourceBackend, 'antigravity');
  assert.equal(sends, 0);
  const focused = (await call(second, 'collab_open_monitor', { jobId: id })).result;
  assert.equal(focused.structuredContent.jobs[0].jobId, id);
  assert.doesNotMatch(JSON.stringify(focused), /grant-1|host-1|pairingId/);
  for (const code of ['BRIDGE_CONNECTION_LOST', 'EIO', 'PAIRING_UNAVAILABLE', 'UNAUTHORIZED', 'NOT_FOUND', 'FORBIDDEN']) {
    failure = code;
    for (const name of ['collab_open_monitor', 'collab_app_snapshot', 'collab_app_events']) {
      const { result } = await call(second, name, { jobId: id });
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent.code, ['BRIDGE_CONNECTION_LOST','EIO'].includes(code) ? 'MONITOR_UNAVAILABLE' : 'JOB_NOT_FOUND');
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
      assert.doesNotMatch(JSON.stringify(result), /private|grant-1|session-1|djob-/);
    }
  }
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
    ['missing authoritative gap', { gap: undefined }, {}, 'MONITOR_UNAVAILABLE'],
    ['other job', { jobId: 'another-job' }, {}, 'JOB_NOT_FOUND'],
    ['other grant', { grantId: 'another-grant' }, {}, 'JOB_NOT_FOUND'],
    ['other host', { hostInstanceId: 'another-host' }, {}, 'JOB_NOT_FOUND'],
    ['other session', { sessionId: 'another-session' }, {}, 'JOB_NOT_FOUND'],
    ['other client', { clientId: 'another-client' }, {}, 'JOB_NOT_FOUND'],
    ['new window', { snapshotVersion: 2 }, {}, true],
    ['missing page window', {}, { snapshotVersion: undefined }, 'MONITOR_UNAVAILABLE'],
    ['stale status cursor', { nextSeq: 3 }, {}, true],
    ['status failed', null, {}, 'MONITOR_UNAVAILABLE'],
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
    const result = (await call(h, 'collab_app_events', { jobId: fixtureId, afterSeq: 0 })).result.structuredContent;
    if (typeof expectedGap === 'string') {
      assert.equal(result.code, expectedGap);
      assert.deepEqual(calls.map(([action]) => action), Object.hasOwn(page, 'snapshotVersion')
        ? ['send', 'status', 'events'] : ['send', 'status']);
      return;
    }
    assert.equal(result.reset, true);
    assert.equal(result.gap, expectedGap);
    assert.equal(result.observationGap, expectedGap);
    assert.deepEqual(calls.map(([action]) => action), ['send', 'status', 'events', 'status']);
    for (const [, args] of calls) { assert.equal(args.pairingId, 'parent-fixture'); assert.equal(args.childHandle, 'child-fixture'); }
    assert.equal(calls[2][1].jobId, fixtureId);
  });
});

test('desktop non-reset pages do not turn native metadata sequence spacing into gaps', async t => {
  const h = harness(t, { serviceFactory: emptyReader, desktopClient: async action => {
    if (action === 'send' || action === 'status') return desktopJob();
    assert.equal(action, 'events');
    return desktopPage({ reset: false, gap: false, events: [
      { seq: 3, nativeSeq: 10, kind: 'message.completed', actor: { role: 'user' }, payload: { text: 'request' }, visibility: 'public' },
      { seq: 4, nativeSeq: 18, kind: 'message.completed', actor: { role: 'assistant' }, payload: { text: 'reply' }, visibility: 'public' },
    ] });
  } });
  await call(h, 'dsh_desktop_send', { pairingId: 'fixture', requestId: 'r1', prompt: 'hello' });
  const value = (await call(h, 'collab_app_events', { jobId: fixtureId, afterSeq: 2 })).result.structuredContent;
  assert.equal(value.gap, false); assert.equal(value.observationGap, false);
  assert.deepEqual(value.events.map(e => e.seq), [3, 4]);
});

test('new desktop reset-only page with gap false needs no legacy status correction', async t => {
  const h = harness(t, { serviceFactory: emptyReader, desktopClient: async action => {
    if (action === 'send' || action === 'status') return desktopJob();
    assert.equal(action, 'events');
    return desktopPage({ reset: true, gap: false });
  } });
  await call(h, 'dsh_desktop_send', { pairingId: 'fixture', requestId: 'r1', prompt: 'hello' });
  const value = (await call(h, 'collab_app_events', { jobId: fixtureId })).result.structuredContent;
  assert.equal(value.reset, true); assert.equal(value.gap, false); assert.equal(value.observationGap, false);
});

test('cached clear snapshot never masks a later failed status or true non-reset gap', async t => {
  let statusReads = 0;
  let reset = true;
  const h = harness(t, { serviceFactory: emptyReader, desktopClient: async action => {
    if (action === 'send') return desktopJob();
    if (action === 'status') { if (++statusReads === 2) throw new Error('offline'); return desktopJob(); }
    return desktopPage({ reset });
  } });
  await call(h, 'dsh_desktop_send', { pairingId: 'fixture', requestId: 'r1', prompt: 'hello' });
  await call(h, 'collab_app_snapshot');
  assert.equal((await call(h, 'collab_app_events', { jobId: fixtureId })).result.structuredContent.code, 'MONITOR_UNAVAILABLE');
  reset = false;
  assert.equal((await call(h, 'collab_app_events', { jobId: fixtureId })).result.structuredContent.gap, true);
  assert.equal(statusReads, 3);
});

test('desktop provenance is controlled by exact client binding, never labels or upstream display hints', async t => {
  for (const clientId of ['antigravity', 'different-client', undefined]) await t.test(String(clientId), async t => {
    const job = desktopJob({ clientId, sessionId: 'agy-default', sourceBackend: 'antigravity', transport: 'invented' });
    const h = harness(t, { serviceFactory: emptyReader, desktopClient: async () => job });
    await call(h, 'dsh_desktop_send', { pairingId: 'fixture', requestId: 'r1', prompt: 'hello' });
    const value = (await call(h, 'collab_app_snapshot')).result.structuredContent.jobs[0];
    if (clientId !== 'antigravity') return assert.equal(value, undefined);
    assert.equal(value.backend, 'dsh'); assert.equal(value.transport, 'desktop-bridge');
    assert.equal(value.sourceBackend, 'antigravity');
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
  assert.equal(item, undefined);
  const events = await call(h, 'collab_app_events', { jobId: fixtureId });
  assert.equal(events.result.isError, true);
  assert.equal(JSON.parse(events.result.content[0].text).code, 'JOB_NOT_FOUND');
  assert.deepEqual(routes, ['fixture', 'wrong-route', 'fixture', 'fixture']);
});

test('shared catalog retains target backend without guessed source; reconnect does not restore desktop grants', async t => {
  const jobs = [{ jobId: 'j1', backend: 'codex', session: 'agy-default', createdAt: '2026-12-11' }, { jobId: 'j2', backend: 'antigravity', session: 'dsh-looking', createdAt: '2026-12-10' }];
  let reads = 0;
  const h = harness(t, { serviceFactory: () => ({ ...emptyReader(), list: async () => ({ jobs, hasMore: false }), events: async args => { reads++; return { events: [], nextSeq: args.afterSeq ?? 0, gap: false }; } }),
    desktopClient: async () => { throw new Error('Must not guess pairing or recover previous desktop jobs'); } });
  assert.deepEqual((await call(h, 'collab_open_monitor')).result.structuredContent.jobs, jobs);
  const result = await call(h, 'collab_app_events', { jobId: fixtureId });
  assert.equal(result.result.structuredContent.code, 'JOB_NOT_FOUND'); assert.equal(reads, 0);
  const injected = await call(h, 'collab_app_events', { jobId: 'j1', pairingId: 'injected' });
  assert.equal(injected.result.isError, true); assert.equal(reads, 0);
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
  const recovered = await call(h, 'dsh_desktop_status', { pairingId: 'original-pairing', childHandle: 'original-child', jobId: fixtureId });
  assert.equal(recovered.result.isError, false);
  assert.equal(calls.length, 1); assert.equal(calls[0][0], 'status');
  const item = (await call(h, 'collab_app_snapshot')).result.structuredContent.jobs[0];
  assert.equal(item.sourceBackend, 'antigravity'); assert.equal(item.backend, 'dsh'); assert.equal(item.transport, 'desktop-bridge');
  const page = (await call(h, 'collab_app_events', { jobId: fixtureId })).result.structuredContent;
  assert.equal(page.gap, false);
  assert.deepEqual(calls.map(([action]) => action), ['status', 'status', 'status', 'events', 'status']);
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
      const reply = await call(h, 'dsh_desktop_status', { pairingId: 'fixture', jobId: fixtureId });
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
      const original = { pairingId: 'original-pair', childHandle: 'original-child', jobId: fixtureId };
      await call(h, 'dsh_desktop_status', original);
      changed = true;
      const requestChange = Object.fromEntries(Object.entries(change).filter(([key]) => ['pairingId', 'childHandle'].includes(key)));
      const rejected = await call(h, 'dsh_desktop_status', { ...original, ...requestChange });
      assert.equal(rejected.result.isError, true);
      changed = false;
      const item = (await call(h, 'collab_app_snapshot')).result.structuredContent.jobs[0];
      assert.equal(item.session, 'session-fixture'); assert.equal(item.grantId, undefined);
      assert.deepEqual(routes[2], original);
    });
  }
});

test('MCP send returns a handle and a notification cannot submit another job', async t => {
  const calls = [];
  const fake = {
    send: async args => { calls.push(['send', args]); return { jobId: 'j1', state: 'running' }; },
    status: async jobId => ({ jobId, state: 'running' }),
    close: async () => {},
  };
  const h = harness(t, { serviceFactory: async () => fake });
  const accepted = await h.request('tools/call', { name: 'collab_send', arguments: { requestId: 'r1', cwd: resolve('fixture'), prompt: 'read only' } });
  assert.equal(accepted.result.structuredContent.jobId, 'j1');
  h.notify('tools/call', { name: 'collab_send', arguments: { requestId: 'notification-must-not-execute', cwd: resolve('fixture'), prompt: 'no execution without id' } });
  const status = await h.request('tools/call', { name: 'collab_status', arguments: { jobId: 'j1' } });
  assert.equal(status.result.structuredContent.state, 'running');
  assert.equal(calls.filter(c => c[0] === 'send').length, 1);
  const invalid = await h.request('tools/call', { name: 'collab_send', arguments: { requestId: 'r2', cwd: resolve('fixture'), prompt: 'x', permissions: 'approve-all' } });
  assert.equal(invalid.result.isError, true);
  assert.equal(JSON.parse(invalid.result.content[0].text).code, 'INVALID_INPUT');
});

test('standalone Antigravity delegates only to Codex, with no DSH discovery or desktop tools', async t=>{
  let allowed=false;
  const sent=[];
  const h=harness(t,{standalone:true,nativeServiceFactory:()=>assert.fail('DSH'),desktopClient:()=>assert.fail('desktop'),
    projectAccess:async id=>{
      assert.equal(id.backend,'codex'); assert.equal(id.sourceBackend,'antigravity');
      return {cwd:id.cwd,develop:allowed};
    },
    serviceFactory:async()=>({send:async args=>{sent.push(args);return {jobId:'fixture'};},close:async()=>{}})});
  const {result:{tools}}=await h.request('tools/list');
  assert.ok(!tools.some(t=>t.name.includes('dsh')));
  const fields = name=>tools.find(t=>t.name===name).inputSchema.properties;
  assert.deepEqual(fields('collab_access').backend.enum,['codex']);
  assert.equal(fields('delegate_to_codex').include_trace,undefined);
  const call=async(name,args)=>{
    const {result}=await h.request('tools/call',{name,arguments:args});
    return result.isError ? JSON.parse(result.content[0].text).code : result.structuredContent;
  };
  const cwd=process.cwd();
  assert.equal(await call('dsh_session',{cwd,action:'status'}),'METHOD_NOT_FOUND');
  assert.equal(await call('collab_access',{cwd,backend:'dsh'}),'INVALID_INPUT');
  for(const name of ['delegate_to_codex','codex_send','collab_send']){
    const req={cwd,prompt:'x',requestId:name,access:'develop'};
    allowed=false;
    assert.equal(await call(name,req),'PROJECT_ACCESS_DENIED');
    allowed=true;
    assert.equal((await call(name,req)).jobId,'fixture');
  }
  assert.deepEqual(sent.map(a=>a.permissions),Array(3).fill('approve-writes'));
});
