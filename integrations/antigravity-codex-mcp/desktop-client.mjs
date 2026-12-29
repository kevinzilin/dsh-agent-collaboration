import { readFile, lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const fault = (code, message) => Object.assign(new Error(message), { code });
import { ACTION_FIELDS, validateActionArgs, PUBLIC_ERRORS, CREATION_ACTIONS, isDesktopClient } from '../../plugins/desktop-collaboration-bridge/protocol.mjs';
const fields = Object.fromEntries(Object.entries(ACTION_FIELDS).map(([action, keys]) => [action, ['pairingId', ...keys]]));
export const pairingRoot = () => join(homedir(), '.acpx', 'dsh-pairings');
/** The MCP entrypoint fixes the caller. No client identity or credentials in tool args. */
export function createDesktopClient({ root = pairingRoot(), fetchImpl = fetch, clientId = 'antigravity' } = {}) {
  if (!isDesktopClient(clientId)) throw fault('INVALID_INPUT', 'Unsupported desktop client.');
  if (!isAbsolute(root)) throw fault('INVALID_PAIRING_ROOT', 'Pairing root must be absolute.');
  return async (action, input) => {
    if (!fields[action] || !input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !fields[action].includes(k))) throw fault('INVALID_INPUT', 'Unsupported desktop request.');
    if (!idPattern.test(input.pairingId ?? '')) throw fault('INVALID_INPUT', 'Owner-issued pairingId required.');
    // Read only a fixed-size non-symlink regular file beneath the fixed root.
    let pair;
    try {
      const path = join(root, `${input.pairingId}.json`);
      const rootInfo = await lstat(root), info = await lstat(path);
      if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory() || info.isSymbolicLink() || !info.isFile() || info.size > 8192) throw new Error();
      pair = JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
      const unavailable = fault('PAIRING_UNAVAILABLE', 'Pairing is missing or unreadable. Authorize it in DSH; do not paste credentials into chat.');
      if (error.code && error.code !== 'ENOENT') unavailable.temporary = true;
      throw unavailable;
    }
    if (pair?.grantId !== input.pairingId || typeof pair.hostInstanceId !== 'string' || pair.clientId !== clientId || !/^[A-Za-z0-9_-]{43}$/.test(pair.token ?? '') || !Number.isSafeInteger(pair.expiresAt) || pair.expiresAt <= Date.now()) throw fault('PAIRING_UNAVAILABLE', 'Pairing is invalid or expired. Reauthorize in DSH.');
    let url;
    try {
      url = new URL(pair.url);
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error();
    } catch { throw fault('PAIRING_UNAVAILABLE', 'Pairing has an invalid local endpoint.'); }
    const body = { hostInstanceId: pair.hostInstanceId, clientId };
    for (const key of fields[action].slice(1)) if (input[key] !== undefined) body[key] = input[key];
    const creation = pair.schemaVersion === 2 && pair.kind === 'workspace-create';
    if (pair.schemaVersion !== undefined && pair.schemaVersion !== 1 && !creation) throw fault('PROTOCOL_MISMATCH', 'Unknown pairing version.');
    if (CREATION_ACTIONS.includes(action) && !creation) throw fault('PROTOCOL_MISMATCH', 'This pairing does not allow session creation or model changes.');
    const args = Object.fromEntries(fields[action].slice(1).filter(k => input[k] !== undefined).map(k => [k, input[k]]));
    try { validateActionArgs(action, args, { creation }); } catch { throw fault('INVALID_INPUT', 'Invalid desktop request fields.'); }
    try {
      const response = await fetchImpl(new URL(`/collaboration/${action}`, url), { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pair.token}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(action === 'send' ? 15000 : 3000) });
      let text;
      if (response.body?.getReader) {
        const reader = response.body.getReader(), chunks = []; let size = 0;
        try {
          while (true) {
            const { done, value } = await reader.read(); if (done) break;
            size += value.byteLength;
            if (size > 2 * 1024 * 1024) { await reader.cancel(); throw fault('BRIDGE_RESPONSE_LIMIT', 'Desktop response too large.'); }
            chunks.push(Buffer.from(value));
          }
          text = Buffer.concat(chunks).toString('utf8');
        } finally { reader.releaseLock(); }
      } else text = await response.text(); // injected test transports only
      if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw fault('BRIDGE_RESPONSE_LIMIT', 'Desktop response too large.');
      const value = JSON.parse(text);
      if (!response.ok) {
        const known = new Set(PUBLIC_ERRORS);
        const code = known.has(value?.error?.code) ? value.error.code : 'BRIDGE_FAILED';
        const message = code === 'MODEL_NOT_ALLOWED'
          ? 'This provider/model/reasoning-effort combination is outside the authorization snapshot. Default configuration is only the starting point, not the full allowed range. New model-range grants allow catalog-supported efforts captured at authorization; legacy exact-combination grants stay unchanged. Ask the owner to review the allowed range; do not probe other efforts or create replacement sessions.'
          : code === 'SESSION_BUSY'
            ? 'The session or authorization is busy or has an unresolved job. Inspect the original status; do not infer the process is still running and do not create a replacement to bypass it.'
            : 'Desktop request was not completed.';
        throw fault(code, message);
      }
      if (value?.clientId !== undefined && value.clientId !== clientId) throw fault('GRANT_SCOPE_MISMATCH', 'Desktop response does not match the authorized client.');
      return value;
    } catch (e) {
      // Never propagate request options, credential, raw network errors or URLs.
      if ([...PUBLIC_ERRORS, 'BRIDGE_FAILED', 'BRIDGE_RESPONSE_LIMIT'].includes(e.code)) throw e;
      throw fault('BRIDGE_CONNECTION_LOST', 'Desktop outcome is unknown. Inspect the same request/job before retrying; no automatic retry was made.');
    }
  };
}
