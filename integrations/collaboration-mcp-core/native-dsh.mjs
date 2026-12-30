import { homedir } from 'node:os';
import { bindRuntimeModule } from './runtime-module.mjs';
import { DSH_ACP_ERROR_CODES, RUNTIME_ERROR_CODES } from '../collab-core/error-codes.mjs';
import { senderFields, senderInstructions, senderObservation } from './sender.mjs';
import { isAbsolute, join, resolve } from 'node:path';
import { lstat, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { accessField, authorizeNativeAccess, checkNativeMode, resolveAccess, withAccessGuidance } from './access.mjs';

const str = { type: 'string', minLength: 1 };
const identity = { cwd: { ...str, description: 'Absolute path of the current project or explicit user choice; never infer from the MCP process directory.' }, session: { type: 'string', default: 'default' } };
const permissionMode = { ...str, enum: ['read-only','workspace-write','danger-full-access'], description: 'Native DSH permission preset. New v2 sessions prefer read-only. Workspace writes and unsandboxed full access require both project/operator policy and native approval. Switch only when idle; omit to retain the current mode.' };
const model = { ...str, maxLength: 256, description: 'Exact native DSH model ID or a bare model name unique within the approved policy. For ambiguous names or the full list, see dsh_session config (allowedSelections). When switching to a model with efforts, also specify its reasoningEffort. Omit to keep the existing or initial model.' };
const reasoningEffort = { ...str, maxLength: 256, description: 'Exact approved effort for the selected model. Use off only if listed for that model. May be changed alone on the current or initial model. Omit for models without efforts.' };
const object = (properties, required) => ({ type: 'object', additionalProperties: false, properties, required });
export const nativeDshTools = [
  { name: 'delegate_to_dsh', description: 'Delegate ordinary DSH work through native ACP, persistent by default, without desktop pairing. Set an approved model/effort before the first prompt or switch on the same idle session; changes persist. Infer related-session reuse and manage labels/requestId internally. Returns a durable job immediately; use collab_status/events/result/wait. Same requestId only for identical input. Requires operator-configured ACP policy; never fall back to desktop or a replacement session on error. For an explicitly requested current desktop conversation use dsh_desktop_send instead.', inputSchema: object({ ...identity, prompt: str, requestId: str, model, reasoningEffort, permissionMode, timeout: { type: 'integer', minimum: 10, maximum: 1800, default: 180 } }, ['cwd', 'prompt', 'requestId']) },
  { name: 'dsh_session', description: 'Manage a native DSH ACP persistent session, not a desktop pairing. ensure creates or resumes without generation; use config for allowedSelections. configure switches model/effort/native permission mode while idle and retains history. cwd is the actual current project supplied for each request; changing projects selects a separate project-bound session. Permission changes use the same-host native extension, never prompt text or a fabricated ACP config option. Defaults are starting choices, not the entire allowed range. status reads recorded identity; config reads the live options. close retires this label, not a temporary disconnect. Do not configure/recreate to bypass an unknown or busy turn. Operator policy is not caller-overridable.', inputSchema: object({ ...identity, action: { type: 'string', enum: ['ensure', 'status', 'config', 'configure', 'close'] }, model: str, reasoningEffort: str, permissionMode }, ['cwd', 'action']) },
];
for (const tool of nativeDshTools) {
  tool.inputSchema.properties.access = accessField;
  if (tool.name === 'delegate_to_dsh') {
    Object.assign(tool.inputSchema.properties, senderFields);
    tool.description += ' For reviews set access:"review" without permissionMode, including on follow-ups. DSH selects and verifies its native read-only sandbox on the same idle session. This change persists. Omitting both fields retains the existing mode, which may allow writes. ' + senderInstructions;
  }
}
const fail = (code, message) => Object.assign(new Error(message), { code });
export const codexNativeTools = nativeDshTools.map(tool => {
  const copy = structuredClone(tool);
  const fields = copy.inputSchema.properties;
  fields.permissionMode.description = 'New sessions start read-only. Explicitly request read-only for reviews. Use workspace-write or operator-approved danger-full-access for authorized changes.';
  if (fields.action) {
    fields.action.enum.push('history');
    copy.description += ' history lists the most recent 50 Codex-to-DSH job handles in the authorized project, optionally filtered by session. Pass the returned label, not a prefixed internal name.';
  }
  return copy;
});
export const antigravityWaitInstructions = 'After ACP dispatch, you can run a one-shot background command instead of polling: `node integrations/collab-core/wait-jobs.mjs --mode all|any --job <jobId>` (choose all or any; repeat --job per job). '
  + 'Antigravity wakes you on exit. On completion notification, read the answer with collab_result. An observation timeout does not cancel the job; never resubmit automatically.';
// Append after cloning so Codex keeps its own waiting guidance.
nativeDshTools.find(tool => tool.name === 'delegate_to_dsh').description += ' ' + antigravityWaitInstructions;

function validate(name, args, codex) {
  const schema = (codex ? codexNativeTools : nativeDshTools).find(t => t.name === name)?.inputSchema;
  if (!schema || !args || typeof args !== 'object' || Array.isArray(args)) throw fail('INVALID_INPUT', 'Invalid DSH tool arguments.');
  if (Object.keys(args).some(k => !Object.hasOwn(schema.properties, k)) || schema.required.some(k => !Object.hasOwn(args, k))) throw fail('INVALID_INPUT', 'Missing or unknown DSH tool fields.');
  for (const [key, value] of Object.entries(args)) {
    const field = schema.properties[key];
    if (field.type === 'string' && (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > (key === 'prompt' ? 200000 : 4096))) throw fail('INVALID_INPUT', `Invalid ${key}.`);
    if (field.maxLength && (value.length > field.maxLength || /[\u0000-\u001f\u007f]/.test(value))) throw fail('INVALID_INPUT', `Invalid ${key}.`);
    if (field.type === 'integer' && (!Number.isSafeInteger(value) || value < field.minimum || value > field.maximum)) throw fail('INVALID_INPUT', `Invalid ${key}.`);
    if (field.enum && !field.enum.includes(value)) throw fail('INVALID_INPUT', `Invalid ${key}.`);
  }
  if (!isAbsolute(args.cwd)) throw fail('INVALID_INPUT', 'Explicit absolute project cwd required.');
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(args.session ?? 'default')) throw fail('INVALID_INPUT', 'Invalid session label.');
  if (args.requestId !== undefined && !/^[\w.:-]{1,128}$/.test(args.requestId)) throw fail('INVALID_INPUT', 'Invalid requestId.');
  if (name === 'dsh_session' && args.action !== 'configure' && (args.model !== undefined || args.reasoningEffort !== undefined || args.permissionMode !== undefined)) throw fail('INVALID_INPUT', 'Model options are only accepted by configure.');
  if (name === 'dsh_session' && args.action === 'configure' && args.model === undefined && args.reasoningEffort === undefined && args.permissionMode === undefined) throw fail('INVALID_INPUT', 'Provide model, reasoningEffort or permissionMode to configure.');
  return { cwd: resolve(args.cwd), session: `${codex ? 'cdx' : 'agy'}-${args.session ?? 'default'}` };
}

// Load this release's adapter before serving requests, without discovering
// or starting an installed DSH until a caller actually chooses that route.
const nativeRuntime = await bindRuntimeModule(import('./native-dsh-runtime.mjs'), [
  'createDshAcpService', 'resolveInstalledPolicy', 'restrictForCodex', 'verifyProviderPatch', 'desktopProviders', 'createWorkspaceHealth',
]);

/** Fixed operator paths, never accepted from model tool input. No profile or credential scans. */
export async function loadNativeDshService({ configPath = process.env.DSH_ACP_CONFIG ?? join(homedir(), '.dsh', 'collaboration', 'acp-policy.json'), root = process.env.DSH_ACP_STATE_ROOT ?? join(homedir(), '.dsh', 'collaboration', 'acp-sessions'), factory, caller = 'antigravity', accessDeps } = {}) {
  if (!['antigravity', 'codex'].includes(caller)) throw fail('INVALID_INPUT', 'Invalid MCP caller.');
  if (!isAbsolute(configPath) || !isAbsolute(root)) throw fail('DSH_ACP_CONFIG_REQUIRED', 'DSH ACP operator configuration and state paths must be absolute.');
  const { createDshAcpService, resolveInstalledPolicy, restrictForCodex, verifyProviderPatch, desktopProviders, createWorkspaceHealth } = nativeRuntime();
  const policyChanged = () => fail('CONFIGURATION_MISMATCH', 'ACP operator policy changed; reconnect and explicitly reconcile the original session policy before continuing.');
  const readPolicy = async ({ revalidate = false } = {}) => {
    try {
      const st = await lstat(configPath);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 128 * 1024) throw new Error('Invalid policy file');
      const text = await readFile(configPath, 'utf8');
      if (Buffer.byteLength(text) > 128 * 1024) throw new Error('Policy grew past limit');
      const config = JSON.parse(text);
      return { config, hash: createHash('sha256').update(text).digest('hex') };
    } catch (error) {
      if (revalidate && error.code === 'ENOENT') throw policyChanged();
      throw fail('DSH_ACP_CONFIG_REQUIRED', 'Native DSH ACP needs an explicit operator policy. No desktop fallback was attempted.');
    }
  };
  const initial = await readPolicy();
  const create = factory ?? createDshAcpService;
  const resolved = await resolveInstalledPolicy(initial.config);
  const trustedConfig = caller === 'codex' ? restrictForCodex(resolved) : resolved;
  const v2 = trustedConfig.schemaVersion === 2;
  const allowed = v2 ? ['read-only', 'workspace-write', 'danger-full-access'].filter(mode =>
    trustedConfig.permissionModes?.includes(mode) && trustedConfig.launch?.control?.permissionModes?.includes(mode)) : [];
  const checkProjectMode = async (cwd, mode) => {
    if (!allowed.includes(mode)) throw fail('PROJECT_ACCESS_UNSUPPORTED', 'Native workspace isolation unavailable.');
    await checkNativeMode(caller, cwd, mode, accessDeps);
  };
  const { launch } = trustedConfig;
  let snapshot = launch?.desktopDigest && { sha256: launch.desktopDigest, providers: launch.env.DSH_ACP_DESKTOP_PROVIDERS };
  const check = async () => {
    const current = await readPolicy({ revalidate: true });
    if (current.hash !== initial.hash) throw policyChanged();
    if (snapshot) {
      const next = await desktopProviders(launch.env.DSH_HOME, { executable: launch.executable, cliPath: launch.entry.cliPath }, snapshot);
      if (next.providers !== snapshot.providers) throw policyChanged();
      snapshot = next;
    } else if (current.config.runtime?.providerPatch) {
      await verifyProviderPatch(current.config.runtime.providerPatch);
    }
  };
  const workspaceHealth = process.platform === 'win32' && allowed.includes('workspace-write') && trustedConfig.runtime?.mode === 'installed'
    ? createWorkspaceHealth({ caller, policyHash: initial.hash, launch, verifyPolicy: check }) : undefined;
  const adapter = await create({ root, trustedConfig, ...(v2 && { checkProjectMode, preparePrompt: withAccessGuidance,
    ...(workspaceHealth && { workspaceHealth }), ...(allowed.includes('read-only') && { initialPermissionMode: 'read-only' }) }) });
  // Revalidate on every admission/config/resume, not merely when the MCP starts.
  // Active work is not silently rerouted on a policy edit; cleanup is always available.
  const wrapped = Object.fromEntries(['authorize', 'ensure', 'status', 'getConfig', 'configure', 'execute', 'cancel', 'close', 'dispose'].map(method => [method, async (...args) => {
    if (!['cancel', 'close', 'dispose'].includes(method)) await check();
    if (!v2 && ['ensure','getConfig','configure','execute'].includes(method)) {
      throw fail('PROJECT_ACCESS_UNSUPPORTED', 'Native workspace isolation requires a v2 operator policy.');
    }
    return adapter[method](...args);
  }]));
  wrapped.accessModes = async cwd => {
    await wrapped.authorize({ cwd, session: 'access-check', ...(caller === 'codex' && { namespace: 'codex' }) });
    return [...allowed];
  };
  wrapped.health = async id => workspaceHealth ? adapter.health(id) : { status: 'not-applicable' };
  wrapped.probe = async (id, options) => {
    await check();
    if (!workspaceHealth) throw fail('PROJECT_ACCESS_UNSUPPORTED', 'Native workspace probe unavailable.');
    return adapter.probe(id, options);
  };
  return wrapped;
}

const publicCodes = new Set([
  ...RUNTIME_ERROR_CODES, ...DSH_ACP_ERROR_CODES,
  'INVALID_INPUT', 'CONFIGURATION_MISMATCH', 'SESSION_BUSY', 'SESSION_MISMATCH',
  'SESSION_NOT_FOUND', 'SESSION_RETIRED', 'MODEL_NOT_ALLOWED', 'TIMEOUT', 'ABORTED', 'POLICY_MISMATCH', 'UNKNOWN_OUTCOME',
  'CHANNEL_BUSY', 'REQUEST_CONFLICT',
]);

/** Injected dependencies keep MCP wire tests free of process/model/file side effects. */
export function createNativeDshTools({ native, service, caller = 'antigravity', history, projectAccess }) {
  if (!['antigravity', 'codex'].includes(caller)) throw fail('INVALID_INPUT', 'Invalid MCP caller.');
  const codex = caller === 'codex';
  const dispatch = async (name, args = {}, sender, hostSessionId) => {
    const requestedAccess = args && typeof args === 'object' && !Array.isArray(args) ? args.access : undefined;
    if (args && typeof args === 'object' && !Array.isArray(args)) args = resolveAccess(caller, 'dsh', args);
    let id = validate(name, args, codex);
    const adapter = await native(); // Validates operator policy before admitting a public job.
    const scoped = () => codex ? { ...id, namespace: 'codex' } : id;
    if (codex || adapter.authorize) id = { ...id, cwd: (await adapter.authorize(scoped())).cwd };
    if (requestedAccess === 'develop' && typeof adapter.accessModes === 'function' && (await adapter.accessModes(id.cwd)).includes('danger-full-access')) {
      const upgraded = await authorizeNativeAccess(caller, { access: 'develop', cwd: id.cwd }, projectAccess);
      if (upgraded.permissionMode === 'danger-full-access') args = { ...args, permissionMode: 'danger-full-access' };
    }
    if (codex && args.action === 'history') return history(id.cwd, args.session === undefined ? undefined : id.session);
    const settings = Object.fromEntries(['permissionMode', 'model', 'reasoningEffort'].filter(key => Object.hasOwn(args, key)).map(key => [key, args[key]]));
    if (name === 'delegate_to_dsh') {
      const jobs = await service();
      return jobs.send({ backend: 'dsh', ...id, requestId: args.requestId, prompt: args.prompt, permissions: 'deny-all', timeout: args.timeout ?? 180, ...(Object.keys(settings).length ? { executionConfig: settings } : {}) }, senderObservation(args, sender, hostSessionId));
    }
    const methods = { ensure: 'ensure', status: 'status', config: 'getConfig', configure: 'configure', close: 'close' };
    const invoke = () => adapter[methods[args.action]]({ ...scoped(), ...settings });
    if (args.action === 'status') return invoke();
    const jobs = await service();
    if (typeof jobs.withIdleChannel !== 'function') throw fail('DSH_ACP_CONFIG_REQUIRED', 'Native session controls require the current collaboration admission guard.');
    return jobs.withIdleChannel({ backend: 'dsh', ...id }, invoke);
  };
  return async (name, args, sender, hostSessionId) => {
    try { return await dispatch(name, args, sender, hostSessionId); }
    catch (e) {
      if (['PROJECT_ACCESS_DENIED','PROJECT_ACCESS_UNSUPPORTED'].includes(e?.code)) throw fail(e.code, 'Check collab_access for this direction. No fallback or retry.');
      const code = publicCodes.has(e?.code) ? e.code : 'DSH_ACP_FAILED';
      throw fail(code, `Native DSH operation did not complete (${code}). Check operator policy or the original session state; no automatic retry or desktop fallback was performed.`);
    }
  };
}
