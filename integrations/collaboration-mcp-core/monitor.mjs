import { monitorPath, singleProject } from '../collab-core/monitor-project.mjs';

export const monitorNames = new Set(['collab_open_monitor', 'collab_app_snapshot', 'collab_app_events']);

// Per stdio connection only. Never infer a foreground project from another
// thread's last delegation, process.cwd() or the newest journal entry.
export function monitorWorkspace(post, now = () => performance.now()) {
  let supported = false, serial = 0, pending, project, retryAt = Infinity;
  function requestRoots() {
    project = undefined;
    pending = 'collab-roots-' + (++serial);
    retryAt = now() + 5000;
    post({jsonrpc:'2.0',id:pending,method:'roots/list',params:{}});
  }
  return {
    receive(message) {
      if (message?.jsonrpc !== '2.0') return false;
      const {method,id,params} = message;
      if (method === 'initialize') {
        supported = !!params?.capabilities?.roots;
        pending = project = undefined;
        retryAt = Infinity;
      }
      if (supported && (method === 'notifications/initialized' || method === 'notifications/roots/list_changed')) {
        requestRoots();
      }
      if (method === undefined && typeof id === 'string' && id.startsWith('collab-roots-')) {
        if (id === pending) {
          pending = undefined;
          const at = now(), roots = message.result?.roots;
          if (at < retryAt) {
            if (!message.error && Array.isArray(roots) && roots.every(r=>monitorPath(r?.uri))) {
              project = singleProject(roots.map(r=>r.uri));
            } else retryAt = at + 1000;
          }
        }
        return true;
      }
      return false;
    },
    snapshot(params, value, conversationProject) {
      if (params?.name !== 'collab_app_snapshot' || params.arguments?.jobId || params.arguments?.projectsOnly === true) return value;
      const paths = params._meta?.['antigravity.google/workspace_paths'];
      const id = params._meta?.['antigravity.google/conversation_id'];
      const byConversation = conversationProject && typeof id === 'string' && id.length > 0;
      const hostProject = paths !== undefined ? singleProject(paths)
        : byConversation ? conversationProject(id) ?? project : project;
      if (hostProject !== undefined) return {...value,hostProject};
      if (!supported && !byConversation) return value;
      // Only a visible panel polling its catalog drives retries. No timers outlive the connection.
      if (now() >= retryAt) requestRoots();
      return {...value,hostProjectUnavailable:true};
    },
  };
}

// Only definite loss of visibility invalidates an existing selection. A partial
// catalog, transport error or unavailable journal is not proof of revocation.
const hidden = new Set([
  'JOB_NOT_FOUND', 'INVALID_JOB_ID', 'NOT_FOUND', 'UNAUTHORIZED', 'FORBIDDEN',
  'GRANT_SCOPE_MISMATCH', 'PAIRING_UNAVAILABLE', 'DSH_ACP_INVALID_INPUT',
  'DSH_ACP_POLICY_DENIED', 'DSH_ACP_POLICY_CHANGED', 'CONFIGURATION_MISMATCH',
]);
export const monitorAccessDenied = error => hidden.has(error?.code) && !error.temporary;

// Never echo a route, policy, filesystem error, or even the requested identifier.
export function monitorErrorResult(error) {
  const value = monitorAccessDenied(error)
    ? { code: 'JOB_NOT_FOUND', error: 'Job unavailable.' }
    : error?.code === 'INVALID_INPUT'
      ? { code: 'INVALID_INPUT', error: 'Invalid monitor arguments.' }
      : { code: 'MONITOR_UNAVAILABLE', error: 'Monitor read unavailable.' };
  return { isError: true, structuredContent: value, content: [{ type: 'text', text: JSON.stringify(value) }] };
}
