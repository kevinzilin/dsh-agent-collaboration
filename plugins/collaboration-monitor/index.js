import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createMonitorWorker } from './worker-client.mjs';
import { readAPI } from './worker-api.mjs';
import { READ_ENDPOINTS, validateRead, publicFailure } from './worker-protocol.mjs';

export const name = 'collaboration-monitor';
export const inject = ['connection'];
export const CHANNEL = '/api';
export const PREFIX = 'collaboration-monitor';
const bad = () => Object.assign(new Error('Invalid monitor request.'), { code: 'INVALID_INPUT' });
const fail = (code, message) => ({ ok: false, error: { code, message, details: {} } });
const keys = (value, allowed) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k))) throw bad();
};

/** Owner authorization stays in the Host; no wire-supplied principal reaches the worker. */
export function createHandler(reader) {
  return async (endpoint, input, signal, peer) => {
    if (peer?.principal?.kind !== 'owner') return fail('monitor/forbidden', 'Owner access required.');
    if (signal?.aborted || peer?.signal?.aborted) return fail('monitor/cancelled', 'Read cancelled.');
    if (!READ_ENDPOINTS.includes(endpoint)) return fail('monitor/not-found', 'Unknown read endpoint.');
    try {
      const args = validateRead(endpoint, input);
      const result = typeof reader.request === 'function' ? await reader.request(endpoint, args) : await readAPI(reader, endpoint, args);
      if (signal?.aborted || peer?.signal?.aborted) return fail('monitor/cancelled', 'Read cancelled.');
      return result;
    } catch (error) { return publicFailure(error); }
  };
}

/** Exact Fetch routes are owner-only in Connection before this callback is reached.
 * They receive no peer argument; the trusted owner adapter is never wire supplied.
 * Use the documented RPC envelope so Client connection.rpc.call remains usable.
 */
export function createFetchRoute(endpoint, reader) {
  if (!READ_ENDPOINTS.includes(endpoint)) throw bad();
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
  // Lazy until the first authorized read. A fresh process imports all reader
  // dependencies, unlike a cache-busted Host entry with stale ESM descendants.
  const reader = createMonitorWorker({ root, desktopJobsRoot });
  ctx.effect(() => () => reader.dispose(), 'collaboration-monitor: read worker lifetime');
  for (const endpoint of READ_ENDPOINTS) ctx.effect(() => ctx.connection.fetch.register(createFetchRoute(endpoint, reader)), `collaboration-monitor: owner-only ${endpoint}`);
}
