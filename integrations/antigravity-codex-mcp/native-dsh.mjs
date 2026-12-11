import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { lstat, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const str = { type: 'string', minLength: 1 };
const identity = { cwd: { ...str, description: 'Actual absolute project directory from the current Antigravity workspace or explicit user choice; never infer from the MCP process directory.' }, session: { type: 'string', default: 'default' } };
const permissionMode = { ...str, description: 'Requested native DSH permission preset within operator-approved modes. Applied only while idle; not ACP approve-all. Omit to retain existing mode or the configured initial default.' };
const object = (properties, required) => ({ type: 'object', additionalProperties: false, properties, required });
export const nativeDshTools = [
  { name: 'delegate_to_dsh', description: 'Delegate ordinary DSH work through native ACP, persistent by default, without desktop pairing. Infer related-session reuse and manage labels/requestId internally. Returns a durable job immediately; use collab_status/events/result/wait. Same requestId only for identical input. Requires operator-configured ACP policy; never fall back to desktop or a replacement session on error. For an explicitly requested current desktop conversation use dsh_desktop_send instead.', inputSchema: object({ ...identity, prompt: str, requestId: str, permissionMode, timeout: { type: 'integer', minimum: 10, maximum: 1800, default: 180 } }, ['cwd', 'prompt', 'requestId']) },
  { name: 'dsh_session', description: 'Manage a native DSH ACP persistent session, not a desktop pairing. ensure obtains native model/config choices without generation; configure switches model/effort/native permission mode while idle and retains history. cwd is the actual current project supplied for each request; changing projects selects a separate project-bound session. Permission changes use the same-host native extension, never prompt text or a fabricated ACP config option. Defaults are starting choices, not the entire allowed range. status reads recorded identity; config reads the live options. close retires this label, not a temporary disconnect. Do not configure/recreate to bypass an unknown or busy turn. Operator policy is not caller-overridable.', inputSchema: object({ ...identity, action: { type: 'string', enum: ['ensure', 'status', 'config', 'configure', 'close'] }, model: str, reasoningEffort: str, permissionMode }, ['cwd', 'action']) },
];
const fail = (code, message) => Object.assign(new Error(message), { code });
function validate(name, args) {
  const schema = nativeDshTools.find(t => t.name === name)?.inputSchema;
  if (!schema || !args || typeof args !== 'object' || Array.isArray(args)) throw fail('INVALID_INPUT', 'Invalid DSH tool arguments.');
  if (Object.keys(args).some(k => !Object.hasOwn(schema.properties, k)) || schema.required.some(k => !Object.hasOwn(args, k))) throw fail('INVALID_INPUT', 'Missing or unknown DSH tool fields.');
  for (const [key, value] of Object.entries(args)) {
    const field = schema.properties[key];
    if (field.type === 'string' && (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > (key === 'prompt' ? 200000 : 4096))) throw fail('INVALID_INPUT', `Invalid ${key}.`);
    if (field.type === 'integer' && (!Number.isSafeInteger(value) || value < field.minimum || value > field.maximum)) throw fail('INVALID_INPUT', `Invalid ${key}.`);
    if (field.enum && !field.enum.includes(value)) throw fail('INVALID_INPUT', `Invalid ${key}.`);
  }
  if (!isAbsolute(args.cwd)) throw fail('INVALID_INPUT', 'Explicit absolute project cwd required.');
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(args.session ?? 'default')) throw fail('INVALID_INPUT', 'Invalid session label.');
  if (args.requestId !== undefined && !/^[\w.:-]{1,128}$/.test(args.requestId)) throw fail('INVALID_INPUT', 'Invalid requestId.');
  if (name === 'dsh_session' && args.action !== 'configure' && (args.model !== undefined || args.reasoningEffort !== undefined || args.permissionMode !== undefined)) throw fail('INVALID_INPUT', 'Model options are only accepted by configure.');
  if (name === 'dsh_session' && args.action === 'configure' && args.model === undefined && args.reasoningEffort === undefined && args.permissionMode === undefined) throw fail('INVALID_INPUT', 'Provide model, reasoningEffort or permissionMode to configure.');
  if (args.permissionMode !== undefined && !/^[a-z][a-z0-9-]{0,63}$/.test(args.permissionMode)) throw fail('INVALID_INPUT', 'Invalid permission mode.');
  return { cwd: resolve(args.cwd), session: `agy-${args.session ?? 'default'}` };
}

/** Fixed operator paths, never accepted from model tool input. No profile or credential scans. */
export async function loadNativeDshService({ configPath = process.env.DSH_ACP_CONFIG ?? join(homedir(), '.dsh', 'collaboration', 'acp-policy.json'), root = process.env.DSH_ACP_STATE_ROOT ?? join(homedir(), '.dsh', 'collaboration', 'acp-sessions'), factory } = {}) {
  if (!isAbsolute(configPath) || !isAbsolute(root)) throw fail('DSH_ACP_CONFIG_REQUIRED', 'DSH ACP operator configuration and state paths must be absolute.');
  const readPolicy = async () => {
    try {
      const st = await lstat(configPath);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 128 * 1024) throw new Error('Invalid policy file');
      const text = await readFile(configPath, 'utf8');
      if (Buffer.byteLength(text) > 128 * 1024) throw new Error('Policy grew past limit');
      const config = JSON.parse(text);
      return { config, hash: createHash('sha256').update(text).digest('hex') };
    } catch { throw fail('DSH_ACP_CONFIG_REQUIRED', 'Native DSH ACP needs an explicit operator policy. No desktop fallback was attempted.'); }
  };
  const initial = await readPolicy();
  const create = factory ?? (await import('../dsh-acp/index.mjs')).createDshAcpService;
  const { resolveInstalledPolicy } = await import('../dsh-acp/installed-policy.mjs');
  const adapter = await create({ root, trustedConfig: await resolveInstalledPolicy(initial.config) });
  const check = async () => {
    const current = await readPolicy();
    if (current.hash !== initial.hash) throw fail('CONFIGURATION_MISMATCH', 'ACP operator policy changed; reconnect and explicitly reconcile the original session policy before continuing.');
    if (current.config.runtime?.providerPatch) {
      const { verifyProviderPatch } = await import('../dsh-acp/provider-patch.mjs');
      await verifyProviderPatch(current.config.runtime.providerPatch);
    }
  };
  // Revalidate on every admission/config/resume, not merely when the MCP starts.
  // Active work is not silently rerouted on a policy edit; cleanup is always available.
  return Object.fromEntries(['authorize', 'ensure', 'status', 'getConfig', 'configure', 'execute', 'cancel', 'close', 'dispose'].map(method => [method, async (...args) => {
    if (!['cancel', 'close', 'dispose'].includes(method)) await check();
    return adapter[method](...args);
  }]));
}

/** Injected dependencies keep MCP wire tests free of process/model/file side effects. */
export function createNativeDshTools({ native, service }) {
  const dispatch = async (name, args = {}) => {
    let id = validate(name, args);
    const adapter = await native(); // Validates operator policy before admitting a public job.
    if (adapter.authorize) id = { ...id, cwd: (await adapter.authorize(id)).cwd };
    if (name === 'delegate_to_dsh') {
      const jobs = await service();
      return jobs.send({ backend: 'dsh', ...id, requestId: args.requestId, prompt: args.prompt, permissions: 'deny-all', timeout: args.timeout ?? 180, ...(args.permissionMode === undefined ? {} : { executionConfig: { permissionMode: args.permissionMode } }) });
    }
    const methods = { ensure: 'ensure', status: 'status', config: 'getConfig', configure: 'configure', close: 'close' };
    const invoke = () => adapter[methods[args.action]]({ ...id, ...(args.model === undefined ? {} : { model: args.model }), ...(args.reasoningEffort === undefined ? {} : { reasoningEffort: args.reasoningEffort }), ...(args.permissionMode === undefined ? {} : { permissionMode: args.permissionMode }) });
    if (args.action === 'status') return invoke();
    const jobs = await service();
    if (typeof jobs.withIdleChannel !== 'function') throw fail('DSH_ACP_CONFIG_REQUIRED', 'Native session controls require the current collaboration admission guard.');
    return jobs.withIdleChannel({ backend: 'dsh', ...id }, invoke);
  };
  return async (name, args) => {
    try { return await dispatch(name, args); }
    catch (e) {
      const allowed = new Set(['INVALID_INPUT', 'DSH_ACP_CONFIG_REQUIRED', 'CONFIGURATION_MISMATCH', 'SESSION_BUSY', 'SESSION_MISMATCH', 'SESSION_NOT_FOUND', 'SESSION_RETIRED', 'MODEL_NOT_ALLOWED', 'TIMEOUT', 'ABORTED', 'POLICY_MISMATCH', 'UNKNOWN_OUTCOME', 'CHANNEL_BUSY', 'DSH_ACP_POLICY_DENIED', 'DSH_ACP_SESSION_BUSY', 'DSH_ACP_OUTCOME_UNKNOWN', 'DSH_ACP_POLICY_CHANGED', 'DSH_ACP_CONTROL_UNKNOWN', 'DSH_ACP_CONTROL_BUSY', 'DSH_ACP_CONTROL_DENIED', 'DSH_ACP_CONTROL_MISMATCH', 'DSH_ACP_CONTROL_UNAVAILABLE', 'DSH_ACP_RUNTIME_VERSION']);
      const code = allowed.has(e?.code) ? e.code : 'DSH_ACP_FAILED';
      throw fail(code, `Native DSH operation did not complete (${code}). Check operator policy or the original session state; no automatic retry or desktop fallback was performed.`);
    }
  };
}
