import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createCollaborationService, createCollaborationReader } from '../collab-core/index.mjs';
import { startCodexDshMcp } from './server.mjs';
import { boundOperation, sendResult, workerFailure } from './antigravity-worker.mjs';
import { dispatchAntigravity, runAntigravity, workerEnv } from './antigravity.mjs';
import { readOnlyInstructions } from '../collaboration-mcp-core/access.mjs';

async function setup(t, overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'codex-dsh-test-'));
  const root = join(dir, 'jobs'), cwd = join(dir, 'project'); await mkdir(cwd);
  const calls = [];
  const adapter = {
    async authorize(id) {
      assert.equal(id.namespace, 'codex');
      const path = await realpath(id.cwd);
      return { ...id, cwd: process.platform === 'win32' ? path.toLowerCase() : path };
    },
    configure: async id => { calls.push(id); return id; },
    async execute(input) { calls.push(input); return { status: 'completed', text: 'one answer' }; },
    async dispose() {}, ...overrides,
  };
  let nextId = 0;
  const servers = [];
  t.after(async () => {
    for (const s of servers) await s.close();
    assert.ok(dir.startsWith(join(tmpdir(), 'codex-dsh-test-')));
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  function connect(opts = {}) {
    const input = new PassThrough(), output = new PassThrough(), pending = new Map();
    const api = startCodexDshMcp({ root, input, output, nativeFactory: async () => adapter, ...opts });
    servers.push(api);
    output.on('data', chunk => {
      const response = JSON.parse(chunk.toString());
      const done = pending.get(response.id); pending.delete(response.id); done(response);
    });
    const rpc = (method, params) => new Promise(resolve => {
      const id = ++nextId;
      pending.set(id, resolve);
      input.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n');
    });
    async function call(name, args = {}, _meta) {
      const { result, error } = await rpc('tools/call', { name, arguments: args, _meta });
      if (error) return error;
      return result.isError ? JSON.parse(result.content[0].text) : result.structuredContent;
    }
    return { ...api, rpc, call };
  }
  return { root, cwd, dir, connect, calls, adapter, request: { cwd, requestId: 'r1', prompt: 'inspect project', session: 'review' } };
}

test('Antigravity worker errors keep public operation codes across the parent boundary', async () => {
  for (const code of ['SESSION_BUSY', 'CHANNEL_BUSY', 'MODEL_NOT_ALLOWED', 'CLEANUP_FAILED', 'PRIVATE']) {
    const worker = new EventEmitter();
    worker.stdout = new PassThrough(); worker.stderr = new PassThrough();
    const pending = runAntigravity({}, {}, class { constructor() { return worker; } });
    worker.emit('message', { ready: true });
    worker.emit('message', workerFailure({ code }));
    worker.emit('exit', 0);
    await assert.rejects(pending, { code: code === 'PRIVATE' ? 'SESSION_OUTCOME_UNKNOWN' : code });
  }
});

test('catalog failure never reports a submitted turn, while status retains uncertainty', async t => {
  const { connect, cwd } = await setup(t);
  const { call } = connect({ agy: async () => {
    const frame = workerFailure(new Error('PRIVATE timeout'));
    throw Object.assign(new Error('PRIVATE timeout'), { code: frame.error });
  } });
  const result = await call('antigravity_session', { cwd, action: 'catalog' });
  assert.equal(result.code, 'MODEL_CATALOG_UNAVAILABLE');
  assert.equal(result.generationSent, false);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|TLS/);
  assert.equal((await call('antigravity_session', { cwd, action: 'status' })).code, 'SESSION_OUTCOME_UNKNOWN');
});

test('Antigravity control cancellation releases only reservations whose worker never started', async t => {
  const { root, cwd } = await setup(t);
  const open = () => createCollaborationService({ root, execute: () => assert.fail('unexpected send') });
  const jobs = open();
  let started = 0;
  for (const action of ['configure', 'close']) {
    const args = { action, cwd, session: action, ...(action === 'configure' && { model:'fixture' }) };
    const waiting = new AbortController();
    await assert.rejects(dispatchAntigravity('antigravity_session', args, {
      signal: waiting.signal,
      jobs: { withIdleChannel: (id, work) => jobs.withIdleChannel(id, () => { waiting.abort(); return work(); }) },
      run: () => { started++; },
    }), { code:'ABORTED' });
    const running = new AbortController();
    await assert.rejects(dispatchAntigravity('antigravity_session', { ...args, session: action + '-started' }, {
      jobs, signal: running.signal,
      run() { started++; running.abort(); throw Object.assign(new Error(), { code:'ABORTED' }); },
    }), { code:'ABORTED' });
  }
  assert.equal(started, 2);
  await jobs.close();
  const reopened = open();
  try {
    for (const action of ['configure','close']) {
      const check = suffix => reopened.withIdleChannel({ backend:'antigravity', cwd, session:'cdx-ag-' + action + suffix }, () => true);
      assert.equal(await check(''), true);
      await assert.rejects(check('-started'), { code:'CHANNEL_BUSY' });
    }
  } finally { await reopened.close(); }
});

test('Codex wire keeps the original denied job, does not send on replay, then accepts a report on the same channel',async t => {
  const f = await setup(t); let sent = 0;
  const {call} = f.connect({projectAccess: async ({ cwd }) => ({ cwd, review: false, develop: false, full: false, managed: false }), agy:async input=>{
    sent++;
    assert.equal(input.permissions,'approve-reads');
    assert.ok(input.prompt.includes(readOnlyInstructions));
    return {ok:true,stopReason:'end_turn',...(sent === 1 ? {text:'  ',taskFailure:'PERMISSION_DENIED'} : {text:'verified report'})};
  }});
  const name='delegate_to_antigravity', review={...f.request,access:'review'};
  assert.equal((await call(name,{...review,access:'full'})).code,'PROJECT_ACCESS_DENIED');
  assert.equal((await call('collab_access',{cwd:f.cwd,backend:'dsh',scope:'full'})).code,'INVALID_INPUT');
  const first=await call(name,review);
  await call('collab_wait',{jobId:first.jobId,timeoutMs:5000});
  const failed=await call('collab_result',{jobId:first.jobId});
  assert.equal(failed.state,'failed');
  assert.equal(failed.result.error.code,'PERMISSION_DENIED');
  assert.equal((await call(name,review)).jobId,first.jobId);
  assert.equal(sent,1);
  const follow=await call(name,{...review,requestId:'new-task'});
  assert.equal(follow.channelId,first.channelId);
  await call('collab_wait',{jobId:follow.jobId,timeoutMs:5000});
  assert.equal((await call('collab_result',{jobId:follow.jobId})).result.answer,'verified report');
  assert.equal(sent,2);
});

test('delegated Antigravity cannot start the reverse Codex collaboration MCP', () => {
  const before = process.env.DSH_COLLAB_CODEX_TO_AGY;
  try {
    process.env.DSH_COLLAB_CODEX_TO_AGY = '1';
    assert.throws(() => startCodexDshMcp(), { code: 'COLLAB_REENTRY_DENIED' });
  } finally {
    if (before === undefined) delete process.env.DSH_COLLAB_CODEX_TO_AGY;
    else process.env.DSH_COLLAB_CODEX_TO_AGY = before;
  }
});

test('stdio discovery is lazy, only fixed DSH and Antigravity tools are callable', async t => {
  const f = await setup(t); let opened = 0;
  const { rpc, call } = f.connect({ nativeFactory: () => { opened++; throw Error('private token'); } });
  assert.equal((await rpc('initialize', { protocolVersion: '2025-06-18' })).result.serverInfo.name, 'codex-dsh');
  const { tools } = (await rpc('tools/list')).result;
  assert.deepEqual(tools.filter(t => !t.name.startsWith('dsh_desktop_')).map(t => t.name).sort(), ['antigravity_session','collab_access','collab_app_events','collab_app_snapshot','collab_cancel','collab_check_workspace','collab_events','collab_inspect','collab_notify','collab_open_monitor','collab_result','collab_status','collab_wait','delegate_to_antigravity','delegate_to_dsh','dsh_session']);
  assert.equal(tools.length, 25);
  assert.equal(tools.find(t => t.name === 'collab_check_workspace').annotations.readOnlyHint, false);
  assert.equal((await call('collab_check_workspace',{cwd:f.cwd,backend:'dsh',command:'forbidden'})).code,'INVALID_INPUT');
  for (const name of ['delegate_to_codex', 'collab_send', 'codex_exec', 'constructor']) assert.equal((await call(name)).code, -32602);
  for (const bad of [{ cwd: '.' }, { session: '../x' }, { sourceBackend: 'codex' }, { namespace: 'agy' }, { permissionMode: 'unknown-mode' }, { executionConfig: {} }]) assert.equal((await call('delegate_to_dsh', { ...f.request, ...bad })).code, 'INVALID_INPUT');
  assert.equal(opened, 0);
  assert.equal((await call('dsh_desktop_send', { clientId: 'antigravity' })).code, 'INVALID_INPUT');
  const unavailable = await call('delegate_to_dsh', f.request);
  assert.equal(unavailable.code, 'DSH_ACP_FAILED'); assert.doesNotMatch(JSON.stringify(unavailable), /private token/);
});

test('collab_notify accepts only host thread metadata and checks every job before registering', { timeout: 5000 }, async t => {
  const f = await setup(t), delivered = Promise.withResolvers(), sent = [];
  const { call, rpc } = f.connect({ enqueue: item => { sent.push(item); delivered.resolve(item); } });
  const schema = (await rpc('tools/list')).result.tools.find(tool => tool.name === 'collab_notify').inputSchema;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(Object.keys(schema.properties).sort(), ['jobIds', 'mode', 'stallMs', 'timeoutMs']);
  assert.match((await rpc('initialize', {})).result.instructions, /collab_notify.*collab_result/);
  const { jobId } = await call('delegate_to_dsh', f.request);
  await call('collab_wait', { jobId, timeoutMs: 3000 });
  const threadId = randomUUID(), meta = { 'x-codex-turn-metadata': JSON.stringify({ thread_id: threadId }) };
  const args = { jobIds: [jobId], mode: 'any', timeoutMs: 1000 };
  for (const bad of [{ threadId: randomUUID() }, { command: 'queue' }, { url: 'http://example.invalid' },
    { jobIds: [] }, { jobIds: Array(17).fill(jobId) }, { jobIds: [1] }, { mode: 'ANY' },
    { timeoutMs: 999 }, { timeoutMs: 3600001 }, { timeoutMs: 1000.5 },
    { stallMs: 999 }, { stallMs: 1800001 }, { stallMs: 1000.5 }])
    assert.equal((await call('collab_notify', { ...args, ...bad }, meta)).code, 'INVALID_INPUT');
  for (const invalid of [undefined, { threadId: 'bad' }])
    assert.equal((await call('collab_notify', args, invalid)).code, 'THREAD_UNAVAILABLE');
  assert.equal((await call('collab_notify', { ...args, jobIds: [jobId, 'job-' + randomUUID()] }, meta)).code, 'JOB_NOT_FOUND');
  assert.deepEqual(await call('collab_notify', args, meta), { registered: true, ...args, stallMs: 180000 });
  const item = await delivered.promise;
  assert.equal(item.threadId, threadId);
  assert.deepEqual(item.notifications.map(n => n.jobId), [jobId]);
  f.adapter.authorize = async () => { throw Object.assign(Error(), { code: 'DSH_ACP_POLICY_DENIED' }); };
  assert.equal((await call('collab_notify', args, meta)).code, 'DSH_ACP_POLICY_DENIED');
  assert.equal(sent.length, 1);
});

test('closing the observing MCP aborts notification without cancelling the original job', { timeout: 6000 }, async t => {
  const finish = Promise.withResolvers(), sent = [];
  const f = await setup(t);
  const owner = f.connect({ agy: () => finish.promise });
  const observer = f.connect({ standalone: true, enqueue: item => sent.push(item) });
  const { jobId } = await owner.call('delegate_to_antigravity', f.request);
  try {
    const receipt = await observer.call('collab_notify', { jobIds: [jobId], timeoutMs: 1000 }, { threadId: randomUUID() });
    assert.equal(receipt.registered, true);
    await observer.close();
  } finally { finish.resolve({ ok: true, stopReason: 'end_turn', text: 'private answer' }); }
  assert.equal((await owner.call('collab_wait', { jobId, timeoutMs: 3000 })).job.state, 'completed');
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.deepEqual(sent, []);
});

test('both Codex modes serve the MCP App without creating a store or opening an executor', async t => {
  const f = await setup(t);
  let opened = 0;
  const forbidden = () => { opened++; throw Error('must stay offline'); };
  for (const standalone of [false, true]) {
    const { rpc, call } = f.connect({ standalone, nativeFactory: forbidden, desktop: forbidden, agy: forbidden });
    assert.deepEqual((await rpc('initialize', {})).result.capabilities, { tools: {}, resources: {} });
    const { tools } = (await rpc('tools/list')).result;
    const opener = tools.find(tool => tool.name === 'collab_open_monitor');
    const uri = 'ui://collab/monitor.html';
    assert.equal(opener.title, '协作监控');
    assert.match(opener.icons[0].src, /^data:image\/svg\+xml;base64,/);
    assert.deepEqual(tools.filter(t => t._meta?.['openai/ui']?.entrypoints).map(t => t.name), ['collab_open_monitor']);
    assert.deepEqual(opener._meta, {
      ui: { resourceUri: uri },
      'openai/ui': { entrypoints: [{ type: 'global' }, { type: 'thread' }], preferredModelDisplayMode: 'fullscreen' },
    });
    assert.equal(opener.inputSchema.properties.jobId.type, 'string');
    assert.deepEqual(opener.inputSchema.required, []);
    assert.equal(opener.annotations.readOnlyHint, true);
    for (const tool of ['collab_app_snapshot', 'collab_app_events']) {
      const info = tools.find(t => t.name === tool);
      assert.equal(info.annotations.readOnlyHint, true);
      assert.deepEqual(info._meta.ui.visibility, ['app']);
    }
    const { resources } = (await rpc('resources/list')).result;
    assert.deepEqual(resources.map(r => r.uri), [uri]);
    assert.equal(resources[0].name, opener.title);
    assert.equal(resources[0].mimeType, 'text/html;profile=mcp-app');
    assert.deepEqual((await rpc('resources/templates/list')).result, { resourceTemplates: [] });
    const [page] = (await rpc('resources/read', { uri })).result.contents;
    assert.equal(page.uri, uri);
    assert.equal(page.mimeType, resources[0].mimeType);
    assert.match(page.text, /collab_app_snapshot/);
    assert.match(page.text, /collab_app_events/);
    assert.equal((await rpc('resources/read', { uri: 'file:///private' })).error.code, -32602);
    assert.deepEqual(await call('collab_open_monitor'), { jobs: [], hasMore: false });
    assert.deepEqual(await call('collab_app_snapshot'), { jobs: [], hasMore: false });
    assert.equal((await call('collab_app_snapshot', { limit: 101 })).code, 'INVALID_INPUT');
    assert.equal((await call('collab_app_events', { jobId: 'j', pairingId: 'x' })).code, 'INVALID_INPUT');
    assert.deepEqual(await call('collab_open_monitor', { cwd: f.cwd }), { jobs: [], hasMore: false });
    assert.equal((await call('collab_open_monitor', { cwd: 'relative' })).code, 'INVALID_INPUT');
  }
  assert.equal(opened, 0);
  await assert.rejects(stat(f.root), { code: 'ENOENT' });
});

test('both Codex modes focus an older authorized job without replacing or widening the first page', async t => {
  const f = await setup(t);
  const other = await realpath(await mkdir(join(f.cwd,'other'),{recursive:true}));
  const olderProject = process.platform === 'win32' ? other.toLowerCase() : other;
  await mkdir(join(f.root, 'jobs'), { recursive: true });
  const ids = Array.from({ length: 501 }, () => 'job-' + randomUUID());
  await Promise.all(ids.map((jobId, i) => {
    const date = new Date(Date.UTC(2026, 0, i + 1)).toISOString();
    const job = { schemaVersion: 1, jobId, channelId: 'ch-' + 'a'.repeat(64), requestId: 'r' + i,
      sourceBackend: 'codex', backend: 'antigravity', transport: 'acp', session: 'cdx-ag-review', cwd: i===0 ? olderProject : f.cwd,
      state: 'completed', version: 1, owner: {}, payloadHash: 'a'.repeat(64), createdAt: date, updatedAt: date };
    return writeFile(join(f.root, 'jobs', jobId + '.jsonl'), JSON.stringify({ schemaVersion: 1, job, events: [] }) + '\n');
  }));
  for (const standalone of [false, true]) {
    const { call } = f.connect({ standalone });
    const first = await call('collab_app_snapshot', { limit: 100 });
    assert.equal(first.hasMore, true);
    assert.deepEqual(first.jobs.map(j => j.jobId), ids.slice(-100).reverse());
    assert.deepEqual(await call('collab_app_snapshot', { projectsOnly: true }), { projects: [f.cwd, olderProject] });
    const scoped = await call('collab_app_snapshot',{cwd:olderProject,limit:100});
    assert.deepEqual(scoped.jobs.map(j=>j.jobId),[ids[0]]);
    assert.equal(scoped.hasMore,false);
    for (const name of ['collab_open_monitor', 'collab_app_snapshot']) {
      const focused = await call(name, { jobId: ids[0] });
      assert.equal(focused.hasMore, false);
      assert.deepEqual(focused.jobs.map(j => [j.jobId, j.session]), [[ids[0], 'review']]);
    }
    assert.equal((await call('collab_open_monitor')).jobs.length, 50);
  }
});

test('monitor rechecks current scope before pagination and each event read, never repairing journal tails', async t => {
  const f = await setup(t);
  const writer = f.connect({ agy: async () => ({ ok: true, text: 'public answer' }) });
  async function submit(name, requestId) {
    const { jobId } = await writer.call(name, { ...f.request, requestId });
    assert.equal((await writer.call('collab_wait', { jobId, timeoutMs: 5000 })).job.state, 'completed');
    return jobId;
  }
  const agy = await submit('delegate_to_antigravity', 'a1');
  const first = await submit('delegate_to_dsh', 'd1');
  const second = await submit('delegate_to_dsh', 'd2');
  await writer.close();
  const file = join(f.root, 'jobs', first + '.jsonl');
  await appendFile(file, '{"incomplete":');
  const original = await readFile(file);
  let checks = 0, denial;
  const { call, rpc } = f.connect({ nativeFactory: () => ({
    async authorize(id) {
      checks++;
      assert.deepEqual([id.namespace, id.session], ['codex', 'cdx-review']);
      if (denial) throw Object.assign(Error('private policy'), { code: denial });
      return id;
    },
    async dispose() {},
  }) });
  const open = await call('collab_open_monitor');
  assert.deepEqual(open.jobs.map(job => job.jobId), [second, first, agy]);
  assert.ok(open.jobs.every(job => job.session === 'review' && job.sourceBackend === 'codex'));
  assert.equal(open.jobs[1].state, 'unknown');
  assert.equal(checks, 1);
  assert.equal((await call('collab_app_snapshot', { limit: 1 })).hasMore, true);
  assert.equal(checks, 2);
  const page = await call('collab_app_events', { jobId: first, afterSeq: 1, limit: 1 });
  assert.equal(page.events[0].seq, 2);
  assert.equal(page.gap, true);
  assert.equal(checks, 3);
  denial = 'DSH_ACP_POLICY_DENIED';
  const filtered = await call('collab_app_snapshot', { limit: 1 });
  assert.deepEqual(filtered.jobs.map(job => job.jobId), [agy]);
  assert.equal(filtered.hasMore, false);
  assert.equal((await call('collab_app_events', { jobId: first })).code, 'JOB_NOT_FOUND');
  for (const [cause, code] of [['DSH_ACP_POLICY_DENIED', 'JOB_NOT_FOUND'], ['CONFIGURATION_MISMATCH', 'JOB_NOT_FOUND'],
    ['DSH_ACP_POLICY_CHANGED', 'JOB_NOT_FOUND'], ['EIO', 'MONITOR_UNAVAILABLE'], ['DSH_ACP_CONFIG_REQUIRED', 'MONITOR_UNAVAILABLE']]) {
    denial = cause;
    for (const name of ['collab_open_monitor', 'collab_app_snapshot', 'collab_app_events']) {
      const { result } = await rpc('tools/call', { name, arguments: { jobId: first } });
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent.code, code);
      assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
      assert.doesNotMatch(JSON.stringify(result), /private policy|job-|cdx-review/);
    }
  }
  denial = 'DSH_ACP_CONFIG_REQUIRED';
  const partial = await call('collab_app_snapshot');
  assert.equal(partial.partial, true);
  assert.deepEqual(partial.jobs.map(job => job.jobId), [agy]);
  assert.deepEqual(await call('collab_app_snapshot', { projectsOnly: true }), { projects: [open.jobs[2].cwd], partial: true });
  assert.doesNotMatch(JSON.stringify(partial), /private policy/);
  assert.deepEqual(await readFile(file), original);

  let nativeLoads = 0;
  const peer = f.connect({ standalone: true, nativeFactory: () => { nativeLoads++; throw Error('unexpected DSH'); } });
  assert.deepEqual((await peer.call('collab_open_monitor')).jobs.map(job => job.jobId), [agy]);
  assert.equal((await peer.call('collab_app_events', { jobId: second })).code, 'JOB_NOT_FOUND');
  assert.ok((await peer.call('collab_app_events', { jobId: agy })).events.some(e => e.payload.text === 'public answer'));
  await rename(f.cwd, join(f.dir, 'moved'));
  assert.deepEqual((await peer.call('collab_app_snapshot')).jobs, []);
  assert.deepEqual(await peer.call('collab_app_snapshot', { projectsOnly: true }), { projects: [] });
  assert.equal((await peer.call('collab_app_events', { jobId: agy })).code, 'JOB_NOT_FOUND');
  assert.equal(nativeLoads, 0);
});

test('an unavailable native policy does not trigger discovery for every channel or block peer results', async t => {
  const f = await setup(t);
  const writer = f.connect({ agy: async () => ({ ok: true, text: 'answer' }) });
  for (const session of ['one', 'two', 'peer']) {
    const name = session === 'peer' ? 'delegate_to_antigravity' : 'delegate_to_dsh';
    const { jobId } = await writer.call(name, { ...f.request, session });
    await writer.call('collab_wait', { jobId, timeoutMs: 5000 });
  }
  await writer.close();
  let loads = 0;
  const { call } = f.connect({ nativeFactory() {
    loads++;
    if (loads === 1) throw Object.assign(Error('unavailable'), { code: 'DSH_ACP_CONFIG_REQUIRED' });
    return f.adapter;
  } });
  const partial = await call('collab_app_snapshot');
  assert.equal(partial.partial, true);
  assert.deepEqual(partial.jobs.map(job => job.session), ['peer']);
  assert.equal(loads, 1);
  assert.equal((await call('collab_app_snapshot')).jobs.length, 3);
  assert.equal(loads, 2);
});

test('Codex control, execution, idempotent receipts and scoped history survive MCP reconnect', async t => {
  const f = await setup(t), a = f.connect();
  const config = await a.call('dsh_session', { cwd: f.cwd, session: 'review', action: 'configure', model: 'opaque', reasoningEffort: 'high', permissionMode: 'read-only' });
  assert.equal(config.session, 'review');
  const first = await a.call('delegate_to_dsh', f.request);
  assert.equal(first.sourceBackend, 'codex'); assert.equal(first.session, 'review');
  const { jobId } = first;
  const done = await a.call('collab_wait', { jobId, timeoutMs: 5000 });
  assert.equal(done.job.state, 'completed'); assert.equal(done.job.session, 'review');
  assert.equal(f.calls.length, 2); assert.ok(f.calls.every(c => c.session === 'cdx-review' && c.namespace === 'codex'));
  assert.equal((await createCollaborationReader({ root: f.root }).status(jobId)).session, 'cdx-review');
  await a.close(); const b = f.connect();
  assert.equal((await b.call('delegate_to_dsh', f.request)).jobId, jobId);
  assert.equal((await b.call('delegate_to_dsh', { ...f.request, prompt: 'different' })).code, 'REQUEST_CONFLICT');
  assert.equal((await b.call('collab_result', { jobId })).result.answer, 'one answer');
  assert.ok((await b.call('collab_events', { jobId })).events.length > 1);
  assert.deepEqual((await b.call('dsh_session', { action: 'history', cwd: f.cwd })).jobs.map(j => j.jobId), [jobId]);
  assert.deepEqual((await b.call('dsh_session', { action: 'history', cwd: f.dir })).jobs, []);
  assert.equal(f.calls.length, 2);
  f.adapter.authorize = async () => { throw Object.assign(Error('secret'), { code: 'DSH_ACP_POLICY_DENIED' }); };
  assert.equal((await b.call('collab_result', { jobId })).code, 'DSH_ACP_POLICY_DENIED');
});

test('forged prefix or foreign origin alone cannot read or cancel a job', async t => {
  const f = await setup(t), { call } = f.connect({ enqueue: t.mock.fn() });
  for (const [sourceBackend, session, transport = 'acp'] of [['antigravity', 'cdx-test'], ['codex', 'agy-test'], [undefined, 'cdx-legacy'], ['codex', 'cdx-desktop', 'desktop-bridge']]) {
    const foreign = createCollaborationService({ root: f.root, execute: async () => ({ text: 'other' }), trustedContext: { sourceBackend, transport } });
    const { jobId } = await foreign.send({ backend: 'dsh', ...f.request, session, permissions: 'deny-all' });
    const { job } = await foreign.wait(jobId, 3000);
    assert.equal((await call('collab_notify', { jobIds: [jobId] }, { threadId: randomUUID() })).code, 'JOB_NOT_FOUND');
    for (const name of ['collab_status','collab_events','collab_wait','collab_result','collab_cancel','collab_open_monitor','collab_app_snapshot','collab_app_events']) assert.equal((await call(name, { jobId, ...(name === 'collab_cancel' ? { expectedVersion: job.version } : {}) })).code, 'JOB_NOT_FOUND');
    if (!sourceBackend) assert.equal((await call('delegate_to_dsh', { ...f.request, session: 'legacy' })).code, 'REQUEST_CONFLICT');
    await foreign.close();
  }
  assert.deepEqual((await call('dsh_session', { action: 'history', cwd: f.cwd })).jobs, []);
  assert.deepEqual(await call('collab_app_snapshot'), { jobs: [], hasMore: false });
  assert.deepEqual(await call('collab_app_snapshot', { projectsOnly: true }), { projects: [] });
});

test('busy session cannot reconfigure; observation timeout and versioned cancellation are distinct', async t => {
  const started = Promise.withResolvers();
  const f = await setup(t, { execute: async (_, { signal }) => {
    started.resolve();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return { status: 'cancelled', cancellationConfirmed: true };
  } });
  const { call } = f.connect();
  const { jobId } = await call('delegate_to_dsh', f.request);
  await started.promise;
  const { timedOut, job } = await call('collab_wait', { jobId, timeoutMs: 0 });
  assert.ok(timedOut);
  assert.equal((await call('dsh_session', { cwd: f.cwd, session: 'review', action: 'configure', model: 'm' })).code, 'CHANNEL_BUSY');
  assert.equal((await call('collab_cancel', { jobId, expectedVersion: job.version + 1 })).code, 'VERSION_CONFLICT');
  await call('collab_cancel', { jobId, expectedVersion: job.version });
  assert.equal((await call('collab_wait', { jobId, timeoutMs: 5000 })).job.state, 'cancelled');
});

test('Codex monitor follows new admissions in this thread only, including across reconnects and cwd filters', async t=>{
  const f=await setup(t);
  const second=join(f.dir,'second');
  await mkdir(second);
  const {rpc,call}=f.connect({agy:async()=>({text:'ok'})});
  const send=async(name,cwd,threadId)=>{
    const {result}=await rpc('tools/call',{name,arguments:{...f.request,cwd},_meta:{threadId}});
    const job=result.structuredContent;
    assert.equal(result.isError,false);
    await call('collab_wait',{jobId:job.jobId,timeoutMs:5000});
    return job;
  };
  const first=await send('delegate_to_dsh',f.cwd,'alpha');
  const secondJob=await send('delegate_to_antigravity',second,'alpha');
  await send('delegate_to_dsh',f.dir,'beta');
  assert.equal((await send('delegate_to_dsh',f.cwd,'alpha')).jobId,first.jobId);
  const other=f.connect();
  const hint=async _meta=>(await other.rpc('tools/call',{name:'collab_app_snapshot',arguments:{cwd:f.cwd},_meta})).result.structuredContent.dispatchProject;
  assert.equal(await hint({threadId:'alpha'}),secondJob.cwd);
  assert.equal(await hint({'x-codex-turn-metadata':'{"thread_id":"alpha"}'}),secondJob.cwd);
  assert.equal(await hint({threadId:'new','x-codex-turn-metadata':{thread_id:'alpha'}}),undefined);
  assert.equal(await hint({}),undefined);
  assert.equal((await hint({threadId:'beta'})).toLowerCase(),f.dir.toLowerCase());
  f.adapter.authorize=async()=>{throw Object.assign(new Error(),{code:'DSH_ACP_POLICY_DENIED'})};
  assert.equal(await hint({threadId:'beta'}),undefined);
});

test('Codex samples the issuing step for each delegation and keeps metadata out of execution and replay identity', async t => {
  const f = await setup(t);
  const agy = async input => { f.calls.push(input); return { text: 'done' }; };
  const { rpc, call } = f.connect({ agy });
  const send = async (name, args, turn) => {
    const { result } = await rpc('tools/call', {
      name, arguments: { ...f.request, ...args },
      _meta: { callId: 'private-call', model: 'wrong-key', 'x-codex-turn-metadata': { thread_id: 'private-thread', ...turn } },
    });
    assert.equal(result.isError, false);
    return result.structuredContent;
  };
  const [dsh, peer] = await Promise.all([
    send('delegate_to_dsh', { sender_model: 'conflict', sender_reasoning_effort: 'low', model: 'target' }, { model: 'codex-a', reasoning_effort: 'high' }),
    send('delegate_to_antigravity', { sender_reasoning_effort: 'medium' }, { model: 'codex-b' }),
  ]);
  assert.deepEqual(dsh.turnModels, { sender: { model: 'codex-a', reasoningEffort: 'high' }, requested: { model: 'target' } });
  assert.deepEqual(peer.turnModels, { sender: { model: 'codex-b' }, declared: { reasoningEffort: 'medium' } });
  for (const { jobId, turnModels } of [dsh, peer]) {
    const { job } = await call('collab_wait', { jobId, timeoutMs: 5000 });
    assert.equal(job.state, 'completed');
    assert.deepEqual(job.turnModels, turnModels);
    assert.doesNotMatch(await readFile(join(f.root, 'jobs', jobId + '.jsonl'), 'utf8'), /private-call|private-thread|wrong-key|conflict/);
  }
  const replay = await send('delegate_to_dsh', { model: 'target' }, { model: 'later' });
  assert.equal(replay.jobId, dsh.jobId);
  assert.deepEqual(replay.turnModels, dsh.turnModels);
  const next = await send('delegate_to_dsh', { requestId: 'r2' }, { model: '/path', reasoning_effort: { level: 'xhigh' } });
  assert.equal(next.turnModels, undefined);
  await call('collab_wait', { jobId: next.jobId, timeoutMs: 5000 });
  assert.equal(f.calls.length, 3);
  assert.doesNotMatch(JSON.stringify(f.calls), /private-|sender|codex-a|codex-b|conflict|wrong-key|"medium"|"high"/);
});

test('AG jobs survive reconnect; model and thought level bind to request, never to the DSH channel', async t => {
  const f = await setup(t), calls = [];
  const agy = async (a, ctx) => {
    calls.push(a);
    if (a.action !== 'send') return { ...a };
    await ctx.onEvents([{ type:'text_delta',stream:'output',tag:'agent_message_chunk',text:'public' }]);
    return sendResult({ ok:true, text:'confirmed', reportedSelection: { model:'native', reasoningEffort:'medium', provider:'PRIVATE' } });
  };
  const a = f.connect({ agy }), req = { ...f.request, model:'gemini-4-neon', reasoning_effort:'medium', sender_model:'caller', sender_reasoning_effort:'low' };
  const receipt = await a.call('delegate_to_antigravity', req);
  assert.deepEqual(receipt.turnModels, { declared: { model:'caller', reasoningEffort:'low' }, requested: { model:req.model, reasoningEffort:'medium' } });
  assert.equal(receipt.sourceBackend,'codex'); assert.equal(receipt.session,'review'); assert.equal(receipt.backend,'antigravity');
  const { jobId } = receipt;
  const { job } = await a.call('collab_wait', {jobId,timeoutMs:5000});
  assert.equal(job.state,'completed'); assert.equal(job.session,'review');
  assert.deepEqual(job.turnModels.reported, { model:'native', reasoningEffort:'medium' });
  assert.deepEqual(calls[0].executionConfig, { model:req.model, reasoningEffort:'medium' });
  assert.equal(calls[0].sender_model, undefined);
  assert.equal(calls[0].session,'cdx-ag-review'); assert.equal(calls[0].permissions,'approve-reads');
  const dsh = await a.call('delegate_to_dsh', { ...f.request, sender_model:'caller' });
  assert.deepEqual(dsh.turnModels, { declared: { model:'caller' } });
  await a.call('collab_wait', {jobId:dsh.jobId,timeoutMs:5000});
  assert.deepEqual((await a.call('dsh_session',{action:'history',cwd:f.cwd})).jobs.map(j=>j.jobId),[dsh.jobId]);
  await a.close(); const b=f.connect({agy,nativeFactory:()=>assert.fail('AG must not require a DSH policy')});
  assert.equal((await b.call('delegate_to_antigravity',req)).jobId,jobId);
  assert.equal((await b.call('delegate_to_antigravity',{...req,reasoning_effort:'high'})).code,'REQUEST_CONFLICT');
  assert.equal((await b.call('collab_result',{jobId})).result.answer,'confirmed');
  assert.ok((await b.call('collab_events',{jobId})).events.some(e=>e.kind==='message.delta'));
  assert.deepEqual((await b.call('antigravity_session',{action:'history',cwd:f.cwd})).jobs.map(j=>j.jobId),[jobId]);
  assert.equal(calls.length,1);
  const configured=await b.call('antigravity_session',{action:'configure',cwd:f.cwd,session:'review',reasoning_effort:'high'});
  assert.equal(configured.session,'review'); assert.equal(calls[1].session,calls[0].session);
});

test('Codex MCP preserves the same uncertain worker evidence in result, status and monitor pages', async t=>{
  const f=await setup(t);
  const {call}=f.connect({agy:async request=>{
    const frame=workerFailure(request.session.endsWith('cleanup')
      ? {code:'CLEANUP_FAILED',details:{cleanupErrors:[{message:'PRIVATE'}]}}
      : {code:'SESSION_OUTCOME_UNKNOWN',details:{causeCode:'SESSION_JOURNAL_WRITE_FAILED',phase:'verify',raw:'PRIVATE'}});
    throw Object.assign(Error('PRIVATE'),{code:frame.error,details:frame.details});
  }});
  for(const [session,code,cause] of [['cleanup','CLEANUP_FAILED'],['journal','SESSION_OUTCOME_UNKNOWN','SESSION_JOURNAL_WRITE_FAILED']]){
    const {jobId}=await call('delegate_to_antigravity',{...f.request,session,requestId:session});
    assert.ok(jobId);
    await call('collab_wait',{jobId,timeoutMs:5000});
    const receipt=await call('collab_result',{jobId});
    assert.equal(receipt.state,'unknown');
    assert.equal(receipt.result.answer,'');
    assert.equal(receipt.result.error.code,code);
    assert.equal(receipt.result.error.details?.causeCode,cause);
    assert.match(receipt.result.error.message,session==='cleanup'?/process/:/free space/);
    for(const entry of [await call('collab_status',{jobId}),await call('collab_app_events',{jobId}),
      (await call('collab_app_snapshot',{jobId})).jobs[0]]){
      assert.equal(entry.observationDetails.failureCode,code);
      assert.equal(entry.observationDetails.failureCauseCode,cause);
      assert.equal(entry.observationDetails.failurePhase,undefined);
      assert.doesNotMatch(JSON.stringify([entry,receipt]),/PRIVATE|CONFIGURATION_/);
    }
  }
});

test('AG route refuses impersonation, invalid control arguments, escalation and foreign tasks', async t=>{
  const f=await setup(t),{call}=f.connect({agy:()=>assert.fail('must not launch')});
  for (const permissions of ['approve-all','approve-writes'])
    assert.equal((await call('delegate_to_antigravity',{...f.request,permissions})).code,'PROJECT_ACCESS_UNSUPPORTED');
  for(const bad of [{permissions:'unexpected'},{permissionMode:'workspace-write'},{cwd:'.'},{cwd:join(f.cwd,'missing')},{session:'../x'},{backend:'dsh'},{action:'catalog'},{model:'--unsafe'},{reasoning_effort:3},{executionConfig:{}},{sourceBackend:'codex'},{requestId:'bad id'}])
    assert.equal((await call('delegate_to_antigravity',{...f.request,...bad})).code,'INVALID_INPUT');
  for(const bad of [{action:'send'},{action:'configure'},{action:'status',model:'x'},{action:'close',permissions:'approve-all'},{action:'catalog',session:'foo'}])
    assert.equal((await call('antigravity_session',{cwd:f.cwd,...bad})).code,'INVALID_INPUT');
  const other=createCollaborationService({root:f.root,execute:async()=>({text:'other'}),trustedContext:{sourceBackend:'dsh',transport:'acp'}});
  try {
    const {jobId}=await other.send({...f.request,backend:'antigravity',session:'cdx-ag-review'}); await other.wait(jobId,3000);
    assert.equal((await call('collab_result',{jobId})).code,'JOB_NOT_FOUND');
    assert.equal((await call('collab_app_events',{jobId})).code,'JOB_NOT_FOUND');
    assert.deepEqual((await call('collab_app_snapshot')).jobs,[]);
    assert.equal((await call('delegate_to_antigravity',f.request)).code,'REQUEST_CONFLICT');
    assert.deepEqual((await call('antigravity_session',{cwd:f.cwd,action:'history'})).jobs,[]);
  } finally {await other.close()}
});

test('AG idle controls reject active turns and cancellation is versioned', async t=>{
  const f=await setup(t), started=Promise.withResolvers();
  const {call}=f.connect({agy:async(a,{signal})=>{
    assert.equal(a.action,'send'); started.resolve();
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    return {status:'cancelled',cancellationConfirmed:true};
  }});
  const {jobId}=await call('delegate_to_antigravity',f.request); await started.promise;
  for(const args of [{action:'configure',model:'native'},{action:'close'}])assert.equal((await call('antigravity_session',{...args,cwd:f.cwd,session:'review'})).code,'CHANNEL_BUSY');
  const job=await call('collab_status',{jobId}); await call('collab_cancel',{jobId,expectedVersion:job.version});
  assert.equal((await call('collab_wait',{jobId,timeoutMs:5000})).job.state,'cancelled');
});

test('private AG binding never silently ensures a missing session, child env excludes DSH and Codex secrets',async t=>{
  const f=await setup(t), root=join(f.dir,'bindings'),id={backend:'antigravity',cwd:f.cwd,session:'cdx-ag-review',action:'send'};
  const calls=[];const run=async a=>{calls.push(a);return a.action==='status'?{session:{name:a.session,cwd:f.cwd,recordId:'r',nativeSessionId:'n'}}:{ok:true,recordId:'r',nativeSessionId:'n'}};
  await boundOperation(id,root,run); await boundOperation(id,root,run);
  assert.equal(calls[0].autoEnsure,true);assert.equal(calls[2].autoEnsure,false);assert.equal(calls[0].session,calls[2].session);assert.notEqual(calls[0].session,id.session);
  await assert.rejects(boundOperation(id,root,async a=>{assert.equal(a.action,'status');return {session:{}}}),{code:'SESSION_MISMATCH'});
  await assert.rejects(boundOperation(id,root,async a=>{assert.equal(a.action,'status');return {session:{name:a.session,cwd:f.cwd,recordId:'r',nativeSessionId:'replacement'}}}),{code:'SESSION_MISMATCH'});
  for (const action of ['configure','close']) {
    for (const code of ['ACPX_COMMAND_FAILED','DEPENDENCY_MISSING']) {
      await assert.rejects(boundOperation({...id,action},root,async a=>{
        assert.equal(a.action,'status');
        throw Object.assign(Error('private'),{code});
      }),{code:code==='ACPX_COMMAND_FAILED'?'SESSION_STATUS_UNKNOWN':code});
    }
  }
  assert.deepEqual(workerEnv({PATH:'p',SUB_API_KEY:'private',STRATA_LOCAL_API_KEY:'private',CODEX_HOME:'private',NODE_OPTIONS:'private'}),{PATH:'p',DSH_COLLAB_CODEX_TO_AGY:'1'});
});

test('Windows Worker gets one unambiguous SystemRoot without changing the host or other keys', () => {
  const root = 'E:\\OS', base = { WINDIR:'F:\\Other', PATH:'bin', DSH_COLLAB_CODEX_TO_AGY:'1' };
  const filter = (vars, platform='win32') => workerEnv({ ...base, NODE_OPTIONS:'private', ...vars }, platform);
  assert.deepEqual(workerEnv({Path:'bin', appData:'a', teMp:'t', dsh_agy_path:'p', DSH_COLLAB_DEBUG:'1',
    CODEX_WINDOWS_REGISTERED_CORE:'private', NODE_OPTIONS:'private'}, 'win32'),
    {PATH:'bin', APPDATA:'a', TEMP:'t', DSH_AGY_PATH:'p', DSH_COLLAB_DEBUG:'1', DSH_COLLAB_CODEX_TO_AGY:'1'});
  assert.deepEqual(workerEnv({Path:'bin',PATH:'local'}, 'linux'),{Path:'bin',PATH:'local',DSH_COLLAB_CODEX_TO_AGY:'1'});
  for (const key of ['SYSTEMROOT','SystemRoot','sYsTeMrOoT']) {
    const input = Object.freeze({ [key]:root });
    assert.deepEqual(filter(input), { ...base, SystemRoot:root });
    assert.deepEqual(filter(input,'linux'), { ...base, ...input });
  }
  assert.deepEqual(filter({ SystemRoot:root, SYSTEMROOT:root }), { ...base, SystemRoot:root });
  for (const value of [undefined, null, '', 'relative', 'E:relative', '\\Windows', 'E:\\bad\0path'])
    assert.deepEqual(filter({ SYSTEMROOT:value }), base);
  assert.deepEqual(filter({}),base);
  assert.throws(() => filter({ SYSTEMROOT:root, SystemRoot:'F:\\Other' }), /Conflicting/);
});

test('standalone Codex checks develop before queueing and restores read approvals for review on the same AG session', async t => {
  const f=await setup(t);
  let granted=false;
  const calls=[];
  const {rpc,call}=f.connect({standalone:true,nativeFactory:()=>assert.fail('no DSH'),
    projectAccess:async id=>{
      assert.equal(id.sourceBackend,'codex'); assert.equal(id.backend,'antigravity');
      return {cwd:id.cwd,develop:granted};
    },agy:async input=>{calls.push(input);return {ok:true,text:'ok'};}});
  const {result:{tools}}=await rpc('tools/list');
  assert.ok(!tools.some(t=>t.name.includes('dsh')));
  const fields = name=>tools.find(t=>t.name===name).inputSchema.properties;
  assert.deepEqual(fields('collab_access').backend.enum,['antigravity']);
  assert.deepEqual(fields('delegate_to_antigravity').permissions.enum,['approve-reads','deny-all']);
  assert.equal((await call('collab_access',{cwd:f.cwd,backend:'dsh'})).code,'INVALID_INPUT');
  assert.equal((await call('delegate_to_dsh',f.request)).code,-32602);
  const request={...f.request,access:'develop'};
  assert.equal((await call('delegate_to_antigravity',request)).code,'PROJECT_ACCESS_DENIED');
  assert.equal(calls.length,0);
  granted=true;
  const {jobId}=await call('delegate_to_antigravity',request);
  assert.equal((await call('collab_wait',{jobId,timeoutMs:5000})).job.state,'completed');
  const review=await call('delegate_to_antigravity',{...request,requestId:'review',access:'review'});
  assert.equal((await call('collab_wait',{jobId:review.jobId,timeoutMs:5000})).job.state,'completed');
  assert.deepEqual(calls.map(c=>c.permissions),['approve-writes','approve-reads']);
  assert.equal(calls[0].session,calls[1].session);
  assert.equal(calls[0].prompt,request.prompt);
  assert.ok(calls[1].prompt.includes(readOnlyInstructions));
  assert.ok(calls[1].prompt.endsWith(request.prompt));
});
