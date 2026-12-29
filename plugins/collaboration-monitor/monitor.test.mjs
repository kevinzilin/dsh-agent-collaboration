import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, mkdir, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { emptyView, readHistory, mergeEventPage } from '../../integrations/collab-monitor-ui/history.mjs';
import { apply, createHandler, createFetchRoute, CHANNEL } from './index.js';
import { createCollaborationReader } from '../../integrations/collab-core/index.mjs';

const id = 'job-11111111-1111-4111-8111-111111111111';
const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal };
const signal = new AbortController().signal;
const event = (seq, text, extra = {}) => ({ schemaVersion: 1, channelId: 'ch-fixture', jobId: id, requestId: 'test', seq, occurredAt: '2026-01-01T00:00:00.000Z', visibility: 'public', kind: 'message.completed', actor: { backend: 'client', role: 'user' }, payload: { text }, ...extra });
const job = { schemaVersion: 1, jobId: id, channelId: 'ch-fixture', requestId: 'test', backend: 'codex', cwd: resolve('.'), session: 'fixture', state: 'running', version: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01' };

test('shared history reads public owner pages through independent DSH cursors', async () => {
  const source = [event(1, 'request'),
    ...Array.from({ length: 600 }, (_, i) => event(i + 2, 'hidden tool payload', { kind: 'tool.updated' })),
    event(602, 'partial reply', { kind: 'message.delta', actor: { role: 'assistant' } })];
  const calls = [];
  const handler = createHandler({ events: async ({ afterSeq, limit }) => {
    calls.push({ afterSeq, limit });
    const events = source.slice(afterSeq, afterSeq + limit);
    const nextSeq = events.at(-1)?.seq ?? afterSeq;
    return { events, nextSeq, hasMore: nextSeq < source.length, gap: false };
  } });
  const read = endpoint => async (args, signal) => {
    const result = await handler(endpoint, args, signal, owner);
    assert.equal(result.ok, true);
    return result.value;
  };
  const conversation = await readHistory(read('conversation'), id, emptyView(), 'conversation', signal);
  const view = mergeEventPage(emptyView(), conversation, 'conversation');
  assert.deepEqual(view.events.map(item => item.payload.text), ['request', 'partial reply']);
  assert.equal(view.cursor, 602);
  assert.deepEqual(calls.map(call => call.afterSeq), [0, 200, 400, 600]);
  const activity = await readHistory(read('events'), id, emptyView(), 'activity', signal);
  assert.equal(activity.nextSeq, 50);
  assert.doesNotMatch(JSON.stringify(activity), /hidden tool payload/);
  await readHistory(read('conversation'), id, view, 'conversation', signal);
  assert.deepEqual(calls.slice(-2), [{ afterSeq: 0, limit: 50 }, { afterSeq: 602, limit: 200 }]);
});

test('owner, endpoint and argument boundaries fail closed without reads', async () => {
  let reads = 0;
  const handler = createHandler({ list: async () => { reads++; return { jobs: [], hasMore: false }; } });
  assert.equal((await handler('list', {}, signal, { principal: { kind: 'guest' } })).error.code, 'monitor/forbidden');
  for (const [endpoint, args] of [['send', {}], ['list', { root: '/secret' }], ['list', { limit: 101 }], ['events', { jobId: '../other' }], ['text', { jobId: id, seq: 1, path: '/secret' }]]) assert.equal((await handler(endpoint, args, signal, owner)).ok, false);
  assert.equal(reads, 0);
  assert.equal((await handler('list', {}, signal, owner)).ok, true);
  assert.equal(reads, 1);
});

test('exact Fetch routes validate real Request/Response envelopes and body bounds', async () => {
  let calls = 0;
  const route = createFetchRoute('list', { list: async () => { calls++; return { jobs: [], hasMore: false }; } });
  assert.equal(route.path, '/api/collaboration-monitor/list');
  assert.equal(route.requestBody, 'buffered');
  const request = (body, type = 'application/json') => new Request('http://localhost' + route.path, { method: 'POST', headers: { 'content-type': type }, body });
  const body = { type: 'client-request', rpcId: 'test-rpc', method: 'collaboration-monitor/list', payload: {} };
  const response = await route.fetch(request(JSON.stringify(body)));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { type: 'server-response', rpcId: 'test-rpc', result: { ok: true, value: { jobs: [], hasMore: false } } });
  assert.equal((await route.fetch(request(JSON.stringify({ ...body, method: 'collaboration-monitor/send' })))).status, 400);
  assert.equal((await route.fetch(request(JSON.stringify({ ...body, peer: { kind: 'owner' } })))).status, 400);
  assert.equal((await route.fetch(request('x'.repeat(4097)))).status, 413);
  assert.equal((await route.fetch(request('{}', 'text/plain'))).status, 415);
  assert.equal((await (await route.fetch(request(JSON.stringify({ ...body, payload: { root: '/arbitrary' } })))).json()).result.ok, false);
  assert.equal(calls, 1);
});

test('public projection excludes arbitrary fields and returns bounded retained-text pages', async () => {
  const long = '<script>alert(1)</script>' + 'x'.repeat(40000);
  const handler = createHandler({ list: async () => ({ jobs: [{ ...job, owner: 'private', token: 'private' }], hasMore: false }), events: async () => ({ events: [{ ...event(1, long), private: 'private', payload: { text: long, env: 'secret' } }], nextSeq: 1, hasMore: false, gap: true, private: 'private' }) });
  const listing = await handler('list', {}, signal, owner);
  assert.equal(listing.value.jobs[0].owner, undefined);
  const page = await handler('events', { jobId: id }, signal, owner);
  assert.equal(page.value.events[0].payload.text.length, 8192);
  assert.equal(page.value.events[0].payload.previewTruncated, true);
  assert.equal(page.value.events[0].payload.env, undefined);
  assert.equal(page.value.private, undefined);
  const full = await handler('text', { jobId: id, seq: 1, offset: 8192 }, signal, owner);
  assert.equal(full.value.text, long.slice(8192, 40960));
  const forbidden = createHandler({ events: async () => ({ events: [event(1, 'secret', { visibility: 'private' })] }) });
  assert.equal((await forbidden('events', { jobId: id }, signal, owner)).error.code, 'monitor/store-corrupt');
});

test('reader and Host registration create no directory, mutate no tail, and dispose route', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-monitor-test-'));
  assert.ok(resolve(root).startsWith(resolve(tmpdir()) + '\\') || resolve(root).startsWith(resolve(tmpdir()) + '/'));
  try {
    const missing = join(root, 'missing');
    const reader = createCollaborationReader({ root: missing });
    assert.deepEqual(await reader.list(), { jobs: [], hasMore: false });
    assert.deepEqual(await readdir(root), []);
    await mkdir(join(root, 'jobs'));
    const file = join(root, 'jobs', `${id}.jsonl`);
    const bytes = JSON.stringify({ schemaVersion: 1, job: { ...job, owner: { pid: process.pid, host: 'test-host', token: 'fixture' }, payloadHash: 'a'.repeat(64) }, events: [event(1, 'hello')] }) + '\n{"unfinished":';
    await writeFile(file, bytes);
    const local = createCollaborationReader({ root });
    assert.equal((await local.events({ jobId: id })).gap, true);
    assert.equal((await local.status(id)).state, 'unknown');
    assert.equal((await local.status(id)).storedState, 'running');
    assert.equal(await readFile(file, 'utf8'), bytes);
    const disposers = []; let removed = 0;
    apply({ effect(fn) { disposers.push(fn()); }, connection: { fetch: { register(route) { assert.ok(route.path.startsWith(`${CHANNEL}/collaboration-monitor/`)); assert.equal(typeof route.fetch, 'function'); return () => { removed++; }; } } } }, { root: missing });
    await Promise.all(disposers.reverse().map(dispose => dispose())); assert.equal(removed, 5);
    assert.deepEqual((await readdir(root)).sort(), ['jobs']);
    assert.throws(() => apply({}, { root: 'relative' }), /absolute/);
    assert.throws(() => apply({}, { execute: true }), /Invalid/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Host honors environment root with explicit config precedence and absolute validation', async () => {
  const previous = process.env.DSH_COLLAB_ROOT;
  const disposers = [];
  const root = await mkdtemp(join(tmpdir(), 'dsh-monitor-env-'));
  assert.ok(resolve(root).startsWith(resolve(tmpdir()) + '\\') || resolve(root).startsWith(resolve(tmpdir()) + '/'));
  try {
    let route;
    const ctx = { effect(fn) { disposers.push(fn()); }, connection: { fetch: { register(value) { if (value.path.endsWith('/list')) route = value; return () => {}; } } } };
    const list = async () => (await (await route.fetch(new Request('http://localhost/api/collaboration-monitor/list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'env', method: 'collaboration-monitor/list', payload: {} }) }))).json()).result;
    process.env.DSH_COLLAB_ROOT = 'relative';
    assert.throws(() => apply(ctx), /absolute/);
    apply(ctx, { root });
    assert.equal((await list()).value.jobs.length, 0);
    process.env.DSH_COLLAB_ROOT = join(root, 'environment-root');
    apply(ctx);
    assert.equal((await list()).value.jobs.length, 0);
    assert.deepEqual(await readdir(root), []);
    process.env.DSH_COLLAB_ROOT = '';
    assert.throws(() => apply(ctx), /absolute/);
  } finally {
    await Promise.all(disposers.reverse().map(dispose => dispose()));
    if (previous === undefined) delete process.env.DSH_COLLAB_ROOT; else process.env.DSH_COLLAB_ROOT = previous;
    await rm(root, { recursive: true, force: true });
  }
});
