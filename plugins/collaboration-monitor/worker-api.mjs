import { performance } from 'node:perf_hooks';
import { publicTurnModels } from '../../integrations/collab-core/projection.mjs';
import { publicObservationDetails } from '../../integrations/collab-core/observation-details.mjs';
import { validateRead, publicFailure, fault, CONVERSATION_LIMITS } from './worker-protocol.mjs';

const JOB_FIELDS = ['schemaVersion', 'jobId', 'channelId', 'requestId', 'backend', 'cwd', 'session', 'state', 'version', 'createdAt', 'updatedAt', 'observationGap', 'storedState', 'observationNote', 'sourceBackend', 'transport'];
const EVENT_FIELDS = ['schemaVersion', 'channelId', 'jobId', 'requestId', 'seq', 'occurredAt', 'kind', 'messageId', 'toolCallId'];
const pick = (value, fields) => Object.fromEntries(fields.filter(k => Object.hasOwn(value, k)).map(k => [k, value[k]]));
const publicEvent = event => {
  if (event?.visibility !== 'public' || !/^(?:message\.(?:started|delta|completed|corrected)|tool\.(?:started|updated|completed|failed)|request\.accepted|job\.(?:running|cancelling|completed|failed|cancelled|unknown|state)|observation\.gap)$/.test(event.kind) || !['user', 'assistant', 'system'].includes(event.actor?.role)) throw fault('STORE_CORRUPT');
  const source = event.payload ?? {};
  // Text is public only on messages. Never copy tool output or an arbitrary
  // failure reason from an activity event into the read API (including /text).
  let payload;
  if (event.kind === 'observation.gap') payload = publicObservationDetails({ schemaVersion: 1, reasons: [source] }).reasons[0] ?? {};
  else if (event.kind.startsWith('message.')) payload = pick(source, ['text', 'truncated']);
  else if (event.kind.startsWith('tool.')) {
    payload = {};
    if (['running', 'pending', 'in_progress', 'completed', 'failed', 'cancelled'].includes(source.status)) payload.status = source.status;
    if (['read', 'edit', 'delete', 'move', 'search', 'execute', 'fetch', 'switch_mode', 'other'].includes(source.toolKind)) payload.toolKind = source.toolKind;
    if (Number.isSafeInteger(source.exitCode)) payload.exitCode = source.exitCode;
  } else {
    payload = {};
    if (states.includes(source.state)) payload.state = source.state;
    if (Number.isSafeInteger(source.version)) payload.version = source.version;
    if (['completed', 'aborted', 'blocked', 'error', 'max-tokens', 'interrupted', 'forked', 'unknown'].includes(source.reason)) payload.reason = source.reason;
  }
  const count = event.payload?.updateCount;
  if (event.kind === 'tool.updated' && Number.isSafeInteger(count) && count >= 2 && count <= 256) payload.updateCount = count;
  return { ...pick(event, EVENT_FIELDS), visibility: 'public', actor: pick(event.actor, ['backend', 'role']), payload };
};
const observation = value => {
  const details = publicObservationDetails(value?.observationDetails, value);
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
  const tools = [];
  let reset = false, snapshotVersion, observationGap, observationDetails, sawPage = false, resets = 0, scanLimited = false;
  function result() {
    return { events, nextSeq, hasMore, gap, ...(reset && { reset }), ...(snapshotVersion !== undefined && { snapshotVersion }),
      ...(observationGap !== undefined && { observationGap }), ...(observationDetails && { observationDetails }),
      ...(tools.length && { tools: tools.slice(-budget.tools) }), scanned, scanLimited };
  }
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
      reset = true; events = []; tools.length = 0;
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
      // Reuse the public events already scanned for this conversation cursor.
      // Never forward tool output, or poll the independent activity endpoint.
      else if (event.kind.startsWith('tool.')) tools.push(pick(event, ['jobId','seq','visibility','kind','toolCallId','occurredAt','payload']));
      if (events.length === args.limit) {
        hasMore = index + 1 < page.events.length || page.hasMore || nextSeq < page.nextSeq;
        return result();
      }
    }
    if (tools.length > budget.tools) tools.splice(0, tools.length - budget.tools);
    if (page.reset !== true && (page.nextSeq < cursor || (page.hasMore && page.nextSeq <= cursor))) throw fault('STORE_CORRUPT');
    if (page.reset === true && page.hasMore && !page.events.length) throw fault('STORE_CORRUPT');
    nextSeq = page.nextSeq; hasMore = page.hasMore;
  }
  return result();
}

async function readResult(reader, { jobId, offset, limit }) {
  const value = await reader.result(jobId);
  if (value?.jobId !== jobId || !states.includes(value.state)) throw fault('STORE_CORRUPT');
  const text = value.result?.answer;
  if (value.state !== 'completed' || typeof text !== 'string' || !text.trim()) {
    return { jobId, state: value.state, available: false, text: '', nextOffset: 0, hasMore: false, sourceTruncated: null };
  }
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
      if (args.projectsOnly) return { ok: true, value: pick(listing, ['projects', 'partial']) };
      value = { jobs: listing.jobs.map(job => {
        const turnModels = publicTurnModels(job.turnModels);
        return { ...pick(job, JOB_FIELDS), ...observation(job), ...(turnModels && { turnModels }) };
      }), hasMore: listing.hasMore, ...pick(listing, ['dispatchProject']),
        ...(listing.partial !== undefined ? { partial: listing.partial, unavailableCount: listing.unavailableCount } : {}) };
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
