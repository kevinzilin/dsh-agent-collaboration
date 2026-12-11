import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, mkdir, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { apply, createHandler, createFetchRoute, CHANNEL } from './index.js';
import { createCollaborationReader } from '../../integrations/collab-core/index.mjs';

const id = 'job-11111111-1111-4111-8111-111111111111';
const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal };
const signal = new AbortController().signal;
const event = (seq, text, extra = {}) => ({ schemaVersion: 1, channelId: 'ch-fixture', jobId: id, requestId: 'test', seq, occurredAt: '2026-01-01T00:00:00.000Z', visibility: 'public', kind: 'message.completed', actor: { backend: 'client', role: 'user' }, payload: { text }, ...extra });
const job = { schemaVersion: 1, jobId: id, channelId: 'ch-fixture', requestId: 'test', backend: 'codex', cwd: resolve('.'), session: 'fixture', state: 'running', version: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01' };
async function client() {
  let registration;
  vm.runInNewContext(await readFile(new URL('./client.js', import.meta.url), 'utf8'), { window: { __ModuleLoader__: { load: r => { registration = r; } } }, AbortController, setTimeout, clearTimeout });
  const plugin = registration.factory(name => { assert.equal(name, 'react'); return { createElement() {}, Component: class {} }; });
  return { registration, plugin, ...plugin.testing };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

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
    apply(ctx, { root, desktopJobsRoot: join(root, 'desktop-jobs') });
    assert.equal((await list()).value.jobs.length, 0);
    process.env.DSH_COLLAB_ROOT = join(root, 'environment-root');
    apply(ctx, { desktopJobsRoot: join(root, 'desktop-jobs') });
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

test('lazy factory registers localized tab and owned cleanups without runtime client imports', async () => {
  const { registration, plugin, dictionaries } = await client();
  assert.equal(registration.id, '@local/collaboration-monitor');
  assert.deepEqual(Object.keys(dictionaries.en).sort(), Object.keys(dictionaries.zh).sort());
  const cleanups = []; const disposed = [];
  plugin.apply({
    effect(fn) { cleanups.push(fn()); },
    locale: { bind: () => key => key, register: () => () => disposed.push('locale') },
    sidebarRightTabs: { register(def) { assert.equal(def.kind, 'collaboration-monitor'); assert.equal(def.guide[0].id, 'monitor'); return () => disposed.push('tab'); } },
    slots: { inject(name, fn) { assert.equal(name, 'sidebar.right.pane.tab'); return fn(); }, register(def, Component) { assert.equal(def.key, registration.id); assert.equal(typeof Component, 'function'); return () => disposed.push('slot'); } },
    connection: { rpc: {} },
  });
  cleanups.reverse().forEach(fn => fn());
  assert.deepEqual(disposed, ['slot', 'tab', 'locale']);
});

test('controller resumes cursor, pauses hidden, rejects late responses and releases timers', async () => {
  const { createController } = await client();
  let state; let calls = []; let n = 0;
  const timers = new Map(); let timerId = 0;
  const controller = createController({ timers: { setTimeout(fn, ms) { const id = ++timerId; timers.set(id, { fn, ms }); return id; }, clearTimeout(id) { timers.delete(id); } }, onChange: value => { state = value; }, call: async (endpoint, args) => {
    calls.push([endpoint, args]);
    return endpoint === 'list' ? { jobs: [job], hasMore: false } : { events: [event(++n, 'hello')], nextSeq: n, hasMore: false, gap: false };
  } });
  controller.visible(true); await settle();
  assert.equal(state.events.length, 1);
  assert.ok([...timers.values()].some(t => t.ms === 1000));
  controller.visible(false); assert.equal(timers.size, 0);
  const before = calls.length;
  await controller.refresh(); assert.equal(calls.length, before);
  controller.visible(true); await settle();
  assert.equal(calls.at(-1)[1].afterSeq, 1);
  assert.equal(state.events.length, 2);
  controller.reset(); await settle(); assert.equal(calls.at(-1)[1].afterSeq, 0);
  controller.dispose(); assert.equal(timers.size, 0);
});

test('hidden controller ignores a late response from an aborted read', async () => {
  const { createController } = await client();
  let release, state, calls = 0;
  const controller = createController({ onChange: v => { state = v; }, call: () => { calls++; return new Promise(r => { release = r; }); } });
  controller.visible(true);
  controller.visible(false);
  release({ jobs: [job], hasMore: false });
  await settle();
  assert.equal(state.jobs.length, 0);
  assert.equal(state.paused, true);
  assert.equal(calls, 1);
  controller.dispose();
});

test('tool activity label leaves identifiers to details and omits raw title', async () => {
  const { toolLabel, dictionaries } = await client();
  const value = toolLabel({ kind: 'tool.updated', toolCallId: 'abcdefgh-1234567890-uvwxyz', payload: { status: 'in_progress', title: 'private raw title' } }, key => dictionaries.en[key]);
  assert.equal(value, 'Tool call · In progress');
  assert.doesNotMatch(value, /private/);
});

test('final answer replaces provisional stream without duplicating the final message', async () => {
  const { messages } = await client();
  const result = messages([event(1, 'request'), event(2, 'par', { kind: 'message.delta', actor: { role: 'assistant' } }), event(3, 'tial', { kind: 'message.delta', actor: { role: 'assistant' } }), event(4, 'final', { actor: { role: 'assistant' }, messageId: `${id}:answer` })]);
  assert.equal(result.length, 2);
  assert.equal(result[1].text, 'final');
  const source = await readFile(new URL('./client.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /dangerouslySetInnerHTML|innerHTML|document\.body|fetch\(/);
});

test('redesigned task search and state filters preserve the source and selected task data', async () => {
  const { filterJobs } = await client();
  const jobs = [job, { ...job, jobId: 'failed-id', state: 'failed', backend: 'antigravity', cwd: 'C:\\other' }, { ...job, jobId: 'gap-id', state: 'completed', observationGap: true }];
  const before = JSON.stringify(jobs);
  assert.equal(filterJobs(jobs, 'ANTIGRAVITY other')[0].jobId, 'failed-id');
  assert.equal(filterJobs(jobs, '', 'active').length, 1);
  assert.equal(filterJobs(jobs, '', 'attention').length, 2);
  assert.equal(filterJobs(jobs, 'absent').length, 0);
  assert.equal(JSON.stringify(jobs), before);
});
test('friendly session presentation treats namespace as a hint, never verified source identity', async () => {
  const { taskPresentation, filterJobs, dictionaries } = await client();
  const t = key => dictionaries.zh[key];
  const source = { ...job, session: 'agy-collab-test', backend: 'codex' };
  const before = JSON.stringify(source);
  const named = taskPresentation(source, t);
  assert.equal(named.title, 'collab-test');
  assert.equal(named.session, 'agy-collab-test');
  assert.equal(named.namespace, 'Antigravity 命名空间');
  assert.equal(named.direction, '来源未记录 → Codex');
  assert.match(named.hint, /非身份验证/);
  assert.equal(JSON.stringify(source), before);
  for (const session of ['normal', 'not-agy-test', 'AGY-test', 'dsh-test']) {
    const other = taskPresentation({ ...source, session }, t);
    assert.equal(other.title, session);
    assert.equal(other.namespace, '未记录命名空间');
    assert.equal(other.direction, '来源未记录 → Codex');
    assert.doesNotMatch(other.direction, /DSH/);
  }
  assert.equal(taskPresentation({ session: 'agy-', backend: 'other' }, t).title, '未知');
  assert.equal(taskPresentation({}, t).direction, '来源未记录 → 未知');
  assert.equal(taskPresentation({ session: 'normal', backend: 'antigravity' }, t).direction, '来源未记录 → Antigravity');
  assert.equal(filterJobs([source], 'agy-collab-test').length, 1);
  assert.equal(filterJobs([source], 'collab-test').length, 1);
  assert.match(dictionaries.zh.source, /不按当前 DSH 会话筛选/);
});

test('local time uses Intl 24-hour seconds with explicit UTC and Shanghai day boundaries', async () => {
  const { localTime } = await client();
  const iso = '2026-12-10T16:00:01.987Z';
  const utc = localTime(iso, '未知', 'UTC');
  const shanghai = localTime(iso, '未知', 'Asia/Shanghai');
  assert.equal(utc.text, '2026-12-10 16:00:01');
  assert.equal(shanghai.text, '2026-12-11 00:00:01');
  assert.equal(shanghai.dateTime, iso);
  assert.equal(shanghai.title, `${iso} · Asia/Shanghai`);
  assert.equal(utc.title, `${iso} · UTC`);
  assert.doesNotMatch(shanghai.text, /T|Z|\.987|AM|PM/);
  const offset = localTime('2026-12-11T00:00:01+08:00', '未知', 'UTC');
  assert.equal(offset.text, '2026-12-10 16:00:01');
  assert.equal(offset.dateTime, '2026-12-10T16:00:01.000Z');
  assert.equal(offset.title, '2026-12-11T00:00:01+08:00 · UTC');
  const browserDefault = localTime(iso, '未知');
  const resolvedZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  assert.equal(browserDefault.text, localTime(iso, '未知', resolvedZone).text);
  assert.equal(browserDefault.title, `${iso} · ${resolvedZone}`);
  assert.equal(localTime('2024-02-29T00:00:00Z', '未知', 'UTC').text, '2024-02-29 00:00:00');
});

test('missing, ambiguous and invalid times stay unknown instead of epoch or normalized dates', async () => {
  const { localTime } = await client();
  for (const value of [undefined, null, '', ' ', 0, false, {}, 'not-a-date', '0', '2026-12-11', '2026-12-11T10:00:00', '2026-02-29T00:00:00Z', '2026-04-31T00:00:00Z', '2026-00-01T00:00:00Z', '2026-12-11T24:00:00Z', '2026-12-11T10:60:00Z', '2026-12-11T10:00:60Z', '2026-12-11T10:00:00+25:00']) {
    const result = localTime(value, '未知', 'Asia/Shanghai');
    assert.equal(result.text, '未知', `unexpected valid time: ${String(value)}`);
    assert.equal(result.dateTime, undefined);
    assert.equal(result.title, undefined);
  }
  assert.equal(localTime('2026-12-11T00:00:00Z', '未知', 'Invalid/Zone').text, '未知');
  const source = await readFile(new URL('./client.js', import.meta.url), 'utf8');
  assert.match(source, /display\.dateTime \? 'time' : 'span'/);
  assert.match(source, /dateTime: display\.dateTime, title: display\.title/);
  for (const field of ['job.updatedAt', 'row.occurredAt', 'event.occurredAt']) assert.ok(source.includes(`h(Time, { value: ${field}, t })`));
});

test('manual paused conversation page uses owner read API and rejects hidden/disposed lifecycle', async () => {
  const { createController } = await client(); let state; const reads = [];
  const handler = createHandler({ list: async () => ({ jobs: [job], hasMore: false }), events: async args => {
    reads.push(args);
    return { events: [event(args.afterSeq + 1, 'public')], nextSeq: args.afterSeq + 1, hasMore: false, gap: false };
  } });
  const controller = createController({ onChange: value => { state = value; }, call: async (endpoint, args, signal) => {
    const result = await handler(endpoint, args, signal, owner);
    if (!result.ok) throw Object.assign(new Error('fixture'), { code: result.error.code });
    return result.value;
  } });
  try {
    controller.visible(true); await settle(); controller.automatic(false);
    const liveCursor = state.cursor;
    const page = await controller.manualPage({ jobId: id, afterSeq: liveCursor, windowVersion: state.windowVersion });
    assert.equal(page.page.nextSeq, liveCursor + 1); assert.equal(reads.at(-1).limit, 200);
    assert.equal(state.cursor, liveCursor, 'manual return is not an automatic display/live-buffer mutation');
    controller.visible(false);
    await assert.rejects(controller.manualPage({ jobId: id, afterSeq: liveCursor }), { code: 'monitor/not-visible' });
  } finally { controller.dispose(); }
});

test('manual pause and hidden or aborted panels never poll', async () => {
  const { shouldPoll } = await client();
  const state = { visible: true, hidden: false, aborted: false, paused: false };
  assert.equal(shouldPoll(state), true);
  for (const patch of [{ visible: false }, { hidden: true }, { aborted: true }, { paused: true }]) assert.equal(shouldPoll({ ...state, ...patch }), false);
});
test('activity details show only scalar safe fields and sidebar uses Host theme without select menus', async () => {
  const { activityFields, dictionaries, css } = await client();
  const fields = activityFields({ payload: { state: 'running', exitCode: 0, reason: { nested: 'private' }, arguments: 'secret', token: 'secret', code: 'safe-code' } }, key => dictionaries.en[key]);
  assert.equal(fields.length, 3); assert.ok(JSON.stringify(fields).includes('safe-code'));
  assert.doesNotMatch(JSON.stringify(fields), /secret|private|nested/);
  assert.match(css, /min-width:0/); assert.match(css, /focus-visible/); assert.match(css, /--dsw-alias-label-primary/);
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|@import|https?:/i);
  const source = await readFile(new URL('./client.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /h\(['"]select['"]/);
});
