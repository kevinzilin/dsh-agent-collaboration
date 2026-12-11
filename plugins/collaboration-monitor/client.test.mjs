import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { toolActivities as mcpToolActivities, visibleEvents } from '../../integrations/collab-monitor-ui/runtime.mjs';
import { observationNotice as mcpObservationNotice } from '../../integrations/collab-monitor-ui/runtime.mjs';
import { toolCardSummary } from '../../integrations/collab-monitor-ui/app.mjs';

const source = await readFile(new URL('./client.js', import.meta.url), 'utf8');
// Extract the real lexical helpers, not the module/React renderer. No DOM or React mock.
const pureSource = source.slice(source.indexOf('    const dictionaries ='), source.indexOf('    function FullText('));
const context = vm.createContext({ AbortController, setTimeout, clearTimeout });
vm.runInContext(`${pureSource}\nglobalThis.seams = { observationNotice, dictionaries, taskPresentation, filterJobs, mergeEventPage, createController, createTextController, messages, toolActivities, toolLabel, css, readingWindow, mergeDisplayPage, manualPageFeedback, shouldFollowUpdate, readingScrollTop, sameValue, reuseRecords };`, context);
const { observationNotice, dictionaries, taskPresentation, filterJobs, mergeEventPage, createController, createTextController, messages, toolActivities, toolLabel, css, readingWindow, mergeDisplayPage, manualPageFeedback, shouldFollowUpdate, readingScrollTop, sameValue, reuseRecords } = context.seams;
const t = key => dictionaries.zh[key];
const jobId = 'djob-11111111-1111-4111-8111-111111111111';
const job = { jobId, session: 'agy-fixture', backend: 'dsh', sourceBackend: 'antigravity', transport: 'desktop-bridge', state: 'completed' };
const event = (seq, text = `message-${seq}`) => ({ jobId, seq, visibility: 'public', kind: 'message.completed', messageId: `m-${seq}`, actor: { role: 'assistant', backend: 'dsh' }, payload: { text } });
const base = () => ({ events: [], cursor: 0, gap: false, clipped: false, windowVersion: 0 });
test('both clients explain exact source loss and independent final evidence without inferring from state', () => {
  for (const [droppedEvents, characters] of [[482, 4910], [3078, 4146]]) {
    const details = { schemaVersion: 1, sourceGap: true, reasons: [{ code: 'EVENT_SINK_OVERFLOW', droppedEvents, deliveryUncertain: true }, { code: 'EVENT_SINK_OVERFLOW', droppedEvents }], final: { availability: 'independently_saved', sourceTruncated: false, characters } };
    for (const language of ['zh', 'en']) assert.equal(observationNotice(details, true, language), mcpObservationNotice(details, true, language));
    const text = observationNotice(details, true);
    assert.match(text, new RegExp(`记录丢弃 ${droppedEvents} 条事件`)); assert.equal(text.split('EVENT_SINK_OVERFLOW').length, 2);
    assert.match(text, /最终回复已独立保存/); assert.match(text, /源结果未标记截断/);
  }
  for (const state of ['completed', 'running', 'failed']) {
    const text = observationNotice({ schemaVersion: 1, state, reasons: [{ code: 'PRIVATE_SENTINEL', reason: 'PRIVATE_SENTINEL' }] }, true);
    assert.match(text, /具体原因未记录，不表示任务失败/); assert.match(text, /尚未确认独立最终回复/); assert.doesNotMatch(text, /PRIVATE_SENTINEL|未标记截断|已独立保存/);
  }
  const truncated = observationNotice({ schemaVersion: 1, final: { availability: 'independently_saved', sourceTruncated: true } });
  assert.match(truncated, /源结果已标记截断/); assert.doesNotMatch(truncated, /未标记截断/);
  const retention = observationNotice({ schemaVersion: 1, snapshotRetention: true });
  assert.match(retention, /快照仅保留窗口/); assert.doesNotMatch(retention, /观测存在缺口/);
});

const settle = () => new Promise(resolve => setImmediate(resolve));
const fakeTimers = () => { const pending = new Map(); let id = 0; return { pending, setTimeout(fn, ms) { pending.set(++id, { fn, ms }); return id; }, clearTimeout(key) { pending.delete(key); } }; };

test('trusted directions include DSH and separate desktop/ACP transport without inferring legacy source', () => {
  const desktop = taskPresentation(job, t);
  assert.equal(desktop.direction, 'Antigravity → DSH');
  assert.equal(desktop.transport, '桌面桥接');
  assert.equal(taskPresentation({ ...job, transport: 'acp' }, t).transport, 'ACP');
  for (const session of ['agy-fixture', 'dsh-fixture', 'codex-fixture']) {
    const unknown = taskPresentation({ session, backend: 'codex' }, t);
    assert.equal(unknown.direction, '来源未记录 → Codex');
    assert.equal(unknown.transport, '未记录连接方式');
  }
  assert.equal(taskPresentation({ backend: 'dsh', sourceBackend: 'constructor' }, t).direction, '来源未记录 → DSH');
  assert.equal(filterJobs([job], 'antigravity desktop-bridge djob-')[0].jobId, jobId);
  assert.deepEqual(Object.keys(dictionaries.en).sort(), Object.keys(dictionaries.zh).sort());
});

test('reset replaces low-sequence snapshot, deduplicates and does not become a gap', () => {
  const state = { ...base(), events: [event(80, 'old')], cursor: 80, clipped: true };
  const next = mergeEventPage(state, { reset: true, events: [event(2), event(1), event(2, 'replacement')], nextSeq: 2, hasMore: true, gap: false });
  assert.deepEqual(Array.from(next.events, e => e.seq), [1, 2]);
  assert.equal(next.events[1].payload.text, 'replacement');
  assert.equal(next.cursor, 2); assert.equal(next.hasMore, true);
  assert.equal(next.gap, false); assert.equal(next.clipped, false); assert.equal(next.windowVersion, 1);
  assert.equal(state.events[0].payload.text, 'old');
});

test('actual gaps remain sticky and UI retention remains distinct', () => {
  const page = { reset: true, events: [event(1)], nextSeq: 1, gap: false };
  assert.equal(mergeEventPage({ ...base(), gap: true }, page).gap, true);
  assert.equal(mergeEventPage(base(), { ...page, observationGap: true }).gap, true);
  const clipped = mergeEventPage(base(), { events: Array.from({ length: 510 }, (_, i) => event(i + 1)), nextSeq: 510, hasMore: false });
  assert.equal(clipped.events.length, 500); assert.equal(clipped.events[0].seq, 11);
  assert.equal(clipped.clipped, true); assert.equal(clipped.gap, false);
});

test('ordinary event pages deduplicate overlaps and preserve read cursor', () => {
  const old = { ...base(), events: [event(1)], cursor: 1 };
  const next = mergeEventPage(old, { events: [event(1, 'duplicate'), event(2), event(2)], nextSeq: 2, hasMore: false });
  assert.deepEqual(Array.from(next.events, e => e.seq), [1, 2]);
  assert.equal(next.events[0].payload.text, 'message-1');
  assert.equal(messages(next.events).length, 2);
});

test('controller consumes djob identity and partial listing, resets next read cursor', async () => {
  const timers = fakeTimers(); const calls = []; let state, turn = 0;
  const controller = createController({ timers, onChange: value => { state = value; }, call: async (endpoint, args) => {
    calls.push({ endpoint, args });
    if (endpoint === 'list') return { jobs: [job], hasMore: false, partial: true, unavailableCount: 1 };
    return ++turn === 1 ? { events: [event(60)], nextSeq: 60, hasMore: false } : { reset: true, events: [event(1)], nextSeq: 1, hasMore: false, gap: false };
  } });
  try {
    controller.visible(true); await settle();
    assert.equal(state.selected, jobId); assert.equal(state.listPartial, true);
    assert.equal(state.unavailableCount, 1); assert.equal(state.cursor, 60);
    await controller.refresh();
    assert.equal(calls.at(-1).args.afterSeq, 60); assert.equal(calls.at(-1).args.jobId, jobId);
    assert.equal(state.events.length, 1); assert.equal(state.events[0].seq, 1);
    assert.equal(state.windowVersion, 1); assert.equal(state.gap, false);
    await controller.refresh(); assert.equal(calls.at(-1).args.afterSeq, 1);
  } finally { controller.dispose(); }
  assert.equal(timers.pending.size, 0);
});

test('selected history survives a limited listing without hiding the task switcher', async () => {
  const timers = fakeTimers(); let state, listing = 0;
  const controller = createController({ timers, onChange: value => { state = value; }, call: async endpoint => {
    if (endpoint === 'list') return { jobs: listing++ ? [] : [job], hasMore: true };
    if (listing > 1) throw Object.assign(new Error('unavailable'), { code: 'monitor/not-found' });
    return { events: [event(1)], nextSeq: 1, hasMore: false };
  } });
  try {
    controller.visible(true); await settle(); await controller.refresh();
    assert.equal(state.selected, jobId); assert.equal(state.jobs.length, 0);
    assert.equal(state.events.length, 1); assert.equal(state.error, 'monitor/not-found');
    assert.ok(source.includes("state.selected && h('button', { ref: taskToggle"));
  } finally { controller.dispose(); }
});

test('text pagination starts at zero, follows exact offset, preserves source truncation and stops', async () => {
  const timers = fakeTimers(); let state; const calls = [];
  const reader = createTextController({ timers, jobId, seq: 7, onChange: value => { state = value; }, call: async (endpoint, args) => {
    calls.push({ endpoint, args });
    return args.offset === 0 ? { text: 'abc', nextOffset: 3, hasMore: true, sourceTruncated: true } : { text: 'def', nextOffset: 6, hasMore: false, sourceTruncated: false };
  } });
  await reader.load(); await reader.load(); await reader.load();
  assert.equal(calls.length, 2); assert.equal(calls[0].args.offset, 0); assert.equal(calls[1].args.offset, 3);
  assert.equal(calls[1].args.jobId, jobId); assert.equal(calls[1].args.seq, 7);
  assert.equal(state.text, 'abcdef'); assert.equal(state.sourceTruncated, true); assert.equal(state.more, false);
  assert.equal(timers.pending.size, 0); reader.dispose();
});

test('text reader is single-flight and ignores disposed late response', async () => {
  const timers = fakeTimers(); let release, state, calls = 0;
  const reader = createTextController({ timers, jobId, seq: 1, onChange: value => { state = value; }, call: () => { calls++; return new Promise(resolve => { release = resolve; }); } });
  const first = reader.load(); await reader.load(); assert.equal(calls, 1);
  reader.dispose(); release({ text: 'stale', nextOffset: 5, hasMore: false }); await first;
  assert.equal(state.text, ''); assert.equal(timers.pending.size, 0);
});

test('text rejects non-progressing/mismatched pages without losing offset', async () => {
  for (const page of [{ text: '', nextOffset: 0, hasMore: true }, { text: 'abc', nextOffset: 6, hasMore: true }, { text: 'a', nextOffset: 1, hasMore: 'yes' }]) {
    let state;
    const reader = createTextController({ jobId, seq: 1, onChange: value => { state = value; }, call: async () => page });
    await reader.load(); assert.equal(state.cursor, 0); assert.equal(state.text, ''); assert.equal(state.error, 'monitor/read-failed'); reader.dispose();
  }
});

test('missing replaced event errors preserve old text without appending another snapshot', async () => {
  let state, count = 0;
  const reader = createTextController({ jobId, seq: 8, onChange: value => { state = value; }, call: async () => {
    if (++count === 1) return { text: 'old', nextOffset: 3, hasMore: true };
    throw Object.assign(new Error('not found'), { code: 'monitor/not-found' });
  } });
  await reader.load(); await reader.load();
  assert.equal(state.text, 'old'); assert.equal(state.cursor, 3); assert.equal(state.error, 'monitor/not-found'); reader.dispose();
  assert.ok(source.includes('key: `${state.selected}:${displayed.windowVersion}:${row.readingSeq}`'), 'conflicting reset must invalidate readers only after the reading window is released');
});

test('full text stays bounded without falsely claiming source truncation', async () => {
  let state, calls = 0;
  const reader = createTextController({ jobId, seq: 1, onChange: value => { state = value; }, call: async (_endpoint, args) => {
    calls++;
    return { text: 'x'.repeat(args.limit), nextOffset: args.offset + args.limit, hasMore: true, sourceTruncated: false };
  } });
  for (let i = 0; i < 513; i++) await reader.load();
  assert.equal(calls, 512); assert.equal(state.text.length, 16 * 1024 * 1024);
  assert.equal(state.bounded, true); assert.equal(state.more, true); assert.equal(state.sourceTruncated, false);
  reader.dispose();
});

const tool = (seq, kind = 'tool.updated', payload = {}, extra = {}) => ({ jobId, toolCallId: 'call-1', visibility: 'public', seq, kind, payload, occurredAt: `2026-12-11T00:00:${String(seq).padStart(2, '0')}Z`, ...extra });
const plain = value => JSON.parse(JSON.stringify(value));
for (const [surface, fold] of [['DSH', toolActivities], ['MCP', mcpToolActivities]]) {
  test(`${surface}: repeated updates fold once with evidenced counts and terminal latch`, () => {
    const events = [tool(1, 'tool.started', { toolKind: 'execute', status: 'in_progress' }), tool(2), tool(3, 'tool.updated', { exitCode: 0 }), tool(4, 'tool.completed'), tool(5, 'tool.updated', { status: 'in_progress' }), tool(6, 'tool.failed')];
    const before = plain(events), rows = fold([...events, events[4]]), row = rows[0];
    assert.equal(rows.length, 1); assert.equal(row.eventCount, 6); assert.equal(row.updateCount, 3);
    assert.equal(row.payload.status, 'completed'); assert.equal(row.payload.toolKind, 'execute'); assert.equal(row.payload.exitCode, 0);
    assert.equal(row.durationMs, 3000); assert.equal(row.completedAt, events[3].occurredAt);
    assert.equal(row.lateCount, 2); assert.equal(row.updates[4].late, true); assert.equal(row.updates[5].late, true);
    assert.deepEqual(events, before);
    assert.match(toolCardSummary(row), /保留 6 条事件.*3 条更新.*3 s.*终态后 2/);
    assert.equal(fold(events.slice(0, 3))[0].payload.status, 'in_progress');
  });
  test(`${surface}: missing and cross-job IDs are never guessed or coalesced`, () => {
    const rows = fold([tool(1), tool(2, 'tool.updated', {}, { jobId: 'another-job' }), tool(3, 'tool.updated', {}, { toolCallId: undefined }), tool(4, 'tool.updated', {}, { toolCallId: undefined }), tool(5, 'tool.updated', {}, { jobId: undefined }), tool(6, 'tool.updated', {}, { jobId: undefined })]);
    assert.equal(rows.length, 6); assert.equal(rows[0].payload.status, undefined);
    assert.equal(toolLabel(rows[2], t), '工具调用 · 未知');
    assert.doesNotMatch(toolLabel(rows[0], t), /call-1/);
  });
  test(`${surface}: duration needs explicit valid start/end instants, not inferred update timing`, () => {
    for (const time of ['', 'invalid', '2026-12-11', '2026-02-30T00:00:01Z', '2026-12-11T25:00:01Z', '2026-12-11T00:00:01']) {
      assert.equal(fold([tool(1, 'tool.started', {}, { occurredAt: time }), tool(2, 'tool.completed')])[0].durationMs, null);
    }
    assert.equal(fold([tool(1), tool(2, 'tool.completed')])[0].durationMs, null);
    assert.equal(fold([tool(2, 'tool.started'), tool(1, 'tool.completed')])[0].durationMs, null);
    assert.equal(fold([tool(1, 'tool.completed'), tool(2, 'tool.started')])[0].durationMs, null);
    assert.equal(fold([tool(1, 'tool.started'), tool(2, 'tool.updated', { status: 'cancelled' }), tool(3, 'tool.updated', { status: 'in_progress' })])[0].payload.status, 'cancelled');
    assert.equal(fold([tool(1, 'tool.failed', { status: 'in_progress' }), tool(2)])[0].payload.status, 'failed');
  });
  test(`${surface}: only safe tool projection survives, privacy and retention remain separate`, () => {
    const payload = { toolKind: 'execute', status: 'completed', exitCode: 0, title: 'SECRET', arguments: 'SECRET', output: 'SECRET', raw: 'SECRET', metadata: 'SECRET', reason: 'SECRET', text: 'SECRET', privateReasoning: 'SECRET' };
    const events = [tool(1, 'tool.updated', payload), tool(2, 'tool.updated', payload, { visibility: 'private' }), tool(3, 'private.reasoning', payload), tool(4, 'tool.updated', { toolKind: 'SECRET', status: 'SECRET' })];
    const rows = fold(events); assert.equal(rows[0].eventCount, 2); assert.equal(rows[0].lateCount, 1);
    assert.doesNotMatch(JSON.stringify(rows), /SECRET/);
    assert.equal(fold([tool(2), tool(3)])[0].eventCount, 2);
    assert.equal(fold([tool(2), tool(3)])[0].durationMs, null);
  });
}
test('standalone helper parity and visible filter counts use cards instead of update volume', () => {
  const events = [tool(1, 'tool.started'), tool(2), tool(3, 'tool.completed'), { ...event(4), visibility: 'public' }, tool(5, 'job.running')];
  assert.deepEqual(plain(toolActivities(events)), mcpToolActivities(events));
  assert.equal(visibleEvents(events).length, 3); assert.equal(visibleEvents(events, 'activity').length, 2);
  assert.equal(visibleEvents(events, 'conversation').length, 1);
  assert.doesNotMatch(visibleEvents(events, 'activity')[0].text, /call-1/);
});

test('unchanged snapshots reuse arrays, records and window epoch', () => {
  const state = { ...base(), events: [event(1)], cursor: 1, hasMore: false };
  for (const reset of [false, true]) {
    const next = mergeEventPage(state, { events: plain(state.events), nextSeq: 1, reset, hasMore: false });
    assert.equal(next.events, state.events); assert.equal(next.windowVersion, 0);
  }
  const changed = mergeEventPage(state, { reset: true, events: [event(1, 'changed')], nextSeq: 1 });
  assert.equal(changed.windowVersion, 1);
  assert.equal(reuseRecords([job], [plain(job)], row => row.jobId)[0], job);
});

test('quiet polling produces no state notifications after identical successful reads', async () => {
  for (const empty of [false, true]) {
    const timers = fakeTimers(); let changes = 0, calls = 0;
    const controller = createController({ timers, onChange() { changes++; }, call: async endpoint => {
      calls++;
      return endpoint === 'list' ? { jobs: empty ? [] : [plain(job)], hasMore: false } : { reset: true, events: [event(1)], nextSeq: 1, hasMore: false };
    } });
    controller.visible(true); await settle(); const initial = changes;
    await controller.refresh(); await controller.refresh();
    assert.equal(changes, initial); assert.equal(calls, empty ? 3 : 6);
    controller.dispose(); assert.equal(timers.pending.size, 0);
  }
});

test('history reading retains the exact display through append, 500 trim and conflicting reset', () => {
  const live = { ...base(), selected: jobId, cursor: 500, events: Array.from({ length: 500 }, (_, i) => event(i + 1)) };
  const held = readingWindow(null, live, false);
  const trimmed = { ...live, ...mergeEventPage(live, { events: [event(501)], nextSeq: 501 }) };
  assert.equal(trimmed.events.length, 500); assert.equal(trimmed.events[0].seq, 2);
  assert.equal(readingWindow(held, trimmed, false), held);
  assert.equal(held.events[0].seq, 1, 'read/selected node is not removed by retention');
  const reset = { ...trimmed, ...mergeEventPage(trimmed, { reset: true, events: [event(2, 'replacement')], nextSeq: 2 }) };
  assert.equal(readingWindow(held, reset, false), held);
  assert.equal(readingWindow(held, reset, true).events, reset.events);
  assert.equal(readingWindow(null, reset, false).events, reset.events, 'explicit reset releases held window');
  assert.equal(readingWindow(held, { ...reset, selected: 'another' }, false).selected, 'another');
});

test('follow requires intent; upward reading, focus and selection cannot silently re-enable it', () => {
  const input = { showTasks: false, requested: false, changed: true, following: true, interacting: false };
  assert.equal(shouldFollowUpdate(input), true);
  for (const override of [{ changed: false }, { following: false }, { interacting: true }, { showTasks: true }]) assert.equal(shouldFollowUpdate({ ...input, ...override }), false);
  assert.equal(shouldFollowUpdate({ ...input, changed: false, requested: true, interacting: true }), true);
  assert.ok(source.includes('onFocusCapture: event =>'));
  assert.ok(source.includes("document.addEventListener('selectionchange', selectedText)"));
  assert.doesNotMatch(source.slice(source.indexOf('const onScroll ='), source.indexOf('const badge =')), /setFollowing\(true\).*else/);
});

test('geometry preserves row offset after trim and does not double browser anchoring', () => {
  const snapshot = { top: 240, anchors: [{ key: 'removed', offset: -20 }, { key: 'kept', offset: 80 }] };
  assert.equal(readingScrollTop(snapshot, [{ key: 'kept', top: 100 }], 240, 100), 160);
  assert.equal(readingScrollTop(snapshot, [{ key: 'kept', top: 180 }], 160, 100), 160);
  assert.equal(readingScrollTop(snapshot, [], 0, 100), 240);
});

test('message segments have unique stable identities and completed replacement retains group identity', () => {
  const first = { ...event(1), kind: 'message.delta', messageId: 'shared' };
  const second = { ...event(2), kind: 'message.delta', messageId: 'shared', payload: { text: 'second', previewTruncated: true } };
  assert.deepEqual(Array.from(messages([first, second]), row => row.readingSeq), [1, 2]);
  const complete = { ...event(3), messageId: 'shared' };
  assert.equal(messages([first, complete])[0].readingSeq, 1);
  assert.ok(source.indexOf('class ReadingViewport') < source.indexOf('function Panel('));
  assert.ok(source.indexOf('function FullText(') < source.indexOf('function Panel('));
  const selectJob = source.slice(source.indexOf('const selectJob ='), source.indexOf("return h('section', { className: 'cm-panel'"));
  assert.ok(selectJob.indexOf('focus({ preventScroll: true })') < selectJob.indexOf('setFollowing(true)'), 'explicit task selection wins over the focus-capture pause');
});

test('manual page uses displayed cursor while paused and live runs ahead, without changing live or following', async () => {
  const timers = fakeTimers(); let live; const calls = [];
  const controller = createController({ timers, onChange: value => { live = value; }, call: async (endpoint, args) => {
    calls.push({ endpoint, args });
    if (endpoint === 'list') return { jobs: [job], hasMore: false };
    return { events: Array.from({ length: 50 }, (_, i) => event(args.afterSeq + i + 1)), nextSeq: args.afterSeq + 50, hasMore: true };
  } });
  try {
    controller.visible(true); await settle();
    const held = readingWindow(null, live, false);
    await controller.refresh(); await controller.refresh();
    assert.equal(live.cursor, 150);
    controller.automatic(false);
    const count = calls.length;
    const result = await controller.manualPage({ jobId, afterSeq: held.cursor, windowVersion: held.windowVersion });
    assert.equal(calls.length, count + 1); assert.equal(calls.at(-1).endpoint, 'conversation');
    assert.equal(calls.at(-1).args.afterSeq, 50); assert.equal(calls.at(-1).args.limit, 50);
    const display = mergeDisplayPage(held, result);
    assert.equal(display.cursor, 100); assert.equal(display.events[50].seq, 51); assert.equal(live.cursor, 150);
    assert.equal(readingWindow(display, live, false), display);
    assert.equal(readingWindow(display, live, true), display, 'manual intent cannot be replaced by the ahead live buffer');
    assert.equal(shouldFollowUpdate({ showTasks: false, requested: false, changed: true, following: true, interacting: false, manual: true }), false);
    const restart = mergeDisplayPage(display, await controller.manualPage({ jobId, afterSeq: 0, windowVersion: display.windowVersion }), true);
    assert.equal(restart.cursor, 50); assert.equal(restart.events[0].seq, 1); assert.equal(live.cursor, 150);
    assert.equal(timers.pending.size, 0);
    controller.visible(false);
    await assert.rejects(controller.manualPage({ jobId, afterSeq: 100 }), { code: 'monitor/not-visible' });
  } finally { controller.dispose(); }
});

test('manual read queues behind polling; duplicates reject explicitly and job switch invalidates queued result', async () => {
  const timers = fakeTimers(); let live, release; const calls = []; let hold = false;
  const controller = createController({ timers, onChange: value => { live = value; }, call: async (endpoint, args) => {
    calls.push({ endpoint, args });
    if (endpoint === 'list') return { jobs: [job], hasMore: false };
    if (hold) { hold = false; return new Promise(resolve => { release = resolve; }); }
    return { events: [event(args.afterSeq + 1)], nextSeq: args.afterSeq + 1, hasMore: false };
  } });
  try {
    controller.visible(true); await settle(); hold = true;
    const poll = controller.refresh(); await settle();
    const queued = controller.manualPage({ jobId, afterSeq: 1, windowVersion: 0 });
    const count = calls.length;
    await assert.rejects(controller.manualPage({ jobId, afterSeq: 1 }), { code: 'monitor/read-busy' });
    assert.equal(calls.length, count);
    release({ events: [event(2)], nextSeq: 2, hasMore: false }); await poll;
    assert.equal((await queued).afterSeq, 1); assert.equal(calls.at(-1).args.afterSeq, 1);
    hold = true; const poll2 = controller.refresh(); await settle();
    const stale = controller.manualPage({ jobId, afterSeq: 2 });
    const rejected = assert.rejects(stale, { code: 'monitor/stale-read' });
    controller.select('another-job');
    release({ events: [event(3)], nextSeq: 3, hasMore: false }); await poll2; await rejected; await settle();
    assert.equal(live.selected, 'another-job'); assert.ok(live.events.every(row => row.seq !== 3));
  } finally { controller.dispose(); }
});

test('manual feedback distinguishes activity, empty, cursor-only/gap, reset and retry; display merge rejects stale identity', async () => {
  const held = { ...base(), selected: jobId, events: [event(1)], cursor: 1 };
  const result = page => ({ jobId, afterSeq: 1, windowVersion: 0, page });
  const activity = mergeDisplayPage(held, result({ events: [tool(2)], nextSeq: 2, hasMore: true, gap: true }));
  assert.equal(manualPageFeedback(held, activity), 'pageActivity'); assert.equal(activity.gap, true);
  const empty = mergeDisplayPage(held, result({ events: [], nextSeq: 1, hasMore: false, observationGap: true }));
  assert.equal(manualPageFeedback(held, empty), 'pageEmpty'); assert.equal(empty.gap, true);
  assert.equal(manualPageFeedback(held, mergeDisplayPage(held, result({ events: [], nextSeq: 3, hasMore: false }))), 'pageAdvanced');
  const reset = mergeDisplayPage(held, result({ reset: true, events: [event(1, 'replacement')], nextSeq: 1, hasMore: false }));
  assert.equal(reset.windowVersion, 1); assert.equal(manualPageFeedback(held, reset), 'pageLoaded');
  assert.equal(mergeDisplayPage(held, { ...result({}), jobId: 'other' }), held);
  assert.equal(mergeDisplayPage(held, { ...result({}), afterSeq: 2 }), held);
  assert.equal(mergeDisplayPage(held, { ...result({}), windowVersion: 1 }), held);
  const timers = fakeTimers(); let live, fail = false;
  const controller = createController({ timers, onChange: value => { live = value; }, call: async endpoint => {
    if (endpoint === 'list') return { jobs: [job], hasMore: false };
    if (fail) throw Object.assign(new Error('fixture'), { code: 'monitor/read-failed' });
    return { events: [event(1)], nextSeq: 1, hasMore: false };
  } });
  controller.visible(true); await settle(); controller.automatic(false); fail = true;
  const before = live;
  await assert.rejects(controller.manualPage({ jobId, afterSeq: 1 }), { code: 'monitor/read-failed' });
  assert.equal(live, before); fail = false;
  assert.equal((await controller.manualPage({ jobId, afterSeq: 1 })).page.nextSeq, 1);
  controller.dispose(); await assert.rejects(controller.manualPage({ jobId, afterSeq: 1 }), { code: 'monitor/not-visible' });
  assert.equal(timers.pending.size, 0);
});

test('following after paused manual paging retains ahead display until live catches up, but accepts changed epochs', () => {
  const live = { ...base(), selected: jobId, events: [event(50)], cursor: 50 };
  const held = { ...live, events: [event(50), event(100)], cursor: 100, manual: false, followFloor: true, liveVersion: 0 };
  assert.equal(readingWindow(held, live, true), held);
  assert.equal(readingWindow(held, { ...live, cursor: 75 }, true), held);
  const caughtUp = { ...live, events: [event(100)], cursor: 100 };
  assert.equal(readingWindow(held, caughtUp, true).events, caughtUp.events);
  const reset = { ...live, windowVersion: 1, events: [event(1)], cursor: 1 };
  assert.equal(readingWindow(held, reset, true).events, reset.events);
  assert.match(source, /const selectJob = id => \{ cancelDisplayRead\(\); setReading\(null\)/);
});

test('manual entry is unique, visible feedback is localized and handler never forces following or bottom (source contracts only)', () => {
  const handler = source.slice(source.indexOf('const loadPage ='), source.indexOf('const pageFeedback ='));
  assert.doesNotMatch(handler, /setFollowing|setFollowRequest|scrollTop|controller\.current\?\.refresh/);
  assert.match(handler, /instance\.manualPage/); assert.match(handler, /mergeDisplayPage/);
  assert.match(handler, /manualRequest\.current !== token \|\| displayRef\.current !== before/);
  assert.equal(source.match(/onClick: \(\) => loadPage\(Boolean/g).length, 1);
  assert.doesNotMatch(source.slice(source.indexOf("h('footer'")), /t\('refresh'\)|refresh\(\)/);
  assert.match(source, /t\(displayed\.scanLimited \? 'pageScanLimited' : displayed\.hasMore \? 'historyMore' : 'historyEnd'\)/);
  assert.match(source, /'aria-busy': Boolean\(pageFeedback\?\.busy\)/);
  assert.equal(dictionaries.zh.next, '加载后续记录'); assert.match(dictionaries.zh.pageHint, /50 条公开消息事件/);
});

test('source layout constraints reserve footer and keep feed in nonshrinking document flow (not visual proof)', () => {
  const rule = selector => css.slice(css.indexOf(`${selector}{`) + selector.length + 1).split('}')[0];
  assert.match(rule('.cm-panel'), /grid-template-rows:auto minmax\(0,1fr\) auto/);
  assert.match(rule('.cm-panel'), /grid-template-columns:minmax\(0,1fr\)/);
  assert.match(rule('.cm-panel'), /width:100%/);
  assert.match(rule('.cm-body'), /min-height:0/); assert.match(rule('.cm-body'), /overflow:auto/);
  assert.match(rule('.cm-body'), /display:block/); assert.doesNotMatch(rule('.cm-body'), /display:flex/);
  assert.match(rule('.cm-task-meta'), /flex-wrap:wrap/);
  for (const selector of ['.cm-task-name', '.cm-task-backend']) {
    assert.match(rule(selector), /overflow-wrap:anywhere/);
    assert.doesNotMatch(rule(selector), /nowrap|text-overflow:ellipsis|overflow:hidden/);
  }
  assert.doesNotMatch(css, /position:\s*(fixed|absolute)|#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|@import|https?:/i);
  assert.doesNotMatch(source, /dangerouslySetInnerHTML|innerHTML|document\.body|fetch\(/);
  assert.ok(source.includes("...(job.channelId ? [[t('channelId'), job.channelId]] : [])"));
  assert.ok(source.includes("state.listPartial && state.jobs.length > 0 && h('p'"));
  assert.ok(source.includes("state.listPartial ? empty('error', 'listPartial')"));
  assert.ok(source.includes("state.selected && !job && h('p'"));
});


test('conversation and activity use independent cursors; 600 tools cannot evict request or partial reply', async () => {
  const timers = fakeTimers(), calls = []; let live;
  const request = { ...event(1, 'request'), actor: { role: 'user' } };
  const partial = { ...event(2, 'partial'), kind: 'message.delta', messageId: 'reply' };
  const controller = createController({ timers, onChange: state => { live = state; }, call: async (endpoint, args) => {
    calls.push({ endpoint, ...args });
    if (endpoint === 'list') return { jobs: [job], hasMore: false };
    if (endpoint === 'conversation') return args.afterSeq === 0
      ? { events: [request, partial], nextSeq: 602, hasMore: true, scanned: 602 }
      : { events: [{ ...event(603, ' continuation'), kind: 'message.delta', messageId: 'reply' }], nextSeq: 603, hasMore: false, scanned: 1 };
    return { events: Array.from({ length: 50 }, (_, i) => tool(args.afterSeq + i + 1)), nextSeq: args.afterSeq + 50, hasMore: true };
  } });
  try {
    controller.visible(true); await settle();
    const conversation = live.views.conversation;
    assert.equal(conversation.cursor, 602); assert.equal(conversation.events.length, 2);
    controller.mode('activity'); await settle();
    assert.equal(calls.filter(row => row.endpoint === 'events')[0].afterSeq, 0);
    for (let i = 0; i < 11; i++) await controller.refresh();
    assert.equal(live.views.activity.cursor, 600); assert.equal(live.views.activity.events.length, 500);
    assert.equal(live.views.activity.clipped, true);
    assert.equal(live.views.conversation, conversation, 'activity does not even replace the conversation state object');
    controller.mode('conversation'); await settle();
    assert.equal(calls.at(-1).endpoint, 'conversation'); assert.equal(calls.at(-1).afterSeq, 602);
    const rows = messages(live.views.conversation.events);
    assert.equal(rows.length, 2); assert.equal(rows[0].text, 'request'); assert.equal(rows[1].text, 'partial continuation');
    assert.equal(live.views.conversation.clipped, false);
    controller.automatic(false); controller.mode('activity');
    const result = await controller.manualPage({ jobId, afterSeq: 0, windowVersion: 0, mode: 'activity' });
    assert.equal(result.mode, 'activity'); assert.equal(calls.at(-1).endpoint, 'events');
    assert.equal(calls.at(-1).afterSeq, 0); assert.equal(live.views.conversation.cursor, 603);
    await assert.rejects(controller.manualPage({ jobId, afterSeq: 0, mode: 'conversation' }), { code: 'monitor/stale-read' });
  } finally { controller.dispose(); }
});

test('scan-limited empty pages retain messages, advance raw cursor, and explicitly offer continued scanning', async () => {
  const held = { ...base(), selected: jobId, events: [event(1)], cursor: 1 };
  const next = mergeDisplayPage(held, { jobId, afterSeq: 1, windowVersion: 0, page: { events: [], nextSeq: 10001, hasMore: true, scanned: 10000, scanLimited: true } });
  assert.equal(next.events, held.events); assert.equal(next.cursor, 10001);
  assert.equal(next.hasMore, true); assert.equal(next.scanLimited, true);
  assert.equal(manualPageFeedback(held, next), 'pageScanLimited');
  assert.match(dictionaries.zh.continueConversation, /继续查找对话/);
  assert.match(dictionaries.zh.conversationBounded, /10000 条对话片段/);
  const changed = readingWindow(next, { ...next, manual: false, scanLimited: false }, true);
  assert.equal(changed, next, 'manual scanning remains a held displayed window');
  const before = readingWindow(null, { ...held, scanLimited: true, scanned: 10000 }, true);
  const after = readingWindow(before, { ...held, scanLimited: false, scanned: 0 }, true);
  assert.notEqual(after, before); assert.equal(after.scanLimited, false);
});

test('mode switch invalidates in-flight manual page without overwriting either live history', async () => {
  const timers = fakeTimers(); let live, release, hold = false;
  const controller = createController({ timers, onChange: state => { live = state; }, call: async (endpoint, args) => {
    if (endpoint === 'list') return { jobs: [job], hasMore: false };
    if (hold) { hold = false; return new Promise(resolve => { release = resolve; }); }
    return { events: [event(1)], nextSeq: 1, hasMore: false };
  } });
  controller.visible(true); await settle(); controller.automatic(false); hold = true;
  const read = controller.manualPage({ jobId, afterSeq: 1, mode: 'conversation' });
  const rejection = assert.rejects(read, { code: 'monitor/stale-read' });
  controller.mode('activity'); release({ events: [event(2)], nextSeq: 2, hasMore: false }); await rejection;
  assert.equal(live.views.conversation.cursor, 1); assert.equal(live.views.activity.cursor, 0);
  controller.dispose(); assert.equal(timers.pending.size, 0);
});

test('epoch changes invalidate text identity and restart scan before merging reused sequences', async () => {
  const timers = fakeTimers(); let live, epoch = 'a'; const calls = [];
  const controller = createController({ timers, onChange: state => { live = state; }, call: async (endpoint, args) => {
    if (endpoint === 'list') return { jobs: [job], hasMore: false };
    calls.push(args.afterSeq);
    return { events: [event(args.afterSeq === 0 ? 1 : 2, epoch)], nextSeq: args.afterSeq === 0 ? 1 : 2, hasMore: false, snapshotVersion: epoch };
  } });
  controller.visible(true); await settle(); epoch = 'b'; await controller.refresh();
  assert.deepEqual(calls, [0, 1, 0]); assert.equal(live.events.length, 1);
  assert.equal(live.events[0].payload.text, 'b'); assert.equal(live.windowVersion, 1);
  controller.dispose();
  const identical = mergeEventPage({ ...base(), events: [event(1)], cursor: 1, snapshotVersion: 'a' }, { reset: true, events: [event(1)], nextSeq: 1, snapshotVersion: 'b' });
  assert.equal(identical.windowVersion, 1);
});

test('conversation endpoint fails closed for accidental tool or private rows', async () => {
  for (const row of [tool(1), { ...event(1), visibility: 'private' }]) {
    let state; const controller = createController({ timers: fakeTimers(), onChange: value => { state = value; }, call: async endpoint => endpoint === 'list' ? { jobs: [job], hasMore: false } : { events: [row], nextSeq: 1, hasMore: false } });
    controller.visible(true); await settle();
    assert.equal(state.events.length, 0); assert.equal(state.error, 'monitor/invalid-page'); controller.dispose();
  }
});

test('final result pagination is independent, preserves truncation and supports unavailable reasons', async () => {
  let state; const calls = [];
  const reader = createTextController({ endpoint: 'result', jobId, onChange: value => { state = value; }, call: async (endpoint, args) => {
    calls.push({ endpoint, args });
    return { jobId, state: 'completed', available: true, text: args.offset ? 'def' : 'abc', nextOffset: args.offset + 3, hasMore: args.offset === 0, sourceTruncated: true };
  } });
  await reader.load(); await reader.load(); await reader.load();
  assert.equal(calls.length, 2); assert.equal(calls[0].endpoint, 'result'); assert.equal(Object.hasOwn(calls[0].args, 'seq'), false);
  assert.equal(calls[1].args.offset, 3); assert.equal(state.text, 'abcdef'); assert.equal(state.more, false); assert.equal(state.sourceTruncated, true); reader.dispose();
  for (const reason of ['unsupported', 'missing', 'not-completed']) {
    const unavailable = createTextController({ endpoint: 'result', jobId, onChange: value => { state = value; }, call: async () => ({ jobId, state: 'completed', available: false, text: '', nextOffset: 0, hasMore: false, sourceTruncated: false, reason }) });
    await unavailable.load(); assert.equal(state.available, false); assert.equal(state.text, ''); assert.equal(state.more, false);
    assert.equal(state.reason, reason === 'unsupported' ? 'unsupported' : 'unavailable'); unavailable.dispose();
  }
  assert.match(dictionaries.zh.resultUnsupported, /暂不支持/);
  assert.match(dictionaries.zh.resultUnavailable, /不代表/);
});

test('final result rejects wrong identity and incomplete/private result shapes; disposal ignores late response', async () => {
  const good = { jobId, state: 'completed', available: true, text: 'ok', nextOffset: 2, hasMore: false };
  for (const page of [{ ...good, jobId: 'other' }, { ...good, state: 'running' }, { ...good, available: false }, { ...good, available: undefined }]) {
    let state; const reader = createTextController({ endpoint: 'result', jobId, onChange: value => { state = value; }, call: async () => page });
    await reader.load(); assert.equal(state.text, ''); assert.equal(state.error, 'monitor/read-failed'); reader.dispose();
  }
  let state, release;
  const reader = createTextController({ endpoint: 'result', jobId, onChange: value => { state = value; }, call: () => new Promise(resolve => { release = resolve; }) });
  const pending = reader.load(); reader.dispose(); release(good); await pending; assert.equal(state.text, '');
});

test('final result stops at 16 MiB UTF-16 storage while keeping source truncation distinct', async () => {
  let state, calls = 0;
  const reader = createTextController({ endpoint: 'result', jobId, onChange: value => { state = value; }, call: async (_endpoint, args) => {
    calls++; return { jobId, state: 'completed', available: true, text: 'x'.repeat(args.limit), nextOffset: args.offset + args.limit, hasMore: true, sourceTruncated: false };
  } });
  for (let i = 0; i < 260; i++) await reader.load();
  assert.equal(calls, 256); assert.equal(state.text.length * 2, 16 * 1024 * 1024); assert.equal(state.bounded, true); assert.equal(state.sourceTruncated, false); reader.dispose();
});

test('source contracts preserve view-specific scroll and final panel does not overwrite conversation state', () => {
  assert.match(source, /positions = new Map\(\)/);
  assert.match(source, /this\.positions\.set\(previous\.viewKey, snapshot\)/);
  assert.match(source, /this\.positions\.get\(this\.props\.viewKey\)/);
  assert.match(source, /previous\.jobId !== this\.props\.jobId\) this\.positions\.clear\(\)/);
  assert.match(source, /h\('div', \{ hidden: showResult \}/);
  const final = source.slice(source.indexOf('function FinalResult('), source.indexOf('// Defined once at module scope:'));
  assert.match(final, /endpoint: 'result'/); assert.doesNotMatch(final, /manualPage|mergeEventPage|setReading|setReadCursor/);
});


test('conversation retains 1449 fragments across raw pages, and separately bounds 10000 fragments / 16 MiB', () => {
  const input = Array.from({ length: 1449 }, (_, i) => ({ ...event(i + 1, i === 0 ? 'request' : 'reply'), actor: { role: i === 0 ? 'user' : 'assistant' }, kind: i === 0 ? 'message.completed' : 'message.delta', messageId: i === 0 ? 'request' : 'reply' }));
  let view = base();
  for (let start = 0; start < input.length; start += 50) {
    const part = input.slice(start, start + 50);
    view = mergeEventPage(view, { events: part, nextSeq: part.at(-1).seq, hasMore: start + 50 < input.length }, 'conversation');
  }
  assert.equal(view.events.length, 1449); assert.equal(view.events[0].payload.text, 'request'); assert.equal(view.clipped, false);
  assert.equal(messages(view.events)[0].actor.role, 'user');
  const countBound = mergeEventPage(base(), { events: Array.from({ length: 10001 }, (_, i) => event(i + 1)), nextSeq: 10001 }, 'conversation');
  assert.equal(countBound.events.length, 10000); assert.equal(countBound.clipped, true);
  const textBound = mergeEventPage(base(), { events: Array.from({ length: 1025 }, (_, i) => event(i + 1, 'x'.repeat(8192))), nextSeq: 1025 }, 'conversation');
  assert.equal(textBound.events.length, 1024); assert.equal(textBound.clipped, true);
  assert.equal(textBound.events.reduce((sum, row) => sum + row.payload.text.length * 2, 0), 16 * 1024 * 1024);
});


test('1449 retained fragments fold to original request plus explicit completed answer', () => {
  const request = { ...event(1, 'original request'), actor: { role: 'user' } };
  const fragments = Array.from({ length: 1447 }, (_, i) => ({ ...event(i + 2, 'delta'), kind: 'message.delta', messageId: undefined }));
  const final = { ...event(1449, 'final answer'), messageId: `${jobId}:answer` };
  const view = mergeEventPage(base(), { events: [request, ...fragments, final], nextSeq: 6657, hasMore: false }, 'conversation');
  const rows = messages(view.events);
  assert.equal(rows.length, 2); assert.equal(rows[0].text, 'original request'); assert.equal(rows[1].text, 'final answer');
  assert.equal(rows[1].partial, false); assert.equal(view.clipped, false);
  assert.equal(messages(fragments).length, 1); assert.equal(messages(fragments)[0].text.length, 1447 * 5);
});

test('authoritative reset epoch requires only one bounded scan, not a redundant restart', async () => {
  let live, epoch = 'a', count = 0;
  const controller = createController({ timers: fakeTimers(), onChange: value => { live = value; }, call: async endpoint => {
    if (endpoint === 'list') return { jobs: [job], hasMore: false };
    count++; return { events: [event(1, epoch)], nextSeq: 1, hasMore: false, reset: true, snapshotVersion: epoch };
  } });
  controller.visible(true); await settle(); epoch = 'b'; await controller.refresh();
  assert.equal(count, 2); assert.equal(live.windowVersion, 1); assert.equal(live.events[0].payload.text, 'b'); controller.dispose();
});

test('open final panel always keeps return control even if listing loses the selected completed task', () => {
  assert.match(source, /\(showResult \|\| job\?\.state === 'completed'\) && h\('button'/);
  assert.match(source, /showResult \? `\$\{t\('backConversation'\)\} · \$\{t\(mode\)\}`/);
});


test('bounded 10000-row feedback and distinct-message folding use indexed identity without quadratic searches', () => {
  const events = Array.from({ length: 10000 }, (_, i) => event(i + 1));
  assert.equal(messages(events).length, 10000);
  assert.equal(manualPageFeedback({ events, cursor: 10000 }, { events, cursor: 10000 }), 'pageEmpty');
  const segments = [
    { ...event(1, 'a'), messageId: 'same', kind: 'message.delta', payload: { text: 'a', previewTruncated: true } },
    { ...event(2, 'b'), messageId: 'same', kind: 'message.delta' },
    { ...event(3, 'complete'), messageId: 'same' },
  ];
  const rows = messages(segments);
  assert.equal(rows[0].readingSeq, 1); assert.equal(rows[0].text, 'complete'); assert.equal(rows[1].readingSeq, 2);
  assert.doesNotMatch(source.slice(source.indexOf('function manualPageFeedback('), source.indexOf('function shouldFollowUpdate(')), /before\.events\.some/);
  assert.doesNotMatch(source.slice(source.indexOf('function messages('), source.indexOf('// Wire values')), /findIndex/);
});
