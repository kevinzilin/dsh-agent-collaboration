import test from 'node:test';
import assert from 'node:assert/strict';
import { Script } from 'node:vm';
import { buildMonitorHtml } from '../../scripts/build-monitor-client.mjs';
import { createBridge, decodeToolResult, PROTOCOL_VERSION } from './mcp.mjs';
import { inMonitorProject, singleProject, projectHintKey } from '../collab-core/monitor-project.mjs';
import { normalizeJobs, stateLabel, pollDelay, nearBottom, observationGap, activityRows, updateJobSelection, latestJob, newerRelatedJob } from './runtime.mjs';
import { messages, mergeEventPage, validateViewPage, emptyView } from './history.mjs';
import { resources, readResource, renderHtml, RESOURCE_URI, monitorToolMeta } from './resources.mjs';
import { jobOptionLabel, jobDetailFields, jobDirection, catalogNotice, retentionNotice, selectionNotice } from './app.mjs';

function harness(options = {}) {
  const sent = [], listeners = new Set(), timers = new Map(); let tick = 0;
  const parent = { postMessage(message, origin) { sent.push({ message, origin }); } };
  const bridge = createBridge({ target: parent, listen: fn => listeners.add(fn), unlisten: fn => listeners.delete(fn), setTimer: fn => { timers.set(++tick, fn); return tick; }, clearTimer: id => timers.delete(id), ...options });
  const emit = (message, source = parent) => { for (const fn of [...listeners]) fn({ data: message, source }); };
  const reply = (result, index = sent.length - 1) => emit({ jsonrpc: '2.0', id: sent[index].message.id, result });
  const initialize = async () => { const promise = bridge.connect(); reply({ protocolVersion: PROTOCOL_VERSION, hostInfo: { name: 'fixture-host', version: '1' }, hostCapabilities: { serverTools: {} }, hostContext: { theme: 'dark' } }); await promise; };
  return { bridge, sent, listeners, timers, emit, reply, initialize, parent };
}
test('observation-gap activity never renders raw warning text and uses reason fallback', () => {
  const rows = activityRows([
    { seq: 1, jobId: 'j', visibility: 'public', kind: 'observation.gap', payload: { reason: 'PRIVATE_SENTINEL' } },
    { seq: 2, jobId: 'j', visibility: 'public', kind: 'observation.gap', payload: { code: 'EVENT_SINK_OVERFLOW', droppedEvents: 482, deliveryUncertain: true, reason: 'PRIVATE_SENTINEL' } },
  ]);
  assert.match(rows[0].technical, /具体原因未记录/); assert.match(rows[1].technical, /记录丢弃 482 条事件/);
  assert.equal(rows[1].text, '部分实时记录可能缺失。');
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE_SENTINEL/);
});

const event = (seq, kind = 'message.delta', extra = {}) => ({ schemaVersion: 1, jobId: 'j1', channelId: 'c1', requestId: 'r1', seq, kind, occurredAt: '2026-12-10T12:00:00Z', visibility: 'public', actor: { backend: 'codex', role: 'assistant' }, payload: { text: `text ${seq}` }, ...extra });

test('official JSON-RPC handshake: init → result → initialized → tools/call', async () => {
  let context;
  const h = harness({ onContext: x => { context = x; } });
  await assert.rejects(h.bridge.callTool('collab_app_snapshot', {}), /尚未连接/);
  await h.initialize();
  assert.deepEqual(h.sent[0].message, { jsonrpc: '2.0', id: 'collab-ui-1', method: 'ui/initialize', params: { appInfo: { name: 'collab-monitor', version: '1.0.0' }, appCapabilities: {}, protocolVersion: '2026-01-26' } });
  assert.deepEqual(h.sent[1].message, { jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  assert.equal(h.sent[0].origin, '*'); assert.equal(context.theme, 'dark');
  const pending = h.bridge.callTool('collab_app_snapshot', {});
  assert.deepEqual(h.sent[2].message.params, { name: 'collab_app_snapshot', arguments: {} });
  h.reply({ structuredContent: { jobs: [] } }); assert.deepEqual(await pending, { jobs: [] });
  const events = h.bridge.callTool('collab_app_events', { jobId: 'j1', afterSeq: 2, limit: 100 });
  assert.deepEqual(h.sent[3].message.params, { name: 'collab_app_events', arguments: { jobId: 'j1', afterSeq: 2, limit: 100 } });
  h.reply({ structuredContent: { events: [], nextSeq: 2, hasMore: false, gap: false } }); await events;
  assert.equal(h.timers.size, 0); h.bridge.close();
});

test('reject foreign sources, unrelated ids and malformed JSON-RPC responses', async () => {
  const h = harness(); const promise = h.bridge.connect(); const id = h.sent[0].message.id;
  const result = { protocolVersion: PROTOCOL_VERSION, hostInfo: {}, hostCapabilities: { serverTools: {} } };
  h.emit({ jsonrpc: '2.0', id, result }, {});
  h.emit({ jsonrpc: '2.0', id: 'unrelated', result });
  h.emit({ jsonrpc: '2.0', id, result, error: { code: -1, message: 'bad' } });
  h.emit({ jsonrpc: '2.0', id, error: { code: 'bad' } });
  assert.equal(h.bridge.ready, false); assert.equal(h.timers.size, 1);
  h.reply(result); await promise; h.bridge.close();
});

test('capability/version negotiation fails closed and allows manual reconnect', async () => {
  const h = harness(); let p = h.bridge.connect(); h.reply({ protocolVersion: '1999', hostInfo: {}, hostCapabilities: {} }); await assert.rejects(p, /不兼容/);
  p = h.bridge.connect(); h.reply({ protocolVersion: PROTOCOL_VERSION, hostInfo: {}, hostCapabilities: {} }); await assert.rejects(p, /serverTools/);
  assert.equal(h.sent.some(s => s.message.method === 'tools/call'), false);
  await h.initialize(); h.bridge.close();
});

test('only snapshot and events can be called; no send, cancel, approval, model requests', async () => {
  const h = harness(); await h.initialize(); const count = h.sent.length;
  for (const name of ['collab_send', 'collab_cancel', 'approve', 'ui/message', 'sampling/createMessage']) await assert.rejects(h.bridge.callTool(name), /禁止/);
  assert.equal(h.sent.length, count); h.bridge.close();
});

test('timeout removes pending request; late result cannot satisfy next request', async () => {
  const h = harness(); await h.initialize(); const p = h.bridge.callTool('collab_app_snapshot');
  const oldId = h.sent.at(-1).message.id;
  const reject = assert.rejects(p, /超时.*未知/); [...h.timers.values()][0](); await reject;
  const next = h.bridge.callTool('collab_app_snapshot');
  h.emit({ jsonrpc: '2.0', id: oldId, result: { structuredContent: { jobs: ['old'] } } });
  h.reply({ structuredContent: { jobs: [] } }); assert.deepEqual(await next, { jobs: [] }); h.bridge.close();
});

test('context/tool input notifications and teardown are official method names', async () => {
  let context, input, torn = false;
  const h = harness({ onContext: c => { context = c; }, onInput: i => { input = i; }, onTeardown: () => { torn = true; } }); await h.initialize();
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: 'light' } }); assert.equal(context.theme, 'light');
  h.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: { jobId: 'j1' } } }); assert.equal(input.jobId, 'j1');
  h.emit({ jsonrpc: '2.0', id: 0, method: 'ping' }); assert.deepEqual(h.sent.at(-1).message, { jsonrpc: '2.0', id: 0, result: {} });
  h.emit({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'anything' } }); assert.equal(h.sent.at(-1).message.error.code, -32601);
  const p = h.bridge.callTool('collab_app_snapshot'); const reject = assert.rejects(p, /关闭/);
  h.emit({ jsonrpc: '2.0', id: 2, method: 'ui/resource-teardown', params: {} }); await reject;
  assert.equal(torn, true); assert.equal(h.bridge.ready, false); assert.equal(h.listeners.size, 0); assert.equal(h.timers.size, 0);
});

test('tool errors, RPC errors and text JSON fallback surface without success fabrication', async () => {
  assert.deepEqual(decodeToolResult({ content: [{ type: 'text', text: '{"jobs":[]}' }] }), { jobs: [] });
  assert.throws(() => decodeToolResult({ isError: true, content: [{ type: 'text', text: 'ACCESS_DENIED' }] }), /ACCESS_DENIED/);
  assert.throws(() => decodeToolResult({ content: [{ type: 'text', text: 'prefix {"jobs":[]}' }] }), /未返回/);
  const h = harness(); await h.initialize(); const p = h.bridge.callTool('collab_app_snapshot');
  h.emit({ jsonrpc: '2.0', id: h.sent.at(-1).message.id, error: { code: -32601, message: 'not found' } }); await assert.rejects(p, /not found/); h.bridge.close();
});

test('snapshot validation and unknown state are conservative', () => {
  assert.throws(() => normalizeJobs({}), /jobs/);
  assert.deepEqual(normalizeJobs({ jobs: [null, { jobId: 'a' }, { jobId: 'a' }, { state: 'running' }] }), [{ jobId: 'a' }]);
  assert.equal(stateLabel('made-up'), '未知'); assert.equal(stateLabel('cancelling'), '请求取消中');
});

const oldSelectionJob = Object.freeze({ jobId: 'job-b86-fixture', state: 'failed', session: 'agy-ckb-review', cwd: 'C:\\projects\\fixture', sourceBackend: 'antigravity', backend: 'codex', createdAt: '2026-12-11T06:00:00Z' });
const newSelectionJob = Object.freeze({ ...oldSelectionJob, jobId: 'job-d134-fixture', state: 'completed', session: 'agy-project-review-gpt62sol-20261211', createdAt: '2026-12-11T07:00:00Z' });

test('manual selection releases pending host pin and repeated input cannot undo it on refresh', () => {
  const jobs = [newSelectionJob, oldSelectionJob];
  let state = updateJobSelection({}, { type: 'host', jobId: oldSelectionJob.jobId });
  state = updateJobSelection(state, { type: 'snapshot' }, jobs);
  assert.equal(state.selected, oldSelectionJob.jobId);
  // Host input can arrive while an async snapshot is still outstanding.
  state = updateJobSelection(state, { type: 'host', jobId: newSelectionJob.jobId });
  state = updateJobSelection(state, { type: 'manual', jobId: oldSelectionJob.jobId });
  assert.equal(state.requestedJob, '');
  state = updateJobSelection(state, { type: 'host', jobId: newSelectionJob.jobId });
  state = updateJobSelection(state, { type: 'snapshot' }, jobs);
  assert.equal(state.selected, oldSelectionJob.jobId);
  state = updateJobSelection(state, { type: 'manual', jobId: newSelectionJob.jobId });
  for (let i = 0; i < 3; i++) state = updateJobSelection(state, { type: 'snapshot' }, jobs);
  assert.equal(state.selected, newSelectionJob.jobId);
  assert.match(selectionNotice(state, jobs), /固定所选任务.*刷新不会切换/);
});

test('changed host input can reselect, absent pending input waits and manual action releases it', () => {
  const jobs = [newSelectionJob, oldSelectionJob];
  let state = updateJobSelection({}, { type: 'host', jobId: oldSelectionJob.jobId });
  state = updateJobSelection(state, { type: 'snapshot' }, jobs);
  state = updateJobSelection(state, { type: 'manual', jobId: newSelectionJob.jobId });
  state = updateJobSelection(state, { type: 'host', jobId: newSelectionJob.jobId });
  state = updateJobSelection(state, { type: 'host', jobId: oldSelectionJob.jobId });
  state = updateJobSelection(state, { type: 'snapshot' }, jobs);
  assert.equal(state.selected, oldSelectionJob.jobId); assert.equal(state.origin, 'host');
  state = updateJobSelection(state, { type: 'host', jobId: 'not-listed' });
  state = updateJobSelection(state, { type: 'snapshot' }, jobs);
  assert.equal(state.selected, oldSelectionJob.jobId); assert.equal(state.requestedJob, 'not-listed');
  const arrived = updateJobSelection(state, { type: 'snapshot' }, [...jobs, { jobId: 'not-listed' }]);
  assert.equal(arrived.selected, 'not-listed'); assert.equal(arrived.requestedJob, '');
  state = updateJobSelection(state, { type: 'manual', jobId: newSelectionJob.jobId });
  state = updateJobSelection(state, { type: 'snapshot' }, [...jobs, { jobId: 'not-listed' }]);
  assert.equal(state.selected, newSelectionJob.jobId); assert.equal(state.requestedJob, '');
  // No protocol invocation id: an empty input is an observable boundary.
  state = updateJobSelection(state, { type: 'host' });
  state = updateJobSelection(state, { type: 'host', jobId: oldSelectionJob.jobId });
  state = updateJobSelection(state, { type: 'snapshot' }, jobs);
  assert.equal(state.selected, oldSelectionJob.jobId);
});

test('catalog disappearance and newer jobs do not steal selected history', () => {
  let state = updateJobSelection({}, { type: 'manual', jobId: oldSelectionJob.jobId });
  state = updateJobSelection(state, { type: 'snapshot' }, [newSelectionJob]);
  assert.equal(state.selected, oldSelectionJob.jobId);
  assert.match(selectionNotice(state, [newSelectionJob]), /暂未列.*未自动切换/);
  state = updateJobSelection(state, { type: 'snapshot' }, []);
  assert.equal(state.selected, oldSelectionJob.jobId);
});

test('terminal older job gets a non-causal newer-job hint without merging sessions or states', () => {
  const jobs = [oldSelectionJob, newSelectionJob];
  assert.equal(newerRelatedJob(jobs, oldSelectionJob), newSelectionJob);
  assert.equal(latestJob(jobs), newSelectionJob);
  const notice = selectionNotice({ selected: oldSelectionJob.jobId }, jobs);
  assert.match(notice, /job-d134-fixture（已完成）/);
  assert.match(notice, /不表示重试、接续或同一任务.*旧任务状态不变/);
  assert.match(jobOptionLabel(oldSelectionJob), /^失败/);
  assert.equal(oldSelectionJob.state, 'failed'); assert.equal(newSelectionJob.state, 'completed');
  assert.equal(newerRelatedJob(jobs, { ...oldSelectionJob, state: 'unknown' }), newSelectionJob);
  assert.equal(newerRelatedJob(jobs, { ...oldSelectionJob, state: 'running' }), null);
});

test('related hint requires explicit identical project source backend and a strictly later creation time', () => {
  for (const change of [{ cwd: 'C:\\other' }, { sourceBackend: 'dsh' }, { backend: 'dsh' }, { sourceBackend: undefined }, { createdAt: oldSelectionJob.createdAt }, { createdAt: 'invalid' }, { createdAt: '2027-02-30T09:00:00Z' }, { createdAt: '2026-12-11T09:00:00' }]) {
    assert.equal(newerRelatedJob([{ ...newSelectionJob, ...change }], oldSelectionJob), null);
  }
  for (const field of ['cwd', 'sourceBackend', 'backend', 'createdAt']) {
    assert.equal(newerRelatedJob([newSelectionJob], { ...oldSelectionJob, [field]: undefined }), null);
  }
  // Session labels never establish a relationship; different sessions are allowed.
  assert.equal(newerRelatedJob([{ ...newSelectionJob, cwd: 'elsewhere', session: oldSelectionJob.session }], oldSelectionJob), null);
  assert.equal(latestJob([{ ...newSelectionJob, createdAt: undefined }]), null);
  assert.equal(newerRelatedJob([oldSelectionJob], oldSelectionJob), null);
});

test('POSIX project roots ignore trailing separators only, preserving case and root',()=>{
  assert.equal(inMonitorProject({cwd:'/home/code'},singleProject(['file:///home/code/'])),true);
  assert.equal(inMonitorProject({cwd:'/home/code///'},'/home/code'),true);
  assert.equal(inMonitorProject({cwd:'/home/Code'},'/home/code/'),false);
  assert.equal(projectHintKey('/'),'/');
  assert.equal(projectHintKey('D:/'),'d:/');
  assert.equal(projectHintKey('relative/'),'relative/');
});

test('Windows drive-absolute project hints normalize only case and slashes, never job identity', () => {
  const old = Object.freeze({ ...oldSelectionJob, cwd: 'd:\\code\\creator-knowledge-base' });
  for (const cwd of ['D:\\code\\creator-knowledge-base', 'D:/code/creator-knowledge-base', 'd:/CODE/creator-knowledge-base']) {
    const newer = Object.freeze({ ...newSelectionJob, cwd });
    assert.equal(newerRelatedJob([old, newer], old), newer);
    const state = updateJobSelection({ selected: old.jobId }, { type: 'snapshot' }, [newer, old]);
    assert.equal(state.selected, newer.jobId); assert.equal(old.state, 'failed');
    assert.notEqual(old.jobId, newer.jobId); assert.notEqual(old.session, newer.session);
  }
  for (const cwd of ['E:/code/creator-knowledge-base', 'D:/other/creator-knowledge-base', 'D:/code/creator-knowledge-base-copy', 'D:code/creator-knowledge-base', '/code/creator-knowledge-base']) {
    assert.equal(newerRelatedJob([{ ...newSelectionJob, cwd }], old), null);
  }
  // Non-drive paths are exact, including Unix, UNC and relative forms.
  for (const [a, b] of [['/Work/project', '/work/project'], ['project', 'PROJECT'], ['D:project', 'd:project'], ['\\\\host\\share', '\\\\HOST\\share']]) {
    assert.equal(newerRelatedJob([{ ...newSelectionJob, cwd: b }], { ...oldSelectionJob, cwd: a }), null);
  }
  assert.equal(newerRelatedJob([{ ...newSelectionJob, cwd: '/work/project' }], { ...oldSelectionJob, cwd: '/work/project' }).jobId, newSelectionJob.jobId);
  for (const change of [{ sourceBackend: 'Antigravity' }, { backend: 'Codex' }]) {
    assert.equal(newerRelatedJob([{ ...newSelectionJob, cwd: 'D:/code/creator-knowledge-base', ...change }], old), null);
  }
});

test('active/idle cadence, hidden/manual pause and bounded catch-up', () => {
  assert.equal(pollDelay([{ state: 'accepted' }]), 1000);
  assert.equal(pollDelay([{ state: 'cancelling' }]), 1000);
  assert.equal(pollDelay([{ state: 'unknown' }]), 3500);
  assert.equal(pollDelay([], { hasMore: true }), 50);
  assert.equal(pollDelay([{ state: 'running' }], { hidden: true, hasMore: true }), null);
  assert.equal(pollDelay([], { paused: true }), null);
});

test('event pages deduplicate, bound retention and preserve gaps/cursors', () => {
  const p = mergeEventPage({ ...emptyView(), events: [event(1)], cursor: 1 },
    { events: [event(1), event(3), event(2), event(2)], nextSeq: 3, hasMore: true, gap: true });
  assert.deepEqual(p.events.map(e => e.seq), [1, 2, 3]);
  assert.equal(p.gap, true); assert.equal(p.cursor, 3);
  for (const [events,nextSeq,after] of [[[],2,2],[[event(9)],2,0],[[],0,1]]) {
    assert.throws(() => validateViewPage({events,nextSeq,hasMore:true},after,'activity','j1'),{code:'monitor/invalid-page'});
  }
});

test('reset replaces the whole window even with reused or backwards sequence numbers', () => {
  const old = [event(1, 'message.completed', { payload: { text: 'stale answer' } }), event(9)];
  for (const nextSeq of [2, 9, 12]) {
    const replacement = event(1, 'message.completed', { payload: { text: 'replacement answer' } });
    const page = mergeEventPage({ ...emptyView(), events: old, cursor: 9 }, { events: [event(2), replacement, replacement], nextSeq, hasMore: true, reset: true, gap: false });
    assert.deepEqual(page.events.map(e => e.seq), [1, 2]);
    assert.equal(page.events[0].payload.text, 'replacement answer');
    assert.equal(page.cursor, nextSeq); assert.equal(page.windowVersion, 1); assert.equal(page.gap, false);
    assert.equal(page.events.length, 2);
  }
  assert.equal(old[0].payload.text, 'stale answer');
  const empty = mergeEventPage({ ...emptyView(), events: old, cursor: 9 }, { events: [], nextSeq: 0, hasMore: false, reset: true });
  assert.deepEqual(empty.events, []); assert.equal(empty.cursor, 0); assert.equal(empty.gap, false);
  for (const [nextSeq,hasMore,reset] of [[-1,false,true],[0,true,true],[2,false,'true']]) {
    assert.throws(() => validateViewPage({events:[],nextSeq,hasMore,reset},9,'activity','j1'),{code:'monitor/invalid-page'});
  }
});

test('true observation gaps stay sticky across clean resets, not across selected jobs', () => {
  const cleanReset = mergeEventPage({ ...emptyView(), events: [event(1)], cursor: 1 }, { events: [event(1)], nextSeq: 1, hasMore: false, reset: true, gap: false });
  assert.equal(observationGap(false, {}, cleanReset), false);
  assert.equal(observationGap(true, {}, cleanReset), true);
  assert.equal(observationGap(false, { observationGap: true }, cleanReset), true);
  const snapshotGap = observationGap(false, { observationGap: true });
  assert.equal(observationGap(snapshotGap, { observationGap: false }, cleanReset), true);
  const realGap = mergeEventPage(emptyView(), { events: [], nextSeq: 0, hasMore: false, reset: true, gap: true, observationGap: false });
  assert.equal(realGap.gap, true); assert.equal(observationGap(false, {}, realGap), true);
  const explicitGap = mergeEventPage(emptyView(), { events: [], nextSeq: 0, hasMore: false, observationGap: true });
  assert.equal(explicitGap.gap, true);
  assert.equal(observationGap(true, {}, undefined, true), false);
  assert.equal(observationGap(true, undefined, undefined, true), false);
  assert.equal(observationGap(false, { observationGap: true }, undefined, true), true);
});

test('UI retention is distinct from missing observations and only claims actual trimming', () => {
  const events = Array.from({length:501},(_,i)=>event(i+1));
  const page = mergeEventPage(emptyView(), {events,nextSeq:501,hasMore:false,gap:false});
  assert.equal(page.events.length, 500); assert.equal(page.events[0].seq,2); assert.equal(page.gap, false);
  assert.match(retentionNotice(page.clipped), /界面仅保留/);
  assert.equal(retentionNotice(false), '');
});

test('failure activity never echoes free-form command, reason or error, or creates a delivery gap', () => {
  const payload = { reason: 'PRIVATE_SENTINEL', command: 'PRIVATE_SENTINEL', error: 'PRIVATE_SENTINEL', text: 'PRIVATE_SENTINEL', state: 'failed' };
  const rows = activityRows([event(1, 'job.failed', { payload }), event(2, 'tool.failed', { payload })]);
  assert.equal(rows[0].text, '失败'); assert.equal(rows[1].payload.status, 'failed');
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE_SENTINEL/);
  const details = { schemaVersion: 1, failureCode: 'EMPTY_RESPONSE', sourceGap: false };
  assert.equal(observationGap(false, { observationDetails: details }, { observationDetails: details }), false);
});

test('conversation and activity project only known public events, preserving order within each view', () => {
  const events = [
    event(1), event(2, 'job.running', { payload: { state: 'running' } }),
    event(3, 'message.completed', { messageId: 'j1:answer', payload: { text: '<img src=x onerror=alert(1)>' } }),
    event(4, 'message.corrected', { visibility: 'private', messageId: 'j1:answer' }),
    event(5, 'tool.started', { payload: { toolKind: 'read', privateReasoning: 'not rendered' } }),
    event(6, 'private.reasoning'), event(7, 'job.completed', { visibility: 'private' }),
    event(8, 'tool.updated', { payload: { toolKind: 'execute', status: 'completed', exitCode: 0 } }),
  ];
  assert.deepEqual(messages(events).map(r => r.text), ['<img src=x onerror=alert(1)>']);
  const rows = activityRows(events);
  assert.deepEqual(rows.map(r => r.seq), [2, 5, 8]);
  assert.deepEqual(rows[1].payload, { toolKind: 'read', status: 'started' });
  assert.deepEqual(rows[2].updates[0].payload, { toolKind: 'execute', status: 'completed', exitCode: 0 });
  assert.doesNotMatch(JSON.stringify(rows), /not rendered/);
});

test('chunks coalesce and a canonical answer replaces the named stream', () => {
  const chunks = [event(1, 'message.delta', { messageId: 'stream', payload: { text: 'A' } }), event(2, 'message.delta', { messageId: 'stream', payload: { text: 'B' } })];
  assert.equal(messages(chunks)[0].text, 'AB');
  const answer = event(3, 'message.completed', { messageId: 'j1:answer', payload: { text: 'AB final' } });
  assert.deepEqual(messages([...chunks, answer]).map(r => r.text), ['AB final']);
});

test('message folding cannot hide or coalesce messages from another job', () => {
  const a = event(1, 'message.delta', { messageId: 'same', payload: { text: 'A' } });
  const b = event(2, 'message.delta', { jobId: 'j2', messageId: 'same', payload: { text: 'B' } });
  for (const other of [b, { ...b, kind: 'message.completed' }, { ...b, kind: 'message.completed', messageId: 'j2:answer' }]) {
    assert.deepEqual(messages([a, other]).map(row => row.text), ['A', 'B']);
  }
});

test('scroll follow only near bottom, not while user reads history', () => {
  assert.equal(nearBottom({ scrollHeight: 1000, scrollTop: 650, clientHeight: 300 }), false);
  assert.equal(nearBottom({ scrollHeight: 1000, scrollTop: 690, clientHeight: 300 }), true);
});

test('resources/read emits actual self-contained HTML, not mock or external server', async () => {
  const result = await readResource(RESOURCE_URI), item = result.contents[0];
  assert.equal(resources[0].uri, item.uri); assert.equal(item.mimeType, 'text/html;profile=mcp-app'); assert.equal(item._meta.ui.csp.connectDomains.length, 0);
  assert.equal(monitorToolMeta['com.google.antigravity/ui'].entrypoints[0].type, 'aux_pane');
  assert.match(item.text, /<html lang="zh-CN"/);
  assert.doesNotMatch(item.text, /(?:\bimport\s|\bexport\s|innerHTML|outerHTML|insertAdjacentHTML|fetch\(|XMLHttpRequest|WebSocket|<script[^>]*src=|<link)/);
  const script = item.text.match(/<script type="module">([\s\S]*?)<\/script>/)[1]; new Script(script);
  assert.match(script, /startMonitor\(\)/);
  await assert.rejects(readResource('file:///secret'), /Unknown/);
  assert.equal(await renderHtml(), item.text);
  assert.ok(item.text.replaceAll('\r\n','\n') === await buildMonitorHtml(), 'Rebuild with node scripts/build-monitor-client.mjs');
});

test('renderer uses text nodes and does not expose writable tool entrypoints', async () => {
  const app = await renderHtml();
  assert.match(app, /renderMarkdown\(body,text,lang,breaks\)/);
  assert.doesNotMatch(app, /innerHTML|collab_send|collab_cancel|ui\/message/);
  assert.match(app, /signal\.throwIfAborted\(\)/);
  assert.match(app, /doc\.hidden/);
  assert.match(app, /reconcileNodes\(log/);
  assert.match(app, /focus\(\{preventScroll:true\}\)/);
});

test('aborted tool reads release the pending request immediately and ignore late results', async () => {
  const h = harness();
  await h.initialize();
  const ctl = new AbortController();
  const pending = h.bridge.callTool('collab_app_events', {jobId:'a'}, ctl.signal);
  const old = h.sent.length - 1;
  ctl.abort();
  await assert.rejects(pending, {name:'AbortError'});
  assert.equal(h.timers.size, 0);
  const next = h.bridge.callTool('collab_app_events', {jobId:'b'});
  h.reply({structuredContent:{jobId:'a'}}, old);
  h.reply({structuredContent:{jobId:'b'}});
  assert.equal((await next).jobId,'b');
  h.bridge.close();
});

test('same-session jobs remain distinguishable by backend project and job suffix', () => {
  const first = { jobId:'job-00000000-0000-0000-0000-000000000001', state:'running', backend:'codex', session:'agy-default', cwd:'C:\\projects\\one', channelId:'ch-first', version:2 };
  const second = { ...first, jobId:'job-00000000-0000-0000-0000-000000000002', cwd:'C:\\projects\\two' };
  assert.notEqual(jobOptionLabel(first),jobOptionLabel(second));
  for(const part of ['来源未记录 → Codex','agy-default','one','#00000001'])assert.ok(jobOptionLabel(first).includes(part));
  assert.notEqual(jobOptionLabel(first),jobOptionLabel({...first,backend:'antigravity'}));
  const fields = Object.fromEntries(jobDetailFields(first));
  assert.equal(fields.项目, first.cwd);
  assert.equal(fields.ID, first.jobId);
  assert.equal(fields.会话, first.session);
});
test('explicit source and transport show Antigravity to DSH without inventing a channel', () => {
  const job = { jobId: 'desktop-1', state: 'completed', backend: 'dsh', sourceBackend: 'antigravity', transport: 'desktop-bridge', session: 'collab-created-1', cwd: 'C:\\projects' };
  assert.equal(jobDirection(job), 'Antigravity → DSH');
  assert.match(jobOptionLabel(job), /Antigravity → DSH/);
  const fields = Object.fromEntries(jobDetailFields(job));
  assert.equal(fields.协作方向, 'Antigravity → DSH');
  assert.equal(fields.传输, '桌面桥接');
  assert.ok(!('频道' in fields));
  const en = Object.fromEntries(jobDetailFields({ ...job, channelId: 'recorded-channel', requestId: 'request-id' }, (_, en) => en));
  assert.equal(en.Transport, 'Desktop bridge');
  assert.equal(en.Channel, 'recorded-channel');
  assert.equal(en.Request, 'request-id');
  assert.deepEqual(normalizeJobs({ jobs: [job] }), [job]);
});

test('legacy jobs retain target and channel while missing source is never guessed from labels', () => {
  for (const session of ['agy-default', 'antigravity', 'dsh-to-codex']) {
    const job = { jobId: 'legacy-1', backend: 'codex', session, cwd: 'C:\\antigravity\\workspace', channelId: 'legacy-channel' };
    assert.equal(jobDirection(job), '来源未记录 → Codex');
    const fields = Object.fromEntries(jobDetailFields(job));
    assert.equal(fields.频道, 'legacy-channel');
    assert.ok(!('传输' in fields));
    assert.deepEqual(normalizeJobs({ jobs: [job] }), [job]);
  }
  assert.equal(jobDirection({ backend: 'antigravity', sourceBackend: 'dsh' }), 'DSH → Antigravity');
  assert.equal(jobDirection({ backend: 'dsh', sourceBackend: null }), '来源未记录 → DSH');
  assert.equal(jobDirection({ backend: 'dsh', sourceBackend: '  ' }), '来源未记录 → DSH');
  assert.equal(jobDirection({ backend: 'custom', sourceBackend: 'custom-source' }), 'custom-source → custom');
  assert.equal(jobDirection({ backend: 'constructor' }), '来源未记录 → constructor');
});

test('option paths are bounded but details retain full project text as data', () => {
  const cwd='C:\\'+('long-project-name\\'.repeat(30))+'<script>alert(1)</script>';
  const job={jobId:'job-12345678',backend:'codex',session:'default',state:'unknown',cwd};
  assert.ok(jobOptionLabel(job).length<150);
  assert.ok(jobOptionLabel(job).includes('…'));
  assert.equal(Object.fromEntries(jobDetailFields(job)).项目, cwd);
  assert.match(jobOptionLabel({}),/后端未知.*会话未知.*项目目录未知/);
});
test('catalog truncation remains explicit independently of event history gap', () => {
  assert.equal(catalogNotice(), '');
  assert.match(catalogNotice({ partial: true, count: 0 }), /目录不完整.*未显示不代表没有任务/);
  assert.match(catalogNotice({ unavailableCount: 1 }), /授权已失效/);
  assert.doesNotMatch(catalogNotice({ partial: true }), /观测存在缺口/);
  const catalog=catalogNotice({hasMore:true,count:50});
  assert.match(catalog,/最新 50 项/);assert.match(catalog,/更早任务未列出/);
  assert.match(catalog,/没有任务列表翻页入口/);assert.match(catalog,/collab_status \/ collab_events/);
  const both=catalogNotice({gap:true,hasMore:true,count:100});
  assert.doesNotMatch(both,/观测存在缺口/);assert.match(both,/最新 100 项/); // Separate task disclosure, not part of the catalog alert.
  assert.doesNotMatch(catalogNotice({gap:true,hasMore:false}),/更早任务/);
});
