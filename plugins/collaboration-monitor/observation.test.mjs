import test from 'node:test';
import assert from 'node:assert/strict';
import * as shared from '../../integrations/collab-monitor-ui/runtime.mjs';
import { filterJobs, jobDirection } from '../../integrations/collab-monitor-ui/app.mjs';

const { observationNotice, observationPresentation, activityRows } = shared;

const jobId = 'djob-11111111-1111-4111-8111-111111111111';
const job = { jobId, session: 'agy-fixture', backend: 'dsh', sourceBackend: 'antigravity', transport: 'desktop-bridge', state: 'completed' };
const tool = (seq, kind = 'tool.updated', payload = {}, extra = {}) => ({ jobId, toolCallId: 'call-1', visibility: 'public', seq, kind, payload, occurredAt: `2026-12-11T00:00:${String(seq).padStart(2, '0')}Z`, ...extra });
const plain = value => JSON.parse(JSON.stringify(value));

test('DSH catalog search uses the recorded direction, transport and exact identifiers', () => {
  const codex = { ...job, sourceBackend: 'codex', transport: 'acp' };
  const reverse = { ...job, sourceBackend: 'codex', backend: 'antigravity', state: 'running' };
  const jobs = [job, codex, reverse];
  const original = plain(jobs);
  assert.equal(jobDirection(job), 'Antigravity → DSH');
  assert.equal(jobDirection(codex), 'Codex → DSH');
  assert.equal(jobDirection(reverse), 'Codex → Antigravity');
  assert.equal(jobDirection({ session: 'agy-project', backend: 'codex' }), '来源未记录 → Codex');
  assert.deepEqual(filterJobs(jobs, 'codex acp'), [codex]);
  assert.deepEqual(filterJobs(jobs, 'agy-fixture desktop-bridge djob-1111', 'complete'), [job]);
  assert.deepEqual(filterJobs(jobs, '', 'active'), [reverse]);
  assert.deepEqual(jobs, original);
});

test('both clients explain exact source loss and independent final evidence without inferring from state', () => {
  for (const [droppedEvents, characters] of [[482, 4910], [3078, 4146]]) {
    const details = { schemaVersion: 1, sourceGap: true, reasons: [{ code: 'EVENT_SINK_OVERFLOW', droppedEvents, deliveryUncertain: true }, { code: 'EVENT_SINK_OVERFLOW', droppedEvents }], final: { availability: 'independently_saved', sourceTruncated: false, characters } };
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

const timeoutDetails = { schemaVersion: 1, sourceGap: true, reasons: [{ code: 'EVENT_SINK_TIMEOUT', droppedEvents: null, deliveryUncertain: true }], final: { availability: 'independently_saved', sourceTruncated: false, characters: 38364 } };
test('both monitors localize only known failed outcomes; task errors never manufacture missing activity', () => {
  const cases = [
    ['PERMISSION_DENIED', /权限被拒绝/, /Permission denied/], ['PERMISSION_CANCELLED', /审批已取消/, /Approval cancelled/],
    ['WINDOWS_WORKSPACE_GRANT_DENIED', /Win32 5.*未启动/, /Win32 5.*did not start/],
    ['WORKSPACE_PROBE_FAILED', /工作区检查失败/, /Workspace check failed/],
    ['EXTERNAL_LAUNCH_UNAVAILABLE', /启动条件/, /launch prerequisites/],
    ['TOOL_FAILED_NO_ANSWER', /工具执行失败/, /A tool failed/], ['EMPTY_RESPONSE', /未返回最终回复/, /No final reply/],
    ['PROJECT_ACCESS_DENIED', /尚未授权或授权已过期/, /not granted or has expired/], ['PROJECT_ACCESS_UNSUPPORTED', /方向不支持/, /does not support/],
    ['CODEX_MODE_UNCONFIRMED', /未确认 Codex 本轮沙箱模式，未发送任务/, /sandbox mode.*No prompt was sent/],
  ];
  for (const language of ['zh', 'en']) {
    const show = (state, details, toolFailed = false) => {
      const result = observationPresentation(state, details, false, language, toolFailed);
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE_SENTINEL/);
      return result;
    };
    const base = { schemaVersion: 1, final: { availability: 'unavailable' }, reason: 'PRIVATE_SENTINEL', command: 'PRIVATE_SENTINEL' };
    const report = show('completed', { ...base, commandNotStarted:true, final:{availability:'independently_saved',sourceTruncated:false} });
    assert.equal(report.warning,true); assert.match(report.summary,/Win32 5/);
    assert.doesNotMatch(report.summary,/Task completed|任务已完成/);
    for (const state of ['cancelled','unknown']) {
      const partial = show(state, { ...base, commandNotStarted:true });
      assert.match(partial.summary,/Win32 5/);
      assert.doesNotMatch(partial.summary,/任务失败|任务已完成|Task (failed|completed)/);
    }
    for (const [failureCode, zh, en] of cases) {
      const details = { ...base, failureCode };
      const view = show('failed', details);
      assert.equal(view.warning, true); assert.match(view.summary, language === 'en' ? en : zh);
      assert.match(view.summary, language === 'en' ? /Check|Review/ : /请/);
      assert.ok(view.technical.includes(failureCode)); assert.ok(!view.summary.includes(failureCode));
      assert.doesNotMatch(view.summary + view.technical, /缺口|缺失|gap|missing/i);
      const gap = show('failed', { ...details, ...timeoutDetails, final: base.final });
      assert.ok(gap.technical.includes(failureCode)); assert.match(gap.technical, /EVENT_SINK_TIMEOUT/);
      for (const state of ['running', 'cancelled', undefined]) assert.equal(show(state, details).summary, '');
      const uncertain = show('unknown', details);
      assert.ok(uncertain.technical.includes(failureCode));
      assert.doesNotMatch(uncertain.summary, /任务失败|Task failed/i);
    }
    for (const failureCode of ['constructor', '__proto__', 'PRIVATE_SENTINEL', ['PERMISSION_DENIED'], 'PERMISSION_DENIED ']) {
      const safe = show('failed', { ...base, failureCode });
      assert.ok(safe.warning);
      assert.doesNotMatch(safe.summary + safe.technical, /PRIVATE_SENTINEL|constructor|__proto__|PERMISSION_DENIED|权限被拒绝|Permission denied/i);
    }
    const invalid = show('failed', { ...base, schemaVersion: 2, failureCode: 'PERMISSION_DENIED' });
    assert.ok(invalid.warning);
    assert.doesNotMatch(invalid.summary + invalid.technical, /PERMISSION_DENIED|权限被拒绝|Permission denied/i);
    const missing = show('completed', { ...base, failureCode: 'PERMISSION_DENIED' }, true);
    assert.match(missing.summary, /记录为已完成|Recorded as completed/); assert.match(missing.summary, /未保存|no nonblank/);
    assert.doesNotMatch(missing.summary + missing.technical, /拒绝|denied|PERMISSION|失败|failed/i);
    const saved = { ...base, final: timeoutDetails.final };
    const success = show('completed', saved, true);
    assert.equal(success.warning, false); assert.match(success.summary, /任务已完成|Task completed/);
    assert.match(success.summary, /当前显示的活动中有工具调用失败|displayed activity includes a tool failure/);
    assert.doesNotMatch(show('completed', saved).summary, /工具|tool/);
    assert.equal(show('completed', { schemaVersion: 1, final: { availability: 'unknown' } }, true).summary, '');
  }
});

test('both monitors separate task state and reply evidence from live activity', () => {
  for (const language of ['zh', 'en']) {
    const en = language === 'en';
    const show = (state, details = timeoutDetails, gap = false) => {
      const result = observationPresentation(state, details, gap, language);
      assert.doesNotMatch(result.summary, /EVENT_|UTF-16|超时|timeout|完整|complete reply|PRIVATE/);
      return result;
    };
    const view = show('completed');
    assert.equal(view.summary, en ? 'Task completed. Final reply saved.\nSome live activity may be missing.' : '任务已完成，最终回复已保存。\n部分实时记录可能缺失。');
    assert.equal(view.warning, false, 'do not style a confirmed successful result as a warning');
    assert.match(view.technical, /EVENT_SINK_TIMEOUT/); assert.match(view.technical, /38364/);
    const onlyTruncation = show('completed', { ...timeoutDetails, reasons: [{ code: 'SOURCE_TRUNCATED' }] }, true);
    assert.equal(onlyTruncation.warning, true);
    assert.doesNotMatch(onlyTruncation.summary, /实时记录|live activity/);
    assert.doesNotMatch(onlyTruncation.technical, /未标记截断|not marked truncated/);
    const empty = show('completed', { ...timeoutDetails, final: { ...timeoutDetails.final, characters: 0 } });
    assert.doesNotMatch(empty.summary + empty.technical, /已保存|已独立保存|未标记截断|reply (independently )?saved|not marked truncated/i);
    assert.match(view.technical, en ? /dropped count not recorded.*delivery uncertain/ : /丢弃数量未记录.*交付状态不确定/);
    for (const state of ['running', 'failed', 'unknown', 'cancelled', 'accepted', 'cancelling', undefined]) {
      assert.doesNotMatch(show(state).summary, /任务已完成|Task completed/);
    }
    for (const final of [undefined, { availability: 'unknown' }, { availability: 'unavailable' }, { availability: 'PRIVATE', sourceTruncated: false }]) {
      assert.doesNotMatch(show('completed', { ...timeoutDetails, final }).summary, /已保存|reply saved/i);
    }
    const truncated = show('completed', { ...timeoutDetails, final: { ...timeoutDetails.final, sourceTruncated: true } });
    assert.match(truncated.summary, /截断|truncated/); assert.doesNotMatch(truncated.summary, /已保存|reply saved/i);
    const unknown = show('completed', { ...timeoutDetails, final: { ...timeoutDetails.final, sourceTruncated: null } });
    assert.match(unknown.summary, /截断情况未知|truncation unknown/);
    assert.equal(show('completed', { ...timeoutDetails, schemaVersion: 9 }).summary, '');
    assert.match(show('unknown', null, true).summary, /实时记录|live activity/);
    assert.equal(show('completed', { schemaVersion: 1, final: timeoutDetails.final }).warning, false);
    assert.doesNotMatch(show('completed', { schemaVersion: 1, snapshotRetention: true }).summary, /实时记录|live activity/);
  }
  assert.equal(filterJobs([{ ...job, observationDetails: timeoutDetails }, job], '', 'attention').length, 1);
  assert.equal(filterJobs([{ ...job, state:'completed', observationDetails:{schemaVersion:1,commandNotStarted:true} }, job], '', 'attention').length, 1);
});

const checkedJob = (status, checkedAt, patch = {}, fields = {}) => ({
  jobId: status, cwd: '/project', state: 'completed', backend: 'dsh', transport: 'acp', ...patch,
  observationDetails: { schemaVersion: 1, workspaceHealth: { status, checkedAt, ...fields } },
});
test('both read-only monitors show bilingual historical evidence, not task outcome or raw input', () => {
  for (const language of ['zh', 'en']) {
    const copy = shared.healthCopy(language);
    assert.match(copy.scope, /不代表实时或全局最新|Not live or global/);
    for (const status of ['healthy', 'permission-blocked', 'runtime-error', 'unknown', 'unchecked', 'not-applicable', 'stale']) {
      const item = checkedJob(status, '2026-01-01T02:00:00Z', {}, { cached: true, code: 'PRIVATE', command: 'PRIVATE', promptSubmitted: false });
      const snapshot = shared.workspaceSnapshot(item);
      const text = shared.healthText(snapshot, copy, 'dsh');
      assert.equal(text.title, `${copy[status]} · ${copy.cached}`);
      assert.equal(text.evidence, copy.notSubmitted);
      assert.doesNotMatch(JSON.stringify({ snapshot, text }), /PRIVATE/);
      assert.equal(snapshot.fault, ['permission-blocked', 'runtime-error'].includes(status));
      if (status === 'permission-blocked') {
        assert.match(text.guide, /Windows/); assert.match(text.guide, /collab_check_workspace/);
        assert.match(text.guide, /已授权且空闲|authorized, idle/); assert.match(text.guide, /并非只读|not read-only/);
      }
    }
    const ext = checkedJob('unchecked', undefined, { backend: 'codex' }, { code: 'EXTERNAL_PROBE_UNAVAILABLE', promptSubmitted: true });
    const text = shared.healthText(shared.workspaceSnapshot(ext), copy, ext.backend);
    assert.equal(text.title, copy.external); assert.ok(text.evidence.includes(copy.submitted));
    assert.match(text.guide, /仅核实启动条件|launch prerequisites only/);
    assert.doesNotMatch(text.guide, /Windows|沙箱|sandbox/);
  }
});

test('both loaded catalogs group exact directory and executor by check time only; selection data stays untouched', () => {
  const later = '2026-12-21T01:02:03.456Z';
  const first = checkedJob('permission-blocked', '2026-12-21T09:02:02+08:00', { updatedAt: '2027-01-01T00:00:00Z' });
  const last = checkedJob('healthy', later, { createdAt: '2026-01-01T00:00:00Z' });
  const jobs = [first, checkedJob('healthy', later, { jobId: 'cached' }, { cached: true }), last,
    checkedJob('runtime-error', later, { backend: 'antigravity' }, { code: 'EXTERNAL_LAUNCH_UNAVAILABLE' }),
    checkedJob('unchecked', later, { backend: 'codex' }, { code: 'EXTERNAL_PROBE_UNAVAILABLE' }),
    checkedJob('unknown', later, { cwd: '/Project' }), checkedJob('runtime-error', undefined),
    checkedJob('healthy', later, { cwd: '' }), checkedJob('healthy', later, { transport: 'desktop-bridge', cwd: '(DSH owner-paired session)' }),
    checkedJob('healthy', later, { backend: 'other' }), checkedJob('healthy', later, { metadataOnly: true, cwd: '/hidden' })];
  const before = JSON.stringify(jobs);
  const checks = Array.from(shared.workspaceChecks(jobs));
  assert.deepEqual(checks.map(row => row.job.jobId), ['runtime-error', 'healthy', 'unchecked', 'unknown']);
  assert.equal(checks[1].job, last); assert.equal(checks[0].snapshot.guidance, 'launch');
  assert.equal(shared.workspaceSnapshot(first).status, 'permission-blocked');
  for (const time of [undefined, 42, 'not-a-date', '2026-02-29T01:02:03Z', '2026-12-21', '2026-12-21T01:02:03']) {
    assert.equal(shared.workspaceChecks([checkedJob('runtime-error', time)]).length, 0);
  }
  assert.deepEqual(Array.from(filterJobs(jobs, '', 'faults'), item => item.jobId), ['permission-blocked', 'runtime-error', 'runtime-error']);
  assert.equal(filterJobs(jobs, 'antigravity', 'faults').length, 1);
  assert.equal(filterJobs(jobs, '', 'attention').length, 3);
  assert.equal(JSON.stringify(jobs), before);
});

test('missing, legacy, metadata-only and malformed observations cannot manufacture a health or submission claim', () => {
  const check = checkedJob('healthy', '2026-12-21T01:02:03Z', {}, { promptSubmitted: true });
  for (const item of [{ state: 'completed' }, { state: 'failed', observationDetails: { schemaVersion: 1, failureCode: 'WINDOWS_WORKSPACE_GRANT_DENIED' } },
    { ...check, metadataOnly: true }, { ...check, observationDetails: { ...check.observationDetails, schemaVersion: 2 } }, checkedJob('__proto__', '2026-12-21T01:02:03Z')]) {
    const snapshot = shared.workspaceSnapshot(item);
    assert.equal(snapshot.status, 'unrecorded'); assert.equal(snapshot.promptSubmitted, undefined);
    assert.equal(snapshot.checkedAt, ''); assert.equal(snapshot.fault, false);
  }
  assert.equal(shared.workspaceSnapshot({ metadataOnly: true }, check.observationDetails).status, 'unrecorded');
  assert.equal(shared.workspaceSnapshot({}, check.observationDetails).status, 'healthy');
});

test(`repeated updates fold once with evidenced counts and terminal latch`, () => {
  const events = [tool(1, 'tool.started', { toolKind: 'execute', status: 'in_progress' }), tool(2), tool(3, 'tool.updated', { exitCode: 0 }), tool(4, 'tool.completed'), tool(5, 'tool.updated', { status: 'in_progress' }), tool(6, 'tool.failed')];
  const before = plain(events), rows = activityRows([...events, events[4]]), row = rows[0];
  assert.equal(rows.length, 1); assert.equal(row.eventCount, 6); assert.equal(row.updateCount, 3);
  assert.equal(row.payload.status, 'completed'); assert.equal(row.payload.toolKind, 'execute'); assert.equal(row.payload.exitCode, 0);
  assert.equal(row.durationMs, 3000); assert.equal(row.completedAt, events[3].occurredAt);
  assert.equal(row.lateCount, 2); assert.equal(row.updates[4].late, true); assert.equal(row.updates[5].late, true);
  assert.deepEqual(events, before);
  assert.equal(activityRows(events.slice(0, 3))[0].payload.status, 'in_progress');
});
test(`missing and cross-job IDs are never guessed or coalesced`, () => {
  const rows = activityRows([tool(1), tool(2, 'tool.updated', {}, { jobId: 'another-job' }), tool(3, 'tool.updated', {}, { toolCallId: undefined }), tool(4, 'tool.updated', {}, { toolCallId: undefined }), tool(5, 'tool.updated', {}, { jobId: undefined }), tool(6, 'tool.updated', {}, { jobId: undefined })]);
  assert.equal(rows.length, 6); assert.equal(rows[0].payload.status, undefined);
});
test(`duration needs explicit valid start/end instants, not inferred update timing`, () => {
  for (const time of ['', 'invalid', '2026-12-11', '2026-02-30T00:00:01Z', '2026-12-11T25:00:01Z', '2026-12-11T00:00:01']) {
    assert.equal(activityRows([tool(1, 'tool.started', {}, { occurredAt: time }), tool(2, 'tool.completed')])[0].durationMs, null);
  }
  assert.equal(activityRows([tool(1), tool(2, 'tool.completed')])[0].durationMs, null);
  assert.equal(activityRows([tool(2, 'tool.started'), tool(1, 'tool.completed')])[0].durationMs, null);
  assert.equal(activityRows([tool(1, 'tool.completed'), tool(2, 'tool.started')])[0].durationMs, null);
  assert.equal(activityRows([tool(1, 'tool.started'), tool(2, 'tool.updated', { status: 'cancelled' }), tool(3, 'tool.updated', { status: 'in_progress' })])[0].payload.status, 'cancelled');
  assert.equal(activityRows([tool(1, 'tool.failed', { status: 'in_progress' }), tool(2)])[0].payload.status, 'failed');
});
test(`only safe tool projection survives, privacy and retention remain separate`, () => {
  const payload = { toolKind: 'execute', status: 'completed', exitCode: 0, title: 'SECRET', arguments: 'SECRET', output: 'SECRET', raw: 'SECRET', metadata: 'SECRET', reason: 'SECRET', text: 'SECRET', privateReasoning: 'SECRET' };
  const events = [tool(1, 'tool.updated', payload), tool(2, 'tool.updated', payload, { visibility: 'private' }), tool(3, 'private.reasoning', payload), tool(4, 'tool.updated', { toolKind: 'SECRET', status: 'SECRET' })];
  const rows = activityRows(events); assert.equal(rows[0].eventCount, 2); assert.equal(rows[0].lateCount, 1);
  assert.doesNotMatch(JSON.stringify(rows), /SECRET/);
  assert.equal(activityRows([tool(2), tool(3)])[0].eventCount, 2);
  assert.equal(activityRows([tool(2), tool(3)])[0].durationMs, null);
});

test('coalesced counts include this update once without adding events, duplicating IDs or changing terminal state', () => {
  const events = [tool(1, 'tool.started', { updateCount: 18 }), tool(2, 'tool.updated', { updateCount: 256 }), tool(3, 'tool.completed'), tool(4, 'tool.updated', { updateCount: 2, status: 'in_progress' })];
  events.push(events[1]);
  for (const count of [0, 1, 257, 1.3, -1, '2', null]) events.push(tool(events.length + 1, 'tool.updated', { updateCount: count }));
  const [row] = activityRows(events);
  assert.equal(row.eventCount, 11); assert.equal(row.updateCount, 265); assert.equal(row.lateCount, 8);
  assert.equal(row.payload.status, 'completed'); assert.equal(row.updates[1].updateCount, 256);
});
