import { fault } from './errors.mjs';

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
  function stop(code = 'DSH_ACP_CONTROL_UNKNOWN', reason = 'closed') {
    if (dead) return;
    dead = true; stopReason = reason;
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(fault(code, 'Native permission control is unavailable; inspect original session before retrying.')); }
    pending.clear();
    onFatal();
  }
  stream.setEncoding('utf8');
  stream.on('error', () => stop());
  stream.on('close', () => stop());
  stream.on('end', () => stop());
  stream.on('data', data => {
    buffer += data;
    if (Buffer.byteLength(buffer) > 64 * 1024) return stop();
    while (buffer.includes('\n')) {
      const pos = buffer.indexOf('\n'), line = buffer.slice(0, pos); buffer = buffer.slice(pos + 1);
      let response;
      try { response = JSON.parse(line); } catch { return stop(); }
      if (response?.jsonrpc !== '2.0' || !Number.isSafeInteger(response.id) || Object.keys(response).some(k => !['jsonrpc', 'id', 'result', 'error'].includes(k))) return stop();
      const p = pending.get(response.id);
      if (!p) return stop();
      if (p.method === 'probe' && Object.hasOwn(response, 'result') &&
          (Object.hasOwn(response, 'error') || !validProbeResult(response.result))) return stop();
      pending.delete(response.id); clearTimeout(p.timer);
      if (response.error) {
        const allowed = new Set(['DSH_ACP_CONTROL_BUSY', 'DSH_ACP_CONTROL_DENIED', 'DSH_ACP_CONTROL_MISMATCH', 'DSH_ACP_CONTROL_INVALID', 'DSH_ACP_CONTROL_UNKNOWN']);
        p.reject(fault(allowed.has(response.error.code) ? response.error.code : 'DSH_ACP_CONTROL_UNKNOWN', 'Native permission operation was not confirmed.'));
      } else if (Object.hasOwn(response, 'result')) p.resolve(response.result);
      else { p.reject(fault('DSH_ACP_CONTROL_UNKNOWN', 'Invalid permission response.')); stop(); }
    }
  });
  return {
    diagnostics() { return { closed: dead, stopReason, bufferedBytes: Buffer.byteLength(buffer), pending: pending.size }; },
    request(method, params) {
      if (!['bind', 'get', 'configure', 'probe'].includes(method)) return Promise.reject(fault('DSH_ACP_INVALID_INPUT', 'Unsupported permission control operation.'));
      if (method === 'probe' && (!params || typeof params !== 'object' || Array.isArray(params) ||
          Object.keys(params).length !== 2 || !Object.hasOwn(params, 'sessionId') || !Object.hasOwn(params, 'cwd') ||
          typeof params.sessionId !== 'string' || typeof params.cwd !== 'string')) return Promise.reject(fault('DSH_ACP_INVALID_INPUT', 'Invalid workspace probe parameters.'));
      if (dead) return Promise.reject(fault('DSH_ACP_CONTROL_UNKNOWN', 'Permission control connection is closed.'));
      return new Promise((resolve, reject) => {
        const id = ++seq;
        const timer = setTimeout(() => stop('DSH_ACP_CONTROL_UNKNOWN', 'timeout'), timeoutMs);
        pending.set(id, { method, resolve, reject, timer });
        try { stream.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); } catch { stop(); }
      });
    },
    dispose() { stop(); stream.end(); stream.destroy(); },
  };
}
