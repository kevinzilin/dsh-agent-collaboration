import { isAbsolute } from 'node:path';
import { monitorPath } from '../../integrations/collab-core/monitor-project.mjs';

export const LIMITS = Object.freeze({ requestBytes: 4096, initBytes: 32768, responseBytes: 4 * 1024 * 1024, pending: 16, requestMs: 15000, stopMs: 500, killMs: 3000 });
export const READ_ENDPOINTS = Object.freeze(['list', 'events', 'text', 'conversation', 'result']);
// Leave transport/serialization headroom below the independent worker timeout.
export const CONVERSATION_LIMITS = Object.freeze({ pageSize: 200, pages: 50, events: 10000, tools: 500, milliseconds: 7500, resets: 3 });
export const fault = (code = 'INVALID_INPUT') => Object.assign(new Error(`Monitor read unavailable (${code}).`), { code });
export const exact = (value, allowed) => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => allowed.includes(k));
const integer = (value, min, max) => { if (!Number.isSafeInteger(value) || value < min || value > max) throw fault(); return value; };
const jobId = value => { if (typeof value !== 'string' || !/^job-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value)) throw fault(); return value; };
export function validateRead(endpoint, input) {
  if (endpoint === 'list' && exact(input, ['projectsOnly']) && input.projectsOnly === true) return { projectsOnly: true };
  if (endpoint === 'list' && exact(input, ['limit', 'offset', 'cwd', 'hostSessionId'])) {
    const cwd = monitorPath(input.cwd);
    const { hostSessionId } = input;
    if (input.cwd !== undefined && !cwd) throw fault();
    if (hostSessionId !== undefined && (typeof hostSessionId !== 'string' || !hostSessionId.trim())) throw fault();
    return { limit: integer(input.limit ?? 50, 1, 100), offset: integer(input.offset ?? 0, 0, 10000), ...(cwd && { cwd }), ...(hostSessionId && { hostSessionId }) };
  }
  if (['events', 'conversation'].includes(endpoint) && exact(input, ['jobId', 'afterSeq', 'limit'])) return { jobId: jobId(input.jobId), afterSeq: integer(input.afterSeq ?? 0, 0, Number.MAX_SAFE_INTEGER), limit: integer(input.limit ?? 50, 1, 50) };
  if (endpoint === 'text' && exact(input, ['jobId', 'seq', 'offset', 'limit'])) return { jobId: jobId(input.jobId), seq: integer(input.seq, 1, Number.MAX_SAFE_INTEGER), offset: integer(input.offset ?? 0, 0, 16 * 1024 * 1024), limit: integer(input.limit ?? 32768, 1, 32768) };
  if (endpoint === 'result' && exact(input, ['jobId', 'offset', 'limit'])) return { jobId: jobId(input.jobId), offset: integer(input.offset ?? 0, 0, 16 * 1024 * 1024), limit: integer(input.limit ?? 32768, 1, 32768) };
  throw fault();
}
export function validateRoots(value) {
  if (!exact(value, ['root']) || typeof value.root !== 'string' || value.root.length > 8192 || !isAbsolute(value.root) || value.root.includes('\0')) throw fault();
  return { root: value.root };
}
export function frame(value, max) {
  const bytes = Buffer.from(JSON.stringify(value) + '\n');
  if (bytes.length > max) throw fault('WORKER_LIMIT');
  return bytes;
}
/** Bounded NDJSON, including unterminated lines; no line or output accumulation. */
export function decoder(maxBytes, consume) {
  let held = Buffer.alloc(0);
  return chunk => {
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(10, start), stop = end < 0 ? chunk.length : end + 1;
      if (held.length + stop - start > maxBytes) throw fault('WORKER_LIMIT');
      held = Buffer.concat([held, chunk.subarray(start, stop)]);
      if (end < 0) return;
      const line = held; held = Buffer.alloc(0);
      let value; try { value = JSON.parse(line.toString('utf8')); } catch { throw fault('WORKER_PROTOCOL'); }
      consume(value, line.length);
      start = stop;
      if (start === chunk.length) return;
    }
  };
}
export const publicFailure = error => {
  const code = ['INVALID_INPUT', 'INVALID_JOB_ID', 'JOB_NOT_FOUND', 'STORE_CORRUPT', 'STORE_LOCKED', 'STORE_LIMIT', 'WORKER_CLOSED', 'WORKER_TIMEOUT', 'WORKER_LIMIT', 'WORKER_PROTOCOL', 'WORKER_DISCONNECTED'].includes(error?.code) ? error.code : 'READ_FAILED';
  return { ok: false, error: { code: `monitor/${code.toLowerCase().replaceAll('_', '-')}`, message: `Read unavailable (${code}).`, details: {} } };
};
