#!/usr/bin/env node
/**
 * Antigravity desktop MCP bridge for Codex.
 *
 * Persistent is the default: codex_send resumes a named session ("default"
 * when omitted) in the exact cwd. codex_exec is the explicit one-shot escape.
 * The session namespace is prefixed with agy- so it does not accidentally
 * share DSH's named sessions.
 */
import { publicOperationError } from '../collab-core/projection.mjs';
import { RUNTIME_ERROR_CODES } from '../collab-core/error-codes.mjs';
import { createInterface } from 'node:readline';
import { createCollaborationService, createCollaborationReader } from '../collab-core/index.mjs';
import * as monitorModule from '../collab-monitor-ui/resources.mjs';
import { resolve, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { createDesktopRouteRegistry, createDesktopExternalReader, createCompositeReader } from '../collab-monitor-reader/index.mjs';
import { monitorNames, monitorErrorResult, monitorWorkspace } from '../collaboration-mcp-core/monitor.mjs';
import { conversationProject } from './conversation-project.mjs';
import { pathToFileURL } from 'node:url';
import { collaborationTools, createCollaborationTools, createRunnerExecutor, collaborationRoot } from './collaboration.mjs';
import { createDesktopClient } from './desktop-client.mjs';
import { desktopTools, desktopAction } from './desktop-tools.mjs';
import { nativeDshTools, createNativeDshTools, loadNativeDshService } from './native-dsh.mjs';
import { submitCodex, configureCodex, codexConfigureTool, codexSelection } from './codex-async.mjs';
import { senderFields, senderInstructions } from '../collaboration-mcp-core/sender.mjs';
import { run, withSessionLock, codexCatalogArgv } from '../../plugins/persistent-agents/runner.mjs';
import { withActivationAdmission } from '../../plugins/persistent-agents/activation-control.mjs';
import { bindRuntimeModule } from '../collaboration-mcp-core/runtime-module.mjs';
import { standaloneInstructions, standaloneTools } from '../collaboration-mcp-core/standalone.mjs';
import { standaloneAccess } from '../collaboration-mcp-core/project-grants.mjs';
import { modelCatalog, withTemporarySession } from '../collaboration-mcp-core/model-catalog.mjs';
import { accessField, accessTools, queryAccess, validateExternalApproval, codexReadOnlyInstructions, withAccessGuidance } from '../collaboration-mcp-core/access.mjs';

const taskClient = await bindRuntimeModule(import('../../plugins/external-agent-routing/acp-client.js'), ['AcpClient', 'prepareTaskSession']);
const SERVER_VERSION = '1.1.0';
const PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_SESSION = 'default';

function error(message, code = 'INVALID_INPUT', details) {
  const e = new Error(message);
  e.code = code;
  if (details !== undefined) e.details = details;
  return e;
}
function cwdOf(args) {
  const cwd = args?.cwd;
  if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0') || !isAbsolute(cwd)) throw error('cwd must be an explicit absolute project path; MCP startup cwd is not the active project');
  return resolve(cwd);
}
function userSession(args) {
  const value = args?.session === undefined ? DEFAULT_SESSION : args.session;
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(value)) {
    throw error('session must be 1-48 letters/digits/_/-');
  }
  return value;
}
function internalSession(name) {
  return `agy-${name}`;
}

function launcherCode(e) {
  return RUNTIME_ERROR_CODES.includes(e?.code) || e?.code === 'EXTERNAL_LAUNCH_UNAVAILABLE' ? e.code : 'CONFIGURATION_MISMATCH';
}
async function codexModels(args, signal) {
  const cwd = cwdOf(args);
  if (Object.keys(args).some(key => !['cwd','model'].includes(key))) throw error('Only cwd and optional model are supported.');
  codexSelection(args);
  try { return await modelCatalog({ backend:'codex', cwd, model:args.model, signal }, await codexCatalogArgv(cwd)); }
  catch (e) { throw error('Codex catalog unavailable. Check the protected launcher and requested model. No prompt sent.', e?.code === 'MODEL_UNSUPPORTED' ? e.code : launcherCode(e)); }
}
const projectTools = accessTools('antigravity');
const codexSendSchema = { type: 'object', additionalProperties: false, properties: {
  ...senderFields, access: accessField, prompt: { type: 'string', description: 'The task or follow-up message for Codex. ' + codexReadOnlyInstructions },
  requestId: { type: 'string', description: 'Stable request identity managed internally. Reuse only for identical input; never retry uncertain submissions under a new ID.' },
  cwd: { type: 'string', description: 'Required absolute project directory. Do not use the MCP server startup directory implicitly.' },
  session: { type: 'string', description: 'Persistent session label. Defaults to default.' },
  model: { type: 'string', description: 'Exact native model for this session only. For a new session pass it on the first send, not via a separate ensure/configure. Existing sessions must be confirmed idle. Omit to keep their saved selection; never change desktop defaults.' },
  reasoning_effort: { type: 'string', description: 'Exact effort advertised by codex_models for the chosen model. Set before the first prompt or in the same idle session.' },
  permissions: { type: 'string', enum: ['approve-reads', 'deny-all'], description: 'ACP approval policy, not an OS sandbox. approve-writes is only produced by explicit access:develop under the operator policy.' },
  timeout: { type: 'integer', minimum: 10, maximum: 1800, description: 'Observation hint in seconds, not an execution timeout. This tool returns a durable job immediately.' },
}, required: ['prompt', 'cwd'] };
const tools = [
  ...projectTools,
  { name: 'codex_models', description: 'List exact native Codex model IDs and effort values without generation. Pass a model to inspect its effort choices in a temporary session; does not change the persistent conversation.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { cwd:{type:'string'}, model:{type:'string'} }, required:['cwd'] } },
  codexConfigureTool,
  {
    name: 'delegate_to_codex',
    description: 'Delegate ordinary Codex work to a persistent background task and immediately return a durable jobId; this is not a final answer. Use collab_status/events/result/wait or the monitor to follow it. Infer related-session reuse; only independent tasks get new labels. Optional model/effort are applied when the same session is confirmed idle, even with history. Never start a replacement to bypass busy/unknown. MCP waiting timeout does not cancel execution. ' + senderInstructions,
    inputSchema: codexSendSchema,
  },
  {
    name: 'codex_send',
    description: 'Compatibility name for persistent asynchronous Codex delegation. Immediately returns the original job handle, not the final answer. Poll that job; observation timeout is not cancellation. Optional model and effort may change in the same idle session with history. Running or unknown outcomes cannot be bypassed by creating a replacement. ' + senderInstructions,
    inputSchema: codexSendSchema,
  },
  {
    name: 'codex_status',
    description: 'Inspect the persistent Codex session for this project.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      cwd: { type: 'string' }, session: { type: 'string' },
    }, required: ['cwd'] },
  },
  {
    name: 'codex_history',
    description: 'Read recent turns from the persistent Codex session.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      cwd: { type: 'string' }, session: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100 },
    }, required: ['cwd'] },
  },
  {
    name: 'codex_trace',
    description: 'Read the most recent bounded ACP event trace captured by delegate_to_codex/codex_send. Returns traceAvailable:false when no structured trace was captured for this exact project/session.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      cwd: { type: 'string' }, session: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100 },
    }, required: ['cwd'] },
  },
  {
    name: 'codex_cancel',
    description: 'Request cancellation of the active Codex job sent by Antigravity in this exact session. Check job state for confirmation.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      cwd: { type: 'string' }, session: { type: 'string' },
    }, required: ['cwd'] },
  },
  {
    name: 'codex_close',
    description: 'Retire the persistent Codex session. Use a new session label for a fresh conversation; close is not a temporary disconnect.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      cwd: { type: 'string' }, session: { type: 'string' },
    }, required: ['cwd'] },
  },
  {
    name: 'codex_exec',
    description: 'One-shot Codex review in a native read-only sandbox. Returns the full public reply up to 16 MiB. It does not use or update a persistent conversation.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      prompt: { type: 'string', description: codexReadOnlyInstructions }, cwd: { type: 'string' }, permissions: { type: 'string', enum: ['approve-reads', 'deny-all'] }, timeout: { type: 'integer', minimum: 10, maximum: 1800 },
    }, required: ['prompt', 'cwd'] },
  },
];

async function traceOf(args) {
  const cwd = cwdOf(args);
  const requested = userSession(args);
  const session = internalSession(requested);
  const limit = Math.min(100, Math.max(1, Number.isInteger(args?.limit) ? args.limit : 20));
  const base = { backend: 'codex', session, cwd, timeout: 60, action: 'trace' };
  const result = await withSessionLock(base, () => run({ ...base, limit }));
  return { agent: 'codex', persistent: true, session: requested, cwd,
    traceAvailable: Boolean(result.traceAvailable),
    trace: Array.isArray(result.trace) ? result.trace.slice(-limit) : (result.trace?.events ?? null),
    summary: result.summary ?? null };
}
export async function inspect(action, args, {lock=withSessionLock, execute=run, service} = {}) {
  const cwd = cwdOf(args);
  const requested = userSession(args);
  const session = internalSession(requested);
  const base = { backend: 'codex', session, cwd, permissions: 'approve-reads', timeout: 60, action, signal: args.signal };
  const input = { ...base, ...(action === 'history' && { limit: args.limit }) };
  const dispatch = () => lock(base, () => action === 'cancel'
    ? execute(input, undefined, { sourceBackend: 'antigravity', root: collaborationRoot() })
    : execute(input));
  let result;
  try {
    result = action === 'close'
      ? await withActivationAdmission(base, dispatch, { service: await service() })
      : await dispatch();
  } catch (cause) {
    const safe = publicOperationError(cause, action);
    throw error(safe.error, safe.code, safe.details);
  }
  // Keep the public label stable; the runner's status summary is a separate
  // structured object including current model, native identity and effort.
  const sessionDetails = action==='status' ? result.session : undefined;
  return { ...result, ...(sessionDetails ? {sessionDetails} : {}), session: requested, cwd, persistent: true };
}

export async function execOnce(args, resolveLauncher = codexCatalogArgv) {
  if (args?.access === 'develop' || args?.access === 'full') throw error('One-shot write access is unsupported.', 'PROJECT_ACCESS_UNSUPPORTED');
  validateExternalApproval(args);
  if (typeof args?.prompt !== 'string' || !args.prompt.trim()) throw error('prompt is required');
  if (Object.keys(args).some(k => !['prompt','cwd','permissions','timeout','signal'].includes(k)) ||
      (args.permissions !== undefined && !['approve-reads','deny-all'].includes(args.permissions)) ||
      (args.timeout !== undefined && (!Number.isSafeInteger(args.timeout) || args.timeout < 10 || args.timeout > 1800))) throw error('Invalid one-shot parameters');
  const cwd = cwdOf(args);
  const timeoutMs = (args.timeout ?? 180) * 1000;
  const permissions = args.permissions ?? 'approve-reads';
  args.signal?.throwIfAborted();
  const { AcpClient, prepareTaskSession } = taskClient();
  let argv;
  try { argv = await resolveLauncher(cwd); }
  catch (e) { throw error('Codex launcher unavailable.', launcherCode(e)); }
  const limit = new AbortController();
  const signal = AbortSignal.any([limit.signal, AbortSignal.timeout(timeoutMs), ...(args.signal ? [args.signal] : [])]);
  let sessionId, bytes = 0, text = '';
  function onUpdate(params) {
    const update = params?.update;
    if (!sessionId || params.sessionId !== sessionId || update?.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text') return;
    bytes += Buffer.byteLength(update.content.text);
    if (bytes > 16 * 1024 * 1024) return limit.abort(error('Output exceeded 16 MiB', 'OUTPUT_LIMIT'));
    text += update.content.text;
  }
  try {
    await withTemporarySession({ AcpClient, cwd, signal, timeoutMs, onUpdate }, argv, async (client, session) => {
      await prepareTaskSession(client, session, { backend: 'codex', permissions, signal });
      sessionId = session.sessionId;
      const task = withAccessGuidance({ backend: 'codex', permissions, prompt: args.prompt });
      const reply = await client.prompt('codex', sessionId, [{ type: 'text', text: task.prompt }]);
      if (reply.stopReason !== 'end_turn') throw error('One-shot Codex did not complete.', 'CODEX_EXEC_FAILED');
    });
  } catch (e) {
    if (limit.signal.aborted) throw limit.signal.reason;
    if (args.signal?.aborted) throw error('One-shot Codex cancelled.', 'ABORTED');
    if (e.code === 'CODEX_MODE_UNCONFIRMED') throw e;
    throw error(signal.aborted ? 'One-shot Codex timed out.' : 'One-shot Codex failed.', 'CODEX_EXEC_FAILED', { partialText: text.slice(-16000) });
  }
  if (!text.trim()) throw error('Codex returned no public text.', 'EMPTY_RESPONSE');
  return { ok: true, text, persistent: false, cwd };
}

async function callTool(name, args, service) {
  switch (name) {
    case 'codex_exec': return execOnce(args);
    case 'codex_status': return inspect('status', args);
    case 'codex_history': return inspect('history', args);
    case 'codex_trace': return traceOf(args);
    case 'codex_cancel': return inspect('cancel', args);
    case 'codex_close': return inspect('close', args, { service });
    default: throw error(`Unknown tool: ${name}`, 'METHOD_NOT_FOUND');
  }
}
function response(id, result) { return JSON.stringify({ jsonrpc: '2.0', id, result }); }
function failureResponse(id, e) { return JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: e.message, data: { code: e.code, details: e.details ?? null } } }); }

export function startMcpServer({ input = process.stdin, output = process.stdout, serviceFactory, standalone = false, projectAccess, nativeServiceFactory = loadNativeDshService, monitorResources, desktopClient = createDesktopClient(), desktopRegistryRoot = serviceFactory ? null : process.env.DSH_DESKTOP_ROUTES_ROOT ?? join(homedir(), '.acpx', 'collaboration-desktop-routes') } = {}) {
if (process.env.DSH_COLLAB_CODEX_TO_AGY === '1') {
  throw error('Antigravity collaboration MCP is disabled for Codex-delegated sessions.', 'COLLAB_REENTRY_DENIED');
}
if (standalone) projectAccess ??= standaloneAccess;
const directTools = standalone ? standaloneTools([...tools, ...collaborationTools], 'antigravity') : null;
const activeRequests = new Map();
// Non-secret routing only for desktop jobs explicitly submitted or recovered
// with an authorized status tool call in this MCP connection. Pairing bearer
// never enters these records or App tool results; no credential/job scanning.
const desktopJobs = new Map();
const desktopRegistry = standalone || desktopRegistryRoot === null ? null : createDesktopRouteRegistry({ root: desktopRegistryRoot, client: desktopClient });
const desktopScopeKeys = ['jobId', 'grantId', 'hostInstanceId', 'sessionId', 'clientId'];
const sameDesktopScope = (binding, job) => desktopScopeKeys.every(key => typeof binding[key] === 'string' && binding[key].length > 0 && job?.[key] === binding[key]);
const desktopRoute = item => ({ pairingId: item.pairingId, ...(item.childHandle === undefined ? {} : { childHandle: item.childHandle }) });
const callDesktop = async (action, args, { explicitStatus = false } = {}) => {
  const value = await desktopClient(action, args);
  const recover = action === 'status' && explicitStatus;
  if (recover && (value?.jobId !== args.jobId || value?.clientId !== 'antigravity' || !sameDesktopScope(value, value))) {
    throw error('Desktop status cannot recover an unverified job binding.', 'GRANT_SCOPE_MISMATCH');
  }
  if ((action === 'send' && typeof value?.jobId === 'string') || recover) {
    const previous = desktopJobs.get(value.jobId);
    if (previous && (previous.pairingId !== args.pairingId || previous.childHandle !== args.childHandle || !sameDesktopScope(previous.binding, value))) {
      throw error('Desktop job binding changed; original monitor route was retained.', 'GRANT_SCOPE_MISMATCH');
    }
    desktopJobs.set(value.jobId, { ...desktopRoute(args), binding: Object.fromEntries(desktopScopeKeys.map(key => [key, value[key]])) });
    if (desktopRegistry) {
      try { await desktopRegistry.register({ ...desktopRoute(args), jobId: value.jobId }); }
      catch { return { ...value, monitorWarning: 'The task response is retained, but its durable monitor route could not be registered. Query the original job status; do not resend the task.' }; }
    }
  }
  return value;
};
let servicePromise;
let nativePromise;
const native = () => nativePromise ??= Promise.resolve().then(() => nativeServiceFactory()).then(async adapter => {
  if (closed) { await adapter.dispose(); throw error('MCP server closed', 'SERVER_CLOSED'); }
  return adapter;
}).catch(e => { nativePromise = undefined; throw e; });
const runnerExecutor = createRunnerExecutor({ run, withSessionLock, projectAccess });
const execute = async (input, context) => input.backend === 'dsh'
  ? (await native()).execute(input, context) : runnerExecutor(withAccessGuidance(input), context);
let readerPromise;
const monitor = monitorResources ?? monitorModule;
let closed = false;
// Existing job controls can address shared DSH work. Monitor reads are
// restricted to this caller before pagination, including exact-ID reads.
const canAccess = job => standalone
  ? job.sourceBackend === 'antigravity' && job.backend === 'codex' && job.transport === 'acp'
  : !(job.sourceBackend === 'codex' && ['dsh', 'antigravity'].includes(job.backend));
const service = () => servicePromise ??= (async () => {
  const created = serviceFactory ? await serviceFactory() : createCollaborationService({ root: collaborationRoot(), execute, canAccess, trustedContext: { sourceBackend: 'antigravity', transport: 'acp', allowFullApproval: true } });
  if (closed) { await created.close(); throw error('MCP server closed', 'SERVER_CLOSED'); }
  return created;
})();
const reader = () => readerPromise ??= (serviceFactory ? service() : createCollaborationReader({
  root: collaborationRoot(), sourceBackend: 'antigravity',
  canAccess: job => job.sourceBackend === 'antigravity' && job.transport === 'acp' &&
    (job.backend === 'codex' || (!standalone && job.backend === 'dsh')),
}));
const appReader = async () => {
  const local = await reader();
  if (standalone) return local;
  // Injected offline readers can omit persistence. They still use the same
  // scope checks, fresh status, public projection and event reader as production.
  const registry = desktopRegistry ?? {
    async get(jobId) {
      const route = desktopJobs.get(jobId);
      if (!route) throw error('Job unavailable.', 'JOB_NOT_FOUND');
      return route;
    },
    async list() { return { routes: [...desktopJobs.values()], unavailableCount: 0 }; },
  };
  return createCompositeReader({ local, desktop: createDesktopExternalReader({ registry, client: desktopClient }) });
};
const rl = createInterface({ input, crlfDelay: Infinity });
const workspace = monitorWorkspace(message => output.write(JSON.stringify(message)+'\n'));
rl.on('close', () => { closed = true; for (const controller of activeRequests.values()) controller.abort(); activeRequests.clear(); if (servicePromise) servicePromise.then(s => s.close()).catch(() => {}); if (nativePromise) nativePromise.then(s => s.dispose()).catch(() => {}); });
rl.on('line', line => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (workspace.receive(message)) return;
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return;
  if (message.id !== undefined && typeof message.id !== 'string' && !Number.isSafeInteger(message.id)) return;
  if (message.method === 'notifications/initialized') return;
  if (message.method === 'notifications/cancelled') {
    const requestId = message.params?.requestId;
    if (requestId !== undefined) activeRequests.get(`${typeof requestId}:${requestId}`)?.abort();
    return;
  }
  if (message.method.startsWith('notifications/') || message.id === undefined) return;
  const wireKey = `${typeof message.id}:${message.id}`;
  if (activeRequests.has(wireKey)) { output.write(`${failureResponse(message.id, error('Request id already active', 'DUPLICATE_REQUEST'))}\n`); return; }
  (async () => {
    const controller = new AbortController();
    const requestKey = wireKey;
    if (requestKey) activeRequests.set(requestKey, controller);
    try {
      let result;
      if (message.method === 'initialize') result = { protocolVersion: message.params?.protocolVersion ?? PROTOCOL_VERSION, capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'collaboration-mcp', title: 'Agent Collaboration', version: SERVER_VERSION }, instructions: standalone ? standaloneInstructions('codex') : senderInstructions + ' Users can simply ask to use Codex to review a project or use DSH to change a feature. Persistent conversation is the default; never require tool names or internal session/request/job handles in normal user prompts. Infer reuse versus a new persistent conversation from project and task context: reuse related follow-ups, isolate genuinely independent work. Manage identifiers internally. Never create a replacement session to bypass busy, timeout or unknown results; inspect the original first. For ordinary DSH delegation prefer delegate_to_dsh using native ACP under an explicit operator policy. Supply the actual current Antigravity project absolute cwd on every call, not the MCP process cwd. V2 can follow per-task workspaces under the operator-approved rule and accepts an optional permissionMode from its approved native presets. Use dsh_session ensure/config to discover real model options and configure model/effort/permissions while idle; existing history is allowed and defaults apply only to new sessions. Native permission changes use the local same-Host control extension, not standard ACP set_config. Existing DSH installation/configuration can be reused without copying credentials; a separate home and a fixed project list are not mandatory. If ACP operator policy is missing, request that setup rather than silently falling back. Only when the user explicitly requests an existing desktop conversation use the known authorized desktop pairing or ready child; create only under a valid owner creation grant and wait for ready. No self-authorization, renewal or takeover; never read bearer credentials into model context. Shared monitors cover authorized native ACP and desktop tasks using stable identities and public events. Recorded routes survive reconnect but every external desktop read revalidates its original grant; visibility is not execution authority. agy- is only a namespace, never proof of caller identity.' };
      else if (message.method === 'ping') result = {};
      else if (message.method === 'tools/list') result = { tools: directTools ?? [...tools, ...collaborationTools.map(tool => tool.name === 'collab_open_monitor'
        ? { ...tool, description: 'Open the read-only monitor for jobs sent by Antigravity. Omit arguments to follow this conversation’s latest dispatch. Set cwd or jobId only for explicit navigation. Select a job to view public messages and activity. Includes ACP and durably registered, currently authorized DSH desktop jobs. Reconnection revalidates each original grant and never scans pairing credentials. An explicit dsh_desktop_status query with the original pairing/child and job can register a desktop route. Does not start tasks.' }
        : tool), ...nativeDshTools, ...desktopTools] };
      else if (message.method === 'resources/list') result = { resources: monitor.resources };
      else if (message.method === 'resources/templates/list') result = { resourceTemplates: [] };
      else if (message.method === 'resources/read') result = await monitor.readResource(message.params?.uri);
      else if (message.method === 'tools/call') {
        try {
          const name = message.params?.name;
          const hostSessionId = message.params?._meta?.['antigravity.google/conversation_id'];
          if (standalone) {
            if (!directTools.some(t => t.name === name)) throw error('Unsupported tool', 'METHOD_NOT_FOUND');
          }
          controller.signal.throwIfAborted();
          const data = projectTools.some(t => t.name === name) ? await queryAccess('antigravity', name, message.params?.arguments ?? {}, { native, service, projectAccess, standalone, signal:controller.signal })
            : name === 'codex_models' ? await codexModels(message.params?.arguments ?? {}, controller.signal)
            : ['delegate_to_codex', 'codex_send'].includes(name)
            ? await submitCodex(message.params?.arguments ?? {}, { service, projectAccess, hostSessionId })
            : name === 'codex_configure'
            ? await configureCodex(message.params?.arguments ?? {}, { run, withSessionLock, service })
            : collaborationTools.some(t => t.name === name)
            ? await createCollaborationTools({ projectAccess, hostSessionId, service: await (monitorNames.has(name) ? appReader() : service()) })(name, message.params?.arguments ?? {})
            : nativeDshTools.some(t => t.name === name)
              ? await createNativeDshTools({ native, service, projectAccess })(name, message.params?.arguments ?? {}, undefined, hostSessionId)
              : desktopAction(name)
              ? await callDesktop(desktopAction(name), message.params?.arguments ?? {}, { explicitStatus: name === 'dsh_desktop_status' })
              : await callTool(name, { ...(message.params?.arguments ?? {}), signal: controller.signal }, service);
          const value = workspace.snapshot(message.params, data, conversationProject);
          result = { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError: false };
        } catch (e) {
          result = monitorNames.has(message.params?.name) ? monitorErrorResult(e)
            : { content: [{ type: 'text', text: JSON.stringify({ error: e.message, code: e.code, details: e.details ?? null }) }], isError: true };
        }
      } else if (message.id !== undefined) throw error(`Unsupported method: ${message.method}`, 'METHOD_NOT_FOUND');
      else return;
      if (message.id !== undefined) output.write(`${response(message.id, result)}\n`);
    } catch (e) { if (message.id !== undefined) output.write(`${failureResponse(message.id, e)}\n`); }
    finally { if (requestKey) activeRequests.delete(requestKey); }
  })();
});
return { close: async () => { rl.close(); if (servicePromise) await (await servicePromise).close(); if (nativePromise) await (await nativePromise).dispose(); } };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) startMcpServer({ standalone: process.argv.includes('--standalone') });
