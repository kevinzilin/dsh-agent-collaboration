import { homedir } from 'node:os';
import { join } from 'node:path';
import { createCollaborationService } from '../../integrations/collab-core/index.mjs';

/** Only the DSH control wire enters this guard. The configured-send path already
 * owns its admitted job and must not try to reserve a second control operation.
 * Hold the per-channel reservation across the runner lock, recheck and native RPC.
 * The core owns uncertain outcomes; do not translate errors or clear reservations.
 */
export async function withActivationAdmission(a, fn, deps = {}) {
  if (a.action !== 'configure' || !['codex', 'antigravity'].includes(a.backend) || typeof fn !== 'function') {
    throw Object.assign(new Error('Expected a persistent session configuration control'), { code: 'INVALID_INPUT' });
  }
  a.signal?.throwIfAborted();
  const service = (deps.createService ?? createCollaborationService)({
    root: deps.root ?? process.env.DSH_COLLAB_ROOT ?? join(homedir(), '.acpx', 'collaboration-v1'),
    execute: async () => { throw new Error('A configuration control cannot execute a prompt'); },
  });
  try {
    const { backend, cwd, session } = a;
    return await service.withIdleChannel({ backend, cwd, session }, async () => {
      a.signal?.throwIfAborted();
      return fn();
    });
  } finally {
    await service.close();
  }
}
