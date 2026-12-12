#!/usr/bin/env node
/**
 * Antigravity desktop MCP bridge for Codex.
 *
 * Persistent is the default: codex_send resumes a named session ("default"
 * when omitted) in the exact cwd. codex_exec is the explicit one-shot escape.
 * The session namespace is prefixed with agy- so it does not accidentally
 * share DSH's named sessions.
 */
import { createInterface } from 'node:readline';
import { resolve, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { createDesktopRouteRegistry, createDesktopExternalReader, createCompositeReader } from '../collab-monitor-reader/index.mjs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { runCollaboration } from '../../plugins/persistent-agents/collaboration-worker.mjs';
import { pathToFileURL } from 'node:url';
import { collaborationTools, createCollaborationTools, createRunnerExecutor, collaborationRoot } from './collaboration.mjs';
import { createDesktopClient } from './desktop-client.mjs';
import { desktopTools, desktopAction } from './desktop-tools.mjs';
import { nativeDshTools, createNativeDshTools, loadNativeDshService } from './native-dsh.mjs';
import { submitCodex, configureCodex, codexConfigureTool, codexSelection } from './codex-async.mjs';
import { run, withSessionLock } from '../../plugins/persistent-agents/runner.mjs';
import { resolveAcpxPaths } from '../acpx/runtime-paths.mjs';

const SERVER_VERSION = '1.1.0';
const PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_SESSION = 'default';
const locks = new Map();
// Request controllers are scoped to each MCP connection below.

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
function key(cwd, session) { return `${cwd.toLowerCase()}\n${session}`; }
async function serialized(cwd, session, fn) {
  const k = key(cwd, session);
  const previous = locks.get(k) ?? Promise.resolve();
  const current = previous.then(fn, fn);
  const queued = current.catch(() => {});
  locks.set(k, queued);
  try { return await current; } finally {
    if (locks.get(k) === queued) locks.delete(k);
  }
}

const tools = [
  codexConfigureTool,
  {
    name: 'delegate_to_codex',
    description: 'Delegate ordinary Codex work to a persistent background task and immediately return a durable jobId; this is not a final answer. Use collab_status/events/result/wait or the monitor to follow it. Infer related-session reuse; only independent tasks get new labels. Optional model/effort are applied when the same session is confirmed idle, even with history. Never start a replacement to bypass busy/unknown. MCP waiting timeout does not cancel execution.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      prompt: { type: 'string', description: 'The task or follow-up message for Codex.' },
      requestId: { type: 'string', description: 'Stable request identity managed internally. Reuse only for identical input; never retry uncertain submissions under a new ID.' },
      cwd: { type: 'string', description: 'Required absolute project directory. Do not use the MCP server startup directory implicitly.' },
      session: { type: 'string', description: 'Persistent session label. Defaults to default.' },
      model: { type: 'string', description: 'Exact native model for this session only. For a new session pass it on the first send, not via a separate ensure/configure. Existing sessions must be confirmed idle. Omit to keep their saved selection; never change desktop defaults.' },
      reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: 'Optional Codex reasoning effort, applied while confirmed idle even with existing history.' },
      permissions: { type: 'string', enum: ['approve-reads', 'deny-all'], description: 'ACP approval policy, not an OS sandbox. Defaults to approve-reads; this entry does not grant unrestricted approvals.' },
      timeout: { type: 'integer', minimum: 10, maximum: 1800, description: 'Observation hint in seconds, not an execution timeout. This tool returns a durable job immediately.' },
      include_summary: { type: 'boolean', description: 'Include a bounded execution summary. Defaults to true.' },
      include_trace: { type: 'boolean', description: 'Include bounded ACP event trace when available. Defaults to false.' },
      trace_limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum trace events to return. Defaults to 20.' },
    }, required: ['prompt', 'cwd'] },
  },
  {
    name: 'codex_send',
    description: 'Compatibility name for persistent asynchronous Codex delegation. Immediately returns the original job handle, not the final answer. Poll that job; observation timeout is not cancellation. Optional model and effort may change in the same idle session with history. Running or unknown outcomes cannot be bypassed by creating a replacement.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      prompt: { type: 'string', description: 'The task or follow-up message for Codex.' },
      requestId: { type: 'string', description: 'Stable request identity managed internally. Reuse only for identical input; never retry uncertain submissions under a new ID.' },
      cwd: { type: 'string', description: 'Required absolute project directory. Do not use the MCP server startup directory implicitly.' },
      session: { type: 'string', description: 'Persistent session label. Defaults to default.' },
      model: { type: 'string', description: 'Exact native model for this session only. For a new session pass it on the first send, not via a separate ensure/configure. Existing sessions must be confirmed idle. Omit to keep their saved selection; never change desktop defaults.' },
      reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: 'Optional Codex reasoning effort, applied while confirmed idle even with existing history.' },
      permissions: { type: 'string', enum: ['approve-reads', 'deny-all'], description: 'ACP approval policy, not an OS sandbox. Defaults to approve-reads; this entry does not grant unrestricted approvals.' },
      timeout: { type: 'integer', minimum: 10, maximum: 1800, description: 'Observation hint in seconds, not an execution timeout. This tool returns a durable job immediately.' },
    }, required: ['prompt', 'cwd'] },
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
    description: 'Cancel the active turn in the persistent Codex session.',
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
    description: 'Explicit one-shot Codex invocation. It does not use or update a persistent conversation.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      prompt: { type: 'string' }, cwd: { type: 'string' }, permissions: { type: 'string', enum: ['approve-reads', 'deny-all', 'approve-all'] }, timeout: { type: 'integer', minimum: 10, maximum: 1800 },
    }, required: ['prompt', 'cwd'] },
  },
];

export async function persistent(args, deps = {}) {
  const execute = deps.run ?? run;
  const lock = deps.withSessionLock ?? withSessionLock;
  const collaborate = deps.runCollaboration ?? runCollaboration;
  if (typeof args?.prompt !== 'string' || !args.prompt.trim()) throw error('prompt is required');
  const cwd = cwdOf(args);
  const requested = userSession(args);
  const session = internalSession(requested);
  return serialized(cwd, session, async () => {
    args.signal?.throwIfAborted();
    const base = { backend: 'codex', session, cwd, permissions: args.permissions ?? 'approve-reads', timeout: args.timeout ?? 180, signal: args.signal };
    // A separate ensure would close a new, unprompted Codex thread. The worker
    // must own the entire configured send under one session lock.
    const selection = codexSelection(args);
    const ensured = selection.executionConfig ? false : await lock({ ...base, action: 'ensure' }, () => execute({ ...base, action: 'ensure' }));
    args.signal?.throwIfAborted();
    const result = await collaborate({ ...base, ...selection, action: 'send', prompt: args.prompt, requestId: randomUUID() }, { root: deps.root ?? collaborationRoot(), sourceBackend: 'antigravity' });
    const includeSummary = args.include_summary !== false;
    const includeTrace = args.include_trace === true;
    const limit = Math.min(100, Math.max(1, Number.isInteger(args.trace_limit) ? args.trace_limit : 20));
    const response = {
      agent: 'codex', persistent: true, session: requested, cwd,
      status: result.stopReason === 'end_turn' ? 'completed' : (result.stopReason ?? 'unknown'),
      answer: result.text ?? '', stopReason: result.stopReason ?? null,
      traceAvailable: Boolean(result.traceAvailable),
      ...(includeSummary ? { summary: result.summary ?? null } : {}),
      ...(includeTrace ? { trace: (result.trace ?? []).slice(-limit), traceSummary: result.summary ?? null } : {}),
      recordId: result.recordId, nativeSessionId: result.nativeSessionId,
      ensured: Boolean(ensured),
      ...(result.jobId ? { jobId: result.jobId, channelId: result.channelId, requestId: result.requestId, jobState: result.jobState } : {}),
      ...(result.monitorUnavailable ? { monitorUnavailable: result.monitorUnavailable } : {}),
      ...(result.monitorWarning ? { monitorWarning: result.monitorWarning } : {}),
      ...(result.traceWarning ? { traceWarning: result.traceWarning } : {}),
      ...(result.eventWarning ? { eventWarning: result.eventWarning, eventGap: result.eventGap ?? null } : {}),
    };
    return response;
  });
}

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
export async function inspect(action, args, {lock=withSessionLock, execute=run} = {}) {
  const cwd = cwdOf(args);
  const requested = userSession(args);
  const session = internalSession(requested);
  const base = { backend: 'codex', session, cwd, permissions: args?.permissions ?? 'approve-reads', timeout: 60, action };
  const result = await lock(base, () => execute({ ...base, limit: args?.limit }));
  // Keep the public label stable; the runner's status summary is a separate
  // structured object including current model, native identity and effort.
  const sessionDetails = action==='status' ? result.session : undefined;
  return { ...result, ...(sessionDetails ? {sessionDetails} : {}), session: requested, cwd, persistent: true };
}

function execOnce(args) {
  if (typeof args?.prompt !== 'string' || !args.prompt.trim()) throw error('prompt is required');
  const cwd = cwdOf(args);
  const timeout = args.timeout ?? 180;
  const permissions = args.permissions ?? 'approve-reads';
  const argv = ['--cwd', cwd, '--format', 'json', '--timeout', String(timeout), '--ttl', '30', '--non-interactive-permissions', 'deny', `--${permissions}`, 'codex', 'exec', '--file'];
  return new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, [resolveAcpxPaths().cli, ...argv], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', stderr = '', text = '', resultError = null;
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      if (Buffer.byteLength(output) > 16 * 1024 * 1024) resultError ??= error('Output exceeded 16 MiB', 'OUTPUT_LIMIT');
      for (const line of output.split(/\r?\n/).slice(0, -1)) {
        try { const row = JSON.parse(line); if (row.method === 'session/update' && row.params?.update?.sessionUpdate === 'agent_message_chunk') text += row.params.update.content?.text ?? ''; } catch {}
      }
      output = output.split(/\r?\n/).at(-1) ?? '';
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4000); });
    child.on('error', reject);
    child.on('close', code => {
      if (resultError) return reject(resultError);
      if (code !== 0) return reject(error(`One-shot Codex failed (exit ${code})`, 'CODEX_EXEC_FAILED', { stderr, partialText: text.slice(-16000) }));
      resolveResult({ ok: true, text: text.slice(-64000), persistent: false, cwd });
    });
    child.stdin.end(args.prompt);
  });
}

async function callTool(name, args = {}) {
  switch (name) {
    case 'delegate_to_codex': return persistent(args);
    case 'codex_send': return persistent(args);
    case 'codex_exec': return execOnce(args);
    case 'codex_status': return inspect('status', args);
    case 'codex_history': return inspect('history', args);
    case 'codex_trace': return traceOf(args);
    case 'codex_cancel': return inspect('cancel', args);
    case 'codex_close': return inspect('close', args);
    default: throw error(`Unknown tool: ${name}`, 'METHOD_NOT_FOUND');
  }
}
function response(id, result) { return JSON.stringify({ jsonrpc: '2.0', id, result }); }
function failureResponse(id, e) { return JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: e.message, data: { code: e.code, details: e.details ?? null } } }); }

export function startMcpServer({ input = process.stdin, output = process.stdout, serviceFactory, nativeServiceFactory = loadNativeDshService, monitorResources, desktopClient = createDesktopClient(), desktopRegistryRoot = serviceFactory ? null : process.env.DSH_DESKTOP_ROUTES_ROOT ?? join(homedir(), '.acpx', 'collaboration-desktop-routes') } = {}) {
const activeRequests = new Map();
// Non-secret routing only for desktop jobs explicitly submitted or recovered
// with an authorized status tool call in this MCP connection. Pairing bearer
// never enters these records or App tool results; no credential/job scanning.
const desktopJobs = new Map();
const desktopRegistry = desktopRegistryRoot === null ? null : createDesktopRouteRegistry({ root: desktopRegistryRoot, client: desktopClient });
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
    desktopJobs.set(value.jobId, { ...desktopRoute(args), binding: Object.fromEntries(desktopScopeKeys.map(key => [key, value[key]])), job: value });
    if (desktopRegistry) {
      try { await desktopRegistry.register({ ...desktopRoute(args), jobId: value.jobId }); }
      catch { return { ...value, monitorWarning: 'The task response is retained, but its durable monitor route could not be registered. Query the original job status; do not resend the task.' }; }
    }
  }
  return value;
};
const desktopStatus = async item => {
  const job = await callDesktop('status', { ...desktopRoute(item), jobId: item.binding.jobId });
  if (!sameDesktopScope(item.binding, job)) throw error('Desktop status does not match the submitted job scope.', 'GRANT_SCOPE_MISMATCH');
  item.job = job;
  return job;
};
const desktopView = item => {
  // Never promote a namespace/session label or a backend-supplied display hint
  // into caller identity. The authorized job's clientId identifies its original
  // source, not the MCP connection that submitted or explicitly recovered it.
  const { sourceBackend, transport, ...job } = item.job;
  return { ...job, backend: 'dsh', transport: 'desktop-bridge',
    ...(item.binding.clientId === 'antigravity' && sameDesktopScope(item.binding, job) ? { sourceBackend: 'antigravity' } : {}),
    session: job.sessionId ?? 'paired-desktop', cwd: '(DSH owner-paired session)' };
};
let servicePromise;
let nativePromise;
const native = () => nativePromise ??= Promise.resolve().then(() => nativeServiceFactory()).then(async adapter => {
  if (closed) { await adapter.dispose(); throw error('MCP server closed', 'SERVER_CLOSED'); }
  return adapter;
}).catch(e => { nativePromise = undefined; throw e; });
const runnerExecutor = createRunnerExecutor({ run, withSessionLock });
const execute = async (input, context) => input.backend === 'dsh'
  ? (await native()).execute(input, context) : runnerExecutor(input, context);
let readerPromise;
let resourcesPromise;
let closed = false;
const service = () => servicePromise ??= (async () => {
  const created = serviceFactory ? await serviceFactory() : (await import('../collab-core/index.mjs')).createCollaborationService({ root: collaborationRoot(), execute, trustedContext: { sourceBackend: 'antigravity', transport: 'acp' } });
  if (closed) { await created.close(); throw error('MCP server closed', 'SERVER_CLOSED'); }
  return created;
})();
const reader = () => readerPromise ??= (serviceFactory ? service() : import('../collab-core/index.mjs').then(m => m.createCollaborationReader({ root: collaborationRoot() })));
const appReader = async () => {
  const local = await reader();
  if (desktopRegistry) return createCompositeReader({ local, desktop: createDesktopExternalReader({ registry: desktopRegistry, client: desktopClient }) });
  // Dependency-injected legacy fixtures retain a memory-only route map. Production
  // always uses the durable, reauthorized reader above; no credential discovery.
  return {
    list: async ({ limit = 50 } = {}) => {
      const listing = await local.list({ limit });
      const remote = [];
      await Promise.all([...desktopJobs.values()].slice(-50).map(async item => {
        try { const job = await desktopStatus(item); item.job = { ...job, observationGap: job.gap !== false }; }
        catch { item.job = { ...item.job, state: 'unknown', observationGap: true }; }
        remote.push(desktopView(item));
      }));
      const jobs = [...listing.jobs, ...remote].sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
      return { jobs: jobs.slice(0, limit), hasMore: listing.hasMore || jobs.length > limit };
    },
    events: async args => {
      const item = desktopJobs.get(args.jobId);
      if (!item) return local.events(args);
      const page = await callDesktop('events', { ...args, ...desktopRoute(item) });
      if (page?.jobId !== item.binding.jobId) throw error('Desktop events do not match the submitted job.', 'GRANT_SCOPE_MISMATCH');
      let observationGap = page.gap !== false || page.observationGap === true;
      if (page.reset === true && page.gap !== false) {
        // Older desktop jobs encode gap = job.gap || reset. Reset replaces an
        // event window; it does not itself prove missing observations. Only a
        // fresh status from the SAME grant/child/job/snapshot can disambiguate.
        // Never use a cached snapshot (or nativeSeq spacing) as evidence.
        try {
          const job = await desktopStatus(item);
          const sameWindow = Number.isSafeInteger(page.snapshotVersion) && page.snapshotVersion >= 0 && job.snapshotVersion === page.snapshotVersion
            && Number.isSafeInteger(page.nextSeq) && page.nextSeq >= 0 && Number.isSafeInteger(job.nextSeq) && job.nextSeq >= page.nextSeq;
          observationGap = !(sameWindow && job.gap === false && page.observationGap !== true);
        } catch { observationGap = true; }
      }
      return { ...page, gap: observationGap, observationGap, events: page.events.map(event => ({ ...event, jobId: args.jobId })) };
    },
  };
};
const monitor = () => resourcesPromise ??= (monitorResources ? Promise.resolve(monitorResources) : import('../collab-monitor-ui/resources.mjs'));
const rl = createInterface({ input, crlfDelay: Infinity });
rl.on('close', () => { closed = true; for (const controller of activeRequests.values()) controller.abort(); activeRequests.clear(); if (servicePromise) servicePromise.then(s => s.close()).catch(() => {}); if (nativePromise) nativePromise.then(s => s.dispose()).catch(() => {}); });
rl.on('line', line => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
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
      if (message.method === 'initialize') result = { protocolVersion: message.params?.protocolVersion ?? PROTOCOL_VERSION, capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'collaboration-mcp', title: 'Agent Collaboration', version: SERVER_VERSION }, instructions: 'Users can simply ask to use Codex to review a project or use DSH to change a feature. Persistent conversation is the default; never require tool names or internal session/request/job handles in normal user prompts. Infer reuse versus a new persistent conversation from project and task context: reuse related follow-ups, isolate genuinely independent work. Manage identifiers internally. Never create a replacement session to bypass busy, timeout or unknown results; inspect the original first. For ordinary DSH delegation prefer delegate_to_dsh using native ACP under an explicit operator policy. Supply the actual current Antigravity project absolute cwd on every call, not the MCP process cwd. V2 can follow per-task workspaces under the operator-approved rule and accepts an optional permissionMode from its approved native presets. Use dsh_session ensure/config to discover real model options and configure model/effort/permissions while idle; existing history is allowed and defaults apply only to new sessions. Native permission changes use the local same-Host control extension, not standard ACP set_config. Existing DSH installation/configuration can be reused without copying credentials; a separate home and a fixed project list are not mandatory. If ACP operator policy is missing, request that setup rather than silently falling back. Only when the user explicitly requests an existing desktop conversation use the known authorized desktop pairing or ready child; create only under a valid owner creation grant and wait for ready. No self-authorization, renewal or takeover; never read bearer credentials into model context. Shared monitors cover authorized native ACP and desktop tasks using stable identities and public events. Recorded routes survive reconnect but every external desktop read revalidates its original grant; visibility is not execution authority. agy- is only a namespace, never proof of caller identity.' };
      else if (message.method === 'ping') result = {};
      else if (message.method === 'tools/list') result = { tools: [...tools, ...collaborationTools.map(tool => tool.name === 'collab_open_monitor'
        ? { ...tool, description: 'Open the read-only collaboration monitor for available jobs. Select a job to view its recorded source, target, public messages and activity; unrecorded source stays unknown. Includes shared native-agent jobs and durably registered, currently authorized DSH desktop jobs. Reconnection loads recorded non-secret routes and revalidates each original grant; it never scans pairing credentials. A previously unregistered desktop job can be added by an explicit dsh_desktop_status query with its original pairing/child and job. Does not start tasks or expose private reasoning.' }
        : tool), ...nativeDshTools, ...desktopTools] };
      else if (message.method === 'resources/list') result = { resources: (await monitor()).resources };
      else if (message.method === 'resources/templates/list') result = { resourceTemplates: [] };
      else if (message.method === 'resources/read') result = await (await monitor()).readResource(message.params?.uri);
      else if (message.method === 'tools/call') {
        try {
          const name = message.params?.name;
          controller.signal.throwIfAborted();
          const value = ['delegate_to_codex', 'codex_send'].includes(name)
            ? await submitCodex(message.params?.arguments ?? {}, { service })
            : name === 'codex_configure'
            ? await configureCodex(message.params?.arguments ?? {}, { run, withSessionLock, service })
            : collaborationTools.some(t => t.name === name)
            ? await createCollaborationTools({ service: await (['collab_app_snapshot', 'collab_app_events', 'collab_open_monitor'].includes(name) ? appReader() : service()) })(name, message.params?.arguments ?? {})
            : nativeDshTools.some(t => t.name === name)
              ? await createNativeDshTools({ native, service })(name, message.params?.arguments ?? {})
              : desktopAction(name)
              ? await callDesktop(desktopAction(name), message.params?.arguments ?? {}, { explicitStatus: name === 'dsh_desktop_status' })
              : await callTool(name, { ...(message.params?.arguments ?? {}), signal: controller.signal });
          result = { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError: false };
        } catch (e) {
          result = { content: [{ type: 'text', text: JSON.stringify({ error: e.message, code: e.code, details: e.details ?? null }) }], isError: true };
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
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) startMcpServer();
