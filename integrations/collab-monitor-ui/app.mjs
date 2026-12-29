import { stateLabel, jobLabel, reviewPresentation, newerRelatedJob, workspaceSnapshot, isActiveJob } from './runtime.mjs';
import { failureFields } from '../collab-core/error-codes.mjs';
// Only explicit backend fields describe direction; session names are labels, not identity.
export function backendLabel(value, fallback = '后端未知') {
  const names = { antigravity: 'Antigravity', dsh: 'DSH', codex: 'Codex' };
  return typeof value === 'string' && value.trim() ? (Object.prototype.hasOwnProperty.call(names, value) ? names[value] : value) : fallback;
}
const chinese = zh => zh;
export function jobDirection(job, t = chinese) {
  return `${backendLabel(job.sourceBackend, t('来源未记录', 'Unknown source'))} → ${backendLabel(job.backend, t('后端未知', 'Unknown'))}`;
}
export function jobDetailFields(job, t = chinese) {
  const transport = job.transport === 'desktop-bridge' ? t('桌面桥接', 'Desktop bridge') : job.transport;
  return [
    [t('协作方向', 'Route'), jobDirection(job, t)], [t('会话', 'Session'), job.session],
    [t('项目', 'Project'), job.cwd], ['ID', job.jobId], [t('传输', 'Transport'), transport],
    [t('频道', 'Channel'), job.channelId], [t('请求', 'Request'), job.requestId],
  ].filter(([, value]) => value);
}
// Pure presentation helpers keep project identity visible without HTML parsing.
export function jobOptionLabel(job) {
  const cwd = typeof job.cwd === 'string' && job.cwd ? job.cwd : '项目目录未知';
  const shortCwd = cwd.length > 64 ? `…${cwd.slice(-63)}` : cwd;
  const id = typeof job.jobId === 'string' ? job.jobId.slice(-8) : '未知';
  return `${jobLabel(job)} · ${jobDirection(job)} · ${job.session || '会话未知'} · ${shortCwd} · #${id}`;
}
export function retentionNotice(trimmed = false) {
  return trimmed ? '界面仅保留最近 500 条实时事件；阅读中的旧窗口暂时冻结，点击“跳到最新”后应用裁剪。完整记录以持久事件存储为准。' : '';
}
export function catalogNotice({ hasMore = false, count = 0, partial = false, unavailableCount = 0 } = {}) {
  return [partial || unavailableCount > 0 ? '任务目录不完整：部分记录暂时无法读取或授权已失效；未显示不代表没有任务。' : '',
    hasMore ? `任务列表仅显示最新 ${count} 项；还有更早任务未列出，不代表记录丢失。当前面板没有任务列表翻页入口；已知 jobId 时可在宿主查询 collab_status / collab_events。` : ''].filter(Boolean).join('\n');
}

export function selectionNotice(selection, jobs) {
  if (!selection.selected) return selection.requestedJob ? `等待宿主指定任务 ${selection.requestedJob} 出现在可读目录中。` : '尚未选择任务。';
  const job = jobs.find(item => item.jobId === selection.selected);
  const related = newerRelatedJob(jobs, job);
  return [selection.mode === 'fixed' || selection.origin === 'manual' ? '已固定所选任务，刷新不会切换。' : selection.suspended ? '正在阅读历史，已暂停切换任务。点击“恢复自动选任务”继续。' : '自动跟随同项目、同派发方向的任务，优先显示正在执行的会话。',
    !job ? `所选任务 ${selection.selected} 暂未列在可读目录中，未自动切换。` : '',
    selection.requestedJob ? '等待宿主指定任务；手动选任务可解除此请求。' : '',
    related ? `有新任务 ${related.jobId}（${jobLabel(related)}）。不表示重试、接续或同一任务；旧任务状态不变。` : '',
  ].filter(Boolean).join('\n');
}

export function toolCardSummary(row) {
  return [`保留 ${row.eventCount} 条事件`, row.updates.some(update => update.updateCount) ? `共 ${row.updateCount} 次更新（含合并）` : `其中 ${row.updateCount} 条更新`, row.durationMs !== null ? `观测起止耗时 ${row.durationMs / 1000} s` : '', row.lateCount ? `终态后 ${row.lateCount} 条事件（汇总状态不变）` : ''].filter(Boolean).join(' · ');
}

export function filterJobs(jobs, query = '', filter = 'all') {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return jobs.filter(job => (filter !== 'active' || isActiveJob(job)) &&
    (filter !== 'attention' || needsAttention(job)) &&
    (filter !== 'complete' || job.state === 'completed') &&
    (filter !== 'faults' || workspaceSnapshot(job).fault) &&
    terms.every(term => [job.session, job.cwd, job.jobId, job.channelId, job.requestId, job.transport, jobDirection(job), stateLabel(job.state), jobLabel(job)].join(' ').toLocaleLowerCase().includes(term)));
}
export function timelineKey(row) {
  return JSON.stringify([row.jobId, row.type, row.toolCallId || row.seq]);
}
// Keyed reconciliation performs no mutations for unchanged nodes/order. In-place
// updates keep disclosures, keyboard focus and untouched text selection alive.
export function reconcileNodes(container, entries, create, update) {
  const existing = new Map([...container.children].map(node => [node.dataset.key, node]));
  let cursor = container.firstElementChild;
  for (const entry of entries) {
    let node = existing.get(entry.key);
    if (!node) { node = create(entry.value); node.dataset.key = entry.key; }
    update(node, entry.value);
    if (node !== cursor) container.insertBefore(node, cursor);
    cursor = node.nextElementSibling;
    existing.delete(entry.key);
  }
  for (const node of existing.values()) node.remove();
}
export function setText(node, text) { if (node.textContent !== text) node.textContent = text; }
export function timelineUpdate(previous, current, { force = false, jobChanged = false, protectedReading = false } = {}) {
  if (force) return 'render';
  if (!jobChanged && previous === current) return 'same';
  return protectedReading && previous?.loaded ? 'defer' : 'render';
}


export function needsAttention(job) {
  const evidence = job.observationDetails;
  return ['failed','unknown'].includes(job.state) || job.observationGap === true || workspaceSnapshot(job).fault || reviewPresentation(job.state, evidence)?.warning ||
    (evidence?.schemaVersion === 1 && (evidence.sourceGap === true || evidence.commandNotStarted === true ||
      evidence.final?.sourceTruncated === true || (job.state === 'completed' && evidence.final?.availability === 'unavailable')));
}

// A receipt belongs to one version of one job. Never persist a catalog,
// project path, prompt or reply, and never write to the collaboration log.
export function alertReceipts(win) {
  const prefix = 'agent-collaboration:read:';
  const cache = new Map();
  let temporary = false;
  function revision(job) {
    const d = job.observationDetails;
    const error = d?.schemaVersion === 1 && failureFields(d.failureCode, d.failurePhase, d.failureCauseCode, job);
    return JSON.stringify([job.version ?? job.updatedAt, job.state, job.observationGap,
      d?.sourceGap, d?.commandNotStarted, error?.failureCode, d?.final?.sourceTruncated,
      d?.final?.availability, d?.workspaceHealth?.status, d?.workspaceHealth?.code,
      ...(error?.failurePhase || error?.failureCauseCode ? [error.failurePhase, error.failureCauseCode] : []),
      ...(d?.reviewVerdict ? [d.reviewVerdict] : [])]);
  }
  function isRead(job) {
    const key = prefix + job.jobId;
    if (!cache.has(key)) {
      try { cache.set(key, win.localStorage.getItem(key)); }
      catch { cache.set(key, null); }
    }
    return cache.get(key) === revision(job);
  }
  function toggle(job) {
    const key = prefix + job.jobId;
    const value = isRead(job) ? null : revision(job);
    cache.set(key, value);
    try {
      if (value) win.localStorage.setItem(key, value);
      else win.localStorage.removeItem(key);
    } catch { temporary = true; }
  }
  function invalidate(key) {
    if (key === null) cache.clear();
    else if (!key.startsWith(prefix) || !cache.delete(key)) return false;
    return true;
  }
  return {isRead, toggle, invalidate, get temporary(){return temporary}};
}
