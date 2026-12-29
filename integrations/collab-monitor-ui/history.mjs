import { toolActivities } from './runtime.mjs';

export function messages(events, activity = events) {
  const rows = [], byMessage = new Map(), answers = new Map();
  let previous, lastSeq, calls, cursor = 0;
  for (const event of events) {
    if (event.visibility !== 'public' || !/^message\.(started|delta|completed|corrected)$/.test(event.kind) || typeof event.payload?.text !== 'string') continue;
    const { jobId, actor, messageId, seq, occurredAt, payload } = event;
    const partial = event.kind === 'message.delta' || event.kind === 'message.started';
    const after = lastSeq;
    lastSeq = seq;
    if (partial && previous?.partial && previous.jobId === jobId && previous.messageId === messageId &&
        previous.actor?.role === actor?.role && !previous.previewTruncated && !payload.previewTruncated) {
      // Raw seq is contiguous per job. Paging and token batching alone never
      // create a break. Keep paragraph boundaries beyond the activity window.
      if (actor?.role === 'assistant' && previous.text && (seq > after + 1 || event.kind === 'message.started')) {
        // Assign a call to its first observation. Later updates, including
        // completions after another passage, are not additional calls.
        calls ??= toolActivities(activity);
        while (cursor < calls.length && calls[cursor].seq <= after) cursor++;
        const start = cursor;
        while (cursor < calls.length && calls[cursor].seq < seq) cursor++;
        const group = calls.slice(start, cursor).filter(call => call.jobId === jobId);
        const offset = previous.text.length;
        if (previous.breaks?.at(-1)?.offset !== offset) {
          (previous.breaks ??= []).push({ offset, count: group.length,
            commands: group.length > 0 && group.every(call => call.payload.toolKind === 'execute') });
        }
      }
      previous.text += payload.text;
      previous.sourceTruncated ||= payload.truncated === true;
      continue;
    }
    const row = { jobId, actor, messageId, seq, occurredAt, readingSeq: seq, text: payload.text, partial,
      sourceTruncated: payload.truncated === true, previewTruncated: payload.previewTruncated === true };
    // The terminal answer often repeats the entire anonymous stream in one
    // event. Transfer only verified layout offsets, never provisional text.
    if (!partial && previous?.breaks && previous.jobId === jobId && actor?.role === 'assistant' &&
        (messageId === previous.messageId || messageId === jobId + ':answer')) {
      // Shared ACP can retain just the tail. DSH may also preview that tail.
      const length = payload.textLength ?? row.text.length;
      const start = row.sourceTruncated ? Math.max(0, previous.text.length - length) : 0;
      if (row.text.startsWith(previous.text) ||
          (start + length === previous.text.length && previous.text.startsWith(row.text, start))) {
        row.breaks = start ? previous.breaks.filter(b => b.offset > start).map(b => ({ ...b, offset: b.offset - start })) : previous.breaks;
      }
    }
    previous = row;
    const key = JSON.stringify([jobId, actor?.role, messageId]);
    const segments = byMessage.get(key);
    if (!partial && segments) {
      // Keep the first DOM anchor, but read full text from the completion.
      row.readingSeq = rows[segments[0]].readingSeq;
      rows[segments[0]] = row;
      while (segments.length > 1) rows[segments.pop()] = null;
    } else {
      // Truncated previews each need their own reader until completion.
      if (segments) segments.push(rows.length);
      else byMessage.set(key, [rows.length]);
      rows.push(row);
    }
    if (!partial) {
      // A subsequent anonymous message has no link to this completed one.
      if (!messageId) byMessage.delete(key);
      if (actor?.role === 'assistant' && messageId === `${jobId}:answer`) answers.set(jobId, seq);
    }
  }
  // Only the job's explicit answer supersedes other provisional streams.
  return rows.filter(row => row && !(row.partial && row.actor?.role === 'assistant' && row.seq < answers.get(row.jobId)));
}

// Wire values are JSON. Reuse equal records/arrays so a read with no changes
// cannot trigger DOM updates or discard native disclosure/selection state.
export function sameValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameValue(a[key], b[key]));
}
export function reuseRecords(previous, incoming, identity) {
  const old = new Map(previous.map(row => [identity(row), row]));
  const rows = incoming.map(row => { const prior = old.get(identity(row)); return sameValue(prior, row) ? prior : row; });
  return rows.length === previous.length && rows.every((row, i) => row === previous[i]) ? previous : rows;
}
const ACTIVITY_LIMIT = 500;
function historyWindow(state, page, mode, reset) {
  // Most polls land at the end. Keep even a 10,000-fragment view untouched.
  if (!reset && !page.events.length) return { events: state.events, clipped: state.clipped };
  const bySeq = new Map((reset ? [] : state.events).map(event => [event.seq, event]));
  for (const event of page.events) {
    if (reset || event.seq > state.cursor) bySeq.set(event.seq, event);
  }
  const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  const cap = mode === 'conversation' ? 10000 : ACTIVITY_LIMIT;
  let start = Math.max(0, merged.length - cap);
  if (mode === 'conversation') {
    let units = 0;
    for (let i = merged.length - 1; i >= start; i--) {
      units += typeof merged[i].payload?.text === 'string' ? merged[i].payload.text.length : 0;
      if (units > 8 * 1024 * 1024) { start = i + 1; break; }
    }
  }
  return {
    events: reuseRecords(state.events, merged.slice(start), event => event.seq),
    clipped: (!reset && state.clipped) || start > 0,
  };
}

/** Reset replaces a snapshot window; it never invents an observation gap. */
export function mergeEventPage(state, page, mode = state.mode ?? 'activity') {
  const reset = page.reset === true;
  const { events, clipped } = historyWindow(state, page, mode, reset);
  let tools = reset ? undefined : state.tools;
  if (page.tools?.length) tools = [...(tools ?? []), ...page.tools].slice(-ACTIVITY_LIMIT);
  // A replayed snapshot is not a new history epoch. Only conflicting reuse of
  // a sequence invalidates text readers; appends/trims retain mounted rows.
  const previous = reset && new Map(state.events.map(event => [event.seq, event]));
  const replaced = reset && events.some(event => previous.has(event.seq) && previous.get(event.seq) !== event);
  const rewound = reset && page.nextSeq < state.cursor;
  const epochChanged = page.snapshotVersion !== undefined && state.snapshotVersion !== undefined && page.snapshotVersion !== state.snapshotVersion;
  return {
    events, ...(tools && { tools }), cursor: page.nextSeq, hasMore: page.hasMore === true,
    scanned: page.scanned ?? 0, scanLimited: page.scanLimited === true,
    gap: state.gap || page.gap === true || page.observationGap === true || (page.observationDetails?.schemaVersion === 1 && page.observationDetails.sourceGap === true),
    observationDetails: !page.observationDetails || sameValue(state.observationDetails, page.observationDetails) ? state.observationDetails : page.observationDetails,
    clipped,
    snapshotVersion: page.snapshotVersion ?? state.snapshotVersion,
    windowVersion: (state.windowVersion ?? 0) + (replaced || rewound || epochChanged ? 1 : 0),
  };
}

export const emptyView = (windowVersion = 0) => ({ events: [], cursor: 0, hasMore: false, gap: false, observationDetails: undefined, clipped: false, windowVersion, loaded: false, snapshotVersion: undefined, scanned: 0, scanLimited: false, error: '', loading: false });

const invalidHistory = () => Object.assign(new Error('Invalid history page'), { code: 'monitor/invalid-page' });

export function validateViewPage(page, afterSeq, mode, jobId) {
  if (!Array.isArray(page?.events) || page.events.length > 50 ||
      !Number.isSafeInteger(page.nextSeq) || typeof page.hasMore !== 'boolean' ||
      (page.jobId !== undefined && page.jobId !== jobId)) throw invalidHistory();
  // A reset can rewind to an entirely different sequence space. Conversation
  // omits activities, so nextSeq may advance even on an empty message page.
  let previous = page.reset === true ? 0 : afterSeq;
  if (page.nextSeq < previous || (page.hasMore && page.nextSeq === previous)) throw invalidHistory();
  if (page.tools !== undefined) {
    if (mode !== 'conversation' || !Array.isArray(page.tools) || page.tools.length > ACTIVITY_LIMIT) throw invalidHistory();
    let seq = previous;
    for (const tool of page.tools) {
      if (tool?.jobId !== jobId || tool.visibility !== 'public' || !/^tool\.(started|updated|completed|failed)$/.test(tool.kind) ||
          !Number.isSafeInteger(tool.seq) || tool.seq <= seq || tool.seq > page.nextSeq) throw invalidHistory();
      seq = tool.seq;
    }
  }
  for (const event of page.events) {
    if (event?.jobId !== jobId || event.visibility !== 'public' || typeof event.kind !== 'string' ||
        !Number.isSafeInteger(event.seq) || event.seq <= previous || event.seq > page.nextSeq ||
        (mode === 'conversation' && !/^message\.(started|delta|completed|corrected)$/.test(event.kind))) throw invalidHistory();
    previous = event.seq;
  }
}

export async function readHistory(load, jobId, view, mode, signal) {
  async function read(afterSeq) {
    signal?.throwIfAborted();
    const page = await load({ jobId, afterSeq, limit: 50 }, signal);
    signal?.throwIfAborted();
    validateViewPage(page, afterSeq, mode, jobId);
    return page;
  }
  const page = await read(view.cursor);
  if (page.reset === true || !view.cursor || view.snapshotVersion === undefined ||
      page.snapshotVersion === undefined || page.snapshotVersion === view.snapshotVersion) return page;
  // A rewritten snapshot may reuse sequences without explicitly resetting.
  const restart = await read(0);
  if (restart.snapshotVersion !== page.snapshotVersion) {
    throw Object.assign(new Error('History changed during read'), { code: 'monitor/stale-read' });
  }
  return { ...restart, reset: true };
}

/** Read a single message or independent result in bounded UTF-16 pages. */
export function createTextController({ call, jobId, seq, endpoint = 'text', onChange, timers = globalThis }) {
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
          publish({ available: false, reason: page.reason === 'unsupported' ? 'unsupported' : 'unavailable',
            text: '', cursor: 0, more: false, sourceTruncated: null });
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

/** Require an unambiguous ISO instant; do not coerce missing values into epoch. */
export function localTime(value, unknown, timeZone) {
  const fallback = { text: unknown, dateTime: undefined, title: undefined };
  if (typeof value !== 'string') return fallback;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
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
