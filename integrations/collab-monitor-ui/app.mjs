import { createBridge, normalizeJobs, stateLabel, pollDelay, nearBottom, mergePage, observationGap, visibleEvents } from './runtime.mjs';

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
  return job ? `${stateLabel(job.state)} · ${jobDirection(job)}\n会话 ${job.session || '未知'}\n项目 ${job.cwd || '未知'}\n任务 ${job.jobId}\n${jobConnection(job)} · 版本 ${job.version ?? '未知'}` : '请选择任务以查看公开对话与执行活动';
}
export function retentionNotice(trimmed = false) {
  return trimmed ? '界面仅保留最近 500 条事件；完整记录以持久事件存储为准。' : '';
}
export function catalogNotice({ gap = false, hasMore = false, count = 0, partial = false, unavailableCount = 0 } = {}) {
  return [partial || unavailableCount > 0 ? '任务目录不完整：部分记录暂时无法读取或授权已失效；未显示不代表没有任务。' : '',
    gap ? '观测存在缺口：记录可能不完整，不能据此断言没有活动或任务成功。' : '',
    hasMore ? `任务列表仅显示最新 ${count} 项；还有更早任务未列出，不代表记录丢失。当前面板没有任务列表翻页入口；已知 jobId 时可在宿主查询 collab_status / collab_events。` : ''].filter(Boolean).join('\n');
}

export function toolCardSummary(row) {
  return [`保留 ${row.eventCount} 条事件`, `其中 ${row.updateCount} 条更新`, row.durationMs !== null ? `观测起止耗时 ${row.durationMs / 1000} s` : '', row.lateCount ? `终态后 ${row.lateCount} 条事件（汇总状态不变）` : ''].filter(Boolean).join(' · ');
}

export function startMonitor(win = window, doc = document) {
  const $ = id => doc.getElementById(id);
  const ui = { jobs: $('jobs'), meta: $('job-meta'), connection: $('connection'), notice: $('notice'), log: $('events'), empty: $('empty'), fresh: $('fresh'), updated: $('updated'), refresh: $('refresh'), pause: $('pause'), theme: $('theme'), filter: $('filter') };
  let jobs = [], selected = '', requestedJob = '', events = [], cursor = 0, hasMore = false, gap = false, catalogHasMore = false, catalogPartial = false, retained = false;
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
    const text = catalogNotice({ gap, hasMore: catalogHasMore, count: jobs.length, partial: catalogPartial });
    ui.notice.hidden = !text;
    ui.notice.textContent = text;
  }
  function updateFresh() { ui.fresh.hidden = unread === 0; ui.fresh.textContent = `${unread} 条新事件 · 查看最新`; }
  function drawMeta() {
    const job = jobs.find(j => j.jobId === selected);
    ui.meta.textContent = jobDetails(job);
    ui.meta.dataset.state = job?.state || 'unknown';
  }
  function drawEvents({ reset = false, added = 0 } = {}) {
    const follow = reset || nearBottom(ui.log);
    const oldTop = ui.log.scrollTop;
    const rows = visibleEvents(events, ui.filter.value);
    // Preserve the first visible event when final-message replacement changes earlier heights.
    const anchor = [...ui.log.children].find(node => node.offsetTop >= oldTop);
    const anchorSeq = anchor?.dataset.seq, anchorOffset = anchor ? anchor.offsetTop - oldTop : 0;
    const openDetails = new Set([...ui.log.querySelectorAll('details[open]')].map(node => node.dataset.key));
    const focusedDetail = ui.log.contains(doc.activeElement) && doc.activeElement?.tagName === 'SUMMARY' ? doc.activeElement.parentElement.dataset.key : null;
    const fragment = doc.createDocumentFragment();
    for (const row of rows) {
      const card = doc.createElement('article'); card.className = `event ${row.kind}`; card.dataset.seq = String(row.seq);
      const header = doc.createElement('header');
      const role = doc.createElement('strong'); role.textContent = row.role;
      const stamp = doc.createElement('span'); stamp.className = 'timestamp';
      const date = new Date(row.time);
      stamp.textContent = `#${row.seq}${Number.isNaN(date.getTime()) ? '' : ' · ' + date.toLocaleTimeString('zh-CN', { hour12: false })}`;
      header.append(role, stamp);
      const text = doc.createElement('pre'); text.textContent = row.text;
      card.append(header, text);
      if (row.updates) {
        const count = doc.createElement('p'); count.className = 'timestamp'; count.textContent = toolCardSummary(row); card.append(count);
        const details = doc.createElement('details');
        details.dataset.key = JSON.stringify([row.jobId, row.toolCallId || row.seq]); details.open = openDetails.has(details.dataset.key);
        const summary = doc.createElement('summary'); summary.textContent = '展开已记录事件'; details.append(summary);
        const identity = doc.createElement('p'); identity.className = 'tool-identity'; identity.textContent = row.toolCallId ? `工具调用 ID：${row.toolCallId}` : '未记录工具调用 ID；不与其他事件合并。'; details.append(identity);
        const scope = doc.createElement('p'); scope.className = 'timestamp'; scope.textContent = '计数仅依据当前保留的公开事件，不代表完整任务历史。'; details.append(scope);
        const list = doc.createElement('ol'); list.className = 'tool-history';
        for (const update of row.updates) {
          const item = doc.createElement('li');
          item.textContent = [`#${update.seq}`, update.kind, update.occurredAt, update.payload.toolKind, update.payload.status, Number.isInteger(update.payload.exitCode) ? `退出码 ${update.payload.exitCode}` : '', update.late ? '终态后到达；未改变汇总状态' : ''].filter(Boolean).join(' · ');
          list.append(item);
        }
        details.append(list); card.append(details);
      }
      fragment.append(card);
    }
    ui.log.replaceChildren(fragment);
    if (focusedDetail) [...ui.log.querySelectorAll('details')].find(node => node.dataset.key === focusedDetail)?.querySelector('summary')?.focus({ preventScroll: true });
    ui.empty.hidden = rows.length > 0;
    ui.empty.textContent = !selected ? '暂无任务。请先在宿主对话中创建协作任务；此面板仅供查看。' : events.length === 0 ? '还没有公开事件。未知状态不等于成功，也不等于失败。' : '当前筛选下没有公开事件。';
    if (follow && !focusedDetail) { ui.log.scrollTop = ui.log.scrollHeight; unread = 0; }
    else {
      const replacement = [...ui.log.children].find(node => node.dataset.seq === anchorSeq);
      ui.log.scrollTop = replacement ? replacement.offsetTop - anchorOffset : oldTop;
      unread += added;
    }
    updateFresh();
  }
  function selectJob(jobId) {
    generation++; selected = jobId; events = []; cursor = 0; hasMore = false;
    gap = observationGap(gap, jobs.find(j => j.jobId === jobId), undefined, true); unread = 0; retained = false;
    $('retention').textContent = retentionNotice(retained);
    ui.jobs.value = selected; drawMeta(); drawEvents({ reset: true }); normalNotice();
  }
  function drawJobs(next, listHasMore) {
    catalogHasMore = listHasMore === true;
    const changed = jobs.length !== next.length || jobs.some((job, i) => job.jobId !== next[i].jobId || jobOptionLabel(job) !== jobOptionLabel(next[i]));
    jobs = next;
    if (changed) {
      const options = doc.createDocumentFragment();
      if (!jobs.length) { const option = doc.createElement('option'); option.value = ''; option.textContent = '暂无协作任务'; options.append(option); }
      for (const job of jobs) { const option = doc.createElement('option'); option.value = job.jobId; option.textContent = jobOptionLabel(job); options.append(option); }
      ui.jobs.replaceChildren(options);
    }
    const desired = jobs.some(j => j.jobId === requestedJob) ? requestedJob : jobs.some(j => j.jobId === selected) ? selected : jobs[0]?.jobId || '';
    requestedJob = '';
    if (desired !== selected) selectJob(desired);
    else { gap = observationGap(gap, jobs.find(j => j.jobId === selected)); ui.jobs.value = selected; drawMeta(); }
    ui.jobs.disabled = !jobs.length;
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
    onInput(args) { if (typeof args.jobId === 'string') { requestedJob = args.jobId; if (bridge.ready) void refresh(true); } },
    onTeardown: () => stop(),
  });
  async function refresh(manual = false) {
    if (stopped || doc.hidden || (!manual && paused)) return;
    if (busy) { if (manual) rerun = true; return; }
    busy = true; win.clearTimeout(timer); ui.refresh.disabled = true; ui.refresh.textContent = '正在读取…';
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
        retained = (!merged.reset && retained) || merged.trimmed > 0;
        drawEvents({ reset: merged.reset, added: merged.added.length });
        $('retention').textContent = retentionNotice(retained);
      }
      normalNotice(); lastUpdate = new Date();
      ui.updated.textContent = `上次同步 ${lastUpdate.toLocaleTimeString('zh-CN', { hour12: false })}${hasMore ? ' · 正在补读' : ''}`;
      status(doc.hidden ? '页面隐藏 · 已暂停' : paused ? '自动刷新已暂停' : '已连接 · 只读', 'ok');
    } catch (error) { hasMore = false; if (!stopped) showError(error); }
    finally {
      busy = false; ui.refresh.disabled = false; ui.refresh.textContent = '刷新';
      if (rerun && !stopped && !doc.hidden) { rerun = false; void refresh(true); } else schedule();
    }
  }
  function stop() { stopped = true; win.clearTimeout(timer); media?.removeEventListener?.('change', theme); bridge.close(); status('连接已关闭'); }
  ui.jobs.addEventListener('change', () => { selectJob(ui.jobs.value); void refresh(true); });
  ui.filter.addEventListener('change', () => drawEvents({ reset: true }));
  ui.refresh.addEventListener('click', () => void refresh(true));
  ui.pause.addEventListener('click', () => {
    paused = !paused; ui.pause.textContent = paused ? '继续' : '暂停'; ui.pause.setAttribute('aria-pressed', String(paused));
    if (paused) { status('自动刷新已暂停'); schedule(); } else void refresh(true);
  });
  ui.theme.addEventListener('change', () => { mode = ui.theme.value; theme(); try { win.localStorage.setItem('collab-monitor-theme', mode); } catch {} });
  ui.fresh.addEventListener('click', () => { ui.log.scrollTop = ui.log.scrollHeight; unread = 0; updateFresh(); ui.log.focus(); });
  ui.log.addEventListener('scroll', () => { if (nearBottom(ui.log)) { unread = 0; updateFresh(); } });
  doc.addEventListener('visibilitychange', () => {
    if (doc.hidden) { win.clearTimeout(timer); status('页面隐藏 · 已暂停'); } else if (!paused) void refresh();
  });
  win.addEventListener('pagehide', stop, { once: true });
  win.addEventListener('resize', () => bridge.sizeChanged(Math.ceil(win.innerWidth), Math.min(760, Math.max(480, win.innerHeight))));
  void refresh().then(() => bridge.sizeChanged(Math.ceil(win.innerWidth), 640));
  return { stop };
}
