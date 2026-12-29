import { spawn } from 'node:child_process';
import { optionValues, selectionOption } from './session-options.mjs';
import { bindRuntimeModule } from './runtime-module.mjs';

const catalogClient = await bindRuntimeModule(import('../../plugins/external-agent-routing/acp-client.js'), ['AcpClient', 'selectSession']);

const fail = code => Object.assign(new Error(code), { code });
export function choices(state) {
  const list = key => optionValues(selectionOption(state, key)).map(({ value, name }) => ({ value, name }));
  return {
    model: selectionOption(state, 'model')?.currentValue ?? state.model ?? null,
    reasoning_effort: selectionOption(state, 'thought_level')?.currentValue ?? null,
    models: list('model'), efforts: list('thought_level'),
  };
}

// The launcher is operator-selected, never supplied by the requesting model.
export async function withTemporarySession({ AcpClient, cwd, signal, timeoutMs = 20000, onUpdate }, [command, ...args], operation) {
  signal.throwIfAborted();
  const child = spawn(command, args, { cwd, stdio: ['pipe','pipe','ignore'], windowsHide: true });
  child.done = new Promise(resolve => { child.once('error', resolve); child.once('close', resolve); });
  const client = new AcpClient(child, { signal, timeoutMs, onUpdate });
  try {
    await client.rpc('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const state = await client.rpc('session/new', { cwd, mcpServers: [] });
    if (!state?.sessionId) throw fail('CONFIGURATION_MISMATCH');
    return await operation(client, state);
  } finally {
    client.close(); child.stdin.end();
    const timer = setTimeout(() => child.kill(), 3000);
    try { await child.done; } finally { clearTimeout(timer); }
  }
}

// Selecting a model here changes a temporary session only, with no prompts.
export async function modelCatalog({ backend, cwd, model, signal }, argv) {
  const { AcpClient, selectSession } = catalogClient();
  return withTemporarySession({ AcpClient, cwd, signal }, argv, async (client, state) => {
    if (model !== undefined) {
      if (!choices(state).models.some(o => o.value === model)) throw fail('MODEL_UNSUPPORTED');
      await selectSession({ rpc: async (...params) => {
        const response = await client.rpc(...params);
        state.configOptions = response.configOptions;
        return response;
      } }, state, { model });
    }
    const result = choices(state);
    if (!result.models.length) throw fail('CONFIGURATION_MISMATCH');
    return { backend, generationSent: false, ...result };
  });
}
