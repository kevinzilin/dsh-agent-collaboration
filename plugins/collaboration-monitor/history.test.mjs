import test from 'node:test';
import assert from 'node:assert/strict';
import { createTextController, emptyView, localTime, mergeEventPage, messages, readHistory, reuseRecords } from '../../integrations/collab-monitor-ui/history.mjs';

test('anonymous completion supersedes its partials without absorbing later messages', () => {
  const anonymous = (seq, text, kind) => ({ ...event(seq, text), messageId: undefined, kind });
  const rows = messages([
    anonymous(1, 'first', 'message.delta'),
    { ...anonymous(2, 'preview', 'message.delta'), payload: { text: 'preview', previewTruncated: true } },
    anonymous(3, 'complete', 'message.completed'),
    anonymous(4, 'another', 'message.completed'),
    anonymous(5, 'later', 'message.delta'),
  ]);
  assert.deepEqual(rows.map(row => [row.readingSeq, row.text]), [[1, 'complete'], [4, 'another'], [5, 'later']]);
});

const jobId = 'djob-11111111-1111-4111-8111-111111111111';
const job = { jobId, session: 'agy-fixture', backend: 'dsh', sourceBackend: 'antigravity', transport: 'desktop-bridge', state: 'completed' };
const event = (seq, text = `message-${seq}`) => ({ jobId, seq, visibility: 'public', kind: 'message.completed', messageId: `m-${seq}`, actor: { role: 'assistant', backend: 'dsh' }, payload: { text } });
const base = emptyView;
const fakeTimers = () => { const pending = new Map(); let id = 0; return { pending, setTimeout(fn, ms) { pending.set(++id, { fn, ms }); return id; }, clearTimeout(key) { pending.delete(key); } }; };
const plain = value => JSON.parse(JSON.stringify(value));

test('a raw cursor can advance across an empty, scan-limited conversation page', async () => {
  const held = { ...base(), events: [event(1)], cursor: 1 };
  const abort = new AbortController();
  const page = await readHistory(async (args, signal) => {
    assert.deepEqual(args, { jobId, afterSeq: 1, limit: 50 });
    assert.equal(signal, abort.signal);
    return { events: [], nextSeq: 10001, hasMore: true, scanned: 10000, scanLimited: true };
  }, jobId, held, 'conversation', abort.signal);
  const next = mergeEventPage(held, page, 'conversation');
  assert.equal(next.events, held.events);
  assert.equal(next.cursor, 10001);
  assert.equal(next.hasMore, true);
  assert.equal(next.scanLimited, true);
  assert.equal(next.scanned, 10000);
});

test('a rewritten snapshot restarts once from zero unless the page already reset', async () => {
  const previous = { ...base(), cursor: 8, events: [event(1), event(8)], snapshotVersion: 1 };
  for (const reset of [true, false]) {
    const requests = [];
    const page = await readHistory(async ({ afterSeq }) => {
      requests.push(afterSeq);
      const seq = reset || !afterSeq ? 1 : afterSeq + 1;
      return { events: [event(seq)], nextSeq: seq, hasMore: false, snapshotVersion: 2, reset };
    }, jobId, previous, 'conversation');
    assert.deepEqual(requests, reset ? [8] : [8, 0]);
    assert.equal(page.reset, true);
    const next = mergeEventPage(previous, page, 'conversation');
    assert.equal(next.events.length, 1);
    assert.equal(next.windowVersion, 1);
    assert.equal(next.snapshotVersion, 2);
    assert.equal(next.gap, false);
  }
  const changed = async ({ afterSeq }) => ({
    events: [], nextSeq: afterSeq, hasMore: false, snapshotVersion: afterSeq ? 2 : 3,
  });
  await assert.rejects(readHistory(changed, jobId, previous, 'activity'), { code: 'monitor/stale-read' });
});

test('history rejects private, wrong-task and invalid cursor pages before merging', async () => {
  const page = { events: [event(3)], nextSeq: 3, hasMore: false };
  const view = { ...base(), cursor: 2 };
  const cases = [
    { jobId: 'other' }, { events: [{ ...event(3), jobId: 'other' }] },
    { events: [{ ...event(3), visibility: 'private' }] }, { events: [event(2)] },
    { events: [event(3), event(3)] }, { events: [event(4)] }, { events: [event(2.5)] },
    { events: [], nextSeq: 1 }, { events: [], nextSeq: 2, hasMore: true },
    { events: Array.from({ length: 51 }, (_, i) => event(i + 3)), nextSeq: 53 },
  ];
  for (const mode of ['conversation', 'activity']) {
    for (const patch of cases) {
      await assert.rejects(readHistory(async () => ({ ...page, ...patch }), jobId, view, mode), { code: 'monitor/invalid-page' });
    }
  }
  const toolPage = async () => ({ ...page, events: [{ ...event(3), kind: 'tool.started' }] });
  await assert.rejects(readHistory(toolPage, jobId, view, 'conversation'), { code: 'monitor/invalid-page' });
  assert.equal((await readHistory(toolPage, jobId, view, 'activity')).events.length, 1);
});

test('an aborted history read cannot trigger an epoch reload or publish a late page', async () => {
  const abort = new AbortController();
  let calls = 0;
  const load = async () => {
    calls++;
    abort.abort();
    return { nextSeq: 3, events: [], hasMore: false, snapshotVersion: 2 };
  };
  await assert.rejects(readHistory(load, jobId, { cursor: 3, snapshotVersion: 1 }, 'activity', abort.signal), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('a shared message ID cannot replace the initiating user text with a reply', () => {
  const request = { ...event(1, 'request'), actor: { role: 'user' } };
  const delta = { ...event(2, 'partial'), messageId: request.messageId, kind: 'message.delta' };
  const final = { ...event(3, 'answer'), messageId: request.messageId };
  assert.deepEqual(messages([request, delta, final]).map(row => [row.actor.role, row.text]), [
    ['user', 'request'], ['assistant', 'answer'],
  ]);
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

test('message segments have unique stable identities and completed replacement retains group identity', () => {
  const first = { ...event(1), kind: 'message.delta', messageId: 'shared' };
  const second = { ...event(2), kind: 'message.delta', messageId: 'shared', payload: { text: 'second', previewTruncated: true } };
  assert.deepEqual(Array.from(messages([first, second]), row => row.readingSeq), [1, 2]);
  const complete = { ...event(3), messageId: 'shared' };
  assert.equal(messages([first, complete])[0].readingSeq, 1);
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
    assert.equal(state.sourceTruncated, null);
    assert.equal(state.reason, reason === 'unsupported' ? 'unsupported' : 'unavailable'); unavailable.dispose();
  }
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

test('10,000 distinct messages keep their identities while completed segments retain the original anchor', () => {
  const events = Array.from({ length: 10000 }, (_, i) => event(i + 1));
  assert.equal(messages(events).length, 10000);
  const segments = [
    { ...event(1, 'a'), messageId: 'same', kind: 'message.delta', payload: { text: 'a', previewTruncated: true } },
    { ...event(2, 'b'), messageId: 'same', kind: 'message.delta' },
    { ...event(3, 'complete'), messageId: 'same' },
  ];
  assert.deepEqual(messages(segments.slice(0, 2)).map(row => [row.readingSeq, row.text]), [[1, 'a'], [2, 'b']]);
  const rows = messages(segments);
  assert.deepEqual(rows.map(row => [row.readingSeq, row.seq, row.text]), [[1, 3, 'complete']]);
});

test('completion replaces all segments of its stream and preserves user, other streams and completed messages', () => {
  const events = [
    { ...event(1, 'request'), actor: { role: 'user' }, messageId: 'same' },
    { ...event(2, 'begin'), kind: 'message.started', messageId: 'same' },
    { ...event(3, 'side stream'), kind: 'message.delta', messageId: 'other' },
    { ...event(4, 'end'), kind: 'message.delta', messageId: 'same' },
    { ...event(5, 'complete'), messageId: 'same' },
    { ...event(6, 'corrected'), kind: 'message.corrected', messageId: 'same' },
  ];
  const rows = messages(events);
  assert.deepEqual(rows.map(row => [row.readingSeq, row.text]), [[1, 'request'], [2, 'corrected'], [3, 'side stream']]);
  const answer = { ...event(7, 'answer'), messageId: `${jobId}:answer` };
  assert.deepEqual(messages([...events, answer]).map(row => row.text), ['request', 'corrected', 'answer']);
});

test('local time uses Intl 24-hour seconds with explicit UTC and Shanghai day boundaries', () => {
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

test('missing, ambiguous and invalid times stay unknown instead of epoch or normalized dates', () => {
  for (const value of [undefined, null, '', ' ', 0, false, {}, 'not-a-date', '0', '2026-12-11', '2026-12-11T10:00:00', '2026-02-29T00:00:00Z', '2026-04-31T00:00:00Z', '2026-00-01T00:00:00Z', '2026-12-11T24:00:00Z', '2026-12-11T10:60:00Z', '2026-12-11T10:00:60Z', '2026-12-11T10:00:00+25:00']) {
    const result = localTime(value, '未知', 'Asia/Shanghai');
    assert.equal(result.text, '未知', `unexpected valid time: ${String(value)}`);
    assert.equal(result.dateTime, undefined);
    assert.equal(result.title, undefined);
  }
  assert.equal(localTime('2026-12-11T00:00:00Z', '未知', 'Invalid/Zone').text, '未知');
});
