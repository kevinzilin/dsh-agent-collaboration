import { createHash, randomUUID } from 'node:crypto';
import { hostname, userInfo } from 'node:os';
import { developmentIdentity } from './project-grants.mjs';

const entries = new Map();
const maxEntries = 256;
const denied = () => Object.assign(new Error('Workspace identity or authorization changed.'), { code: 'PROJECT_ACCESS_DENIED' });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const resultCodes = new Map([
  ['healthy', undefined], ['permission-blocked', 'WINDOWS_WORKSPACE_GRANT_DENIED'],
  ['runtime-error', 'WORKSPACE_PROBE_FAILED'],
]);
function receipt(value) {
  if (!value || !Object.hasOwn(value, 'status') || !resultCodes.has(value.status) ||
      value.code !== resultCodes.get(value.status) || Object.keys(value).some(k => !['status','code'].includes(k))) {
    throw Object.assign(new Error('Unconfirmed native workspace receipt.'), { code: 'DSH_ACP_CONTROL_UNKNOWN' });
  }
  return { status: value.status, ...(value.code && { code: value.code }) };
}

// Cache evidence, never authority. Native control independently checks the binding.
export function createWorkspaceHealth({ caller, policyHash, launch, verifyPolicy, identity = developmentIdentity,
  providerEpoch = randomUUID(), now = Date.now, ttlMs = 900000 }) {
  const user = userInfo();
  const envShape = launch.env && typeof launch.env === 'object' ? Object.keys(launch.env).sort().map(k => [k, digest([k, String(launch.env[k])])]) : [];
  const scope = digest(['pwsh-launch-v1', hostname(), user.uid, user.username, user.homedir, process.platform, process.arch,
    caller, 'dsh', 'workspace-write', policyHash, launch.executable, launch.args, launch.runtimeVersion, launch.control,
    launch.providerRouteHashes, envShape, providerEpoch]);
  async function key(cwd, nativeSessionId) {
    await verifyPolicy();
    const grant = await identity({ sourceBackend: caller, backend: 'dsh', cwd });
    if (!grant) throw denied();
    if (typeof nativeSessionId !== 'string' || !nativeSessionId || nativeSessionId.length > 256) throw denied();
    return digest([scope, cwd, grant, nativeSessionId]);
  }
  function cached(entry) {
    if (!entry?.result) return { status: 'unchecked' };
    const { checkedAt } = entry.result, age = now() - Date.parse(checkedAt);
    return age >= 0 && age < ttlMs ? { ...entry.result, cached: true } : { status: 'stale', checkedAt };
  }
  return {
    async read(cwd, nativeSessionId) {
      if (!nativeSessionId) return { status: 'unchecked' };
      return cached(entries.get(await key(cwd, nativeSessionId)));
    },
    async check({ cwd, nativeSessionId, signal, refresh = false, run }) {
      const id = await key(cwd, nativeSessionId);
      signal?.throwIfAborted();
      const existing = entries.get(id);
      const ensure = async () => {
        if (await key(cwd, nativeSessionId) !== id) throw denied();
        signal?.throwIfAborted();
      };
      if (existing?.pending) {
        // Only the waiter races cancellation. The producer must await the control receipt.
        const stop = Promise.withResolvers(), abort = () => stop.reject(signal.reason);
        signal?.addEventListener('abort', abort, { once: true });
        try {
          const result = await Promise.race([existing.pending, stop.promise]);
          await ensure();
          return { ...result };
        } finally { signal?.removeEventListener('abort', abort); }
      }
      const hit = cached(existing);
      if (!refresh && hit.status === 'healthy') return hit;

      // Replace before probing. A late completion can only fill its own entry,
      // never one installed after invalidation or eviction.
      const entry = {};
      entries.delete(id);
      entries.set(id, entry);
      if (entries.size > maxEntries) {
        for (const [oldId, oldEntry] of entries) {
          if (!oldEntry.pending && oldId !== id) { entries.delete(oldId); break; }
        }
      }
      entry.pending = (async () => {
        const attempt = receipt(await run());
        await ensure();
        entry.result = { ...attempt, checkedAt: new Date(now()).toISOString(), cached: false };
        return entry.result;
      })();
      try { return { ...await entry.pending }; }
      finally {
        delete entry.pending;
        if (!entry.result && entries.get(id) === entry) entries.delete(id);
      }
    },
    async invalidate({ cwd, nativeSessionId }) { entries.delete(await key(cwd, nativeSessionId)); },
  };
}
