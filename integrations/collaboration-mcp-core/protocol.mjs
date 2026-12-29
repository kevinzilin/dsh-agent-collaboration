import { monitorNames, monitorErrorResult, monitorWorkspace } from './monitor.mjs';

// Minimal stdio MCP transport. Keep stdio strictly NDJSON, handle concurrent
// requests, and never turn cancellation of an observer into job cancellation.
const protocols = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_FRAME = 2 * 1024 * 1024;
export function serveTools({ input, output, serverInfo, tools, instructions, invoke, dispose, publicError, resources, readResource }) {
  const inFlight = new Map();
  const workspace = monitorWorkspace(({id,method,params}) => send(id,{method,params}));
  const names = new Set(tools.map(t => t.name));
  let buffer = '', dropping = false, closed = false, closing;
  function send(id, envelope) {
    if (!closed && !output.destroyed) output.write(JSON.stringify({ jsonrpc: '2.0', id, ...envelope }) + '\n');
  }
  const fail = (id, code, message) => send(id, { error: { code, message } });
  function frame(line) {
    if (!line.trim()) return;
    let request;
    try { request = JSON.parse(line); } catch { return fail(null, -32700, 'Parse error'); }
    if (workspace.receive(request)) return;
    const { method, params, id, jsonrpc } = request ?? {};
    if (jsonrpc !== '2.0' || typeof method !== 'string' || (id !== undefined && typeof id !== 'string' && !Number.isSafeInteger(id))) return fail(null, -32600, 'Invalid request');
    if (id === undefined) {
      if (method === 'notifications/cancelled') inFlight.get(params?.requestId)?.abort();
      return;
    }
    if (inFlight.has(id)) return fail(id, -32600, 'Duplicate active request');
    if (method === 'initialize') return send(id, { result: {
      protocolVersion: protocols.includes(params?.protocolVersion) ? params.protocolVersion : protocols[0],
      serverInfo, instructions, capabilities: { tools: {}, ...(resources && { resources: {} }) },
    } });
    if (method === 'ping') return send(id, { result: {} });
    if (method === 'tools/list') return send(id, { result: { tools } });
    if (resources && method === 'resources/list') return send(id, { result: { resources } });
    if (resources && method === 'resources/templates/list') return send(id, { result: { resourceTemplates: [] } });
    const reading = resources && method === 'resources/read';
    if (!reading && method !== 'tools/call') return fail(id, -32601, 'Method not found');
    if (!reading && !names.has(params?.name)) return fail(id, -32602, 'Unsupported tool');
    if (inFlight.size >= 64) return fail(id, -32000, 'Too many concurrent requests');
    const controller = new AbortController();
    inFlight.set(id, controller);
    void (async () => {
      try {
        if (reading) {
          const result = await readResource(params?.uri);
          if (!controller.signal.aborted) send(id, { result });
          return;
        }
        const value = workspace.snapshot(params, await invoke(params.name, params.arguments ?? {}, controller.signal, params._meta));
        if (!controller.signal.aborted) send(id, { result: { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError: false } });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (reading) {
          if (error?.code === -32602) return fail(id, -32602, 'Unknown resource');
          return fail(id, -32603, 'Resource unavailable');
        }
        if (monitorNames.has(params.name)) return send(id, { result: monitorErrorResult(error) });
        send(id, { result: { content: [{ type: 'text', text: JSON.stringify(publicError(error)) }], isError: true } });
      } finally { inFlight.delete(id); }
    })();
  }
  function onData(chunk) {
    const parts = chunk.split('\n');
    for (const [i, part] of parts.entries()) {
      if (!dropping && Buffer.byteLength(buffer) + Buffer.byteLength(part) > MAX_FRAME) {
        dropping = true; buffer = ''; fail(null, -32600, 'Request too large');
      }
      if (!dropping) buffer += part;
      if (i < parts.length - 1) {
        if (!dropping) frame(buffer);
        buffer = ''; dropping = false;
      }
    }
  }
  function close() {
    if (closed) return closing;
    closed = true; input.off('data', onData);
    for (const c of inFlight.values()) c.abort();
    closing = Promise.resolve().then(dispose);
    return closing;
  }
  const disconnect = () => { void close().catch(() => { process.exitCode = 1; }); };
  input.setEncoding('utf8'); input.on('data', onData);
  input.once('end', disconnect); input.once('close', disconnect); input.once('error', disconnect); output.once('error', disconnect);
  return { close };
}
