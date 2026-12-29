import { homedir } from 'node:os';
import { monitorPath } from '../collab-core/monitor-project.mjs';
import { codexSelection } from './codex-async.mjs';
import { senderFields, senderInstructions, senderObservation } from '../collaboration-mcp-core/sender.mjs';
import { isAbsolute, join, resolve } from 'node:path';
import { monitorToolMeta } from '../collab-monitor-ui/resources.mjs';
import { accessField, authorizeExternalAccess, authorizeFullApproval, authorizeWriteApproval } from '../collaboration-mcp-core/access.mjs';

const object = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required });
const str = { type: 'string', minLength: 1 };
const job = object({ jobId: str }, ['jobId']);
const monitorCwd = { ...str, description: 'Current absolute project root for display only. Pass it when opening from a project. Omit for all authorized projects.' };
const appMeta = { ui: { visibility: ['app'] } };
export const collaborationTools = [
  { name: 'collab_open_monitor', description: 'Open the read-only live collaboration sidebar. Omit arguments to follow this conversation’s latest dispatch. Set cwd or jobId only for explicit navigation. Does not start a task.', inputSchema: object({ jobId: str, cwd: monitorCwd }), annotations: { readOnlyHint: true }, _meta: monitorToolMeta },
  { name: 'collab_send', description: 'Start a persistent Codex task and return a durable job handle without waiting for execution. Reuse requestId only for an identical request. This entry does not grant unrestricted approvals. ' + senderInstructions, inputSchema: object({
    ...senderFields, requestId: str, prompt: str, cwd: str, session: { type: 'string', default: 'default' },
    model: { ...str, description: 'Exact native model for this session only; supply on first send for an independent selection.' },
    reasoning_effort: { ...str, description: 'Optional native effort for the selected session and model.' },
    access: accessField, permissions: { type: 'string', enum: ['deny-all', 'approve-reads'] },
    timeout: { type: 'integer', minimum: 10, maximum: 1800, default: 180 },
  }, ['requestId', 'prompt', 'cwd']) },
  { name: 'collab_status', description: 'Read one collaboration job. Unknown or disconnected is not success; never blindly resubmit.', inputSchema: job, annotations: { readOnlyHint: true } },
  { name: 'collab_events', description: 'Read public conversation/activity events after a job cursor. Does not expose private reasoning or run a model.', inputSchema: object({ jobId: str, afterSeq: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 200 } }, ['jobId']), annotations: { readOnlyHint: true } },
  { name: 'collab_result', description: 'Read the result of one job; reported claims are not independent verification.', inputSchema: job, annotations: { readOnlyHint: true } },
  { name: 'collab_wait', description: 'Wait briefly for job state; expiration does not cancel or rerun the task.', inputSchema: object({ jobId: str, timeoutMs: { type: 'integer', minimum: 0, maximum: 30000 } }, ['jobId']) },
  { name: 'collab_cancel', description: 'Request cancellation of an owned job using its latest version. Cancellation is not confirmed until backend evidence is available.', inputSchema: object({ jobId: str, expectedVersion: { type: 'integer', minimum: 0 } }, ['jobId', 'expectedVersion']) },
  { name: 'collab_app_snapshot', description: 'Read the monitor catalog, revalidate one jobId, or use projectsOnly alone to list all authorized ACP projects.', inputSchema: object({ jobId: str, cwd: monitorCwd, limit: { type: 'integer', minimum: 1, maximum: 100 }, projectsOnly: { type: 'boolean', enum: [true] } }), annotations: { readOnlyHint: true }, _meta: appMeta },
  { name: 'collab_app_events', description: 'Read public job events for the monitor.', inputSchema: object({ jobId: str, afterSeq: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 200 } }, ['jobId']), annotations: { readOnlyHint: true }, _meta: appMeta },
];
function invalid(message) { return Object.assign(new Error(message), { code: 'INVALID_INPUT' }); }
function check(name, args) {
  const tool = collaborationTools.find(t => t.name === name);
  if (!tool) throw Object.assign(new Error('Unknown collaboration tool'), { code: 'METHOD_NOT_FOUND' });
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid('Arguments must be an object');
  for (const key of Object.keys(args)) if (!(key in tool.inputSchema.properties)) throw invalid(`Unknown argument: ${key}`);
  for (const key of tool.inputSchema.required) if (!(key in args)) throw invalid(`Missing ${key}`);
  for (const [key, value] of Object.entries(args)) {
    const s = tool.inputSchema.properties[key];
    if (s.type === 'string' && (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > (key === 'prompt' ? 200000 : 4096))) throw invalid(`Invalid ${key}`);
    if (s.type === 'integer' && (!Number.isSafeInteger(value) || value < s.minimum || value > (s.maximum ?? Number.MAX_SAFE_INTEGER))) throw invalid(`Invalid ${key}`);
    if (s.enum && !s.enum.includes(value)) throw invalid(`Invalid ${key}`);
  }
}
export function createCollaborationTools({ service, projectAccess, hostSessionId, sourceBackend = 'antigravity', targetBackend = 'codex' }) {
  return async function call(name, args = {}) {
    check(name, args);
    switch (name) {
      case 'collab_send': {
        args = await authorizeExternalAccess(sourceBackend, targetBackend, args, projectAccess);
        if (!isAbsolute(args.cwd)) throw invalid('cwd must be an explicit absolute project path');
        const session = args.session ?? 'default';
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(session)) throw invalid('Invalid session');
        return service.send({ backend: targetBackend, cwd: resolve(args.cwd), session: `${sourceBackend === 'codex' ? 'cdx' : 'agy'}-${session}`, requestId: args.requestId,
          prompt: args.prompt, ...(args.permissions ? { permissions: args.permissions } : targetBackend === 'dsh' ? {} : { permissions: 'approve-reads' }), timeout: args.timeout ?? 180, ...codexSelection(args) }, senderObservation(args, undefined, hostSessionId));
      }
      case 'collab_status': return service.status(args.jobId);
      case 'collab_events': case 'collab_app_events': return service.events(args);
      case 'collab_result': return service.result(args.jobId);
      case 'collab_wait': return service.wait(args.jobId, args.timeoutMs ?? 10000);
      case 'collab_cancel': return service.cancel(args.jobId, args.expectedVersion);
      case 'collab_open_monitor': case 'collab_app_snapshot':
        if (args.projectsOnly) {
          if (Object.keys(args).length !== 1) throw invalid('Specify projectsOnly alone');
          return service.list({ projectsOnly: true });
        }
        if (args.cwd !== undefined && (!monitorPath(args.cwd) || args.jobId !== undefined)) throw invalid('Specify one project root or jobId');
        if (args.jobId !== undefined) return { jobs: [await service.status(args.jobId)], hasMore: false };
        return service.list({ ...(hostSessionId && { hostSessionId }), limit: args.limit ?? 50, ...(args.cwd && { cwd: monitorPath(args.cwd) }) });
    }
  };
}
export function createRunnerExecutor({ run, withSessionLock, projectAccess }) {
  return async (input, { signal, onEvent, onEvents, onSelection }) => {
    signal.throwIfAborted();
    const a = { backend: input.backend, cwd: input.cwd, session: input.session, action: 'send',
      prompt: input.prompt, permissions: input.permissions, timeout: input.timeout, requestId: input.requestId,
      ...(input.executionConfig?{executionConfig:input.executionConfig}:{}),signal, onEvent, onEvents, onSelection };
    // Admission, optional configuration and send belong to the durable executor,
    // never to a short-lived MCP wait request. One native-session lock spans all.
    return withSessionLock(a, async () => {
      signal.throwIfAborted();
      if (a.permissions === 'approve-writes') {
        await authorizeWriteApproval('antigravity', 'codex', a.cwd, projectAccess);
        signal.throwIfAborted();
      } else if (a.permissions === 'approve-all') {
        await authorizeFullApproval(a.cwd, 'codex', { projectAccess }, 'antigravity');
        signal.throwIfAborted();
      }
      // Creation, mode confirmation and the first prompt must use one client.
      return run(a);
    });
  };
}
export function collaborationRoot() {
  const root = process.env.DSH_COLLAB_ROOT ?? join(homedir(), '.acpx', 'collaboration-v1');
  if (!isAbsolute(root)) throw invalid('DSH_COLLAB_ROOT must be absolute');
  return root;
}
