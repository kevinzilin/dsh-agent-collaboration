import { createInterface } from 'node:readline';
import { optionValues, selectionOption } from '../../integrations/collaboration-mcp-core/session-options.mjs';
import { codexTaskText, confirmCodexMode } from '../../integrations/acpx/codex-mode.mjs';
import { isPrivateUpdate } from '../../integrations/acpx/public-update.mjs';

export class AcpClient {
  constructor(child, { signal, permission = 'reject', timeoutMs = 60000, onUpdate = () => {} } = {}) {
    this.child = child; this.pending = new Map(); this.seq = 0; this.timeoutMs = timeoutMs;
    this.signal = signal; this.failure = null; this.onUpdate = onUpdate;
    this.input = createInterface({ input: child.stdout });
    this.input.on('line', line => {
      try { this.receive(JSON.parse(line), permission); }
      catch { this.fail(new Error('Invalid ACP protocol message')); }
    });
    this.input.on('close', () => this.fail(new Error('ACP connection closed')));
    child.stdin.on('error', () => this.fail(new Error('ACP input stream closed')));
    child.done.then(() => this.fail(new Error('ACP process exited')), () => this.fail(new Error('ACP process failed')));
    this.abort = () => {
      for (const request of this.pending.values()) request.cancel?.();
      this.fail(new Error('ACP operation cancelled'));
    };
    signal?.addEventListener('abort', this.abort, { once: true });
    if (signal?.aborted) this.abort();
  }
  send(message) { if (this.failure) throw this.failure; this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'); }
  receive(message, permission) {
    if (message.id !== undefined && !message.method) {
      const pending = this.pending.get(message.id); if (!pending) return;
      this.pending.delete(message.id); clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(`ACP request rejected (${message.error.code}): ${String(message.error.message).slice(0, 800)}`));
      else pending.resolve(message.result);
    } else if (message.id !== undefined) {
      if (message.method === 'session/request_permission') {
        const option = permission === 'allow' ? message.params?.options?.find(o => ['allow_once', 'allow_always'].includes(o.kind)) : null;
        this.send({ id: message.id, result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } });
      } else this.send({ id: message.id, error: { code: -32601, message: 'Unsupported client capability' } });
    } else if (message.method === 'session/update' && !isPrivateUpdate(message)) this.onUpdate(message.params);
  }
  prompt(backend, sessionId, blocks, timeoutMs) {
    const prompt = backend === 'codex' ? blocks.map(block =>
      block.type === 'text' ? { ...block, text: codexTaskText(block.text) } : block) : blocks;
    return this.rpc('session/prompt', { sessionId, prompt }, timeoutMs);
  }
  rpc(method, params, timeoutMs = this.timeoutMs) {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const cancel = method === 'session/prompt' ? () => {
        try { this.send({ method: 'session/cancel', params: { sessionId: params.sessionId } }); } catch {}
      } : undefined;
      const timer = setTimeout(() => { this.pending.delete(id); cancel?.(); reject(new Error(`ACP timeout: ${method}`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, cancel });
      try { this.send({ id, method, params }); } catch (e) { this.pending.delete(id); clearTimeout(timer); reject(e); }
    });
  }
  fail(error) {
    if (this.failure) return; this.failure = error;
    for (const q of this.pending.values()) { clearTimeout(q.timer); q.reject(error); }
    this.pending.clear();
  }
  close() { this.signal?.removeEventListener('abort', this.abort); this.fail(new Error('ACP client disposed')); this.input.close(); }
}

export function catalog(session) {
  return {
    models: selectionOption(session, 'model') ? null : session.models ?? null,
    configOptions: (session.configOptions ?? []).filter(o => o.category === 'model' || o.category === 'thought_level' || /model|effort|thinking/.test(o.id)),
  };
}
export async function selectSession(client, session, selection) {
  let state = { ...session };
  async function set(category, value) {
    const option = selectionOption(state, category);
    if (option) {
      if (!optionValues(option).some(v => v.value === value)) throw new Error(`Unsupported ${category}: ${value}. Query list_external_agent_models first.`);
      const result = await client.rpc('session/set_config_option', { sessionId: session.sessionId, configId: option.id, value });
      if (!Array.isArray(result.configOptions)) throw new Error(`ACP did not confirm ${category}; no prompt was sent`);
      state.configOptions = result.configOptions;
      if (selectionOption(state, category)?.currentValue !== value) throw new Error(`ACP did not apply ${category}: ${value}; no prompt was sent`);
    } else if (category === 'model' && state.models?.availableModels?.some(m => m.modelId === value)) {
      await client.rpc('session/set_model', { sessionId: session.sessionId, modelId: value });
      state.models = { ...state.models, currentModelId: value };
    } else throw new Error(`Backend does not advertise selectable ${category}; no prompt was sent`);
  }
  if (selection.model !== undefined) await set('model', selection.model);
  if (selection.reasoning_effort !== undefined) await set('thought_level', selection.reasoning_effort);
  const selected = {
    model: selectionOption(state, 'model')?.currentValue ?? state.models?.currentModelId ?? null,
    reasoning_effort: selectionOption(state, 'thought_level')?.currentValue ?? null,
  };
  if (selection.model !== undefined && selected.model !== selection.model) throw new Error('Backend changed the requested model while applying effort; no prompt was sent');
  if (selection.reasoning_effort !== undefined && selected.reasoning_effort !== selection.reasoning_effort) throw new Error('Backend did not retain requested effort; no prompt was sent');
  return selected;
}
// Only generation requests need a sandbox. Catalog sessions use selectSession directly.
export async function prepareTaskSession(client, session, { backend, model, reasoning_effort, permissions, signal }) {
  const selected = await selectSession(client, session, { model, reasoning_effort });
  if (backend === 'codex') {
    const confirmed = await confirmCodexMode({
      permissions: permissions ?? 'approve-reads', signal,
      setMode: value => client.rpc('session/set_config_option', { sessionId: session.sessionId, configId: 'mode', value }),
    });
    if ((model !== undefined && selectionOption(confirmed,'model')?.currentValue !== model) ||
        (reasoning_effort !== undefined && selectionOption(confirmed,'thought_level')?.currentValue !== reasoning_effort))
      throw new Error('Codex did not retain the requested selection after setting the sandbox. No prompt was sent.');
  }
  signal?.throwIfAborted();
  return selected;
}
export async function disposeClient(child, client) {
  client.close();
  try { child.stdin.end(); } catch {}
  // Allow native persistence to flush; then reap the whole DSH-owned process range.
  let exited = false;
  try { exited = (await child.waitForExit(AbortSignal.timeout(3000))) === true; } catch {}
  if (!exited) { child.terminate(); await child.waitForExit(); }
}
export async function openSession(spawn, spec, cwd, signal, onUpdate) {
  signal?.throwIfAborted();
  const child = spawn({ argv: [spec.command, ...spec.args], cwd, env: spec.env ?? {}, stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' }, graceMs: 3000 });
  const client = new AcpClient(child, { signal, permission: spec.permission ?? 'reject', onUpdate });
  try {
    await client.rpc('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'dsh-external-routing', version: '1.0.0' } });
    const session = await client.rpc('session/new', { cwd, mcpServers: [] });
    if (typeof session.sessionId !== 'string' || !session.sessionId) throw new Error('ACP returned no session id');
    return { child, client, session };
  } catch (error) { await disposeClient(child, client); throw error; }
}
