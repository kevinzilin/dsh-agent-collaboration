import { createServer } from 'node:http';
import { bridgeError } from './grants.mjs?bridge-cdx1';
import { ACTION_FIELDS, validateActionArgs, PUBLIC_ERRORS } from './protocol.mjs?bridge-cdx1';
const publicErrors = new Set(PUBLIC_ERRORS);
const maxBodyBytes = 256 * 1024;
const endpoints = new Map(Object.entries(ACTION_FIELDS).map(([action, keys]) => ['/collaboration/' + action, { action, keys }]));
function validateEnvelope({ remoteAddress, host, expectedHost, origin, method, url, authorization }) {
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remoteAddress)) throw bridgeError('FORBIDDEN', 'Loopback connection required.');
  if (host !== expectedHost || origin !== undefined) throw bridgeError('FORBIDDEN', 'Untrusted Host or browser Origin.');
  const endpoint = endpoints.get(url);
  if (method !== 'POST' || !endpoint) throw bridgeError('NOT_FOUND', 'Endpoint not found.');
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization ?? '');
  if (!match) throw bridgeError('UNAUTHORIZED', 'Pairing bearer required.');
  return { ...endpoint, token: match[1] };
}
async function readBody(request) {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw bridgeError('INVALID_BODY', 'application/json required.');
  const chunks = []; let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBodyBytes) throw bridgeError('INVALID_BODY', 'Body too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
/** Authenticates and pins target scope BEFORE adapter invocation. No arbitrary RPC. */
export function createBridgeDispatcher({ grants, adapter }) {
  if (!grants || typeof adapter?.invoke !== 'function') throw bridgeError('INVALID_ADAPTER', 'An explicitly bound desktop adapter is required.');
  return async (request, body) => {
    const { action, keys, token } = validateEnvelope(request);
    const raw = typeof body === 'string' || Buffer.isBuffer(body) ? body : await readBody(body);
    const size = Buffer.byteLength(raw);
    if (size < 2 || size > maxBodyBytes) throw bridgeError('INVALID_BODY', 'Body size is invalid.');
    let input;
    try { input = JSON.parse(raw); } catch { throw bridgeError('INVALID_BODY', 'JSON object required.'); }
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'hostInstanceId' && key !== 'clientId' && !keys.includes(key))) throw bridgeError('INVALID_BODY', 'Unsupported request fields.');
    const grant = grants.authorize(token, { hostInstanceId: input.hostInstanceId, clientId: input.clientId, action });
    const args = {};
    for (const key of keys) if (input[key] !== undefined) args[key] = input[key];
    validateActionArgs(action, args, { creation: grant.schemaVersion === 2 && grant.kind === 'workspace-create' });
    // Adapter MUST verify each job belongs to this exact grant/session. Grant is
    // trusted only from registry; no client supplied sessionId or mode is accepted.
    return adapter.invoke({ grant, action, args });
  };
}
/** Optional loopback listener. Importing this module starts nothing. */
export async function startBridgeListener({ grants, adapter, port = 0 } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw bridgeError('INVALID_PORT', 'Invalid loopback port.');
  const dispatch = createBridgeDispatcher({ grants, adapter });
  let expectedHost;
  const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      // Reject unauthenticated/browser callers before reading their body.
      const envelope = { remoteAddress: request.socket.remoteAddress, host: request.headers.host, expectedHost,
        origin: request.headers.origin, method: request.method, url: request.url, authorization: request.headers.authorization };
      const value = await dispatch(envelope, request);
      response.writeHead(200); response.end(JSON.stringify(value));
    } catch (e) {
      // Do not leak backend errors, request prompts, credentials or stack traces.
      const code = publicErrors.has(e.code) ? e.code : 'BRIDGE_FAILED';
      response.writeHead(code === 'UNAUTHORIZED' ? 401 : code === 'FORBIDDEN' || code === 'GRANT_SCOPE_MISMATCH' ? 403 : code === 'NOT_FOUND' ? 404 : code === 'INVALID_BODY' ? 400 : 409);
      response.end(JSON.stringify({ ok: false, error: { code, message: 'Desktop bridge request was not completed.' } }));
    }
  });
  server.requestTimeout = 10000; server.headersTimeout = 5000; server.keepAliveTimeout = 1000; server.maxHeadersCount = 24;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  expectedHost = `127.0.0.1:${server.address().port}`;
  return { url: `http://${expectedHost}`, close: () => new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }) };
}
