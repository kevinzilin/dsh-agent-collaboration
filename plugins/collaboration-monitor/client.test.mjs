import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { toolActivities as mcpToolActivities, visibleEvents } from '../../integrations/collab-monitor-ui/runtime.mjs';
import { toolCardSummary } from '../../integrations/collab-monitor-ui/app.mjs';

const source = await readFile(new URL('./client.js', import.meta.url), 'utf8');
// Extract the real lexical helpers, not the module/React renderer. No DOM or React mock.
const pureSource = source.slice(source.indexOf('    const dictionaries ='), source.indexOf('    function FullText('));
const context = vm.createContext({ AbortController, setTimeout, clearTimeout });
vm.runInContext(`${pureSource}\nglobalThis.seams = { dictionaries, taskPresentation, filterJobs, mergeEventPage, createController, createTextController, messages, toolActivities, toolLabel, css };`, context);
const { dictionaries, taskPresentation, filterJobs, mergeEventPage, createController, createTextController, messages, toolActivities, toolLabel, css } = context.seams;
const t = key => dictionaries.zh[key];
const jobId = 'djob-11111111-1111-4111-8111-111111111111';
const job = { jobId, session: 'agy-fixture', backend: 'dsh', sourceBackend: 'antigravity', transport: 'desktop-bridge', state: 'completed' };
const event = (seq, text = `message-${seq}`) => ({ jobId, seq, kind: 'message.completed', messageId: `m-${seq}`, actor: { role: 'assistant', backend: 'dsh' }, payload: { text } });
const base = () => ({ events: [], cursor: 0, gap: false, clipped: false, windowVersion: 0 });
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
  assert.ok(source.includes('key: `${state.selected}:${state.windowVersion}:${row.seq}`'), 'reset must remount full text readers even when seq is reused');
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
