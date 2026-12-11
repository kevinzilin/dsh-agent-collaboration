import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverInstalledRuntime } from './runtime-discovery.mjs';
import { fault } from './errors.mjs';
import { verifyProviderPatch } from './provider-patch.mjs';

const overlay = fileURLToPath(new URL('../../plugins/native-acp-control/cordis.patch.yml', import.meta.url));
/** Resolve operator-owned v2 installed runtime. No credential files are read/copied. */
export async function resolveInstalledPolicy(policy, { env = process.env, discover = discoverInstalledRuntime, home = homedir() } = {}) {
  if (policy?.schemaVersion !== 2 || policy.runtime?.mode !== 'installed') return structuredClone(policy);
  if (policy.approved !== true) throw fault('DSH_ACP_CONFIG_REQUIRED', 'Approve the workspace and permission rules before enabling native DSH.');
  if (policy.launch !== undefined || Object.keys(policy.runtime).some(k => !['mode', 'dshHome', 'agentsHome', 'expectedVersion', 'providerPatch'].includes(k))) throw fault('DSH_ACP_CONFIG_INVALID', 'Installed runtime does not accept arbitrary launch configuration.');
  const providerPatch = policy.runtime.providerPatch === undefined ? null : await verifyProviderPatch(policy.runtime.providerPatch);
  const found = await discover({ env, probeAsar: true });
  // Native extension contract was verified against this installation version.
  const version = policy.runtime.expectedVersion ?? '0.2.2-rc.5';
  if (found.version !== version || found.version !== '0.2.2-rc.5') throw fault('DSH_ACP_RUNTIME_VERSION', 'Installed DSH version changed; revalidate native permission extension before enabling.');
  const dshHome = policy.runtime.dshHome ?? env.DSH_HOME ?? join(home, '.dsh');
  const agentsHome = policy.runtime.agentsHome ?? env.DSH_AGENTS_HOME;
  if (!isAbsolute(dshHome) || (agentsHome !== undefined && !isAbsolute(agentsHome))) throw fault('DSH_ACP_CONFIG_INVALID', 'DSH configuration location must be absolute.');
  const launchEnv = { ELECTRON_RUN_AS_NODE: '1', DSH_HOME: resolve(dshHome), DSH_TELEMETRY_DISABLED: '1' };
  if (!['read-only', 'workspace-write', 'danger-full-access'].includes(policy.defaultPermissionMode) || !policy.permissionModes?.includes(policy.defaultPermissionMode)) throw fault('DSH_ACP_CONFIG_INVALID', 'Select an approved native default permission mode.');
  launchEnv.DSH_PERMISSION_MODE = policy.defaultPermissionMode;
  if (agentsHome !== undefined) launchEnv.DSH_AGENTS_HOME = resolve(agentsHome);
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) if (typeof env[key] === 'string') launchEnv[key] = env[key];
  return {
    ...structuredClone(policy),
    launch: {
      executable: found.executable,
      args: [found.cliPath, '--profile', 'acp', ...(providerPatch ? ['--patch', providerPatch.path] : []), '--patch', overlay],
      // Project cwd belongs to session/new; it is never inferred from this cwd.
      cwd: home,
      env: launchEnv,
      control: { permissionModes: structuredClone(policy.permissionModes) },
    },
  };
}
