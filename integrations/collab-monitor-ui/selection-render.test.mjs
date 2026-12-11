import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { updateJobSelection, mergePage, visibleEvents } from './runtime.mjs';
import { filterJobs, timelineKey, timelineUpdate, selectionNotice, setText } from './app.mjs';

const old = Object.freeze({ jobId: 'old-id', cwd: 'C:\\work\\one', sourceBackend: 'antigravity', backend: 'dsh', session: 'same-session', state: 'failed', createdAt: '2026-12-11T06:00:00Z' });
const newer = Object.freeze({ ...old, jobId: 'independent-new-id', state: 'running', createdAt: '2026-12-11T07:00:00Z' });
const unrelated = Object.freeze({ ...newer, jobId: 'other-project', cwd: 'C:\\work\\two', createdAt: '2026-12-11T08:00:00Z' });
const snapshot = (state, jobs) => updateJobSelection(state, { type: 'snapshot' }, jobs);
const event = seq => ({ jobId: old.jobId, seq, visibility: 'public', kind: 'message.completed', actor: { role: 'user' }, payload: { text: `message ${seq}` }, occurredAt: '2026-12-11T06:00:00Z' });

test('default auto picks actual latest creation in full readable catalog, then scopes follow', () => {
  let state = snapshot({}, [old, unrelated, newer]);
  assert.equal(state.mode, 'auto'); assert.equal(state.selected, unrelated.jobId);
  state = snapshot({}, [old]);
  state = snapshot(state, [unrelated, newer, old]);
  assert.equal(state.selected, newer.jobId);
  assert.equal(old.state, 'failed'); assert.equal(newer.state, 'running');
  assert.equal(state.scopeJob.jobId, newer.jobId);
});

test('new host intent selects exact job once then auto follows same scope, replay never pins', () => {
  let state = updateJobSelection({}, { type: 'host', jobId: old.jobId });
  state = snapshot(state, [unrelated, newer, old]);
  assert.equal(state.selected, old.jobId); assert.equal(state.origin, 'host');
  state = updateJobSelection(state, { type: 'host', jobId: old.jobId });
  state = snapshot(state, [unrelated, newer, old]);
  assert.equal(state.selected, newer.jobId);
  state = snapshot(state, [unrelated, newer, old]);
  assert.equal(state.selected, newer.jobId, 'never cross scope just because another job is newer');
});

test('manual history is fixed until explicit auto; resuming changes mode copy even without a newer job', () => {
  let state = updateJobSelection({}, { type: 'manual', jobId: old.jobId }, [old, newer]);
  state = snapshot(state, [old, newer, unrelated]);
  assert.equal(state.mode, 'fixed'); assert.equal(state.selected, old.jobId);
  state = updateJobSelection(state, { type: 'auto' }, [old]);
  assert.equal(state.mode, 'auto'); assert.doesNotMatch(selectionNotice(state, [old]), /固定查看/);
  state = snapshot(state, [newer, old]);
  assert.equal(state.selected, newer.jobId);
});

test('upward reading suspends auto and pending host changes until explicit resume', () => {
  let state = snapshot({}, [old]);
  state = updateJobSelection(state, { type: 'reading' });
  state = snapshot(state, [old, newer]);
  assert.equal(state.selected, old.jobId); assert.equal(state.pendingJob, newer.jobId);
  assert.match(selectionNotice(state, [old, newer]), /正在阅读历史/);
  // Message follow is deliberately not a reducer action that clears suspension.
  state = snapshot(state, [old, newer]); assert.equal(state.suspended, true);
  state = updateJobSelection(state, { type: 'host', jobId: unrelated.jobId });
  state = snapshot(state, [old, newer, unrelated]);
  assert.equal(state.selected, old.jobId); assert.equal(state.requestedJob, unrelated.jobId);
  state = updateJobSelection(state, { type: 'auto' }, [old, newer, unrelated]);
  assert.equal(state.selected, unrelated.jobId); assert.equal(state.suspended, false);
});

test('running or unknown selection and incomplete provenance do not auto switch', () => {
  for (const replacement of [{ state: 'running' }, { state: 'unknown' }, { sourceBackend: undefined }, { cwd: undefined }, { backend: undefined }, { createdAt: undefined }]) {
    const before = { ...old, ...replacement };
    let state = snapshot({}, [before]);
    state = snapshot(state, [before, newer, unrelated]);
    assert.equal(state.selected, old.jobId);
  }
  let state = snapshot({}, [old]);
  state = snapshot(state, [newer]); // Partial catalog can use the last observed terminal scope.
  assert.equal(state.selected, newer.jobId);
});

test('missing host selection never silently falls back to full catalog', () => {
  const state = snapshot(updateJobSelection({}, { type: 'host', jobId: 'missing' }), [newer, unrelated]);
  assert.equal(state.selected, ''); assert.equal(state.requestedJob, 'missing');
});

test('search and active filter never change selection or conflate same session jobs', () => {
  assert.deepEqual(filterJobs([old, newer, unrelated], 'same-session one').map(job => job.jobId), [old.jobId, newer.jobId]);
  assert.deepEqual(filterJobs([old, newer, unrelated], '', 'active').map(job => job.jobId), [newer.jobId, unrelated.jobId]);
  assert.deepEqual(filterJobs([old, newer], 'independent-new-id'), [newer]);
  assert.deepEqual(filterJobs([old, newer], 'not found'), []);
});

test('new objects, empty pages and repeated snapshots leave timeline in same/no-mutation branch', () => {
  const rows = visibleEvents([event(1), event(2)]);
  const first = timelineUpdate('', rows);
  const merged = mergePage([event(1), event(2)], { events: [], nextSeq: 2, hasMore: false }, 2);
  assert.equal(timelineUpdate(first.signature, visibleEvents(merged.events)).action, 'same');
  assert.equal(timelineUpdate(first.signature, structuredClone(rows), { protectedReading: true }).action, 'same');
  let writes = 0;
  const textValue = { get textContent() { return 'unchanged'; }, set textContent(_) { writes++; } };
  setText(textValue, 'unchanged'); assert.equal(writes, 0);
});

test('reading freezes displayed 500-event window through append and trim; explicit resume applies current window', () => {
  const displayed = Array.from({ length: 500 }, (_, i) => event(i + 1));
  const oldRows = visibleEvents(displayed), before = timelineUpdate('', oldRows);
  const merged = mergePage(displayed, { events: [event(501), event(502)], nextSeq: 502, hasMore: false }, 500);
  assert.equal(merged.events.length, 500); assert.equal(merged.trimmed, 2);
  const next = timelineUpdate(before.signature, visibleEvents(merged.events), { protectedReading: true });
  assert.equal(next.action, 'defer');
  assert.equal(oldRows[0].seq, 1, 'frozen view anchor remains retained independently of live data window');
  assert.equal(timelineUpdate(before.signature, visibleEvents(merged.events), { protectedReading: true, force: true }).action, 'render');
});

test('corrected reset freezes while reading, independent job and tool identities cannot reuse cards', () => {
  const rows = visibleEvents([event(1)]), before = timelineUpdate('', rows);
  const reset = mergePage([event(1)], { reset: true, events: [{ ...event(1), payload: { text: 'corrected' } }], nextSeq: 1, hasMore: false }, 1);
  assert.equal(timelineUpdate(before.signature, visibleEvents(reset.events), { protectedReading: true }).action, 'defer');
  assert.notEqual(timelineKey(rows[0]), timelineKey({ ...rows[0], jobId: newer.jobId }));
  assert.equal(timelineKey({ jobId: 'a', toolCallId: 'call', seq: 1 }), timelineKey({ jobId: 'a', toolCallId: 'call', seq: 25 }));
  assert.notEqual(timelineKey({ jobId: 'a', toolCallId: 'call' }), timelineKey({ jobId: 'b', toolCallId: 'call' }));
});

test('source contract keeps keyed timeline, separate message/task controls, responsive cards and no select jobs', async () => {
  const app = await readFile(new URL('app.mjs', import.meta.url), 'utf8');
  const html = await readFile(new URL('template.html', import.meta.url), 'utf8');
  assert.doesNotMatch(app, /replaceChildren/);
  assert.match(app, /if \(action === 'same'\) return/);
  assert.match(app, /if \(node !== cursor\) container\.insertBefore/);
  assert.match(app, /selectionchange/);
  assert.doesNotMatch(html, /<select id="jobs"/);
  for (const id of ['job-search', 'job-filter', 'latest-job', 'fixed-job', 'job-scope']) assert.ok(html.includes(`id="${id}"`));
  assert.match(html, /@media\(max-width:620px\)/);
  assert.match(html, /overflow-anchor:none/);
  assert.match(html, /<details class="technical">/);
});
