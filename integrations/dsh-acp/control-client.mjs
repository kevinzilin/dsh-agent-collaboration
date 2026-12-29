import { fault } from './errors.mjs';

const UNKNOWN = 'DSH_ACP_CONTROL_UNKNOWN';
const allowed = new Set(['DSH_ACP_CONTROL_BUSY', 'DSH_ACP_CONTROL_DENIED', 'DSH_ACP_CONTROL_MISMATCH', 'DSH_ACP_CONTROL_INVALID', UNKNOWN]);
const frameLimit = 64 * 1024;

function validProbeResult(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.status === 'healthy') return Object.keys(value).length === 1;
  return Object.keys(value).length === 2 && (
    (value.status === 'permission-blocked' && value.code === 'WINDOWS_WORKSPACE_GRANT_DENIED') ||
    (value.status === 'runtime-error' && value.code === 'WORKSPACE_PROBE_FAILED') ||
    (value.status === 'unknown' && value.code === 'WORKSPACE_PROBE_UNKNOWN'));
}

/** Private inherited pipe; never shares ACP stdout or opens a network listener. */
export function createControlClient(stream, { timeoutMs = 30000, onFatal = () => {} } = {}) {
  let dead = false, buffer = '', seq = 0, stopReason = null;
  const pending = new Map();
  function stop(reason = 'closed') {
    if (dead) return;
    dead = true; stopReason = reason;
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(fault(UNKNOWN, 'Native permission control is unavailable; inspect original session before retrying.')); }
    pending.clear();
    onFatal();
  }
  stream.setEncoding('utf8');
  const closed = () => stop();
  stream.on('error', closed).on('close', closed).on('end', closed);
  stream.on('data', data => {
    if (dead) return;
    buffer += data;
    let end;
    while ((end = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (Buffer.byteLength(line) > frameLimit) return stop();
      let response;
      try { response = JSON.parse(line); } catch { return stop(); }
      if (response?.jsonrpc !== '2.0' || !Number.isSafeInteger(response.id) || Object.keys(response).some(k => !['jsonrpc', 'id', 'result', 'error'].includes(k))) return stop();
      const p = pending.get(response.id);
      if (!p) return stop();
      if (p.method === 'probe' && Object.hasOwn(response, 'result') &&
          (Object.hasOwn(response, 'error') || !validProbeResult(response.result))) return stop();
      pending.delete(response.id); clearTimeout(p.timer);
      if (response.error) {
        p.reject(fault(allowed.has(response.error.code) ? response.error.code : UNKNOWN, 'Native permission operation was not confirmed.'));
      } else if (Object.hasOwn(response, 'result')) p.resolve(response.result);
      else { p.reject(fault(UNKNOWN, 'Invalid permission response.')); return stop(); }
    }
    if (Buffer.byteLength(buffer) > frameLimit) stop();
  });
  return {
    diagnostics() { return { closed: dead, stopReason, bufferedBytes: Buffer.byteLength(buffer), pending: pending.size }; },
    request(method, params) {
      if (!['bind', 'get', 'configure', 'probe'].includes(method)) return Promise.reject(fault('DSH_ACP_INVALID_INPUT', 'Unsupported permission control operation.'));
      if (method === 'probe' && (!params || typeof params !== 'object' || Array.isArray(params) ||
          Object.keys(params).length !== 2 || !Object.hasOwn(params, 'sessionId') || !Object.hasOwn(params, 'cwd') ||
          typeof params.sessionId !== 'string' || typeof params.cwd !== 'string')) return Promise.reject(fault('DSH_ACP_INVALID_INPUT', 'Invalid workspace probe parameters.'));
      if (dead) return Promise.reject(fault(UNKNOWN, 'Permission control connection is closed.'));
      return new Promise((resolve, reject) => {
        const id = ++seq;
        const timer = setTimeout(stop, timeoutMs, 'timeout');
        pending.set(id, { method, resolve, reject, timer });
        try { stream.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); } catch { stop(); }
      });
    },
    dispose() { stop(); stream.end(); stream.destroy(); },
  };
}
