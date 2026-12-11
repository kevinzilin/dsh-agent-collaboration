// Dependency-free MCP Apps subset. Protocol references and deliberate limits: README.md.
export const PROTOCOL_VERSION = '2026-01-26';
export const READ_TOOLS = Object.freeze(['collab_app_snapshot', 'collab_app_events']);
export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const safeText = value => typeof value === 'string' ? value : '';
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

export function decodeToolResult(result) {
  if (!isObject(result)) throw new Error('工具返回格式无效');
  if (result.isError) {
    const detail = result.content?.filter(x => x.type === 'text').map(x => x.text).join('\n');
    throw new Error(safeText(detail).slice(0, 1000) || '工具调用失败');
  }
  if (isObject(result.structuredContent)) return result.structuredContent;
  const blocks = Array.isArray(result.content) ? result.content.filter(x => x.type === 'text') : [];
  for (const block of blocks) {
    try { const parsed = JSON.parse(block.text); if (isObject(parsed)) return parsed; } catch { /* Other text is not JSON. */ }
  }
  throw new Error('工具未返回 structuredContent 或完整 JSON 文本');
}

export function createBridge({ target, source = target, listen, unlisten, timeoutMs = 12000,
  setTimer = setTimeout, clearTimer = clearTimeout, onContext = () => {}, onInput = () => {}, onTeardown = () => {} }) {
  const pending = new Map();
  let counter = 0, ready = false, closed = false, connecting = null;
  const post = message => target.postMessage(message, '*');
  function request(method, params) {
    if (closed) return Promise.reject(new Error('连接已关闭'));
    const id = `collab-ui-${++counter}`;
    return new Promise((resolve, reject) => {
      const timer = setTimer(() => { pending.delete(id); reject(new Error(`${method} 超时；任务状态未知，未重提任务`)); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { post({ jsonrpc: '2.0', id, method, params }); }
      catch (error) { clearTimer(timer); pending.delete(id); reject(error); }
    });
  }
  function close() {
    closed = true; ready = false; unlisten(receive);
    for (const entry of pending.values()) { clearTimer(entry.timer); entry.reject(new Error('连接已关闭')); }
    pending.clear();
  }
  function receive(event) {
    if (closed || event.source !== source) return;
    const msg = event.data;
    if (!isObject(msg) || msg.jsonrpc !== '2.0') return;
    if (typeof msg.method === 'string') {
      if (own(msg, 'id')) {
        if (typeof msg.id !== 'string' && !Number.isSafeInteger(msg.id)) return;
        if (msg.method === 'ping') post({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'ui/resource-teardown') {
          post({ jsonrpc: '2.0', id: msg.id, result: {} }); onTeardown(); close();
        } else post({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
      } else if (msg.method === 'ui/notifications/host-context-changed' && isObject(msg.params)) onContext(msg.params);
      else if (msg.method === 'ui/notifications/tool-input' && isObject(msg.params?.arguments)) onInput(msg.params.arguments);
      return;
    }
    const entry = pending.get(msg.id);
    if (!entry || (own(msg, 'result') === own(msg, 'error'))) return;
    if (own(msg, 'error') && (!isObject(msg.error) || !Number.isInteger(msg.error.code) || typeof msg.error.message !== 'string')) return;
    pending.delete(msg.id); clearTimer(entry.timer);
    if (msg.error) entry.reject(new Error(`${msg.error.message} (${msg.error.code})`));
    else entry.resolve(msg.result);
  }
  listen(receive);
  return {
    get ready() { return ready; }, close,
    async connect() {
      if (ready) return;
      if (connecting) return connecting;
      connecting = (async () => {
        const result = await request('ui/initialize', {
          appInfo: { name: 'collab-monitor', version: '1.0.0' }, appCapabilities: {}, protocolVersion: PROTOCOL_VERSION,
        });
        if (!isObject(result) || result.protocolVersion !== PROTOCOL_VERSION || !isObject(result.hostCapabilities) || !isObject(result.hostInfo)) {
          throw new Error('宿主初始化响应不兼容；需要 MCP Apps 2026-01-26');
        }
        if (!isObject(result.hostCapabilities.serverTools)) throw new Error('宿主未声明 serverTools，无法读取协作数据');
        if (isObject(result.hostContext)) onContext(result.hostContext);
        post({ jsonrpc: '2.0', method: 'ui/notifications/initialized' }); ready = true;
      })();
      try { return await connecting; } finally { connecting = null; }
    },
    async callTool(name, args = {}) {
      if (!READ_TOOLS.includes(name)) throw new Error('只读界面禁止此工具');
      if (!ready || closed) throw new Error('MCP App 尚未连接');
      return decodeToolResult(await request('tools/call', { name, arguments: args }));
    },
    sizeChanged(width, height) {
      if (ready && !closed && Number.isFinite(width) && Number.isFinite(height)) post({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { width, height } });
    },
  };
}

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
  if (action.type === 'snapshot' || action.type === 'auto') {
    const current = jobs.find(job => job.jobId === next.selected);
    if (current) next.scopeJob = current;
    if (next.requestedJob) {
      const requested = jobs.find(job => job.jobId === next.requestedJob);
      if (requested && !next.suspended) { choose(requested, 'host'); next.requestedJob = ''; }
      else next.pendingJob = requested?.jobId || '';
      return next; // Never fall back to a different project while awaiting host intent.
    }
    if (!next.selected) {
      const initial = latestJob(jobs) || jobs[0];
      if (initial) choose(initial, 'initial');
    } else {
      // Only an observed terminal job can yield to a strictly newer related job.
      // Keep the last known scope even if a partial catalog omits the selected job.
      const target = newerRelatedJob(jobs, next.scopeJob);
      next.pendingJob = target?.jobId || '';
      if (target && next.mode === 'auto' && !next.suspended) choose(target, 'auto');
    }
  }
  return next;
}

function jobCreatedTime(job) {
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
function projectHintKey(cwd) {
  // Display-only lexical comparison for drive-absolute Windows paths. This is
  // not filesystem identity or authorization; no realpath, aliases or dot folding.
  return typeof cwd === 'string' && /^[a-z]:[\\/]/i.test(cwd) ? cwd.replace(/\\/g, '/').toLowerCase() : cwd;
}
export function newerRelatedJob(jobs, selected) {
  // Explicit provenance only; session names never establish a relationship.
  if (!selected || !['completed', 'failed', 'cancelled'].includes(selected.state) ||
      !['cwd', 'sourceBackend', 'backend'].every(key => typeof selected[key] === 'string' && selected[key].trim()) ||
      !Number.isFinite(jobCreatedTime(selected))) return null;
  return latestJob(jobs.filter(job => job.jobId !== selected.jobId &&
    projectHintKey(job.cwd) === projectHintKey(selected.cwd) &&
    ['sourceBackend', 'backend'].every(key => job[key] === selected[key]) &&
    jobCreatedTime(job) > jobCreatedTime(selected)));
}

export function stateLabel(state) {
  const labels = { accepted: '已接收', running: '执行中', completed: '已完成', failed: '失败', cancelled: '已取消', cancelling: '请求取消中', unknown: '未知' };
  return typeof state === 'string' && own(labels, state) ? labels[state] : '未知';
}
export function pollDelay(jobs, { hidden = false, paused = false, hasMore = false } = {}) {
  if (hidden || paused) return null;
  if (hasMore) return 50;
  return jobs.some(job => ['accepted', 'running', 'cancelling'].includes(job.state)) ? 1000 : 3500;
}
export function nearBottom({ scrollHeight, scrollTop, clientHeight }, threshold = 48) {
  return scrollHeight - scrollTop - clientHeight <= threshold;
}
export function mergePage(current, page, afterSeq, maxEvents = 500) {
  const reset = isObject(page) && page.reset === true;
  if (!isObject(page) || !Array.isArray(page.events) || !Number.isSafeInteger(page.nextSeq) || page.nextSeq < 0 || (!reset && page.nextSeq < afterSeq) || typeof page.hasMore !== 'boolean') {
    throw new Error('事件分页响应无效；保留原游标');
  }
  // A reset replaces the observation window, including its cursor. Old sequence
  // numbers can be reused; neither merging nor comparing to the old cursor is safe.
  const base = reset ? [] : current;
  const cursor = reset ? 0 : afterSeq;
  const incoming = page.events;
  if (incoming.some(event => !isObject(event) || !Number.isSafeInteger(event.seq) || event.seq < 1 || event.seq > page.nextSeq)) throw new Error('事件序号无效；保留原游标');
  if (page.hasMore && page.nextSeq === cursor) throw new Error('分页游标未前进，已停止补读');
  const seen = new Set(base.map(event => event.seq));
  const added = incoming.filter(event => event.seq > cursor && !seen.has(event.seq) && (seen.add(event.seq), true)).sort((a, b) => a.seq - b.seq);
  const all = [...base, ...added];
  return { events: all.slice(-maxEvents), added, nextSeq: page.nextSeq, hasMore: page.hasMore, reset,
    gap: Boolean(page.gap || page.observationGap), trimmed: Math.max(0, all.length - maxEvents) };
}

// Observation warnings are sticky within the selected task, not across tasks.
// A new window alone is not a gap and must not erase a previously observed gap.
export function observationGap(previous = false, job, page, selectionChanged = false) {
  return Boolean((!selectionChanged && previous) || job?.observationGap || page?.gap || page?.observationGap);
}

// Mirrored in the standalone DSH client; parity-tested without a renderer.
export function observationNotice(details, gap = false, language = 'zh') {
  const en = language === 'en', d = details?.schemaVersion === 1 ? details : null;
  const labels = en ? {
    overflow: 'Event delivery queue overflow', timeout: 'Event delivery timed out', failed: 'Event delivery failed', drain: 'Event delivery drain budget reached', delivery: 'Event delivery gap', limit: 'Stored event limit reached', journal: 'Incomplete journal tail', owner: 'Execution owner unavailable', truncated: 'Source final reply marked truncated',
  } : {
    overflow: '事件交付队列溢出', timeout: '事件交付超时', failed: '事件交付失败', drain: '事件交付排空预算耗尽', delivery: '事件交付缺口', limit: '持久事件数量或大小达到上限', journal: '日志尾部不完整', owner: '执行 owner 已不可用', truncated: '源最终回复已标记截断',
  };
  const codeLabels = { SINK_OVERFLOW: labels.overflow, EVENT_SINK_OVERFLOW: labels.overflow, SINK_TIMEOUT: labels.timeout, EVENT_SINK_TIMEOUT: labels.timeout, SINK_ERROR: labels.failed, EVENT_SINK_FAILED: labels.failed, EVENT_SINK_DRAIN_LIMIT: labels.drain, EVENT_DELIVERY_GAP: labels.delivery, EVENT_LIMIT: labels.limit, INCOMPLETE_JOURNAL: labels.journal, OWNER_UNAVAILABLE: labels.owner, SOURCE_TRUNCATED: labels.truncated };
  const lines = [], seen = new Set();
  for (const reason of Array.isArray(d?.reasons) ? d.reasons.slice(0, 8) : []) {
    if (!Object.prototype.hasOwnProperty.call(codeLabels, reason?.code) || seen.has(reason.code)) continue;
    seen.add(reason.code);
    const count = Number.isSafeInteger(reason.droppedEvents) && reason.droppedEvents >= 0 ? reason.droppedEvents : null;
    lines.push(`${codeLabels[reason.code]} (${reason.code}) · ${count === null ? (en ? 'dropped count not recorded' : '丢弃数量未记录') : (en ? `${count} events reported dropped` : `记录丢弃 ${count} 条事件`)}${reason.deliveryUncertain === true ? (en ? ' · delivery uncertain' : ' · 交付状态不确定') : ''}`);
  }
  if ((gap || d?.sourceGap) && (!seen.size || d?.reasonUnknown)) lines.push(en ? 'Observation gap: reason not recorded. This does not mean the task failed.' : '观测存在缺口：具体原因未记录，不表示任务失败。');
  if (gap || d?.sourceGap) lines.push(en ? 'Stored event history may be incomplete; reading again cannot restore missing source events.' : '已存事件历史可能不完整；重新读取不会补回源端缺失事件。');
  if (d?.final?.availability === 'independently_saved') {
    const count = Number.isSafeInteger(d.final.characters) && d.final.characters >= 0 ? (en ? ` (${d.final.characters} UTF-16 units)` : `（${d.final.characters} 个 UTF-16 字符单元）`) : '';
    lines.push((en ? 'Final reply independently saved' : '最终回复已独立保存') + count + (d.final.sourceTruncated === false ? (en ? '; source not marked truncated.' : '；源结果未标记截断。') : d.final.sourceTruncated === true ? (en ? '; source marked truncated.' : '；源结果已标记截断。') : (en ? '; source truncation unknown.' : '；源截断状态未知。')));
  } else if (gap || d?.sourceGap) lines.push(en ? 'Independent final reply not confirmed; task state alone is not evidence.' : '尚未确认独立最终回复；不能仅凭任务状态推断。');
  if (d?.snapshotRetention) lines.push(en ? 'Stored snapshot retains a window only; this is separate from source delivery gaps.' : '存储快照仅保留窗口；与源端事件交付缺口分开判断。');
  return lines.join('\n');
}

// Mirrored in the standalone DSH client; parity-tested without a renderer.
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
      row = { jobId, toolCallId, seq: event.seq, kind: 'tool.activity', occurredAt: '', payload: {}, updates: [], eventCount: 0, updateCount: 0, lateCount: 0, durationMs: null, startedAt: '', completedAt: '' };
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
    row.updates.push({ seq: event.seq, kind: event.kind, occurredAt: time, payload, late });
    row.eventCount++; if (event.kind === 'tool.updated') row.updateCount++;
    if (late) { row.lateCount++; continue; }
    if (!row.startedAt && event.kind === 'tool.started') row.startedAt = time;
    row.occurredAt = time;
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

// Explicit public projection only: never dump arbitrary payloads/raw ACP messages.
export function eventView(event) {
  const type = safeText(event.kind) || 'unknown';
  const payload = isObject(event.payload) ? event.payload : {};
  const conversation = ['message.started', 'message.delta', 'message.completed', 'message.corrected'].includes(type);
  const labels = { 'request.accepted': '请求已接收', 'job.running': '开始执行', 'job.cancelling': '请求取消中', 'job.completed': '执行完成', 'job.failed': '执行失败', 'job.cancelled': '已取消', 'job.unknown': '状态未知', 'tool.started': '工具开始', 'tool.updated': '工具更新', 'tool.completed': '工具完成', 'tool.failed': '工具失败', 'observation.gap': '观测缺口' };
  return { seq: event.seq, jobId: safeText(event.jobId), kind: conversation ? 'conversation' : 'activity', type,
    role: event.actor?.role === 'user' ? '用户' : conversation ? '助手' : (labels[type] || type),
    text: (type === 'observation.gap' ? observationNotice({ schemaVersion: 1, reasons: [payload] }, true).split('\n')[0] : conversation ? safeText(payload.text) : [safeText(event.toolCallId) ? `工具 ${event.toolCallId}` : '', safeText(payload.reason), safeText(payload.state), safeText(payload.toolKind), safeText(payload.status), Number.isInteger(payload.exitCode) ? `退出码 ${payload.exitCode}` : ''].filter(Boolean).join(' · ')) || '无公开详情',
    time: safeText(event.occurredAt), messageId: safeText(event.messageId),
  };
}
export function visibleEvents(events, filter = 'all') {
  // Completed assistant text is canonical for this job; don't repeat provisional chunks.
  const isFinal = e => e.visibility === 'public' && ['message.completed', 'message.corrected'].includes(e.kind) && e.actor?.role === 'assistant';
  const completed = events.filter(isFinal);
  const rows = [];
  for (const event of events) {
    if (event.visibility !== 'public') continue;
    const message = /^message\.(started|delta|completed|corrected)$/.test(event.kind);
    if (!message && !/^(request\.accepted|job\.(running|cancelling|completed|failed|cancelled|unknown|state)|tool\.(started|updated|completed|failed)|observation\.gap)$/.test(event.kind)) continue;
    if (message && event.actor?.role === 'assistant' && completed.some(done => done.jobId === event.jobId && done.seq > event.seq && (done.messageId === `${done.jobId}:answer` || !done.messageId || !event.messageId || done.messageId === event.messageId))) continue;
    if (event.kind.startsWith('tool.')) continue;
    const row = eventView(event), previous = rows.at(-1);
    if (row.type === 'message.delta' && previous?.type === 'message.delta' && previous.jobId === row.jobId && previous.messageId === row.messageId && previous.role === row.role) {
      previous.text += safeText(event.payload?.text); previous.time = row.time;
    } else rows.push(row);
  }
  for (const tool of toolActivities(events)) {
    rows.push({ ...tool, kind: 'activity', type: 'tool.activity', role: '工具调用', time: tool.occurredAt,
      text: [tool.payload.toolKind, tool.payload.status, Number.isInteger(tool.payload.exitCode) ? `退出码 ${tool.payload.exitCode}` : ''].filter(Boolean).join(' · ') || '状态未知' });
  }
  return rows.sort((a, b) => a.seq - b.seq).filter(row => filter === 'all' || row.kind === filter);
}
