import { projectHintKey } from '../collab-core/monitor-project.mjs';
import { taskDiagnostic, blockedCommandNotice } from './diagnostics.mjs';
export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const safeText = value => typeof value === 'string' ? value : '';
export const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

export function normalizeJobs(data) {
  if (!isObject(data) || !Array.isArray(data.jobs)) throw new Error('snapshot 缺少 jobs 数组');
  const seen = new Set();
  return data.jobs.filter(job => {
    if (!isObject(job) || typeof job.jobId !== 'string' || !job.jobId || seen.has(job.jobId)) return false;
    seen.add(job.jobId); return true;
  });
}
// Host input defines an explicit starting job/scope, not a perpetual pin.
// Identical notifications are replays: the protocol has no invocation identity.
export function updateJobSelection(state = {}, action, jobs = []) {
  const next = { selected: '', requestedJob: '', lastHostJob: '', origin: 'initial', mode: 'auto', suspended: false, pendingJob: '', scopeJob: null, ...state };
  const choose = (job, origin) => {
    next.selected = job.jobId; next.scopeJob = job; next.origin = origin; next.pendingJob = '';
  };
  if (action.type === 'host') {
    const jobId = safeText(action.jobId);
    if (jobId === next.lastHostJob) return next;
    next.lastHostJob = jobId; next.requestedJob = jobId;
    if (jobId) next.mode = 'auto';
  } else if (action.type === 'manual') {
    const jobId = safeText(action.jobId);
    choose(jobs.find(job => job.jobId === jobId) || { jobId }, 'manual');
    next.requestedJob = ''; next.mode = 'fixed'; next.suspended = false;
  } else if (action.type === 'fixed') {
    next.mode = 'fixed'; next.requestedJob = ''; next.pendingJob = ''; next.origin = 'manual';
  } else if (action.type === 'reading') {
    // Returning to the message bottom does NOT implicitly resume task switching.
    next.suspended = true;
  } else if (action.type === 'auto') {
    next.mode = 'auto'; next.suspended = false; next.origin = 'auto';
  }
  if (action.type === 'snapshot' || (action.type === 'auto' && !action.paused)) {
    const current = jobs.find(job => job.jobId === next.selected);
    if (current) next.scopeJob = current;
    if (next.requestedJob) {
      const requested = jobs.find(job => job.jobId === next.requestedJob);
      if (requested && !next.suspended) {
        choose(requested, 'host');
        next.requestedJob = '';
        // Replaying the catalog must not immediately undo a historical link.
        next.followAfter = jobCreatedTime(latestJob([requested, ...sameScopeJobs(jobs, requested)]));
      }
      else next.pendingJob = requested?.jobId || '';
      return next; // Never fall back to a different project while awaiting host intent.
    }
    if (!next.selected) {
      const initial = preferredJob(jobs) || jobs[0];
      if (initial) choose(initial, 'initial');
    } else {
      // Keep the last known scope even if a partial catalog omits the selected job.
      const target = followJob(jobs, next.scopeJob, next.origin === 'host' ? next.followAfter : undefined);
      next.pendingJob = target?.jobId || '';
      if (target && next.mode === 'auto' && !next.suspended) choose(target, 'auto');
    }
  }
  return next;
}

export function jobCreatedTime(job) {
  const value = job?.createdAt;
  const match = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return NaN;
  const [, year, month, day] = match, y = Number(year), m = Number(month), d = Number(day);
  const days = [31, y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (m < 1 || m > 12 || d < 1 || d > days[m - 1]) return NaN;
  return Date.parse(value);
}
export function latestJob(jobs) {
  return jobs.filter(job => Number.isFinite(jobCreatedTime(job))).reduce((latest, job) => !latest || jobCreatedTime(job) > jobCreatedTime(latest) ? job : latest, null);
}
export function isActiveJob(job) {
  return ['accepted', 'running', 'cancelling'].includes(job.state);
}
function preferredJob(jobs, activeOnly = false) {
  return latestJob(jobs.filter(isActiveJob)) || (activeOnly ? null : latestJob(jobs));
}
// A desktop-bridge cwd is a display placeholder, never a project identity.
function hasProject(job) {
  return job.transport !== 'desktop-bridge' && typeof job.cwd === 'string' && !!job.cwd.trim();
}
function sameScopeJobs(jobs, selected) {
  // Explicit provenance only; session names never establish a relationship.
  if (!hasProject(selected) || !['sourceBackend', 'backend'].every(key => typeof selected[key] === 'string' && selected[key].trim()) ||
      !Number.isFinite(jobCreatedTime(selected))) return [];
  return jobs.filter(job => job.jobId !== selected.jobId && hasProject(job) &&
    projectHintKey(job.cwd) === projectHintKey(selected.cwd) &&
    ['sourceBackend', 'backend'].every(key => job[key] === selected[key]));
}
function followJob(jobs, selected, after) {
  if (!selected) return null;
  const live = isActiveJob(selected);
  const since = after ?? jobCreatedTime(selected);
  // A free automatic slot can recover live work displaced by a burst. Explicit
  // links and newer-job notices keep their chronological boundary.
  const backfill = !live && after === undefined;
  return preferredJob(sameScopeJobs(jobs, selected).filter(job =>
    (backfill && isActiveJob(job)) || jobCreatedTime(job) > since), live);
}
export function newerRelatedJob(jobs, selected) {
  return followJob(jobs, selected, jobCreatedTime(selected));
}

export function stateLabel(state) {
  const labels = { accepted: '已接收', running: '执行中', completed: '已完成', failed: '失败', cancelled: '已取消', cancelling: '请求取消中', unknown: '未知' };
  return typeof state === 'string' && own(labels, state) ? labels[state] : '未知';
}
export function reviewPresentation(state, details, language = 'zh') {
  if (state !== 'completed' || details?.schemaVersion !== 1) return;
  const en = language === 'en';
  switch (details.reviewVerdict) {
    case 'pass': return { label: en ? 'Review passed' : '审查通过', warning: false };
    case 'findings': return { label: en ? 'Findings' : '发现问题', warning: true };
    case 'insufficient': return { label: en ? 'Insufficient evidence' : '证据不足', warning: true };
  }
}
export function jobLabel(job, language = 'zh') {
  const review = reviewPresentation(job.state, job.observationDetails, language);
  if (review) return review.label;
  return language === 'en' ? (['accepted','running','cancelling','completed','cancelled','failed'].includes(job.state) ? job.state : 'unknown') : stateLabel(job.state);
}
export function pollDelay(jobs, { hidden = false, paused = false, hasMore = false } = {}) {
  if (hidden || paused) return null;
  if (hasMore) return 50;
  return jobs.some(isActiveJob) ? 1000 : 3500;
}
export function nearBottom({ scrollHeight, scrollTop, clientHeight }, threshold = 48) {
  return scrollHeight - scrollTop - clientHeight <= threshold;
}
// Observation warnings are sticky within the selected task, not across tasks.
// A new window alone is not a gap and must not erase a previously observed gap.
export function observationGap(previous = false, job, page, selectionChanged = false) {
  const hasGap = item => item?.observationGap === true || (item?.observationDetails?.schemaVersion === 1 && item.observationDetails.sourceGap === true);
  return Boolean((!selectionChanged && previous) || hasGap(job) || page?.gap === true || hasGap(page));
}

// Shared presentation for public records.
function observationEvidence(details, gap, language) {
  const en = language === 'en', d = details?.schemaVersion === 1 ? details : null;
  const labels = en ? {
    overflow: 'Event delivery queue overflow', timeout: 'Event delivery timed out', failed: 'Event delivery failed', drain: 'Event delivery drain budget reached', delivery: 'Event delivery gap', limit: 'Stored event limit reached', journal: 'Incomplete journal tail', owner: 'Execution owner unavailable', truncated: 'Source final reply marked truncated',
  } : {
    overflow: '事件交付队列溢出', timeout: '事件交付超时', failed: '事件交付失败', drain: '事件交付排空预算耗尽', delivery: '事件交付缺口', limit: '持久事件数量或大小达到上限', journal: '日志尾部不完整', owner: '执行 owner 已不可用', truncated: '源最终回复已标记截断',
  };
  const codeLabels = { SINK_OVERFLOW: labels.overflow, EVENT_SINK_OVERFLOW: labels.overflow, SINK_TIMEOUT: labels.timeout, EVENT_SINK_TIMEOUT: labels.timeout, SINK_ERROR: labels.failed, EVENT_SINK_FAILED: labels.failed, EVENT_SINK_DRAIN_LIMIT: labels.drain, EVENT_DELIVERY_GAP: labels.delivery, EVENT_LIMIT: labels.limit, INCOMPLETE_JOURNAL: labels.journal, OWNER_UNAVAILABLE: labels.owner, SOURCE_TRUNCATED: labels.truncated };
  const lines = [], seen = new Set();
  for (const reason of Array.isArray(d?.reasons) ? d.reasons.slice(0, 8) : []) {
    if (typeof reason?.code !== 'string' || !Object.hasOwn(codeLabels, reason.code) || seen.has(reason.code)) continue;
    seen.add(reason.code);
    const count = Number.isSafeInteger(reason.droppedEvents) && reason.droppedEvents >= 0 ? reason.droppedEvents : null;
    lines.push(`${codeLabels[reason.code]} (${reason.code}) · ${count === null ? (en ? 'dropped count not recorded' : '丢弃数量未记录') : (en ? `${count} events reported dropped` : `记录丢弃 ${count} 条事件`)}${reason.deliveryUncertain === true ? (en ? ' · delivery uncertain' : ' · 交付状态不确定') : ''}`);
  }
  // The core also sets its broad gap flag for a truncated result alone.
  const truncationOnly = seen.size === 1 && seen.has('SOURCE_TRUNCATED') && !d.reasonUnknown;
  const sourceGap = !truncationOnly && (gap === true || d?.sourceGap === true || seen.size > 0);
  const saved = d?.final?.availability === 'independently_saved' && d.final.characters !== 0;
  const truncated = seen.has('SOURCE_TRUNCATED') || (saved && d.final.sourceTruncated === true);
  const unmarked = saved && !truncated && d.final.sourceTruncated === false;
  const retention = d?.snapshotRetention === true;
  if (sourceGap && (!seen.size || d?.reasonUnknown)) lines.push(en ? 'Observation gap: reason not recorded. This does not mean the task failed.' : '观测存在缺口：具体原因未记录，不表示任务失败。');
  if (sourceGap) lines.push(en ? 'Stored event history may be incomplete; reading again cannot restore missing source events.' : '已存事件历史可能不完整；重新读取不会补回源端缺失事件。');
  if (saved) {
    const count = Number.isSafeInteger(d.final.characters) && d.final.characters >= 0 ? (en ? ` (${d.final.characters} UTF-16 units)` : `（${d.final.characters} 个 UTF-16 字符单元）`) : '';
    lines.push((en ? 'Final reply independently saved' : '最终回复已独立保存') + count + (unmarked ? (en ? '; source not marked truncated.' : '；源结果未标记截断。') : truncated ? (en ? '; source marked truncated.' : '；源结果已标记截断。') : (en ? '; source truncation unknown.' : '；源截断状态未知。')));
  } else if (sourceGap) lines.push(en ? 'Independent final reply not confirmed; task state alone is not evidence.' : '尚未确认独立最终回复；不能仅凭任务状态推断。');
  if (retention) lines.push(en ? 'Stored snapshot retains a window only; this is separate from source delivery gaps.' : '存储快照仅保留窗口；与源端事件交付缺口分开判断。');
  return { sourceGap, saved, truncated, unmarked, retention, technical: lines.join('\n') };
}

export function observationNotice(details, gap = false, language = 'zh') {
  return observationEvidence(details, gap, language).technical;
}

// Only the selected job supplies task state. Delivery, result and retention are independent.
export function observationPresentation(state, details, gap = false, language = 'zh', toolFailed = false) {
  const en = language === 'en';
  const { sourceGap, saved, truncated, unmarked, retention, technical } = observationEvidence(details, gap, language);
  const lines = [], facts = [];
  const review = reviewPresentation(state, details, language);
  if (review) lines.push((en ? 'Execution completed · ' : '执行完成 · ') + review.label);
  const failure = taskDiagnostic(state, details, language);
  const missing = state === 'completed' && details?.schemaVersion === 1 && details.final?.availability === 'unavailable';
  if (failure) {
    lines.push(failure.summary);
    if (failure.technical) facts.push(failure.technical);
  } else if (missing) {
    lines.push(en ? 'Recorded as completed, but no nonblank final reply was saved. Check the conversation history.' : '记录为已完成，但未保存非空最终回复。请查看对话历史。');
    facts.push(en ? 'The stored result contains no reply text. The cause is unknown.' : '存储结果中没有有效回复正文，原因未确认。');
  }
  const blocked = details?.schemaVersion === 1 && details.commandNotStarted === true &&
    ['completed','failed','cancelled','unknown'].includes(state) && failure?.code !== 'WINDOWS_WORKSPACE_GRANT_DENIED'
    ? blockedCommandNotice(language) : undefined;
  if (blocked) {
    lines.push(blocked.summary);
    facts.push('WINDOWS_WORKSPACE_GRANT_DENIED');
  }
  if (saved || truncated || (sourceGap && !missing && !failure)) {
    const result = truncated ? (en ? 'Final reply truncated' : '最终回复已截断')
      : saved && unmarked ? (en ? 'Final reply saved' : '最终回复已保存')
      : saved ? (en ? 'Final reply saved; truncation unknown' : '最终回复已保存，截断情况未知')
      : details?.schemaVersion === 1 && details.final?.availability === 'unavailable' ? (en ? 'Final reply unavailable' : '最终回复暂不可用')
      : (en ? 'Final reply not confirmed' : '最终回复保存情况未确认');
    lines.push((state === 'completed' && !blocked && !review ? (en ? 'Task completed. ' : '任务已完成，') : '') + result + (en ? '.' : '。'));
  }
  if (state === 'completed' && saved && toolFailed === true) lines.push(en ? 'The displayed activity includes a tool failure.' : '当前显示的活动中有工具调用失败。');
  if (sourceGap) lines.push(en ? 'Some live activity may be missing.' : '部分实时记录可能缺失。');
  if (retention) lines.push(en ? 'Only part of the snapshot is retained.' : '快照仅保留部分记录。');
  const confirmed = state === 'completed' && unmarked;
  if (technical) facts.push(technical);
  return { summary: lines.join('\n'), technical: facts.join('\n'), latest: failure?.latest ?? blocked?.latest, warning: review?.warning || !!blocked || !!failure || missing || (!confirmed && (sourceGap || truncated || retention)) };
}

// Never derive a check
// time from a task timestamp or infer prompt submission from a task outcome.
export function healthCopy(language) {
  return language === 'en' ? {
    title: 'Workspace checks · loaded history', scope: 'Most recent dated snapshot per directory and executor in the loaded list only. Not live or global. Filters do not change this summary.',
    empty: 'No dated checks in the loaded list.', faults: 'Check failures', snapshot: 'Workspace · task snapshot', cached: 'Cached', undated: 'Check time not recorded',
    healthy: 'Check passed', 'permission-blocked': 'Permission blocked', 'runtime-error': 'Runtime error', unknown: 'Inconclusive', 'not-applicable': 'Not applicable', unchecked: 'Not checked', stale: 'Expired', unrecorded: 'No check recorded',
    external: 'Not checked · no trusted command probe', submitted: 'Prompt submitted', notSubmitted: 'Prompt not submitted',
    recheck: 'How to recheck', repair: 'Manual repair and recheck', permission: 'Ask the workspace owner to review Windows access and inheritance on the directory and its parents. Correct only the permissions needed.',
    runtime: 'Verify the workspace path and sandbox runtime with the administrator.', launch: 'Check the external executor installation, launch path and configuration.',
    verify: 'For DSH, ask the owner to run collab_check_workspace only for an authorized, idle workspace-write session. This initializes a restricted sandbox; it is not read-only.',
    externalVerify: 'For Codex and Antigravity, collab_check_workspace checks launch prerequisites only, not command execution.',
    readonly: 'Refreshing this monitor does not recheck or resend a task.',
  } : {
    title: '工作区检查 · 已加载历史', scope: '按目录与执行端展示已加载列表中有时间的最近快照，不代表实时或全局最新状态。筛选不影响汇总。',
    empty: '已加载列表中没有带时间的检查记录。', faults: '检查故障', snapshot: '工作区 · 本任务历史快照', cached: '缓存', undated: '未记录检查时间',
    healthy: '检查通过', 'permission-blocked': '权限受阻', 'runtime-error': '运行环境异常', unknown: '结果不明', 'not-applicable': '不适用', unchecked: '未检查', stale: '检查已过期', unrecorded: '无检查记录',
    external: '未检查 · 无可信命令探测', submitted: '提示已提交', notSubmitted: '提示未提交',
    recheck: '复验说明', repair: '人工修复与复验', permission: '请工作区所有者核对目录及上级目录的 Windows 访问权限和继承设置，仅修复必要的权限。',
    runtime: '请与管理员核对工作区路径和沙箱运行环境。', launch: '请核对外部执行端的安装、启动路径和配置。',
    verify: 'DSH 仅限已授权且空闲的工作区修改会话，由所有者使用 collab_check_workspace 复验。该操作会初始化受限沙箱，并非只读。',
    externalVerify: 'Codex 和 Antigravity 的 collab_check_workspace 仅核实启动条件，不能验证命令执行。',
    readonly: '刷新监控不会复验或重发任务。',
  };
}

export function workspaceSnapshot(job, page) {
  const details = job?.observationDetails?.schemaVersion === 1 ? job.observationDetails : null;
  const hidden = job?.metadataOnly === true;
   const raw = hidden ? null : details?.workspaceHealth ?? (page?.schemaVersion === 1 ? page.workspaceHealth : null);
   const externalHealthy = ['codex', 'antigravity'].includes(job?.backend) && raw?.status === 'healthy';
   const safeRaw = externalHealthy ? { status: 'unchecked', code: 'EXTERNAL_PROBE_UNAVAILABLE' } : raw;
   const health = ['healthy', 'permission-blocked', 'runtime-error', 'unknown', 'not-applicable', 'unchecked', 'stale'].includes(safeRaw?.status) ? safeRaw : null;
  const status = health?.status ?? 'unrecorded';
  const code = ['WINDOWS_WORKSPACE_GRANT_DENIED', 'WORKSPACE_PROBE_FAILED', 'WORKSPACE_PROBE_UNKNOWN', 'EXTERNAL_PROBE_UNAVAILABLE', 'EXTERNAL_LAUNCH_UNAVAILABLE'].includes(health?.code) ? health.code : '';
  const time = health?.checkedAt;
  const checkedAt = typeof time === 'string' && /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(time) && Number.isFinite(Date.parse(time)) && new Date(time.slice(0, 10)).toISOString().startsWith(time.slice(0, 10)) ? time : '';
  const fault = status === 'permission-blocked' || status === 'runtime-error';
  // Legacy failure evidence can guide repair, but is not a dated probe.
  const failure = job?.state === 'failed' ? details?.failureCode : undefined;
  const guidance = status === 'permission-blocked' || failure === 'WINDOWS_WORKSPACE_GRANT_DENIED' || details?.commandNotStarted === true ? 'permission'
    : code === 'EXTERNAL_LAUNCH_UNAVAILABLE' || failure === 'EXTERNAL_LAUNCH_UNAVAILABLE' ? 'launch'
    : fault || failure === 'WORKSPACE_PROBE_FAILED' ? 'runtime' : '';
  return { status, code, checkedAt, cached: health?.cached === true, promptSubmitted: typeof health?.promptSubmitted === 'boolean' ? health.promptSubmitted : undefined, fault, guidance };
}

export function healthText(snapshot, copy, backend) {
  const label = snapshot.status === 'unchecked' && snapshot.code === 'EXTERNAL_PROBE_UNAVAILABLE' ? copy.external : copy[snapshot.status];
  const title = [label, snapshot.cached && copy.cached].filter(Boolean).join(' · ');
  const evidence = [snapshot.code, snapshot.promptSubmitted === true ? copy.submitted : snapshot.promptSubmitted === false ? copy.notSubmitted : ''].filter(Boolean).join(' · ');
  const verify = ['codex', 'antigravity'].includes(backend) ? copy.externalVerify : backend === 'dsh' ? copy.verify : '';
  const guide = [copy[snapshot.guidance], snapshot.status !== 'not-applicable' && verify, copy.readonly].filter(Boolean).join(' ');
  return { title, evidence, guide };
}

export function workspaceChecks(jobs) {
  const groups = new Map();
  for (const job of jobs) {
    if (!hasProject(job) || !['dsh', 'codex', 'antigravity'].includes(job.backend)) continue;
    const snapshot = workspaceSnapshot(job);
    if (!snapshot.checkedAt) continue;
    const key = JSON.stringify([job.cwd, job.backend]);
    const time = Date.parse(snapshot.checkedAt), previous = groups.get(key);
    if (!previous || time > previous.time || (time === previous.time && previous.snapshot.cached && !snapshot.cached)) groups.set(key, { key, job, snapshot, time });
  }
  return [...groups.values()].sort((a, b) => Number(b.snapshot.fault) - Number(a.snapshot.fault) || b.time - a.time);
}

// Shared presentation for public records.
// This is a display fold of the retained public window, never a new projection.
export function toolActivities(events) {
  const rows = [], calls = new Map(), seen = new Set();
  const kinds = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'fetch', 'switch_mode', 'other'];
  const statuses = ['pending', 'in_progress', 'completed', 'failed', 'cancelled'];
  const terminal = status => ['completed', 'failed', 'cancelled'].includes(status);
  const instant = value => {
    if (typeof value !== 'string') return NaN;
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
    if (!match) return NaN;
    const [, year, month, day, hour, minute, second, zone] = match;
    const y = Number(year), m = Number(month), d = Number(day);
    const days = [31, y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (m < 1 || m > 12 || d < 1 || d > days[m - 1] || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59 || (zone !== 'Z' && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4)) > 59))) return NaN;
    return Date.parse(value);
  };
  for (const event of events) {
    if (event.visibility !== 'public' || !['tool.started', 'tool.updated', 'tool.completed', 'tool.failed'].includes(event.kind)) continue;
    const jobId = typeof event.jobId === 'string' ? event.jobId : '';
    const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : '';
    const identity = jobId && Number.isSafeInteger(event.seq) ? JSON.stringify([jobId, event.seq]) : null;
    if (identity && seen.has(identity)) continue;
    if (identity) seen.add(identity);
    // Missing call/job identity is not evidence that two observations are one call.
    const key = jobId && toolCallId ? JSON.stringify([jobId, toolCallId]) : null;
    let row = key ? calls.get(key) : undefined;
    if (!row) {
      row = { jobId, toolCallId, seq: event.seq, type: 'tool.activity', time: '', payload: {}, updates: [], eventCount: 0, updateCount: 0, lateCount: 0, durationMs: null, startedAt: '', completedAt: '' };
      rows.push(row); if (key) calls.set(key, row);
    }
    const payload = {};
    const source = event.payload ?? {};
    if (kinds.includes(source.toolKind)) payload.toolKind = source.toolKind;
    if (statuses.includes(source.status)) payload.status = source.status;
    // A terminal event kind is itself evidence, even if an accompanying status conflicts.
    if (event.kind === 'tool.completed') payload.status = 'completed';
    if (event.kind === 'tool.failed') payload.status = 'failed';
    if (Number.isSafeInteger(source.exitCode)) payload.exitCode = source.exitCode;
    const time = typeof event.occurredAt === 'string' ? event.occurredAt : '';
    const late = terminal(row.payload.status);
    // A batch represents N updates including this record, not N extra events.
    const batch = event.kind === 'tool.updated' && Number.isSafeInteger(source.updateCount) && source.updateCount >= 2 && source.updateCount <= 256;
    row.updates.push({ seq: event.seq, kind: event.kind, occurredAt: time, payload, late, ...(batch ? { updateCount: source.updateCount } : {}) });
    row.eventCount++;
    if (event.kind === 'tool.updated') row.updateCount += batch ? source.updateCount : 1;
    if (late) { row.lateCount++; continue; }
    row.latestSeq = event.seq;
    if (!row.startedAt && event.kind === 'tool.started') row.startedAt = time;
    row.time = time;
    Object.assign(row.payload, payload);
    if (!row.payload.status && event.kind === 'tool.started') row.payload.status = 'started';
    if (terminal(row.payload.status)) {
      row.completedAt = time;
      const start = instant(row.startedAt), end = instant(time);
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) row.durationMs = end - start;
    }
  }
  return rows;
}

// Pick the latest effective update across concurrent calls. A late patch to
// an already finished call must not revive it or hide a more recent call.
export function latestTool(events, afterSeq) {
  if (!events?.length || events.at(-1).seq <= afterSeq) return;
  let latest;
  for (const row of toolActivities(events)) {
    if (row.latestSeq > (latest?.latestSeq ?? afterSeq)) latest = row;
  }
  return latest;
}

// Activity cards expose only the known public state fields and folded tools.
export function activityRows(events) {
  const rows = toolActivities(events);
  const labels = {
    'request.accepted': '请求已接收', 'job.running': '开始执行', 'job.cancelling': '请求取消中',
    'job.completed': '执行完成', 'job.failed': '执行失败', 'job.cancelled': '已取消',
    'job.unknown': '状态未知', 'job.state': '任务状态', 'observation.gap': '观测缺口',
  };
  for (const event of events) {
    const type = event.kind;
    if (event.visibility !== 'public' || !Object.hasOwn(labels, type)) continue;
    const payload = event.payload ?? {};
    const row = { seq: event.seq, jobId: event.jobId, type, role: labels[type], time: safeText(event.occurredAt) };
    if (type === 'observation.gap') {
      row.text = '部分实时记录可能缺失。';
      row.technical = observationNotice({ schemaVersion: 1, reasons: [payload] }, true).split('\n')[0];
    } else {
      row.text = [
        ['completed', 'aborted', 'blocked', 'error', 'max-tokens', 'interrupted', 'forked', 'unknown'].includes(payload.reason) ? payload.reason : '',
        payload.state ? stateLabel(payload.state) : '',
      ].filter(Boolean).join(' · ') || '无公开详情';
    }
    rows.push(row);
  }
  return rows.sort((a, b) => a.seq - b.seq);
}
