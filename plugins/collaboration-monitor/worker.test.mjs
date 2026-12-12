import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { mkdtemp, mkdir, writeFile, readFile, cp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { createMonitorWorker, workerEnvironment } from './worker-client.mjs';
import { LIMITS, decoder } from './worker-protocol.mjs';
import { createHandler, apply } from './index.js';

const owner = { principal: { kind: 'owner' } };
const roots = { root: join(tmpdir(), 'monitor-unused-core'), desktopJobsRoot: join(tmpdir(), 'monitor-unused-desktop') };
const limits = { ...LIMITS, requestMs: 200, stopMs: 10, killMs: 200 };
function fakeProcess() {
  const child = new EventEmitter(), writes = [];
  child.stdin = new Writable({ write(bytes, encoding, callback) { writes.push(bytes.toString()); callback(); } });
  child.stdout = new PassThrough(); child.kills = 0;
  child.kill = () => { child.kills++; queueMicrotask(() => child.emit('close', null, 'SIGKILL')); return true; };
  return { child, writes };
}
async function temp(t) {
  const root = await mkdtemp(join(tmpdir(), 'monitor-worker-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const uuid = n => `${String(n).padStart(8, '0')}-1234-4234-8234-123456789abc`;

test('fresh worker imports updated transitive store schema while same-process cached reader stays stale', async t => {
  const base = await temp(t), plugin = join(base, 'plugins', 'collaboration-monitor');
  await mkdir(plugin, { recursive: true });
  await writeFile(join(base, 'package.json'), '{"type":"module"}');
  for (const name of ['index.js', 'worker.mjs', 'worker-client.mjs', 'worker-api.mjs', 'worker-protocol.mjs']) await cp(new URL(`./${name}`, import.meta.url), join(plugin, name));
  for (const name of ['collab-core', 'collab-monitor-reader']) await cp(new URL(`../../integrations/${name}`, import.meta.url), join(base, 'integrations', name), { recursive: true });
  const storePath = join(base, 'integrations', 'collab-core', 'store.mjs');
  const freshStore = await readFile(storePath, 'utf8');
  // Simulate the old allowlist independently of newer optional job fields.
  const oldStore = freshStore.replace(", 'sourceBackend', 'transport'", '');
  assert.notEqual(oldStore, freshStore);
  await writeFile(storePath, oldStore);
  const { createCollaborationReader } = await import(pathToFileURL(join(base, 'integrations', 'collab-core', 'index.mjs')));
  await writeFile(storePath, freshStore);
  const core = join(base, 'data', 'core'), desktop = join(base, 'data', 'desktop');
  await mkdir(join(core, 'jobs'), { recursive: true }); await mkdir(desktop, { recursive: true });
  const originals = new Map();
  const text = 'public fixture '.repeat(5000);
  for (let n = 1; n <= 8; n++) {
    const jobId = `job-${uuid(n)}`;
    const job = { schemaVersion: 1, jobId, channelId: 'ch-fixture', requestId: `req-${n}`, backend: 'codex', sourceBackend: 'dsh', transport: 'acp', cwd: base, session: `fixture-${n}`, state: 'completed', version: 1, createdAt: '2026-12-11T00:00:00.000Z', updatedAt: '2026-12-11T00:00:00.000Z', owner: { pid: 1, host: 'fixture', token: 'not-exported' }, payloadHash: 'a'.repeat(64) };
    const event = { schemaVersion: 1, jobId, channelId: job.channelId, requestId: job.requestId, seq: 1, occurredAt: job.createdAt, visibility: 'public', kind: 'message.completed', actor: { backend: 'codex', role: 'assistant' }, payload: { text } };
    const path = join(core, 'jobs', `${jobId}.jsonl`), bytes = JSON.stringify({ schemaVersion: 1, job, events: [event], result: { answer: text, limitations: ['private omitted fixture'], warnings: ['private omitted fixture'], truncated: true } }) + '\n';
    await writeFile(path, bytes); originals.set(path, bytes);
  }
  for (let n = 1; n <= 3; n++) {
    const jobId = `djob-${uuid(n)}`;
    const job = { schemaVersion: 1, jobId, grantId: 'grant-fixture', hostInstanceId: 'host-fixture', sessionId: 'session-fixture', clientId: 'antigravity', requestId: `req-d-${n}`, nativeRequestId: `collab-${'b'.repeat(64)}`, payloadHash: 'c'.repeat(64), state: 'completed', version: 1, createdAt: '2026-12-11T00:00:00.000Z', updatedAt: '2026-12-11T00:00:00.000Z', accepted: true, events: [], nextSeq: 0, baseSeq: 0, snapshotVersion: 0, gap: false, attribution: null, cursor: 0 };
    const path = join(desktop, `${jobId}.json`), bytes = JSON.stringify(job); await writeFile(path, bytes); originals.set(path, bytes);
  }
  const stale = await createCollaborationReader({ root: core }).list();
  assert.equal(stale.jobs.length, 0); assert.equal(stale.partial, true); assert.equal(stale.unavailableCount, 8);
  const { createMonitorWorker: freshWorker } = await import(pathToFileURL(join(plugin, 'worker-client.mjs')));
  let child, spawns = 0, didClose = false;
  const worker = freshWorker({ root: core, desktopJobsRoot: desktop }, { spawnWorker(...args) { spawns++; child = spawn(...args); child.once('close', () => { didClose = true; }); return child; } });
  t.after(() => worker.dispose());
  assert.equal(spawns, 0);
  const handler = createHandler(worker);
  assert.equal((await handler('list', {}, null, { principal: { kind: 'external' } })).error.code, 'monitor/forbidden');
  assert.equal((await handler('send', {}, null, owner)).ok, false); assert.equal(spawns, 0);
  const listing = await handler('list', {}, null, owner);
  assert.equal(listing.ok, true); assert.equal(listing.value.jobs.length, 11); assert.equal(listing.value.partial, false);
  assert.equal(listing.value.jobs.filter(j => j.backend === 'codex').length, 8);
  assert.equal(listing.value.jobs.filter(j => j.transport === 'desktop-bridge').length, 3);
  assert.equal(listing.value.jobs.find(j => j.backend === 'codex').sourceBackend, 'dsh');
  const jobId = `job-${uuid(1)}`;
  const page = await handler('events', { jobId }, null, owner);
  assert.equal(page.value.events[0].payload.text.length, 8192); assert.equal(page.value.events[0].payload.previewTruncated, true);
  let full = '', offset = 0;
  for (;;) { const result = await handler('text', { jobId, seq: 1, offset }, null, owner); assert.equal(result.ok, true); full += result.value.text; offset = result.value.nextOffset; if (!result.value.hasMore) break; }
  assert.equal(full, text); assert.equal(spawns, 1);
  const conversation = await handler('conversation', { jobId }, null, owner);
  assert.equal(conversation.ok, true); assert.equal(conversation.value.events.length, 1); assert.equal(conversation.value.events[0].payload.text.length, 8192);
  assert.equal(conversation.value.scanned, 1); assert.equal(conversation.value.scanLimited, false);
  let answer = ''; offset = 0;
  for (;;) { const result = await handler('result', { jobId, offset }, null, owner); assert.equal(result.ok, true); assert.equal(result.value.available, true); assert.equal(result.value.sourceTruncated, true); assert.doesNotMatch(JSON.stringify(result), /private omitted/); answer += result.value.text; offset = result.value.nextOffset; if (!result.value.hasMore) break; }
  assert.equal(answer, text);
  const unsupported = await handler('result', { jobId: `djob-${uuid(1)}` }, null, owner);
  assert.equal(unsupported.ok, true); assert.equal(unsupported.value.available, false); assert.equal(unsupported.value.reason, 'unsupported'); assert.equal(unsupported.value.state, 'completed');
  for (const [path, bytes] of originals) assert.equal(await readFile(path, 'utf8'), bytes);
  await worker.dispose(); assert.equal(didClose, true);
  assert.equal((await worker.request('list', {})).error.code, 'monitor/worker-closed');
});

test('fixed executable, argv and minimal environment exclude credentials and injection hooks', async () => {
  assert.deepEqual(workerEnvironment({ SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', NODE_OPTIONS: '--import=evil', PATH: 'evil', OPENAI_API_KEY: 'secret', DSH_PROFILE: 'private' }), { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', ELECTRON_RUN_AS_NODE: '1' });
  const { child, writes } = fakeProcess(); let called = 0;
  const worker = createMonitorWorker(roots, { limits, spawnWorker(exe, argv, options) {
    called++; assert.equal(exe, process.execPath); assert.equal(argv.length, 1); assert.ok(argv[0].endsWith('worker.mjs'));
    assert.equal(options.shell, false); assert.equal(options.detached, false); assert.deepEqual(options.stdio, ['pipe', 'pipe', 'ignore']);
    assert.deepEqual(Object.keys(options.env).sort(), Object.keys(workerEnvironment()).sort()); return child;
  } });
  for (const [endpoint, input] of [['exec', {}], ['list', { root: '/evil' }], ['events', { jobId: '../escape' }], ['text', { path: '/evil' }], ['conversation', { jobId: `job-${uuid(1)}`, limit: 51 }], ['result', { jobId: `job-${uuid(1)}`, limit: 32769 }], ['result', { jobId: `job-${uuid(1)}`, root: '/evil' }]]) assert.equal((await worker.request(endpoint, input)).ok, false);
  assert.equal(called, 0);
  const request = worker.request('list', {});
  const init = JSON.parse(writes[0]); assert.deepEqual(init, { v: 1, type: 'init', roots });
  child.stdout.write('{"v":1,"type":"ready"}\n'); child.stdout.write('{"v":1,"id":1,"result":{"ok":true,"value":{"jobs":[],"hasMore":false}}}\n');
  assert.equal((await request).ok, true); await worker.dispose(); assert.equal(child.kills, 1);
});

test('timeout settles every pending read, enforces cap, kills and waits for confirmed close', async () => {
  const { child } = fakeProcess(); const worker = createMonitorWorker(roots, { limits: { ...limits, pending: 2, requestMs: 20 }, spawnWorker: () => child });
  const a = worker.request('list', {}), b = worker.request('list', {});
  assert.equal((await worker.request('list', {})).error.code, 'monitor/worker-limit');
  assert.equal((await a).error.code, 'monitor/worker-timeout'); assert.equal((await b).error.code, 'monitor/worker-timeout');
  await worker.dispose(); assert.equal(child.kills, 1);
});

test('disconnect and malformed/oversized stdout fail closed without exposing raw output', async () => {
  for (const mode of ['disconnect', 'json', 'unknown-id', 'size']) {
    const { child } = fakeProcess(); const worker = createMonitorWorker(roots, { limits: { ...limits, responseBytes: 128 }, spawnWorker: () => child });
    const result = worker.request('list', {});
    if (mode === 'disconnect') child.stdout.end();
    else if (mode === 'json') child.stdout.write('secret invalid JSON\n');
    else if (mode === 'unknown-id') child.stdout.write('{"v":1,"id":99,"result":{"ok":true,"value":{}}}\n');
    else child.stdout.write('x'.repeat(129));
    const response = await result; assert.equal(response.ok, false); assert.doesNotMatch(JSON.stringify(response), /secret/);
    await worker.dispose(); assert.equal(child.kills, 1);
  }
});

test('dispose rejects in-flight reads and does not resolve before close acknowledgment', async () => {
  const { child } = fakeProcess(); child.kill = () => true;
  const worker = createMonitorWorker(roots, { limits, spawnWorker: () => child });
  const request = worker.request('list', {});
  let done = false; const disposal = worker.dispose().then(() => { done = true; });
  assert.equal((await request).error.code, 'monitor/worker-closed');
  await new Promise(resolve => setImmediate(resolve)); assert.equal(done, false);
  child.emit('close', 0, null); await disposal; assert.equal(done, true);
});

test('unconfirmed termination rejects dispose rather than claiming cleanup success', async () => {
  const { child } = fakeProcess(); child.kill = () => false;
  const worker = createMonitorWorker(roots, { limits: { ...limits, killMs: 20 }, spawnWorker: () => child });
  const request = worker.request('list', {});
  const disposal = worker.dispose();
  assert.equal((await request).error.code, 'monitor/worker-closed');
  await assert.rejects(disposal, { code: 'WORKER_DISCONNECTED' });
  child.emit('close', 0, null);
});

test('spawn errors settle reads without leaking raw paths or credentials', async () => {
  const worker = createMonitorWorker(roots, { spawnWorker() { throw new Error('secret executable path'); } });
  const result = await worker.request('list', {});
  assert.equal(result.error.code, 'monitor/worker-disconnected'); assert.doesNotMatch(JSON.stringify(result), /secret/);
  await worker.dispose();
});

test('oversized UTF-8 init roots are rejected before spawning any process', () => {
  let spawns = 0;
  const root = join(tmpdir(), '界'.repeat(6000));
  assert.ok(root.length < 8192);
  assert.throws(() => createMonitorWorker({ root, desktopJobsRoot: root }, { spawnWorker() { spawns++; throw new Error('must not spawn'); } }), { code: 'WORKER_LIMIT' });
  assert.equal(spawns, 0);
});

test('post-spawn setup errors cannot synthesize a close acknowledgment', async () => {
  for (const stage of ['listener', 'init-write']) {
    const { child } = fakeProcess();
    child.kill = () => true;
    if (stage === 'listener') child.stdout.on = () => { throw new Error('fixture listener setup failed'); };
    else child.stdin.write = () => { throw new Error('fixture init write failed'); };
    const worker = createMonitorWorker(roots, { limits, spawnWorker: () => child });
    assert.equal((await worker.request('list', {})).error.code, 'monitor/worker-disconnected');
    let disposed = false;
    const disposal = worker.dispose().then(() => { disposed = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(disposed, false, stage);
    child.emit('close', 0, null);
    await disposal; assert.equal(disposed, true);
  }
});

test('Host effect disposal closes the actual worker before resolving', async t => {
  const root = await temp(t), disposers = [], routes = [];
  apply({ effect(fn) { disposers.push(fn()); }, connection: { fetch: { register(route) { routes.push(route); return () => {}; } } } }, { root: join(root, 'core'), desktopJobsRoot: join(root, 'desktop') });
  const response = await routes[0].fetch(new Request('http://localhost/api/collaboration-monitor/list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'fixture', method: 'collaboration-monitor/list', payload: {} }) }));
  assert.equal((await response.json()).result.ok, true);
  await Promise.all(disposers.reverse().map(dispose => dispose()));
});

test('worker exits on parent pipe EOF and refuses mutation/reinitialization protocol', async () => {
  for (const bad of [{ v: 1, id: 1, endpoint: 'execute', input: {} }, { v: 1, type: 'init', roots }, { v: 1, id: 1, endpoint: 'list', input: { root: '/evil' } }, null]) {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./worker.mjs', import.meta.url))], { env: workerEnvironment(), stdio: ['pipe', 'pipe', 'ignore'] });
    const closed = once(child, 'close');
    child.stdin.on('error', () => {});
    child.stdin.write(JSON.stringify({ v: 1, type: 'init', roots }) + '\n');
    if (bad) child.stdin.write(JSON.stringify(bad) + '\n'); else child.stdin.end();
    const deadline = setTimeout(() => child.kill('SIGKILL'), 5000);
    const [code, signal] = await closed; clearTimeout(deadline);
    assert.equal(signal, null); assert.equal(code, 0);
  }
});

test('frame decoder bounds unterminated and split frames', () => {
  const values = [], parse = decoder(20, value => values.push(value));
  parse(Buffer.from('{"a":')); parse(Buffer.from('1}\n{"a":2}\n')); assert.deepEqual(values, [{ a: 1 }, { a: 2 }]);
  assert.throws(() => parse(Buffer.from('x'.repeat(21))), { code: 'WORKER_LIMIT' });
});
