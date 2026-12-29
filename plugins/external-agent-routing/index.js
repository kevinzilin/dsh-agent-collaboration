import { launchOverrides } from '../../integrations/collab-core/launch-environment.mjs';
import { modelOptions } from '../agent-collaboration/model-options.mjs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isAbsolute, join } from 'node:path';
import { bindRuntimeModule } from '../../integrations/collaboration-mcp-core/runtime-module.mjs';
import { codexReadOnlyInstructions, withAccessGuidance } from '../../integrations/collaboration-mcp-core/access.mjs';

const clientModule = import('./acp-client.js');
const taskClient = await bindRuntimeModule(clientModule, ['openSession', 'prepareTaskSession', 'disposeClient']);
const catalogClient = await bindRuntimeModule(clientModule, ['openSession', 'selectSession', 'catalog', 'disposeClient']);

export const name = 'external-agent-routing';
export const inject = ['tools', 'subagents', 'subprocess', 'workingDirectory'];

export function resolveBackendSpecs(config) {
  const specs = structuredClone(config.backends ?? {});
  for (const backend of ['codex', 'antigravity']) {
    const spec = specs[backend];
    if (!spec || typeof spec.command !== 'string' || !isAbsolute(spec.command) || spec.command.includes('\0') ||
        !Array.isArray(spec.args) || !spec.args.every(arg => typeof arg === 'string' && !arg.includes('\0'))) {
      throw new Error(`Configure an absolute ${backend === 'codex' ? 'DSH_NODE_EXECUTABLE' : 'AGY_EXECUTABLE'} and an argv array for ${backend}; no PATH/global fallback is used`);
    }
    if (spec.env) spec.env = launchOverrides(spec.env);
    if (backend === 'codex' && !spec.args.length) spec.args = [fileURLToPath(new URL('../../integrations/acpx/codex-launch.mjs', import.meta.url))];
  }
  return specs;
}

export async function apply(ctx, config) {
  // Resolve the exact running DSH installation, not an unrelated npm/global runtime.
  const require = createRequire(join(config.runtimeDir, 'package.json'));
  const { defineTool } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-tools')).href);
  const { subprocessRunHandle } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-subagent')).href);
  registerRouting(ctx, config, { defineTool, subprocessRunHandle });
}

export function registerRouting(ctx, config, { defineTool, subprocessRunHandle }) {
  const specs = resolveBackendSpecs(config);
  for (const backend of ['codex', 'antigravity']) {
    const spec = specs[backend];
    if (!spec || typeof spec.command !== 'string' || !Array.isArray(spec.args)) throw new Error(`Missing backend: ${backend}`);
    const providerName = `local-external-routing-${backend}`;
    ctx.subagents.registerProvider({
      name: providerName,
      capabilities: { agentOptions: true, agentPreset: false, outputSchema: false, depthLimit: false },
      inheritsParentContext: false,
      async start(request) {
        const options = request.agentOptions ?? {};
        if (Object.keys(options).some(k => !['model', 'reasoningEffort'].includes(k))) throw new Error('Only native model/reasoningEffort overrides are supported');
        let text = ''; let bytes = 0; let sessionId; let cancelled = false;
        const { openSession, prepareTaskSession, disposeClient } = taskClient();
        const connection = await openSession(s => ctx.subprocess.spawn(s), spec, request.cwd, request.signal, params => {
          if (!sessionId || params?.sessionId !== sessionId) return;
          const update = params.update;
          if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
            bytes += Buffer.byteLength(update.content.text);
            if (bytes <= 2 * 1024 * 1024) text += update.content.text;
          }
        });
        const { child, client, session } = connection;
        let selected;
        try { selected = await prepareTaskSession(client, session, { backend, model: options.model, reasoning_effort: options.reasoningEffort, signal: request.signal }); }
        catch (error) { await disposeClient(child, client); throw error; }
        sessionId = session.sessionId;
        const requestCancel = () => {
          cancelled = true;
          try { client.send({ method: 'session/cancel', params: { sessionId } }); } catch {}
          client.fail(new Error('ACP operation cancelled'));
        };
        const onAbort = requestCancel;
        request.signal.addEventListener('abort', onAbort, { once: true });
        const output = () => [{ type: 'text', text: `[${backend}: model=${selected.model ?? 'native-default'}, reasoning_effort=${selected.reasoning_effort ?? 'not-advertised'}]\n${text}` }];
        const result = (async () => {
          try {
            if (request.signal.aborted) { requestCancel(); return { stopReason: 'aborted', output: [] }; }
            const reply = await client.prompt(backend, sessionId, request.prompt, config.runTimeoutMs ?? 1800000);
            const reasons = { end_turn: 'completed', max_tokens: 'max-tokens', cancelled: 'aborted', refusal: 'refusal' };
            const stopReason = reasons[reply.stopReason] ?? 'error';
            if (bytes > 2 * 1024 * 1024) return { stopReason: 'error', output: output(), diagnostic: 'ACP output exceeded 2 MiB; partial response only.' };
            if (!text.trim() && stopReason === 'completed') return { stopReason: 'error', output: [], diagnostic: 'ACP returned no assistant text' };
            return { stopReason, output: output(), ...(stopReason === 'error' ? { diagnostic: 'ACP reported an unsuccessful stop reason' } : {}) };
          } catch (error) {
            ctx.logger.warn(`External ${backend} run failed: ${error.message}`);
            return { stopReason: cancelled || request.signal.aborted ? 'aborted' : 'error', output: text ? output() : [], diagnostic: 'External ACP run failed; no model fallback or automatic retry was used.' };
          }
        })();
        return subprocessRunHandle({ id: randomUUID(), result, signal: request.signal, onAbort, requestCancel, teardown: () => disposeClient(child, client) });
      },
    });
    ctx.tools.register(defineTool({
      name: `subagent_${backend}`,
      description: `Delegate a standalone task to ${backend}; returns a managed child name immediately and delivers its final response later. No follow-up messages. Explicit model/effort selections are validated against the backend before any prompt; no fallback or automatic retry. Query list_external_agent_models for exact choices.`,
      parameters: {
        prompt: { type: 'string', required: true, description: 'Self-contained task; the child does not inherit this conversation.' + (backend === 'codex' ? ' ' + codexReadOnlyInstructions : '') },
        description: { type: 'string', required: true, description: 'Short task label in the user’s language.' },
        name: { type: 'string', description: 'Optional unique child name, lowercase letters/digits/hyphens, max 32 characters.' },
        cwd: { type: 'string', description: 'Child working directory; omitted inherits the parent directory.' },
        model: { type: 'string', description: 'Exact native model ID from list_external_agent_models. Omit to retain the backend default; never silently substitute another model.' },
        reasoning_effort: { type: 'string', description: 'Exact effort value advertised for the selected model. Omit to keep the backend’s effective default. Unsupported values fail before prompting.' },
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { kind: { type: 'string', required: true }, name: { type: 'string', required: true } } },
        render: (_args, value) => [{ type: 'text', text: `started subagent ${value.name}` }],
        presentationMeta: (_args, value) => value,
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        if (!exec.agent) throw new Error('Requires a calling agent');
        for (const key of ['prompt','description']) if (args[key] !== undefined && !args[key].trim()) throw new Error(`${key} cannot be blank`);
        const options = modelOptions(args);
        const text = backend === 'codex' ? withAccessGuidance({ backend, permissions: 'approve-reads', prompt: args.prompt }).prompt : args.prompt;
        const started = await ctx.subagents.startActivation({ provider: providerName, parent: exec.agent, prompt: [{ type: 'text', text }], label: args.description, ...(args.cwd === undefined ? {} : { cwd: args.cwd }), ...(args.name === undefined ? {} : { name: args.name }), ...(Object.keys(options).length ? { agentOptions: options } : {}), signal: exec.signal, delivery: 'parent' });
        return { kind: 'activation', name: started.name };
      },
    }));
  }
  ctx.tools.register(defineTool({
    name: 'list_external_agent_models',
    description: 'Query native Codex or Antigravity model/effort choices without sending a generation prompt. Creates a temporary backend session and closes it. Catalog presence is not proof of available quota.',
    parameters: {
      backend: { type: 'string', required: true, enum: ['codex','antigravity'], description: 'External backend to query.' },
      model: { type: 'string', description: 'Optional exact model ID: select it only in the temporary session to inspect its reasoning choices, without generating.' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (!exec.agent) throw new Error('Requires a calling agent');
      const { model } = modelOptions(args);
      const { openSession, selectSession, catalog, disposeClient } = catalogClient();
      const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal);
      const { child, client, session } = await openSession(s => ctx.subprocess.spawn(s), specs[args.backend], cwd, exec.signal);
      try {
        let latest = session;
        const originalRpc = client.rpc.bind(client);
        client.rpc = async (...params) => { const value = await originalRpc(...params); if (value.configOptions) latest = { ...latest, configOptions: value.configOptions }; return value; };
        const selected = await selectSession(client, session, { model });
        return { backend: args.backend, generationSent: false, selected, ...catalog(latest) };
      } finally { await disposeClient(child, client); }
    },
  }));
}
