import test from 'node:test';
import assert from 'node:assert/strict';
import { updateJobSelection, activityRows, observationGap, observationPresentation } from './runtime.mjs';
import { mergeEventPage, emptyView } from './history.mjs';
import { renderHtml } from './resources.mjs';
import { runInNewContext } from 'node:vm';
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

test('desktop bridge display paths cannot trigger automatic project follow or newer-job hints', () => {
  const first = { ...old, transport: 'desktop-bridge', cwd: 'display only' };
  const second = { ...newer, transport: 'desktop-bridge', cwd: first.cwd, session: 'unrelated-session' };
  for (const [from, to] of [[first, second], [{ ...first, transport: 'acp' }, second], [first, { ...second, transport: 'acp' }]]) {
    const state = snapshot(snapshot({}, [from]), [from, to]);
    assert.equal(state.selected, from.jobId);
    assert.equal(state.pendingJob, '');
    assert.doesNotMatch(selectionNotice(state, [from, to]), /有新任务/);
    const requested = updateJobSelection(state, { type: 'host', jobId: to.jobId });
    assert.equal(snapshot(requested, [from, to]).selected, to.jobId);
  }
});

test('new host intent selects exact job once then auto follows same scope, replay never pins', () => {
  let state = updateJobSelection({}, { type: 'host', jobId: old.jobId });
  state = snapshot(state, [unrelated, newer, old]);
  assert.equal(state.selected, old.jobId); assert.equal(state.origin, 'host');
  state = updateJobSelection(state, { type: 'host', jobId: old.jobId });
  state = snapshot(state, [unrelated, newer, old]);
  assert.equal(state.selected, old.jobId, 'unchanged snapshots preserve a historical link');
  const fresh = {...newer, jobId:'fresh', createdAt:'2026-12-11T07:30:00Z'};
  state = snapshot(state, [unrelated, fresh, newer, old]);
  assert.equal(state.selected, fresh.jobId, 'follow newly arrived work only in the same scope');
});

test('manual selection survives replay and follows new arrivals unless explicitly pinned', () => {
  let state = updateJobSelection({}, { type: 'manual', jobId: old.jobId }, [old, newer]);
  state = snapshot(state, [old, newer, unrelated]);
  assert.equal(state.mode, 'auto'); assert.equal(state.selected, old.jobId);
  const fresh = {...newer, jobId:'fresh', createdAt:'2026-12-11T07:30:00Z'};
  assert.equal(snapshot(state,[fresh,newer,old]).selected, fresh.jobId);
  state = updateJobSelection(state, { type: 'fixed' });
  assert.equal(snapshot(state,[fresh,newer,old]).selected, old.jobId);
  assert.match(selectionNotice(state, [old]), /已固定/);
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

test('newer live work supersedes live or unknown selections only with matching provenance', () => {
  for (const status of ['accepted','running','cancelling','unknown']) {
    const before = { ...old, state:status };
    const state = snapshot(snapshot({}, [before]), [before, newer, unrelated]);
    assert.equal(state.selected, newer.jobId);
  }
  for (const replacement of [{ sourceBackend: undefined }, { cwd: undefined }, { backend: undefined }, { createdAt: undefined }]) {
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
  const first = { ...emptyView(), events:[event(1),event(2)], cursor:2, loaded:true };
  for(const events of [[],structuredClone(first.events)]) {
    const merged = mergeEventPage(first, {events,nextSeq:2,hasMore:false,reset:!!events.length});
    assert.equal(merged.events,first.events);
    assert.equal(timelineUpdate(first, first, {protectedReading:true}),'same');
  }
  let writes = 0;
  const textValue = { get textContent() { return 'unchanged'; }, set textContent(_) { writes++; } };
  setText(textValue, 'unchanged'); assert.equal(writes, 0);
});

test('reading freezes displayed 500-event window through append and trim; explicit resume applies current window', () => {
  const displayed = Array.from({ length: 500 }, (_, i) => event(i + 1));
  const before = { ...emptyView(),events:displayed,cursor:500,loaded:true };
  const merged = mergeEventPage(before, {events:[event(501),event(502)],nextSeq:502,hasMore:false});
  assert.equal(merged.events.length,500); assert.equal(merged.clipped,true);
  assert.equal(timelineUpdate(before,merged,{protectedReading:true}),'defer');
  assert.equal(before.events[0].seq,1);
  assert.equal(timelineUpdate(before,merged,{protectedReading:true,force:true}),'render');
});

test('corrected reset freezes while reading, independent job and tool identities cannot reuse cards', () => {
  const before={...emptyView(),events:[event(1)],cursor:1,loaded:true};
  const reset=mergeEventPage(before,{reset:true,events:[{...event(1),payload:{text:'corrected'}}],nextSeq:1,hasMore:false});
  assert.equal(timelineUpdate(before,reset,{protectedReading:true}),'defer');
  const tool = { ...event(2), kind: 'tool.started', toolCallId: 'call' };
  const [status, call, other] = activityRows([
    { ...event(1), kind: 'job.running' }, tool, { ...tool, jobId: newer.jobId },
  ]);
  assert.notEqual(timelineKey(status), timelineKey({ ...status, jobId: newer.jobId }));
  assert.equal(timelineKey(call), timelineKey({ ...call, seq: 25 }));
  assert.notEqual(timelineKey(call), timelineKey(other));
});

test('inline app links its notice helpers, holds a focused disclosure, then resets it only on selection', async () => {
  const html = await renderHtml();
  const script = html.split('<script type="module">')[1].split('</script>')[0];
  const helpers = runInNewContext(script.replace(/startMonitor\(\);\s*$/, '({ observationPresentation, observationGap, catalogNotice })'));
  const details = { schemaVersion: 1, sourceGap: true, reasons: [{ code: 'EVENT_SINK_TIMEOUT', deliveryUncertain: true }], final: { availability: 'independently_saved', characters: 38364, sourceTruncated: false } };
  const page = mergeEventPage(emptyView(), { events: [], nextSeq: 0, hasMore: false, observationDetails: details });
  assert.equal(page.gap, true);
  const gap = helpers.observationGap(false, null, page);
  const view = helpers.observationPresentation('completed', details, gap);
  assert.equal(view.summary, '任务已完成，最终回复已保存。\n部分实时记录可能缺失。');
  assert.match(view.technical, /EVENT_SINK_TIMEOUT.*丢弃数量未记录.*交付状态不确定/);
  assert.match(view.technical, /38364/);
  assert.match(helpers.catalogNotice({ partial: true, hasMore: true, count: 50 }), /目录不完整[\s\S]*最新 50 项/);
  assert.equal(observationGap(gap, {}, {}, true), false);
  assert.equal(observationPresentation('running', null, false).summary, '');
  let state = snapshot({}, [{ ...old, state: 'completed', observationDetails: details }]);
  state = snapshot(updateJobSelection(state, { type: 'reading' }), [old, newer]);
  assert.equal(state.selected, old.jobId);
  assert.equal(updateJobSelection(state, { type: 'auto' }, [old, newer]).selected, newer.jobId);
  assert.match(script, /'focusin'.*'SUMMARY'.*suspend\(\)/);
  assert.match(script, /setText\(explanation,evidence\.explanation/);
  assert.doesNotMatch(script, /notice\.open\s*=\s*false/);
});

test('inline health UI links the mirrored fold, localizes explanatory text, and adds no tool calls', async () => {
  const html = await renderHtml();
  const script = html.split('<script type="module">')[1].split('</script>')[0];
  const api = runInNewContext(script.replace(/startMonitor\(\);\s*$/, '({ workspaceSnapshot, workspaceChecks, healthText, healthCopy, READ_TOOLS })'));
  assert.deepEqual(Array.from(api.READ_TOOLS), ['collab_app_snapshot', 'collab_app_events']);
  const job = { ...old, observationDetails: { schemaVersion: 1, workspaceHealth: { status: 'permission-blocked', checkedAt: old.createdAt, promptSubmitted: false } } };
  const [row] = api.workspaceChecks([job, newer]);
  assert.equal(row.job.jobId, old.jobId);
  const copy = api.healthCopy('en');
  const text = api.healthText(api.workspaceSnapshot(row.job), copy, job.backend);
  assert.match(text.guide, /collab_check_workspace.*not read-only/);
  assert.equal(text.evidence, 'Prompt not submitted');
  assert.match(script, /setLanguage\(context\.locale\)/);
  assert.match(script, /inspect\(job\.jobId\)/);
  assert.doesNotMatch(script, /callTool\(['"]collab_check_workspace/);
});

test('source contract keeps keyed timeline, separate message/task controls, responsive cards and no select jobs', async () => {
  const app = await renderHtml();
  assert.match(app, /if \(node !== cursor\) container\.insertBefore/);
  assert.match(app, /selectionchange/);
  assert.match(app, /p\.reading\|\|p\.paused/);
  assert.match(app, /@container \(max-width:409px\)/);
  assert.match(app, /overflow-anchor:none/);
  assert.match(app, /'tools',receipt,raw,pause,pin/);
  assert.doesNotMatch(app, /<select id="jobs"/);
});
