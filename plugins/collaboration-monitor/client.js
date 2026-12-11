window.__ModuleLoader__.load({
  id: '@local/collaboration-monitor',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'collaborationMonitor';
    const ID = '@local/collaboration-monitor';
    const dictionaries = {
      en: {
        title: 'Collaboration', description: 'Read public tasks and replies', readonly: 'Read-only observations',
        overview: 'Task monitor', scope: 'About this view', tasks: 'Tasks', search: 'Search tasks', searchHint: 'Session, backend, directory or ID', all: 'All', active: 'Active', attention: 'Needs attention', noMatches: 'No tasks match these filters.', clearSearch: 'Clear filters', choose: 'Choose a task to read its public history.', changeTask: 'Change task', hideTasks: 'Hide task list', selected: 'Selected task', details: 'Task details', backend: 'Backend', session: 'Session', cwd: 'Working directory', jobId: 'Task ID', requestId: 'Request ID', channelId: 'Channel ID', updated: 'Last stored update', recorded: 'Stored state', pause: 'Pause updates', resume: 'Resume updates', manualPaused: 'Automatic updates paused', refresh: 'Read one page', auto: 'Automatic updates', cadence: 'Reads every 1 s for active tasks, otherwise every 3.5 s. Hidden panels pause automatically.', pauseHint: 'Only this view is paused. Tasks keep running; resume updates to read more.', loaded: 'Loaded events', cursor: 'Read through event', historyEnd: 'Caught up with stored history', historyMore: 'More stored events to read', publicOnly: 'Public messages only', activityHint: 'Recorded task and tool events', eventDetails: 'Event details', kind: 'Event type', reason: 'Reason', code: 'Code', exitCode: 'Exit code', toolKind: 'Tool type', droppedEvents: 'Dropped events', deliveryUncertain: 'Delivery uncertain', yes: 'Yes', no: 'No', version: 'Version', status: 'Status', event: 'Recorded event', errorHint: 'Previously loaded observations stay visible. Retry the read; no task will be restarted.', emptyTitle: 'No recorded tasks yet', emptyMessages: 'No public replies yet', emptyActivity: 'No recorded activity yet',
        event_request_accepted: 'Request accepted', event_job_running: 'Task running', event_job_cancelling: 'Cancellation requested', event_job_completed: 'Task completed', event_job_failed: 'Task failed', event_job_cancelled: 'Cancellation confirmed', event_job_unknown: 'Outcome unknown', event_job_state: 'State recorded', event_observation_gap: 'Observation gap',
        transport: 'Connection', desktopBridge: 'Desktop bridge', transportUnknown: 'Connection not recorded', recordedSourceHint: 'Direction uses the source recorded by the trusted submission entry point.', listPartial: 'Some registered history is temporarily unavailable. This list is incomplete; reading again does not resend tasks.', textBounded: 'This expanded view reached its text limit; the retained source has not been changed.', selectedOutsideList: 'The selected task is outside the current list or temporarily unavailable. Loaded observations remain visible; no task is restarted.',
        storeScope: 'Authorized local task history', namespace: 'Session namespace', namespaceAntigravity: 'Antigravity namespace', namespaceUnknown: 'Namespace not recorded', originalTime: 'Original time / display zone', namespaceHint: 'Based on the session naming convention, not verified identity. The requesting application is not recorded.', sourceUnknown: 'Source not recorded', sourceHint: 'The requesting application is not recorded. The backend identifies the execution target, not the source.', direction: 'Source / execution target', timeZoneHint: 'Times use this browser’s local time zone (24-hour clock). Hover over a time for its original ISO value and time zone.',
        source: 'Public tasks in the configured collaboration stores and registered desktop history, within this owner view’s access; not filtered to this DSH session. Other products’ independent chats are not imported.', select: 'Task', empty: 'Start a collaboration task through an authorized entry point to record it here. This view never starts tasks or imports legacy runner traces.', loading: 'Reading…', ready: 'Observations loaded', error: 'Read unavailable', retry: 'Retry',
        conversation: 'Conversation', activity: 'Activity', noMessages: 'No public messages in this page.', noActivity: 'No activity in this page.', partial: 'Partial reply', complete: 'Recorded message', user: 'Requester', assistant: 'Assistant',
        next: 'Read next event page', reset: 'Read history from beginning', bounded: 'Only the latest 500 loaded events are held here. Read history again to inspect earlier entries.',
        gap: 'Observation gap: the stored history may be incomplete.', stale: 'Persisted state is not reconciled by this viewer; a running label does not prove the process is alive.', truncated: 'Source text was truncated.', preview: 'Preview shortened; expand to read retained text.', expand: 'Read full retained message', moreText: 'Read more text',
        listLimit: 'Only the newest 100 tasks are listed; this store has more.', latest: 'Follow latest messages', follow: 'Following latest messages', paused: 'Updates paused while hidden', unknown: 'Unknown',
        toolObservations: 'Retained events', toolUpdates: 'Update events', toolDuration: 'Observed start-to-finish', toolLate: 'After terminal state; summary unchanged', toolLateCount: 'Post-terminal events', toolHistory: 'Expand recorded events', toolWindow: 'Counts cover retained public events only, not the full task history.',
        toolId: 'Tool call', tool_started: 'Started', tool_updated: 'Updated', tool_completed: 'Completed', tool_failed: 'Failed', tool_pending: 'Pending', tool_in_progress: 'In progress', tool_cancelled: 'Cancelled',
        state_accepted: 'Accepted', state_running: 'Running', state_cancelling: 'Cancellation requested', state_cancelled: 'Cancellation confirmed', state_completed: 'Completed', state_failed: 'Failed', state_unknown: 'Unknown outcome',
      },
      zh: {
        title: '协作', description: '查看公开任务与回复', readonly: '只读观测',
        overview: '任务监控', scope: '关于此视图', tasks: '任务', search: '搜索任务', searchHint: '会话、后端、目录或 ID', all: '全部', active: '进行中', attention: '需留意', noMatches: '没有匹配当前筛选的任务。', clearSearch: '清除筛选', choose: '选择任务，查看已记录的公开历史。', changeTask: '切换任务', hideTasks: '收起任务列表', selected: '当前任务', details: '任务详情', backend: '后端', session: '会话', cwd: '工作目录', jobId: '任务 ID', requestId: '请求 ID', channelId: '通道 ID', updated: '最近存储更新', recorded: '存储状态', pause: '暂停更新', resume: '恢复更新', manualPaused: '自动更新已暂停', refresh: '读取一页', auto: '自动更新', cadence: '有进行中任务时每 1 秒读取，否则每 3.5 秒读取。面板隐藏时自动暂停。', pauseHint: '仅暂停此视图，任务仍会运行。恢复自动更新后继续读取。', loaded: '已载入事件', cursor: '已读到事件', historyEnd: '已读完当前存储历史', historyMore: '还有存储事件待读取', publicOnly: '仅公开消息', activityHint: '已记录的任务与工具事件', eventDetails: '事件详情', kind: '事件类型', reason: '原因', code: '代码', exitCode: '退出码', toolKind: '工具类型', droppedEvents: '丢弃事件数', deliveryUncertain: '交付状态不确定', yes: '是', no: '否', version: '版本', status: '状态', event: '已记录事件', errorHint: '已载入的观测仍保留。重试仅重新读取，不会重新启动任务。', emptyTitle: '暂无任务记录', emptyMessages: '暂无公开回复', emptyActivity: '暂无执行活动',
        event_request_accepted: '请求已接受', event_job_running: '任务运行中', event_job_cancelling: '已请求取消', event_job_completed: '任务已完成', event_job_failed: '任务失败', event_job_cancelled: '已确认取消', event_job_unknown: '结果未知', event_job_state: '已记录状态', event_observation_gap: '观测缺口',
        transport: '连接方式', desktopBridge: '桌面桥接', transportUnknown: '未记录连接方式', recordedSourceHint: '方向采用受控提交入口记录的来源字段。', listPartial: '部分已登记历史暂时无法读取，当前列表不完整；重新读取不会重发任务。', textBounded: '此展开视图已达到正文显示上限，保留的源正文未被更改。', selectedOutsideList: '当前任务不在本次列表中或暂时无法读取。已载入的观测仍保留，不会重新启动任务。',
        storeScope: '已授权本地任务历史', namespace: '会话命名空间', namespaceAntigravity: 'Antigravity 命名空间', namespaceUnknown: '未记录命名空间', originalTime: '原始时间 / 显示时区', namespaceHint: '依据会话命名空间，非身份验证；记录中没有请求应用的权威来源字段。', sourceUnknown: '来源未记录', sourceHint: '记录中没有请求应用的权威来源字段。后端仅表示执行目标，不代表请求来源。', direction: '来源 / 执行目标', timeZoneHint: '时间按本机浏览器时区显示（24 小时制）；悬停可查看原始 ISO 时间与时区。',
        source: '显示配置的协作存储与已登记桌面历史中、此 owner 视图有权读取的公开任务，不按当前 DSH 会话筛选；不导入其他产品的独立聊天。', select: '任务', empty: '通过已授权的协作入口启动任务后，这里会显示记录。本视图不会启动任务，也不导入旧 runner 的 trace。', loading: '读取中…', ready: '已读取观测', error: '读取不可用', retry: '重试',
        conversation: '对话', activity: '执行活动', noMessages: '本页暂无公开消息。', noActivity: '本页暂无活动。', partial: '部分回复', complete: '已记录消息', user: '请求方', assistant: '助手',
        next: '读取下一页事件', reset: '从头读取历史', bounded: '界面仅保留最近读到的 500 条事件。可从头读取历史检查更早记录。',
        gap: '观测存在缺口：已存历史可能不完整。', stale: '本视图不执行状态恢复；“运行中”仅是最后存储状态，不证明进程仍存活。', truncated: '源正文已截断。', preview: '预览已缩短；可展开读取保留正文。', expand: '读取完整保留消息', moreText: '继续读取正文',
        listLimit: '仅列出最新 100 个任务；存储中还有更多任务。', latest: '跟随最新消息', follow: '正在跟随最新消息', paused: '隐藏时暂停更新', unknown: '未知',
        toolObservations: '保留事件', toolUpdates: '更新事件', toolDuration: '观测起止耗时', toolLate: '终态后到达；未改变汇总状态', toolLateCount: '终态后事件', toolHistory: '展开已记录事件', toolWindow: '计数仅依据当前保留的公开事件，不代表完整任务历史。',
        toolId: '工具调用', tool_started: '已开始', tool_updated: '已更新', tool_completed: '已完成', tool_failed: '失败', tool_pending: '等待中', tool_in_progress: '进行中', tool_cancelled: '已取消',
        state_accepted: '已接受', state_running: '运行中', state_cancelling: '已请求取消', state_cancelled: '已确认取消', state_completed: '已完成', state_failed: '失败', state_unknown: '结果未知',
      },
    };

    // Mirrored in the standalone DSH client; parity-tested without a renderer.
    // This is a display fold of the retained public window, never a new projection.
    function toolActivities(events) {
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


    function toolLabel(event, t) {
      if (!event.kind.startsWith('tool.')) return event.kind;
      const state = event.payload?.status ?? event.kind.slice(5);
      const label = dictionaries.en[`tool_${state}`] ? t(`tool_${state}`) : t('unknown');
      return `${t('toolId')}${event.payload?.toolKind ? ` · ${event.payload.toolKind}` : ''} · ${label}`;
    }

    /** Pure bounded fold; final answer replaces provisional assistant text, not the user request. */
    function messages(events) {
      const rows = [];
      for (const event of events) {
        if (!event.kind.startsWith('message.') || typeof event.payload?.text !== 'string') continue;
        const finalAnswer = event.actor?.role === 'assistant' && event.messageId === `${event.jobId}:answer`;
        if (finalAnswer) {
          for (let i = rows.length - 1; i >= 0; i--) if (rows[i].partial && rows[i].actor?.role === 'assistant') rows.splice(i, 1);
        }
        const partial = event.kind === 'message.delta' || event.kind === 'message.started';
        const previous = rows.at(-1);
        if (partial && previous?.partial && !previous.previewTruncated && !event.payload.previewTruncated && previous.messageId === event.messageId && previous.actor?.role === event.actor?.role) {
          previous.text += event.payload.text;
          previous.sourceTruncated ||= event.payload.truncated === true;
          previous.previewTruncated ||= event.payload.previewTruncated === true;
        } else {
          const existing = event.messageId && rows.findIndex(row => row.messageId === event.messageId);
          const row = { ...event, text: event.payload.text, partial, sourceTruncated: event.payload.truncated === true, previewTruncated: event.payload.previewTruncated === true };
          if (!partial && existing !== false && existing !== undefined && existing >= 0) rows[existing] = row;
          else rows.push(row);
        }
      }
      return rows;
    }

    /** Reset replaces a snapshot window; it never invents an observation gap. */
    function mergeEventPage(state, page) {
      const reset = page.reset === true;
      const bySeq = new Map((reset ? [] : state.events).map(event => [event.seq, event]));
      for (const event of page.events) {
        if (reset || event.seq > state.cursor) bySeq.set(event.seq, event);
      }
      const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
      return {
        events: merged.slice(-500), cursor: page.nextSeq, hasMore: page.hasMore === true,
        gap: state.gap || page.gap === true || page.observationGap === true,
        clipped: (reset ? false : state.clipped) || merged.length > 500,
        windowVersion: (state.windowVersion ?? 0) + (reset ? 1 : 0),
      };
    }

    /** Transport-independent controller. A single pending read, bounded pages, no mutations or retries of tasks. */
    function createController({ call, onChange, timers = globalThis }) {
      let state = { jobs: [], selected: '', events: [], cursor: 0, hasMore: false, gap: false, clipped: false, windowVersion: 0, listMore: false, listPartial: false, unavailableCount: 0, loading: false, error: '', paused: true };
      let disposed = false, visible = false, timer, request, generation = 0;
      const publish = patch => { if (disposed) return; state = { ...state, ...patch }; onChange(state); };
      const clear = () => { if (timer !== undefined) timers.clearTimeout(timer); timer = undefined; };
      const active = () => state.jobs.some(j => ['accepted', 'running', 'cancelling'].includes(j.state));
      const schedule = () => { clear(); if (visible && !disposed) timer = timers.setTimeout(() => { void refresh(); }, active() ? 1000 : 3500); };
      async function refresh() {
        if (disposed || !visible || request) return;
        clear();
        const own = ++generation;
        const abort = new AbortController(); request = abort;
        const timeout = timers.setTimeout(() => abort.abort(), 10000);
        publish({ loading: true, error: '' });
        try {
          const listing = await call('list', { limit: 100 }, abort.signal);
          if (disposed || own !== generation) return;
          const selected = state.selected || listing.jobs[0]?.jobId || '';
          publish({ jobs: listing.jobs, listMore: listing.hasMore, listPartial: listing.partial === true || listing.unavailableCount > 0, unavailableCount: listing.unavailableCount ?? 0, selected });
          if (selected) {
            const page = await call('events', { jobId: selected, afterSeq: state.cursor, limit: 50 }, abort.signal);
            if (disposed || own !== generation) return;
            publish(mergeEventPage(state, page));
          }
        } catch (error) {
          if (!disposed && own === generation && visible) publish({ error: typeof error?.code === 'string' ? error.code : 'monitor/read-failed' });
        } finally {
          timers.clearTimeout(timeout);
          if (request === abort) request = undefined;
          if (!disposed && own === generation) { publish({ loading: false }); schedule(); }
        }
      }
      function reset(selected) {
        generation++; request?.abort(); request = undefined; clear();
        publish({ selected, events: [], cursor: 0, hasMore: false, gap: false, clipped: false, windowVersion: state.windowVersion + 1, error: '', loading: false });
        void refresh();
      }
      return {
        refresh,
        select: id => reset(id),
        reset: () => reset(state.selected),
        visible(value) {
          if (visible === value || disposed) return;
          visible = value; publish({ paused: !value });
          if (value) void refresh();
          else { generation++; clear(); request?.abort(); request = undefined; publish({ loading: false }); }
        },
        dispose() { disposed = true; generation++; clear(); request?.abort(); request = undefined; },
      };
    }

    /** Display-only naming hint: a session prefix is never authenticated origin. */
    function taskPresentation(job, t) {
      const session = typeof job?.session === 'string' ? job.session : '';
      const namespaced = session.startsWith('agy-');
      const title = (namespaced ? session.slice(4) : session).trim() || t('unknown');
      const names = { dsh: 'DSH', codex: 'Codex', antigravity: 'Antigravity' };
      const backend = Object.hasOwn(names, job?.backend) ? names[job.backend] : t('unknown');
      const source = Object.hasOwn(names, job?.sourceBackend) ? names[job.sourceBackend] : t('sourceUnknown');
      const transport = job?.transport === 'acp' ? 'ACP' : job?.transport === 'desktop-bridge' ? t('desktopBridge') : t('transportUnknown');
      return { title, session, namespace: namespaced ? t('namespaceAntigravity') : t('namespaceUnknown'), direction: `${source} → ${backend}`, transport, hint: t(Object.hasOwn(names, job?.sourceBackend) ? 'recordedSourceHint' : namespaced ? 'namespaceHint' : 'sourceHint') };
    }

    /** Require an unambiguous ISO instant; do not coerce missing values into epoch. */
    function localTime(value, unknown, timeZone) {
      const fallback = { text: unknown, dateTime: undefined, title: undefined };
      if (typeof value !== 'string') return fallback;
      const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
      if (!match) return fallback;
      const [, year, month, day, hour, minute, second, zone] = match;
      const y = Number(year), m = Number(month), d = Number(day);
      const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
      const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
      if (m < 1 || m > 12 || d < 1 || d > days[m - 1] || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59 || (zone !== 'Z' && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4)) > 59))) return fallback;
      const date = new Date(value);
      if (!Number.isFinite(date.getTime())) return fallback;
      try {
        // Gregorian, unambiguous Y-M-D and h23 even if the browser locale uses a 12-hour clock.
        // Omitting timeZone deliberately follows the browser, never the Host/server zone.
        const format = new Intl.DateTimeFormat('en-GB', { calendar: 'gregory', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', ...(timeZone ? { timeZone } : {}) });
        const parts = Object.fromEntries(format.formatToParts(date).map(part => [part.type, part.value]));
        return { text: `${parts.year.padStart(4, '0')}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`, dateTime: date.toISOString(), title: `${value} · ${format.resolvedOptions().timeZone}` };
      } catch { return fallback; }
    }

    function Time({ value, t }) {
      const display = localTime(value, t('unknown'));
      return h(display.dateTime ? 'time' : 'span', { dateTime: display.dateTime, title: display.title }, display.text);
    }

    function filterJobs(jobs, query = '', filter = 'all') {
      const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
      return jobs.filter(job => {
        if (filter === 'active' && !['accepted', 'running', 'cancelling'].includes(job.state)) return false;
        if (filter === 'attention' && !['failed', 'unknown'].includes(job.state) && !job.observationGap) return false;
        const haystack = [job.session, job.backend, job.sourceBackend, job.transport, job.cwd, job.jobId, job.requestId, job.channelId].filter(value => typeof value === 'string').join(' ').toLocaleLowerCase();
        return terms.every(term => haystack.includes(term));
      });
    }
    function shouldPoll({ visible, hidden, aborted, paused }) {
      return Boolean(visible && !hidden && !aborted && !paused);
    }
    function activityLabel(event, t) {
      if (event.kind.startsWith('tool.')) return toolLabel(event, t);
      const key = `event_${event.kind.replaceAll('.', '_')}`;
      return dictionaries.en[key] ? t(key) : t('event');
    }
    function activityFields(event, t) {
      const payload = event.payload ?? {};
      return ['state', 'status', 'toolKind', 'exitCode', 'code', 'reason', 'version', 'droppedEvents', 'deliveryUncertain'].flatMap(key => {
        const value = payload[key];
        if (!['string', 'number', 'boolean'].includes(typeof value)) return [];
        const stateKey = `${key === 'status' ? 'tool' : 'state'}_${value}`;
        const text = ['state', 'status'].includes(key) ? (dictionaries.en[stateKey] ? t(stateKey) : t('unknown')) : typeof value === 'boolean' ? t(value ? 'yes' : 'no') : String(value);
        return [[t(key === 'state' ? 'recorded' : key), text]];
      });
    }
    const css = `
.cm-panel{height:100%;width:100%;min-height:0;min-width:0;max-width:100%;max-height:100%;box-sizing:border-box;display:grid;grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr) auto;font:inherit;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);overflow:hidden;overflow-wrap:anywhere;container-type:inline-size}
.cm-panel *{box-sizing:border-box;min-width:0}.cm-panel p,.cm-panel h2,.cm-panel h3{margin:0}.cm-panel h2{font-size:16px;line-height:1.4;font-weight:600}.cm-panel h3{font-size:14px;line-height:1.5;font-weight:600}
.cm-panel button,.cm-panel input{font:inherit;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l3);border-radius:8px;padding:6px 10px;min-height:32px;max-width:100%}.cm-panel button{cursor:pointer;white-space:normal;overflow-wrap:anywhere;text-align:center}.cm-panel button:disabled{opacity:.55;cursor:default}.cm-panel button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}.cm-panel button:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active)}
.cm-panel :is(button,input,summary,[tabindex]):focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}.cm-panel input::placeholder{color:var(--dsw-alias-label-secondary);opacity:1}.cm-panel summary{cursor:pointer;padding:6px 0;overflow-wrap:anywhere}.cm-panel summary:hover{color:var(--dsw-alias-label-primary)}
.cm-header{padding:12px 16px;border-bottom:1px solid var(--dsw-alias-border-l2);display:grid;gap:8px;flex:none}.cm-heading,.cm-row{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}.cm-eyebrow,.cm-meta{font-size:12px;color:var(--dsw-alias-label-secondary)}.cm-badge{font-size:12px;line-height:1.4;padding:3px 8px;border-radius:8px;background:var(--dsw-alias-card-fill);border:1px solid var(--dsw-alias-border-l2);overflow-wrap:anywhere}.cm-state{display:inline-flex;align-items:center;gap:6px}.cm-dot{width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-label-secondary);flex:none}.cm-state[data-state=running] .cm-dot,.cm-state[data-state=accepted] .cm-dot{background:var(--dsw-alias-state-business-primary)}.cm-state[data-state=completed] .cm-dot{background:var(--dsw-alias-state-done-primary)}.cm-state[data-state=failed] .cm-dot{background:var(--dsw-alias-state-error-primary)}
.cm-body{min-width:0;min-height:0;max-width:100%;overflow:auto;overscroll-behavior:contain;padding:12px 16px;display:block;overflow-wrap:anywhere}.cm-panel .cm-body>*+*{margin-top:12px}.cm-section{display:grid;gap:8px;flex:none}.cm-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.cm-actions>*{max-width:100%}.cm-search{display:grid;gap:4px}.cm-search input{width:100%;min-height:36px}.cm-filters{display:flex;flex-wrap:wrap;gap:4px}.cm-filters button{border-color:transparent;background:transparent;font-size:12px}.cm-panel button[aria-pressed=true]{background:var(--dsw-alias-interactive-bg-active);border-color:var(--dsw-alias-border-selected);font-weight:600}
.cm-task-list{list-style:none;margin:0;padding:2px;display:grid;gap:8px;max-height:240px;overflow:auto;overscroll-behavior:contain}.cm-task-list li{min-width:0}.cm-panel .cm-task{width:100%;display:grid;gap:6px;text-align:left;padding:10px 12px;border-radius:10px;background:var(--dsw-alias-card-fill);border-color:var(--dsw-alias-border-l2)}.cm-panel .cm-task[aria-pressed=true]{border-color:var(--dsw-alias-border-selected);background:var(--dsw-alias-interactive-bg-active)}.cm-task-name{font-weight:600;white-space:normal;overflow-wrap:anywhere;flex:1 1 140px;max-width:100%}.cm-task-meta{display:flex;gap:4px 8px;align-items:flex-start;justify-content:space-between;flex-wrap:wrap}.cm-task-backend{flex:1 1 160px;white-space:normal;overflow-wrap:anywhere}.cm-task-id{font-size:12px;overflow-wrap:anywhere}.cm-connection{display:block;white-space:normal;overflow-wrap:anywhere}.cm-selected{padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-card-fill);display:grid;gap:8px}.cm-details{font-size:12px;color:var(--dsw-alias-label-secondary)}.cm-details[open] summary{margin-bottom:4px}.cm-definition{display:grid;gap:8px;margin:0}.cm-definition>div{display:grid;grid-template-columns:minmax(72px,.3fr) minmax(0,1fr);gap:8px}.cm-definition dt{color:var(--dsw-alias-label-secondary)}.cm-definition dd{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-label-primary)}
.cm-warning,.cm-error{padding:10px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-state-warn-tertiary);color:var(--dsw-alias-label-primary);font-size:12px;display:grid;gap:8px}.cm-error{background:var(--dsw-alias-card-fill)}.cm-error strong{font-size:13px}.cm-segment{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:4px;background:var(--dsw-alias-card-fill);border:1px solid var(--dsw-alias-border-l2);padding:4px;border-radius:10px}.cm-segment button{border-color:transparent;background:transparent}.cm-count{font-size:12px;margin-inline-start:6px;font-weight:400}.cm-feed{display:grid;gap:12px;min-height:96px}.cm-message{display:grid;gap:8px;padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}.cm-message[data-role=user]{background:var(--dsw-alias-card-fill)}.cm-message-body{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.65}.cm-message-head{display:grid;gap:4px}.cm-event{border-radius:8px;padding:10px 12px;gap:6px;background:var(--dsw-alias-card-fill)}.cm-event h3{font-size:13px}.cm-event-note{white-space:pre-wrap}.cm-empty{display:grid;gap:8px;padding:20px 12px;text-align:center;border:1px dashed var(--dsw-alias-border-l3);border-radius:10px;color:var(--dsw-alias-label-secondary)}.cm-empty strong{font-size:14px;color:var(--dsw-alias-label-primary)}.cm-fulltext{display:grid;gap:8px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l2)}
.cm-tool-history{margin:8px 0 0;padding-inline-start:20px;display:grid;gap:12px;overflow-wrap:anywhere}
.cm-footer{flex:none;display:grid;gap:8px;padding:12px 16px;border-top:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base)}.cm-footer .cm-actions>button{flex:1 1 100px}.cm-pagination{display:grid;gap:8px;border-top:1px solid var(--dsw-alias-border-l2);padding-top:12px}.cm-pagination button{width:100%}.cm-path{overflow-wrap:anywhere;white-space:pre-wrap}.cm-scope{border-top:1px solid var(--dsw-alias-border-l2);padding-top:4px}.cm-scope p+p{margin-top:8px}
@container (max-width:360px){.cm-header,.cm-footer{padding:12px}.cm-body{padding:12px}.cm-task-list{max-height:208px}.cm-task .cm-row{align-items:flex-start}.cm-task .cm-badge{font-size:12px}.cm-definition>div{grid-template-columns:minmax(0,1fr);gap:2px}}
`;

    /** One exact event per text reader; no React or DOM needed to verify paging and disposal. */
    function createTextController({ call, jobId, seq, onChange, timers = globalThis }) {
      const maxText = 16 * 1024 * 1024;
      let state = { text: '', cursor: 0, more: true, busy: false, error: '', sourceTruncated: false, bounded: false };
      let disposed = false, pending, timeout;
      const publish = patch => { if (!disposed) { state = { ...state, ...patch }; onChange(state); } };
      async function load() {
        if (disposed || pending || !state.more || state.bounded) return;
        const abort = new AbortController(); pending = abort;
        const offset = state.cursor;
        const limit = Math.min(32768, maxText - offset);
        timeout = timers.setTimeout(() => abort.abort(), 10000);
        publish({ busy: true, error: '' });
        try {
          const page = await call('text', { jobId, seq, offset, limit }, abort.signal);
          if (disposed || pending !== abort || abort.signal.aborted) return;
          if (typeof page.text !== 'string' || page.text.length > limit || !Number.isSafeInteger(page.nextOffset) || page.nextOffset !== offset + page.text.length || typeof page.hasMore !== 'boolean' || (page.hasMore && page.nextOffset <= offset)) throw new Error('Invalid text page');
          publish({ text: state.text + page.text, cursor: page.nextOffset, more: page.hasMore, sourceTruncated: state.sourceTruncated || page.sourceTruncated === true, bounded: page.hasMore && page.nextOffset >= maxText });
        } catch (error) {
          if (!disposed && pending === abort) publish({ error: typeof error?.code === 'string' ? error.code : 'monitor/read-failed' });
        } finally {
          timers.clearTimeout(timeout);
          if (pending === abort) { pending = undefined; publish({ busy: false, ...(abort.signal.aborted ? { error: 'monitor/cancelled' } : {}) }); }
        }
      }
      return { load, dispose() { disposed = true; pending?.abort(); pending = undefined; timers.clearTimeout(timeout); } };
    }

    function FullText({ row, call, t }) {
      const [state, setState] = React.useState({ text: '', cursor: 0, more: true, busy: false, error: '' });
      const controller = React.useRef();
      React.useEffect(() => {
        const instance = createTextController({ call, jobId: row.jobId, seq: row.seq, onChange: setState });
        controller.current = instance;
        return () => { instance.dispose(); if (controller.current === instance) controller.current = undefined; };
      }, [call, row.jobId, row.seq]);
      return h('div', { className: 'cm-fulltext' }, state.text && h('p', { className: 'cm-message-body' }, state.text), state.error && h('p', { role: 'alert' }, t('error')), state.sourceTruncated && !row.sourceTruncated && h('p', { className: 'cm-warning' }, t('truncated')), state.bounded && h('p', { className: 'cm-warning' }, t('textBounded')), state.more && !state.bounded && h('button', { type: 'button', disabled: state.busy, onClick: () => controller.current?.load() }, state.busy ? t('loading') : state.cursor ? t('moreText') : t('expand')));
    }

    function Panel({ useTabInfo, t, call }) {
      const { tab } = useTabInfo();
      const [state, setState] = React.useState({ jobs: [], selected: '', events: [], loading: true });
      const [mode, setMode] = React.useState('conversation');
      const [following, setFollowing] = React.useState(true);
      const [query, setQuery] = React.useState('');
      const [filter, setFilter] = React.useState('all');
      const [showTasks, setShowTasks] = React.useState(true);
      const [pollingPaused, setPollingPaused] = React.useState(false);
      const scroll = React.useRef();
      const taskToggle = React.useRef();
      const controller = React.useRef();
      React.useEffect(() => {
        const instance = createController({ call, onChange: setState });
        controller.current = instance;
        return () => { instance.dispose(); if (controller.current === instance) controller.current = undefined; };
      }, [call]);
      React.useEffect(() => {
        const instance = controller.current;
        const sync = () => instance?.visible(shouldPoll({ visible: tab.visible, hidden: document.hidden, aborted: tab.signal.aborted, paused: pollingPaused }));
        sync(); document.addEventListener('visibilitychange', sync); tab.signal.addEventListener('abort', sync);
        return () => { document.removeEventListener('visibilitychange', sync); tab.signal.removeEventListener('abort', sync); instance?.visible(false); };
      }, [call, tab.visible, tab.signal, pollingPaused]);
      React.useEffect(() => {
        const node = scroll.current;
        // Do not scroll a focused search, task switcher or disclosure out of view.
        if (following && !showTasks && node && (!node.contains(document.activeElement) || document.activeElement === node)) node.scrollTop = node.scrollHeight;
      }, [state.events, mode, following, showTasks]);
      const job = state.jobs.find(j => j.jobId === state.selected);
      const selectedPresentation = taskPresentation(job, t);
      const stateLabel = s => dictionaries.en[`state_${s}`] ? t(`state_${s}`) : t('unknown');
      const rows = messages(state.events);
      const activities = [...state.events.filter(e => e.visibility === 'public' && /^(request\.accepted|job\.(running|cancelling|completed|failed|cancelled|unknown|state)|observation\.gap)$/.test(e.kind)), ...toolActivities(state.events)].sort((a, b) => a.seq - b.seq);
      const jobs = filterJobs(state.jobs, query, filter);
      const unavailable = state.loading || state.paused || pollingPaused;
      const onScroll = () => { const node = scroll.current; setFollowing(node.scrollHeight - node.scrollTop - node.clientHeight < 48); };
      const badge = value => h('span', { className: 'cm-badge cm-state', 'data-state': value }, h('span', { className: 'cm-dot', 'aria-hidden': true }), stateLabel(value));
      const definition = pairs => h('dl', { className: 'cm-definition' }, pairs.map(([label, value]) => h('div', { key: label }, h('dt', null, label), h('dd', null, value ?? t('unknown')))));
      const empty = (title, text) => h('div', { className: 'cm-empty' }, h('strong', null, t(title)), h('p', null, t(text)));
      const selectJob = id => { controller.current?.select(id); setFollowing(true); setShowTasks(false); taskToggle.current?.focus(); };
      return h('section', { className: 'cm-panel', 'aria-label': t('title') },
        h('style', null, css),
        h('header', { className: 'cm-header' },
          h('div', { className: 'cm-heading' }, h('div', null, h('p', { className: 'cm-eyebrow' }, t('title')), h('h2', null, t('overview'))), h('span', { className: 'cm-badge' }, t('readonly'))),
          h('p', { className: 'cm-meta', title: t('source') }, t('storeScope')),
          h('p', { className: 'cm-meta', role: 'status', 'aria-live': 'polite', 'aria-atomic': true }, state.error ? t('error') : pollingPaused ? t('manualPaused') : state.paused ? t('paused') : !state.jobs.length && state.loading ? t('loading') : t('ready'))),
        h('div', { className: 'cm-body', ref: scroll, onScroll, tabIndex: 0, 'aria-label': t(mode) },
          state.error && h('div', { className: 'cm-error', role: 'alert' }, h('strong', null, t('error')), h('p', null, t('errorHint')), h('code', { className: 'cm-path' }, state.error), h('button', { type: 'button', disabled: unavailable, onClick: () => controller.current?.refresh() }, t('retry'))),
          h('section', { className: 'cm-section', 'aria-label': t('tasks') },
            h('div', { className: 'cm-row' }, h('h3', null, t('tasks'), h('span', { className: 'cm-count' }, state.jobs.length)), state.selected && h('button', { ref: taskToggle, type: 'button', 'aria-expanded': showTasks, onClick: () => setShowTasks(value => !value) }, t(showTasks ? 'hideTasks' : 'changeTask'))),
            showTasks && h(React.Fragment, null,
              h('label', { className: 'cm-search' }, h('span', { className: 'cm-meta' }, t('search')), h('input', { type: 'search', value: query, placeholder: t('searchHint'), onChange: e => setQuery(e.target.value) })),
              h('div', { className: 'cm-filters', role: 'group', 'aria-label': t('tasks') }, ['all', 'active', 'attention'].map(value => h('button', { key: value, type: 'button', 'aria-pressed': filter === value, onClick: () => setFilter(value) }, t(value)))),
              !state.jobs.length ? (state.loading ? empty('loading', 'choose') : state.listPartial ? empty('error', 'listPartial') : empty('emptyTitle', 'empty')) : jobs.length ? h('ul', { className: 'cm-task-list', 'aria-label': t('tasks') }, jobs.map(item => {
                const presentation = taskPresentation(item, t);
                return h('li', { key: item.jobId }, h('button', { className: 'cm-task', type: 'button', 'aria-pressed': item.jobId === state.selected, onClick: () => selectJob(item.jobId) },
                  h('span', { className: 'cm-row' }, h('span', { className: 'cm-task-name', title: presentation.title }, presentation.title), badge(item.state)),
                  h('span', { className: 'cm-task-meta cm-meta' }, h('span', { className: 'cm-task-backend', title: presentation.hint }, presentation.direction, h('span', { className: 'cm-connection' }, presentation.transport)), h('span', { className: 'cm-task-id' }, item.jobId.slice(-8)))));

              })) : h('div', { className: 'cm-empty' }, h('p', null, t('noMatches')), h('button', { type: 'button', onClick: () => { setQuery(''); setFilter('all'); } }, t('clearSearch'))),
              state.listMore && h('p', { className: 'cm-warning' }, t('listLimit')))),
           state.listPartial && state.jobs.length > 0 && h('p', { className: 'cm-warning' }, t('listPartial')),
           state.selected && !job && h('p', { className: 'cm-warning' }, t('selectedOutsideList')),
          job && h('section', { className: 'cm-selected', 'aria-label': t('selected') },
            h('div', { className: 'cm-row' }, h('span', { className: 'cm-meta' }, t('selected')), badge(job.state)),
            h('h3', { className: 'cm-task-name', title: selectedPresentation.title }, selectedPresentation.title),
            h('p', { className: 'cm-meta' }, selectedPresentation.direction),
             h('p', { className: 'cm-meta' }, `${t('transport')}: ${selectedPresentation.transport}`),

            h('details', { className: 'cm-details' }, h('summary', null, t('details')), definition([
              [t('direction'), selectedPresentation.direction], [t('transport'), selectedPresentation.transport],
              ...['backend', 'session', 'cwd', 'jobId', 'requestId'].map(key => [t(key), job[key]]),
               ...(job.channelId ? [[t('channelId'), job.channelId]] : []),
              [t('updated'), h(Time, { value: job.updatedAt, t })],
              [t('originalTime'), localTime(job.updatedAt, t('unknown')).title],
            ]), h('p', null, selectedPresentation.hint)),
            h('p', { className: 'cm-meta' }, t('stale'))),
          job?.storedState && h('p', { className: 'cm-warning' }, `${stateLabel(job.storedState)} → ${stateLabel(job.state)} · ${job.observationNote ?? ''}`),
          (state.gap || job?.observationGap) && h('p', { className: 'cm-warning' }, t('gap')),
          state.clipped && h('p', { className: 'cm-warning' }, t('bounded')),
          state.selected && h(React.Fragment, null,
            h('div', { className: 'cm-segment', role: 'group', 'aria-label': t('selected') }, ['conversation', 'activity'].map(value => h('button', { type: 'button', key: value, 'aria-pressed': mode === value, onClick: () => setMode(value) }, t(value), h('span', { className: 'cm-count' }, value === 'conversation' ? rows.length : activities.length)))),
            h('p', { className: 'cm-meta' }, t(mode === 'conversation' ? 'publicOnly' : 'activityHint')),
            h('div', { className: 'cm-feed', 'aria-label': t(mode) }, mode === 'conversation' ? (rows.length ? rows.map(row => h('article', { className: 'cm-message', 'data-role': row.actor?.role, key: `${state.selected}:${state.windowVersion}:${row.seq}` },
              h('div', { className: 'cm-message-head' }, h('div', { className: 'cm-row' }, h('h3', null, t(row.actor?.role === 'user' ? 'user' : 'assistant')), h('span', { className: 'cm-badge' }, t(row.partial ? 'partial' : 'complete'))), h('p', { className: 'cm-meta cm-path' }, row.actor?.backend ? `${row.actor.backend} · ` : '', h(Time, { value: row.occurredAt, t }), ` · #${row.seq}`)),
              h('p', { className: 'cm-message-body' }, row.text),
              h('details', { className: 'cm-details' }, h('summary', null, t('originalTime')), h('p', { className: 'cm-path' }, localTime(row.occurredAt, t('unknown')).title ?? t('unknown'))), row.sourceTruncated && h('p', { className: 'cm-warning' }, t('truncated')),
              row.previewTruncated && h('p', { className: 'cm-warning' }, t('preview')), row.previewTruncated && h(FullText, { row, call, t }))) : empty(state.loading ? 'loading' : 'emptyMessages', 'noMessages'))
              : activities.length ? activities.map(event => h('article', { className: 'cm-message cm-event', key: JSON.stringify([state.selected, state.windowVersion, event.jobId, event.updates && event.toolCallId ? 'call' : 'event', event.toolCallId || event.seq]) }, h('h3', null, activityLabel(event, t)), h('p', { className: 'cm-meta' }, h(Time, { value: event.occurredAt, t }), ` · #${event.seq}`),
                event.updates && h('p', { className: 'cm-meta' }, `${t('toolObservations')}: ${event.eventCount} · ${t('toolUpdates')}: ${event.updateCount}`, event.durationMs !== null ? ` · ${t('toolDuration')}: ${event.durationMs / 1000} s` : '', event.lateCount ? ` · ${t('toolLateCount')}: ${event.lateCount}` : ''),
                h('details', { className: 'cm-details' }, h('summary', null, t(event.updates ? 'toolHistory' : 'eventDetails')), definition([[t('kind'), event.kind], [t('originalTime'), localTime(event.occurredAt, t('unknown')).title], ...(event.toolCallId ? [[t('toolId'), event.toolCallId]] : []), ...activityFields(event, t)]),
                  event.updates && h(React.Fragment, null, h('p', { className: 'cm-meta' }, t('toolWindow')), h('ol', { className: 'cm-tool-history' }, event.updates.map(update => h('li', { key: update.seq }, h('p', null, `#${update.seq} · ${update.kind} · `, h(Time, { value: update.occurredAt, t })), update.late && h('p', { className: 'cm-meta' }, t('toolLate')), definition(activityFields(update, t))))))))) : empty(state.loading ? 'loading' : 'emptyActivity', 'noActivity')),
            h('div', { className: 'cm-pagination' }, h('p', { className: 'cm-meta' }, `${t('loaded')}: ${state.events.length} · ${t('cursor')}: ${state.cursor ?? 0}`), h('p', { className: 'cm-meta' }, t(state.hasMore ? 'historyMore' : 'historyEnd')),
              state.hasMore && h('button', { type: 'button', disabled: unavailable, onClick: () => controller.current?.refresh() }, t('next')),
              h('button', { type: 'button', disabled: unavailable, onClick: () => controller.current?.reset() }, t('reset')))),
          h('details', { className: 'cm-details cm-scope' }, h('summary', null, t('scope')), h('p', null, t('source')), h('p', null, t('timeZoneHint')), h('p', null, t('cadence')))),
        h('footer', { className: 'cm-footer' },
          pollingPaused && h('p', { className: 'cm-meta' }, t('pauseHint')),
          h('div', { className: 'cm-actions' }, h('button', { type: 'button', 'aria-pressed': pollingPaused, onClick: () => setPollingPaused(value => !value) }, t(pollingPaused ? 'resume' : 'pause')), h('button', { type: 'button', disabled: unavailable, onClick: () => controller.current?.refresh() }, t('refresh'))),
          h('button', { type: 'button', onClick: () => { setShowTasks(false); setFollowing(true); }, disabled: !state.selected || (following && !showTasks) }, t(following && !showTasks ? 'follow' : 'latest'))));
    }
    function Icon() {
      return h('svg', { width: 20, height: 20, viewBox: '0 0 36 36', 'aria-hidden': true }, h('path', { d: 'M8 9h14v10H12l-4 4V9zm6 15h10l4 4V14', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinejoin: 'round' }));
    }
    return {
      inject: ['slots', 'locale', 'sidebarRightTabs', 'connection'],
      apply(ctx) {
        const t = ctx.locale.bind(NS);
        const call = async (endpoint, payload, signal) => {
          const result = await ctx.connection.rpc.call('/api', `collaboration-monitor/${endpoint}`, payload, signal);
          if (!result.ok) throw Object.assign(new Error('Read failed'), { code: result.error?.code });
          return result.value;
        };
        ctx.effect(() => ctx.locale.register(NS, dictionaries), 'collaboration-monitor: dictionaries');
        ctx.effect(() => ctx.sidebarRightTabs.register({ id: ID, kind: 'collaboration-monitor', title: () => t('title'), guide: [{ id: 'monitor', order: 40, title: () => t('title'), description: () => t('description'), icon: Icon }] }), 'collaboration-monitor: tab');
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: ID, locale: NS, inject: () => ({ call }) }, Panel)), 'collaboration-monitor: body');
      },
      testing: { toolActivities, createController, createTextController, mergeEventPage, messages, dictionaries, toolLabel, filterJobs, shouldPoll, activityLabel, activityFields, taskPresentation, localTime, css },
    };
  },
});
