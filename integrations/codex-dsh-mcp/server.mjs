import { publicOperationError } from '../collab-core/projection.mjs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCollaborationReader, createCollaborationService } from '../collab-core/index.mjs';
import { codexNativeTools, createNativeDshTools, loadNativeDshService } from '../collaboration-mcp-core/native-dsh.mjs';
import { standaloneInstructions, standaloneTools } from '../collaboration-mcp-core/standalone.mjs';
import { standaloneAccess } from '../collaboration-mcp-core/project-grants.mjs';
import { serveTools } from '../collaboration-mcp-core/protocol.mjs';
import { codexSender, codexThread, senderInstructions } from '../collaboration-mcp-core/sender.mjs';
import { monitorNames, monitorAccessDenied } from '../collaboration-mcp-core/monitor.mjs';
import { resources, readResource, codexMonitorPresentation } from '../collab-monitor-ui/resources.mjs';
import { accessTools, accessErrors, queryAccess, withAccessGuidance } from '../collaboration-mcp-core/access.mjs';
import { collaborationRoot, collaborationTools, createCollaborationTools } from '../antigravity-codex-mcp/collaboration.mjs';
import { desktopAction, desktopTools } from '../antigravity-codex-mcp/desktop-tools.mjs';
import { createDesktopClient } from '../antigravity-codex-mcp/desktop-client.mjs';
import { PUBLIC_ERRORS } from '../../plugins/desktop-collaboration-bridge/protocol.mjs';
import { agySession, antigravityTools, dispatchAntigravity, project, runAntigravity } from './antigravity.mjs';
import { createCodexNotifier, notifyTool } from './notify.mjs';

const jobNames = new Set(['collab_status', 'collab_events', 'collab_result', 'collab_wait', 'collab_cancel']);
const monitorTools = collaborationTools.filter(t => monitorNames.has(t.name)).map(tool =>
  tool.name === 'collab_open_monitor' ? { ...tool, ...codexMonitorPresentation,
    description: 'Open the read-only monitor for authorized ACP jobs sent by Codex. Omit arguments to follow this thread’s latest dispatch. Set cwd or jobId only for explicit navigation. Requires an MCP Apps host to display the panel. Does not start tasks.' } : tool);
const instructions = 'Delegate to native DSH for ordinary work. Supply the real absolute project cwd, use the same session label for follow-ups and a fresh requestId per turn. Inspect dsh_session history after reconnects. Request read-only for reviews, workspace-write only for authorized edits. Read the original job via collab_wait and collab_result; accepted or unknown is not success. Do not retry ambiguous work, create replacements, or delegate back to Codex. Desktop tools are only for an explicitly requested desktop session with a Codex-specific owner grant; never read or request bearer tokens.';
const projectTools = accessTools('codex');
const notifyInstructions = ' After dispatching one or more asynchronous jobs, optionally register collab_notify (any/all). On terminal notification, read each reported job via collab_result; on a non-terminal stall reminder, inspect collab_status/collab_events before deciding to wait or collab_cancel.';
const peerTools = [...antigravityTools, ...projectTools, ...monitorTools, notifyTool, ...collaborationTools.filter(t => jobNames.has(t.name)).map(t => t.name === 'collab_wait' ? { ...t, annotations: { readOnlyHint: true } } : t)];
const tools = [...codexNativeTools, ...peerTools,
  ...desktopTools.map(t => ({ ...t, description: 'Only for explicit desktop requests with a Codex pairing. ' + t.description }))];
const fail = code => Object.assign(new Error(code), { code });
const publicCodes = new Set([...PUBLIC_ERRORS, 'INVALID_INPUT', 'PAIRING_UNAVAILABLE', 'BRIDGE_CONNECTION_LOST', 'BRIDGE_RESPONSE_LIMIT', 'PROTOCOL_MISMATCH', 'CONFIGURATION_MISMATCH', 'CHANNEL_BUSY', 'JOB_NOT_FOUND', 'REQUEST_CONFLICT', 'VERSION_CONFLICT', 'DSH_ACP_FAILED', 'STORE_CORRUPT', 'STORE_BUSY']);
function publicError(error) {
  if (error?.code === 'THREAD_UNAVAILABLE') return { code: error.code, error: 'No valid Codex thread metadata. Use collab_wait.' };
  if (error?.code === 'NOTIFY_LIMIT') return { code: error.code, error: 'Too many active notification registrations.' };
  if (error?.code === 'MODEL_CATALOG_UNAVAILABLE') return { code: error.code, generationSent: false,
    error: 'Antigravity model catalog unavailable. No task was submitted. Check the CLI connection and model service.' };
  if (error?.code === 'ABORTED') return { code:error.code, error:'Operation cancelled. Inspect the original session before making changes.' };
  if (['WORKSPACE_PROBE_FAILED','WORKSPACE_PROBE_UNKNOWN'].includes(error?.code)) return { code:error.code, error:'Workspace probe not confirmed. Inspect this session; do not retry automatically.' };
  if (accessErrors.includes(error?.code)) return { code: error.code, error: 'Inspect collab_access. Do not escalate, change projects or substitute a route.' };
  const safe = publicOperationError(error);
  const code = publicCodes.has(error?.code) ? error.code : safe.code === 'EXECUTION_FAILED' ? 'DSH_OPERATION_FAILED' : safe.code;
  const guidance = {
    PAIRING_UNAVAILABLE: 'Authorize Codex in DSH Desktop Pairing. Supply only its non-secret pairingId.',
    DSH_ACP_WORKSPACE_UNAVAILABLE: 'The project directory could not be checked. Verify workspace availability before trying again.',
    DSH_ACP_CONFIG_REQUIRED: 'Set up the approved DSH ACP installed v2 operator policy with read-only permission. No desktop fallback.',
    DSH_ACP_CONFIG_UNAVAILABLE: 'Model/effort not advertised or rejected. Check the operator model catalog and provider authentication in the environment launching Codex. Never paste keys in chat. Reconnect and inspect the original session before explicitly configuring it.',
    DSH_ACP_POLICY_DENIED: 'Check the authorized workspace, model, effort and permissions. Do not broaden access or substitute another route.',
    CHANNEL_BUSY: 'Active or unresolved work. Check the target session history and original job. Do not open a replacement session.',
    MODEL_UNSUPPORTED: 'Query the selected backend catalog for exact native model IDs and efforts. No fallback.',
  };
  return { ...safe, code, error: guidance[code] ?? safe.error };
}

// Both the provenance and the destination are mandatory. A display prefix or
// an untrusted job identifier on its own never grants access to a journal.
const own = job => job.sourceBackend === 'codex' && job.transport === 'acp' && (
  (job.backend === 'dsh' && /^cdx-[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(job.session)) ||
  (job.backend === 'antigravity' && agySession.test(job.session)));
function external(job) {
  if (typeof job?.session !== 'string' || !job.session.startsWith('cdx-')) return job;
  return { ...job, session: job.session.slice(job.backend === 'antigravity' ? 7 : 4) };
}

export function startCodexDshMcp({ input = process.stdin, output = process.stdout, root = collaborationRoot(), agy = runAntigravity, enqueue,
  standalone = false, projectAccess, nativeFactory = () => loadNativeDshService({ caller: 'codex' }), desktop = createDesktopClient({ clientId: 'codex' }) } = {}) {
  if (process.env.DSH_COLLAB_CODEX_TO_AGY === '1') throw fail('COLLAB_REENTRY_DENIED');
  if (standalone) projectAccess ??= standaloneAccess;
  let adapter, closed = false;
  async function native() {
    if (closed) throw fail('SERVICE_CLOSED');
    return adapter ??= Promise.resolve().then(nativeFactory).catch(error => { adapter = undefined; throw error; });
  }
  const reader = createCollaborationReader({ root, sourceBackend: 'codex', canAccess: job => own(job) && (!standalone || job.backend === 'antigravity') });
  function service(backend, execute) {
    if (closed) throw fail('SERVICE_CLOSED');
    return createCollaborationService({ root, canAccess: job => own(job) && job.backend === backend,
      trustedContext: { sourceBackend: 'codex', transport: 'acp', ...(backend === 'antigravity' && { allowFullApproval: true }) }, execute });
  }
  // Writable services create the journal directory. A monitor-only connection
  // must work against a missing store without ever creating one.
  let agyJobs, jobs;
  const agyService = () => agyJobs ??= service('antigravity', (request, context) => agy({ ...withAccessGuidance(request), action: 'send' }, { ...context, standalone }));
  const dshService = () => jobs ??= service('dsh', async (request, context) => {
    const acp = await native(); context.signal.throwIfAborted();
    return acp.execute({ ...request, namespace: 'codex' }, context);
  });
  const history = async (cwd, label, backend = 'dsh') => {
    const page = await reader.list({ limit: 50,
      authorize: job => job.backend === backend && job.cwd === cwd && (!label || job.session === label) });
    return { jobs: page.jobs.map(external), hasMore: page.hasMore, partial: !!page.partial };
  };
  const dispatch = createNativeDshTools({ native, service: dshService, caller: 'codex', history, projectAccess });
  async function authorizeProject(job, getNative = native) {
    if (job.backend === 'antigravity') {
      if (await project(job.cwd).catch(error => {
        if (error.code === 'INVALID_INPUT') throw fail('JOB_NOT_FOUND');
        throw error;
      }) !== job.cwd) throw fail('JOB_NOT_FOUND');
    } else {
      const acp = await getNative();
      const authorized = await acp.authorize({ cwd: job.cwd, session: job.session, namespace: 'codex' });
      if (authorized.cwd !== job.cwd) throw fail('DSH_ACP_POLICY_DENIED');
    }
  }
  async function authorizedProgress(jobId, expectedThread) {
    if (typeof jobId !== 'string' || !/^job-[a-f0-9-]{36}$/.test(jobId)) throw fail('INVALID_INPUT');
    const progress = await reader.progress(jobId);
    const { job } = progress;
    if (expectedThread && job.hostSessionId && job.hostSessionId !== expectedThread) throw fail('JOB_NOT_FOUND');
    await authorizeProject(job);
    return progress;
  }
  async function authorizedJob(jobId, expectedThread) {
    return (await authorizedProgress(jobId, expectedThread)).job;
  }
  const notifier = createCodexNotifier({ root, reader: { status: authorizedJob, progress: authorizedProgress }, enqueue });
  function monitor(signal, hostSessionId) {
    return createCollaborationTools({ service: {
      async list({ limit, cwd, projectsOnly }) {
        // Reuse only an identical workspace/session decision within this poll.
        const decisions = new Map();
        // A missing DSH installation is also one discovery attempt per poll,
        // regardless of how many distinct channels are in the catalog.
        let partial = false, discovery;
        const getNative = () => discovery ??= native();
        const page = await reader.list({ limit, cwd, projectsOnly, hostSessionId, async authorize(job) {
          signal.throwIfAborted();
          const key = JSON.stringify([job.backend, job.cwd, job.session]);
          if (!decisions.has(key)) {
            try { await authorizeProject(job, getNative); decisions.set(key, true); }
            catch (error) {
              if (!monitorAccessDenied(error)) partial = true;
              decisions.set(key, false);
            }
          }
          return decisions.get(key);
        } });
        return { ...page, ...(!projectsOnly && { jobs: page.jobs.map(external) }), ...(partial && { partial: true }) };
      },
      async status(jobId) { return external(await authorizedJob(jobId)); },
      async events(args) {
        await authorizedJob(args.jobId);
        signal.throwIfAborted();
        return reader.events(args);
      },
    } });
  }
  async function invoke(name, args, signal, meta) {
    if (closed) throw fail('SERVICE_CLOSED');
    const hostSessionId = codexThread(meta);
    if (name === notifyTool.name) {
      if (Object.keys(args).some(key => !Object.hasOwn(notifyTool.inputSchema.properties, key))) throw fail('INVALID_INPUT');
      return notifier.register({ ...args, threadId: hostSessionId, signal });
    }
    if (monitorNames.has(name)) return monitor(signal, hostSessionId)(name, args);
    if (projectTools.some(tool => tool.name === name)) {
      return queryAccess('codex', name, args, { native, service: dshService, signal, projectAccess, standalone });
    }
    const action = desktopAction(name);
    if (action) return desktop(action, args);
    if (antigravityTools.some(tool => tool.name === name)) return external(await dispatchAntigravity(name, args, { jobs: agyService(), history, run: agy, signal, projectAccess, sender: codexSender(meta), hostSessionId }));
    if (!jobNames.has(name)) return external(await dispatch(name, args, codexSender(meta), hostSessionId));
    // Check the immutable job origin without repairing it, and re-authorize its
    // recorded workspace under the current policy before any read or cancel.
    const job = await authorizedJob(args.jobId);
    signal.throwIfAborted();
    const callJob = createCollaborationTools({ service: job.backend === 'antigravity' ? agyService() : dshService() });
    const result = await callJob(name, args);
    return name === 'collab_wait' ? { ...result, job: external(result.job) } : external(result);
  }
  return serveTools({ input, output, resources, readResource, tools: standalone ? standaloneTools(peerTools, 'codex') : tools,
    instructions: (standalone ? standaloneInstructions('antigravity') : instructions + ' ' + senderInstructions + ' For Antigravity use delegate_to_antigravity and antigravity_session instead, never a DSH fallback. Inspect catalog for exact native model and effort values, and reuse the same session for idle changes. Never delegate recursively.') + notifyInstructions, invoke, publicError,
    serverInfo: standalone ? { name: 'codex-antigravity', title: 'Antigravity Collaboration', version: '1.1.0' } : { name: 'codex-dsh', title: 'DSH and Antigravity Collaboration', version: '1.1.0' },
    async dispose() {
      closed = true;
      notifier.dispose();
      try { await Promise.all([jobs?.close(), agyJobs?.close()]); } finally { if (adapter) await (await adapter).dispose(); }
    },
  });
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) startCodexDshMcp({ standalone: process.argv.includes('--standalone') });
