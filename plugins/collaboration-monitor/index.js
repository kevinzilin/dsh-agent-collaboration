import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createCollaborationReader } from '../../integrations/collab-core/index.mjs';
import { createCompositeReader, createDesktopOwnerReader } from '../../integrations/collab-monitor-reader/index.mjs';

export const name = 'collaboration-monitor';
export const inject = ['connection'];
export const CHANNEL = '/api';
export const PREFIX = 'collaboration-monitor';
const bad = () => Object.assign(new Error('Invalid monitor request.'), { code: 'INVALID_INPUT' });
const fail = (code, message) => ({ ok: false, error: { code, message, details: {} } });
const integer = (v, lo, hi) => { if (!Number.isSafeInteger(v) || v < lo || v > hi) throw bad(); return v; };
const keys = (value, allowed) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k))) throw bad();
};
const jobId = value => { if (typeof value !== 'string' || !/^(?:job|djob)-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value)) throw bad(); return value; };
const MAX_PREVIEW = 8192;
const JOB_FIELDS = ['schemaVersion', 'jobId', 'channelId', 'requestId', 'backend', 'cwd', 'session', 'state', 'version', 'createdAt', 'updatedAt', 'observationGap', 'storedState', 'observationNote', 'sourceBackend', 'transport'];
const EVENT_FIELDS = ['schemaVersion', 'channelId', 'jobId', 'requestId', 'seq', 'occurredAt', 'kind', 'messageId', 'toolCallId'];
const pick = (value, fields) => Object.fromEntries(fields.filter(k => Object.hasOwn(value, k)).map(k => [k, value[k]]));
const publicEvent = event => {
  if (event?.visibility !== 'public' || !/^(?:message\.(?:started|delta|completed|corrected)|tool\.(?:started|updated|completed|failed)|request\.accepted|job\.(?:running|cancelling|completed|failed|cancelled|unknown|state)|observation\.gap)$/.test(event.kind) || !['user', 'assistant', 'system'].includes(event.actor?.role)) throw Object.assign(new Error(), { code: 'STORE_CORRUPT' });
  return { ...pick(event, EVENT_FIELDS), visibility: 'public', actor: pick(event.actor, ['backend', 'role']), payload: pick(event.payload ?? {}, ['text', 'truncated', 'state', 'version', 'reason', 'status', 'toolKind', 'exitCode', 'code', 'droppedEvents', 'deliveryUncertain']) };
};

/** Only explicit non-mutating readers are reachable; never job services or execution. */
export function createHandler(reader) {
  return async (endpoint, input, signal, peer) => {
    if (peer?.principal?.kind !== 'owner') return fail('monitor/forbidden', 'Owner access required.');
    if (signal?.aborted || peer?.signal?.aborted) return fail('monitor/cancelled', 'Read cancelled.');
    try {
      let value;
      if (endpoint === 'list') {
        keys(input, ['limit', 'offset']);
        const listing = await reader.list({ limit: integer(input.limit ?? 50, 1, 100), offset: integer(input.offset ?? 0, 0, 10000) });
        value = { jobs: listing.jobs.map(job => pick(job, JOB_FIELDS)), hasMore: listing.hasMore, ...(listing.partial !== undefined ? { partial: listing.partial, unavailableCount: listing.unavailableCount } : {}) };
      } else if (endpoint === 'events') {
        keys(input, ['jobId', 'afterSeq', 'limit']);
        const page = await reader.events({ jobId: jobId(input.jobId), afterSeq: integer(input.afterSeq ?? 0, 0, Number.MAX_SAFE_INTEGER), limit: integer(input.limit ?? 50, 1, 50) });
        value = { nextSeq: page.nextSeq, hasMore: page.hasMore, gap: page.gap, ...pick(page, ['reset', 'snapshotVersion', 'observationGap']), events: page.events.map(publicEvent).map(event => {
          const text = event.payload?.text;
          if (typeof text !== 'string' || text.length <= MAX_PREVIEW) return event;
          return { ...event, payload: { ...event.payload, text: text.slice(0, MAX_PREVIEW), previewTruncated: true, textLength: text.length } };
        }) };
      } else if (endpoint === 'text') {
        keys(input, ['jobId', 'seq', 'offset', 'limit']);
        const seq = integer(input.seq, 1, Number.MAX_SAFE_INTEGER);
        const offset = integer(input.offset ?? 0, 0, 16 * 1024 * 1024);
        const limit = integer(input.limit ?? 32768, 1, 32768);
        const page = await reader.events({ jobId: jobId(input.jobId), afterSeq: seq - 1, limit: 1 });
        const event = page.events[0] ? publicEvent(page.events[0]) : undefined;
        if (event?.seq !== seq || typeof event.payload?.text !== 'string') return fail('monitor/not-found', 'Public message not found.');
        const text = event.payload.text;
        if (offset > text.length) throw bad();
        value = { text: text.slice(offset, offset + limit), nextOffset: Math.min(offset + limit, text.length), hasMore: offset + limit < text.length, sourceTruncated: event.payload.truncated === true };
      } else return fail('monitor/not-found', 'Unknown read endpoint.');
      if (signal?.aborted || peer?.signal?.aborted) return fail('monitor/cancelled', 'Read cancelled.');
      return { ok: true, value };
    } catch (error) {
      // Never expose raw filesystem exceptions, stack, or arbitrary persisted error detail.
      const code = ['INVALID_INPUT', 'INVALID_JOB_ID', 'JOB_NOT_FOUND', 'STORE_CORRUPT', 'STORE_LOCKED', 'STORE_LIMIT'].includes(error?.code) ? error.code : 'READ_FAILED';
      return fail(`monitor/${code.toLowerCase().replaceAll('_', '-')}`, `Read unavailable (${code}).`);
    }
  };
}

/** Exact Fetch routes are owner-only in Connection before this callback is reached.
 * They receive no peer argument; the trusted owner adapter is never wire supplied.
 * Use the documented RPC envelope so Client connection.rpc.call remains usable.
 */
export function createFetchRoute(endpoint, reader) {
  if (!['list', 'events', 'text'].includes(endpoint)) throw bad();
  const method = `${PREFIX}/${endpoint}`;
  const handler = createHandler(reader);
  return { path: `${CHANNEL}/${method}`, methods: ['POST'], requestBody: 'buffered', async fetch(request) {
    if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') return new Response('JSON required', { status: 415 });
    // Shared bridge caps bodies before transfer; impose a narrower monitor cap too.
    if (Number(request.headers.get('content-length')) > 4096) return new Response('request too large', { status: 413 });
    const chunks = []; let size = 0;
    if (request.body) {
      const body = request.body.getReader();
      try {
        for (;;) { const part = await body.read(); if (part.done) break; size += part.value.byteLength; if (size > 4096) { await body.cancel(); return new Response('request too large', { status: 413 }); } chunks.push(part.value); }
      } finally { body.releaseLock(); }
    }
    let envelope;
    try {
      envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      keys(envelope, ['type', 'rpcId', 'method', 'payload']);
      if (envelope.type !== 'client-request' || typeof envelope.rpcId !== 'string' || envelope.rpcId.length > 256 || envelope.method !== method || !Object.hasOwn(envelope, 'payload')) throw bad();
    } catch { return new Response('invalid RPC envelope', { status: 400 }); }
    const result = await handler(endpoint, envelope.payload, request.signal, { principal: { kind: 'owner' }, signal: request.signal });
    return Response.json({ type: 'server-response', rpcId: envelope.rpcId, result });
  } };
}

export function apply(ctx, config = {}) {
  keys(config, ['root', 'desktopJobsRoot']);
  const root = config.root ?? process.env.DSH_COLLAB_ROOT ?? join(homedir(), '.acpx', 'collaboration-v1');
  const desktopJobsRoot = config.desktopJobsRoot ?? join(homedir(), '.acpx', 'dsh-desktop-jobs');
  for (const path of [root, desktopJobsRoot]) if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw new Error('Monitor root must be an absolute operator-owned directory.');
  const reader = createCompositeReader({ local: createCollaborationReader({ root }), desktop: createDesktopOwnerReader({ root: desktopJobsRoot }) });
  for (const endpoint of ['list', 'events', 'text']) ctx.effect(() => ctx.connection.fetch.register(createFetchRoute(endpoint, reader)), `collaboration-monitor: owner-only ${endpoint}`);
}
