const failure = code => Object.assign(new Error(code), { code });
const cancelled = () => ({ outcome: { outcome: 'cancelled' } });

export function createAcpClient(child, {
  onFrame = () => {}, onPermission = cancelled,
  controlTimeoutMs = 30000, maxFrameBytes = 4 * 1024 * 1024,
} = {}) {
  const { stdin, stdout } = child;
  const pending = new Map();
  let seq = 0, initialization, active, closed;
  let parts = [], bytes = 0;

  function finish(id, error, result) {
    const request = pending.get(id);
    if (!request) return;
    if (request.writing && !error) { request.reply ??= () => finish(id, null, result); return; }
    pending.delete(id);
    clearTimeout(request.timer);
    if (active === request) {
      request.signal?.removeEventListener('abort', request.abort);
      active = undefined;
    }
    if (error) request.reject(error);
    else request.resolve(result);
  }
  function close(code) {
    if (closed) return;
    closed = failure(code);
    for (const [source, event, handler] of listeners) source.off(event, handler);
    for (const id of pending.keys()) finish(id, closed);
    parts = [];
  }
  function send(fields, onWritten) {
    if (closed) return;
    const message = { jsonrpc: '2.0', ...fields };
    try {
      onFrame(message, 'outbound');
      if (closed || (fields.method === 'session/prompt' && active?.cancelled)) {
        return finish(fields.id, failure('ABORTED'));
      }
      if (stdin.destroyed || stdin.writableEnded) return close('ACP_DISCONNECTED');
      const line = JSON.stringify(message) + '\n';
      if (fields.method !== 'session/prompt') return stdin.write(line);
      const request = active;
      stdin.write(line, err => {
        // A failed Writable callback precedes its error event; close removes our listeners.
        if (err) { stdin.once('error', () => {}); return close('ACP_WRITE_FAILED'); }
        if (active !== request) return;
        request.writing = false;
        try { onWritten?.(); request.reply?.(); } catch { close('ACP_WRITE_FAILED'); }
      });
    } catch { close('ACP_WRITE_FAILED'); }
  }
  function cancel(sessionId) {
    if (!active || active.sessionId !== sessionId || active.cancelled) return;
    active.cancelled = true;
    send({ method: 'session/cancel', params: { sessionId } });
  }
  function rpc(method, params, turn) {
    return new Promise((resolve, reject) => {
      if (closed) throw closed;
      const id = ++seq;
      const request = { resolve, reject };
      if (turn) {
        if (active) throw failure('SESSION_BUSY');
        turn.signal?.throwIfAborted();
        const abort = () => cancel(params.sessionId);
        active = Object.assign(request, { sessionId: params.sessionId, signal: turn.signal, abort, writing: true });
        turn.signal?.addEventListener('abort', abort, { once: true });
        if (turn.timeoutMs > 0) request.timer = setTimeout(abort, turn.timeoutMs);
      } else request.timer = setTimeout(() => finish(id, failure('ACP_CONTROL_TIMEOUT')), controlTimeoutMs);
      pending.set(id, request);
      send({ id, method, params }, turn?.onWritten);
    });
  }
  async function permission(id, params) {
    let result;
    try { result = await onPermission(params); } catch { /* deny below */ }
    send({ id, result: result?.outcome ? { outcome: result.outcome } : cancelled() });
  }
  function receive(message) {
    if (message?.jsonrpc !== '2.0') return close('ACP_INVALID_FRAME');
    onFrame(message, 'inbound');
    const { id, method, params, result } = message;
    if (id === undefined) return;
    if (method === 'session/request_permission') return void permission(id, params);
    if (method) return send({ id, error: { code: -32601, message: 'Method not found' } });
    finish(id, message.error || result === undefined ? failure('ACP_RPC_FAILED') : null, result);
  }
  // Bound each line independently, including a partial UTF-8 sequence at the tail.
  const decoder = new TextDecoder('utf-8', { fatal: true });
  function data(chunk) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    for (let start = 0; !closed && start < buffer.length;) {
      const end = buffer.indexOf(10, start);
      const part = buffer.subarray(start, end < 0 ? buffer.length : end);
      bytes += part.length;
      if (bytes > maxFrameBytes) return close('ACP_FRAME_TOO_LARGE');
      parts.push(part);
      if (end < 0) return;
      const line = Buffer.concat(parts, bytes);
      parts = []; bytes = 0;
      try { receive(JSON.parse(decoder.decode(line))); }
      catch { return close('ACP_INVALID_FRAME'); }
      start = end + 1;
    }
  }
  const disconnect = () => close('ACP_DISCONNECTED');
  const listeners = [[stdout, 'end', disconnect], [child, 'exit', disconnect],
    ...[child, stdin, stdout].flatMap(source => [[source, 'error', disconnect], [source, 'close', disconnect]]),
    [stdout, 'data', data]].filter(([source]) => source.on);
  for (const [source, event, handler] of listeners) source.on(event, handler);

  return {
    initialize() {
      if (closed) return Promise.reject(closed);
      return initialization ??= rpc('initialize', { protocolVersion: 1, clientCapabilities: {},
        clientInfo: { name: 'dsh-agent-collaboration', version: '1.0.0' } });
    },
    async newSession({ cwd, mcpServers = [] }) {
      const result = await rpc('session/new', { cwd, mcpServers });
      if (typeof result?.sessionId !== 'string' || !result.sessionId.trim()) throw failure('SESSION_MISMATCH');
      return result;
    },
    async loadSession({ cwd, sessionId, mcpServers = [] }) {
      const failed = () => { throw failure('SESSION_RESUME_FAILED'); };
      if (initialization && (await initialization.catch(failed))?.agentCapabilities?.loadSession !== true) failed();
      const result = await rpc('session/load', { cwd, sessionId, mcpServers }).catch(failed);
      if (!result || typeof result !== 'object' || Array.isArray(result)) failed();
      if (result.sessionId !== undefined && result.sessionId !== sessionId) throw failure('SESSION_MISMATCH');
      return { ...result, sessionId };
    },
    setOption: (sessionId, configId, value) => rpc('session/set_config_option', { sessionId, configId, value }),
    setModel: (sessionId, modelId) => rpc('session/set_model', { sessionId, modelId }),
    prompt: turn => rpc('session/prompt', { sessionId: turn.sessionId,
      prompt: turn.blocks ?? [{ type: 'text', text: turn.text }] }, turn),
    cancel,
    hasActivePrompt: () => !!active,
    dispose: () => close('ACP_DISPOSED'),
  };
}
