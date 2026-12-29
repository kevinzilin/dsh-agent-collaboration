import { launchEnvironment } from '../collab-core/launch-environment.mjs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverInstalledRuntime } from './runtime-discovery.mjs';
import { fault } from './errors.mjs';
import { desktopProviders, verifyProviderPatch } from './provider-patch.mjs';

const overlay = fileURLToPath(new URL('../../plugins/native-acp-control/cordis.patch.yml', import.meta.url));
const desktopOverlay = fileURLToPath(new URL('./desktop-providers.patch.yml', import.meta.url));

/** Narrow an already resolved, operator-owned policy for the dedicated Codex ACP child. */
export function restrictForCodex(resolvedPolicy) {
  const policy = structuredClone(resolvedPolicy);
  const { launch, permissionModes } = policy ?? {};
  const controlModes = launch?.control?.permissionModes;
  const valid = modes => Array.isArray(modes) && modes.includes('read-only') &&
    new Set(modes).size === modes.length && modes.every(mode => ['read-only', 'workspace-write', 'danger-full-access'].includes(mode));
  if (policy?.schemaVersion !== 2 || policy.approved !== true || policy.runtime?.mode !== 'installed' ||
      !valid(permissionModes) || !valid(controlModes) || !permissionModes.includes(policy.defaultPermissionMode) ||
      launch.env?.DSH_PERMISSION_MODE !== policy.defaultPermissionMode || launch.args?.at(-1) !== overlay) {
    throw fault('DSH_ACP_POLICY_DENIED', 'Codex requires the approved installed v2 control overlay with read-only permission.');
  }
  // Never add a mode missing from either side of the private control channel.
  policy.permissionModes = ['read-only', 'workspace-write', 'danger-full-access'].filter(mode => permissionModes.includes(mode) && controlModes.includes(mode));
  policy.defaultPermissionMode = launch.env.DSH_PERMISSION_MODE = 'read-only';
  launch.control = { permissionModes: [...policy.permissionModes], toolGuard: 'codex' };
  // Do not start operator-supplied external MCP processes on behalf of Codex.
  if (Array.isArray(policy.mcpServers)) policy.mcpServers = [];
  return policy;
}
/**
 * Resolve operator-owned v2 installed runtime. No credential files are read/copied.
 *
 * The running version is reported but is NOT a hard gate: this operator
 * integration is backward compatible and lets a different installed version
 * load. Native operations still fail closed with their own explicit
 * DSH_ACP_CONTROL_* / capability errors, so a genuinely incompatible runtime
 * surfaces a clear message instead of being pre-emptively blocked. Revalidate
 * the permission contract on major upgrades.
 */
export async function resolveInstalledPolicy(policy, { env = process.env, discover = discoverInstalledRuntime, home = homedir() } = {}) {
  if (policy?.schemaVersion !== 2 || policy.runtime?.mode !== 'installed') return structuredClone(policy);
  if (policy.approved !== true) throw fault('DSH_ACP_CONFIG_REQUIRED', 'Approve the workspace and permission rules before enabling native DSH.');
  if (policy.launch !== undefined || Object.keys(policy.runtime).some(k => !['mode', 'dshHome', 'agentsHome', 'expectedVersion', 'providerPatch'].includes(k))) throw fault('DSH_ACP_CONFIG_INVALID', 'Installed runtime does not accept arbitrary launch configuration.');
  const desktop = policy.runtime.providerPatch === 'desktop';
  let providerPatch = desktop || policy.runtime.providerPatch === undefined ? null : await verifyProviderPatch(policy.runtime.providerPatch);
  const found = await discover({ env, probeAsar: true });
  if (policy.runtime.expectedVersion !== undefined && typeof policy.runtime.expectedVersion !== 'string') throw fault('DSH_ACP_CONFIG_INVALID', 'expectedVersion must be a string when present.');
  const locations = launchEnvironment(env, ['DSH_HOME','DSH_AGENTS_HOME']);
  const dshHome = policy.runtime.dshHome ?? locations.DSH_HOME ?? join(home, '.dsh');
  const agentsHome = policy.runtime.agentsHome ?? locations.DSH_AGENTS_HOME;
  if (!isAbsolute(dshHome) || (agentsHome !== undefined && !isAbsolute(agentsHome))) throw fault('DSH_ACP_CONFIG_INVALID', 'DSH configuration location must be absolute.');
  const launchEnv = { ELECTRON_RUN_AS_NODE: '1', DSH_HOME: resolve(dshHome), DSH_TELEMETRY_DISABLED: '1' };
  if (desktop) {
    providerPatch = await desktopProviders(launchEnv.DSH_HOME, found);
    launchEnv.DSH_ACP_DESKTOP_PROVIDERS = providerPatch.providers;
  }
  if (!['read-only', 'workspace-write', 'danger-full-access'].includes(policy.defaultPermissionMode) || !policy.permissionModes?.includes(policy.defaultPermissionMode)) throw fault('DSH_ACP_CONFIG_INVALID', 'Select an approved native default permission mode.');
  launchEnv.DSH_PERMISSION_MODE = policy.defaultPermissionMode;
  if (agentsHome !== undefined) launchEnv.DSH_AGENTS_HOME = resolve(agentsHome);
  const profile = launchEnvironment(env, ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']);
  for (const [key, value] of Object.entries(profile)) if (typeof value === 'string') launchEnv[key] = value;
  // Forward only credential env names the verified overlay itself declares.
  // The patch document is syntax-validated; values never enter the policy file.
  for (const name of providerPatch?.apiKeyEnv ?? []) {
    if (Object.hasOwn(env, name) && typeof env[name] === 'string') launchEnv[name] = env[name];
  }
  return {
    ...structuredClone(policy),
    launch: {
      executable: found.executable,
      args: [found.cliPath, '--profile', 'acp', ...(providerPatch ? ['--patch', desktop ? desktopOverlay : providerPatch.path] : []), '--patch', overlay],
      ...(desktop && { desktopDigest: providerPatch.sha256 }),
      // Project cwd belongs to session/new; it is never inferred from this cwd.
      cwd: home,
      env: launchEnv,
      control: { permissionModes: structuredClone(policy.permissionModes) },
      providerRouteHashes: providerPatch?.routeHashes ?? [],
      // Advisory only; the ACP control channel fails with a concrete error if
      // the running build no longer provides the expected services.
      runtimeVersion: found.version,
      ...(policy.runtime.expectedVersion !== undefined && policy.runtime.expectedVersion !== found.version ? { versionNote: `Policy expected ${policy.runtime.expectedVersion}; running ${found.version}.` } : {}),
    },
  };
}
