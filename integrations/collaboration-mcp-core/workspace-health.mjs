import { createHash, randomUUID } from 'node:crypto';
import { hostname, userInfo } from 'node:os';
import { resolve, sep } from 'node:path';
import { developmentIdentity } from './project-grants.mjs';
import { createHealthStore } from './workspace-health-store.mjs';

const denied = () => Object.assign(new Error('Workspace identity or authorization changed.'), { code: 'PROJECT_ACCESS_DENIED' });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const resultCodes = new Map([
  ['healthy', undefined], ['permission-blocked', 'WINDOWS_WORKSPACE_GRANT_DENIED'],
  ['runtime-error', 'WORKSPACE_PROBE_FAILED'], ['unknown', 'WORKSPACE_PROBE_UNKNOWN'],
]);
function receipt(value) {
  if (!value || !Object.hasOwn(value, 'status') || !resultCodes.has(value.status) ||
      value.code !== resultCodes.get(value.status) || Object.keys(value).some(k => !['status','code'].includes(k))) {
    throw Object.assign(new Error('Invalid native workspace receipt.'), { code: 'DSH_ACP_CONTROL_UNKNOWN' });
  }
  return { status: value.status, ...(value.code && { code: value.code }) };
}

// Cache evidence, never authority. The binding is independently checked by
// native control. No model inputs select the cache directory, principal or salt.
export function createWorkspaceHealth({ root, caller, policyHash, launch, verifyPolicy, identity = developmentIdentity, store = createHealthStore({ root }), providerEpoch = randomUUID() }) {
  const user = userInfo();
  const envShape = launch.env && typeof launch.env === 'object' ? Object.keys(launch.env).sort().map(k => [k, digest([k, String(launch.env[k])])]) : [];
  const scope = digest(['pwsh-launch-v1', hostname(), user.uid, user.username, user.homedir, process.platform, process.arch,
    caller, 'dsh', 'workspace-write', policyHash, launch.executable, launch.args, launch.runtimeVersion, launch.control,
    launch.providerRouteHashes, envShape, providerEpoch]);
  async function key(cwd, nativeSessionId) {
    await verifyPolicy();
    const project = resolve(cwd).toLowerCase(), dir = resolve(root).toLowerCase();
    if (project === dir || dir.startsWith(project + sep) || project.startsWith(dir + sep)) throw denied();
    const grant = await identity({ sourceBackend: caller, backend: 'dsh', cwd });
    if (!grant) throw denied();
    if (typeof nativeSessionId !== 'string' || !nativeSessionId || nativeSessionId.length > 256) throw denied();
    return digest([scope, grant, nativeSessionId]);
  }
  return {
    async read(cwd, nativeSessionId) {
      if (!nativeSessionId) return { status: 'unchecked' };
      const id = await key(cwd, nativeSessionId);
      const result = await store.read(id);
      if (await key(cwd, nativeSessionId) !== id) throw denied();
      return result;
    },
    async check({ cwd, nativeSessionId, signal, refresh = false, run }) {
      const id = await key(cwd, nativeSessionId);
      const ensure = async () => {
        signal?.throwIfAborted();
        if (await key(cwd, nativeSessionId) !== id) throw denied();
      };
      const result = await store.check(id, async () => {
        // Lock contention must not turn an expired grant into a live probe.
        await ensure();
        const attempt = receipt(await run());
        if (attempt.status === 'unknown') throw Object.assign(new Error('Unconfirmed native workspace probe.'), { code: 'DSH_ACP_CONTROL_UNKNOWN' });
        await ensure();
        return attempt;
      }, { refresh, signal });
      await ensure();
      return result;
    },
    async invalidate({ cwd, nativeSessionId }) { await store.invalidate(await key(cwd, nativeSessionId)); },
  };
}
