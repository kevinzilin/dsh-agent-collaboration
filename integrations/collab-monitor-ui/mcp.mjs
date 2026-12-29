import { isObject, safeText, own } from './runtime.mjs';
import { mountMonitor } from './surface.mjs';
import { singleProject } from '../collab-core/monitor-project.mjs';
// Dependency-free MCP Apps subset. Protocol references and deliberate limits: README.md.
export const PROTOCOL_VERSION = '2026-01-26';
export const READ_TOOLS = Object.freeze(['collab_app_snapshot', 'collab_app_events']);
export function decodeToolResult(result) {
  if (!isObject(result)) throw new Error('工具返回格式无效');
  if (result.isError) {
    const detail = result.content?.filter(x => x.type === 'text').map(x => x.text).join('\n');
    let failure = result.structuredContent;
    if (!failure && detail) {
      try { failure = JSON.parse(detail); } catch { /* plain text failure */ }
    }
    throw Object.assign(new Error(safeText(detail).slice(0, 1000) || '工具调用失败'), {code:failure?.code});
  }
  if (isObject(result.structuredContent)) return result.structuredContent;
  const blocks = Array.isArray(result.content) ? result.content.filter(x => x.type === 'text') : [];
  for (const block of blocks) {
    try { const parsed = JSON.parse(block.text); if (isObject(parsed)) return parsed; } catch { /* Other text is not JSON. */ }
  }
  throw new Error('工具未返回 structuredContent 或完整 JSON 文本');
}

export function createBridge({ target, source = target, listen, unlisten, timeoutMs = 12000,
  setTimer = setTimeout, clearTimer = clearTimeout, onContext = () => {}, onInput = () => {}, onTeardown = () => {} }) {
  const pending = new Map();
  let counter = 0, ready = false, closed = false, connecting = null;
  const post = message => target.postMessage(message, '*');
  function request(method, params, signal) {
    if (closed) return Promise.reject(new Error('连接已关闭'));
    const id = `collab-ui-${++counter}`;
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const finish = callback => value => {
        pending.delete(id);
        clearTimer(timer);
        signal?.removeEventListener('abort', abort);
        callback(value);
      };
      const entry = { resolve: finish(resolve), reject: finish(reject) };
      const abort = () => entry.reject(signal.reason);
      const timer = setTimer(() => entry.reject(new Error(`${method} 超时；任务状态未知，未重提任务`)), timeoutMs);
      pending.set(id, entry);
      signal?.addEventListener('abort', abort, {once:true});
      try { post({ jsonrpc: '2.0', id, method, params }); }
      catch (error) { entry.reject(error); }
    });
  }
  function close() {
    closed = true; ready = false; unlisten(receive);
    for (const entry of pending.values()) { entry.reject(new Error('连接已关闭')); }
    pending.clear();
  }
  function receive(event) {
    if (closed || event.source !== source) return;
    const msg = event.data;
    if (!isObject(msg) || msg.jsonrpc !== '2.0') return;
    if (typeof msg.method === 'string') {
      if (own(msg, 'id')) {
        if (typeof msg.id !== 'string' && !Number.isSafeInteger(msg.id)) return;
        if (msg.method === 'ping') post({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'ui/resource-teardown') {
          post({ jsonrpc: '2.0', id: msg.id, result: {} }); onTeardown(); close();
        } else post({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
      } else if (msg.method === 'ui/notifications/host-context-changed' && isObject(msg.params)) onContext(msg.params);
      else if (msg.method === 'ui/notifications/tool-input' && isObject(msg.params?.arguments)) onInput(msg.params.arguments);
      return;
    }
    const entry = pending.get(msg.id);
    if (!entry || (own(msg, 'result') === own(msg, 'error'))) return;
    if (own(msg, 'error') && (!isObject(msg.error) || !Number.isInteger(msg.error.code) || typeof msg.error.message !== 'string')) return;
    if (msg.error) entry.reject(new Error(`${msg.error.message} (${msg.error.code})`));
    else entry.resolve(msg.result);
  }
  listen(receive);
  return {
    get ready() { return ready; }, close,
    async connect() {
      if (ready) return;
      if (connecting) return connecting;
      connecting = (async () => {
        const result = await request('ui/initialize', {
          appInfo: { name: 'collab-monitor', version: '1.0.0' }, appCapabilities: {}, protocolVersion: PROTOCOL_VERSION,
        });
        if (!isObject(result) || result.protocolVersion !== PROTOCOL_VERSION || !isObject(result.hostCapabilities) || !isObject(result.hostInfo)) {
          throw new Error('宿主初始化响应不兼容；需要 MCP Apps 2026-01-26');
        }
        if (!isObject(result.hostCapabilities.serverTools)) throw new Error('宿主未声明 serverTools，无法读取协作数据');
        if (isObject(result.hostContext)) onContext(result.hostContext, true);
        post({ jsonrpc: '2.0', method: 'ui/notifications/initialized' }); ready = true;
      })();
      try { return await connecting; } finally { connecting = null; }
    },
    async callTool(name, args = {}, signal) {
      if (!READ_TOOLS.includes(name)) throw new Error('只读界面禁止此工具');
      if (!ready || closed) throw new Error('MCP App 尚未连接');
      return decodeToolResult(await request('tools/call', { name, arguments: args }, signal));
    },
    sizeChanged(width, height) {
      if (ready && !closed && Number.isFinite(width) && Number.isFinite(height)) post({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { width, height } });
    },
  };
}


export function startMonitor(win = window, doc = document) {
  const root = doc.getElementById('monitor');
  if (win.parent === win) {
    root.textContent = '请从支持 MCP Apps 的宿主打开协作监控。';
    return;
  }
  let app, closed = false;
  const size = () => bridge.sizeChanged(Math.ceil(win.innerWidth), Math.min(900, Math.max(480, win.innerHeight)));
  function stop() {
    if (closed) return;
    closed = true;
    app?.dispose(); bridge.close();
    win.removeEventListener('resize', size);
    win.removeEventListener('pagehide', stop);
  }
  const bridge = createBridge({
    target: win.parent, listen: fn => win.addEventListener('message', fn), unlisten: fn => win.removeEventListener('message', fn),
    onContext(context, initial) {
      if (context.locale) app.setLanguage(context.locale);
      if (context.theme) app.setTheme(context.theme);
      if (own(context,'cwd') || own(context,'workspacePaths') || own(context,'antigravity.google/workspace_paths')) {
        app.setProject(singleProject(context.cwd ?? context.workspacePaths ?? context['antigravity.google/workspace_paths']), initial);
      }
    },
    onInput(args) {
      if (args.cwd) app.openProject(args.cwd);
      if (args.jobId) app.select(args.jobId);
    },
    onTeardown: stop,
  });
  app = mountMonitor(root, {
    async list(args, signal) {
      if (!bridge.ready) { await bridge.connect(); size(); }
      signal.throwIfAborted();
      return bridge.callTool('collab_app_snapshot', args, signal);
    },
    async lookup(jobId,signal) {
      const snapshot=await bridge.callTool('collab_app_snapshot',{jobId},signal);
      const job=snapshot.jobs?.find(j=>j.jobId===jobId);
      if(!job)throw new Error('指定任务快照无效');
      return job;
    },
    events: (args, signal) => bridge.callTool('collab_app_events', args, signal),
  });
  win.addEventListener('resize', size);
  win.addEventListener('pagehide', stop);
  return { stop };
}
