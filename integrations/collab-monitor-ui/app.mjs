import { createBridge, normalizeJobs, stateLabel, pollDelay, nearBottom, mergePage, observationGap, observationNotice, visibleEvents, updateJobSelection, newerRelatedJob } from './runtime.mjs';

// Only explicit backend fields describe direction; session names are labels, not identity.
export function backendLabel(value, fallback = '后端未知') {
  const names = { antigravity: 'Antigravity', dsh: 'DSH', codex: 'Codex' };
  return typeof value === 'string' && value.trim() ? (Object.prototype.hasOwnProperty.call(names, value) ? names[value] : value) : fallback;
}
export function jobDirection(job) {
  return `${backendLabel(job.sourceBackend, '来源未记录')} → ${backendLabel(job.backend)}`;
}
export function jobConnection(job) {
  const transport = typeof job.transport === 'string' && job.transport.trim() ? (job.transport === 'desktop-bridge' ? '桌面桥接' : job.transport) : '未记录';
  return [`连接方式 ${transport}`, job.channelId ? `频道 ${job.channelId}` : ''].filter(Boolean).join(' · ');
}
// Pure presentation helpers keep project identity visible without HTML parsing.
export function jobOptionLabel(job) {
  const cwd = typeof job.cwd === 'string' && job.cwd ? job.cwd : '项目目录未知';
  const shortCwd = cwd.length > 64 ? `…${cwd.slice(-63)}` : cwd;
  const id = typeof job.jobId === 'string' ? job.jobId.slice(-8) : '未知';
  return `${stateLabel(job.state)} · ${jobDirection(job)} · ${job.session || '会话未知'} · ${shortCwd} · #${id}`;
}
export function jobDetails(job) {
  return job ? `${stateLabel(job.state)} · ${jobDirection(job)}\n会话 ${job.session || '未知'}\n项目 ${job.cwd || '未知'}\n任务 ${job.jobId}\n${jobConnection(job)} · 版本 ${job.version ?? '未知'}\n以下仅为所选 job 的历史；其他任务不会改变此任务的状态。` : '请选择任务以查看公开对话与执行活动';
}
export function retentionNotice(trimmed = false) {
  return trimmed ? '界面仅保留最近 500 条实时事件；阅读中的旧窗口暂时冻结，点击“查看最新活动”后应用裁剪。完整记录以持久事件存储为准。' : '';
}
export function catalogNotice({ gap = false, observationDetails, hasMore = false, count = 0, partial = false, unavailableCount = 0 } = {}) {
  return [partial || unavailableCount > 0 ? '任务目录不完整：部分记录暂时无法读取或授权已失效；未显示不代表没有任务。' : '',
    observationNotice(observationDetails, gap),
    hasMore ? `任务列表仅显示最新 ${count} 项；还有更早任务未列出，不代表记录丢失。当前面板没有任务列表翻页入口；已知 jobId 时可在宿主查询 collab_status / collab_events。` : ''].filter(Boolean).join('\n');
}

export function selectionNotice(selection, jobs) {
  if (!selection.selected) return selection.requestedJob ? `等待宿主指定任务 ${selection.requestedJob} 出现在可读目录中。` : '尚未选择任务。';
  const job = jobs.find(item => item.jobId === selection.selected);
  const related = newerRelatedJob(jobs, job);
  return [selection.mode === 'fixed' || selection.origin === 'manual' ? '固定查看历史 · 已手动固定所选任务；刷新不会切换。' : selection.suspended ? '自动跟随已暂停：正在阅读历史。点击“恢复自动跟随”才切换任务。' : '自动跟随最新任务 · 当前任务结束后，跟随同范围的新任务。',
    !job ? `所选任务 ${selection.selected} 暂未列在可读目录中，未自动切换。` : '',
    selection.requestedJob ? '等待宿主指定任务；手动选任务可解除此请求。' : '',
    related ? `有新任务 ${related.jobId}（${stateLabel(related.state)}）。不表示重试、接续或同一任务；旧任务状态不变。` : '',
  ].filter(Boolean).join('\n');
}

export function toolCardSummary(row) {
  return [`保留 ${row.eventCount} 条事件`, `其中 ${row.updateCount} 条更新`, row.durationMs !== null ? `观测起止耗时 ${row.durationMs / 1000} s` : '', row.lateCount ? `终态后 ${row.lateCount} 条事件（汇总状态不变）` : ''].filter(Boolean).join(' · ');
}

export function jobCardTime(job) {
  const date = new Date(typeof job.createdAt === 'string' && job.createdAt.trim() ? job.createdAt : NaN);
  return Number.isNaN(date.getTime()) ? '创建时间未知' : date.toLocaleString('zh-CN', { hour12: false });
}
export function filterJobs(jobs, query = '', filter = 'all') {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return jobs.filter(job => (filter !== 'active' || ['accepted', 'running', 'cancelling'].includes(job.state)) && terms.every(term => [job.session, job.cwd, job.jobId, jobDirection(job), stateLabel(job.state)].join(' ').toLocaleLowerCase().includes(term)));
}
export function timelineKey(row) {
  return JSON.stringify([row.jobId, row.toolCallId ? 'tool' : row.kind, row.toolCallId || row.seq]);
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
export function timelineUpdate(previousSignature, rows, { force = false, protectedReading = false } = {}) {
  const signature = JSON.stringify(rows);
  return { signature, action: signature === previousSignature ? 'same' : !force && protectedReading ? 'defer' : 'render' };
}

export function startMonitor(win = window, doc = document) {
  const $ = id => doc.getElementById(id);
  const ui = { jobs: $('jobs'), search: $('job-search'), jobFilter: $('job-filter'), jobCount: $('job-count'), fixed: $('fixed-job'), scope: $('job-scope'), meta: $('job-meta'), selection: $('selection-status'), latest: $('latest-job'), connection: $('connection'), notice: $('notice'), log: $('events'), empty: $('empty'), fresh: $('fresh'), updated: $('updated'), refresh: $('refresh'), pause: $('pause'), theme: $('theme'), filter: $('filter') };
  let selection = updateJobSelection({}, { type: 'snapshot' });
  let messageFollow = true, renderPending = false, drawnSignature = '', scrollBaseline = 0;
  let jobs = [], selected = '', events = [], cursor = 0, hasMore = false, gap = false, observationDetails, catalogHasMore = false, catalogPartial = false, retained = false;
  let paused = false, stopped = false, busy = false, rerun = false, timer = null, generation = 0, unread = 0, lastUpdate = null, hostTheme = '';
  const media = win.matchMedia?.('(prefers-color-scheme: dark)');
  let mode = 'auto';
  try { mode = win.localStorage.getItem('collab-monitor-theme') || 'auto'; } catch { /* Sandboxed storage is optional. */ }
  if (!['auto', 'light', 'dark'].includes(mode)) mode = 'auto';
  ui.theme.value = mode;
  function theme() { doc.documentElement.dataset.theme = mode === 'auto' ? hostTheme || (media?.matches ? 'dark' : 'light') : mode; }
  theme();
  media?.addEventListener?.('change', theme);
  function status(text, tone = 'neutral') { ui.connection.textContent = text; ui.connection.dataset.tone = tone; }
  function showError(error) { status('连接异常 · 状态未知', 'error'); ui.notice.hidden = false; ui.notice.textContent = `读取失败：${error.message || error}。保留上次数据，不代表任务停止。可手动刷新重试。`; }
  function normalNotice() {
    const text = catalogNotice({ gap, observationDetails: jobs.find(job => job.jobId === selected)?.observationDetails ?? observationDetails, hasMore: catalogHasMore, count: jobs.length, partial: catalogPartial });
    ui.notice.hidden = !text;
    ui.notice.textContent = text;
  }
  function updateFresh() {
    ui.fresh.hidden = messageFollow && !renderPending && unread === 0;
    setText(ui.fresh, unread ? `${unread} 条新事件 · 查看最新活动` : '回到最新活动');
  }
  function drawMeta() {
    const job = jobs.find(j => j.jobId === selected);
    setText(ui.meta, job ? jobDetails(job) : selected ? `任务 ${selected}\n当前目录未返回此任务详情；以下仅保留所选 job 的公开历史。` : jobDetails(null));
    ui.meta.dataset.state = job?.state || 'unknown';
    setText(ui.selection, selectionNotice(selection, jobs));
    setText(ui.latest, selection.suspended || selection.mode === 'fixed' ? '恢复自动跟随' : '自动跟随最新任务');
    ui.latest.setAttribute('aria-pressed', String(selection.mode === 'auto'));
    ui.fixed.setAttribute('aria-pressed', String(selection.mode === 'fixed'));
    ui.latest.disabled = false;
    const scope = selection.scopeJob;
    setText(ui.scope, scope && ['cwd', 'sourceBackend', 'backend'].every(key => typeof scope[key] === 'string' && scope[key].trim())
      ? `跟随范围：${jobDirection(scope)} · ${scope.cwd}`
      : selected ? '跟随范围信息不完整：不自动跨项目或猜测来源。' : '初次从当前可读目录选择创建时间最新的任务，再限定同项目 / 来源 / 后端。');
  }
  function createEventCard(row) {
    const card = doc.createElement('article'); card.className = `event ${row.kind}`;
    const header = doc.createElement('header');
    const role = doc.createElement('strong');
    const stamp = doc.createElement('span'); stamp.className = 'timestamp'; header.append(role, stamp);
    const text = doc.createElement('pre'); card.append(header, text);
    card._parts = { role, stamp, text };
    return card;
  }
  function updateEventCard(card, row) {
    const signature = JSON.stringify(row);
    if (card._signature === signature) return;
    card._signature = signature; card.dataset.seq = String(row.seq);
    const { role, stamp, text } = card._parts;
    setText(role, row.role);
    const date = new Date(row.time);
    setText(stamp, `#${row.seq}${Number.isNaN(date.getTime()) ? '' : ' · ' + date.toLocaleTimeString('zh-CN', { hour12: false })}`);
    setText(text, row.text);
    if (row.updates) {
      if (!card._parts.details) {
        const count = doc.createElement('p'); count.className = 'timestamp';
        const details = doc.createElement('details');
        const summary = doc.createElement('summary'); summary.textContent = '展开已记录事件';
        const identity = doc.createElement('p'); identity.className = 'tool-identity';
        identity.textContent = row.toolCallId ? `工具调用 ID：${row.toolCallId}` : '未记录工具调用 ID；不与其他事件合并。';
        const scope = doc.createElement('p'); scope.className = 'timestamp'; scope.textContent = '计数仅依据当前保留的公开事件，不代表完整任务历史。';
        const list = doc.createElement('ol'); list.className = 'tool-history';
        details.append(summary, identity, scope, list); card.append(count, details);
        Object.assign(card._parts, { count, details, list });
      }
      setText(card._parts.count, toolCardSummary(row));
      reconcileNodes(card._parts.list, row.updates.map(update => ({ key: String(update.seq), value: update })), () => doc.createElement('li'), (item, update) => {
        setText(item, [`#${update.seq}`, update.kind, update.occurredAt, update.payload.toolKind, update.payload.status, Number.isInteger(update.payload.exitCode) ? `退出码 ${update.payload.exitCode}` : '', update.late ? '终态后到达；未改变汇总状态' : ''].filter(Boolean).join(' · '));
      });
    }
  }
  function readingSelection() {
    const range = win.getSelection?.();
    return Boolean(range && !range.isCollapsed && (ui.log.contains(range.anchorNode) || ui.log.contains(range.focusNode)));
  }
  function suspendReading() {
    messageFollow = false;
    selection = updateJobSelection(selection, { type: 'reading' });
    drawMeta(); updateFresh();
  }
  function updateEmptyText() {
    setText(ui.empty, !selected ? catalogPartial ? '任务目录暂不可完整读取，尚无法确定是否有任务。可稍后刷新。' : selection.requestedJob ? '正在等待宿主指定任务；不会改选其他项目。' : '暂无可读任务；此面板仅供查看。' : events.length === 0 ? '还没有公开事件。未知状态不等于成功，也不等于失败。' : '当前筛选下没有公开事件。');
  }
  function drawEvents({ force = false, added = 0 } = {}) {
    const rows = visibleEvents(events, ui.filter.value);
    const protectedReading = !messageFollow || readingSelection() || ui.log.contains(doc.activeElement) && doc.activeElement?.tagName === 'SUMMARY';
    const { action, signature } = timelineUpdate(drawnSignature, rows, { force, protectedReading });
    if (action === 'same') return; // Empty pages/new snapshot objects are true DOM no-ops.
    if (action === 'defer') {
      // Freeze the bounded displayed window while reading. The separate live data
      // window still trims to 500. Resume explicitly applies reset/trim atomically.
      renderPending = true; unread += added; updateFresh(); return;
    }
    const oldTop = ui.log.scrollTop;
    const anchor = [...ui.log.children].find(node => node.offsetTop + node.offsetHeight > oldTop);
    const anchorKey = anchor?.dataset.key, anchorOffset = anchor ? anchor.offsetTop - oldTop : 0;
    reconcileNodes(ui.log, rows.map(row => ({ key: timelineKey(row), value: row })), createEventCard, updateEventCard);
    drawnSignature = signature; renderPending = false;
    ui.empty.hidden = rows.length > 0;
    updateEmptyText();
    if (messageFollow) { ui.log.scrollTop = ui.log.scrollHeight; unread = 0; }
    else {
      const replacement = [...ui.log.children].find(node => node.dataset.key === anchorKey);
      ui.log.scrollTop = replacement ? replacement.offsetTop - anchorOffset : oldTop;
    }
    scrollBaseline = ui.log.scrollTop;
    updateFresh();
  }
  function selectJob(jobId) {
    generation++; selected = jobId; events = []; cursor = 0; hasMore = false;
    messageFollow = true; renderPending = false; drawnSignature = '';
    gap = observationGap(gap, jobs.find(j => j.jobId === jobId), undefined, true); observationDetails = jobs.find(j => j.jobId === jobId)?.observationDetails; unread = 0; retained = false;
    setText($('retention'), retentionNotice(retained));
    drawMeta(); drawEvents({ force: true }); normalNotice();
  }
  function drawJobCards() {
    const filtered = filterJobs(jobs, ui.search.value, ui.jobFilter.value);
    setText(ui.jobCount, `${filtered.length} / ${jobs.length} 项`);
    reconcileNodes(ui.jobs, filtered.map(job => ({ key: job.jobId, value: job })), job => {
      const button = doc.createElement('button'); button.type = 'button'; button.className = 'job-card';
      const heading = doc.createElement('span'); heading.className = 'job-card-heading';
      const state = doc.createElement('span'); state.className = 'job-state';
      const time = doc.createElement('time'); heading.append(state, time);
      const session = doc.createElement('strong'); session.className = 'job-session';
      const direction = doc.createElement('span'); direction.className = 'job-direction';
      button.append(heading, session, direction); button._parts = { state, time, session, direction };
      button.addEventListener('click', () => manualSelection(job.jobId));
      return button;
    }, (button, job) => {
      button.setAttribute('aria-pressed', String(job.jobId === selected));
      button.dataset.state = job.state; button.title = jobOptionLabel(job);
      setText(button._parts.state, stateLabel(job.state));
      setText(button._parts.time, jobCardTime(job));
      setText(button._parts.session, job.session || '会话未知');
      setText(button._parts.direction, `${jobDirection(job)} · #${job.jobId.slice(-8)}`);
    });
    $('jobs-empty').hidden = filtered.length > 0;
    setText($('jobs-empty'), !jobs.length ? catalogPartial ? '目录读取不完整，任务数量未知。' : '当前目录暂无可读任务。' : '没有匹配任务；可清空搜索或切换“全部”。');
  }
  function drawJobs(next, listHasMore) {
    catalogHasMore = listHasMore === true;
    if (readingSelection() || ui.log.contains(doc.activeElement) && doc.activeElement?.tagName === 'SUMMARY' || doc.activeElement?.closest?.('.technical')) suspendReading();
    selection = updateJobSelection(selection, { type: 'snapshot' }, next);
    jobs = next;
    if (selection.selected !== selected) selectJob(selection.selected);
    else { gap = observationGap(gap, jobs.find(j => j.jobId === selected)); drawMeta(); if (!selected) drawEvents(); }
    drawJobCards(); updateEmptyText();
  }
  function schedule() {
    win.clearTimeout(timer); timer = null;
    if (stopped) return;
    const delay = pollDelay(jobs, { hidden: doc.hidden, paused, hasMore });
    if (delay !== null) timer = win.setTimeout(() => void refresh(), delay);
  }
  const bridge = createBridge({
    target: win.parent, listen: fn => win.addEventListener('message', fn), unlisten: fn => win.removeEventListener('message', fn),
    onContext(context) { if (['dark', 'light'].includes(context.theme)) { hostTheme = context.theme; theme(); } },
    onInput(args) {
      const previous = selection.lastHostJob;
      selection = updateJobSelection(selection, { type: 'host', jobId: args.jobId });
      if (selection.lastHostJob !== previous) { drawMeta(); if (bridge.ready) void refresh(true); }
    },
    onTeardown: () => stop(),
  });
  async function refresh(manual = false) {
    if (stopped || doc.hidden || (!manual && paused)) return;
    if (busy) { if (manual) rerun = true; return; }
    busy = true; win.clearTimeout(timer); ui.refresh.setAttribute('aria-busy', 'true');
    try {
      if (win.parent === win) throw new Error('请从支持 MCP Apps 的宿主打开；不支持独立网页模式');
      if (!bridge.ready) { status('正在连接宿主…'); await bridge.connect(); }
      if (stopped || doc.hidden || (paused && !manual)) return;
      // A refresh is read-only and never restarts/submits jobs.
      const snapshot = await bridge.callTool('collab_app_snapshot', {});
      if (stopped) return;
      catalogPartial = snapshot.partial === true || snapshot.unavailableCount > 0;
      drawJobs(normalizeJobs(snapshot), snapshot.hasMore);
      const token = generation, jobId = selected;
      if (jobId && !doc.hidden && (!paused || manual)) {
        const page = await bridge.callTool('collab_app_events', { jobId, afterSeq: cursor, limit: 100 });
        if (stopped || token !== generation || selected !== jobId) return;
        const merged = mergePage(events, page, cursor);
        events = merged.events; cursor = merged.nextSeq; hasMore = merged.hasMore;
        gap = observationGap(gap, jobs.find(j => j.jobId === selected), merged);
        observationDetails = page.observationDetails ?? observationDetails;
        retained = (!merged.reset && retained) || merged.trimmed > 0;
        drawEvents({ added: merged.added.length });
        setText($('retention'), retentionNotice(retained));
      }
      normalNotice(); lastUpdate = new Date();
      ui.updated.textContent = `上次同步 ${lastUpdate.toLocaleTimeString('zh-CN', { hour12: false })}${hasMore ? ' · 正在补读' : ''}`;
      status(doc.hidden ? '页面隐藏 · 已暂停' : paused ? '自动刷新已暂停' : '已连接 · 只读', 'ok');
    } catch (error) { hasMore = false; if (!stopped) showError(error); }
    finally {
      busy = false; ui.refresh.setAttribute('aria-busy', 'false');
      if (rerun && !stopped && !doc.hidden) { rerun = false; void refresh(true); } else schedule();
    }
  }
  function stop() { stopped = true; win.clearTimeout(timer); media?.removeEventListener?.('change', theme); bridge.close(); status('连接已关闭'); }
  function manualSelection(jobId) {
    selection = updateJobSelection(selection, { type: 'manual', jobId }, jobs);
    if (selection.selected !== selected) selectJob(selection.selected);
    drawMeta(); drawJobCards(); void refresh(true);
  }
  ui.search.addEventListener('input', drawJobCards);
  ui.jobFilter.addEventListener('change', drawJobCards);
  ui.fixed.addEventListener('click', () => { selection = updateJobSelection(selection, { type: 'fixed' }, jobs); drawMeta(); });
  ui.latest.addEventListener('click', () => {
    selection = updateJobSelection(selection, { type: 'auto' }, jobs);
    if (selection.selected !== selected) selectJob(selection.selected);
    drawMeta(); drawJobCards(); void refresh(true);
  });
  ui.filter.addEventListener('change', () => drawEvents({ force: true }));
  ui.refresh.addEventListener('click', () => void refresh(true));
  ui.pause.addEventListener('click', () => {
    paused = !paused; ui.pause.textContent = paused ? '继续' : '暂停'; ui.pause.setAttribute('aria-pressed', String(paused));
    if (paused) { status('自动刷新已暂停'); schedule(); } else void refresh(true);
  });
  ui.theme.addEventListener('change', () => { mode = ui.theme.value; theme(); try { win.localStorage.setItem('collab-monitor-theme', mode); } catch {} });
  ui.fresh.addEventListener('click', () => {
    messageFollow = true; drawEvents({ force: true }); ui.log.scrollTop = ui.log.scrollHeight;
    scrollBaseline = ui.log.scrollTop; unread = 0; updateFresh(); ui.log.focus({ preventScroll: true });
  });
  ui.log.addEventListener('wheel', event => { if (event.deltaY < 0) suspendReading(); }, { passive: true });
  ui.log.addEventListener('keydown', event => { if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) suspendReading(); });
  ui.log.addEventListener('focusin', event => { if (event.target?.tagName === 'SUMMARY') suspendReading(); });
  ui.log.addEventListener('scroll', () => {
    if (ui.log.scrollTop < scrollBaseline - 1 || !nearBottom(ui.log)) suspendReading();
    scrollBaseline = ui.log.scrollTop;
    // Reading pause is sticky: even a small upward scroll inside the 48px
    // near-bottom tolerance cannot re-enable following. Only the fresh button can.
  });
  doc.addEventListener('selectionchange', () => { if (readingSelection()) suspendReading(); });
  doc.addEventListener('visibilitychange', () => {
    if (doc.hidden) { win.clearTimeout(timer); status('页面隐藏 · 已暂停'); } else if (!paused) void refresh();
  });
  win.addEventListener('pagehide', stop, { once: true });
  win.addEventListener('resize', () => bridge.sizeChanged(Math.ceil(win.innerWidth), Math.min(760, Math.max(480, win.innerHeight))));
  void refresh().then(() => bridge.sizeChanged(Math.ceil(win.innerWidth), 640));
  return { stop };
}
