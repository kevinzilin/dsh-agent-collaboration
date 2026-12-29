import { homedir } from 'node:os';
import { join } from 'node:path';
import { createCollaborationService } from '../../integrations/collab-core/index.mjs';

/** Standalone controls reserve before taking the runner lock. Configured sends
 * already own an admitted job and must not reserve a second control operation.
 * The MCP connection lends its service. A DSH control owns a short-lived one.
 */
export async function withActivationAdmission(a, fn, deps = {}) {
  if (!['ensure', 'configure', 'close'].includes(a.action) || !['codex', 'antigravity'].includes(a.backend) || typeof fn !== 'function') {
    throw Object.assign(new Error('Expected a persistent session control'), { code: 'INVALID_INPUT' });
  }
  a.signal?.throwIfAborted();
  const service = deps.service ?? (deps.createService ?? createCollaborationService)({
    root: deps.root ?? process.env.DSH_COLLAB_ROOT ?? join(homedir(), '.acpx', 'collaboration-v1'),
    execute: async () => { throw new Error('A session control cannot execute a prompt'); },
  });
  try {
    const { backend, cwd, session } = a;
    // An abort while waiting for admission is known to precede dispatch.
    // Once dispatched, only the core may classify the control's outcome.
    const stopped = Symbol();
    const result = await service.withIdleChannel({ backend, cwd, session }, () => a.signal?.aborted ? stopped : fn());
    if (result === stopped) a.signal.throwIfAborted();
    return result;
  } finally {
    if (!deps.service) await service.close();
  }
}
