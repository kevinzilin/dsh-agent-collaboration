import { fault } from './errors.mjs';
import { launchDsh } from './launcher.mjs';
import { createControlClient } from './control-client.mjs';
import { isPrivateUpdate } from '../acpx/public-update.mjs';

const frameLimit = 2 * 1024 * 1024;
const permissionKinds = new Set(['allow_once', 'allow_always', 'reject_once', 'reject_always']);
function validPermissionOptions(options) {
  if (!Array.isArray(options)) return false;
  // Selection returns only an ID. Even a reject_once is unsafe if another
  // option (especially an allow) advertises the same ID.
  const ids = new Set();
  for (const option of options) {
    const id = option?.optionId;
    if (typeof id !== 'string' || !id.trim() || ids.has(id) || !permissionKinds.has(option.kind)) return false;
    ids.add(id);
  }
  return true;
}

/** Bounded ACP v1 NDJSON client. Deliberately no session/load or fallback. */
export function createAcpClient(launch, { timeoutMs = 30000, launchFactory = launchDsh } = {}) {
  const transport = launchFactory(launch);
  const { child } = transport;
  const pending = new Map();
  const listeners = new Map(), configuration = new Map();
  // A subscription may span preflight and cleanup. Only match a prompt still
  // on the wire, even when late frames share the same NDJSON read as its reply.
  function activeTurn(sessionId) {
    const listener = listeners.get(sessionId);
    if (listener && pending.has(listener.promptId)) return listener;
  }
  let sequence = 0, buffer = '', dead = false, canList = false;
  function fail(code) {
    if (dead) return;
    dead = true;
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(fault(code, 'ACP connection unavailable; no request was retried.')); }
    pending.clear();
    child.kill();
  }
  const control = launch.control ? createControlClient(child.stdio[3], { timeoutMs, onFatal: () => fail('DSH_ACP_CONTROL_UNKNOWN') }) : null;
  child.on('error', () => fail('DSH_ACP_LAUNCH_FAILED'));
  child.on('exit', () => fail('DSH_ACP_DISCONNECTED'));
  function write(frame) { if (dead) throw fault('DSH_ACP_DISCONNECTED', 'ACP connection is closed.'); child.stdin.write(`${JSON.stringify(frame)}\n`); }
  child.stdin.on('error', () => fail('DSH_ACP_DISCONNECTED'));
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    if (dead) return;
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (Buffer.byteLength(line) > frameLimit) return fail('DSH_ACP_FRAME_LIMIT');
      let frame;
      try { frame = JSON.parse(line); } catch { return fail('DSH_ACP_PROTOCOL_ERROR'); }
      if (frame?.jsonrpc !== '2.0') return fail('DSH_ACP_PROTOCOL_ERROR');
      if (frame.method === 'session/update' && frame.id === undefined) {
        // Handler receives protocol data only in memory. Service projects before sinks.
        if (frame.params?.update?.sessionUpdate === 'config_option_update') configuration.set(frame.params.sessionId, frame.params.update.configOptions);
        const listener = activeTurn(frame.params?.sessionId);
        if (!listener) continue;
        const update = frame.params.update;
        try {
          if (!isPrivateUpdate(frame)) listener.update(update);
          // Keep only an opaque marker so a later status without metadata
          // cannot expose a hidden tool or contribute failure evidence.
          else if (['tool_call', 'tool_call_update'].includes(update?.sessionUpdate))
            listener.update({ sessionUpdate: 'tool_call', toolCallId: update.toolCallId, kind: 'think' });
        } catch { fail('DSH_ACP_SINK_FAILED'); }
      } else if (frame.method && frame.id !== undefined) {
        if (frame.method === 'session/request_permission') {
          if (!validPermissionOptions(frame.params?.options)) return fail('DSH_ACP_PROTOCOL_ERROR');
          const reject = frame.params.options.find(option => option.kind === 'reject_once');
          write({ jsonrpc: '2.0', id: frame.id, result: { outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } } });
          // Never forward request parameters or treat a session/update as a
          // permission receipt. Only report the response we actually wrote.
          try { activeTurn(frame.params.sessionId)?.permission?.(reject ? 'PERMISSION_DENIED' : 'PERMISSION_CANCELLED'); }
          catch { fail('DSH_ACP_SINK_FAILED'); }
        } else write({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: 'Client operation not supported' } });
      } else if (Object.hasOwn(frame, 'id')) {
        const entry = pending.get(frame.id);
        if (!entry) continue;
        clearTimeout(entry.timer); pending.delete(frame.id);
        if (frame.error) entry.reject(Object.assign(fault('DSH_ACP_RPC_ERROR', 'ACP server rejected the operation; no automatic retry.'), { rpcCode: frame.error.code }));
        else if (Object.hasOwn(frame, 'result')) { if (Array.isArray(frame.result?.configOptions)) configuration.set(entry.sessionId ?? frame.result.sessionId, frame.result.configOptions); entry.resolve(frame.result); }
        else entry.reject(fault('DSH_ACP_PROTOCOL_ERROR', 'Invalid ACP response.'));
      } else if (frame.method !== '$/progress') return fail('DSH_ACP_PROTOCOL_ERROR');
    }
    if (Buffer.byteLength(buffer) > frameLimit) fail('DSH_ACP_FRAME_LIMIT');
  });
  function request(method, params = {}, { deadlineMs = timeoutMs } = {}) {
    if (method === 'session/load') throw fault('DSH_ACP_UNSUPPORTED', 'DSH supports session/resume, not session/load.');
    if (dead) return Promise.reject(fault('DSH_ACP_DISCONNECTED', 'ACP connection is closed.'));
    if (method === 'session/list' && !canList) return Promise.reject(fault('DSH_ACP_CAPABILITY_MISSING', 'ACP session/list capability is required.'));
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = deadlineMs === 0 ? undefined : setTimeout(() => { pending.delete(id); reject(fault('TIMEOUT', 'ACP request timed out; outcome is unconfirmed.')); fail('DSH_ACP_DISCONNECTED'); }, deadlineMs);
      pending.set(id, { resolve, reject, timer, sessionId: params.sessionId });
      if (method === 'session/prompt' && listeners.has(params.sessionId)) listeners.get(params.sessionId).promptId = id;
      try { write({ jsonrpc: '2.0', id, method, params }); } catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
    });
  }
  return {
    get closed() { return dead; },
    request,
    control(method, params) { return control ? control.request(method, params) : Promise.reject(fault('DSH_ACP_CONTROL_UNAVAILABLE', 'Native permission extension is not installed for this launch.')); },
    async initialize() {
      const response = await request('initialize', { protocolVersion: 1, clientInfo: { name: 'dsh-collaboration-adapter', version: '1.0.0' }, clientCapabilities: {} });
      const caps = response?.agentCapabilities?.sessionCapabilities;
      if (response?.protocolVersion !== 1 || !caps || !Object.hasOwn(caps, 'resume') || !Object.hasOwn(caps, 'close')) throw fault('DSH_ACP_CAPABILITY_MISSING', 'ACP v1 resume/close capabilities are required.');
      canList = Object.hasOwn(caps, 'list');
      return { protocolVersion: 1 };
    },
    subscribe(sessionId, update, permission) { listeners.set(sessionId, { update, permission }); return () => listeners.delete(sessionId); },
    cancel(sessionId) { write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }); },
    configuration(sessionId) { return configuration.get(sessionId); },
    diagnostics: transport.diagnostics,
    async dispose() {
      try { await transport.dispose(); }
      finally { control?.dispose(); fail('DSH_ACP_DISCONNECTED'); }
    },
  };
}
