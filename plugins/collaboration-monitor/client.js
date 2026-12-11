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
        overview: 'Task monitor', scope: 'About this view', tasks: 'Tasks', search: 'Search tasks', searchHint: 'Session, backend, directory or ID', all: 'All', active: 'Active', attention: 'Needs attention', noMatches: 'No tasks match these filters.', clearSearch: 'Clear filters', choose: 'Choose a task to read its public history.', changeTask: 'Change task', hideTasks: 'Hide task list', selected: 'Selected task', details: 'Task details', backend: 'Backend', session: 'Session', cwd: 'Working directory', jobId: 'Task ID', requestId: 'Request ID', channelId: 'Channel ID', updated: 'Last stored update', recorded: 'Stored state', pause: 'Pause updates', resume: 'Resume updates', manualPaused: 'Automatic updates paused', refresh: 'Read one page', auto: 'Automatic updates', cadence: 'Reads every 1 s for active tasks, otherwise every 3.5 s. Hidden panels pause automatically.', pauseHint: 'Only automatic updates are paused. Tasks keep running; Load subsequent records and Read history from beginning remain available.', loaded: 'Loaded events', cursor: 'Read through event', historyEnd: 'Caught up with stored history', historyMore: 'More stored events to read', publicOnly: 'Public messages only', activityHint: 'Recorded task and tool events', eventDetails: 'Event details', kind: 'Event type', reason: 'Reason', code: 'Code', exitCode: 'Exit code', toolKind: 'Tool type', droppedEvents: 'Dropped events', deliveryUncertain: 'Delivery uncertain', yes: 'Yes', no: 'No', version: 'Version', status: 'Status', event: 'Recorded event', errorHint: 'Previously loaded observations stay visible. Retry the read; no task will be restarted.', emptyTitle: 'No recorded tasks yet', emptyMessages: 'No public replies yet', emptyActivity: 'No recorded activity yet',
        event_request_accepted: 'Request accepted', event_job_running: 'Task running', event_job_cancelling: 'Cancellation requested', event_job_completed: 'Task completed', event_job_failed: 'Task failed', event_job_cancelled: 'Cancellation confirmed', event_job_unknown: 'Outcome unknown', event_job_state: 'State recorded', event_observation_gap: 'Observation gap',
        transport: 'Connection', desktopBridge: 'Desktop bridge', transportUnknown: 'Connection not recorded', recordedSourceHint: 'Direction uses the source recorded by the trusted submission entry point.', listPartial: 'Some registered history is temporarily unavailable. This list is incomplete; reading again does not resend tasks.', textBounded: 'This expanded view reached its text limit; the retained source has not been changed.', selectedOutsideList: 'The selected task is outside the current list or temporarily unavailable. Loaded observations remain visible; no task is restarted.',
        storeScope: 'Authorized local task history', namespace: 'Session namespace', namespaceAntigravity: 'Antigravity namespace', namespaceUnknown: 'Namespace not recorded', originalTime: 'Original time / display zone', namespaceHint: 'Based on the session naming convention, not verified identity. The requesting application is not recorded.', sourceUnknown: 'Source not recorded', sourceHint: 'The requesting application is not recorded. The backend identifies the execution target, not the source.', direction: 'Source / execution target', timeZoneHint: 'Times use this browser’s local time zone (24-hour clock). Hover over a time for its original ISO value and time zone.',
        source: 'Public tasks in the configured collaboration stores and registered desktop history, within this owner view’s access; not filtered to this DSH session. Other products’ independent chats are not imported.', select: 'Task', empty: 'Start a collaboration task through an authorized entry point to record it here. This view never starts tasks or imports legacy runner traces.', loading: 'Reading…', ready: 'Observations loaded', error: 'Read unavailable', retry: 'Retry',
        scanning: 'Looking for conversation…', continueConversation: 'Continue finding conversation', pageScanLimited: 'Scan budget reached; more history remains. Continue finding conversation (automatic updates also continue).', conversationBounded: 'Conversation retains up to 10,000 fragments and 16 MiB of text, independently of activity. Earlier fragments may be absent; read from the beginning to review them.', activityPageHint: 'Reads up to 50 underlying activity events from this view’s displayed cursor.', viewResult: 'View final reply', backConversation: 'Return to history', finalReply: 'Final reply', resultHint: 'Reads the stored completed public result independently; conversation position is unchanged.', resultLoading: 'Reading final reply…', resultError: 'Final reply could not be read. Retained text is unchanged; retry the read.', resultUnavailable: 'No available stored public final reply. This does not prove that no reply was produced.', resultUnsupported: 'This connection does not support independent final-reply reads. Return to conversation history to inspect recorded replies.', resultMore: 'More final-reply text is available.', resultEnd: 'Stored final reply fully read.', resultBounded: 'This view reached the 16 MiB retained-text limit; additional source text is not displayed.',
        conversation: 'Conversation', activity: 'Activity', noMessages: 'No public messages in this page.', noActivity: 'No activity in this page.', partial: 'Partial reply', complete: 'Recorded message', user: 'Requester', assistant: 'Assistant',
        next: 'Load subsequent records', pageHint: 'Reads up to 50 public message events, automatically skipping tool activity. Each request scans at most 10,000 underlying events / 50 pages; the cursor tracks scanned history.', pageLoaded: 'Loaded the next page, including conversation content. Reading position preserved.', pageActivity: 'Loaded activity only; no new conversation content on this page. Switch to Activity or load another page.', pageAdvanced: 'The displayed history window was updated; no new conversation content on this page.', pageEmpty: 'No new records after the displayed cursor in this read.', pageChanged: 'Reading position changed; the old page was not applied. Load again from the current position.', pageError: 'Could not load this page. Displayed records are unchanged; retry does not restart the task.', reset: 'Read history from beginning', bounded: 'Only the latest 500 loaded events are held here. Read history again to inspect earlier entries.',
        gap: 'Observation gap: the stored history may be incomplete.', stale: 'Persisted state is not reconciled by this viewer; a running label does not prove the process is alive.', truncated: 'Source text was truncated.', preview: 'Preview shortened; expand to read retained text.', expand: 'Read full retained message', moreText: 'Read more text',
        listLimit: 'Only the newest 100 tasks are listed; this store has more.', latest: 'Follow latest messages', follow: 'Following latest messages', newEvents: 'New events · jump to latest', readingHeld: 'Reading history · updates continue without moving this view.', paused: 'Updates paused while hidden', unknown: 'Unknown',
        toolObservations: 'Retained events', toolUpdates: 'Update events', toolDuration: 'Observed start-to-finish', toolLate: 'After terminal state; summary unchanged', toolLateCount: 'Post-terminal events', toolHistory: 'Expand recorded events', toolWindow: 'Counts cover retained public events only, not the full task history.',
        toolId: 'Tool call', tool_started: 'Started', tool_updated: 'Updated', tool_completed: 'Completed', tool_failed: 'Failed', tool_pending: 'Pending', tool_in_progress: 'In progress', tool_cancelled: 'Cancelled',
        state_accepted: 'Accepted', state_running: 'Running', state_cancelling: 'Cancellation requested', state_cancelled: 'Cancellation confirmed', state_completed: 'Completed', state_failed: 'Failed', state_unknown: 'Unknown outcome',
      },
      zh: {
        title: '协作', description: '查看公开任务与回复', readonly: '只读观测',
        overview: '任务监控', scope: '关于此视图', tasks: '任务', search: '搜索任务', searchHint: '会话、后端、目录或 ID', all: '全部', active: '进行中', attention: '需留意', noMatches: '没有匹配当前筛选的任务。', clearSearch: '清除筛选', choose: '选择任务，查看已记录的公开历史。', changeTask: '切换任务', hideTasks: '收起任务列表', selected: '当前任务', details: '任务详情', backend: '后端', session: '会话', cwd: '工作目录', jobId: '任务 ID', requestId: '请求 ID', channelId: '通道 ID', updated: '最近存储更新', recorded: '存储状态', pause: '暂停更新', resume: '恢复更新', manualPaused: '自动更新已暂停', refresh: '读取一页', auto: '自动更新', cadence: '有进行中任务时每 1 秒读取，否则每 3.5 秒读取。面板隐藏时自动暂停。', pauseHint: '仅暂停自动更新，任务仍会运行；仍可“加载后续记录”或“从头读取历史”。', loaded: '已载入事件', cursor: '已读到事件', historyEnd: '已读完当前存储历史', historyMore: '还有存储事件待读取', publicOnly: '仅公开消息', activityHint: '已记录的任务与工具事件', eventDetails: '事件详情', kind: '事件类型', reason: '原因', code: '代码', exitCode: '退出码', toolKind: '工具类型', droppedEvents: '丢弃事件数', deliveryUncertain: '交付状态不确定', yes: '是', no: '否', version: '版本', status: '状态', event: '已记录事件', errorHint: '已载入的观测仍保留。重试仅重新读取，不会重新启动任务。', emptyTitle: '暂无任务记录', emptyMessages: '暂无公开回复', emptyActivity: '暂无执行活动',
        event_request_accepted: '请求已接受', event_job_running: '任务运行中', event_job_cancelling: '已请求取消', event_job_completed: '任务已完成', event_job_failed: '任务失败', event_job_cancelled: '已确认取消', event_job_unknown: '结果未知', event_job_state: '已记录状态', event_observation_gap: '观测缺口',
        transport: '连接方式', desktopBridge: '桌面桥接', transportUnknown: '未记录连接方式', recordedSourceHint: '方向采用受控提交入口记录的来源字段。', listPartial: '部分已登记历史暂时无法读取，当前列表不完整；重新读取不会重发任务。', textBounded: '此展开视图已达到正文显示上限，保留的源正文未被更改。', selectedOutsideList: '当前任务不在本次列表中或暂时无法读取。已载入的观测仍保留，不会重新启动任务。',
        storeScope: '已授权本地任务历史', namespace: '会话命名空间', namespaceAntigravity: 'Antigravity 命名空间', namespaceUnknown: '未记录命名空间', originalTime: '原始时间 / 显示时区', namespaceHint: '依据会话命名空间，非身份验证；记录中没有请求应用的权威来源字段。', sourceUnknown: '来源未记录', sourceHint: '记录中没有请求应用的权威来源字段。后端仅表示执行目标，不代表请求来源。', direction: '来源 / 执行目标', timeZoneHint: '时间按本机浏览器时区显示（24 小时制）；悬停可查看原始 ISO 时间与时区。',
        source: '显示配置的协作存储与已登记桌面历史中、此 owner 视图有权读取的公开任务，不按当前 DSH 会话筛选；不导入其他产品的独立聊天。', select: '任务', empty: '通过已授权的协作入口启动任务后，这里会显示记录。本视图不会启动任务，也不导入旧 runner 的 trace。', loading: '读取中…', ready: '已读取观测', error: '读取不可用', retry: '重试',
        scanning: '正在查找对话…', continueConversation: '继续查找对话', pageScanLimited: '本次扫描达到预算，后面仍有历史；可继续查找对话，自动更新也会继续读取。', conversationBounded: '对话独立保留最近读到的最多 10000 条对话片段及 16 MiB 正文，不被执行活动挤出；更早片段可能未保留，可从头读取。', activityPageHint: '从本视图显示游标继续读取，每页最多 50 条底层活动事件。', viewResult: '查看最终回复', backConversation: '返回原历史', finalReply: '最终回复', resultHint: '独立读取已完成任务存储的公开结果，不改变对话阅读位置。', resultLoading: '正在读取最终回复…', resultError: '最终回复读取失败，已读正文保留；可重试读取。', resultUnavailable: '暂无可读取的已存公开最终回复；这不代表任务从未产生回复。', resultUnsupported: '此连接暂不支持独立读取最终回复；可返回对话历史查看已记录回复。', resultMore: '还有最终回复正文待读取。', resultEnd: '已读完存储的最终回复。', resultBounded: '此视图已达到 16 MiB 正文保留上限，未显示其余源正文。',
        conversation: '对话', activity: '执行活动', noMessages: '本页暂无公开消息。', noActivity: '本页暂无活动。', partial: '部分回复', complete: '已记录消息', user: '请求方', assistant: '助手',
        next: '加载后续记录', pageHint: '从当前显示位置继续，最多读取 50 条公开消息事件，自动跳过工具活动；单次最多扫描 10000 条底层事件 / 50 页，游标表示已扫描历史。', pageLoaded: '已加载下一页，包含对话内容；保留当前阅读位置。', pageActivity: '本页已加载执行活动，没有新增对话；可切换“执行活动”查看，或继续加载下一页。', pageAdvanced: '当前历史窗口已更新，本页没有新增对话。', pageEmpty: '本次读取中，当前显示位置后暂无新记录。', pageChanged: '阅读位置已改变，旧页未应用；可从当前位置重新加载。', pageError: '本页加载失败，已显示记录不变；重试不会重新启动任务。', reset: '从头读取历史', bounded: '界面仅保留最近读到的 500 条事件。可从头读取历史检查更早记录。',
        gap: '观测存在缺口：已存历史可能不完整。', stale: '本视图不执行状态恢复；“运行中”仅是最后存储状态，不证明进程仍存活。', truncated: '源正文已截断。', preview: '预览已缩短；可展开读取保留正文。', expand: '读取完整保留消息', moreText: '继续读取正文',
        listLimit: '仅列出最新 100 个任务；存储中还有更多任务。', latest: '跟随最新消息', follow: '正在跟随最新消息', newEvents: '有新内容 · 跳到最新', readingHeld: '正在阅读历史 · 后台继续读取，不移动当前内容。', paused: '隐藏时暂停更新', unknown: '未知',
        toolObservations: '保留事件', toolUpdates: '更新事件', toolDuration: '观测起止耗时', toolLate: '终态后到达；未改变汇总状态', toolLateCount: '终态后事件', toolHistory: '展开已记录事件', toolWindow: '计数仅依据当前保留的公开事件，不代表完整任务历史。',
        toolId: '工具调用', tool_started: '已开始', tool_updated: '已更新', tool_completed: '已完成', tool_failed: '失败', tool_pending: '等待中', tool_in_progress: '进行中', tool_cancelled: '已取消',
        state_accepted: '已接受', state_running: '运行中', state_cancelling: '已请求取消', state_cancelled: '已确认取消', state_completed: '已完成', state_failed: '失败', state_unknown: '结果未知',
      },
    };

    function observationNotice(details, gap = false, language = 'zh') {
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
      const rows = [], byMessage = new Map();
      const indexMessage = (row, index) => { if (row.messageId && !byMessage.has(row.messageId)) byMessage.set(row.messageId, index); };
      for (const event of events) {
        if (!event.kind.startsWith('message.') || typeof event.payload?.text !== 'string') continue;
        const finalAnswer = event.actor?.role === 'assistant' && event.messageId === `${event.jobId}:answer`;
        if (finalAnswer) {
          let retained = 0;
          for (const row of rows) if (!row.partial || row.actor?.role !== 'assistant') rows[retained++] = row;
          rows.length = retained; byMessage.clear(); rows.forEach(indexMessage);
        }
        const partial = event.kind === 'message.delta' || event.kind === 'message.started';
        const previous = rows.at(-1);
        if (partial && previous?.partial && !previous.previewTruncated && !event.payload.previewTruncated && previous.messageId === event.messageId && previous.actor?.role === event.actor?.role) {
          previous.text += event.payload.text;
          previous.sourceTruncated ||= event.payload.truncated === true;
          previous.previewTruncated ||= event.payload.previewTruncated === true;
        } else {
          const existing = event.messageId ? byMessage.get(event.messageId) : undefined;
          const row = { ...event, readingSeq: event.seq, text: event.payload.text, partial, sourceTruncated: event.payload.truncated === true, previewTruncated: event.payload.previewTruncated === true };
          if (!partial && existing !== false && existing !== undefined && existing >= 0) { row.readingSeq = rows[existing].readingSeq; rows[existing] = row; }
          else { indexMessage(row, rows.length); rows.push(row); }
        }
      }
      return rows;
    }

    // Wire values are JSON. Reuse equal records/arrays so a read with no changes
    // cannot trigger React work or discard native disclosure/selection state.
    function sameValue(a, b) {
      if (a === b) return true;
      if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
      const keys = Object.keys(a);
      return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameValue(a[key], b[key]));
    }
    function reuseRecords(previous, incoming, identity) {
      const old = new Map(previous.map(row => [identity(row), row]));
      const rows = incoming.map(row => { const prior = old.get(identity(row)); return sameValue(prior, row) ? prior : row; });
      return rows.length === previous.length && rows.every((row, i) => row === previous[i]) ? previous : rows;
    }
    /** Reset replaces a snapshot window; it never invents an observation gap. */
    function mergeEventPage(state, page, mode = state.mode ?? 'activity') {
      const reset = page.reset === true;
      const bySeq = new Map((reset ? [] : state.events).map(event => [event.seq, event]));
      for (const event of page.events) {
        if (reset || event.seq > state.cursor) bySeq.set(event.seq, event);
      }
      const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
      const cap = mode === 'conversation' ? 10000 : 500;
      let start = Math.max(0, merged.length - cap);
      if (mode === 'conversation') {
        let units = 0;
        for (let i = merged.length - 1; i >= start; i--) {
          units += typeof merged[i].payload?.text === 'string' ? merged[i].payload.text.length : 0;
          if (units > 8 * 1024 * 1024) { start = i + 1; break; }
        }
      }
      const events = reuseRecords(state.events, merged.slice(start), event => event.seq);
      // A replayed snapshot is not a new history epoch. Only conflicting reuse of
      // a sequence invalidates text readers; appends/trims retain mounted rows.
      const previous = new Map(state.events.map(event => [event.seq, event]));
      const replaced = reset && events.some(event => previous.has(event.seq) && previous.get(event.seq) !== event);
      const rewound = reset && page.nextSeq < state.cursor;
      const epochChanged = page.snapshotVersion !== undefined && state.snapshotVersion !== undefined && page.snapshotVersion !== state.snapshotVersion;
      return {
        events, cursor: page.nextSeq, hasMore: page.hasMore === true,
        scanned: page.scanned ?? 0, scanLimited: page.scanLimited === true,
        gap: state.gap || page.gap === true || page.observationGap === true,
        observationDetails: page.observationDetails ?? state.observationDetails,
        clipped: (reset ? false : state.clipped) || start > 0,
        snapshotVersion: page.snapshotVersion ?? state.snapshotVersion,
        windowVersion: (state.windowVersion ?? 0) + (replaced || rewound || epochChanged ? 1 : 0),
      };
    }

    const emptyView = (windowVersion = 0) => ({ events: [], cursor: 0, hasMore: false, gap: false, clipped: false, windowVersion, loaded: false, snapshotVersion: undefined, scanned: 0, scanLimited: false, error: '', loading: false });
    function validateViewPage(page, afterSeq, mode) {
      if (!Array.isArray(page.events) || page.events.length > 50 || !Number.isSafeInteger(page.nextSeq) || page.nextSeq < 0 || typeof page.hasMore !== 'boolean' || (!page.reset && page.nextSeq < afterSeq) || (page.hasMore && page.nextSeq <= afterSeq && !page.reset)) throw Object.assign(new Error('Invalid page'), { code: 'monitor/invalid-page' });
      if (mode === 'conversation' && page.events.some(event => event.visibility !== 'public' || !/^message\.(started|delta|completed|corrected)$/.test(event.kind))) throw Object.assign(new Error('Invalid conversation'), { code: 'monitor/invalid-page' });
    }
    const endpointFor = mode => mode === 'conversation' ? 'conversation' : 'events';

    /** Transport-independent controller. A single pending read, bounded pages, no mutations or retries of tasks. */
    function createController({ call, onChange, timers = globalThis }) {
      let state = { jobs: [], selected: '', mode: 'conversation', views: { conversation: emptyView(), activity: emptyView() }, ...emptyView(), listMore: false, listPartial: false, unavailableCount: 0, loading: false, error: '', paused: true };
      let disposed = false, visible = false, automatic = true, initialized = false, timer, request, manual, generation = 0;
      const failure = code => Object.assign(new Error(code), { code });
      const beginRead = kind => {
        const abort = new AbortController();
        let finish;
        const done = new Promise(resolve => { finish = resolve; });
        const timeout = timers.setTimeout(() => abort.abort(), 10000);
        abort.signal.addEventListener('abort', () => timers.clearTimeout(timeout), { once: true });
        const current = { abort, kind, done, finish() { timers.clearTimeout(timeout); if (request === current) request = undefined; finish(); } };
        request = current;
        return current;
      };
      const publish = patch => {
        if (disposed || Object.keys(patch).every(key => state[key] === patch[key])) return;
        const viewPatch = Object.fromEntries(Object.keys(emptyView()).filter(key => Object.hasOwn(patch, key)).map(key => [key, patch[key]]));
        const views = patch.views ?? (Object.keys(viewPatch).length ? { ...state.views, [state.mode]: { ...state.views[state.mode], ...viewPatch } } : state.views);
        state = { ...state, ...patch, views }; onChange(state);
      };
      const clear = () => { if (timer !== undefined) timers.clearTimeout(timer); timer = undefined; };
      const active = () => state.jobs.some(j => ['accepted', 'running', 'cancelling'].includes(j.state));
      const schedule = () => { clear(); if (visible && automatic && !disposed && !manual && !request) timer = timers.setTimeout(() => { void refresh(); }, active() ? 1000 : 3500); };
      async function readView(mode, jobId, afterSeq, snapshotVersion, signal) {
        let page = await call(endpointFor(mode), { jobId, afterSeq, limit: 50 }, signal);
        validateViewPage(page, afterSeq, mode);
        if (!page.reset && snapshotVersion !== undefined && page.snapshotVersion !== undefined && snapshotVersion !== page.snapshotVersion && afterSeq > 0) {
          // A rewritten snapshot may reuse sequences without setting reset. Never mix epochs.
          const restart = await call(endpointFor(mode), { jobId, afterSeq: 0, limit: 50 }, signal);
          validateViewPage(restart, 0, mode);
          if (restart.snapshotVersion !== page.snapshotVersion) throw failure('monitor/stale-read');
          page = { ...restart, reset: true };
        }
        return page;
      }
      async function refresh() {
        if (disposed || !visible || !automatic || request || manual) return;
        clear();
        const own = generation;
        const current = beginRead('automatic');
        const { abort } = current;
        // Quiet background reads: do not flash busy state on every poll.
        if (!initialized || (state.selected && !state.views[state.mode].loaded)) publish({ loading: true });
        try {
          const listing = await call('list', { limit: 100 }, abort.signal);
          if (disposed || own !== generation || abort.signal.aborted) return;
          const selected = state.selected || listing.jobs[0]?.jobId || '';
          const patch = { jobs: reuseRecords(state.jobs, listing.jobs, job => job.jobId), listMore: listing.hasMore === true, listPartial: listing.partial === true || listing.unavailableCount > 0, unavailableCount: listing.unavailableCount ?? 0, selected };
          try {
            if (selected) {
              const page = await readView(state.mode, selected, state.cursor, state.snapshotVersion, abort.signal);
              if (disposed || own !== generation || abort.signal.aborted) return;
              validateViewPage(page, state.cursor, state.mode);
              Object.assign(patch, mergeEventPage(state, page), { loaded: true });
            }
          } catch (error) {
            // Preserve a successful listing even when the selected page fails.
            if (!disposed && own === generation) publish({ ...patch, loading: false });
            throw error;
          }
          initialized = true;
          publish({ ...patch, loading: false, error: '' });
        } catch (error) {
          if (!disposed && own === generation && visible && automatic) publish({ error: typeof error?.code === 'string' ? error.code : 'monitor/read-failed' });
        } finally {
          current.finish();
          if (!disposed && own === generation) { publish({ loading: false }); schedule(); }
        }
      }
      // Explicit reads queue behind an in-flight poll, never silently disappear.
      // They return a page to the display owner and never rewind the live buffer.
      async function manualPage({ jobId, afterSeq, windowVersion, snapshotVersion, mode = state.mode }) {
        if (disposed || !visible) throw failure('monitor/not-visible');
        if (manual) throw failure('monitor/read-busy');
        if (!['conversation', 'activity'].includes(mode) || mode !== state.mode || !jobId || jobId !== state.selected || !Number.isSafeInteger(afterSeq) || afterSeq < 0) throw failure('monitor/stale-read');
        const own = generation, token = {};
        manual = token; clear();
        let current;
        const check = () => {
          if (disposed || !visible || own !== generation || state.selected !== jobId || state.mode !== mode) throw failure('monitor/stale-read');
        };
        try {
          if (request) await request.done;
          check();
          current = beginRead('manual');
          const page = await readView(mode, jobId, afterSeq, snapshotVersion, current.abort.signal);
          check();
          if (current.abort.signal.aborted) throw failure('monitor/cancelled');
          validateViewPage(page, afterSeq, mode);
          return { jobId, afterSeq, windowVersion, mode, page };
        } finally {
          current?.finish();
          if (manual === token) manual = undefined;
          schedule();
        }
      }
      function invalidate() { generation++; clear(); request?.abort.abort(); }
      function refreshAfterPending() {
        if (request) void request.done.then(() => refresh());
        else void refresh();
      }
      function reset(selected) {
        invalidate();
        const views = { conversation: emptyView(state.views.conversation.windowVersion + 1), activity: emptyView(state.views.activity.windowVersion + 1) };
        publish({ selected, views, ...views[state.mode] });
        refreshAfterPending();
      }
      return {
        refresh, manualPage,
        mode(value) {
          if (!['conversation', 'activity'].includes(value) || value === state.mode || disposed) return;
          invalidate(); publish({ mode: value, views: state.views, ...state.views[value] }); refreshAfterPending();
        },
        select: id => reset(id),
        reset: () => reset(state.selected),
        automatic(value) {
          if (automatic === value || disposed) return;
          automatic = value;
          clear();
          if (!value && request?.kind === 'automatic') request.abort.abort();
          if (value) refreshAfterPending();
        },
        visible(value) {
          if (visible === value || disposed) return;
          visible = value; publish({ paused: !value });
          if (value) refreshAfterPending();
          else { invalidate(); publish({ loading: false }); }
        },
        dispose() { disposed = true; invalidate(); },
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
.cm-footer{flex:none;display:grid;gap:8px;padding:12px 16px;border-top:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base)}.cm-footer>p{height:4.5em;overflow:auto}.cm-footer .cm-actions>button{flex:1 1 100px}.cm-pagination{display:grid;gap:8px;border-top:1px solid var(--dsw-alias-border-l2);padding-top:12px}.cm-pagination button{width:100%}.cm-path{overflow-wrap:anywhere;white-space:pre-wrap}.cm-scope{border-top:1px solid var(--dsw-alias-border-l2);padding-top:4px}.cm-scope p+p{margin-top:8px}
@container (max-width:360px){.cm-header,.cm-footer{padding:12px}.cm-body{padding:12px}.cm-task-list{max-height:208px}.cm-task .cm-row{align-items:flex-start}.cm-task .cm-badge{font-size:12px}.cm-definition>div{grid-template-columns:minmax(0,1fr);gap:2px}}
`;

    /** One exact event per text reader; no React or DOM needed to verify paging and disposal. */
    function createTextController({ call, jobId, seq, endpoint = 'text', onChange, timers = globalThis }) {
      // Result strings are UTF-16: 8M code units bound retained text to 16 MiB.
      const maxText = (endpoint === 'result' ? 8 : 16) * 1024 * 1024;
      let state = { text: '', cursor: 0, more: true, busy: false, error: '', sourceTruncated: false, bounded: false, available: null, reason: '' };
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
          const page = await call(endpoint, { jobId, ...(endpoint === 'text' ? { seq } : {}), offset, limit }, abort.signal);
          if (disposed || pending !== abort || abort.signal.aborted) return;
          if (endpoint === 'result') {
            if (page.jobId !== jobId || typeof page.available !== 'boolean') throw new Error('Invalid result page');
            if (!page.available) {
              if (page.text !== '' || page.hasMore !== false) throw new Error('Invalid unavailable result');
              publish({ available: false, reason: page.reason === 'unsupported' ? 'unsupported' : 'unavailable', more: false });
              return;
            }
            if (page.state !== 'completed') throw new Error('Result is not completed');
          }
          if (typeof page.text !== 'string' || page.text.length > limit || !Number.isSafeInteger(page.nextOffset) || page.nextOffset !== offset + page.text.length || typeof page.hasMore !== 'boolean' || (page.hasMore && page.nextOffset <= offset)) throw new Error('Invalid text page');
          publish({ available: true, reason: '', text: state.text + page.text, cursor: page.nextOffset, more: page.hasMore, sourceTruncated: state.sourceTruncated || page.sourceTruncated === true, bounded: page.hasMore && page.nextOffset >= maxText });
        } catch (error) {
          if (!disposed && pending === abort) publish({ error: typeof error?.code === 'string' ? error.code : 'monitor/read-failed' });
        } finally {
          timers.clearTimeout(timeout);
          if (pending === abort) { pending = undefined; publish({ busy: false, ...(abort.signal.aborted ? { error: 'monitor/cancelled' } : {}) }); }
        }
      }
      return { load, dispose() { disposed = true; pending?.abort(); pending = undefined; timers.clearTimeout(timeout); } };
    }

    function readingWindow(previous, live, following) {
      // A manual page is an explicit reading position, even if following was on.
      // Only an explicit follow/reset/selection releases it; polls cannot skip ahead.
      if (previous?.followFloor && previous.selected === live.selected && live.windowVersion === previous.liveVersion && live.cursor < previous.cursor) return previous;
      if (!previous || previous.selected !== live.selected || (following && !previous.manual)) {
        if (previous && previous.events === live.events && previous.windowVersion === live.windowVersion && previous.selected === live.selected && previous.cursor === live.cursor && previous.hasMore === live.hasMore && previous.gap === live.gap && previous.clipped === live.clipped && previous.scanLimited === live.scanLimited && previous.scanned === live.scanned && sameValue(previous.observationDetails, live.observationDetails)) return previous;
        return { selected: live.selected, events: live.events, windowVersion: live.windowVersion, cursor: live.cursor, clipped: live.clipped, gap: live.gap, hasMore: live.hasMore, scanned: live.scanned, scanLimited: live.scanLimited, snapshotVersion: live.snapshotVersion, observationDetails: live.observationDetails };
      }
      return previous;
    }
    function mergeDisplayPage(displayed, result, fromStart = false) {
      if (displayed.selected !== result.jobId || (!fromStart && displayed.cursor !== result.afterSeq) || displayed.windowVersion !== result.windowVersion) return displayed;
      return { selected: displayed.selected, ...mergeEventPage(displayed, { ...result.page, ...(fromStart ? { reset: true } : {}) }, result.mode), manual: true };
    }
    function manualPageFeedback(before, after) {
      if (after.scanLimited) return 'pageScanLimited';
      const prior = new Map(before.events.map(event => [event.seq, event]));
      const added = after.events.filter(event => !sameValue(prior.get(event.seq), event));
      if (added.some(event => event.kind.startsWith('message.') && typeof event.payload?.text === 'string')) return 'pageLoaded';
      if (added.length) return 'pageActivity';
      return after.cursor !== before.cursor || after.windowVersion !== before.windowVersion ? 'pageAdvanced' : 'pageEmpty';
    }
    function shouldFollowUpdate({ showTasks, requested, changed, following, interacting, manual }) {
      return !showTasks && (requested || (changed && following && !interacting && !manual));
    }
    // Geometry-only seam: nearest surviving visible row wins after head trimming.
    function readingScrollTop(snapshot, rows, scrollTop, viewportTop) {
      const byKey = new Map(rows.map(row => [row.key, row.top]));
      const anchor = snapshot.anchors.find(item => byKey.has(item.key));
      return Math.max(0, anchor ? scrollTop + byKey.get(anchor.key) - viewportTop - anchor.offset : snapshot.top);
    }
    function captureReading(node) {
      const top = node.getBoundingClientRect().top;
      const anchors = Array.from(node.querySelectorAll('[data-reading-key]')).map(row => ({ key: row.getAttribute('data-reading-key'), offset: row.getBoundingClientRect().top - top, bottom: row.getBoundingClientRect().bottom - top })).filter(row => row.bottom > 0);
      const selection = node.ownerDocument.getSelection?.();
      const selected = selection && !selection.isCollapsed && node.contains(selection.anchorNode) && node.contains(selection.focusNode)
        ? { anchorNode: selection.anchorNode, anchorOffset: selection.anchorOffset, focusNode: selection.focusNode, focusOffset: selection.focusOffset } : null;
      const active = node.ownerDocument.activeElement;
      return { top: node.scrollTop, anchors, selected, interacting: !!selected || (active !== node && node.contains(active)) };
    }
    function restoreReading(node, snapshot) {
      const rows = Array.from(node.querySelectorAll('[data-reading-key]')).map(row => ({ key: row.getAttribute('data-reading-key'), top: row.getBoundingClientRect().top }));
      node.scrollTop = readingScrollTop(snapshot, rows, node.scrollTop, node.getBoundingClientRect().top);
      const range = snapshot.selected;
      if (range && node.contains(range.anchorNode) && node.contains(range.focusNode)) {
        const selection = node.ownerDocument.getSelection?.();
        // Do not touch an intact selection. Restore only still-connected endpoints;
        // removed/truncated source text is not fabricated or selected elsewhere.
        if (selection && (selection.anchorNode !== range.anchorNode || selection.anchorOffset !== range.anchorOffset || selection.focusNode !== range.focusNode || selection.focusOffset !== range.focusOffset)) {
          try { selection.setBaseAndExtent(range.anchorNode, range.anchorOffset, range.focusNode, range.focusOffset); } catch { /* source text changed */ }
        }
      }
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

    function FinalResult({ jobId, call, t }) {
      const [state, setState] = React.useState({ text: '', cursor: 0, more: true, busy: true, error: '', available: null });
      const controller = React.useRef();
      React.useEffect(() => {
        const instance = createTextController({ call, jobId, endpoint: 'result', onChange: setState });
        controller.current = instance; void instance.load();
        return () => { instance.dispose(); if (controller.current === instance) controller.current = undefined; };
      }, [call, jobId]);
      return h('section', { className: 'cm-message', 'aria-label': t('finalReply'), 'aria-busy': state.busy },
        h('h3', null, t('finalReply')),
        h('p', { className: 'cm-meta' }, t('resultHint')),
        state.text && h('p', { className: 'cm-message-body' }, state.text),
        h('p', { className: 'cm-meta', role: 'status', 'aria-live': 'polite' }, state.busy ? t('resultLoading') : state.error ? t('resultError') : state.available === false ? t(state.reason === 'unsupported' ? 'resultUnsupported' : 'resultUnavailable') : state.more ? t('resultMore') : t('resultEnd')),
        state.sourceTruncated && h('p', { className: 'cm-warning' }, t('truncated')),
        state.bounded && h('p', { className: 'cm-warning' }, t('resultBounded')),
        state.more && !state.bounded && h('button', { type: 'button', disabled: state.busy, onClick: () => controller.current?.load() }, t(state.error ? 'retry' : 'moreText')));
    }

    // Defined once at module scope: a render-local component type would remount
    // the entire feed, destroying native details, full-text readers and selection.
    class ReadingViewport extends React.Component {
      positions = new Map();
      getSnapshotBeforeUpdate(previous) {
        const node = this.props.scrollRef.current;
        if (!node) return null;
        const snapshot = captureReading(node);
        if (previous.jobId !== this.props.jobId) this.positions.clear();
        else if (previous.viewKey !== this.props.viewKey) this.positions.set(previous.viewKey, snapshot);
        return previous.historyKey === this.props.historyKey ? snapshot : null;
      }
      componentDidUpdate(previous, _state, snapshot) {
        const node = this.props.scrollRef.current;
        if (!node) return;
        if (previous.jobId === this.props.jobId && previous.viewKey !== this.props.viewKey) {
          const saved = this.positions.get(this.props.viewKey);
          if (saved) restoreReading(node, saved); else node.scrollTop = 0;
          return;
        }
        const changed = previous.events !== this.props.events || previous.mode !== this.props.mode;
        const requested = previous.followRequest !== this.props.followRequest;
        if (shouldFollowUpdate({ showTasks: this.props.showTasks, requested, changed, following: this.props.following, interacting: snapshot?.interacting, manual: this.props.manual })) {
          node.scrollTop = node.scrollHeight;
          this.props.onRead();
        } else if (snapshot && !this.props.showTasks) restoreReading(node, snapshot);
      }
      render() {
        return h('div', { className: 'cm-body', ref: this.props.scrollRef, onScroll: this.props.onScroll, onWheel: this.props.onWheel, onKeyDown: this.props.onKeyDown, onToggleCapture: this.props.onInteract, onPointerDown: this.props.onInteract, onFocusCapture: event => { if (event.target !== event.currentTarget) this.props.onInteract(); }, tabIndex: 0, 'aria-label': this.props.label }, this.props.children);
      }
    }

    function Panel({ useTabInfo, t, call }) {
      const { tab } = useTabInfo();
      const [state, setState] = React.useState(() => ({ jobs: [], selected: '', views: { conversation: emptyView(), activity: emptyView() }, loading: true }));
      const [mode, setMode] = React.useState('conversation');
      const [followingByMode, setFollowingByMode] = React.useState({ conversation: true, activity: true });
      const following = followingByMode[mode];
      const setFollowing = value => setFollowingByMode(previous => ({ ...previous, [mode]: value }));
      const [followRequest, setFollowRequest] = React.useState(0);
      const [readCursors, setReadCursors] = React.useState({ conversation: 0, activity: 0 });
      const readCursor = readCursors[mode];
      const setReadCursor = value => setReadCursors(previous => ({ ...previous, [mode]: value }));
      const [readings, setReadings] = React.useState({ conversation: null, activity: null });
      const reading = readings[mode];
      const setReading = value => setReadings(previous => ({ ...previous, [mode]: value }));
      const live = { selected: state.selected, ...(state.views?.[mode] ?? emptyView()) };
      const displayed = readingWindow(reading, live, following);
      const [showResult, setShowResult] = React.useState(false);
      if (displayed !== reading) setReading(displayed);
      const [query, setQuery] = React.useState('');
      const [filter, setFilter] = React.useState('all');
      const [showTasks, setShowTasks] = React.useState(true);
      const [pollingPaused, setPollingPaused] = React.useState(false);
      const [pageStatus, setPageStatus] = React.useState(null);
      const manualRequest = React.useRef(null);
      const displayRef = React.useRef(displayed);
      displayRef.current = displayed;
      const scroll = React.useRef();
      const taskToggle = React.useRef();
      const controller = React.useRef();
      React.useEffect(() => {
        const instance = createController({ call, onChange: setState });
        controller.current = instance;
        return () => { manualRequest.current = null; instance.dispose(); if (controller.current === instance) controller.current = undefined; };
      }, [call]);
      React.useEffect(() => { controller.current?.automatic(!pollingPaused); }, [call, pollingPaused]);
      React.useEffect(() => {
        const instance = controller.current;
        const sync = () => instance?.visible(shouldPoll({ visible: tab.visible, hidden: document.hidden, aborted: tab.signal.aborted, paused: false }));
        sync(); document.addEventListener('visibilitychange', sync); tab.signal.addEventListener('abort', sync);
        return () => { document.removeEventListener('visibilitychange', sync); tab.signal.removeEventListener('abort', sync); instance?.visible(false); };
      }, [call, tab.visible, tab.signal]);
      React.useEffect(() => {
        const selectedText = () => {
          const selection = document.getSelection?.();
          if (selection && !selection.isCollapsed && (scroll.current?.contains(selection.anchorNode) || scroll.current?.contains(selection.focusNode))) setFollowing(false);
        };
        document.addEventListener('selectionchange', selectedText);
        return () => document.removeEventListener('selectionchange', selectedText);
      }, [mode]);
      // Scroll changes are handled around the actual DOM commit by ReadingViewport,
      // not by an effect that sees only the already-mutated layout.
      const job = state.jobs.find(j => j.jobId === state.selected);
      const selectedPresentation = taskPresentation(job, t);
      const stateLabel = s => dictionaries.en[`state_${s}`] ? t(`state_${s}`) : t('unknown');
      const rows = React.useMemo(() => messages(displayed.events), [displayed.events]);
      const activities = React.useMemo(() => [...displayed.events.filter(e => e.visibility === 'public' && /^(request\.accepted|job\.(running|cancelling|completed|failed|cancelled|unknown|state)|observation\.gap)$/.test(e.kind)), ...toolActivities(displayed.events)].sort((a, b) => a.seq - b.seq), [displayed.events]);
      const jobs = filterJobs(state.jobs, query, filter);
      const unavailable = state.loading || state.paused || pollingPaused;
      const onScroll = () => {
        const node = scroll.current;
        if (node.scrollHeight - node.scrollTop - node.clientHeight >= 48) setFollowing(false);
        else if (following) setReadCursor(live.cursor ?? 0);
      };
      const stopFollowing = () => setFollowing(false);
      const cancelDisplayRead = () => { manualRequest.current = null; setPageStatus(null); };
      const followLatest = () => { cancelDisplayRead(); setReading(displayed.manual && displayed.cursor > live.cursor ? { ...displayed, manual: false, followFloor: true, liveVersion: live.windowVersion } : null); setShowTasks(false); setFollowing(true); setFollowRequest(value => value + 1); setReadCursor(live.cursor ?? 0); };
      const loadPage = async (fromStart = false) => {
        const instance = controller.current;
        if (manualRequest.current || !instance) return;
        const before = { ...displayRef.current, manual: true }, token = {};
        displayRef.current = before; setReading(before);
        manualRequest.current = token;
        setPageStatus({ jobId: before.selected, mode, busy: true, fromStart });
        try {
          const result = await instance.manualPage({ jobId: before.selected, afterSeq: fromStart ? 0 : before.cursor ?? 0, windowVersion: before.windowVersion, snapshotVersion: before.snapshotVersion, mode });
          if (manualRequest.current !== token || displayRef.current !== before) return;
          const next = mergeDisplayPage(before, result, fromStart);
          displayRef.current = next;
          setReading(next);
          setPageStatus({ jobId: before.selected, mode, key: manualPageFeedback(before, next), fromStart });
        } catch (error) {
          if (manualRequest.current === token && displayRef.current.selected === before.selected) setPageStatus({ jobId: before.selected, mode, error: typeof error?.code === 'string' ? error.code : 'monitor/read-failed', fromStart });
        } finally {
          if (manualRequest.current === token) {
            manualRequest.current = null;
            setPageStatus(previous => previous?.busy ? { jobId: before.selected, mode, key: 'pageChanged', fromStart } : previous);
          }
        }
      };
      const pageFeedback = pageStatus?.jobId === state.selected && pageStatus.mode === mode ? pageStatus : null;
      const manualUnavailable = !state.selected || state.paused || !tab.visible || tab.signal.aborted || pageFeedback?.busy;
      const unread = live.events.some(event => event.seq > readCursor) || displayed.windowVersion !== live.windowVersion;
      const badge = value => h('span', { className: 'cm-badge cm-state', 'data-state': value }, h('span', { className: 'cm-dot', 'aria-hidden': true }), stateLabel(value));
      const definition = pairs => h('dl', { className: 'cm-definition' }, pairs.map(([label, value]) => h('div', { key: label }, h('dt', null, label), h('dd', null, value ?? t('unknown')))));
      const empty = (title, text) => h('div', { className: 'cm-empty' }, h('strong', null, t(title)), h('p', null, t(text)));
      const switchMode = value => { if (value === mode) return; cancelDisplayRead(); setShowResult(false); setMode(value); controller.current?.mode(value); };
      const selectJob = id => { cancelDisplayRead(); setReading(null); setReadings({ conversation: null, activity: null }); setFollowingByMode({ conversation: true, activity: true }); setReadCursors({ conversation: 0, activity: 0 }); setShowResult(false); taskToggle.current?.focus({ preventScroll: true }); controller.current?.select(id); setReadCursor(0); setShowTasks(false); setFollowRequest(value => value + 1); setFollowing(true); };
      return h('section', { className: 'cm-panel', 'aria-label': t('title') },
        h('style', null, css),
        h('header', { className: 'cm-header' },
          h('div', { className: 'cm-heading' }, h('div', null, h('p', { className: 'cm-eyebrow' }, t('title')), h('h2', null, t('overview'))), h('span', { className: 'cm-badge' }, t('readonly'))),
          h('p', { className: 'cm-meta', title: t('source') }, t('storeScope')),
          h('p', { className: 'cm-meta', role: 'status', 'aria-live': 'polite', 'aria-atomic': true }, state.error ? t('error') : pollingPaused ? t('manualPaused') : state.paused ? t('paused') : !state.jobs.length && state.loading ? t('loading') : t('ready'))),
        h(ReadingViewport, { scrollRef: scroll, onScroll, label: t(mode), jobId: state.selected, viewKey: showResult ? 'result' : mode, historyKey: `${state.selected}:${showResult ? 'result' : mode}:${displayed.windowVersion}`, events: displayed.events, manual: displayed.manual, mode, following: following && !showResult, showTasks, followRequest, onRead: () => setReadCursor(live.cursor ?? 0), onWheel: event => { if (event.deltaY < 0) stopFollowing(); }, onKeyDown: event => { if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) stopFollowing(); }, onInteract: stopFollowing },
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
          observationNotice(job?.observationDetails ?? displayed.observationDetails, displayed.gap || job?.observationGap, t('yes') === '是' ? 'zh' : 'en') && h('p', { className: 'cm-warning', style: { whiteSpace: 'pre-wrap' } }, observationNotice(job?.observationDetails ?? displayed.observationDetails, displayed.gap || job?.observationGap, t('yes') === '是' ? 'zh' : 'en')),
          displayed.clipped && h('p', { className: 'cm-warning' }, t(mode === 'conversation' ? 'conversationBounded' : 'bounded')),
          state.selected && h(React.Fragment, null,
            (showResult || job?.state === 'completed') && h('button', { type: 'button', 'aria-expanded': showResult, onClick: () => { cancelDisplayRead(); stopFollowing(); setShowResult(value => !value); } }, showResult ? `${t('backConversation')} · ${t(mode)}` : t('viewResult')),
            showResult && h(FinalResult, { key: state.selected, jobId: state.selected, call, t }),
            h('div', { hidden: showResult },
            h('div', { className: 'cm-segment', role: 'group', 'aria-label': t('selected') }, ['conversation', 'activity'].map(value => h('button', { type: 'button', key: value, 'aria-pressed': mode === value, onClick: () => switchMode(value) }, t(value), h('span', { className: 'cm-count' }, value === mode ? (value === 'conversation' ? rows.length : activities.length) : null)))),
            h('p', { className: 'cm-meta' }, t(mode === 'conversation' ? 'publicOnly' : 'activityHint')),
            h('div', { className: 'cm-feed', 'aria-label': t(mode) }, mode === 'conversation' ? (rows.length ? rows.map(row => h('article', { className: 'cm-message', 'data-role': row.actor?.role, key: `${state.selected}:${displayed.windowVersion}:${row.readingSeq}`, 'data-reading-key': JSON.stringify(['message', row.jobId, row.readingSeq]) },
              h('div', { className: 'cm-message-head' }, h('div', { className: 'cm-row' }, h('h3', null, t(row.actor?.role === 'user' ? 'user' : 'assistant')), h('span', { className: 'cm-badge' }, t(row.partial ? 'partial' : 'complete'))), h('p', { className: 'cm-meta cm-path' }, row.actor?.backend ? `${row.actor.backend} · ` : '', h(Time, { value: row.occurredAt, t }), ` · #${row.seq}`)),
              h('p', { className: 'cm-message-body' }, row.text),
              h('details', { className: 'cm-details' }, h('summary', null, t('originalTime')), h('p', { className: 'cm-path' }, localTime(row.occurredAt, t('unknown')).title ?? t('unknown'))), row.sourceTruncated && h('p', { className: 'cm-warning' }, t('truncated')),
              row.previewTruncated && h('p', { className: 'cm-warning' }, t('preview')), row.previewTruncated && h(FullText, { key: row.seq, row, call, t }))) : empty(live.loading ? 'scanning' : displayed.scanLimited ? 'pageScanLimited' : 'emptyMessages', displayed.scanLimited ? 'continueConversation' : 'noMessages'))
              : activities.length ? activities.map(event => h('article', { className: 'cm-message cm-event', key: JSON.stringify([state.selected, displayed.windowVersion, event.jobId, event.updates && event.toolCallId ? 'call' : 'event', event.toolCallId || event.seq]), 'data-reading-key': JSON.stringify(['activity', event.jobId, event.toolCallId || event.seq]) }, h('h3', null, activityLabel(event, t)), h('p', { className: 'cm-meta' }, h(Time, { value: event.occurredAt, t }), ` · #${event.seq}`),
                event.updates && h('p', { className: 'cm-meta' }, `${t('toolObservations')}: ${event.eventCount} · ${t('toolUpdates')}: ${event.updateCount}`, event.durationMs !== null ? ` · ${t('toolDuration')}: ${event.durationMs / 1000} s` : '', event.lateCount ? ` · ${t('toolLateCount')}: ${event.lateCount}` : ''),
                h('details', { className: 'cm-details' }, h('summary', null, t(event.updates ? 'toolHistory' : 'eventDetails')), definition([[t('kind'), event.kind], [t('originalTime'), localTime(event.occurredAt, t('unknown')).title], ...(event.toolCallId ? [[t('toolId'), event.toolCallId]] : []), ...activityFields(event, t)]),
                  event.updates && h(React.Fragment, null, h('p', { className: 'cm-meta' }, t('toolWindow')), h('ol', { className: 'cm-tool-history' }, event.updates.map(update => h('li', { key: update.seq }, h('p', null, `#${update.seq} · ${update.kind} · `, h(Time, { value: update.occurredAt, t })), update.late && h('p', { className: 'cm-meta' }, t('toolLate')), definition(activityFields(update, t))))))))) : empty(state.loading ? 'loading' : 'emptyActivity', 'noActivity')),
            h('div', { className: 'cm-pagination', 'aria-busy': Boolean(pageFeedback?.busy) }, h('p', { className: 'cm-meta' }, `${t('loaded')}: ${displayed.events.length} · ${t('cursor')}: ${displayed.cursor ?? 0}`), h('p', { className: 'cm-meta' }, t(displayed.scanLimited ? 'pageScanLimited' : displayed.hasMore ? 'historyMore' : 'historyEnd')),
              h('p', { className: 'cm-meta' }, t(mode === 'conversation' ? 'pageHint' : 'activityPageHint')),
              h('p', { className: 'cm-meta', role: 'status', 'aria-live': 'polite', 'aria-atomic': true }, pageFeedback?.busy ? t(mode === 'conversation' ? 'scanning' : 'loading') : pageFeedback?.error ? t('pageError') : pageFeedback?.key ? t(pageFeedback.key) : ''),
              h('button', { type: 'button', disabled: manualUnavailable, onClick: () => loadPage(Boolean(pageFeedback?.error && pageFeedback.fromStart)) }, pageFeedback?.busy ? t(mode === 'conversation' ? 'scanning' : 'loading') : pageFeedback?.error ? `${t('retry')} · ${t(pageFeedback.fromStart ? 'reset' : 'next')}` : t(displayed.scanLimited ? 'continueConversation' : 'next')),
              h('button', { type: 'button', disabled: manualUnavailable, onClick: () => loadPage(true) }, t('reset'))))),
          h('details', { className: 'cm-details cm-scope' }, h('summary', null, t('scope')), h('p', null, t('source')), h('p', null, t('timeZoneHint')), h('p', null, t('cadence')))),
        h('footer', { className: 'cm-footer' },
          h('p', { className: 'cm-meta', role: 'status' }, t(pollingPaused ? 'pauseHint' : !following || displayed.manual ? 'readingHeld' : 'follow')),
          h('div', { className: 'cm-actions' }, h('button', { type: 'button', 'aria-pressed': pollingPaused, onClick: () => setPollingPaused(value => !value) }, t(pollingPaused ? 'resume' : 'pause'))),
          h('button', { type: 'button', onClick: followLatest, disabled: showResult || !state.selected || (following && !displayed.manual && !showTasks) }, t(following && !displayed.manual && !showTasks ? 'follow' : unread ? 'newEvents' : 'latest'))));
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
      testing: { emptyView, endpointFor, validateViewPage, readingWindow, mergeDisplayPage, manualPageFeedback, shouldFollowUpdate, readingScrollTop, sameValue, reuseRecords, toolActivities, createController, createTextController, mergeEventPage, messages, dictionaries, toolLabel, filterJobs, shouldPoll, activityLabel, activityFields, taskPresentation, localTime, css },
    };
  },
});
