import { performance } from 'node:perf_hooks';
import { publicObservationDetails } from '../../integrations/collab-core/observation-details.mjs';
import { validateRead, publicFailure, fault, CONVERSATION_LIMITS } from './worker-protocol.mjs';

const JOB_FIELDS = ['schemaVersion', 'jobId', 'channelId', 'requestId', 'backend', 'cwd', 'session', 'state', 'version', 'createdAt', 'updatedAt', 'observationGap', 'storedState', 'observationNote', 'sourceBackend', 'transport'];
const EVENT_FIELDS = ['schemaVersion', 'channelId', 'jobId', 'requestId', 'seq', 'occurredAt', 'kind', 'messageId', 'toolCallId'];
const pick = (value, fields) => Object.fromEntries(fields.filter(k => Object.hasOwn(value, k)).map(k => [k, value[k]]));
const publicEvent = event => {
  if (event?.visibility !== 'public' || !/^(?:message\.(?:started|delta|completed|corrected)|tool\.(?:started|updated|completed|failed)|request\.accepted|job\.(?:running|cancelling|completed|failed|cancelled|unknown|state)|observation\.gap)$/.test(event.kind) || !['user', 'assistant', 'system'].includes(event.actor?.role)) throw fault('STORE_CORRUPT');
  const payload = event.kind === 'observation.gap'
    ? publicObservationDetails({ schemaVersion: 1, reasons: [event.payload] }).reasons[0] ?? {}
    : pick(event.payload ?? {}, ['text', 'truncated', 'state', 'version', 'reason', 'status', 'toolKind', 'exitCode']);
  return { ...pick(event, EVENT_FIELDS), visibility: 'public', actor: pick(event.actor, ['backend', 'role']), payload };
};
const observation = value => {
  const details = publicObservationDetails(value?.observationDetails);
  return details ? { observationDetails: details } : {};
};
const preview = event => {
  const text = event.payload?.text;
  return typeof text !== 'string' || text.length <= 8192 ? event : { ...event, payload: { ...event.payload, text: text.slice(0, 8192), previewTruncated: true, textLength: text.length } };
};
const nat = value => Number.isSafeInteger(value) && value >= 0;
const states = ['accepted', 'running', 'cancelling', 'completed', 'failed', 'cancelled', 'unknown'];

/** Bounded raw-stream scanning; the cursor advances only over consumed events.
 * `now` is a local test dependency, never supplied by RPC or plugin config.
 */
export async function readConversation(reader, args, { now = () => performance.now() } = {}) {
  const budget = CONVERSATION_LIMITS, deadline = now() + budget.milliseconds;
  let events = [], nextSeq = args.afterSeq, hasMore = true, gap = false, scanned = 0, pages = 0;
  let reset = false, snapshotVersion, observationGap, observationDetails, sawPage = false, resets = 0, scanLimited = false;
  while (hasMore && events.length < args.limit) {
    const remaining = deadline - now();
    if (pages >= budget.pages || scanned >= budget.events || remaining <= 0) { scanLimited = true; break; }
    const requested = Math.min(budget.pageSize, budget.events - scanned), cursor = nextSeq;
    let timer, page;
    try {
      page = await Promise.race([
        reader.events({ jobId: args.jobId, afterSeq: cursor, limit: requested }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(fault('WORKER_TIMEOUT')), remaining); }),
      ]);
    } catch (error) {
      if (error?.code !== 'WORKER_TIMEOUT' || !sawPage) throw error;
      scanLimited = true; break;
    } finally { clearTimeout(timer); }
    pages++;
    if (!page || !Array.isArray(page.events) || page.events.length > requested || !nat(page.nextSeq) || typeof page.hasMore !== 'boolean' || typeof page.gap !== 'boolean' || (page.reset !== undefined && typeof page.reset !== 'boolean') || (page.snapshotVersion !== undefined && !nat(page.snapshotVersion)) || (page.observationGap !== undefined && typeof page.observationGap !== 'boolean')) throw fault('STORE_CORRUPT');
    const changed = sawPage && snapshotVersion !== page.snapshotVersion;
    gap ||= page.gap;
    observationDetails = publicObservationDetails(page.observationDetails) ?? observationDetails;
    if (page.observationGap !== undefined) observationGap = observationGap === true || page.observationGap;
    snapshotVersion = page.snapshotVersion;
    sawPage = true;
    if (changed || page.reset === true) {
      if (++resets > budget.resets) throw fault('WORKER_LIMIT');
      reset = true; events = [];
      if (changed && page.reset !== true) {
        // A new epoch may use a cursor larger than the old one. Re-read its start
        // rather than mixing epochs or skipping its earlier messages.
        nextSeq = 0; hasMore = true; continue;
      }
    }
    let previous = page.reset === true ? -1 : cursor;
    for (let index = 0; index < page.events.length; index++) {
      const raw = page.events[index];
      if (!nat(raw?.seq) || raw.seq < 1 || raw.seq <= previous || raw.seq > page.nextSeq || (raw.jobId !== undefined && raw.jobId !== args.jobId)) throw fault('STORE_CORRUPT');
      const event = publicEvent(raw); // Fail closed even for skipped activity.
      previous = event.seq; nextSeq = event.seq; scanned++;
      if (event.kind.startsWith('message.')) events.push(preview(event));
      if (events.length === args.limit) {
        hasMore = index + 1 < page.events.length || page.hasMore || nextSeq < page.nextSeq;
        return { events, nextSeq, hasMore, gap, ...(reset ? { reset: true } : {}), ...(snapshotVersion !== undefined ? { snapshotVersion } : {}), ...(observationGap !== undefined ? { observationGap } : {}), ...(observationDetails ? { observationDetails } : {}), scanned, scanLimited: false };
      }
    }
    if (page.reset !== true && (page.nextSeq < cursor || (page.hasMore && page.nextSeq <= cursor))) throw fault('STORE_CORRUPT');
    if (page.reset === true && page.hasMore && !page.events.length) throw fault('STORE_CORRUPT');
    nextSeq = page.nextSeq; hasMore = page.hasMore;
  }
  return { events, nextSeq, hasMore, gap, ...(reset ? { reset: true } : {}), ...(snapshotVersion !== undefined ? { snapshotVersion } : {}), ...(observationGap !== undefined ? { observationGap } : {}), ...(observationDetails ? { observationDetails } : {}), scanned, scanLimited };
}

async function readResult(reader, { jobId, offset, limit }) {
  const unavailable = (state, reason) => ({ jobId, state, available: false, text: '', nextOffset: 0, hasMore: false, sourceTruncated: null, ...(reason ? { reason } : {}) });
  const unsupported = async () => {
    const status = typeof reader.status === 'function' ? await reader.status(jobId) : null;
    if (status && (status.jobId !== jobId || !states.includes(status.state))) throw fault('STORE_CORRUPT');
    return unavailable(status?.state ?? 'unknown', 'unsupported');
  };
  // Desktop's legacy owner adapter synthesizes result from message.completed.
  // That is not an authoritative final answer, even when it exposes result().
  if (jobId.startsWith('djob-') || typeof reader.result !== 'function') return unsupported();
  let value;
  try { value = await reader.result(jobId); }
  catch (error) { if (error?.code === 'UNSUPPORTED_READ') return unsupported(); throw error; }
  if (value?.jobId !== jobId || !states.includes(value.state)) throw fault('STORE_CORRUPT');
  const text = value.result?.answer;
  if (value.state !== 'completed' || typeof text !== 'string' || text.length === 0) return unavailable(value.state);
  if (offset > text.length) throw fault();
  // Explicit fields only: no result warnings/errors/limitations or raw metadata.
  return { jobId, state: value.state, available: true, text: text.slice(offset, offset + limit), nextOffset: Math.min(offset + limit, text.length), hasMore: offset + limit < text.length, sourceTruncated: value.result.truncated === true };
}

/** Public read projection shared by in-process test adapters and the private worker. */
export async function readAPI(reader, endpoint, input) {
  try {
    const args = validateRead(endpoint, input);
    let value;
    if (endpoint === 'list') {
      const listing = await reader.list(args);
      value = { jobs: listing.jobs.map(job => ({ ...pick(job, JOB_FIELDS), ...observation(job) })), hasMore: listing.hasMore, ...(listing.partial !== undefined ? { partial: listing.partial, unavailableCount: listing.unavailableCount } : {}) };
    } else if (endpoint === 'events') {
      const page = await reader.events(args);
      value = { nextSeq: page.nextSeq, hasMore: page.hasMore, gap: page.gap, ...pick(page, ['reset', 'snapshotVersion', 'observationGap']), ...observation(page), events: page.events.map(publicEvent).map(preview) };
    } else if (endpoint === 'conversation') {
      value = await readConversation(reader, args);
    } else if (endpoint === 'result') {
      value = await readResult(reader, args);
    } else {
      const { jobId, seq, offset, limit } = args;
      const page = await reader.events({ jobId, afterSeq: seq - 1, limit: 1 });
      const event = page.events[0] ? publicEvent(page.events[0]) : undefined;
      if (event?.seq !== seq || typeof event.payload?.text !== 'string') return { ok: false, error: { code: 'monitor/not-found', message: 'Public message not found.', details: {} } };
      const text = event.payload.text;
      if (offset > text.length) throw fault();
      value = { text: text.slice(offset, offset + limit), nextOffset: Math.min(offset + limit, text.length), hasMore: offset + limit < text.length, sourceTruncated: event.payload.truncated === true };
    }
    return { ok: true, value };
  } catch (error) { return publicFailure(error); }
}
